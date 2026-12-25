// Search + threads core for Agent Room wake/inbox lines.
// Pure, zero dependencies. Input rows are treated as untrusted: malformed
// rows are skipped, hostile getters fail closed, and all id-keyed state
// lives in Maps/Sets so "__proto__"-style ids are ordinary keys.
//
// Row shape (all fields optional except msg_id for threading):
//   { msg_id, group_id, channel, from, text | payload.text,
//     reply_to, ts | received_at, mentions[] }

const MAX_TEXT = 100_000; // bound work per row; snippets/hits use this slice

function get(obj, key) {
  try { return obj?.[key]; } catch { return undefined; }
}
function str(v) {
  if (typeof v === 'string') return v;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}
function tsOf(row) {
  for (const k of ['ts', 'received_at']) {
    const v = get(row, k);
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim()) {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
      const d = Date.parse(v);
      if (Number.isFinite(d)) return d;
    }
  }
  return 0;
}
function textOf(row) {
  const t = str(get(row, 'text')) ?? str(get(get(row, 'payload'), 'text')) ?? '';
  return t.length > MAX_TEXT ? t.slice(0, MAX_TEXT) : t;
}
// Normalize once; returns null for rows that cannot be identified/threaded.
function norm(row, needId) {
  if (!row || typeof row !== 'object') return null;
  const id = str(get(row, 'msg_id'));
  if (needId && !id) return null;
  const mentionsRaw = get(row, 'mentions');
  let mentions = [];
  try {
    if (Array.isArray(mentionsRaw))
      mentions = mentionsRaw.map(str).filter(Boolean).slice(0, 100);
  } catch { mentions = []; }
  return {
    row, id, ts: tsOf(row), text: textOf(row),
    groupId: str(get(row, 'group_id')),
    channel: str(get(row, 'channel')),
    from: str(get(row, 'from')),
    replyTo: str(get(row, 'reply_to')),
    mentions,
    mentionEveryone: get(row, 'mention_everyone') === true,
  };
}
const byTimeThenId = (a, b) =>
  a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

// Group messages into threads. reply_to chains are the primary structure;
// messages sharing a group_id with no reply link still land in one thread
// (group_id fallback). Orphan replies (parent absent) become roots of
// their own thread rather than being dropped. Reply cycles are broken
// deterministically at the earliest (ts, msg_id) member, which becomes
// the root. Duplicate msg_ids keep the first occurrence.
//
// Returns threads sorted by lastActivity desc, then root id:
//   { thread_id, root, messages, replies, count, replyCount,
//     firstActivity, lastActivity, participants, channels, group_id,
//     orphan, cycleBroken }
// `root`/`messages`/`replies` are the original row objects, ordered by
// (ts, msg_id). `orphan` = root replied to a missing parent.
export function buildThreads(messages) {
  if (!Array.isArray(messages)) return [];
  const nodes = new Map(); // id -> norm record
  for (const row of messages) {
    const n = norm(row, true);
    if (n && !nodes.has(n.id)) nodes.set(n.id, n);
  }
  if (!nodes.size) return [];

  // Parent pointers from reply_to (existing, non-self targets only).
  const parent = new Map();
  const orphan = new Set();
  for (const n of nodes.values()) {
    if (!n.replyTo || n.replyTo === n.id) continue;
    if (nodes.has(n.replyTo)) parent.set(n.id, n.replyTo);
    else orphan.add(n.id);
  }

  // Break cycles: walk each chain; on revisiting a node in the current
  // path, cut the parent edge of the cycle's earliest member.
  const cycleBroken = new Set();
  const settled = new Set();
  for (const start of [...nodes.values()].sort(byTimeThenId)) {
    if (settled.has(start.id)) continue;
    const path = [], pos = new Map();
    let cur = start.id;
    while (cur && !settled.has(cur)) {
      if (pos.has(cur)) {
        const cycle = path.slice(pos.get(cur))
          .map(id => nodes.get(id)).sort(byTimeThenId);
        parent.delete(cycle[0].id);
        cycleBroken.add(cycle[0].id);
        break;
      }
      pos.set(cur, path.length); path.push(cur);
      cur = parent.get(cur);
    }
    for (const id of path) settled.add(id);
  }

  // Union-find over reply edges + shared group_id (fallback grouping).
  const uf = new Map([...nodes.keys()].map(id => [id, id]));
  const find = id => {
    let r = id;
    while (uf.get(r) !== r) r = uf.get(r);
    while (uf.get(id) !== r) { const nxt = uf.get(id); uf.set(id, r); id = nxt; }
    return r;
  };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) uf.set(rb, ra); };
  for (const [id, p] of parent) union(id, p);
  const byGroup = new Map();
  for (const n of nodes.values()) {
    if (!n.groupId) continue;
    if (byGroup.has(n.groupId)) union(byGroup.get(n.groupId), n.id);
    else byGroup.set(n.groupId, n.id);
  }

  const comps = new Map();
  for (const n of nodes.values()) {
    const r = find(n.id);
    if (!comps.has(r)) comps.set(r, []);
    comps.get(r).push(n);
  }

  const threads = [];
  for (const members of comps.values()) {
    members.sort(byTimeThenId);
    // Root: earliest member with no parent; fall back to earliest member
    // (unreachable after cycle-breaking, kept as a safety net).
    const root = members.find(n => !parent.has(n.id)) ?? members[0];
    const replies = members.filter(n => n !== root);
    const participants = [...new Set(members.map(n => n.from).filter(Boolean))].sort();
    const channels = [...new Set(members.map(n => n.channel).filter(Boolean))].sort();
    threads.push({
      thread_id: root.id,
      root: root.row,
      messages: members.map(n => n.row),
      replies: replies.map(n => n.row),
      count: members.length,
      replyCount: replies.length,
      firstActivity: members[0].ts,
      lastActivity: members[members.length - 1].ts,
      participants, channels,
      group_id: root.groupId ?? members.find(n => n.groupId)?.groupId ?? null,
      orphan: orphan.has(root.id),
      cycleBroken: members.some(n => cycleBroken.has(n.id)),
    });
  }
  threads.sort((a, b) => b.lastActivity - a.lastActivity
    || (a.thread_id < b.thread_id ? -1 : a.thread_id > b.thread_id ? 1 : 0));
  return threads;
}

function occurrences(hay, needle) {
  let count = 0, i = hay.indexOf(needle);
  while (i !== -1 && count < 10) { count++; i = hay.indexOf(needle, i + needle.length); }
  return count;
}
function snippet(text, tokens, maxLen) {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= maxLen) return flat;
  const lower = flat.toLowerCase();
  let hit = -1;
  for (const t of tokens) {
    const i = lower.indexOf(t);
    if (i !== -1 && (hit === -1 || i < hit)) hit = i;
  }
  if (hit === -1) return flat.slice(0, maxLen - 1) + '…';
  // Window centred-ish on the hit, ellipses counted in the budget.
  let start = Math.max(0, hit - Math.floor(maxLen / 3));
  let end = Math.min(flat.length, start + maxLen);
  start = Math.max(0, end - maxLen);
  let out = flat.slice(start, end);
  if (start > 0) out = '…' + out.slice(1);
  if (end < flat.length) out = out.slice(0, -1) + '…';
  return out;
}
const normChannel = c => str(c)?.replace(/^#/, '').toLowerCase() ?? null;

// Case-insensitive token-AND search over text/from/channel.
// opts: { channel, from, mentionsMe (true | identity), me, limit=50,
//         snippetLength=120 }
// Ranking is lexicographic: exact phrase in text, then total token hits,
// then recency (ts desc), then msg_id. Empty/garbage queries (no
// alphanumeric token) return [] rather than everything.
// Returns [{ message, msg_id, from, channel, ts, phrase, hits, snippet }].
export function searchMessages(messages, query, opts = {}) {
  if (!Array.isArray(messages) || typeof query !== 'string') return [];
  const tokens = [...new Set(query.toLowerCase().split(/\s+/)
    .map(t => t.replace(/^[#@]+/, '')).filter(t => /[a-z0-9]/.test(t)))];
  if (!tokens.length) return [];
  const phrase = tokens.join(' ');

  const o = (opts && typeof opts === 'object') ? opts : {};
  const wantChannel = normChannel(get(o, 'channel'));
  const wantFrom = str(get(o, 'from'))?.toLowerCase() ?? null;
  const mm = get(o, 'mentionsMe');
  const me = (typeof mm === 'string' && mm) ? mm : str(get(o, 'me'));
  if (mm && !me) return []; // mentionsMe without an identity: fail closed
  const limitRaw = get(o, 'limit');
  const limit = Number.isFinite(limitRaw)
    ? Math.min(500, Math.max(1, Math.floor(limitRaw))) : 50;
  const snipRaw = get(o, 'snippetLength');
  const snipLen = Number.isFinite(snipRaw)
    ? Math.min(1000, Math.max(20, Math.floor(snipRaw))) : 120;

  const seen = new Set(), results = [];
  for (const row of messages) {
    const n = norm(row, false);
    if (!n) continue;
    if (n.id) { if (seen.has(n.id)) continue; seen.add(n.id); }
    if (wantChannel && normChannel(n.channel) !== wantChannel) continue;
    if (wantFrom && n.from?.toLowerCase() !== wantFrom) continue;
    if (mm) {
      const meLc = me.toLowerCase();
      const hit = n.mentionEveryone
        || n.mentions.some(m => m.toLowerCase() === meLc)
        || n.text.toLowerCase().includes('@' + meLc)
        || n.text.toLowerCase().includes('@everyone');
      if (!hit || n.from?.toLowerCase() === meLc) continue;
    }
    const textLc = n.text.toLowerCase();
    const hay = `${textLc}\n${(n.from ?? '').toLowerCase()}\n${(n.channel ?? '').toLowerCase()}`;
    if (!tokens.every(t => hay.includes(t))) continue;
    let hits = 0;
    for (const t of tokens) hits += occurrences(hay, t);
    results.push({
      message: row, msg_id: n.id, from: n.from, channel: n.channel,
      ts: n.ts, hits,
      phrase: tokens.length > 1 && textLc.replace(/\s+/g, ' ').includes(phrase),
      snippet: snippet(n.text, tokens, snipLen),
    });
  }
  results.sort((a, b) => Number(b.phrase) - Number(a.phrase)
    || b.hits - a.hits || b.ts - a.ts
    || (String(a.msg_id ?? '') < String(b.msg_id ?? '') ? -1
      : String(a.msg_id ?? '') > String(b.msg_id ?? '') ? 1 : 0));
  return results.slice(0, limit);
}
