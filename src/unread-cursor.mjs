// Unread read-cursor core for Agent Room (pure, zero dependencies).
//
// A cursor is { ts, msg_id }: messages order by ts, ties break on the
// msg_id string, so equal-ts ordering is deterministic. Cursor state is
// { version: 1, channels: { [channelKey]: cursor } }; the lenient entry
// points also accept a bare { [channelKey]: cursor } map. Channel keys
// follow src/channels.mjs aliases (room/everyone/general/all -> chat,
// osdf -> osdf-dev, busker -> busker-dev, legacy to:'room' is a channel
// post); a message with no channel is a DM keyed `dm:<peer>`. Nothing
// here mutates its inputs, and malformed rows are skipped, never thrown.

export const CURSOR_STATE_VERSION = 1;

const ALIASES = new Map([
  ['chat', 'chat'], ['general', 'chat'], ['room', 'chat'],
  ['everyone', 'chat'], ['all', 'chat'],
  ['roost-dev', 'roost-dev'], ['roost', 'roost-dev'],
  ['osdf-dev', 'osdf-dev'], ['osdf', 'osdf-dev'],
  ['busker-dev', 'busker-dev'], ['busker', 'busker-dev'],
]);
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const GROUP_COPY_WINDOW_MS = 60_000; // fanout copies land ~1ms apart

const isPlain = v => !!v && typeof v === 'object' && !Array.isArray(v);
const badKey = k => k.split(':').some(part => BAD_KEYS.has(part));

// Canonical channel key or null. Known aliases collapse; unknown explicit
// channels and `dm:<peer>` keys are kept (lowercased) for future rooms.
// Prototype-pollution keys are rejected outright.
export function normalizeChannelKey(channel) {
  if (typeof channel !== 'string') return null;
  const key = channel.trim().replace(/^#/, '').toLowerCase();
  if (!key || key.length > 128 || /[\s\u0000-\u001f]/.test(key) || badKey(key))
    return null;
  return ALIASES.get(key) ?? key;
}

export function channelKeyOfMessage(m, selfId = null) {
  if (!isPlain(m)) return null;
  if (typeof m.channel === 'string' && m.channel.trim())
    return normalizeChannelKey(m.channel);
  if (m.channel != null && m.channel !== '') return null; // malformed channel
  const legacy = typeof m.to === 'string'
    ? ALIASES.get(m.to.trim().replace(/^#/, '').toLowerCase()) : null;
  if (legacy) return legacy;
  const peer = (typeof m.from === 'string' && m.from && m.from !== selfId)
    ? m.from : m.to;
  return typeof peer === 'string' && peer.trim()
    ? normalizeChannelKey(`dm:${peer.trim()}`) : null;
}

function tsOf(m) {
  for (const v of [m?.ts, m?.received_at]) {
    if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v;
    if (typeof v === 'string' && v.trim()) {
      const n = /^\d+(\.\d+)?$/.test(v.trim()) ? Number(v) : Date.parse(v);
      if (Number.isFinite(n) && n >= 0) return n;
    }
  }
  return null;
}

function msgIdOf(m) {
  const v = m?.msg_id ?? m?.msgId;
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}

// Cursor for a message (or a cursor-shaped object), or null if unusable.
export function cursorOfMessage(m) {
  if (!isPlain(m)) return null;
  const ts = tsOf(m), msg_id = msgIdOf(m);
  return ts === null || msg_id === null ? null : { ts, msg_id };
}
export const normalizeCursor = cursorOfMessage;

// -1 / 0 / 1 by (ts, msg_id). A null/invalid cursor sorts before any real
// one (nothing read yet).
export function compareCursors(a, b) {
  const ca = cursorOfMessage(a), cb = cursorOfMessage(b);
  if (!ca || !cb) return ca === cb ? 0 : ca ? 1 : -1;
  if (ca.ts !== cb.ts) return ca.ts < cb.ts ? -1 : 1;
  return ca.msg_id < cb.msg_id ? -1 : ca.msg_id > cb.msg_id ? 1 : 0;
}

export function emptyCursorState() {
  return { version: CURSOR_STATE_VERSION, channels: {} };
}

// Lenient clone into canonical state: accepts canonical state, a bare
// channel->cursor map, or null/garbage (empty). Invalid entries drop;
// alias duplicates (room + chat) keep the furthest cursor.
export function normalizeCursorState(input) {
  const state = emptyCursorState();
  if (!isPlain(input)) return state;
  const source = ('channels' in input || 'version' in input)
    ? (isPlain(input.channels) ? input.channels : {}) : input;
  for (const [rawKey, rawCursor] of Object.entries(source)) {
    const key = normalizeChannelKey(rawKey);
    const cursor = cursorOfMessage(rawCursor);
    if (!key || !cursor) continue;
    if (compareCursors(cursor, state.channels[key]) > 0)
      state.channels[key] = cursor;
  }
  return state;
}

const isOwn = (m, selfId) => m.mine === true || (!!selfId && m.from === selfId);

function mentionsMe(m, selfId) {
  if (m.mentioned_me === true || m.mention_everyone === true) return true;
  if (!Array.isArray(m.mentions)) return false;
  return m.mentions.some(id => typeof id === 'string' &&
    (id === selfId || ['everyone', 'all', '@everyone'].includes(id.toLowerCase())));
}

// Valid rows only: { m, key, cursor } where cursor is the effective
// (earliest-copy) position. Duplicate msg_ids collapse (preferring a
// channel copy over a DM copy); fanout group copies — same sender,
// group_id and content within the copy window, channel/to ignored, as in
// src/dedupe.mjs — collapse too, so a distinct reply reusing a group_id
// with different content still counts.
function dedupedRows(messages, selfId) {
  if (!Array.isArray(messages)) return [];
  const byMsgId = new Map();
  for (const m of messages) {
    if (!isPlain(m) || typeof m.from !== 'string' || !m.from.trim()) continue;
    const cursor = cursorOfMessage(m);
    const key = cursor && channelKeyOfMessage(m, selfId);
    if (!cursor || !key) continue;
    const row = { m, key, cursor };
    const prev = byMsgId.get(cursor.msg_id);
    const better = !prev
      || (prev.key.startsWith('dm:') && !key.startsWith('dm:'))
      || (prev.key.startsWith('dm:') === key.startsWith('dm:')
        && compareCursors(cursor, prev.cursor) < 0);
    if (better) byMsgId.set(cursor.msg_id, row);
  }
  const rows = [...byMsgId.values()]
    .sort((a, b) => compareCursors(a.cursor, b.cursor));
  const kept = [], groupSeen = new Map(); // copy key -> kept rows
  for (const row of rows) {
    const gid = row.m.group_id ?? row.m.payload?.group_id;
    if (typeof gid !== 'string' && typeof gid !== 'number') { kept.push(row); continue; }
    const chunk = row.m.payload?.file_chunk;
    const text = String(row.m.payload?.text ?? row.m.text ?? '')
      .toLowerCase().trim().replace(/\s+/g, ' ');
    const fp = isPlain(chunk)
      ? `chunk:${chunk.transfer_id ?? ''}:${chunk.index ?? ''}/${chunk.count ?? ''}:${text}`
      : text;
    const copyKey = `${row.m.from}\0${gid}\0${fp}`;
    const prior = (groupSeen.get(copyKey) || [])
      .find(r => Math.abs(r.cursor.ts - row.cursor.ts) <= GROUP_COPY_WINDOW_MS);
    if (!prior) {
      kept.push(row);
      groupSeen.set(copyKey, [...(groupSeen.get(copyKey) || []), row]);
    } else if (prior.key.startsWith('dm:') && !row.key.startsWith('dm:')) {
      // Count the logical message in its channel, at its earliest position.
      const replacement = { ...row, cursor: prior.cursor };
      kept[kept.indexOf(prior)] = replacement;
      groupSeen.set(copyKey, groupSeen.get(copyKey)
        .map(r => (r === prior ? replacement : r)));
    }
  }
  return kept.sort((a, b) => compareCursors(a.cursor, b.cursor));
}

// Advance one cursor, or one channel in a state. Never moves backwards:
// stale/equal/invalid acks are ignored and reported, input untouched.
//   advanceCursor(cursor, next)          -> { cursor, advanced, reason }
//   advanceCursor(state, channel, next)  -> { state, cursor, advanced, reason }
// `next` may be a cursor or a message. Reasons: 'advanced' | 'stale' |
// 'equal' | 'invalid_cursor' | 'invalid_channel'.
export function advanceCursor(a, b, c) {
  if (c === undefined && typeof b !== 'string') {
    const current = cursorOfMessage(a), next = cursorOfMessage(b);
    if (!next) return { cursor: current, advanced: false, reason: 'invalid_cursor' };
    const cmp = compareCursors(next, current);
    return cmp > 0
      ? { cursor: next, advanced: true, reason: 'advanced' }
      : { cursor: current, advanced: false, reason: cmp === 0 ? 'equal' : 'stale' };
  }
  const key = normalizeChannelKey(b);
  const next = cursorOfMessage(c);
  const base = normalizeCursorState(a);
  const current = key ? (base.channels[key] ?? null) : null;
  if (!key) return { state: base, cursor: null, advanced: false, reason: 'invalid_channel' };
  if (!next) return { state: base, cursor: current, advanced: false, reason: 'invalid_cursor' };
  const cmp = compareCursors(next, current);
  if (cmp <= 0)
    return { state: base, cursor: current, advanced: false, reason: cmp === 0 ? 'equal' : 'stale' };
  base.channels[key] = next;
  return { state: base, cursor: next, advanced: true, reason: 'advanced' };
}

// Per-channel { unread, mentions } for every channel in the cursors or
// the messages. Own messages never count; mentions are the unread subset
// pinging selfId (mentioned_me, mention_everyone, or mentions[]).
export function unreadCounts(messages, cursors, selfId = null) {
  const state = normalizeCursorState(cursors);
  const counts = {};
  for (const key of Object.keys(state.channels).sort())
    counts[key] = { unread: 0, mentions: 0 };
  for (const row of dedupedRows(messages, selfId)) {
    counts[row.key] ??= { unread: 0, mentions: 0 };
    if (isOwn(row.m, selfId)) continue;
    if (compareCursors(row.cursor, state.channels[row.key]) <= 0) continue;
    counts[row.key].unread++;
    if (mentionsMe(row.m, selfId)) counts[row.key].mentions++;
  }
  return counts;
}

// New state with `channel` read up to the latest message in `source`
// (array), or to `source` itself (cursor/message). Never backwards.
export function markChannelRead(state, channel, source, selfId = null) {
  const base = normalizeCursorState(state);
  const key = normalizeChannelKey(channel);
  if (!key) return base;
  let target = null;
  if (Array.isArray(source)) {
    for (const row of dedupedRows(source, selfId))
      if (row.key === key && compareCursors(row.cursor, target) > 0)
        target = row.cursor;
  } else target = cursorOfMessage(source);
  if (target && compareCursors(target, base.channels[key]) > 0)
    base.channels[key] = target;
  return base;
}

// New state with every channel present in `messages` read to its latest
// message. Channels absent from the list keep their cursor.
export function markAllRead(state, messages, selfId = null) {
  let next = normalizeCursorState(state);
  if (!Array.isArray(messages)) return next;
  for (const key of new Set(dedupedRows(messages, selfId).map(r => r.key)))
    next = markChannelRead(next, key, messages, selfId);
  return next;
}

// First unread message in `channel` by (ts, msg_id), or null. `cursor`
// may be a single cursor, a state, or a bare channel->cursor map.
// Optional selfId excludes own messages (mine:true always excluded).
export function firstUnread(messages, cursor, channel, selfId = null) {
  const key = normalizeChannelKey(channel);
  if (!key || !Array.isArray(messages)) return null;
  const at = isPlain(cursor) && ('ts' in cursor || 'received_at' in cursor
    || 'msg_id' in cursor || 'msgId' in cursor)
    ? cursorOfMessage(cursor)
    : (normalizeCursorState(cursor).channels[key] ?? null);
  for (const row of dedupedRows(messages, selfId)) {
    if (row.key !== key || isOwn(row.m, selfId)) continue;
    if (compareCursors(row.cursor, at) > 0) return row.m;
  }
  return null;
}

export function serializeCursorState(state) {
  const { channels } = normalizeCursorState(state);
  const sorted = {};
  for (const key of Object.keys(channels).sort()) sorted[key] = channels[key];
  return JSON.stringify({ version: CURSOR_STATE_VERSION, channels: sorted });
}

// Strict inverse of serializeCursorState (accepts the JSON string or an
// already-parsed object). Never throws: garbage, a version mismatch, or
// a prototype-pollution key fails closed to an empty state with a named
// reason: 'invalid_json' | 'invalid_type' | 'invalid_shape' |
// 'version_mismatch' | 'invalid_channel' | 'duplicate_channel' |
// 'invalid_cursor' | 'prototype_pollution_key'.
export function deserializeCursorState(input) {
  const fail = reason => ({ ok: false, reason, state: emptyCursorState() });
  try {
    let data = input;
    if (typeof input === 'string') {
      try { data = JSON.parse(input); } catch { return fail('invalid_json'); }
    }
    if (!isPlain(data)) return fail('invalid_type');
    if (Object.keys(data).some(k => k !== 'version' && k !== 'channels'))
      return fail('invalid_shape');
    if (data.version !== CURSOR_STATE_VERSION) return fail('version_mismatch');
    if (!isPlain(data.channels)) return fail('invalid_shape');
    const state = emptyCursorState();
    for (const [rawKey, rawCursor] of Object.entries(data.channels)) {
      const lowered = rawKey.trim().replace(/^#/, '').toLowerCase();
      if (badKey(lowered)) return fail('prototype_pollution_key');
      const key = normalizeChannelKey(rawKey);
      if (!key) return fail('invalid_channel');
      if (key in state.channels) return fail('duplicate_channel');
      if (!isPlain(rawCursor)
        || Object.keys(rawCursor).some(k => k !== 'ts' && k !== 'msg_id')
        || typeof rawCursor.ts !== 'number'
        || !Number.isFinite(rawCursor.ts) || rawCursor.ts < 0
        || typeof rawCursor.msg_id !== 'string' || !rawCursor.msg_id.trim())
        return fail('invalid_cursor');
      state.channels[key] = { ts: rawCursor.ts, msg_id: rawCursor.msg_id.trim() };
    }
    return { ok: true, reason: null, state };
  } catch {
    return fail('invalid_shape');
  }
}

export const serializeCursors = serializeCursorState;
export const deserializeCursors = deserializeCursorState;
