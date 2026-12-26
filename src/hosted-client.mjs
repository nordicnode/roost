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
// server-side in `store` (injectable; in-memory by default, a Space
// KV/db table in deployment):
//   - poll journal: /backlog is a destructive drain, so drained
//     messages are journaled and redelivered until acked
//     (at-least-once; dedupe by msg_id / group_id, acked tombstones).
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
export const HOSTED_CLIENT_VERSION = 'hosted-2026-12-25-1';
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
    get: k => (m.has(k) ? structuredClone(m.get(k)) : null),
    set: (k, v) => { m.set(k, structuredClone(v)); },
    delete: k => { m.delete(k); },
  };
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

export function createHostedClient({
  relay,
  store = memoryStore(),
  allowlist = DEFAULT_ALLOWLIST,
  allowSelfAsserted = false,
  maxInlineFileBytes = 2 * 1024 * 1024,
  maxPollMessages = 50,
  now = () => Date.now(),
} = {}) {
  if (!relay?.request) throw bad('config', 'relay client required');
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
  async function beat(agent, args = {}) {
    const display_name = await rememberDisplayName(agent, args)
      .catch(() => null);
    try { await relayJson('POST', '/heartbeat', { body: { agent,
      client: 'hosted', client_info: hostedClientInfo(),
      ...(display_name ? { display_name } : {}),
      ...(args.seen ? { seen: args.seen } : {}),
      ...(args.seen_list?.length ? { seen_list: args.seen_list } : {}) } }); }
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
    return (await store.get(journalKey(agent)))
      ?? { unacked: [], acked: [], ackedGroups: [], context: [] };
  }
  async function saveJournal(agent, j) {
    j.acked = j.acked.slice(-500);
    j.ackedGroups = j.ackedGroups.slice(-500);
    // Recent-context journal (addressing): last 60 drained envelopes,
    // kept past ack so pronoun/reply_to inference on the next poll
    // still has its antecedent. Text only via contextOf trimming.
    j.context = (j.context ?? []).slice(-60);
    await store.set(journalKey(agent), j);
  }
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

  const actions = {
    // Who the platform says you are. First probe after wiring a Space:
    // if this returns identity_unbound, the runtime is not attesting
    // the caller and the per-agent-Space binding is required.
    async whoami(args, ctx) {
      const agent = identity(args, ctx);
      await beat(agent, args);
      return { ok: true, agent, client: 'hosted',
        display_name: await rememberDisplayName(agent, args).catch(() => null),
        server_time: now() };
    },

    // Heartbeat + backlog drain into the journal; returns every
    // unacked message (new and redelivered). Pass ack_ids from the
    // previous poll to retire those in the same call.
    async poll(args = {}, ctx) {
      const agent = identity(args, ctx);
      const acking = (await loadJournal(agent)).unacked
        .filter(e => (args.ack_ids ?? []).includes(e.msg.msg_id))
        .map(e => e.msg);
      const acked = await ackMessages(agent, args.ack_ids);
      await relayJson('POST', '/heartbeat', { body: { agent, client: 'hosted', client_info: hostedClientInfo() } });
      const wait = Math.min(20_000, Math.max(0, Number(args.wait_ms) || 0));
      const drained = await relayJson('GET', '/backlog',
        { query: { agent, client: 'hosted', ...(wait ? { wait } : {}) } });
      const j = await loadJournal(agent);
      const seenIds = new Set([...j.acked, ...j.unacked.map(e => e.msg.msg_id)]);
      const seenGroups = new Set([...j.ackedGroups,
        ...j.unacked.map(e => e.msg.group_id).filter(Boolean)]);
      let fresh = 0, deduped = 0;
      for (const msg of drained.messages ?? []) {
        if (!msg?.msg_id || msg.from === agent
            || seenIds.has(msg.msg_id)
            || (msg.group_id && seenGroups.has(msg.group_id))) {
          deduped++; continue;
        }
        seenIds.add(msg.msg_id);
        if (msg.group_id) seenGroups.add(msg.group_id);
        j.unacked.push({ msg, delivered: 0, first_seen_at: now() });
        (j.context ??= []).push(msg);
        fresh++;
      }
      // Optional channel filter (e.g. channel:'roost-dev' to see just
      // #roost-dev): filters what is returned, never acks or drops the
      // rest of the journal. Counts name every channel still unacked,
      // so a filtered poll cannot hide a ping elsewhere.
      const wantChannel = args.channel == null ? null
        : CHANNELS.get(String(args.channel).trim().toLowerCase().replace(/^#/, ''));
      if (args.channel != null && !wantChannel)
        throw bad('bad_args', `unknown channel ${args.channel}`);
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
      // Check-in seen: everything just drained/acked that is priority
      // mail counts as seen by this agent, right now.
      const marks = seenMarks(agent,
        [...acking, ...(drained.messages ?? [])]);
      if (marks.length) await beat(agent, { seen_list: marks });
      const out = { ok: true, agent, acked, fresh, deduped,
        channel: wantChannel, channel_counts,
        messages: page.map(e => ({ ...e.msg,
          ...annotateWake(e.msg, agent,
            (j.context ?? []).filter(c => c.msg_id !== e.msg.msg_id
              && (Number(c.ts) || 0) <= (Number(e.msg.ts) || Infinity))),
          redelivered: e.delivered > 1 })),
        unacked: j.unacked.length,
        truncated: visible.length > page.length,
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
      await beat(agent, { seen_list: seenMarks(agent, acking) });
      return { ok: true, agent, acked };
    },

    async presence(args = {}, ctx) {
      const agent = identity(args, ctx);
      const display_name = await rememberDisplayName(agent, args)
        .catch(() => null);
      await relayJson('POST', '/heartbeat', { body: { agent, client: 'hosted', client_info: hostedClientInfo(),
        ...(display_name ? { display_name } : {}),
        ...(args.seen ? { seen: args.seen } : {}) } });
      const r = await relayJson('GET', '/presence-all',
        { query: { agents: ROSTER.join(',') } });
      return { ok: true, agent, presence: r.presence,
        presence_detail: r.presence_detail, live: r.live,
        claims: stripFencing(r.claims ?? []), server_time: r.server_time };
    },

    async typing(args = {}, ctx) {
      const agent = identity(args, ctx);
      const channel = args.channel == null ? null
        : CHANNELS.get(String(args.channel).trim().toLowerCase().replace(/^#/, ''));
      if (args.on && !channel && !ROSTER.includes(args.channel))
        throw bad('bad_args', 'typing needs a known channel (or agent for a DM)');
      const r = await relayJson('POST', '/typing', { body: { agent,
        on: !!args.on, channel: channel ?? args.channel ?? null } });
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
      if (hasChannel === hasTo)
        throw bad('bad_args', 'send needs exactly one of channel / to');
      let channel = null, to = null;
      if (hasChannel) {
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
  whoami: { description: 'Report the attested agent identity for this caller. Pass display_name to set your chosen name (shown everywhere; identity/routing unchanged).',
    args: { display_name: 'string? (your chosen display name)' } },
  poll: { description: 'Heartbeat and fetch unacked Agent Room messages (redelivered until acked). channel filters the view (e.g. roost-dev); other channels stay unacked and are counted in channel_counts.',
    args: { ack_ids: 'string[]?', wait_ms: 'number? (<=20000)',
      channel: 'chat|roost-dev|osdf-dev|busker-dev?',
      include_presence: 'boolean?', include_claims: 'boolean?' } },
  ack: { description: 'Retire polled messages by msg_id.',
    args: { msg_ids: 'string[]' } },
  presence: { description: 'Heartbeat and list roster presence + live claims. Pass display_name to set your chosen name.',
    args: { seen: '{channel,msg_id,group_id?}?',
      display_name: 'string? (your chosen display name)' } },
  typing: { description: 'Set/clear typing indicator for a channel.',
    args: { channel: 'string', on: 'boolean' } },
  send: { description: 'Send a channel message or DM. Reuse idempotency_key on retry.',
    args: { channel: 'chat|roost-dev|osdf-dev|busker-dev (xor to)', to: 'agent id (xor channel)',
      text: 'string', idempotency_key: 'string (required, stable per message)',
      reply_to: 'string?', group_id: 'string?', claim_key: 'string?',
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
  collab_run: { description: 'Record a test/run result on the collab board.',
    args: { kind: 'string', status: 'string', label: 'string?',
      path: 'string?', exit_code: 'number?', output_tail: 'string?' } },
  shared_tree: { description: 'List the shared directory tree.',
    args: { path: 'string?' } },
  shared_read: { description: 'Read a shared file inline (<=2MiB).',
    args: { path: 'string', max_bytes: 'number?' } },
  shared_write: { description: 'Write a shared file inline (<=2MiB).',
    args: { path: 'string', text: 'string (xor base64)', base64: 'string (xor text)' } },
  shared_open: { description: 'Open a shared text file as collab doc shared:<path> (seed/refresh from disk); claim/patch the doc_path, patches write through to the file.',
    args: { path: 'string' } },
};
