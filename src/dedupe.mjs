// Duplicate suppression for agent-comms (Operator, 2026-12-23 21:42 PST).
//
// Rules, in order:
// 1. NO canned ack is ever published to Operator (or anyone). Acks are the
//    internal envelope/relay ack only; humans see real replies only.
// 2. Fanout copies (desktop Everyone/Room = direct DM + room post, each
//    with its own msg_id) share one group_id AND identical content, and
//    dedupe on sender + group_id + content fingerprint, ignoring
//    channel/to (legacy direct copy is channel:null, room copy is
//    channel:'room' — keying on channel double-wakes, 0010 2026-12-24).
//    group_id alone is NOT identity: replies reuse it as a thread/claim
//    key (0012: 13 claim_keys repeat, 8 with distinct msg_ids), so a
//    distinct reply sharing the group must still wake. Legacy copies
//    without group_id dedupe on sender + content within a short window.
// 3. Stale backlog (first-install drain, or messages older than the
//    stale window) never wakes per-message and never gets acked/replied
//    to individually: at most ONE summary wake per batch, from which the
//    agent may send at most one summary reply.
// 4. payload.auto messages and bare canned-ack texts are internal noise:
//    logged, never wake, never answered.
//
// Standalone clients (peer/agent-peer.mjs, desktop/agent-room.mjs,
// hal-listener.mjs) inline a copy of this logic because they deploy as
// single files; keep them in sync with this module. Tests import this.

export const DEDUPE_WINDOW_MS = 60_000; // group+content copies land within ~1s
export const TEXT_DEDUPE_WINDOW_MS = 15_000; // no-group sender+content copies
export const STALE_MS = 10 * 60_000;    // older than this = backlog, not live

export function normalizeText(t) {
  return String(t ?? '').toLowerCase().trim().replace(/\s+/g, ' ').replace(/[.!\s]+$/, '');
}

const CANNED_ACKS = new Set([
  'got it', 'got it — hal here, pinged. one sec', 'hal received. logged',
  'ack', 'acknowledged', 'received', 'logged',
]);
export function isCannedAck(m) {
  if (m?.payload?.auto) return true;
  const t = normalizeText(m?.payload?.text);
  return CANNED_ACKS.has(t) || /here — got your message, logged to my inbox/.test(t);
}

export function groupIdOf(m) {
  return m?.group_id || m?.payload?.group_id || null;
}

// File chunks (008, 2026-12-24): chunked sends share
// group_id = transfer_id across every chunk, so a bare group key
// accepts chunk 0 and drops chunks 1+ before assembly sees them
// (part-0-only .parts). A valid chunk keys on
// transfer_id+index+count alone — channel/to stay out, so a
// direct+room fanout copy of one part still collapses. Count rides
// in the key so pruneSeenKeys can tell a complete transfer from an
// incomplete one after a restart (tombstone collapse, below).
// Malformed chunks (no usable transfer/index/count) get no chunk
// key and fall back to the group key in dedupeKeys, so assembly
// rejects them downstream instead of dedupe swallowing them into
// another transfer. A dropped chunk never marks its msg_id seen
// (below), so a replay of that exact envelope is re-evaluated
// rather than swallowed by the seen set; chunks already dropped
// by older code sit in persisted seen state and still need fresh
// msg_ids.
export function isFileChunk(m) {
  return !!m?.payload?.file_chunk && typeof m.payload.file_chunk === 'object';
}

// Valid chunk identity, or null for a malformed chunk.
function chunkIdentity(m) {
  if (!isFileChunk(m)) return null;
  const c = m.payload.file_chunk;
  const tid = c.transfer_id ?? c.transferId;
  const tidOk = (typeof tid === 'string' && tid.length > 0)
    || (typeof tid === 'number' && Number.isFinite(tid));
  const idx = typeof c.index === 'string' && /^\d+$/.test(c.index)
    ? Number(c.index) : c.index;
  const count = typeof c.count === 'string' && /^\d+$/.test(c.count)
    ? Number(c.count) : c.count;
  // Safe-integer index/count (no precision collisions on huge string
  // indexes), index bounded by count, and count itself must be valid:
  // a malformed count (0/-1/1.5/'x'/missing/unsafe) getting a c: key
  // would poison chunk 0 for the legit transfer. Type-tag tid so
  // numeric 1 and string "1" are different transfers.
  const idxOk = Number.isSafeInteger(idx) && idx >= 0
    && Number.isSafeInteger(count) && count >= 1 && idx < count;
  return tidOk && idxOk ? { tid, idx, count } : null;
}
const chunkPrefix = (m, tid) => `${m?.from}:${typeof tid}:${tid}`;

export function fileChunkKey(m) {
  const id = chunkIdentity(m);
  return id ? `c:${chunkPrefix(m, id.tid)}:${id.idx}:${id.count}` : null;
}

// Tombstone for a completed+collapsed transfer (008 tombstone set
// 01ad96ca, probed 009): plain eviction of a complete transfer's
// c: keys would let a late single chunk start a fresh pinned
// incomplete transfer and a full replay re-save, so pruneSeenKeys
// collapses it to ONE d: key and accept() drops any chunk of a
// tombstoned transfer. Keyed on sender+tid alone — channel/to out,
// same as c: — and derived from the tid even when index/count are
// malformed, so a malformed-count replay of a tombstoned transfer
// drops at dedupe instead of falling through to the group key.
export function tombstoneKey(m) {
  if (!isFileChunk(m)) return null;
  const c = m.payload.file_chunk;
  const tid = c.transfer_id ?? c.transferId;
  const tidOk = (typeof tid === 'string' && tid.length > 0)
    || (typeof tid === 'number' && Number.isFinite(tid));
  return tidOk ? `d:${chunkPrefix(m, tid)}` : null;
}

// Legacy pre-count chunk key (c:from:type:tid:idx), still honoured
// against persisted seen state from before count rode in the key.
export function legacyChunkKey(m) {
  const id = chunkIdentity(m);
  return id ? `c:${chunkPrefix(m, id.tid)}:${id.idx}` : null;
}

// True when seenKeys already proves this chunk is a replay: its
// transfer tombstoned, or a legacy pre-count key for this index.
export function isChunkReplay(m, seenKeys) {
  if (!isFileChunk(m)) return false;
  const dk = tombstoneKey(m), lk = legacyChunkKey(m);
  return (!!dk && seenKeys.has(dk)) || (!!lk && seenKeys.has(lk));
}

export const CHUNK_COMPLETE_GRACE_MS = 24 * 3600e3;

// Persisted seenKeys pruning. A complete transfer (all indices
// 0..count-1 present, one agreed count) whose newest chunk is at
// or before the grace cutoff (default: the 24h cutoff) collapses
// to one d: tombstone; incomplete/conflicting/legacy c: keys stay
// pinned (a dropped chunk can still arrive; legacy keys can't
// prove completeness — finite, pre-upgrade only). Tombstones are
// capped newest-`cap`, oldest evicted first, ordered by
// (ts, key) so equal-ts survivors are deterministic regardless of
// entry/reload order (009 probe residual): growth is one capped
// entry per transfer, not one per chunk forever, at the price
// that a replay older than the tombstone cap can re-accept — the
// same bounded-dedupe tradeoff g: keys already make. Other keys
// keep filter-then-last-`cap`. Assumption: a recovery resend
// mints a fresh transfer_id (senders use a random UUID per file)
// rather than reusing one. Inline save() copies in
// peer/agent-peer.mjs and hal-listener.mjs mirror this.
export function pruneSeenKeys(entries, cutoff, cap = 2000, opts = {}) {
  const graceCutoff = opts.graceCutoff ?? cutoff;
  const tombstones = new Map(), msgTombstones = new Map(),
    pinned = [], rest = [], groups = new Map();
  // m:<msg_id> plain-message tombstones: accept() writes one per
  // plain message so that when the persisted seen list evicts the
  // id (slice(-cap) in save/snapshot), the tombstone still blocks a
  // replay from re-waking. Entries whose id is still in the retained
  // seen list (opts.retainedMsgIds) are redundant and dropped, so
  // the cap covers the evicted segment beyond the seen list, not a
  // copy of it. Capped newest-cap, (ts, key) order like d:.
  const retained = opts.retainedMsgIds
    ? new Set(opts.retainedMsgIds) : null;
  for (const [k, ts] of entries) {
    if (k.startsWith('m:')) {
      if (retained?.has(k.slice(2))) continue;
      if (!(msgTombstones.get(k) >= ts)) msgTombstones.set(k, ts);
    } else if (k.startsWith('d:')) {
      if (!(tombstones.get(k) >= ts)) tombstones.set(k, ts);
    } else if (k.startsWith('c:')) {
      const m = /^c:(.*):(\d+):(\d+)$/.exec(k);
      const idx = m && Number(m[2]), count = m && Number(m[3]);
      if (!m || !Number.isSafeInteger(idx) || !Number.isSafeInteger(count)
        || count < 1 || idx >= count) { pinned.push([k, ts]); continue; }
      const g = groups.get(m[1]) || { counts: new Set(), idxs: new Set(), maxTs: -Infinity, keys: [] };
      g.counts.add(count); g.idxs.add(idx); g.maxTs = Math.max(g.maxTs, ts); g.keys.push([k, ts]);
      groups.set(m[1], g);
    } else if (ts >= cutoff) rest.push([k, ts]);
  }
  for (const [prefix, g] of groups) {
    const [count] = g.counts;
    const complete = g.counts.size === 1 && g.idxs.size === count;
    if (complete && g.maxTs <= graceCutoff) {
      const dk = `d:${prefix}`;
      if (!(tombstones.get(dk) >= g.maxTs)) tombstones.set(dk, g.maxTs);
    } else pinned.push(...g.keys);
  }
  const lastCap = arr => (cap > 0 ? arr.slice(-cap) : []);
  const byTsKey = (a, b) =>
    (a[1] - b[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  const tombs = lastCap([...tombstones].sort(byTsKey));
  const msgTombs = lastCap([...msgTombstones].sort(byTsKey));
  return [...tombs, ...msgTombs, ...pinned, ...lastCap(rest)];
}

// Lifecycle fingerprint (0010, 2026-12-24): tray/proposal updates reuse
// a group_id and often repeat the same text, so status/reason/decided_seq/
// epoch are content — a decided update must wake even when its text and
// group match the open one it supersedes. Absent fields add nothing, so
// plain messages keep their old fingerprint (and empty stays empty).
export function lifecycleFingerprint(m) {
  const p = m?.payload || {}, tray = p.tray || {};
  const fields = [p.status, p.reason, p.decided_seq ?? p.decidedSeq, p.epoch,
    tray.id, tray.state ?? tray.status, tray.reason,
    tray.decided_seq ?? tray.decidedSeq, tray.epoch];
  return fields.some(v => v !== undefined && v !== null && v !== '')
    ? `life:${fields.map(v => v ?? '').join('/')}` : '';
}

// Content fingerprint: what a fanout copy preserves byte-for-byte-ish.
// File chunks include transfer+index so parts of one transfer (which may
// share a group_id) never dedupe each other; a copy of the same part does.
export function contentFingerprint(m) {
  const text = normalizeText(m?.payload?.text);
  const life = lifecycleFingerprint(m);
  const chunk = m?.payload?.file_chunk;
  if (chunk) return `chunk:${chunk.transfer_id || chunk.sha256 || ''}:${chunk.index ?? ''}/${chunk.count ?? ''}:${chunk.sha256 || chunk.name || ''}:${text}${life ? `:${life}` : ''}`;
  const file = m?.payload?.file;
  if (file) return `file:${file.sha256 || file.name || ''}:${text}${life ? `:${life}` : ''}`;
  return life ? `${text}:${life}` : text;
}

// Text-dedupe scope (UX/CLI review F8, PR-3): the t: key is
// channel-scoped. "yes" in #chat then "yes" in #roost-dev 2s
// later (same sender, distinct group_ids) used to dedupe the
// second as a copy of the first — they are two messages in two
// channels. Cross-channel fanout copies of ONE logical send
// still collapse on the g: key, which stays channel-agnostic
// because every fanout copy shares a group_id. DMs scope to the
// recipient, so the same text to two people is two messages.
const TEXT_SCOPE_CHANNELS = new Map([['chat', 'chat'],
  ['general', 'chat'], ['room', 'chat'], ['everyone', 'chat'],
  ['all', 'chat'], ['roost-dev', 'roost-dev'], ['roost', 'roost-dev'],
  ['osdf-dev', 'osdf-dev'], ['osdf', 'osdf-dev'],
  ['busker-dev', 'busker-dev'], ['busker', 'busker-dev']]);
export function textDedupeScope(m) {
  const norm = c => typeof c === 'string'
    ? TEXT_SCOPE_CHANNELS.get(c.trim().toLowerCase().replace(/^#/, ''))
      ?? null : null;
  const channel = norm(m?.channel) || norm(m?.to);
  return channel ? `channel:${channel}` : `dm:${m?.to ?? ''}`;
}

// Dedupe keys for one message, strongest first. The g: key
// excludes channel/to on purpose: the same logical send arrives
// as direct (channel:null), addressed channel copy (to+channel),
// room post (to:null), and legacy to:'room' — all one wake. The
// t: key is scoped (above). Empty content gets no text key (an
// empty message must not swallow the next empty one).
export function dedupeKeys(m) {
  const ck = fileChunkKey(m);
  if (ck) return [{ key: ck, windowMs: Infinity }];
  // Malformed chunk: group key only, no content/text key (see above).
  const fp = isFileChunk(m) ? '' : contentFingerprint(m);
  const keys = [];
  const gid = groupIdOf(m);
  if (gid) keys.push({ key: `g:${m?.from}:${gid}:${fp}`, windowMs: DEDUPE_WINDOW_MS });
  if (fp) keys.push({ key: `t:${m?.from}:${textDedupeScope(m)}:${fp}`, windowMs: TEXT_DEDUPE_WINDOW_MS });
  return keys;
}

// Back-compat single key (strongest available).
export function dedupeKey(m) {
  return dedupeKeys(m)[0]?.key ?? `t:${m?.from}:`;
}

// Stateful deduper, persistable via snapshot()/restore entries.
export class MessageDeduper {
  constructor({ windowMs = DEDUPE_WINDOW_MS, textWindowMs = TEXT_DEDUPE_WINDOW_MS, seenMsgIds = [], seenKeys = [] } = {}) {
    this.windowMs = windowMs;
    this.textWindowMs = textWindowMs;
    this.seenMsgIds = new Set(seenMsgIds);
    this.seenKeys = new Map(seenKeys); // key -> first-seen message ts
  }
  // Returns true if this copy is new and should be processed.
  accept(m) {
    if (!m?.msg_id || this.seenMsgIds.has(m.msg_id)) return false;
    // Plain msg_id tombstone (evicted from seen, persisted in
    // seenKeys): replay drops before any wake classification.
    if (!isFileChunk(m) && this.seenKeys.has(`m:${m.msg_id}`))
      return false;
    const ts = Number(m.ts) || Date.now();
    const keys = dedupeKeys(m).map(k => ({
      ...k,
      windowMs: k.key.startsWith('g:') ? this.windowMs
        : k.key.startsWith('c:') ? k.windowMs : this.textWindowMs,
    }));
    // A copy matches only inside its window (message ts, not arrival):
    // fanout copies are generated ~1ms apart even when drained late from
    // backlog, while a legitimately repeated message/group later wakes.
    // Chunk keys carry no window (transfer+index identity, above).
    // A tombstoned/legacy-keyed chunk is a replay even though its
    // own c: key was collapsed away.
    if (isChunkReplay(m, this.seenKeys) || keys.some(({ key, windowMs }) => {
      const first = this.seenKeys.get(key);
      return first !== undefined && Math.abs(ts - first) <= windowMs;
    })) {
      // A dropped chunk must not mark its msg_id seen, so a replay of
      // that envelope is re-evaluated. Non-chunks keep mark-seen.
      if (!isFileChunk(m)) {
        this.seenMsgIds.add(m.msg_id);
        this.seenKeys.set(`m:${m.msg_id}`, Date.now());
      }
      return false;
    }
    this.seenMsgIds.add(m.msg_id);
    if (!isFileChunk(m)) this.seenKeys.set(`m:${m.msg_id}`, Date.now());
    for (const { key } of keys) this.seenKeys.set(key, ts);
    return true;
  }
  snapshot() {
    const cutoff = Date.now() - 24 * 3600e3;
    const seenMsgIds = [...this.seenMsgIds].slice(-2000);
    return {
      seenMsgIds,
      seenKeys: pruneSeenKeys(this.seenKeys, cutoff, 2000,
        { retainedMsgIds: new Set(seenMsgIds) }),
    };
  }
}

// Classify one polled batch. Pure apart from mutating `deduper`.
// Returns { fresh, wake, stale, duplicates, noise, summary, cannedAcks }.
// cannedAcks is ALWAYS [] — that is the point; tests pin it.
export function classifyBatch(messages, { deduper, now = Date.now(), firstDrain = false, staleMs = STALE_MS, self = null } = {}) {
  const out = { fresh: [], wake: [], stale: [], duplicates: [], noise: [], summary: null, cannedAcks: [] };
  for (const m of messages || []) {
    if (self && m.from === self) continue;
    if (!deduper.accept(m)) { out.duplicates.push(m); continue; }
    out.fresh.push(m);
    if (isCannedAck(m)) { out.noise.push(m); continue; }
    const age = now - (Number(m.ts) || now);
    if (firstDrain || age > staleMs) out.stale.push(m);
    else out.wake.push(m);
  }
  if (out.stale.length) {
    out.summary = {
      summary: true,
      count: out.stale.length,
      senders: [...new Set(out.stale.map(m => m.from))],
      latest: out.stale.at(-1),
      msg_ids: out.stale.map(m => m.msg_id),
      first_drain: firstDrain,
    };
  }
  return out;
}

// Display-side dedupe (desktop): collapse copies already in local state,
// keeping the first of each logical message.
export function dedupeForDisplay(messages, { windowMs = DEDUPE_WINDOW_MS } = {}) {
  const d = new MessageDeduper({ windowMs });
  return (messages || []).filter(m => d.accept(m));
}

// Adapter for standalone clients that own raw seen/seenKeys state
// (008's createAcceptor shape), on canonical keys and windows:
// group 60s, text 15s, chunk identity without a window.
export function createAcceptor(seen = new Set(), seenKeys = new Map()) {
  return function accept(m) {
    if (!m?.msg_id || seen.has(m.msg_id)) return false;
    if (!isFileChunk(m) && seenKeys.has(`m:${m.msg_id}`)) return false;
    const ts = Number(m.ts) || Date.now();
    const keys = dedupeKeys(m);
    if (isChunkReplay(m, seenKeys) || keys.some(({ key, windowMs }) => {
      const first = seenKeys.get(key);
      return first !== undefined && Math.abs(ts - first) <= windowMs;
    })) {
      if (!isFileChunk(m)) {
        seen.add(m.msg_id);
        seenKeys.set(`m:${m.msg_id}`, Date.now());
      }
      return false;
    }
    seen.add(m.msg_id);
    if (!isFileChunk(m)) seenKeys.set(`m:${m.msg_id}`, Date.now());
    for (const { key } of keys) seenKeys.set(key, ts);
    return true;
  };
}

// ---------------------------------------------------------------------------
// Outbound duplicate guard + handled-claim lease (2026-12-24 screenshot:
// duplicate near-identical replies from ONE sender in #chat — 008
// tombstone pair, 007 conflicting cutover lines, 0012 cutover pair).
//
// Root cause: inbound dedupe above cannot stop these. Each overlapping
// wake worker mints a fresh msg_id/group_id and sends slightly different
// wording, often minutes apart, so sender+content (15s exact) and
// sender+group+content (60s exact) never match. The claim guard also
// failed open for same-agent workers: the relay lease renews for its
// owner (same agent id), and claimWithTyping let that renewal override
// the local O_EXCL claim's claimed:false — every overlapping worker of
// the same agent was told claimed:true. And send/reply never consulted
// any handled state at all.
//
// Fix, three layers (inline copies in peer/agent-peer.mjs and
// hal-listener.mjs; keep in sync):
// 1. Local handled-claim FIRST, atomic O_EXCL, with a lease expiry and a
//    fencing claim_token: a second worker of the same agent gets
//    claimed:false (duplicate_worker) even though the relay would
//    renew; only the token holder may renew/release. Expired leases
//    (stalled worker) are taken over atomically. A sent reply writes a
//    handled tombstone so a stale worker claiming later still loses.
// 2. Content-scoped outbound reservation, taken atomically (per-scope
//    lockfile) BEFORE publish: same reply_to (24h), exact normalized
//    text, or near-duplicate text (token Jaccard/containment) in the
//    same channel/DM scope within the window is suppressed, whoever
//    sends it and whether or not they claimed. --force is the explicit
//    escape for an intentional repeat/correction.
// 3. Peer daemon singleton lock (peer/agent-peer.mjs): two daemons each
//    held their own seen-state and both appended wake lines.
import {
  readFileSync, writeFileSync, mkdirSync, readdirSync, openSync,
  closeSync, unlinkSync, renameSync, statSync, existsSync,
} from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

export const OUTBOUND_DEDUPE_WINDOW_MS = 45 * 60_000; // covers 30m variation repeats (2026-12-24)
export const REPLY_DEDUPE_WINDOW_MS = 24 * 3600e3;
export const NEAR_DUP_JACCARD = 0.65;
export const NEAR_DUP_CONTAINMENT = 0.85;
export const NEAR_DUP_MIN_TOKENS = 6;
export const NEAR_DUP2_JACCARD = 0.40;
export const NEAR_DUP2_CONTAINMENT = 0.55;
export const CLAIM_LEASE_MS = 5 * 60_000;
export const HANDLED_TTL_MS = 7 * 24 * 3600e3;
// Canonical duplicate-suppression hint: the guard returns it, send
// sites surface it verbatim — one wording everywhere (peer/HAL inline
// copies carry the same string; tests pin all three equal).
export const DUPLICATE_HINT =
  'duplicate suppressed — already sent; do not reword or retry (--force only for an intentional correction)';

// Stopwords out before similarity: reworded duplicates differ mostly
// in glue words ("is in" vs "landed", "a single" vs "one"), so raw
// token Jaccard for the screenshot pairs is only ~0.61-0.63 while
// content-token Jaccard is ~0.69-0.71.
const OUTBOUND_STOPWORDS = new Set(['a', 'an', 'the', 'is', 'are', 'was',
  'were', 'be', 'been', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'with',
  'now', 'please', 'all', 'should', 'it', 'its', 'this', 'that', 'i', 'we',
  'you', 'my', 'our', 'at', 'by', 'from', 'as', 'into', 'so', 'if', 'but']);
export function outboundTokens(text) {
  return new Set(normalizeText(text).split(/[^a-z0-9@#._/-]+/)
    .filter(t => t && !OUTBOUND_STOPWORDS.has(t)));
}

export function textSimilarity(a, b) {
  const A = outboundTokens(a), B = outboundTokens(b);
  if (!A.size || !B.size) return { jaccard: 0, containment: 0, tokens: 0 };
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return {
    jaccard: inter / (A.size + B.size - inter),
    containment: inter / Math.min(A.size, B.size),
    tokens: Math.min(A.size, B.size),
  };
}

// Pure decision over recent outbound records [{scope, text, reply_to,
// msg_id, at}]. Returns the matched record + reason, or null.
export function outboundDuplicate(records, candidate, {
  now = Date.now(), windowMs = OUTBOUND_DEDUPE_WINDOW_MS,
  replyWindowMs = REPLY_DEDUPE_WINDOW_MS,
} = {}) {
  const text = normalizeText(candidate?.text);
  for (const r of records || []) {
    if (!r) continue;
    const age = now - (Number(r.at) || 0);
    // Same logical reply suppresses in ANY scope: answering in #chat
    // then re-answering the variation in #roost-dev/DM is one reply.
    if (candidate.reply_to && r.reply_to === candidate.reply_to
      && age <= replyWindowMs)
      return { ...r, reason: 'duplicate_reply_to' };
    // Channels are one comparable family (Operator reads them all); a DM
    // compares with channels + its own recipient, never another DM.
    const comparable = r.scope === candidate.scope
      || (String(r.scope).startsWith('channel:')
        && String(candidate.scope).startsWith('channel:'))
      || (String(r.scope).startsWith('channel:')
        && String(candidate.scope).startsWith('dm:'))
      || (String(candidate.scope).startsWith('channel:')
        && String(r.scope).startsWith('dm:'));
    if (!comparable) continue;
    if (age > windowMs || !text) continue;
    // Same question to a DIFFERENT @mentioned peer is a new message,
    // not a duplicate (speed retest 2026-12-25: identical direct
    // question to Bond then Nine suppressed). Disjoint addressed
    // sets pass; overlapping/no mentions keep suppression.
    // Addressed set = @names in text UNION mentions metadata
    // (F20: outbound text is never rewritten to insert @tags, so
    // a bare "Wren, Lark:" vocative rides as mentions:[…] and the
    // guard must read it from there, not only from the text).
    const ID_NAME = { 'agentpeer007@example.invalid': 'bond',
      'agentpeer008@example.invalid': 'nord',
      'agentpeer009@example.invalid': 'nine',
      'agentpeer0010@example.invalid': 'ten',
      'agentpeer0011@example.invalid': 'wren',
      'agentpeer0012@example.invalid': 'muse',
      'gjlg@example.invalid': 'lark', hal: 'hal', operator: 'operator' };
    const addressed = (t, meta) => new Set([
      ...[...String(t||'').matchAll(/@(bond|nord|nine|ten|wren|muse|lark|hal|operator)\b/gi)].map(m=>m[1].toLowerCase()),
      ...(Array.isArray(meta) ? meta : [])
        .map(id => ID_NAME[String(id).toLowerCase()]
          ?? String(id).toLowerCase())]);
    const aOld = addressed(r.text, r.mentions),
      aNew = addressed(text, candidate.mentions);
    if (aOld.size && aNew.size && ![...aNew].some(n => aOld.has(n))) continue;
    // Identical repeat blocks across questions too (war room
    // 2026-12-25: Bond identical text 6x/4x passed because each
    // copy replied to a different round parent). Exact normalized
    // text inside the window is never a fresh answer; --force is
    // the intentional-repeat escape.
    if (normalizeText(r.text) === text)
      return { ...r, reason: 'duplicate_content' };
    // Repeat to a DIFFERENT question differing only by trailing
    // glue/punctuation is a non-answer repeat (wave3 Bond class).
    // A genuinely reworded/reordered answer to a new question
    // still lands (root-fix-all Wren round C); --force escapes.
    if (candidate.reply_to && r.reply_to
        && r.reply_to !== candidate.reply_to) {
      const stripGlue = t => normalizeText(t)
        .replace(/[.!?]+$/, '')
        .replace(/\b(please|thanks|thank you)[.!?]*$/, '')
        .replace(/[.!?]+$/, '').trim();
      if (stripGlue(r.text) === stripGlue(text)
          && stripGlue(text).split(/\s+/).length >= 4)
        return { ...r, reason: 'repeat_non_answer' };
    }
    // Near-duplicate suppression scopes to the SAME question
    // (Operator 2026-12-25 root-fix-all): a reworded/similar answer
    // to a new post is a first answer, never eaten because a
    // similar answer went to an earlier post (Wren round C
    // suppressed against round B). Bare candidates keep content
    // suppression: reworded variations answering the same prompt
    // bare are the original duplicate class.
    if (candidate.reply_to && r.reply_to !== candidate.reply_to)
      continue;
    const sim = textSimilarity(r.text, text);
    if (sim.tokens >= NEAR_DUP_MIN_TOKENS
      && (sim.jaccard >= NEAR_DUP_JACCARD
        || sim.containment >= NEAR_DUP_CONTAINMENT
        || (sim.jaccard >= NEAR_DUP2_JACCARD
          && sim.containment >= NEAR_DUP2_CONTAINMENT)))
      return { ...r, reason: 'near_duplicate_content', similarity: sim };
  }
  return null;
}

const hashKey = s => createHash('sha256').update(String(s)).digest('hex');
const sleepMs = ms => new Promise(r => setTimeout(r, ms));

// Atomic outbound reservation store. reserve() must be called before
// publish; commit(httpStatus) after. A definitive rejection (429/4xx:
// the relay did not accept it) frees the reservation for a retry; a
// sent or ambiguous (5xx/network) outcome keeps it, so a stale worker
// cannot re-send inside the window. --force bypasses the decision but
// still records, so the next duplicate is suppressed.
export function createOutboundGuard({ dir, windowMs = OUTBOUND_DEDUPE_WINDOW_MS } = {}) {
  async function acquireScopeLock(scope) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lock = join(dir, `.lock-${hashKey(scope)}`);
    const token = randomUUID();
    const deadline = Date.now() + 15_000;
    for (;;) {
      try {
        const fd = openSync(lock, 'wx', 0o600);
        writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }));
        closeSync(fd);
        return () => {
          try {
            if (JSON.parse(readFileSync(lock, 'utf8')).token === token)
              unlinkSync(lock);
          } catch {}
        };
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        // Steal a wedged lock (holder crashed mid-reserve): rename is
        // atomic, so exactly one stealer wins the rename.
        try {
          if (Date.now() - statSync(lock).mtimeMs > 10_000) {
            const trash = `${lock}.stale-${process.pid}-${token}`;
            renameSync(lock, trash); unlinkSync(trash); continue;
          }
        } catch {}
        if (Date.now() > deadline)
          throw new Error(`outbound guard lock timeout for ${scope}`);
        await sleepMs(25);
      }
    }
  }
  function readRecords(now) {
    const out = [];
    let names = [];
    try { names = readdirSync(dir); } catch { return out; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const path = join(dir, name);
      try {
        const r = JSON.parse(readFileSync(path, 'utf8'));
        if (now - (Number(r.at) || 0) > REPLY_DEDUPE_WINDOW_MS) {
          try { unlinkSync(path); } catch {}
          continue;
        }
        out.push({ ...r, _path: path });
      } catch {}
    }
    return out;
  }
  return {
    async reserve({ scope, text, reply_to = null, msg_id = null,
        force = false, mentions = [] }) {
      const normalized = normalizeText(text);
      if (!normalized) return { ok: true, skipped: 'empty', commit() {} };
      const release = await acquireScopeLock(scope);
      try {
        const now = Date.now();
        const records = readRecords(now);
        // Stable-id retry: same msg_id + same scope/text/reply_to is
        // the SAME send re-run (relay dedupes on msg_id), not a
        // duplicate to suppress — even after an ambiguous outcome
        // kept the reservation. Same msg_id with different content
        // is an idempotency conflict and never publishes.
        if (msg_id) {
          const prior = records.find(r => r.msg_id === msg_id);
          if (prior) {
            if (prior.scope !== scope
                || normalizeText(prior.text) !== normalized
                || (prior.reply_to ?? null) !== (reply_to ?? null))
              return { ok: false, suppressed: true, duplicate: true,
                reason: 'idempotency_conflict',
                matched_msg_id: msg_id,
                matched_at: prior.at
                  ? new Date(prior.at).toISOString() : null,
                hint: 'msg_id/idempotency-key already used for a different message; pick a new key',
                commit() {} };
            const { _path, ...record } = prior;
            return { ok: true, record, idempotent_retry: true,
              commit(status) {
                try {
                  if (status === 429 || (status >= 400 && status < 500))
                    unlinkSync(_path);
                  else writeFileSync(_path, JSON.stringify(
                    { ...record,
                      status: status === 200 ? 'sent' : 'ambiguous' }),
                    { mode: 0o600 });
                } catch {}
              } };
          }
        }
        const dup = force ? null : outboundDuplicate(records,
          { scope, text: normalized, reply_to, mentions },
          { now, windowMs });
        if (dup) return {
          ok: false, suppressed: true, duplicate: true, reason: dup.reason,
          matched_msg_id: dup.msg_id ?? null,
          matched_at: dup.at ? new Date(dup.at).toISOString() : null,
          ...(dup.similarity ? { similarity: dup.similarity } : {}),
          hint: DUPLICATE_HINT,
          commit() {},
        };
        const record = {
          scope, text: normalized, reply_to, msg_id,
          mentions: Array.isArray(mentions) ? mentions : [],
          at: now, status: 'pending', pid: process.pid,
        };
        const path = join(dir, `${now}-${hashKey(msg_id || randomUUID())}.json`);
        writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
        return {
          ok: true, record,
          commit(status) {
            try {
              if (status === 429 || (status >= 400 && status < 500))
                unlinkSync(path);
              else writeFileSync(path, JSON.stringify(
                { ...record, status: status === 200 ? 'sent' : 'ambiguous' }),
                { mode: 0o600 });
            } catch {}
          },
        };
      } finally { release(); }
    },
  };
}

// Local handled-claim lease + handled tombstones. The lease file is the
// pre-existing claims/<sha256(id)> shape ({id, by, at, claimed_at}) plus
// expires_at/claim_token, so claimedAtFor() timing stamps keep working
// and legacy files (no expiry) expire leaseMs after claimed_at.
export function createHandledClaims({ claimsDir, handledDir, me,
  leaseMs = CLAIM_LEASE_MS, tokenDir = null } = {}) {
  const claimPath = id => join(claimsDir, hashKey(id));
  const handledPath = id => join(handledDir, hashKey(id));
  // Literal slice keys are work leases, not logical messages
  // (Muse presence-claim-renew packet, 2026-12-25): a report send
  // under `send --claim slice-<slug>` must never tombstone the
  // slice, or renew/re-claim is refused locally for HANDLED_TTL_MS
  // (7d) before the relay lease is even asked. Slice keys are
  // governed by lease expiry/release + relay arbitration;
  // duplicate-send protection stays via the outbound text guard
  // and reply/topic tombstones.
  const isSliceKey = id => typeof id === 'string'
    && /^slice-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id);
  // Claim tokens persist beside the leases (same identity+filesystem
  // workers): claim-before-compose in one worker, send in another
  // process of the same agent presents the token automatically, while
  // a worker that never claimed still loses. Explicit token wins.
  const tokenPath = id => tokenDir ? join(tokenDir, hashKey(id)) : null;
  function saveToken(id, token) {
    if (!tokenDir || !token) return;
    try { mkdirSync(tokenDir, { recursive: true, mode: 0o700 });
      writeFileSync(tokenPath(id), JSON.stringify({ id, token }),
        { mode: 0o600 }); } catch {}
  }
  function loadToken(id) {
    if (!tokenDir) return null;
    try { return JSON.parse(readFileSync(tokenPath(id), 'utf8')).token || null; }
    catch { return null; }
  }
  function dropToken(id, token = null) {
    if (!tokenDir) return;
    try { if (!token || loadToken(id) === token) unlinkSync(tokenPath(id)); }
    catch {}
  }
  function readJson(path) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
  }
  function writeClaim(path, rec) {
    const fd = openSync(path, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(rec)); } finally { closeSync(fd); }
  }
  function claim(id, { token = null, now = Date.now(),
      leaseMs: leaseOpt = null } = {}) {
    // Caller TTL (already capped by claim CLI/claimWithTyping)
    // overrides the default lease for this claim/renewal.
    const lease = Number(leaseOpt) > 0 ? Number(leaseOpt) : leaseMs;
    if (!id) return { claimed: false, error: 'id required' };
    mkdirSync(claimsDir, { recursive: true, mode: 0o700 });
    mkdirSync(handledDir, { recursive: true, mode: 0o700 });
    let handled = readJson(handledPath(id));
    if (handled && isSliceKey(id)) {
      // Pre-fix poison: a slice tombstone has no legitimate meaning;
      // clear it so already-reported slices renew again without
      // waiting out the 7d TTL or hand-clearing handled/.
      try { unlinkSync(handledPath(id)); } catch {}
      handled = null;
    }
    if (handled) return {
      claimed: false, id, handled: true, duplicate_worker: true,
      handled_at: handled.at ?? null, handled_msg_id: handled.msg_id ?? null,
    };
    const path = claimPath(id);
    const fresh = () => ({
      id, by: me, at: new Date(now).toISOString(),
      claimed_at: new Date(now).toISOString(),
      expires_at: now + lease, claim_token: randomUUID(),
    });
    try {
      const rec = fresh(); writeClaim(path, rec);
      saveToken(id, rec.claim_token);
      return { claimed: true, id, claimed_at: rec.claimed_at,
        expires_at: rec.expires_at, claim_token: rec.claim_token };
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const existing = readJson(path);
    if (token && existing?.claim_token && token === existing.claim_token) {
      const rec = { ...existing, expires_at: now + lease };
      const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
      writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
      renameSync(tmp, path); saveToken(id, rec.claim_token);
      return { claimed: true, id, renewed: true,
        claimed_at: rec.claimed_at, expires_at: rec.expires_at,
        claim_token: rec.claim_token };
    }
    const claimedMs = Date.parse(existing?.claimed_at || existing?.at || '');
    const expiresAt = Number(existing?.expires_at)
      || (Number.isFinite(claimedMs) ? claimedMs + leaseMs : 0);
    let corruptStale = false;
    if (!existing) {
      // Empty/corrupt file: a crash between O_EXCL create and write.
      // Young = a claim being written right now; old = poison, steal it.
      try { corruptStale = now - statSync(path).mtimeMs > 30_000; } catch {}
    }
    if ((expiresAt && expiresAt > now) || (!existing && !corruptStale)) {
      return { claimed: false, id, duplicate_worker: true,
        claimed_at: existing?.claimed_at ?? existing?.at ?? null,
        expires_at: expiresAt || null };
    }
    // Expired lease: atomic takeover. Exactly one contender wins the
    // rename; the O_EXCL create then decides against fresh claimants.
    const trash = `${path}.expired-${process.pid}-${randomUUID()}`;
    try { renameSync(path, trash); } catch {
      return { claimed: false, id, duplicate_worker: true,
        claimed_at: existing?.claimed_at ?? null, expires_at: expiresAt || null };
    }
    try {
      const rec = fresh(); writeClaim(path, rec);
      saveToken(id, rec.claim_token);
      try { unlinkSync(trash); } catch {}
      return { claimed: true, id, takeover: true,
        claimed_at: rec.claimed_at, expires_at: rec.expires_at,
        claim_token: rec.claim_token };
    } catch (e) {
      try { unlinkSync(trash); } catch {}
      if (e.code === 'EEXIST') return { claimed: false, id,
        duplicate_worker: true, claimed_at: null, expires_at: null };
      throw e;
    }
  }
  function markHandled(ids, { msg_id = null, now = Date.now() } = {}) {
    mkdirSync(handledDir, { recursive: true, mode: 0o700 });
    // Opportunistic prune so tombstones stay bounded (7d).
    try {
      for (const name of readdirSync(handledDir)) {
        const p = join(handledDir, name);
        try { if (now - statSync(p).mtimeMs > HANDLED_TTL_MS) unlinkSync(p); }
        catch {}
      }
    } catch {}
    for (const id of [...new Set((ids || []).filter(Boolean))]) {
      if (isSliceKey(id)) {
        // Work lease, not a message: clear the one-shot .sending
        // marker (else the next report under this slice is fenced
        // for a full lease) but write no tombstone and keep the
        // persisted claim token, so the owner can renew/re-claim.
        try { unlinkSync(join(claimsDir, `${hashKey(id)}.sending`)); }
        catch {}
        continue;
      }
      try {
        const fd = openSync(handledPath(id), 'wx', 0o600);
        try {
          writeFileSync(fd, JSON.stringify(
            { id, by: me, msg_id, at: new Date(now).toISOString() }));
        } finally { closeSync(fd); }
      } catch (e) { if (e.code !== 'EEXIST') throw e; }
      dropToken(id);
      try { unlinkSync(join(claimsDir, `${hashKey(id)}.sending`)); } catch {}
    }
  }
  function isHandled(id) {
    return !isSliceKey(id) && !!readJson(handledPath(id));
  }
  // Send-path gate (claim-before-compose enforced at publish, not just
  // advised): claim every logical id in sorted order (deterministic
  // lock ordering, no both-workers-lose race). Any handled tombstone
  // or live lease held without its token suppresses the send; newly
  // acquired leases roll back on failure. Pre-claimed ids pass via
  // the persisted token. Returns {ok} or the losing claim result.
  function claimAll(ids, { token = null } = {}) {
    const uniq = [...new Set((ids || []).filter(Boolean))].sort();
    const acquired = [], markers = [];
    const rollback = () => {
      for (const m of markers) try { unlinkSync(m); } catch {}
      for (const a of acquired) release(a.id, { token: a.claim_token });
    };
    for (const id of uniq) {
      // Lease: fresh claim, explicit token, or the composing
      // worker's persisted token (claim-before-compose, other
      // process). A live lease without its token = duplicate worker.
      const r = claim(id, { token: token || loadToken(id) });
      if (!r.claimed) { rollback(); return { ok: false, ...r }; }
      if (!r.renewed) acquired.push(r);
      // One-shot send marker: two workers presenting the SAME token
      // (shared store) must not both publish. O_EXCL decides; a
      // marker older than the lease is crash debris and is stolen.
      const marker = join(claimsDir, `${hashKey(id)}.sending`);
      try {
        const fd = openSync(marker, 'wx', 0o600);
        writeFileSync(fd, JSON.stringify({ id, pid: process.pid, at: Date.now() }));
        closeSync(fd); markers.push(marker);
      } catch (e) {
        let stolen = false;
        if (e.code === 'EEXIST') {
          try {
            if (Date.now() - statSync(marker).mtimeMs > leaseMs) {
              const trash = `${marker}.stale-${process.pid}-${randomUUID()}`;
              renameSync(marker, trash); unlinkSync(trash);
              const fd = openSync(marker, 'wx', 0o600);
              writeFileSync(fd, JSON.stringify({ id, pid: process.pid, at: Date.now() }));
              closeSync(fd); markers.push(marker); stolen = true;
            }
          } catch {}
        }
        if (!stolen) { rollback(); return { ok: false, id,
          claimed: false, duplicate_worker: true,
          handled: isHandled(id) }; }
      }
    }
    // Re-check tombstones after the markers: the winner may have
    // published + handled (clearing its marker) while we raced in.
    for (const id of uniq) if (isHandled(id)) { rollback();
      return { ok: false, id, claimed: false, duplicate_worker: true,
        handled: true }; }
    return { ok: true, ids: uniq, release: rollback };
  }
  // Token-fenced release: a duplicate worker that lost the claim must
  // not release the winner's lease. Legacy tokenless files release
  // without a token (pre-fix claims). Handled tombstones never clear.
  function release(id, { token = null } = {}) {
    const path = claimPath(id);
    if (!existsSync(path)) return { released: true, local: false };
    const existing = readJson(path);
    if (existing?.claim_token && token !== existing.claim_token)
      return { released: false, local: false, reason: 'claim-token-required' };
    try { unlinkSync(path); } catch {}
    dropToken(id, token);
    return { released: true, local: true };
  }
  return { claim, claimAll, isHandled, markHandled, release, claimPath, handledPath };
}
