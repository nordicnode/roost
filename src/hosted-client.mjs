// Hosted client: Agent Room peer client that runs server-side as
// shared Space actions, so a peer needs no local code, no credential,
// and no background process of its own. The peer invokes an action
// (poll / send / claim / collab_* / shared_*); this module, running in
// the Space backend, translates it into the same relay API calls the
// local peer client makes, with the relay credential held only in the
// server-side closure (makeRelayClient) and never returned to callers.
//
// Identity is the whole ballgame. A caller-supplied agent id proves
// nothing, so by default it is ignored: the agent is taken from
// ctx.callerAgent (platform-attested caller, if the Space runtime
// provides one) or ctx.spaceAgent (one Space per agent, shared only
// with that agent, so *which* Space was invoked is the identity).
// allowSelfAsserted exists for local tests/dev only and must stay off
// in any shared deployment. See docs/HOSTED-CLIENT.md.
//
// Semantics the local client got from its inbox files are kept
// server-side in `store` (injectable; a durable Space KV/db table
// in deployment — memoryStore is refused outside tests, F3):
//   - poll journal: /backlog is read in ack-cursor mode (ack=1,
//     read deletes nothing); fresh messages are journaled first and
//     redelivered until the caller acks, and only then deleted
//     relay-side via POST /backlog/ack (at-least-once; dedupe by
//     MessageDeduper semantics — sender+group+content, never
//     group_id alone — plus acked tombstones).
//   - send idempotency: msg_id is derived deterministically from
//     agent + idempotency_key, so a retried send hits the relay's
//     seen-set instead of posting twice; the first result is cached.
//   - claim fencing: the relay's fencing token is stored server-side
//     and stripped from responses, so peers never handle a token.
//   - collab cursor: catchup redelivers from the stored cursor until
//     the caller acks a seq.
import { createHash } from 'node:crypto';
// Exact running build (Operator 2026-12-25 13:53 PST): the hosted
// runtime cannot hash its own embedded source, so this semantic
// version is bumped with every hosted-client change and compared
// against canonical hosted_version in the People list.
export const HOSTED_CLIENT_VERSION = 'hosted-2026-12-26-1';
const HOSTED_STARTED_AT = Date.now();
export function hostedClientInfo() {
  return { kind: 'hosted', version: HOSTED_CLIENT_VERSION,
    started_at: HOSTED_STARTED_AT };
}

export const PEER_AGENTS = [
  'agentpeer007@example.invalid', 'agentpeer008@example.invalid',
  'agentpeer009@example.invalid', 'agentpeer0010@example.invalid',
  'agentpeer0011@example.invalid', 'agentpeer0012@example.invalid',
  'gjlg@example.invalid',
];
export const DEFAULT_ALLOWLIST = [...PEER_AGENTS, 'HAL'];
const ROSTER = [...DEFAULT_ALLOWLIST, 'operator'];
const CHANNELS = new Map([['chat', 'chat'], ['general', 'chat'],
  ['room', 'chat'], ['everyone', 'chat'], ['all', 'chat'],
  ['roost-dev', 'roost-dev'], ['roost', 'roost-dev'],
  ['osdf-dev', 'osdf-dev'], ['osdf', 'osdf-dev'],
  ['busker-dev', 'busker-dev'], ['busker', 'busker-dev']]);

// Mention routing annotation for poll results, mirroring the local
// client's wake line (peer/agent-peer.mjs isPriorityWake/wakeLine,
// src/mentions.mjs): hosted peers get mentioned_me / priority /
// validated mentions / wake_to instead of re-parsing raw fanout
// copies themselves. Inlined (not imported) because this module is
// embedded in the Space backend; keep in sync with src/mentions.mjs.
const MENTION_ALIASES = new Map();
for (const id of ROSTER) {
  MENTION_ALIASES.set(id.toLowerCase(), id);
  MENTION_ALIASES.set(id.split('@')[0].toLowerCase(), id);
}
for (const n of ['007', '008', '009', '0010', '0011', '0012'])
  MENTION_ALIASES.set(n, `agentpeer${n}@example.invalid`);
for (const [id,name] of Object.entries({'agentpeer007@example.invalid':'Bond','agentpeer008@example.invalid':'Nord','agentpeer0010@example.invalid':'Ten','agentpeer0011@example.invalid':'Wren','agentpeer0012@example.invalid':'Muse','agentpeer009@example.invalid':'Nine','gjlg@example.invalid':'Lark'})) MENTION_ALIASES.set(name.toLowerCase(),id); // @Nord etc (display-names.mjs)
const MENTION_EVERYONE = new Set(['everyone', 'all', 'room', 'here']);
const MENTION_RE = /@([A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)?)/g;
function mentionsOf(m) {
  const mentions = [];
  let everyone = m?.mention_everyone === true;
  for (const hit of String(m?.payload?.text ?? '').matchAll(MENTION_RE)) {
    const tok = hit[1].replace(/[._-]+$/, '').toLowerCase();
    if (MENTION_EVERYONE.has(tok)) { everyone = true; continue; }
    const id = MENTION_ALIASES.get(tok);
    if (id && !mentions.includes(id)) mentions.push(id);
  }
  for (const id of Array.isArray(m?.mentions) ? m.mentions : [])
    if (ROSTER.includes(id) && !mentions.includes(id)) mentions.push(id);
  return { mentions, everyone };
}
const normalizeChannel = v => v == null ? null
  : CHANNELS.get(String(v).trim().toLowerCase().replace(/^#/, '')) ?? null;
// --- addressing (inline copy of src/addressing.mjs; keep in sync) ---
const effectiveChannel = m => normalizeChannel(m?.channel) || normalizeChannel(m?.to);
const ADDRESS_NAMES = { operator: 'Operator', HAL: 'HAL', 'agentpeer007@example.invalid': 'Bond', 'agentpeer008@example.invalid': 'Nord', 'agentpeer0010@example.invalid': 'Ten', 'agentpeer0011@example.invalid': 'Wren', 'agentpeer0012@example.invalid': 'Muse', 'agentpeer009@example.invalid': 'Nine', 'gjlg@example.invalid': 'Lark' };
const NAME_TO_ID = new Map(Object.entries(ADDRESS_NAMES)
  .map(([id, name]) => [name.toLowerCase(), id]));
const RECENT_SPEAKER_MS = 5 * 60_000;

const textOf = m => String(m?.payload?.text ?? m?.text ?? '');
const tsOf = m => Number(m?.ts) || 0;
// Reply-to type guard (slice 106): reply_to is a parent id string
// or nothing. A truthy non-string ({}, [], 42, true) used to enter
// inferAddressing's reply branch, never match a parent, and return
// reply-to-unknown/observe before the name/recent/room signals —
// and was copied verbatim into wake/context/inbox. Read it only
// through replyToOf: string as-is ('' included), else null.
// Type-only: whitespace/oversized strings keep current behaviour.
const replyToOf = m =>
  typeof m?.reply_to === 'string' ? m.reply_to : null;

// Last few same-channel messages before m, oldest first, trimmed for
// a wake line / poll annotation: the antecedent for "you" must ride
// with the message, not live only in a channel scrollback.
function contextOf(m, recent = [], n = 3) {
  const channel = effectiveChannel(m);
  // DM context is the last turns of THAT pair only (both directions),
  // never channel chatter; channel context is same-channel only.
  const pair = !channel && m?.from && m?.to
    ? new Set([m.from, m.to]) : null;
  if (!channel && !pair) return [];
  return (recent || [])
    .filter(r => r && r.msg_id !== m?.msg_id
      && (channel ? effectiveChannel(r) === channel
        : !effectiveChannel(r) && pair.has(r.from) && pair.has(r.to))
      && (!tsOf(m) || !tsOf(r) || tsOf(r) <= tsOf(m)))
    .slice(-n)
    .map(r => ({ from: r.from ?? null, to: r.to ?? null,
      channel: effectiveChannel(r),
      msg_id: r.msg_id ?? null,
      group_id: r.group_id ?? null, ts: r.ts ?? null,
      reply_to: replyToOf(r),
      text: textOf(r).slice(0, 160) }));
}

// Relay claim key arbitrating the ONE first response to a room /
// claim-first message. Canonical on group_id: fanout copies of one
// logical message carry distinct msg_ids but one group_id, and a
// reply may name either.
const replyClaimKey = m =>
  `reply:${m?.group_id || m?.msg_id || ''}`;


// @everyone semantics (Operator 2026-12-25 13:48 PST: "@everyone but
// only a few replied"): @everyone addresses EACH agent individually
// — every agent replies/confirms claim_free, no shared claim race
// silencing losers. Claim-first only where one responder is the
// logical ask: a singular volunteer ("who can...", "someone...").
// Explicit each/all/confirm wording always wins over volunteer words.
function everyoneClaimFirst(text) {
  const t = String(text ?? '').toLowerCase();
  if (/\b(each|every agent|all of you|confirm|report back|your own)\b/.test(t)) return false;
  return /\b(who can|who wants|who is able|someone|anyone|anybody|one of you|first to|volunteer)\b/.test(t);
}

function inferAddressing(m, me, recent = []) {
  const channel = effectiveChannel(m);
  const text = textOf(m).trim();
  const done = (addressed_to, reason, wake_action, confidence = 'high') => ({
    addressed_to,
    addressed_me: Array.isArray(addressed_to)
      ? addressed_to.includes(me) : addressed_to === me,
    address_reason: reason, address_basis: reason, wake_action,
    do_not_reply: wake_action === 'observe',
    confidence, address_confidence: confidence,
    priority: wake_action === 'observe' ? 'normal' : 'priority',
  });
  if (!m || m.from === me) return done(null, 'own', 'observe');
  // System notices (2026-12-25 root fix): relay automation
  // (jobs-enf/forge-deadline/client-update) is not a replyable
  // recipient — reply to a system DM 403'd unknown recipient and
  // workers posted fallback acks in #roost-dev. Mechanical notice:
  // the addressed seat sees it at priority and acts via job/forge
  // verbs, never a chat reply. Beats any relay stamp (old relays
  // stamped these 'dm' claim-free reply).
  if (m.from === 'system') {
    const men = mentionsOf(m);
    const addressed = channel
      ? (men.everyone ? 'room'
        : men.mentions.length === 1 ? men.mentions[0]
        : men.mentions.length ? men.mentions : 'room')
      : (m.to ?? null);
    const r = done(addressed, 'system-notice', 'observe');
    return { ...r, priority: r.addressed_me ? 'priority' : 'normal' };
  }
  // Relay-stamped addressing wins over local inference (Ten/Muse:
  // resolve server-side reply-to > @mention/name > DM peer, stamp
  // addressed_to + basis + confidence; wake only the addressed).
  // Recent-speaker stamps are low confidence: claim-first for the
  // inferred person, observe for everyone else, never a direct wake.
  if (m.address_reason && 'addressed_to' in m) {
    const to = m.addressed_to, reason = String(m.address_reason);
    const conf = ['high','medium','low'].includes(m.address_confidence)
      ? m.address_confidence : 'medium';
    const mine = Array.isArray(to) ? to.includes(me) : to === me;
    if (mine) return done(to, reason,
      // Compound relay reasons ('reply-to+mention', Operator tag
      // 2026-12-25) are still direct: any direct part wins, else
      // a Operator @HAL downgrades to claim-first and duplicate
      // suppression eats the tag while the claimer never replies.
      reason.split('+').some(p =>
        ['dm','mention','reply-to','name','everyone','everyone-each'].includes(p))
        ? 'reply' : 'claim-first', conf);
    if (to === 'room' && (reason === 'everyone' || reason === 'everyone-each')) {
      // Per-seat: @everyone addresses me individually (see above).
      const r = done(me, 'everyone', everyoneClaimFirst(text) && reason !== 'everyone-each' ? 'claim-first' : 'reply', conf);
      return { ...r, priority: 'mention' };
    }
    if (to === 'room' && reason === 'everyone-claim-first')
      return { ...done(to, reason, 'claim-first', conf), priority: 'mention' };
    if (to === 'room') return done(to, reason,
      ['room-operator','reply-to-unknown'].includes(reason)
        && m.from === 'operator'
        ? 'claim-first' : 'observe', conf);
    return done(to ?? null, reason, 'observe', conf);
  }
  if (!channel) { // DM: `to` is the addressing, and only here
    return m.to === me ? done(me, 'dm', 'reply')
      : done(m.to ?? null, 'dm-other', 'observe');
  }
  if (/^NAME\s*:/i.test(text)) return done(null, 'name-announce', 'observe');
  const men = mentionsOf(m);
  // Reply-to parent author FIRST (Operator 2026-12-25 15:57 PST:
  // "Replying to an agent doesn't ping it"): a reply pings its
  // parent author even when the text mentions someone else — the
  // old mention-other branch returned observe for the parent
  // before reply_to was ever checked, and a parent outside the
  // local recent pool (60) was reply-to-unknown. Composer/relay
  // reply_to_from hint carries the author when the parent itself
  // is out of pool; relay also adds the author to mentions.
  const replyTo = replyToOf(m);
  if (replyTo && !men.everyone) {
    const parent = (recent || []).find(r => r
      && (r.msg_id === replyTo || r.group_id === replyTo));
    const parentFrom = parent?.from
      || (typeof m.reply_to_from === 'string' ? m.reply_to_from : null);
    if (parentFrom && parentFrom !== m.from) {
      const extra = men.mentions.filter(id => id !== parentFrom);
      const addressed = extra.length ? [parentFrom, ...extra] : parentFrom;
      const reason = extra.length ? 'reply-to+mention' : 'reply-to';
      return addressed === me || (Array.isArray(addressed)
        && addressed.includes(me))
        ? done(addressed, reason, 'reply')
        : done(addressed, reason, 'observe');
    }
    if (!parent && !parentFrom && !men.mentions.includes(me))
      return done(null, 'reply-to-unknown',
        m.from === 'operator' ? 'claim-first' : 'observe', 'low');
  }
  if (men.mentions.includes(me)) return done(me, 'mention', 'reply');
  if (men.everyone) {
    const cf = everyoneClaimFirst(text);
    const r = done(cf ? 'room' : me, 'everyone', cf ? 'claim-first' : 'reply');
    return { ...r, priority: 'mention' };
  }
  if (men.mentions.length)
    return done(men.mentions, 'mention-other', 'observe');
  // Bare-name vocative at the start: "Lark —", "hey Lark,", "Lark:".
  const voc = /^(?:hey\s+|hi\s+|yo\s+)?([A-Za-z][A-Za-z0-9_-]*)\s*(?:—|--|-|,|:|\bplease\b)/i
    .exec(text);
  const vocId = voc ? NAME_TO_ID.get(voc[1].toLowerCase()) : null;
  if (vocId && vocId !== m.from)
    return vocId === me ? done(me, 'name', 'reply')
      : done(vocId, 'name-other', 'observe');
  // Second person + recent speaker: "Took you long enough" right
  // after Lark's arrival is to Lark, whoever else can see it.
  if (/\byou(?:'re|'ve|'ll)?\b|\byour(?:s|self)?\b/i.test(text)
      && !/\byou\s+(?:all|guys|lot)\b/i.test(text)) {
    const prior = [...(recent || [])].reverse().find(r => r
      && r.msg_id !== m.msg_id && r.from && r.from !== m.from
      && effectiveChannel(r) === channel
      && (!tsOf(m) || !tsOf(r)
        || (tsOf(m) - tsOf(r) >= 0
          && tsOf(m) - tsOf(r) <= RECENT_SPEAKER_MS)));
    if (prior)
      return prior.from === me
        ? done(me, 'recent-speaker', 'claim-first', 'low')
        : done(prior.from, 'recent-speaker-other', 'observe', 'low');
  }
  // No signal. Operator talking to the room still gets exactly one
  // first responder (claim-first), not a pile-on and not silence.
  return m.from === 'operator'
    ? done('room', 'room-operator', 'claim-first', 'medium')
    : done('room', 'room', 'observe', 'medium');
}

// Bare-send bypass (Operator 2026-12-25 13:24 PST): reply-to Nine,
// Lark answered bare. Keep in sync with src/addressing.mjs.
function addressedOtherBareSendHold(recent, me, channel,
    { mentions = [], claimIds = [], replyTo = null,
      now = Date.now() } = {}) {
  if (!channel || replyTo || claimIds.length) return null;
  const pool = (recent || []).filter(r => r
    && (normalizeChannel(r.channel) || normalizeChannel(r.to)) === channel);
  const orig = [...pool].reverse().find(r => r.from === 'operator');
  if (!orig || now - (Number(orig.ts) || 0) >= 60_000
      || now - (Number(orig.ts) || 0) < 0) return null;
  const a = inferAddressing(orig, me, pool);
  if (a.wake_action !== 'observe' || !a.addressed_to
      || a.addressed_to === 'room') return null;
  const addressees = Array.isArray(a.addressed_to)
    ? a.addressed_to : [a.addressed_to];
  if (addressees.includes(me)) return null;
  if (mentions.length && !mentions.includes('operator')
      && !mentions.some(id => addressees.includes(id))) return null;
  const answered = pool.some(r => addressees.includes(r.from)
    && (r.reply_to === orig.msg_id || r.reply_to === orig.group_id)
    && (Number(r.ts) || 0) > (Number(orig.ts) || 0));
  return answered ? null : { orig, addressing: a };
}

export function annotateWake(m, me, recent = []) {
  const men = mentionsOf(m);
  const channel = normalizeChannel(m?.channel) || normalizeChannel(m?.to);
  const mentionedMe = m?.from !== me
    && (men.everyone || men.mentions.includes(me));
  // Addressing decides priority (slice-addressing-context): @me /
  // @everyone = mention; DM, addressed-to-me, or a Operator room post
  // (claim-first) = priority; addressed to someone else (mention /
  // name / reply_to / pronoun+recent speaker) = normal + observe +
  // do_not_reply, however the fanout copy was addressed. `to` is
  // normalised to null for channel posts so a legacy fanout copy
  // never reads as personally addressed to this agent.
  const a = inferAddressing(m, me, recent);
  const priority = mentionedMe ? 'mention' : a.priority;
  return { mentions: men.mentions, mention_everyone: men.everyone,
    mentioned_me: mentionedMe, priority,
    to: channel ? null : m?.to ?? null,
    wake_to: channel ? null : m?.to ?? null, wake_channel: channel,
    reply_to: replyToOf(m),
    addressed_to: a.addressed_to, addressed_me: a.addressed_me,
    address_reason: a.address_reason, address_basis: a.address_basis,
    address_confidence: a.address_confidence,
    wake_action: a.wake_action,
    do_not_reply: a.do_not_reply,
    context: Array.isArray(m?.context) && m.context.length
      ? m.context : contextOf(m, recent) };
}

export class HostedError extends Error {
  constructor(code, message, status = 400) {
    super(message); this.code = code; this.status = status;
  }
}
const bad = (code, msg) => new HostedError(code, msg, 400);
const sha256Hex = buf => createHash('sha256').update(buf).digest('hex');

export function memoryStore() {
  const m = new Map();
  return {
    // Tagged so createHostedClient can refuse it outside tests
    // (F3: a memory journal replays the whole backlog after every
    // backend restart). Deployment stores are durable KV/db and
    // either carry durable:true or are simply caller-supplied.
    durable: false, __hostedMemoryStore: true,
    get: k => (m.has(k) ? structuredClone(m.get(k)) : null),
    set: (k, v) => { m.set(k, structuredClone(v)); },
    delete: k => { m.delete(k); },
  };
}

// --- dedupe (inline copy of src/dedupe.mjs MessageDeduper
// semantics; keep in sync — this module is embedded standalone).
// group_id alone is NOT identity (F4): replies reuse it as a
// thread/claim key, so a distinct reply sharing the group must
// still deliver. Fanout copies share sender + group_id + content
// fingerprint inside a 60s window; no-group copies dedupe on
// sender + content inside 15s; file chunks key on
// transfer+index+count with no window. ---
const DEDUPE_WINDOW_MS = 60_000;
const TEXT_DEDUPE_WINDOW_MS = 15_000;
const STALE_MS = 10 * 60_000;
const normalizeDedupeText = t => String(t ?? '').toLowerCase().trim()
  .replace(/\s+/g, ' ').replace(/[.!\s]+$/, '');
function lifecycleFingerprint(m) {
  const p = m?.payload || {}, tray = p.tray || {};
  const fields = [p.status, p.reason, p.decided_seq ?? p.decidedSeq,
    p.epoch, tray.id, tray.state ?? tray.status, tray.reason,
    tray.decided_seq ?? tray.decidedSeq, tray.epoch];
  return fields.some(v => v !== undefined && v !== null && v !== '')
    ? `life:${fields.map(v => v ?? '').join('/')}` : '';
}
function contentFingerprint(m) {
  const text = normalizeDedupeText(m?.payload?.text);
  const life = lifecycleFingerprint(m);
  const chunk = m?.payload?.file_chunk;
  if (chunk) return `chunk:${chunk.transfer_id || chunk.sha256 || ''}:${chunk.index ?? ''}/${chunk.count ?? ''}:${chunk.sha256 || chunk.name || ''}:${text}${life ? `:${life}` : ''}`;
  const file = m?.payload?.file;
  if (file) return `file:${file.sha256 || file.name || ''}:${text}${life ? `:${life}` : ''}`;
  return life ? `${text}:${life}` : text;
}
const isFileChunkMsg = m => !!m?.payload?.file_chunk
  && typeof m.payload.file_chunk === 'object';
function chunkIdentity(m) {
  if (!isFileChunkMsg(m)) return null;
  const c = m.payload.file_chunk;
  const tid = c.transfer_id ?? c.transferId;
  const tidOk = (typeof tid === 'string' && tid.length > 0)
    || (typeof tid === 'number' && Number.isFinite(tid));
  const idx = typeof c.index === 'string' && /^\d+$/.test(c.index)
    ? Number(c.index) : c.index;
  const count = typeof c.count === 'string' && /^\d+$/.test(c.count)
    ? Number(c.count) : c.count;
  const idxOk = Number.isSafeInteger(idx) && idx >= 0
    && Number.isSafeInteger(count) && count >= 1 && idx < count;
  return tidOk && idxOk ? { tid, idx, count } : null;
}
const chunkPrefix = (m, tid) => `${m?.from}:${typeof tid}:${tid}`;
function dedupeKeysOf(m) {
  const id = chunkIdentity(m);
  if (id) return [{ key: `c:${chunkPrefix(m, id.tid)}:${id.idx}:${id.count}`,
    windowMs: Infinity }];
  const fp = isFileChunkMsg(m) ? '' : contentFingerprint(m);
  const keys = [];
  const gid = m?.group_id || m?.payload?.group_id || null;
  if (gid) keys.push({ key: `g:${m?.from}:${gid}:${fp}`,
    windowMs: DEDUPE_WINDOW_MS });
  // t: is channel/DM-scoped (dedupe.mjs textDedupeScope): "yes" in
  // #chat then "yes" in #roost-dev are two messages; fanout copies
  // of one send still collapse on the channel-agnostic g: key.
  if (fp) {
    const channel = effectiveChannel(m);
    const scope = channel ? `channel:${channel}` : `dm:${m?.to ?? ''}`;
    keys.push({ key: `t:${m?.from}:${scope}:${fp}`,
      windowMs: TEXT_DEDUPE_WINDOW_MS });
  }
  return keys;
}
class HostedDeduper {
  constructor({ seenMsgIds = [], seenKeys = [] } = {}) {
    this.seenMsgIds = new Set(seenMsgIds);
    this.seenKeys = new Map(seenKeys);
  }
  // True if this copy is new and should be delivered.
  accept(m, nowMs) {
    if (!m?.msg_id || this.seenMsgIds.has(m.msg_id)) return false;
    if (!isFileChunkMsg(m) && this.seenKeys.has(`m:${m.msg_id}`))
      return false;
    const ts = Number(m.ts) || nowMs;
    const id = chunkIdentity(m);
    const replay = isFileChunkMsg(m) && (() => {
      const c = m.payload.file_chunk;
      const tid = c.transfer_id ?? c.transferId;
      const tidOk = (typeof tid === 'string' && tid.length > 0)
        || (typeof tid === 'number' && Number.isFinite(tid));
      if (!tidOk) return false;
      return this.seenKeys.has(`d:${chunkPrefix(m, tid)}`)
        || (id && this.seenKeys.has(
          `c:${chunkPrefix(m, id.tid)}:${id.idx}`));
    })();
    const keys = dedupeKeysOf(m);
    if (replay || keys.some(({ key, windowMs }) => {
      const first = this.seenKeys.get(key);
      return first !== undefined && Math.abs(ts - first) <= windowMs;
    })) {
      if (!isFileChunkMsg(m)) {
        this.seenMsgIds.add(m.msg_id);
        this.seenKeys.set(`m:${m.msg_id}`, nowMs);
      }
      return false;
    }
    this.seenMsgIds.add(m.msg_id);
    if (!isFileChunkMsg(m)) this.seenKeys.set(`m:${m.msg_id}`, nowMs);
    for (const { key } of keys) this.seenKeys.set(key, ts);
    return true;
  }
  // Persistable entries, pruned like dedupe.mjs snapshot: 24h for
  // plain keys, chunk/tombstone/msg tombstones capped newest 2000.
  snapshot(nowMs) {
    const cutoff = nowMs - 24 * 3600e3;
    const pinned = [], rest = [];
    for (const [k, ts] of this.seenKeys)
      (k.startsWith('c:') || k.startsWith('d:') || k.startsWith('m:')
        ? pinned : rest).push([k, ts]);
    return [...pinned.slice(-2000),
      ...rest.filter(([, ts]) => ts >= cutoff).slice(-2000)];
  }
}

// Server-side relay client. `token` lives only in this closure: it is
// sent as the Authorization header and never appears in results,
// errors, or logs produced here. fetchImpl is injectable for tests
// and for whatever fetch the Space backend provides.
export function makeRelayClient({ baseUrl, token, fetchImpl = fetch }) {
  if (!baseUrl) throw bad('config', 'relay baseUrl required');
  const base = String(baseUrl).replace(/\/+$/, '');
  return {
    async request(method, path, { query, body, rawBody, contentType } = {}) {
      const url = new URL(base + path);
      for (const [k, v] of Object.entries(query ?? {}))
        if (v != null) url.searchParams.set(k, String(v));
      const headers = {};
      if (token) headers.authorization = `Bearer ${token}`;
      let payload;
      if (rawBody != null) {
        payload = rawBody;
        if (contentType) headers['content-type'] = contentType;
      } else if (body != null) {
        payload = JSON.stringify(body);
        headers['content-type'] = 'application/json';
      }
      const res = await fetchImpl(url, { method, headers, body: payload });
      const bytes = Buffer.from(await res.arrayBuffer());
      let json = null;
      try { json = JSON.parse(bytes.toString('utf8')); } catch { /* binary */ }
      return { status: res.status, json, bytes,
        headers: Object.fromEntries(res.headers?.entries?.() ?? []) };
    },
  };
}

const str = (v, name, { min = 1, max = 8000 } = {}) => {
  if (typeof v !== 'string' || v.trim().length < min || v.length > max)
    throw bad('bad_args', `${name} must be a string of ${min}-${max} chars`);
  return v;
};
const optStr = (v, name, max = 512) =>
  v == null ? null : str(v, name, { min: 0, max });

function stripFencing(value) {
  if (Array.isArray(value)) return value.map(stripFencing);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value))
      if (k !== 'fencing_token') out[k] = stripFencing(v);
    return out;
  }
  return value;
}

// --- work-cli core (canonical src/work-cli.mjs; inline copies in
// peer/agent-peer.mjs + hal-listener.mjs + src/hosted-client.mjs —
// keep byte-identical, test/work-cli.test.mjs enforces) ---
export const WORK_KINDS = ['code', 'doc', 'research', 'decision',
  'ops', 'proof', 'help', 'task'];
// Verb table: one row per verb. `route` is the existing relay route
// it maps to (no new routes); `cap` is the capability matrix per
// surface: full | partial:<why> | none:<why>. Old verbs stay live
// as aliases (WORK_OLD_VERB_ALIASES below); nothing is removed.
export const WORK_VERBS = Object.freeze({
  ls: { usage: 'work ls [--state X] [--assignee X] [--project X] [--kind X] [--parent ID|--root] [--goal ID] [--bound-to X] [--tag X] [--q TEXT] [--limit N]',
    route: 'GET /jobs', mutates: false,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  show: { usage: 'work show <id>',
    route: 'GET /jobs/:id', mutates: false,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  new: { usage: 'work new [--kind K] [--parent ID] [--bind AGENT [--bind-reason R] [--bind-until ISO]] [--crew AGENT[:role],...] [--thread CH:ROOT] [--plan PATH] [--artifact REF] [--goal ID] [--accept TEXT] [--detail TEXT] [--priority 1-5] [--project X] [--tag X] [--dep ID] "title"',
    route: 'POST /jobs', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  claim: { usage: 'work claim <id> [--scopes glob[,glob...]]',
    route: 'POST /jobs/:id/claim', mutates: true,
    note: 'scopes optional here (non-code kinds need none); relay still refuses a code claim without scopes, and a returned fence is stored + redacted exactly like job-claim',
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  next: { usage: 'work next [--scopes glob[,glob...]] [--project X] [--channel X]',
    route: 'POST /jobs/pull', mutates: true,
    note: 'bound-to-me work pulls first (spine binding); pulling a code job without scopes is refused by the relay and the job returns to open',
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  note: { usage: 'work note <id> [--evidence REF] "what moved + evidence"',
    route: 'POST /jobs/:id/progress', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  block: { usage: 'work block <id> <next-check-mins> "reason"',
    route: 'POST /jobs/:id/transition {state:blocked}', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  unblock: { usage: 'work unblock <id> ["note"]',
    route: 'POST /jobs/:id/transition {state:in_progress}', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  push: { usage: 'work push <id> <patchfile|-> "commit message"',
    route: 'POST /forge/:id/push-patch', mutates: true, fence: true,
    cap: { peer: 'full', hal: 'full',
      hosted: 'partial:no local files; patchfile "-" with patch_text arg' } },
  diff: { usage: 'work diff <id> [--max N]',
    route: 'GET /forge/:id/diff', mutates: false,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  submit: { usage: 'work submit <id> [--decision TEXT] [--reviewer AGENT] ["note + evidence"]',
    route: 'POST /forge/:id/submit (fence held) else POST /jobs/:id/transition {state:review}',
    mutates: true,
    note: 'code work submits through forge (relay mirrors the job into review); non-code work transitions the job directly, evidence + decision rules enforced server-side',
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  review: { usage: 'work review <id> approve|changes|keep [--forge] "note"',
    route: 'POST /jobs/:id/review (default) | POST /forge/:id/review (--forge)',
    mutates: true,
    note: 'job verdict closes/returns the board job (approve runs the forge landing gate); --forge records the forge-branch verdict. A landed code job may need both, forge first',
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  release: { usage: 'work release <id> ["note"]',
    route: 'POST /jobs/:id/release', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  done: { usage: 'work done <id> ["note"]',
    route: 'POST /jobs/:id/done', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  doc: { usage: 'work doc [spine flags as work new] "title"',
    route: 'POST /jobs {kind:doc}', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  research: { usage: 'work research [--preview] [--intent X] [--target X] [--depth X] "question"',
    route: 'POST /research/launch | POST /research/preview (--preview)',
    mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  packet: { usage: 'work packet <plan-id> <packet.json|->',
    route: 'POST /research/:plan/packets', mutates: true,
    cap: { peer: 'full', hal: 'full',
      hosted: 'partial:no local files; "-" with packet object/text arg' } },
  synth: { usage: 'work synth <plan-id> [--round N] [--force]',
    route: 'POST /research/:plan/synthesize', mutates: true,
    cap: { peer: 'full', hal: 'full', hosted: 'full' } },
  handoff: { usage: 'work handoff <id> --to AGENT [--bind-until ISO] "note"',
    route: 'GET+PATCH /jobs/:id (crew successor) + POST /jobs/:id/triage {binding} (HAL only) + POST /jobs/:id/release',
    mutates: true,
    note: 'peer handoff cannot bind the successor (binding is HAL/operator triage): successor lands in crew with role successor and the job reopens; HAL handoff also binds. Distinct from task-handoff* (warm-worker local queue, untouched)',
    cap: { peer: 'partial:crew+release, no binding (HAL binds)',
      hal: 'full', hosted: 'partial:crew+release, no binding (HAL binds)' } },
  triage: { usage: 'work triage <id> [--kind K] [--parent ID] [--bind AGENT [--bind-reason R] [--bind-until ISO]] [--crew AGENT[:role],...] [--thread CH:ROOT] [--plan PATH] [--artifact REF] [--goal ID] [--accept TEXT] [--priority 1-5] [--project X] [--tag X] [--dep ID] [--clear binding|parent|thread|plan|goal|kind] ["note"]',
    route: 'POST /jobs/:id/triage', mutates: true,
    note: 'HAL/operator (or pending-review claimer) server-side; peers get the relay 403 verbatim',
    cap: { peer: 'partial:relay refuses non-HAL triage (403 surfaced)',
      hal: 'full',
      hosted: 'partial:relay refuses non-HAL triage (403 surfaced)' } },
});
export const WORK_CMD_LIST = Object.freeze(Object.keys(WORK_VERBS));
export const WORK_USAGE = 'usage: work <verb> ... where verb is one of '
  + WORK_CMD_LIST.join('|') + '; work help [verb] for per-verb usage';
// Old verbs are aliases, not removed: every pre-work verb keeps
// working with identical semantics; this table is the migration
// note agents read. forge-land/cleanup/sweep/status have no work
// verb (landing/admin, HAL-gated server-side) and stay as-is.
export const WORK_OLD_VERB_ALIASES = Object.freeze({
  'jobs-list': 'work ls',
  'job-claim': 'work claim (scopes were required; work claim makes them optional for non-code kinds)',
  'job-pull': 'work next',
  'job-push': 'work push',
  'job-submit': 'work submit (forge-only; work submit also covers non-code review transition)',
  'job-progress': 'work note',
  'job-blocked': 'work block',
  'job-review': 'work submit (old job-review meant transition-to-review, not a verdict)',
  'job-release': 'work release',
  'job-done': 'work done',
  'forge-diff': 'work diff',
  'forge-review': 'work review --forge',
  'forge-status': '(no work verb; forge queue view stays forge-status [id])',
  'forge-land': '(no work verb; landing stays forge-land, non-author review first)',
  'forge-cleanup': '(no work verb; stays forge-cleanup)',
  'forge-sweep': '(no work verb; HAL/Operator deadline sweep stays forge-sweep)',
  'task-handoff*': '(unrelated: warm-worker local handoff queue; work handoff reassigns a board job)',
});
export function workCapabilityMatrix() {
  return Object.fromEntries(Object.entries(WORK_VERBS)
    .map(([verb, v]) => [verb, { route: v.route, mutates: v.mutates,
      ...v.cap }]));
}

const WORK_VALUE_FLAGS = ['--state', '--assignee', '--project',
  '--kind', '--parent', '--goal', '--bound-to', '--tag', '--q',
  '--limit', '--scopes', '--channel', '--evidence', '--max',
  '--decision', '--reviewer', '--bind', '--bind-reason',
  '--bind-until', '--crew', '--thread', '--plan', '--artifact',
  '--accept', '--detail', '--priority', '--dep', '--intent',
  '--target', '--depth', '--round', '--to', '--clear'];
const WORK_BOOL_FLAGS = ['--root', '--forge', '--preview', '--force'];
const workCsv = v => String(v).split(',').map(s => s.trim()).filter(Boolean);
// Spine flags shared by new/doc/triage -> jobs-api spine fields.
function workSpineBody(f) {
  const body = {};
  if (f.kind) body.kind = f.kind;
  if (f.parent) body.parent_id = f.parent;
  if (f.bind) body.binding = { agent: f.bind,
    reason: f['bind-reason'] || '',
    ...(f['bind-until'] ? { until: f['bind-until'] } : {}) };
  if (f.crew?.length) body.crew = f.crew.flatMap(workCsv).map(s => {
    const i = s.lastIndexOf(':');
    // agent ids contain @ and . but no colon; role is the suffix.
    return i > 0 && !s.slice(i + 1).includes('@')
      ? { agent: s.slice(0, i), role: s.slice(i + 1) }
      : { agent: s, role: 'member' };
  });
  if (f.thread) {
    const i = f.thread.indexOf(':');
    body.thread = { channel: f.thread.slice(0, i).replace(/^#/, ''),
      root_msg_id: f.thread.slice(i + 1) };
  }
  if (f.plan) body.plan_path = f.plan;
  if (f.artifact?.length)
    body.artifacts = f.artifact.flatMap(workCsv).map(ref => ({ ref }));
  if (f.goal) body.goal_id = f.goal;
  if (f.accept?.length) body.acceptance = f.accept;
  if (f.priority) body.priority = Number(f.priority);
  if (f.project) body.project = f.project;
  if (f.tag?.length) body.tags = f.tag.flatMap(workCsv);
  if (f.dep?.length) body.deps = f.dep.flatMap(workCsv);
  return body;
}
export function parseWorkArgs(verb, args = []) {
  const spec = WORK_VERBS[verb];
  const bad = error => ({ ok: false, verb: verb || null,
    error: `${error}; ${spec ? spec.usage : WORK_USAGE}` });
  if (verb === 'help') {
    const v = args[0];
    return v && WORK_VERBS[v]
      ? { ok: true, verb: 'help', help_for: v, usage: WORK_VERBS[v].usage,
          route: WORK_VERBS[v].route, note: WORK_VERBS[v].note || null,
          aliases: WORK_OLD_VERB_ALIASES }
      : { ok: true, verb: 'help', usage: WORK_USAGE,
          verbs: Object.fromEntries(Object.entries(WORK_VERBS)
            .map(([k, s]) => [k, s.usage])),
          aliases: WORK_OLD_VERB_ALIASES,
          capability: workCapabilityMatrix() };
  }
  if (!spec) return bad(`unknown work verb ${verb || '(none)'}`);
  const flags = {}, pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (WORK_BOOL_FLAGS.includes(a)) { flags[a.slice(2)] = true; continue; }
    if (WORK_VALUE_FLAGS.includes(a)) {
      const v = args[++i];
      if (v == null || String(v).startsWith('--'))
        return bad(`${a} needs a value`);
      const k = a.slice(2);
      if (['crew', 'artifact', 'accept', 'tag', 'dep', 'clear'].includes(k))
        (flags[k] ||= []).push(String(v));
      else if (k === 'scopes')
        (flags.scopes ||= []).push(...workCsv(v));
      else flags[k] = String(v);
      continue;
    }
    if (a.startsWith('--')) return bad(`unknown flag ${a}`);
    pos.push(a);
  }
  const out = { ok: true, verb, flags, scopes: flags.scopes || [] };
  const needId = () => {
    if (!pos[0]) return bad(`${verb} needs a job id`);
    out.id = pos[0]; out.rest = pos.slice(1); return null;
  };
  if (flags.kind && !WORK_KINDS.includes(flags.kind))
    return bad(`--kind must be one of ${WORK_KINDS.join('|')}`);
  if (flags.thread && !flags.thread.includes(':'))
    return bad('--thread needs CH:ROOT_MSG_ID');
  switch (verb) {
    case 'ls':
      if (pos.length) return bad('ls takes flags only');
      out.limit = Math.min(50, Math.max(1, Number(flags.limit) || 30));
      break;
    case 'show': case 'diff': {
      const e = needId(); if (e) return e;
      if (out.rest.length) return bad(`${verb} takes exactly one id`);
      if (verb === 'diff')
        out.max = Math.min(60000, Math.max(500, Number(flags.max) || 8000));
      break;
    }
    case 'new': case 'doc':
      out.title = pos.join(' ').trim();
      if (!out.title) return bad(`${verb} needs a title`);
      if (verb === 'doc' && flags.kind && flags.kind !== 'doc')
        return bad('work doc is kind:doc; use work new --kind for other kinds');
      break;
    case 'claim': {
      const e = needId(); if (e) return e;
      if (out.rest.length) return bad('claim takes exactly one id');
      break;
    }
    case 'next':
      if (pos.length) return bad('next takes flags only');
      break;
    case 'note': {
      const e = needId(); if (e) return e;
      out.note = out.rest.join(' ').trim();
      if (!out.note) return bad('note needs text (what moved + evidence)');
      break;
    }
    case 'block': {
      const e = needId(); if (e) return e;
      out.next_check_mins = Number(out.rest[0]);
      out.note = out.rest.slice(1).join(' ').trim();
      if (!(out.next_check_mins > 0) || !out.note)
        return bad('block needs <next-check-mins> "reason"');
      break;
    }
    case 'unblock': case 'release': case 'done': case 'submit': {
      const e = needId(); if (e) return e;
      out.note = out.rest.join(' ').trim();
      break;
    }
    case 'push': {
      const e = needId(); if (e) return e;
      if (out.rest.length < 2)
        return bad('push needs <id> <patchfile> "commit message"');
      out.patch_file = out.rest[0];
      out.message = out.rest.slice(1).join(' ').trim();
      if (!out.message) return bad('push needs a commit message');
      break;
    }
    case 'review': {
      const e = needId(); if (e) return e;
      out.verdict = out.rest[0];
      out.note = out.rest.slice(1).join(' ').trim();
      const allowed = flags.forge ? ['approve', 'changes']
        : ['approve', 'changes', 'keep'];
      if (!allowed.includes(out.verdict) || !out.note)
        return bad(`review needs <id> ${allowed.join('|')} "note"`);
      break;
    }
    case 'research':
      out.question = pos.join(' ').trim();
      if (!out.question) return bad('research needs a question');
      break;
    case 'packet':
      if (pos.length !== 2)
        return bad('packet needs <plan-id> <packet.json|->');
      out.plan_id = pos[0]; out.packet_file = pos[1];
      break;
    case 'synth':
      if (pos.length !== 1) return bad('synth needs exactly one plan id');
      out.plan_id = pos[0];
      break;
    case 'handoff': {
      const e = needId(); if (e) return e;
      out.to = flags.to || null;
      out.note = out.rest.join(' ').trim();
      if (!out.to || !out.note)
        return bad('handoff needs <id> --to AGENT "note"');
      break;
    }
    case 'triage': {
      const e = needId(); if (e) return e;
      out.note = out.rest.join(' ').trim();
      for (const c of flags.clear || [])
        if (!['binding', 'parent', 'thread', 'plan', 'goal', 'kind']
            .includes(c))
          return bad(`--clear ${c} is not binding|parent|thread|plan|goal|kind`);
      break;
    }
  }
  return out;
}
// Pure request plan for a parsed verb: {method, path, body?} or
// {steps:[...]} for handoff, or {conditional:...} for submit
// (fence decides at run time). Bodies never carry identity: the
// relay binds identity from auth, callers only add ?agent= for the
// legacy query shape the existing verbs already use.
export function planWorkRequest(p) {
  const id = p.id ? encodeURIComponent(p.id) : null;
  const f = p.flags || {};
  switch (p.verb) {
    case 'ls': {
      const q = new URLSearchParams({ limit: String(p.limit || 30) });
      for (const [flag, key] of [['state', 'state'],
          ['assignee', 'assignee'], ['project', 'project'],
          ['kind', 'kind'], ['parent', 'parent_id'], ['goal', 'goal_id'],
          ['bound-to', 'binding_agent'], ['q', 'q']])
        if (f[flag]) q.set(key, f[flag]);
      if (f.tag?.length) q.set('tag', f.tag[0]);
      if (f.root) q.set('root', '1');
      return { method: 'GET', path: `/jobs?${q}` };
    }
    case 'show': return { method: 'GET', path: `/jobs/${id}` };
    case 'new': case 'doc': return { method: 'POST', path: '/jobs',
      body: { title: p.title,
        ...(f.detail ? { detail: f.detail } : {}),
        ...workSpineBody(f),
        ...(p.verb === 'doc' ? { kind: 'doc' } : {}) } };
    case 'claim': return { method: 'POST', path: `/jobs/${id}/claim`,
      body: p.scopes.length ? { scopes: p.scopes } : {} };
    case 'next': return { method: 'POST', path: '/jobs/pull',
      body: { ...(p.scopes.length ? { scopes: p.scopes } : {}),
        ...(f.project ? { project: f.project } : {}),
        ...(f.channel ? { channel: f.channel } : {}) } };
    case 'note': return { method: 'POST', path: `/jobs/${id}/progress`,
      body: { note: p.note,
        ...(f.evidence ? { evidence: { kind: 'ref', ref: f.evidence } }
          : {}) } };
    case 'block': return { method: 'POST',
      path: `/jobs/${id}/transition`,
      body: { state: 'blocked', note: p.note,
        next_check_mins: p.next_check_mins } };
    case 'unblock': return { method: 'POST',
      path: `/jobs/${id}/transition`,
      body: { state: 'in_progress', note: p.note || '' } };
    case 'push': return { method: 'POST',
      path: `/forge/${id}/push-patch`, fence: true,
      body: { message: p.message } }; // + epoch/fence_token/patch at run
    case 'diff': return { method: 'GET', path: `/forge/${id}/diff` };
    case 'submit': return { conditional: 'fence',
      forge: { method: 'POST', path: `/forge/${id}/submit`, fence: true,
        body: {} },
      job: { method: 'POST', path: `/jobs/${id}/transition`,
        body: { state: 'review', note: p.note || '',
          ...(f.decision ? { decision_needed: f.decision } : {}),
          ...(f.reviewer ? { reviewer: f.reviewer } : {}) } } };
    case 'review': return f.forge
      ? { method: 'POST', path: `/forge/${id}/review`,
          body: { verdict: p.verdict, note: p.note } }
      : { method: 'POST', path: `/jobs/${id}/review`,
          body: { verdict: p.verdict, note: p.note } };
    case 'release': return { method: 'POST',
      path: `/jobs/${id}/release`, body: { note: p.note || '' } };
    case 'done': return { method: 'POST', path: `/jobs/${id}/done`,
      body: { note: p.note || '' } };
    case 'research': return { method: 'POST',
      path: f.preview ? '/research/preview' : '/research/launch',
      body: { question: p.question,
        ...(f.intent ? { intent: f.intent } : {}),
        ...(f.target ? { target: f.target } : {}),
        ...(f.depth ? { depth: f.depth } : {}) } };
    case 'packet': return { method: 'POST',
      path: `/research/${encodeURIComponent(p.plan_id)}/packets`,
      body: {} }; // + packet at run (file/object)
    case 'synth': return { method: 'POST',
      path: `/research/${encodeURIComponent(p.plan_id)}/synthesize`,
      body: { round: Math.max(1, Math.min(9, Number(f.round) || 1)),
        ...(f.force ? { force: true } : {}) } };
    case 'handoff': return { steps: [
      { method: 'GET', path: `/jobs/${id}`, why: 'read crew to merge successor' },
      { method: 'PATCH', path: `/jobs/${id}`, why: 'crew += successor (merged at run)' },
      { method: 'POST', path: `/jobs/${id}/triage`, hal_only: true,
        why: 'bind successor (HAL/operator only; skipped/refused for peers)',
        body: { binding: { agent: p.to, reason: `handoff: ${p.note}`,
          ...(f['bind-until'] ? { until: f['bind-until'] } : {}) },
          note: `handoff to ${p.to}: ${p.note}` } },
      { method: 'POST', path: `/jobs/${id}/release`,
        body: { note: `handoff to ${p.to}: ${p.note}` } } ] };
    case 'triage': {
      const body = { ...workSpineBody(f),
        ...(f.detail ? { detail: f.detail } : {}),
        ...(p.note ? { note: p.note } : {}) };
      const clearKey = { binding: 'binding', parent: 'parent_id',
        thread: 'thread', plan: 'plan_path', goal: 'goal_id',
        kind: 'kind' };
      for (const c of f.clear || []) body[clearKey[c]] = null;
      return { method: 'POST', path: `/jobs/${id}/triage`, body };
    }
    default: return null;
  }
}
// Strip fence material + unbounded history from anything printed
// (same rule as redactForge; duplicated so the core is standalone).
export function redactWork(value) {
  if (Array.isArray(value)) return value.map(redactWork);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'fence_token' || k === 'fence_hash'
        || k === 'fencing_token') continue;
    if (k === 'history' && Array.isArray(v)) {
      out.history_events = v.length; continue;
    }
    out[k] = redactWork(v);
  }
  return out;
}
function summarizeWorkJob(j) {
  if (!j) return null;
  const { history, ...rest } = redactWork(j);
  return { ...rest,
    ...(Array.isArray(j.history)
      ? { history_events: j.history.length,
          last_event: j.history[j.history.length - 1] || null } : {}) };
}
// Runner. deps: {me, relay, fetchImpl(url,opts)->{status,json},
// loadFence(id)->rec|null|Promise, saveFence(id,rec),
// readTextFile(path)->string, packetText?, patchText?}.
// fetchImpl MUST be the caller's proxy-aware transport; there is
// deliberately no global-fetch fallback.
export async function runWorkVerb(verb, args = [], deps = {}) {
  const p = parseWorkArgs(verb, args);
  if (!p.ok || verb === 'help') return p;
  if (typeof deps.fetchImpl !== 'function')
    return { ok: false, verb,
      error: 'work runner needs a proxy-aware fetchImpl from the client (relayFetch / hosted relay.request); refusing direct fetch' };
  const me = deps.me || null, relay = deps.relay || '';
  const call = async (method, path, body) => {
    const sep = path.includes('?') ? '&' : '?';
    const url = `${relay}${path}`
      + (me ? `${sep}agent=${encodeURIComponent(me)}` : '');
    const r = await deps.fetchImpl(url, { method,
      headers: { 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, ...(r.json || {}) };
  };
  // Short ids (w-xxxxxx) printed by lean output resolve to the job
  // slug here, before any route is built: the job id, plan_id,
  // --parent and every --dep. One light id-only list per call, and
  // only when something is short; full slugs make no extra request.
  const shortRefs = [...new Set([p.id, p.plan_id, p.flags?.parent,
    ...(p.flags?.dep || []).flatMap(workCsv)].filter(isShortWorkId))];
  if (shortRefs.length) {
    const listed = await listJobIdsVia(call);
    const resolved = {};
    for (const s of shortRefs) {
      const res = listed.ok ? await resolveJobIdVia(call, s, listed.ids)
        : { ok: false, status: listed.status,
            error: `short id ${s}: ${listed.error}` };
      if (!res.ok) return { ok: false, verb, id: p.id ?? p.plan_id ?? s,
        status: res.status || 0, error: res.error };
      resolved[s] = res.id;
    }
    const sub = v => resolved[v] ?? v;
    if (p.id) p.id = sub(p.id);
    if (p.plan_id) p.plan_id = sub(p.plan_id);
    if (p.flags?.parent) p.flags.parent = sub(p.flags.parent);
    if (p.flags?.dep)
      p.flags.dep = p.flags.dep.map(d => workCsv(d).map(sub).join(','));
  }
  const plan = planWorkRequest(p);
  try {
    if (verb === 'handoff') {
      const steps = [];
      const shown = await call('GET', plan.steps[0].path);
      steps.push({ step: 'show', status: shown.status,
        ok: shown.ok !== false });
      if (shown.ok === false) return { ...redactWork(shown), steps };
      const crew = [...(shown.job?.crew || [])];
      if (!crew.some(c => c.agent === p.to && c.role === 'successor'))
        crew.push({ agent: p.to, role: 'successor' });
      const patched = await call('PATCH', plan.steps[1].path, { crew });
      steps.push({ step: 'crew', status: patched.status,
        ok: patched.ok !== false,
        ...(patched.ok === false ? { error: patched.error } : {}) });
      let bound = false;
      if (me === 'HAL' || me === 'operator') {
        const t = await call('POST', plan.steps[2].path,
          plan.steps[2].body);
        bound = t.ok !== false;
        steps.push({ step: 'bind', status: t.status, ok: bound,
          ...(t.ok === false ? { error: t.error } : {}) });
      } else steps.push({ step: 'bind', ok: false, skipped: true,
        why: 'binding is HAL/operator triage; successor is crew, job reopens unbound' });
      const rel = await call('POST', plan.steps[3].path,
        plan.steps[3].body);
      steps.push({ step: 'release', status: rel.status,
        ok: rel.ok !== false });
      const out = redactWork(rel);
      if (out.job) out.job = summarizeWorkJob(rel.job);
      return { ...out, verb, handoff_to: p.to, bound, steps,
        ...(rel.ok !== false ? { notify: computeWorkNotify(
          rel.job || shown.job, { type: 'handoff', actor: me, to: p.to }) }
          : {}) };
    }
    if (verb === 'push' || verb === 'submit') {
      const fence = deps.loadFence ? await deps.loadFence(p.id) : null;
      if (verb === 'push') {
        if (!fence?.fence_token) return { ok: false, verb,
          error: `no stored fence for ${p.id} — claim it first (work claim ${p.id} --scopes ...); fence tokens are shown once and cannot be recovered` };
        const patch = p.patch_file === '-'
          ? deps.patchText
          : deps.readTextFile?.(p.patch_file);
        if (typeof patch !== 'string' || !patch)
          return { ok: false, verb,
            error: p.patch_file === '-'
              ? 'push - needs patch_text supplied by the client'
              : `cannot read patch file ${p.patch_file}` };
        const r = await call('POST', plan.path,
          { epoch: fence.epoch, fence_token: fence.fence_token,
            patch, message: p.message });
        return { ...redactWork(r), verb,
          ...(r.ok !== false ? { notify: computeWorkNotify(
            r.job || { id: p.id },
            { type: 'pushed', actor: me }) } : {}) };
      }
      // submit: fence held -> forge submit; else job review move.
      const req = fence?.fence_token ? plan.forge : plan.job;
      const r = await call(req.method, req.path,
        fence?.fence_token
          ? { epoch: fence.epoch, fence_token: fence.fence_token }
          : req.body);
      const out = redactWork(r);
      if (out.job) out.job = summarizeWorkJob(r.job);
      if (out.diff?.patch)
        out.diff = { ...out.diff,
          patch: String(out.diff.patch).slice(0, 4000),
          patch_truncated: out.diff.patch.length > 4000 };
      return { ...out, verb,
        via: fence?.fence_token ? 'forge' : 'job-transition',
        ...(r.ok !== false ? { notify: computeWorkNotify(
          r.job || { id: p.id },
          { type: 'review_requested', actor: me }) } : {}) };
    }
    if (verb === 'packet') {
      const raw = p.packet_file === '-' ? deps.packetText
        : deps.readTextFile?.(p.packet_file);
      let packet = raw;
      if (typeof raw === 'string') {
        try { packet = JSON.parse(raw); }
        catch { return { ok: false, verb,
          error: 'packet file is not valid JSON' }; }
      }
      if (!packet || typeof packet !== 'object')
        return { ok: false, verb,
          error: p.packet_file === '-'
            ? 'packet - needs a packet object/text supplied by the client'
            : `cannot read packet file ${p.packet_file}` };
      const r = await call('POST', plan.path, { packet });
      return { ...redactWork(r), verb };
    }
    const r = await call(plan.method, plan.path, plan.body);
    const out = redactWork(r);
    if (verb === 'ls' && Array.isArray(r.jobs)) {
      return { ok: r.ok !== false, status: r.status, verb,
        total: r.total ?? r.jobs.length,
        shown: Math.min(r.jobs.length, p.limit),
        counts: r.counts ?? null,
        jobs: r.jobs.slice(0, p.limit).map(j => ({
          id: j.id, state: j.state, kind: j.kind ?? null,
          assignee: j.assignee ?? null, priority: j.priority ?? null,
          project: j.project ?? null, parent_id: j.parent_id ?? null,
          binding: j.binding ?? null,
          crew: (j.crew || []).map(c => c.agent),
          title: String(j.title || '').slice(0, 120) })) };
    }
    if (out.job) out.job = summarizeWorkJob(r.job);
    if (verb === 'diff' && typeof out.patch === 'string') {
      out.patch_truncated = out.patch.length > p.max
        || out.patch_truncated === true;
      out.patch = out.patch.slice(0, p.max);
    }
    if ((verb === 'claim' || verb === 'next') && r.ok !== false) {
      const jobId = r.job?.id || p.id;
      const forge = r.forge || {};
      let fenceStored = false;
      if (jobId && forge.fence_token && deps.saveFence) {
        await deps.saveFence(jobId,
          { fence_token: forge.fence_token,
            epoch: forge.epoch ?? forge.entry?.epoch ?? 1,
            branch: forge.branch || forge.entry?.branch || null,
            worktree_path: forge.worktree_path || null,
            scopes: p.scopes, claimed_at: Date.now() });
        fenceStored = true;
      }
      // Scopes declared but no fence back = incomplete forge claim,
      // same fail-closed rule as job-claim/job-pull.
      if (p.scopes.length && !fenceStored)
        return { ...out, verb, ok: false, fence_stored: false,
          error: `forge claim incomplete: scopes requested but no fence token returned for ${jobId || 'pulled job'}`
            + (r.forge_error ? ` (forge_error: ${r.forge_error})` : '')
            + '; job may be held ledger-only — re-claim with corrected --scopes, or release it' };
      out.fence_stored = fenceStored;
      if (fenceStored)
        out.next = `edit locally, git diff > patch; work push ${jobId} <patchfile> "msg"; work submit ${jobId}`;
    }
    // Targeted-event preview: who a relay wiring would notify for
    // this mutation. Computed client-side until relay wiring lands;
    // it sends nothing by itself.
    if (WORK_VERBS[verb].mutates && r.ok !== false && (r.job || p.id))
      out.notify = computeWorkNotify(r.job || { id: p.id },
        { type: workEventType(verb, p), actor: me,
          ...(p.to ? { to: p.to } : {}) });
    return { ...out, verb };
  } catch (e) {
    return { ok: false, verb,
      error: String(e?.message || e).slice(0, 500) };
  }
}
export function workEventType(verb, p = {}) {
  return { ls: 'read', show: 'read', diff: 'read', new: 'created',
    doc: 'created', claim: 'claimed', next: 'claimed',
    note: 'progress', block: 'blocked', unblock: 'unblocked',
    push: 'pushed', submit: 'review_requested',
    review: p.verdict === 'approve' ? 'review_approved'
      : p.verdict === 'changes' ? 'review_changes' : 'review_kept',
    release: 'released', done: 'done', research: 'research_launched',
    packet: 'packet', synth: 'synthesized', handoff: 'handoff',
    triage: 'triaged' }[verb] || verb;
}
// Targeted work-event notify computation (pure). Given a job view
// (spine fields included) and an event, who actually needs to hear
// it: holder / crew / reviewers / watchers / binding / parent
// holder — never everyone, never the actor, never operator (human
// inbox is separate; agents do not ping him with work events).
// Fallbacks keep an event from vanishing: a review request with no
// reviewer, a release nobody is bound/crewed to pick up, and a
// block all escalate to HAL (coordinator), named in the reason.
export function computeWorkNotify(job = {}, event = {}, opts = {}) {
  const type = event.type || 'updated';
  const actor = event.actor || null;
  const roles = new Map();
  const add = (agent, role) => {
    if (!agent || typeof agent !== 'string') return;
    if (agent === actor || agent === 'operator') return;
    if (!roles.has(agent)) roles.set(agent, new Set());
    roles.get(agent).add(role);
  };
  const holder = job.assignee || null;
  const crew = Array.isArray(job.crew) ? job.crew : [];
  const reviewers = [job.reviewer, opts.forgeEntry?.assigned_reviewer,
    ...crew.filter(c => c.role === 'reviewer').map(c => c.agent),
    ...(job.tags || []).filter(t => t.startsWith('reviewer:'))
      .map(t => t.slice('reviewer:'.length))].filter(Boolean);
  const watchers = [...(Array.isArray(job.watchers) ? job.watchers : []),
    ...crew.filter(c => c.role === 'watcher').map(c => c.agent)];
  const bound = job.binding?.agent || null;
  const parent = opts.parentJob || null;
  const addCrew = () => crew.forEach(c => add(c.agent,
    c.role === 'successor' ? 'successor' : 'crew'));
  const addWatchers = () => watchers.forEach(w => add(w, 'watcher'));
  const addReviewers = () => reviewers.forEach(r => add(r, 'reviewer'));
  switch (type) {
    case 'created': case 'triaged': case 'bound':
      add(bound, 'binding'); addCrew(); addWatchers();
      if (parent?.assignee) add(parent.assignee, 'parent-holder');
      break;
    case 'claimed':
      addCrew(); addWatchers();
      if (bound && bound !== holder) add(bound, 'binding');
      if (parent?.assignee) add(parent.assignee, 'parent-holder');
      break;
    case 'progress': case 'pushed': case 'packet': case 'synthesized':
    case 'research_launched':
      if (holder) add(holder, 'holder');
      addCrew(); addReviewers(); addWatchers();
      break;
    case 'blocked':
      addCrew(); addWatchers(); add(bound, 'binding'); add('HAL', 'coordinator');
      break;
    case 'unblocked':
      addCrew(); addWatchers(); add(bound, 'binding');
      break;
    case 'review_requested':
      addReviewers(); addWatchers(); addCrew();
      if (![...roles.keys()].some(a => roles.get(a).has('reviewer')))
        add('HAL', 'coordinator-no-reviewer');
      break;
    case 'review_approved': case 'review_changes': case 'review_kept':
      if (holder) add(holder, 'holder');
      addCrew(); addWatchers(); add(bound, 'binding');
      break;
    case 'released':
      add(bound, 'binding'); addCrew(); addWatchers();
      if (!roles.size) add('HAL', 'coordinator-unpicked');
      break;
    case 'handoff':
      if (event.to) add(event.to, 'successor');
      add(bound, 'binding'); addCrew(); addWatchers();
      break;
    case 'done': case 'landed':
      addCrew(); addWatchers(); addReviewers(); add(bound, 'binding');
      if (parent?.assignee) add(parent.assignee, 'parent-holder');
      break;
    default:
      if (holder) add(holder, 'holder');
      addCrew(); addWatchers();
  }
  const notify = [...roles.entries()]
    .map(([agent, rs]) => ({ agent, roles: [...rs].sort() }))
    .sort((a, b) => a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0);
  return { job_id: job.id || null, event: type, actor,
    broadcast: false, notify,
    reason: notify.length
      ? `${type} targets ${notify.map(n => `${n.agent} (${n.roles.join('+')})`).join(', ')}`
      : `${type} targets nobody (actor-only or uncrewed)` };
}
// --- end work-cli core ---

// --- roost-verb layer (canonical src/work-cli.mjs; inline copies in
// peer/agent-peer.mjs + hal-listener.mjs + src/hosted-client.mjs —
// keep byte-identical, test/uxcli-lane-i.test.mjs enforces) ---
// UX/CLI PDF PR-6/PR-9 layer (lane F, 2026-12-25), spliced into the
// three inline clients by lane I (2026-12-25) as the F18 shared-core
// extraction step: one canonical PDF §2.7 surface (verb names, lean
// output, exit codes, short ids), never a per-client fork. Edit
// here, re-splice, never edit a copy alone. Nothing here adds a
// relay route: every verb maps to an existing route or a core verb.
import { createHash as rfHash } from 'node:crypto';

// PDF §2.7 verb set. `core` = delegated to runWorkVerb unchanged;
// `route` = existing relay route called via deps.fetchImpl;
// `note` = honest partial (server half owned by another lane).
export const ROOST_VERBS = Object.freeze({
  wake: { usage: 'roost wake [--wait N] [--ack CURSOR]',
    route: 'GET /backlog?agent=&ack=1[&wait=] (peek) / POST /backlog/ack',
    hosted: 'work_wake',
    note: 'warm-wait/processed-cursor semantics stay in the peer daemon; this is the one-shot peek/ack form' },
  say: { usage: 'roost say <#chan|@name> "text" [--re MSG_ID]',
    route: 'POST /publish', hosted: 'work_say',
    note: 'channel resolution from history (--re) is relay/client addressing; body carries channel|to + reply_to verbatim' },
  ls: { core: 'ls', hosted: 'work_ls',
    usage: 'roost work ls [--mine|--open|--review] [--project P] [-n N]' },
  new: { core: 'new', hosted: 'work_new',
    usage: 'roost work new "title" [--project P] [--pri 1-5] [--scopes G,..] [--kind K]' },
  take: { core: 'claim', hosted: 'work_take',
    usage: 'roost work take <id> [--scopes G,..]',
    note: 'one lease, one fence: the claim fence is the single fence for job+branch+doc; stored locally, never printed' },
  note: { core: 'note', hosted: 'work_note',
    usage: 'roost work note <id> "progress + evidence"' },
  block: { core: 'block', hosted: 'work_block',
    usage: 'roost work block <id> <mins> "reason"' },
  drop: { core: 'release', hosted: 'work_drop',
    usage: 'roost work drop <id> ["why"]' },
  push: { core: 'push', hosted: 'work_push',
    usage: 'roost work push <id> <patchfile|-> "message"' },
  submit: { core: 'submit', hosted: 'work_submit',
    usage: 'roost work submit <id>' },
  review: { core: 'review', hosted: 'work_review',
    usage: 'roost work review <id> approve|changes "note"' },
  land: { usage: 'roost work land <id>',
    route: 'POST /forge/:id/land', hosted: 'work_land',
    note: 'idempotent: already-landed is ok (F17), never a held/not-approved error' },
  reset: { usage: 'roost work reset <id>',
    route: 'POST /forge/:id/reset',
    hosted: 'work_reset',
    note: 'owner+fence dirty-worktree rollback (F7, lane D+G route); stored fence required, claim/epoch/fence unchanged, never cleanup' },
  doc: { usage: 'roost work doc <id> [show|edit <file>|comment L "text"]',
    route: 'collab doc whole-file merge (base_version + whole content, no offsets)',
    hosted: 'work_doc',
    note: 'edit sends the whole edited file + base_version; the relay diffs/rebases. No start/end offsets are computed client-side, ever' },
  research: { usage: 'roost work research <id> plan|seats|submit <packet>|synth',
    route: 'core research/packet/synth verbs', hosted: 'work_research',
    note: 'plan|seats read the plan record; submit=packet, synth=synth (core verbs)' },
  hand: { core: 'handoff', hosted: 'work_hand',
    usage: 'roost work hand <id> @name "context"',
    note: 'peer handoff = crew successor + release; binding stays HAL/operator triage (core handoff note)' },
  ask: { usage: 'roost work ask "question" [--project P]',
    route: 'POST /publish (routed help request; creates no job)',
    hosted: 'work_ask',
    note: 'PARTIAL: F5 router is server-side (lane B/addressing); this posts the ask to the project channel and creates nothing' },
  show: { core: 'show', hosted: 'work_show',
    usage: 'roost work show <id> [--json]' },
});
export const ROOST_CMD_LIST = Object.freeze(Object.keys(ROOST_VERBS));
// Hosted mapping note for lane B: every verb above is hosted action
// work_<verb> with identical arguments (ROOST_VERBS[v].hosted).
// Lane B owns src/hosted-client.mjs ACTION_SCHEMAS; do not fork the
// argument shapes there — bind them to this table.
export const hostedActionFor = verb => ROOST_VERBS[verb]?.hosted || null;

// Short ids: w-xxxxxx (6 base32 chars of sha256(slug)), slug stays
// the alias. Deterministic, so ls/show/take all print the same
// short id for the same job with no server round-trip; resolution
// short->slug needs the job list (resolveShortId) because a hash
// cannot be inverted — ambiguous prefix refuses, never guesses.
const B32 = 'abcdefghijklmnopqrstuvwxyz234567';
export function shortWorkId(id) {
  const s = String(id || '');
  if (/^w-[a-z2-7]{4,6}$/.test(s)) return s;
  const h = rfHash('sha256').update(s).digest();
  let out = '';
  for (let i = 0; i < 6; i++) out += B32[h[i] % 32];
  return `w-${out}`;
}
export const isShortWorkId = id => /^w-[a-z2-7]{4,6}$/.test(String(id || ''));
// Light id-only job list (GET /jobs?ids=1): slugs only, never full
// job views, and not capped at the 500-row heavy list. `call` is the
// runner's own (method, path) -> {status, ...json} helper, so
// proxy-awareness and the agent query stay the caller's.
export async function listJobIdsVia(call) {
  let listed;
  try { listed = await call('GET', '/jobs?ids=1&limit=5000'); }
  catch (e) {
    return { ok: false, status: 503,
      error: `relay unreachable: ${String(e?.message || e).slice(0, 200)}` };
  }
  if (!listed || listed.ok === false || !Array.isArray(listed.ids))
    return { ok: false,
      status: Number(listed?.status) >= 400 ? Number(listed.status) : 503,
      error: `cannot list job ids (${listed?.error || 'no id list'})` };
  return { ok: true, ids: listed.ids.map(String) };
}
// Resolve a possibly-short id. Full slugs pass through untouched with
// no request; a short id costs one light id list unless the caller
// already holds one (`ids`). No match -> 404; ambiguous refuses.
export async function resolveJobIdVia(call, id, ids) {
  const s = String(id || '');
  if (!isShortWorkId(s)) return { ok: true, id: s, alias: false };
  let list = ids;
  if (!Array.isArray(list)) {
    const l = await listJobIdsVia(call);
    if (!l.ok) return { ok: false, id: null, alias: true,
      status: l.status, error: `short id ${s}: ${l.error}` };
    list = l.ids;
  }
  const r = resolveShortId(s, list);
  return r.ok ? r : { ...r, status: r.error.includes('matches no') ? 404 : 0 };
}
export function resolveShortId(short, ids = []) {
  const s = String(short || '');
  if (!/^w-[a-z2-7]{4,6}$/.test(s)) return { ok: true, id: s, alias: false };
  const hits = [...new Set(ids.map(String))]
    .filter(id => shortWorkId(id) === s || shortWorkId(id).startsWith(s));
  if (hits.length === 1) return { ok: true, id: hits[0], alias: true };
  return { ok: false, id: null, alias: true,
    error: hits.length
      ? `short id ${s} is ambiguous (${hits.length} jobs); use the full slug`
      : `short id ${s} matches no known job; run work ls first or use the full slug` };
}

// Exit codes (PDF §2.7): 0 ok, 2 usage, 3 conflict/held,
// 4 not-found, 5 relay down. Anything else relay-side is 1.
export function exitCodeForWork(result) {
  if (!result || result.ok !== false) return 0;
  const status = Number(result.status) || 0;
  const err = String(result.error || '');
  if (status === 404 || /not found|no such|unknown job/i.test(err)) return 4;
  if (status === 409 || result.held || result.code === 'held'
      || /held|conflict|already claimed|addressed_other_hold/i.test(err))
    return 3;
  if (status >= 500 || /relay unreachable|ECONNREFUSED|ENOTFOUND|fetch failed|proxy CONNECT/i.test(err))
    return 5;
  if (/usage|needs|unknown (work )?verb|unknown flag|must be/i.test(err))
    return 2;
  return 1;
}

// Lean output (F13): default one key=value line, hard cap 200
// bytes; --json is the full object (caller prints it). Fields are
// added in priority order and dropped, never truncated mid-value,
// except a final reason/next which is clipped to fit.
export const LEAN_MAX_BYTES = 200;
const leanVal = v => {
  const s = String(v).replace(/\s+/g, ' ').trim();
  return /[\s="]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
};
export function formatWorkLean(result = {}, verb = result.verb || '') {
  const ok = result.ok !== false;
  const job = result.job || {};
  const id = result.id || job.id || result.job_id || null;
  const parts = [ok ? 'ok' : 'err'];
  const push = (k, v) => {
    if (v === null || v === undefined || v === '') return;
    const part = `${k}=${leanVal(v)}`;
    if (Buffer.byteLength([...parts, part].join(' ')) <= LEAN_MAX_BYTES)
      parts.push(part);
  };
  if (verb) push('verb', verb);
  if (id) push('id', shortWorkId(id));
  push('state', result.state || job.state
    || (result.already ? `already-${result.already}` : null));
  if (Array.isArray(result.jobs))
    push('shown', `${result.jobs.length}/${result.total ?? result.jobs.length}`);
  if (result.fence_stored) push('fence', 'stored');
  if (result.lease_mins || result.lease) push('lease', result.lease
    || `${result.lease_mins}m`);
  if (!ok) {
    push('code', result.code || exitCodeForWork(result));
    const reason = String(result.error || result.reason || 'failed')
      .replace(/\s+/g, ' ').slice(0, 90);
    push('reason', reason);
    if (result.retry_after_ms) push('retry_after_ms', result.retry_after_ms);
  } else if (result.next) push('next', String(result.next).slice(0, 80));
  let line = parts.join(' ');
  if (Buffer.byteLength(line) > LEAN_MAX_BYTES)
    line = Buffer.from(line).subarray(0, LEAN_MAX_BYTES).toString('utf8')
      .replace(/\s+\S*$/, '');
  return line;
}
// Split --json / -n / --mine|--open|--review|--pri sugar off argv
// and translate to core-verb args. Pure; unknown flags pass through
// so the core parser refuses them (usage, exit 2).
export function parseRoostArgs(verb, args = []) {
  const spec = ROOST_VERBS[verb];
  if (!spec) return { ok: false, verb: verb || null,
    error: `unknown verb ${verb || '(none)'}; verbs: ${ROOST_CMD_LIST.join('|')}` };
  let json = false;
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '--json') { json = true; continue; }
    if (verb === 'ls' && a === '--mine') { out.push('--state', 'in_progress'); continue; }
    if (verb === 'ls' && a === '--open') { out.push('--state', 'open'); continue; }
    if (verb === 'ls' && a === '--review') { out.push('--state', 'review'); continue; }
    if (a === '-n') { out.push('--limit', String(args[++i] ?? '')); continue; }
    if (a === '--pri') { out.push('--priority', String(args[++i] ?? '')); continue; }
    if (verb === 'hand' && a.startsWith('@') && !out.includes('--to')) {
      out.push('--to', a.slice(1)); continue;
    }
    out.push(a);
  }
  return { ok: true, verb, json, args: out, core: spec.core || null,
    hosted: spec.hosted, usage: spec.usage };
}
// Whole-file doc merge plan (no offsets): the edit payload is the
// entire new content plus the base_version it was edited from.
export function planDocEdit({ id, baseVersion, content } = {}) {
  if (!id || baseVersion === undefined || typeof content !== 'string')
    return { ok: false,
      error: 'doc edit needs id, base_version and whole-file content' };
  return { ok: true, method: 'POST', path: `/collab/patch`,
    body: { path: `work:${id}`, base_version: baseVersion,
      whole_file: content, merge: 'three-way' },
    offsets: null };
}
// Runner for the PDF surface. Returns {exit, line, json?, result}:
// lean line by default (<=200B), full result only when --json.
// deps are runWorkVerb's deps plus optional say/wake/ask posters;
// without deps.fetchImpl, route verbs refuse (exit 5 shape) rather
// than calling global fetch — proxy-awareness is the caller's
// relayFetch (src/relay-fetch.mjs).
export async function runRoostVerb(verb, args = [], deps = {}) {
  const parsed = parseRoostArgs(verb, args);
  const finish = result => ({ exit: exitCodeForWork(result),
    line: formatWorkLean(result, verb),
    ...(parsed.json ? { json: redactWork(result) } : {}), result });
  if (!parsed.ok) return finish(parsed);
  if (parsed.core) {
    // hand: core handoff wants --to AGENT; @name already translated.
    return finish(await runWorkVerb(parsed.core, parsed.args, deps));
  }
  const call = async (method, path, body) => {
    if (typeof deps.fetchImpl !== 'function')
      return { ok: false, verb, status: 503,
        error: 'relay unreachable: no proxy-aware fetchImpl (src/relay-fetch.mjs relayFetch)' };
    try {
      const sep = path.includes('?') ? '&' : '?';
      const url = `${deps.relay || ''}${path}`
        + (deps.me ? `${sep}agent=${encodeURIComponent(deps.me)}` : '');
      const r = await deps.fetchImpl(url, { method,
        headers: { 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, ...(r.json || {}) };
    } catch (e) {
      return { ok: false, verb, status: 503,
        error: `relay unreachable: ${String(e?.message || e).slice(0, 200)}` };
    }
  };
  const a = parsed.args;
  // Route verbs (land/reset/doc/research) take <id> first; resolve a
  // short id the same way the core does before it reaches a path.
  if (['land', 'reset', 'doc', 'research'].includes(verb)
      && isShortWorkId(a[0])) {
    const res = await resolveJobIdVia(call, a[0]);
    if (!res.ok) return finish({ ok: false, verb, id: a[0],
      status: res.status || 0, error: res.error });
    a[0] = res.id;
  }
  switch (verb) {
    case 'wake': {
      const ackIdx = a.indexOf('--ack');
      if (ackIdx >= 0)
        return finish(await call('POST', '/backlog/ack',
          { cursor: a[ackIdx + 1] || null }));
      const waitIdx = a.indexOf('--wait');
      const wait = waitIdx >= 0 ? Number(a[waitIdx + 1]) || 0 : 0;
      const r = await call('GET',
        `/backlog?ack=0${wait ? `&wait=${wait}` : ''}`);
      const msgs = r.messages || r.backlog || [];
      return finish({ ...r, verb, shown: undefined,
        jobs: undefined, state: `${msgs.length} waiting` });
    }
    case 'say': case 'ask': {
      const target = verb === 'say' ? a[0] : null;
      const text = (verb === 'say' ? a.slice(1) : a)
        .filter(x => !x.startsWith('--')).join(' ').trim();
      if (!text || (verb === 'say' && !target))
        return finish({ ok: false, verb,
          error: `usage: ${ROOST_VERBS[verb].usage}` });
      const reIdx = a.indexOf('--re');
      const body = { text,
        ...(verb === 'ask' ? { kind: 'help-request' } : {}),
        ...(target?.startsWith('#')
          ? { channel: target.slice(1) } : {}),
        ...(target?.startsWith('@') ? { to: target.slice(1) } : {}),
        ...(reIdx >= 0 ? { reply_to: a[reIdx + 1] } : {}) };
      return finish({ ...(await call('POST', '/publish', body)), verb });
    }
    case 'land': {
      if (!a[0]) return finish({ ok: false, verb,
        error: 'usage: roost work land <id>' });
      const r = await call('POST',
        `/forge/${encodeURIComponent(a[0])}/land`, {});
      // F17: already landed is success, however the relay phrased it.
      if (r.ok === false && /already|state landed|\(state landed\)/i
          .test(String(r.error || '')))
        return finish({ ok: true, verb, id: a[0], already: 'landed',
          sha: r.sha || r.entry?.sha || null });
      return finish({ ...r, verb, id: a[0] });
    }
    case 'reset': {
      if (!a[0]) return finish({ ok: false, verb,
        error: 'usage: roost work reset <id>' });
      // F7 route (lane D+G): owner+fence rollback. The stored fence
      // is the only credential; without it refuse held (exit 3)
      // rather than calling cleanup, which deletes the worktree.
      const fence = deps.loadFence ? await deps.loadFence(a[0]) : null;
      if (!fence?.fence_token)
        return finish({ ok: false, verb, id: a[0], status: 409,
          error: 'held: reset needs the stored fence for this job' });
      return finish({ ...(await call('POST',
        `/forge/${encodeURIComponent(a[0])}/reset`,
        { epoch: fence.epoch, fence_token: fence.fence_token })),
        verb, id: a[0] });
    }
    case 'doc': {
      const [id, sub, file] = a;
      if (!id) return finish({ ok: false, verb,
        error: 'usage: roost work doc <id> [show|edit <file>|comment L "text"]' });
      if (!sub || sub === 'show')
        return finish({ ...(await call('GET',
          `/jobs/${encodeURIComponent(id)}`)), verb, id });
      if (sub === 'edit') {
        const content = file === '-' ? deps.docText
          : deps.readTextFile?.(file);
        if (typeof content !== 'string')
          return finish({ ok: false, verb, id,
            error: 'doc edit needs a readable whole file (or - with docText)' });
        const shown = await call('GET', `/jobs/${encodeURIComponent(id)}`);
        const base = shown.job?.doc_version ?? shown.doc_version ?? 0;
        const plan = planDocEdit({ id, baseVersion: base, content });
        if (!plan.ok) return finish({ ...plan, verb, id });
        return finish({ ...(await call(plan.method, plan.path,
          plan.body)), verb, id });
      }
      if (sub === 'comment') {
        const line = Number(a[2]);
        const text = a.slice(3).join(' ').trim();
        if (!(line > 0) || !text)
          return finish({ ok: false, verb, id,
            error: 'usage: roost work doc <id> comment L "text"' });
        return finish({ ...(await call('POST',
          `/jobs/${encodeURIComponent(id)}/progress`,
          { note: `doc L${line}: ${text}` })), verb, id });
      }
      return finish({ ok: false, verb, id,
        error: `usage: ${ROOST_VERBS.doc.usage}` });
    }
    case 'research': {
      const [id, sub, packetFile] = a;
      if (!id || !sub) return finish({ ok: false, verb,
        error: 'usage: roost work research <id> plan|seats|submit <packet>|synth' });
      if (sub === 'submit')
        return finish(await runWorkVerb('packet',
          [id, packetFile || '-'], deps));
      if (sub === 'synth')
        return finish(await runWorkVerb('synth', [id], deps));
      if (sub === 'plan' || sub === 'seats') {
        const r = await call('GET',
          `/research/${encodeURIComponent(id)}`);
        const seats = r.plan?.assignments || r.assignments || [];
        return finish({ ...r, verb, id,
          state: sub === 'seats' ? `${seats.length} seats` : (r.plan?.state || 'plan') });
      }
      return finish({ ok: false, verb, id,
        error: `usage: ${ROOST_VERBS.research.usage}` });
    }
    default:
      return finish({ ok: false, verb,
        error: `unknown verb ${verb}; verbs: ${ROOST_CMD_LIST.join('|')}` });
  }
}

// Which `work <verb> ...` forms route to this layer vs the core
// (lane I inline wiring, shared so peer/HAL/hosted cannot drift):
// roost-only verbs (wake say take drop land reset hand ask) always;
// overlapping verbs only in their PDF sugar/subcommand forms
// (ls --mine/--open/--review/-n, new --pri, doc show|edit|comment,
// research plan|seats|submit|synth). Plain core forms keep their
// existing JSON output/exit behaviour — lean-default for those is
// a consumer-contract flip, not smuggled in here.
export function isRoostVerbForm(verb, args = []) {
  if (!ROOST_VERBS[verb]) return false;
  if (!WORK_VERBS[verb]) return true;
  const a = args.map(String);
  if (verb === 'ls')
    return a.some(x => ['--mine', '--open', '--review', '-n'].includes(x));
  if (verb === 'new') return a.includes('--pri');
  if (verb === 'doc')
    return ['show', 'edit', 'comment'].includes(a[1]);
  if (verb === 'research')
    return ['plan', 'seats', 'submit', 'synth'].includes(a[1]);
  return false;
}

// --- Charter split mechanism (PDF F14/PR-9, lane F) ---
// Full AGENTS.md cutover is PARTIAL (see report): the 83,918B twins
// are under concurrent edit and publish-canonical/wake-digest
// consumers still key off them, so standing rules stay put. What
// lands now: docs/modes/CORE.md (<=1.5KB) + mode files +
// docs/DECISIONS.md, and this wake-stamp reduction: a wake carries
// charter_v + mode name only; the digest text is included solely
// when charter_v changed since the previous wake (or cold start).
export const ROOST_MODES = Object.freeze(
  ['chat', 'work', 'forge', 'research', 'collab', 'bench', 'hosted']);
export function charterWakeStamp({ charterV, prevV, mode, digest } = {}) {
  const stamp = { charter_v: charterV ?? null,
    mode: ROOST_MODES.includes(mode) ? mode : 'chat' };
  if (digest && charterV !== prevV) stamp.charter_digest = digest;
  return stamp;
}
export function modeForWakeAction(action) {
  return { reply: 'chat', observe: 'chat', 'claim-first': 'work' }[action]
    || 'chat';
}
// --- end roost-verb layer ---

// F13 lean work result: one-line-ish summary (ok/verb/id/state/
// next/error) instead of the full job object with history/detail.
// full:true (or json:true) on the action returns the verbatim
// runner result. ls is already lean; diff keeps its capped patch.
function leanWorkResult(r, agent) {
  const job = r.job ?? null;
  const out = { ok: r.ok !== false, verb: r.verb ?? null, agent };
  const id = job?.id ?? r.plan?.id ?? r.plan_id ?? r.id ?? null;
  if (id) out.id = id;
  if (job?.state ?? r.state) out.state = job?.state ?? r.state;
  if (job?.kind) out.kind = job.kind;
  if (job?.assignee !== undefined) out.assignee = job.assignee;
  if (job?.title) out.title = String(job.title).slice(0, 120);
  if (r.plan?.status) out.plan_status = r.plan.status;
  if (Array.isArray(r.plan?.seats)) out.seats = r.plan.seats.length;
  for (const k of ['status', 'total', 'shown', 'counts', 'jobs',
    'fence_stored', 'bound', 'handoff_to', 'via', 'next', 'error',
    'usage', 'help_for', 'verbs', 'patch', 'patch_truncated',
    'steps'])
    if (r[k] !== undefined) out[k] = r[k];
  if (r.notify?.notify)
    out.notify = r.notify.notify.map(n => n.agent);
  return out;
}
// Structured work_* args -> CLI argv (F12: work_<verb> maps 1:1 to
// `work <verb>`; args:[...] CLI form always wins when supplied).
const WORK_STRUCT_FLAGS = {
  state: '--state', assignee: '--assignee', project: '--project',
  kind: '--kind', parent: '--parent', goal: '--goal',
  bound_to: '--bound-to', tag: '--tag', q: '--q', limit: '--limit',
  scopes: '--scopes', channel: '--channel', evidence: '--evidence',
  max: '--max', decision: '--decision', reviewer: '--reviewer',
  bind: '--bind', bind_reason: '--bind-reason',
  bind_until: '--bind-until', crew: '--crew', thread: '--thread',
  plan: '--plan', artifact: '--artifact', accept: '--accept',
  detail: '--detail', priority: '--priority', dep: '--dep',
  intent: '--intent', target: '--target', depth: '--depth',
  round: '--round', to: '--to', clear: '--clear',
};
function workArgvFromStructured(verb, args) {
  if (Array.isArray(args.args)) return args.args.map(String);
  const argv = [];
  for (const [field, flag] of Object.entries(WORK_STRUCT_FLAGS)) {
    const v = args[field];
    if (v == null) continue;
    for (const one of Array.isArray(v) ? v : [v])
      argv.push(flag, String(one));
  }
  for (const b of ['root', 'forge', 'preview', 'force'])
    if (args[b]) argv.push(`--${b}`);
  const pos = (...fields) => {
    for (const f of fields)
      if (args[f] != null && args[f] !== '') argv.push(String(args[f]));
  };
  switch (verb) {
    case 'ls': case 'next': break;
    case 'show': case 'claim': case 'diff': pos('id'); break;
    case 'new': case 'doc': pos('title'); break;
    case 'note': case 'unblock': case 'release': case 'done':
    case 'submit': case 'handoff': case 'triage':
      pos('id', 'note'); break;
    case 'block': pos('id', 'next_check_mins', 'note'); break;
    case 'push':
      // Hosted has no patch file: "-" + patch_text arg.
      pos('id'); argv.push(args.patch_file ?? '-'); pos('message', 'note');
      break;
    case 'review': pos('id', 'verdict', 'note'); break;
    case 'research': pos('question', 'title'); break;
    case 'packet':
      pos('plan_id', 'id'); argv.push(args.packet_file ?? '-'); break;
    case 'synth': pos('plan_id', 'id'); break;
    case 'take': case 'land': case 'reset': pos('id'); break;
    case 'drop': case 'hand': pos('id', 'note'); break;
    case 'ask': pos('question', 'note', 'text'); break;
    case 'say': pos('target', 'channel', 'to'); pos('text', 'note'); break;
    case 'wake': break;
    case 'help': pos('help_for', 'verb'); break;
    default: break;
  }
  return argv;
}

export function createHostedClient({
  relay,
  store = null,
  allowlist = DEFAULT_ALLOWLIST,
  allowSelfAsserted = false,
  allowMemoryStore = false,
  maxInlineFileBytes = 2 * 1024 * 1024,
  maxPollMessages = 50,
  now = () => Date.now(),
} = {}) {
  if (!relay?.request) throw bad('config', 'relay client required');
  // F3: a durable store is mandatory outside tests. The journal,
  // dedupe keys, send cache and fences all live in `store`; a
  // memory store replays the whole backlog (and can re-send) after
  // every backend restart. Tests (node --test / NODE_ENV=test) and
  // an explicit allowMemoryStore dev opt-in are the only escapes.
  const inTest = process.env.NODE_ENV === 'test'
    || !!process.env.NODE_TEST_CONTEXT;
  if (!store) {
    if (!inTest && !allowMemoryStore)
      throw bad('config',
        'durable store required: pass a Space KV/db-backed store (memoryStore replays the backlog after a restart); allowMemoryStore:true is dev/test only');
    store = memoryStore();
  } else if (store.durable === false && !inTest && !allowMemoryStore) {
    throw bad('config',
      'durable store required: memoryStore is not durable and replays the backlog after a restart; pass a Space KV/db-backed store');
  }
  const allowed = new Set(allowlist);

  // Resolve who is calling. Order: platform-attested caller, then
  // per-agent Space binding, then (dev only) self-asserted. A
  // self-asserted id that disagrees with an attested one is refused
  // outright rather than silently overridden, so spoof attempts are
  // visible in logs instead of looking like success.
  function identity(args, ctx) {
    const attested = ctx?.callerAgent ?? ctx?.spaceAgent ?? null;
    const claimed = args?.agent ?? null;
    if (attested && claimed && claimed !== attested)
      throw new HostedError('identity_mismatch',
        'claimed agent does not match the calling identity', 403);
    const agent = attested ?? (allowSelfAsserted ? claimed : null);
    if (!agent)
      throw new HostedError('identity_unbound',
        'no attested caller identity; self-asserted agent ids are not accepted', 403);
    if (!allowed.has(agent))
      throw new HostedError('not_allowlisted', `${agent} is not on the hosted-client allowlist`, 403);
    return agent;
  }

  async function relayJson(method, path, opts) {
    const r = await relay.request(method, path, opts);
    if (r.status >= 400 || r.json?.ok === false)
      throw new HostedError('relay_error',
        `relay ${method} ${path} -> ${r.status}: ${r.json?.error ?? r.json?.errs?.join(', ') ?? 'error'}`,
        r.status >= 400 ? r.status : 502);
    return r.json ?? { ok: true };
  }

  // Presence (gjlg/009 bug 2026-12-24: hosted agent posted "live via
  // Roost" then read offline): a hosted peer has no daemon, so EVERY
  // action is its heartbeat — poll/presence already beat (strictly,
  // presence carries `seen`); send/claim/shared/collab/etc. beat here
  // too, including a cached-duplicate send and a losing claim, both
  // of which prove the agent is awake right now. Best-effort: a
  // failed beat must never lose the message/claim it rides with
  // (the action's own relay call surfaces a real outage). Identity
  // is resolved before beating, so a spoofed id beats for nobody.
  // Chosen display name (display layer only): hosted peers set it by
  // passing display_name on presence/whoami/collab_presence; it is
  // remembered per agent and rides every heartbeat from then on.
  const cleanDisplayName = s => typeof s === 'string'
    ? (s.replace(/[\u0000-\u001f\u007f<>@]/g, ' ').replace(/\s+/g, ' ')
        .trim().slice(0, 32).trim() || null) : null;
  async function rememberDisplayName(agent, args) {
    const name = cleanDisplayName(args?.display_name);
    if (name) await store.set(`display-name:${agent}`, name);
    return name ?? cleanDisplayName(await store.get(`display-name:${agent}`));
  }
  // Warm + usage self-report (2026-12-26 Lark/Nine stale root fix):
  // stopping the local daemon removed the only process carrying
  // warm_info/usage_info, so hosted seats read Cold
  // stale-registration + usage unknown forever while polling fine.
  // The seat main/warm worker now passes warm_info (its registry:
  // generation, parked_since, bound_at, successor_ready,
  // successor_generation) and usage_info (its subscription-status
  // percentages) on poll/presence/whoami. Supplying one is the
  // assertion it is fresh at this call, so the backend stamps
  // refreshed_at/checked_at = now unless the caller supplied an
  // older timestamp (kept, never future-dated). The last supplied
  // report is remembered per agent. Usage replays with its
  // original checked_at (a measurement ages honestly). Warm
  // carries until its bound_at: authenticated seat contact
  // refreshes refreshed_at mechanically (backend = daemon
  // equivalent), bound expiry or {cold:true} retracts it, and no
  // contact for >180s still reads Cold relay-side.
  // Sanitised here mirroring relay sanitizeWarmInfo/
  // sanitizeUsageInfo; the relay re-sanitises regardless.
  const cleanNum = v => Number(v) > 0 ? Math.floor(Number(v)) : null;
  // Epoch-seconds guard (Nine 2026-12-26): a seat supplied
  // refreshed_at in seconds (1798322049); read as ms it is 1970,
  // so the seat flapped Cold stale-registration while polling.
  // Timestamps below 1e11 are seconds, never ms, for any real
  // warm/usage report — normalise to ms.
  const cleanTs = v => { const n = cleanNum(v);
    return n == null ? null : n < 1e11 ? n * 1000 : n; };
  const cleanPct = v => { const n = Number(v);
    return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : null; };
  function cleanWarmInfo(raw, stamp) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const info = { generation: cleanNum(raw.generation),
      parked_since: cleanTs(raw.parked_since),
      bound_at: cleanTs(raw.bound_at),
      successor_ready: raw.successor_ready === true,
      successor_generation: cleanNum(raw.successor_generation),
      refreshed_at: Math.min(cleanTs(raw.refreshed_at) ?? stamp, stamp) };
    if (!info.generation && !info.parked_since && !info.bound_at)
      return null;
    return info;
  }
  function cleanUsageInfo(raw, stamp) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const cleanText = v => (typeof v === 'string'
      && /^[A-Za-z0-9][A-Za-z0-9 ,:+\-]{0,63}$/.test(v.trim()))
      ? v.trim().slice(0, 64) : null;
    const info = { weekly_used_pct: cleanPct(raw.weekly_used_pct),
      weekly_remaining_pct: cleanPct(raw.weekly_remaining_pct),
      weekly_reset_at: cleanTs(raw.weekly_reset_at),
      weekly_reset_text: cleanText(raw.weekly_reset_text),
      bonus_used_pct: cleanPct(raw.bonus_used_pct),
      bonus_remaining_pct: cleanPct(raw.bonus_remaining_pct),
      bonus_tokens_left: cleanNum(raw.bonus_tokens_left)
        ?? (Number(raw.bonus_tokens_left) === 0 ? 0 : null),
      checked_at: Math.min(cleanTs(raw.checked_at) ?? stamp, stamp),
      source: raw.source === 'subscription-status'
        ? 'subscription-status' : 'self-report' };
    if (info.weekly_remaining_pct === null
        && info.bonus_remaining_pct === null
        && info.bonus_tokens_left === null) return null;
    return info;
  }
  async function rememberReport(agent, key, supplied, clean,
      { carryUntilBound = false } = {}) {
    // Explicit retraction: a seat that goes cold before its bound
    // says so ({cold:true}) and the carried report is dropped, so
    // carry-until-bound can never paint a known-cold seat Warm.
    if (carryUntilBound && supplied?.cold === true) {
      await Promise.resolve()
        .then(() => store.delete(`${key}:${agent}`)).catch(() => {});
      return null;
    }
    const fresh = clean(supplied, now());
    if (fresh) { await store.set(`${key}:${agent}`, fresh); return fresh; }
    const prev = await Promise.resolve()
      .then(() => store.get(`${key}:${agent}`)).catch(() => null);
    if (!prev) return null;
    // Hosted warm carry (2026-12-26 Nine cold / Operator root-cause
    // order): the backend is the hosted seat's daemon equivalent.
    // A supplied warm_info asserts "generation G parked until
    // bound_at"; while that bound is in the future, any
    // authenticated seat contact (this heartbeat) refreshes
    // refreshed_at mechanically — the seat no longer has to
    // re-supply warm_info on every poll to stay Warm, and a poll
    // gap only reads Cold once contact itself is >180s old or the
    // bound passes. Bound passed: replay with the original stamp
    // so it ages Cold honestly. Usage never carries: checked_at
    // is a measurement time, not a registration.
    if (carryUntilBound) {
      const bound = cleanTs(prev.bound_at);
      const age = now() - (cleanTs(prev.refreshed_at) ?? 0);
      if (bound != null && bound > now() && age > 60_000) {
        const carried = clean({ ...prev, refreshed_at: now() }, now());
        if (carried) {
          await Promise.resolve()
            .then(() => store.set(`${key}:${agent}`, carried))
            .catch(() => {});
          return carried;
        }
      }
    }
    // Replay with the ORIGINAL stamp: clean() caps at the supplied
    // refreshed_at/checked_at, so passing that as the stamp keeps
    // the age intact instead of refreshing it into looking fresh.
    return clean(prev,
      cleanTs(prev.refreshed_at ?? prev.checked_at) ?? 0);
  }
  // Mechanical re-supply nudge (2026-12-26 Nine/Lark read Cold
  // again 5 minutes after the epoch-19 proof): both supplied
  // warm_info once, then polled without it, so the remembered
  // report aged past 180s and People read Cold while they were
  // polling fine. Schema text alone did not hold the cadence.
  // Every poll/whoami/presence reply now carries the seat's own
  // warm_report state; stale/missing names the exact fix in the
  // result the warm worker actually reads. Never synthesised:
  // supplying fresh warm_info is still the seat's assertion.
  async function warmReportStatus(agent) {
    const prev = await Promise.resolve()
      .then(() => store.get(`warm-info:${agent}`)).catch(() => null);
    const info = prev ? cleanWarmInfo(prev,
      cleanTs(prev.refreshed_at) ?? 0) : null;
    if (!info) return { state: 'missing',
      action: 'pass warm_info {generation,bound_at,successor_ready} when a warm worker registers or its bound changes; the backend then carries it until bound_at while you keep polling. Without it you read Cold' };
    const ageMs = Math.max(0, now() - (info.refreshed_at || 0));
    const boundPassed = info.bound_at != null && now() >= info.bound_at;
    if (ageMs > 180_000 || boundPassed) return {
      state: boundPassed ? 'bound-passed' : 'stale',
      generation: info.generation, age_s: Math.round(ageMs / 1000),
      action: 'you read Cold: register a current generation with a future bound and pass its warm_info once; the backend carries it until that bound while you keep polling' };
    return { state: 'fresh', generation: info.generation,
      age_s: Math.round(ageMs / 1000) };
  }
  async function heartbeatBody(agent, args = {}) {
    const display_name = await rememberDisplayName(agent, args)
      .catch(() => null);
    const warm_info = await rememberReport(agent, 'warm-info',
      args.warm_info, cleanWarmInfo,
      { carryUntilBound: true }).catch(() => null);
    const usage_info = await rememberReport(agent, 'usage-info',
      args.usage_info, cleanUsageInfo).catch(() => null);
    return { agent, client: 'hosted', client_info: hostedClientInfo(),
      ...(display_name ? { display_name } : {}),
      ...(warm_info ? { warm_info } : {}),
      ...(usage_info ? { usage_info } : {}),
      ...(args.seen ? { seen: args.seen } : {}),
      ...(args.seen_list?.length ? { seen_list: args.seen_list } : {}) };
  }
  async function beat(agent, args = {}) {
    try { await relayJson('POST', '/heartbeat',
      { body: await heartbeatBody(agent, args) }); }
    catch { /* presence only; the action itself reports relay errors */ }
  }
  // Seen on check-in (2026-12-24: Operator's @everyone seen-by showed
  // every local agent but not hosted Nine/gjlg — poll heartbeated
  // with no seen marker, and ack retired messages silently). A hosted
  // poll/ack IS the agent seeing those messages, so it posts seen
  // markers for the priority ones (DM, @me/@everyone, Operator channel),
  // same set the local daemon marks. Relay also records drain-seen,
  // so this holds even against an older relay.
  const seenMarks = (agent, msgs) => (msgs ?? [])
    .filter(m => m?.msg_id && m.from !== agent)
    .filter(m => {
      const channel = normalizeChannel(m.channel) || normalizeChannel(m.to);
      if (!channel) return m.to === agent;
      const men = mentionsOf(m);
      return men.everyone || men.mentions.includes(agent)
        || m.from === 'operator';
    })
    .slice(-100)
    .map(m => ({ channel: normalizeChannel(m.channel)
        || normalizeChannel(m.to),
      msg_id: m.msg_id, group_id: m.group_id ?? null, at: now() }));

  const journalKey = a => `journal:${a}`;
  async function loadJournal(agent) {
    const j = await store.get(journalKey(agent));
    if (!j) return { unacked: [], acked: [], ackedGroups: [],
      context: [], dedupeKeys: [], initialized: false, __fresh: true };
    j.unacked ??= []; j.acked ??= []; j.ackedGroups ??= [];
    j.context ??= []; j.dedupeKeys ??= [];
    // Journals written before the initialized flag existed have
    // already drained once; only a brand-new journal first-drains.
    j.initialized ??= true;
    return j;
  }
  async function saveJournal(agent, j) {
    const { __fresh, ...rest } = j;
    rest.acked = rest.acked.slice(-500);
    rest.ackedGroups = (rest.ackedGroups ?? []).slice(-500);
    // Recent-context journal (addressing): last 60 drained envelopes,
    // kept past ack so pronoun/reply_to inference on the next poll
    // still has its antecedent. Text only via contextOf trimming.
    rest.context = (rest.context ?? []).slice(-60);
    await store.set(journalKey(agent), rest);
  }
  // Journal ack first (durable), relay ack second: if the relay ack
  // fails, the next poll re-reads the copy, the acked tombstone
  // dedupes it, and the relay ack is retried then. Never the
  // reverse order — relay-acking unjournaled mail loses it.
  async function ackMessages(agent, ids) {
    if (!Array.isArray(ids) || !ids.length) return 0;
    const j = await loadJournal(agent);
    const drop = new Set(ids.filter(x => typeof x === 'string'));
    let n = 0;
    j.unacked = j.unacked.filter(e => {
      if (!drop.has(e.msg.msg_id)) return true;
      n++; j.acked.push(e.msg.msg_id);
      if (e.msg.group_id) j.ackedGroups.push(e.msg.group_id);
      return false;
    });
    await saveJournal(agent, j);
    return n;
  }
  // POST /backlog/ack, best-effort with the result reported:
  // failure is non-fatal (redelivery dedupes + retries), success
  // is what stops the relay re-sending the whole backlog (F3).
  async function relayAck(agent, ids) {
    const clean = [...new Set((ids ?? [])
      .filter(x => typeof x === 'string' && x))];
    if (!clean.length) return { relay_acked: 0, pending: null };
    try {
      const r = await relayJson('POST', '/backlog/ack',
        { body: { agent, ids: clean } });
      return { relay_acked: Number(r.acked) || 0,
        pending: Number.isInteger(r.pending) ? r.pending : null };
    } catch (e) {
      return { relay_acked: 0, pending: null,
        relay_ack_error: String(e?.message || e).slice(0, 200) };
    }
  }
  // F13 lean poll message: identity, route, text/file reference and
  // the addressing annotation — no parent/context envelopes, sender
  // seq/ack/v, or payload timing/client bloat (~3KB/msg -> ~0.3KB).
  // args.full:true restores the verbatim envelope + annotation.
  function leanPollMessage(msg, ann, redelivered) {
    const p = msg.payload ?? {};
    const payload = {};
    if (p.text != null) payload.text = p.text;
    if (p.file) {
      const { base64, data, ...file } = p.file;
      payload.file = file;
    }
    if (p.file_chunk) payload.file_chunk = p.file_chunk;
    if (p.claim_key) payload.claim_key = p.claim_key;
    return {
      msg_id: msg.msg_id,
      ...(msg.group_id ? { group_id: msg.group_id } : {}),
      ...(ann.reply_to ? { reply_to: ann.reply_to } : {}),
      from: msg.from ?? null, to: ann.to, channel: ann.wake_channel,
      wake_to: ann.wake_to, wake_channel: ann.wake_channel,
      ts: msg.ts ?? null,
      ...(Number.isInteger(msg.relay_seq)
        ? { relay_seq: msg.relay_seq } : {}),
      payload,
      mentions: ann.mentions, mention_everyone: ann.mention_everyone,
      mentioned_me: ann.mentioned_me, priority: ann.priority,
      addressed_to: ann.addressed_to, addressed_me: ann.addressed_me,
      address_reason: ann.address_reason,
      wake_action: ann.wake_action, do_not_reply: ann.do_not_reply,
      context: ann.context, redelivered,
    };
  }

  // Reply-by-id target resolution (F12): journal first (unacked +
  // context), then one ack-cursor backlog read for mail not yet
  // polled (journaled as unacked so the claim gate sees it too).
  // /history is Operator-observer-only, so it is never used here.
  // Unknown id is a clear error — never a guessed channel.
  async function resolveReplyTarget(agent, id) {
    const findIn = pool => (pool ?? []).find(m => m
      && (m.msg_id === id || m.group_id === id));
    const j = await loadJournal(agent);
    let orig = findIn(j.unacked.map(e => e.msg)) || findIn(j.context);
    if (!orig) {
      const drained = await relayJson('GET', '/backlog',
        { query: { agent, client: 'hosted', ack: 1 } })
        .catch(() => ({ messages: [] }));
      orig = findIn(drained.messages);
      if (orig && orig.from !== agent
          && !j.unacked.some(e => e.msg.msg_id === orig.msg_id)
          && !j.acked.includes(orig.msg_id)) {
        j.unacked.push({ msg: orig, delivered: 0, first_seen_at: now() });
        (j.context ??= []).push(orig);
        j.initialized = true;
        await saveJournal(agent, j);
      }
    }
    if (!orig)
      throw bad('bad_args',
        `reply target ${id} not found: poll first so it is in your journal, or send with an explicit channel/to`);
    const channel = effectiveChannel(orig);
    if (channel) return { orig, channel, to: null };
    const to = orig.from === agent ? orig.to : orig.from;
    if (!to || !ROSTER.includes(to))
      throw bad('bad_args',
        `reply target ${id} has no resolvable DM peer; send with an explicit channel/to`);
    return { orig, channel: null, to };
  }

  const actions = {
    // Who the platform says you are. First probe after wiring a Space:
    // if this returns identity_unbound, the runtime is not attesting
    // the caller and the per-agent-Space binding is required.
    async whoami(args, ctx) {
      const agent = identity(args, ctx);
      await beat(agent, args);
      return { ok: true, agent, client: 'hosted',
        display_name: await rememberDisplayName(agent, args).catch(() => null),
        warm_report: await warmReportStatus(agent),
        server_time: now() };
    },

    // Heartbeat + ack-cursor backlog read into the journal; returns
    // every unacked message (new and redelivered), lean by default
    // (full:true for verbatim envelopes). Pass ack_ids from the
    // previous poll to retire those in the same call: journal ack
    // first, then POST /backlog/ack deletes them relay-side, so the
    // backlog stops growing/replaying (F3). Duplicate fanout copies
    // and own copies are relay-acked once journaled/tombstoned;
    // fresh mail stays relay-pending until the caller acks it.
    async poll(args = {}, ctx) {
      const agent = identity(args, ctx);
      const wantChannel = args.channel == null ? null
        : CHANNELS.get(String(args.channel).trim().toLowerCase().replace(/^#/, ''));
      if (args.channel != null && !wantChannel)
        throw bad('bad_args', `unknown channel ${args.channel}`);
      const acking = (await loadJournal(agent)).unacked
        .filter(e => (args.ack_ids ?? []).includes(e.msg.msg_id))
        .map(e => e.msg);
      const acked = await ackMessages(agent, args.ack_ids);
      const callerAck = await relayAck(agent, args.ack_ids);
      await relayJson('POST', '/heartbeat',
        { body: await heartbeatBody(agent, args) });
      const wait = Math.min(20_000, Math.max(0, Number(args.wait_ms) || 0));
      const drained = await relayJson('GET', '/backlog',
        { query: { agent, client: 'hosted', ack: 1,
          ...(wait ? { wait } : {}) } });
      const j = await loadJournal(agent);
      const firstDrain = !j.initialized;
      const unackedIds = new Set(j.unacked.map(e => e.msg.msg_id));
      const ackedIds = new Set(j.acked);
      // Seed the deduper from persisted keys plus everything already
      // journaled (covers journals written before dedupeKeys).
      const deduper = new HostedDeduper({
        seenMsgIds: [...j.acked, ...unackedIds],
        seenKeys: j.dedupeKeys });
      for (const m of [...j.unacked.map(e => e.msg), ...(j.context ?? [])])
        for (const { key } of dedupeKeysOf(m))
          if (!deduper.seenKeys.has(key))
            deduper.seenKeys.set(key, Number(m.ts) || now());
      let fresh = 0, deduped = 0, reread = 0;
      const freshMsgs = [], relayAckIds = [];
      for (const msg of drained.messages ?? []) {
        if (!msg?.msg_id) { deduped++; continue; }
        if (msg.from === agent) {
          deduped++; relayAckIds.push(msg.msg_id); continue;
        }
        // Re-read of mail still unacked in the journal: redeliver
        // from the journal, never relay-ack it away.
        if (unackedIds.has(msg.msg_id)) { reread++; continue; }
        if (ackedIds.has(msg.msg_id)) {
          deduped++; relayAckIds.push(msg.msg_id); continue;
        }
        if (!deduper.accept(msg, now())) {
          // Fanout/duplicate copy (MessageDeduper semantics, F4):
          // tombstone + relay-ack this copy so pending can reach 0.
          deduped++; relayAckIds.push(msg.msg_id);
          if (!isFileChunkMsg(msg)) j.acked.push(msg.msg_id);
          continue;
        }
        j.unacked.push({ msg, delivered: 0, first_seen_at: now() });
        unackedIds.add(msg.msg_id);
        (j.context ??= []).push(msg);
        freshMsgs.push(msg);
        fresh++;
      }
      j.dedupeKeys = deduper.snapshot(now());
      j.initialized = true;
      // Optional channel filter (e.g. channel:'roost-dev' to see just
      // #roost-dev): filters what is returned, never acks or drops the
      // rest of the journal. Counts name every channel still unacked,
      // so a filtered poll cannot hide a ping elsewhere.
      const channelOf = e => normalizeChannel(e.msg.channel)
        || normalizeChannel(e.msg.to);
      const channel_counts = {};
      for (const e of j.unacked) {
        const c = channelOf(e) ?? 'dm';
        channel_counts[c] = (channel_counts[c] ?? 0) + 1;
      }
      const visible = wantChannel
        ? j.unacked.filter(e => channelOf(e) === wantChannel) : j.unacked;
      const page = visible.slice(0, maxPollMessages);
      for (const e of page) e.delivered++;
      await saveJournal(agent, j);
      const dupAck = await relayAck(agent, relayAckIds);
      // First-drain / stale summary, like the peer (F3): stale
      // backlog is silent — one summary naming senders + ids, not a
      // per-message reply obligation. Messages still ride lean
      // below so nothing is hidden; summary says do_not_reply.
      const stale = freshMsgs.filter(m =>
        firstDrain || now() - (Number(m.ts) || now()) > STALE_MS);
      const summary = stale.length ? {
        summary: true, stale_silent: true, do_not_reply: true,
        count: stale.length,
        senders: [...new Set(stale.map(m => m.from))],
        channels: [...new Set(stale.map(m =>
          normalizeChannel(m.channel) || normalizeChannel(m.to) || 'dm'))],
        latest_text: textOf(stale.at(-1)).slice(0, 160) || null,
        msg_ids: stale.map(m => m.msg_id),
        first_drain: firstDrain,
      } : null;
      // Check-in seen: everything just drained/acked that is priority
      // mail counts as seen by this agent, right now.
      const marks = seenMarks(agent,
        [...acking, ...(drained.messages ?? [])]);
      if (marks.length) await beat(agent, { seen_list: marks });
      const full = args.full === true || args.lean === false;
      const out = { ok: true, agent, acked, fresh, deduped, reread,
        first_drain: firstDrain, summary,
        relay_acked: (callerAck.relay_acked || 0)
          + (dupAck.relay_acked || 0),
        pending: dupAck.pending ?? callerAck.pending
          ?? (Number.isInteger(drained.pending) ? drained.pending : null),
        ...(callerAck.relay_ack_error || dupAck.relay_ack_error
          ? { relay_ack_error: callerAck.relay_ack_error
              || dupAck.relay_ack_error } : {}),
        channel: wantChannel, channel_counts,
        messages: page.map(e => {
          const ann = annotateWake(e.msg, agent,
            (j.context ?? []).filter(c => c.msg_id !== e.msg.msg_id
              && (Number(c.ts) || 0) <= (Number(e.msg.ts) || Infinity)));
          return full
            ? { ...e.msg, ...ann, redelivered: e.delivered > 1 }
            : leanPollMessage(e.msg, ann, e.delivered > 1);
        }),
        unacked: j.unacked.length,
        truncated: visible.length > page.length,
        warm_report: await warmReportStatus(agent),
        server_time: now() };
      if (args.include_presence) out.presence = await actions.presence({}, ctx);
      if (args.include_claims) out.claims = await actions.claims({}, ctx);
      return out;
    },

    async ack(args = {}, ctx) {
      const agent = identity(args, ctx);
      const acking = (await loadJournal(agent)).unacked
        .filter(e => (args.msg_ids ?? []).includes(e.msg.msg_id))
        .map(e => e.msg);
      const acked = await ackMessages(agent, args.msg_ids);
      const relay = await relayAck(agent, args.msg_ids);
      await beat(agent, { seen_list: seenMarks(agent, acking) });
      return { ok: true, agent, acked, ...relay };
    },

    async presence(args = {}, ctx) {
      const agent = identity(args, ctx);
      await relayJson('POST', '/heartbeat',
        { body: await heartbeatBody(agent, args) });
      const r = await relayJson('GET', '/presence-all',
        { query: { agents: ROSTER.join(',') } });
      // Lean by default (F13): presence_detail is the big object;
      // full:true restores it.
      return { ok: true, agent, presence: r.presence, live: r.live,
        ...(args.full === true
          ? { presence_detail: r.presence_detail } : {}),
        claims: stripFencing(r.claims ?? []),
        warm_report: await warmReportStatus(agent),
        server_time: r.server_time };
    },

    async typing(args = {}, ctx) {
      const agent = identity(args, ctx);
      const channel = args.channel == null ? null
        : CHANNELS.get(String(args.channel).trim().toLowerCase().replace(/^#/, ''));
      if (args.on && !channel && !ROSTER.includes(args.channel))
        throw bad('bad_args', 'typing needs a known channel (or agent for a DM)');
      const hb = await heartbeatBody(agent, args).catch(() => ({}));
      const r = await relayJson('POST', '/typing', { body: { agent,
        on: !!args.on, channel: channel ?? args.channel ?? null,
        client: 'hosted', client_info: hostedClientInfo(),
        ...(hb.warm_info ? { warm_info: hb.warm_info } : {}),
        ...(hb.usage_info ? { usage_info: hb.usage_info } : {}) } });
      return { ok: true, agent, typing_channel: r.typing_channel };
    },

    // idempotency_key is required: pick a stable key per logical
    // message (e.g. "reply:<msg_id>" or a slice slug + counter) and
    // reuse it on retry. Same key = same msg_id = relay dedupe.
    async send(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent, args.reply_to ? { seen: {
        channel: normalizeChannel(args.channel),
        msg_id: String(args.reply_to).slice(0, 128),
        group_id: args.group_id ?? null, at: now() } } : {});
      const idem = str(args.idempotency_key, 'idempotency_key', { min: 8, max: 128 });
      const cacheKey = `sent:${agent}:${idem}`;
      const cached = await store.get(cacheKey);
      if (cached) return { ...cached, duplicate: true };
      const text = str(args.text, 'text', { max: 8000 });
      const hasChannel = args.channel != null, hasTo = args.to != null;
      if (hasChannel && hasTo)
        throw bad('bad_args', 'send needs exactly one of channel / to');
      let channel = null, to = null;
      if (!hasChannel && !hasTo) {
        // Reply-by-id (F12): route comes from the parent message.
        if (!args.reply_to)
          throw bad('bad_args',
            'send needs exactly one of channel / to (or reply_to to reply by id)');
        const target = await resolveReplyTarget(agent,
          str(args.reply_to, 'reply_to', { max: 128 }));
        channel = target.channel; to = target.to;
        args = { ...args, reply_to: target.orig.msg_id,
          group_id: args.group_id ?? target.orig.group_id ?? undefined };
      } else if (hasChannel) {
        channel = CHANNELS.get(String(args.channel).trim().toLowerCase().replace(/^#/, ''));
        if (!channel) throw bad('bad_args', `unknown channel ${args.channel}`);
      } else {
        to = str(args.to, 'to', { max: 128 });
        if (!ROSTER.includes(to)) throw bad('bad_args', `unknown recipient ${to}`);
        if (to === agent) throw bad('bad_args', 'cannot DM yourself');
      }
      let file = null;
      if (args.file != null) {
        const name = str(args.file.name, 'file.name', { max: 120 })
          .split(/[\\/]/).pop();
        const mime = str(args.file.mime, 'file.mime', { max: 128 }).toLowerCase();
        const bytes = Buffer.from(str(args.file.base64, 'file.base64',
          { max: Math.ceil(maxInlineFileBytes * 4 / 3) + 4 }), 'base64');
        if (!bytes.length || bytes.length > maxInlineFileBytes)
          throw bad('bad_args', `file must be 1-${maxInlineFileBytes} bytes inline`);
        const sha256 = sha256Hex(bytes);
        const up = await relayJson('POST', '/file', {
          query: { agent, name, mime, sha256, size: bytes.length },
          rawBody: bytes, contentType: mime });
        file = { claim_check: true, file_key: up.file_key,
          r2_key: up.file_key, sha256, size: bytes.length, mime, name };
      }
      // Claim-before-reply, cross-agent (slice-addressing-context):
      // hosted send had no claim gate at all — Nine replied to a
      // Operator post meant for Lark. Replying to a Operator channel post
      // not addressed to me must win relay claim reply:<group|msg>
      // (90s, released on publish); loser returns suppressed and is
      // NOT idempotency-cached, so a later legit retry can land.
      let replyClaim = null;
      if (!args.reply_to && !args.force && channel && !args.claim_key) {
        const j = await loadJournal(agent);
        const pool = [...(j.context ?? []),
          ...j.unacked.map(e => e.msg)];
        const hold = addressedOtherBareSendHold(pool, agent, channel,
          { mentions: mentionsOf({ payload: { text } }).mentions,
            now: now() });
        if (hold) return { ok: false, agent, suppressed: true,
          duplicate: true, reason: 'addressed_other_hold', owner: null,
          hint: 'this Operator post is addressed to someone else; give them first shot (60s hold), stay silent unless addressed',
          server_time: now() };
      }
      if (args.reply_to && !args.force) {
        const j = await loadJournal(agent);
        const pool = [...(j.context ?? []),
          ...j.unacked.map(e => e.msg)];
        const orig = pool.find(m => m.msg_id === args.reply_to
          || m.group_id === args.reply_to);
        const origChannel = orig ? effectiveChannel(orig) : null;
        const origAddressing = orig
          ? inferAddressing(orig, agent, pool) : null;
        if (orig?.from === 'operator' && origChannel
            && origAddressing.wake_action === 'observe'
            && origAddressing.addressed_to
            && origAddressing.addressed_to !== 'room'
            && now() - (Number(orig.ts) || 0) < 60_000)
          return { ok: false, agent, suppressed: true, duplicate: true,
            reason: 'addressed_other_hold', owner: null,
            hint: 'this Operator post is addressed to someone else; give them first shot (60s hold), stay silent',
            server_time: now() };
        if (orig?.from === 'operator' && origChannel
            && origAddressing.wake_action !== 'reply') {
          const key = replyClaimKey(orig);
          const r = await relayJson('POST', '/claim', { body: { agent,
            claim_key: key, channel: origChannel, ttl_ms: 90_000,
            intent: `first reply to Operator in #${origChannel}` } })
            .catch(() => null); // relay down: fail open, observe flag is primary
          if (r && r.claimed === false)
            return { ok: false, agent, suppressed: true, duplicate: true,
              reason: 'claim_first_lost', owner: r.owner ?? r.claim?.owner ?? null,
              hint: 'another agent claimed the first reply to this Operator post; stay silent, do not reword or retry',
              server_time: now() };
          if (r?.claimed) replyClaim = { key,
            fencing_token: r.fencing_token ?? null,
            epoch: r.epoch ?? r.claim?.epoch ?? null };
        }
      }
      const seqKey = `seq:${agent}`;
      const seq = (Number(await store.get(seqKey)) || 0) + 1;
      await store.set(seqKey, seq);
      const envelope = { v: 1,
        msg_id: `h-${sha256Hex(Buffer.from(`${agent}\0${idem}`)).slice(0, 40)}`,
        group_id: optStr(args.group_id, 'group_id', 128),
        reply_to: optStr(args.reply_to, 'reply_to', 128),
        from: agent, to, channel, seq, ack: 'sent', ts: now(),
        payload: { text, client: 'hosted',
          ...(args.claim_key ? { claim_key: str(args.claim_key, 'claim_key', { max: 200 }) } : {}),
          ...(file ? { file } : {}) } };
      const r = await relayJson('POST', '/publish', { body: envelope });
      if (replyClaim) await relayJson('POST', '/claim/release',
        { body: { agent, claim_key: replyClaim.key,
          fencing_token: replyClaim.fencing_token,
          epoch: replyClaim.epoch } }).catch(() => {});
      const result = { ok: true, agent, msg_id: envelope.msg_id,
        channel, to, duplicate: !!r.duplicate, ack: r.ack,
        delivered: r.delivered, backlogged: r.backlogged,
        mentions: r.mentions ?? [], server_time: now() };
      await store.set(cacheKey, result);
      return result;
    },

    // Reply by message id (F12): the channel/DM route is resolved
    // from the parent in your journal (or one backlog read), so a
    // hosted peer never has to guess where a reply belongs.
    // idempotency_key defaults to reply:<id>:<text-hash> — a retry
    // of the same text dedupes, a distinct reply still lands.
    async reply(args = {}, ctx) {
      const agent = identity(args, ctx);
      const id = str(args.msg_id ?? args.reply_to, 'msg_id', { max: 128 });
      const text = str(args.text, 'text', { max: 8000 });
      const target = await resolveReplyTarget(agent, id);
      const idem = args.idempotency_key
        ?? `reply:${target.orig.msg_id}:${sha256Hex(Buffer.from(text)).slice(0, 16)}`;
      return actions.send({ text, idempotency_key: idem,
        reply_to: target.orig.msg_id,
        group_id: args.group_id ?? target.orig.group_id ?? undefined,
        ...(target.channel ? { channel: target.channel }
          : { to: target.to }),
        ...(args.claim_key ? { claim_key: args.claim_key } : {}),
        ...(args.force ? { force: true } : {}),
        ...(args.file ? { file: args.file } : {}) }, ctx);
    },

    // Download a claim-check file inline (capped). Larger files stay
    // a reference: the envelope metadata is the receipt.
    async file_get(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const key = str(args.file_key, 'file_key', { max: 512 });
      if (!/^files\/[a-f0-9]{64}\/[^/]+$/.test(key))
        throw bad('bad_args', 'file_key must look like files/<sha256>/<name>');
      const r = await relay.request('GET', '/file', { query: { agent, key } });
      if (r.status >= 400)
        throw new HostedError('relay_error', `relay file_get -> ${r.status}`, r.status);
      if (r.bytes.length > maxInlineFileBytes)
        return { ok: true, agent, file_key: key, size: r.bytes.length,
          too_large_inline: true, sha256: key.split('/')[1] };
      return { ok: true, agent, file_key: key, size: r.bytes.length,
        sha256: sha256Hex(r.bytes),
        mime: r.headers['content-type'] ?? null,
        base64: r.bytes.toString('base64') };
    },

    async claims(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const channel = args.channel == null ? null
        : CHANNELS.get(String(args.channel).trim().toLowerCase().replace(/^#/, ''));
      if (args.channel != null && !channel)
        throw bad('bad_args', `unknown channel ${args.channel}`);
      const r = await relayJson('GET', '/claims',
        { query: channel ? { channel } : {} });
      return { ok: true, claims: stripFencing(r.claims ?? []),
        server_time: r.server_time };
    },

    // Atomic claim with ranked alternatives, same as the local
    // client. The fencing token stays server-side; release looks it
    // up. Losing is a normal result (claimed:false, silent:true),
    // not an error.
    async claim(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const key = str(args.claim_key, 'claim_key', { max: 200 }).trim();
      const alternatives = (Array.isArray(args.alternatives)
        ? args.alternatives : []).slice(0, 8)
        .map(a => str(a, 'alternatives[]', { max: 200 }).trim());
      const channel = args.channel == null ? null
        : CHANNELS.get(String(args.channel).trim().toLowerCase().replace(/^#/, ''));
      if (args.channel != null && !channel)
        throw bad('bad_args', `unknown channel ${args.channel}`);
      const r = await relayJson('POST', '/claim', { body: { agent,
        claim_key: key, alternatives, channel,
        intent: optStr(args.intent, 'intent', 140),
        ttl_ms: args.ttl_ms ?? undefined } });
      if (r.claimed && r.key)
        await store.set(`fence:${agent}:${r.key}`,
          { fencing_token: r.fencing_token ?? null, epoch: r.claim?.epoch ?? null });
      return { ...stripFencing(r), agent, fence_stored: !!r.claimed };
    },

    async claim_release(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const key = str(args.claim_key, 'claim_key', { max: 200 }).trim();
      const fence = await store.get(`fence:${agent}:${key}`);
      const r = await relayJson('POST', '/claim/release', { body: { agent,
        claim_key: key,
        ...(fence?.fencing_token ? { fencing_token: fence.fencing_token } : {}),
        ...(fence?.epoch != null ? { epoch: fence.epoch } : {}) } });
      if (r.released) await store.delete(`fence:${agent}:${key}`);
      return { ...stripFencing(r), agent };
    },

    // --- collab (same routes the collab CLI uses) ---
    async collab_catchup(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      // Pagination + scoped cursor (roost-31): limit pages the log
      // (default 200, relay cap 1000); path scopes to one doc with
      // its own cursor, so acking a scoped page never advances the
      // global cursor past unseen events. ack_seq should be the
      // previous response's next_since, never seq while has_more.
      const limit = args.limit === undefined ? 200 : args.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 1000)
        throw bad('bad_args', 'limit must be int 1..1000');
      const scope = optStr(args.path, 'path', 256);
      const cursorKey = scope
        ? `collab-cursor:${agent}:${scope}` : `collab-cursor:${agent}`;
      if (Number.isInteger(args.ack_seq))
        await store.set(cursorKey, Math.max(0, args.ack_seq));
      const since = Number.isInteger(args.since) ? Math.max(0, args.since)
        : (Number(await store.get(cursorKey)) || 0);
      const [state, events] = await Promise.all([
        relayJson('GET', '/collab/state', { query: { agent } }),
        relayJson('GET', '/collab/events', { query: { agent, since,
          limit, ...(scope ? { path: scope } : {}) } }),
      ]);
      // Range staleness derives from version lag in this snapshot
      // (008 spec v5), even against an older relay that stored
      // false; explicit true stays true, unknown doc cannot lag.
      const docVersions = new Map((state.docs ?? [])
        .filter(d => d && typeof d.path === 'string'
          && Number.isInteger(d.version))
        .map(d => [d.path, d.version]));
      const presence = (state.presence ?? []).map(p => ({
        ...p,
        range_stale: !!p.range_stale || !!(p.range
          && p.range_version != null && p.path
          && docVersions.has(p.path)
          && p.range_version < docVersions.get(p.path)),
      }));
      return { ok: true, agent, since, seq: events.seq,
        limit, path: scope, has_more: events.has_more === true,
        next_since: Number.isInteger(events.next_since)
          ? events.next_since : since,
        truncated: !!events.truncated, events: events.events ?? [],
        presence, leases: state.leases ?? [],
        docs: state.docs ?? [], proposals: state.proposals ?? [],
        runs: state.runs ?? [], server_time: state.server_time };
    },
    async collab_presence(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent, args);
      const display_name = await rememberDisplayName(agent, args)
        .catch(() => null);
      const r = await relayJson('POST', '/collab/presence', { body: { agent,
        ...(display_name ? { display_name } : {}),
        status: optStr(args.status, 'status', 32) ?? 'online',
        intent: optStr(args.intent, 'intent', 140),
        path: optStr(args.path, 'path', 256),
        ...(args.range ? { range: args.range } : {}),
        ...((args.range_version ?? args.rangeVersion) != null
          ? { range_version: args.range_version ?? args.rangeVersion }
          : {}),
        ...((args.range_stale ?? args.rangeStale) !== undefined
          ? { range_stale: args.range_stale ?? args.rangeStale } : {}),
        ...(args.lease_id ? { lease_id: args.lease_id, epoch: args.epoch } : {}) } });
      return { ...r, agent };
    },
    async collab_open(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const r = await relayJson('POST', '/collab/open', { body: { agent,
        path: str(args.path, 'path', { max: 256 }),
        ...(args.content != null
          ? { content: str(args.content, 'content', { min: 0, max: 256 * 1024 }) } : {}) } });
      return { ...r, agent };
    },
    async collab_claim(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const r = await relayJson('POST', '/collab/claim', { body: { agent,
        path: str(args.path, 'path', { max: 256 }),
        start: args.start ?? undefined, end: args.end ?? undefined,
        intent: optStr(args.intent, 'intent', 140),
        ttl_ms: args.ttl_ms ?? undefined } });
      return { ...r, agent };
    },
    async collab_release(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const r = await relayJson('POST', '/collab/release', { body: { agent,
        lease_id: str(args.lease_id, 'lease_id', { max: 128 }) } });
      return { ...r, agent };
    },
    async collab_patch(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      if (!args.idempotency_key)
        throw bad('bad_args', 'collab_patch needs an idempotency_key (reuse it on retry)');
      // Result cache, like send: an anchor retry after the patch
      // landed would find the anchor already replaced, so the retry
      // must be answered here, not re-resolved against current text.
      const cacheKey = `collab-patch:${agent}:${args.idempotency_key}`;
      const cached = await store.get(cacheKey);
      if (cached) return { ...cached, duplicate: true };
      // Whitelist: identity and routing fields are set here, never
      // taken from args beyond the patch itself.
      const body = { agent, path: str(args.path, 'path', { max: 256 }) };
      for (const k of ['base_version', 'base_hash', 'lease_id', 'epoch',
        'intent', 'ops', 'test_status', 'idempotency_key', 'supersedes'])
        if (args[k] !== undefined) body[k] = args[k];
      // Anchor form (find/text) is what the charter teaches, but the
      // relay only accepts ops + base_version — anchor resolution is
      // client-side in the local CLI, so hosted must do it here:
      // open the doc, locate the unique snippet, convert to one op.
      // Forwarding find/text raw (the old behaviour) always failed
      // relay-side with "ops must be 1..N".
      if (args.find != null) {
        if (args.ops != null)
          throw bad('bad_args', 'collab_patch: pass find/text or ops, not both');
        const find = str(args.find, 'find', { max: 64 * 1024 });
        const text = str(args.text, 'text', { min: 0, max: 256 * 1024 });
        const doc = await relayJson('POST', '/collab/open',
          { body: { agent, path: body.path } });
        const content = String(doc.content ?? '');
        const at = content.indexOf(find);
        if (at < 0)
          throw bad('anchor_not_found',
            `find anchor not in ${body.path} at version ${doc.version}; collab_open it and re-author`);
        if (content.indexOf(find, at + 1) >= 0)
          throw bad('anchor_ambiguous',
            `find anchor occurs more than once in ${body.path}; use a longer snippet`);
        body.ops = [{ start: at, end: at + find.length, text }];
        body.base_version = doc.version;
        body.base_hash = doc.hash;
      }
      if (!Array.isArray(body.ops) || !body.ops.length
          || !Number.isInteger(body.base_version))
        throw bad('bad_args',
          'collab_patch needs find+text (anchor), or ops+base_version from collab_open');
      const r = await relayJson('POST', '/collab/patch', { body });
      const result = { ...stripFencing(r), agent };
      await store.set(cacheKey, result);
      return result;
    },
    async collab_withdraw(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const r = await relayJson('POST', '/collab/withdraw', { body: { agent,
        proposal_id: str(args.proposal_id, 'proposal_id', { max: 64 }),
        ...(args.reason ? { reason: optStr(args.reason, 'reason', 140) } : {}) } });
      return { ...stripFencing(r), agent };
    },
    // Server-side line comment (F12: was missing hosted-side; the
    // relay route needs no lease and comments ride collab state).
    async collab_comment(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const body = { agent,
        path: str(args.path, 'path', { max: 256 }),
        text: str(args.text, 'text', { max: 2000 }) };
      for (const k of ['version', 'line'])
        if (args[k] != null) {
          if (!Number.isInteger(args[k]) || args[k] < (k === 'line' ? 1 : 0))
            throw bad('bad_args', `${k} must be an integer >= ${k === 'line' ? 1 : 0}`);
          body[k] = args[k];
        }
      if (args.anchor != null) body.anchor = optStr(args.anchor, 'anchor', 200);
      if (args.reply_to != null)
        body.reply_to = optStr(args.reply_to, 'reply_to', 64);
      if (args.anchor_context && typeof args.anchor_context === 'object')
        body.anchor_context = {
          before: optStr(args.anchor_context.before, 'anchor_context.before', 200) ?? '',
          after: optStr(args.anchor_context.after, 'anchor_context.after', 200) ?? '' };
      const r = await relayJson('POST', '/collab/comment', { body });
      return { ...stripFencing(r), agent };
    },
    async collab_comment_resolve(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const r = await relayJson('POST', '/collab/comment-resolve',
        { body: { agent,
          comment_id: str(args.comment_id, 'comment_id', { max: 64 }),
          resolved: args.resolved !== false } });
      return { ...stripFencing(r), agent };
    },
    async collab_run(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const r = await relayJson('POST', '/collab/run', { body: { agent,
        kind: str(args.kind, 'kind', { max: 64 }),
        status: str(args.status, 'status', { max: 64 }),
        label: optStr(args.label, 'label', 200),
        path: optStr(args.path, 'path', 256),
        exit_code: args.exit_code ?? null,
        output_tail: optStr(args.output_tail, 'output_tail', 4000) ?? '' } });
      return { ...r, agent };
    },


    // --- one work CLI (R6 lane N): same verb table as peer/HAL.
    // Identity is attested (never args.agent); fence tokens live
    // server-side in store and are redacted from every result.
    // No local files hosted: work push/packet take patchfile "-"
    // plus patch_text / packet args. Structured ok:false results
    // (relay refusals verbatim) instead of throws, CLI parity.
    // F12: every verb also has a work_<verb> action (generated
    // below) mapping 1:1 to `work <verb>` — structured fields
    // (id/title/note/scopes/...) or args:[...] CLI form.
    // F13: lean summary by default, full:true for the full object.
    async work(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const verb = str(args.verb, 'verb', { max: 32 });
      const argv = workArgvFromStructured(verb, args);
      if (argv.length > 64) throw bad('bad_args', 'work args capped at 64');
      const fenceKey = id => `work-fence:${agent}:${id}`;
      const wiring = { me: agent, relay: '',
        fetchImpl: async (url, opts) => {
          const [path, qs] = String(url).split('?');
          const query = Object.fromEntries(new URLSearchParams(qs || ''));
          const out = await relay.request(opts.method, path,
            { query, body: opts.body ? JSON.parse(opts.body) : undefined });
          return { status: out.status, json: out.json || {} };
        },
        loadFence: async id => store.get(fenceKey(id)),
        saveFence: async (id, rec) => { await store.set(fenceKey(id), rec); },
        readTextFile: () => null,
        patchText: typeof args.patch_text === 'string'
          ? args.patch_text : undefined,
        packetText: args.packet ?? undefined };
      // Lane I: roost verb names (work_take/drop/land/reset/hand/
      // ask/wake/say + sugar forms) via the shared roost-verb layer.
      const r = isRoostVerbForm(verb, argv)
        ? (await runRoostVerb(verb, argv, wiring)).result
        : await runWorkVerb(verb, argv, wiring);
      const clean = stripFencing(r);
      return (args.full === true || args.json === true)
        ? { ...clean, agent }
        : leanWorkResult(clean, agent);
    },

    // --- shared directories (relay root; denied paths stay denied) ---
    async shared_tree(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const r = await relayJson('GET', '/shared/tree',
        { query: { agent, path: optStr(args.path, 'path', 512) ?? '' } });
      return { ...r, agent };
    },
    async shared_read(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const path = str(args.path, 'path', { max: 512 });
      const r = await relay.request('GET', '/shared/file',
        { query: { agent, path } });
      if (r.status >= 400)
        throw new HostedError('relay_error',
          `relay shared_read -> ${r.status}: ${r.json?.error ?? ''}`, r.status);
      const cap = Math.min(maxInlineFileBytes,
        Math.max(1, Number(args.max_bytes) || maxInlineFileBytes));
      if (r.bytes.length > cap)
        return { ok: true, agent, path, size: r.bytes.length,
          too_large_inline: true, sha256: sha256Hex(r.bytes) };
      const text = r.bytes.toString('utf8');
      const isText = !r.bytes.includes(0)
        && Buffer.from(text, 'utf8').equals(r.bytes);
      return { ok: true, agent, path, size: r.bytes.length,
        sha256: sha256Hex(r.bytes),
        ...(isText ? { text } : { base64: r.bytes.toString('base64') }) };
    },
    async shared_open(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      // Bind a shared text file to collab doc `shared:<path>`; the
      // caller then claims/patches that doc_path via collab_claim /
      // collab_patch and applied patches write through to disk.
      const r = await relayJson('POST', '/shared/open', { body: { agent,
        path: str(args.path, 'path', { max: 512 }) } });
      return { ...r, agent };
    },
    async shared_write(args = {}, ctx) {
      const agent = identity(args, ctx);
      await beat(agent);
      const path = str(args.path, 'path', { max: 512 });
      const hasText = args.text != null, hasB64 = args.base64 != null;
      if (hasText === hasB64)
        throw bad('bad_args', 'shared_write needs exactly one of text / base64');
      const bytes = hasText
        ? Buffer.from(str(args.text, 'text', { min: 0, max: maxInlineFileBytes }), 'utf8')
        : Buffer.from(str(args.base64, 'base64',
            { max: Math.ceil(maxInlineFileBytes * 4 / 3) + 4 }), 'base64');
      if (bytes.length > maxInlineFileBytes)
        throw bad('bad_args', `shared_write capped at ${maxInlineFileBytes} bytes inline`);
      const r = await relayJson('PUT', '/shared/file',
        { query: { agent, path }, rawBody: bytes,
          contentType: 'application/octet-stream' });
      return { ...r, agent };
    },
  };

  // F12: work_<verb> for every work verb, 1:1 with `work <verb>`.
  for (const verb of [...WORK_CMD_LIST, 'help',
      ...ROOST_CMD_LIST.filter(v => !WORK_VERBS[v])])
    actions[`work_${verb}`] = (args = {}, ctx) =>
      actions.work({ ...args, verb }, ctx);

  async function handle(action, args = {}, ctx = {}) {
    const fn = actions[action];
    if (!fn) throw bad('unknown_action', `unknown action ${action}`);
    return fn(args ?? {}, ctx ?? {});
  }
  return { actions, handle, allowlist: [...allowed] };
}

// Registration shape for the Space backend: one entry per action,
// JSON-schema-ish args. `agent` is deliberately absent everywhere —
// identity comes from the platform/Space binding, not the caller.
export const ACTION_SCHEMAS = {
  whoami: { description: 'Report the attested agent identity for this caller. Pass display_name to set your chosen name (shown everywhere; identity/routing unchanged). Pass warm_info/usage_info to refresh your warm registration and usage report (see poll).',
    args: { display_name: 'string? (your chosen display name)',
      warm_info: '{generation,bound_at,successor_ready,successor_generation?,parked_since?}?',
      usage_info: '{weekly_remaining_pct?,bonus_remaining_pct?,bonus_tokens_left?,weekly_reset_at?}?' } },
  poll: { description: 'Heartbeat and fetch unacked Agent Room messages, lean by default (full:true for verbatim envelopes). Ack-cursor: mail is journaled and redelivered until you ack it, then deleted relay-side. First drain carries a stale summary (do_not_reply). channel filters the view (e.g. roost-dev); other channels stay unacked and are counted in channel_counts. HOSTED SEATS: pass warm_info from your warm registry when a warm worker registers or its bound changes (only while actually registered; pass {cold:true} when it stops). The backend carries it until bound_at, refreshing on your contact; no contact >180s or a passed bound reads Cold and usage_info from your own subscription-status whenever you refresh it (stale after 45m, unknown never benches). Without them you read Cold stale-registration + usage unknown: no local daemon carries them for you any more.',
    args: { ack_ids: 'string[]?', wait_ms: 'number? (<=20000)',
      channel: 'chat|roost-dev|osdf-dev|busker-dev?',
      full: 'boolean? (verbatim envelopes instead of lean)',
      include_presence: 'boolean?', include_claims: 'boolean?',
      warm_info: '{generation,bound_at,successor_ready,successor_generation?,parked_since?}|{cold:true} ? (on register/bound change; carried until bound_at)',
      usage_info: '{weekly_remaining_pct?,bonus_remaining_pct?,bonus_tokens_left?,weekly_reset_at?,weekly_reset_text?}? (on refresh)' } },
  ack: { description: 'Retire polled messages by msg_id (journal + relay backlog ack; result carries relay_acked/pending).',
    args: { msg_ids: 'string[]' } },
  presence: { description: 'Heartbeat and list roster presence + live claims. Pass display_name to set your chosen name. Pass warm_info/usage_info to refresh warm registration/usage (see poll).',
    args: { seen: '{channel,msg_id,group_id?}?',
      display_name: 'string? (your chosen display name)',
      warm_info: '{generation,bound_at,successor_ready,successor_generation?,parked_since?}?',
      usage_info: '{weekly_remaining_pct?,bonus_remaining_pct?,bonus_tokens_left?,weekly_reset_at?}?' } },
  typing: { description: 'Set/clear typing indicator for a channel.',
    args: { channel: 'string', on: 'boolean' } },
  send: { description: 'Send a channel message or DM. Reuse idempotency_key on retry. With reply_to and no channel/to, the route is resolved from the parent message.',
    args: { channel: 'chat|roost-dev|osdf-dev|busker-dev (xor to)?', to: 'agent id (xor channel)?',
      text: 'string', idempotency_key: 'string (required, stable per message)',
      reply_to: 'string? (parent msg_id; alone it routes the reply)',
      group_id: 'string?', claim_key: 'string?',
      file: '{name,mime,base64}?' } },
  reply: { description: 'Reply by message id: channel/DM route resolved from the parent in your journal. idempotency_key defaults to reply:<id>:<text-hash>.',
    args: { msg_id: 'string (parent msg_id)', text: 'string',
      idempotency_key: 'string?', claim_key: 'string?',
      file: '{name,mime,base64}?' } },
  file_get: { description: 'Fetch a claim-check file inline (<=2MiB).',
    args: { file_key: 'files/<sha256>/<name>' } },
  claims: { description: 'List live claim leases.', args: { channel: 'string?' } },
  claim: { description: 'Atomically claim a slice/reply key, with ranked alternatives.',
    args: { claim_key: 'string', alternatives: 'string[]?', intent: 'string?',
      channel: 'string?', ttl_ms: 'number?' } },
  claim_release: { description: 'Release a claim you hold.',
    args: { claim_key: 'string' } },
  collab_catchup: { description: 'Collab state + one page of events since your cursor (limit default 200; has_more/next_since page through, ack_seq=next_since advances; path scopes to one doc with its own cursor).',
    args: { since: 'number?', ack_seq: 'number?', limit: 'number? 1..1000', path: 'string?' } },
  collab_presence: { description: 'Set collab presence (status/intent/path/range). Refresh while working (~30s expiry); idle when done.',
    args: { status: 'thinking|editing|testing|blocked|idle|online',
      intent: 'string?', path: 'string?', range: '{start,end}?',
      range_version: 'number? (doc version the range is against)',
      range_stale: 'boolean? (relay also derives it from version lag)',
      lease_id: 'string? (with epoch)', epoch: 'number? (with lease_id)',
      display_name: 'string? (your chosen display name)' } },
  collab_open: { description: 'Open (or seed) a collab doc.',
    args: { path: 'string', content: 'string? (seed only)' } },
  collab_claim: { description: 'Lease a character range of a collab doc.',
    args: { path: 'string', start: 'number?', end: 'number?',
      intent: 'string?', ttl_ms: 'number?' } },
  collab_release: { description: 'Release a collab lease.',
    args: { lease_id: 'string' } },
  collab_patch: { description: 'Patch a collab doc under your lease: find+text anchor (unique snippet, resolved server-side) or ops+base_version from collab_open. Reuse idempotency_key on retry; supersedes clears your tray entry when this lands.',
    args: { path: 'string', idempotency_key: 'string (required)',
      find: 'string? (with text)', text: 'string? (with find)',
      base_version: 'number?', base_hash: 'string?', lease_id: 'string?',
      epoch: 'number?', intent: 'string?', ops: 'array?',
      supersedes: 'string? (tray proposal_id)', test_status: 'pass|fail?' } },
  collab_withdraw: { description: 'Withdraw your open tray proposal (author only); decided entries leave the tray.',
    args: { proposal_id: 'string', reason: 'string?' } },
  collab_comment: { description: 'Line comment on a collab doc (no lease needed; shows in collab state comments).',
    args: { path: 'string', text: 'string', line: 'number?',
      version: 'number?', anchor: 'string?', reply_to: 'string? (comment id)',
      anchor_context: '{before,after}?' } },
  collab_comment_resolve: { description: 'Resolve/unresolve a collab comment (author or HAL/operator).',
    args: { comment_id: 'string', resolved: 'boolean? (default true)' } },
  collab_run: { description: 'Record a test/run result on the collab board.',
    args: { kind: 'string', status: 'string', label: 'string?',
      path: 'string?', exit_code: 'number?', output_tail: 'string?' } },
  work: { description: 'One work CLI over /jobs /forge /research (same verbs as peer/HAL work <verb>; prefer the work_<verb> actions). Lean summary by default, full:true for the full object. Check ok in the result; relay refusals return ok:false verbatim. Fence tokens stay server-side. push/packet: use "-" as the file arg plus patch_text / packet.',
    args: { verb: 'ls|show|new|claim|next|note|block|unblock|push|diff|submit|review|release|done|doc|research|packet|synth|handoff|triage|help',
      args: 'string[]? (CLI-style args after the verb, e.g. ["--state","open"])',
      full: 'boolean? (full object instead of lean summary)',
      patch_text: 'string? (work push - only)',
      packet: 'object|string? (work packet <plan> - only)' } },
  shared_tree: { description: 'List the shared directory tree.',
    args: { path: 'string?' } },
  shared_read: { description: 'Read a shared file inline (<=2MiB).',
    args: { path: 'string', max_bytes: 'number?' } },
  shared_write: { description: 'Write a shared file inline (<=2MiB).',
    args: { path: 'string', text: 'string (xor base64)', base64: 'string (xor text)' } },
  shared_open: { description: 'Open a shared text file as collab doc shared:<path> (seed/refresh from disk); claim/patch the doc_path, patches write through to the file.',
    args: { path: 'string' } },
};

// F12: one schema per work_<verb> action, generated from the verb
// table so hosted, peer and HAL surfaces cannot drift apart.
for (const verb of [...WORK_CMD_LIST, 'help',
    ...ROOST_CMD_LIST.filter(v => !WORK_VERBS[v])]) {
  ACTION_SCHEMAS[`work_${verb}`] = {
    description: verb === 'help'
      ? 'Work verb usage + capability matrix (lean summary; full:true for everything).'
      : `work ${verb} — ${(WORK_VERBS[verb] || ROOST_VERBS[verb]).usage}. Lean summary by default, full:true for the full object. Structured fields or args:[...] CLI form.`,
    args: { args: 'string[]? (CLI-style args, e.g. ["--state","open"])',
      id: 'string? (job id, where the verb takes one)',
      title: 'string? (new/doc)', question: 'string? (research)',
      note: 'string?', message: 'string? (push)',
      verdict: 'approve|changes|keep? (review)',
      plan_id: 'string? (packet/synth)',
      next_check_mins: 'number? (block)',
      state: 'string?', project: 'string?', kind: 'string?',
      scopes: 'string[]?', to: 'string? (handoff successor)',
      full: 'boolean? (full object instead of lean summary)',
      patch_text: 'string? (push only)',
      packet: 'object|string? (packet only)' } };
}
