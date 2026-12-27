#!/usr/bin/env node
// Roost — Operator's desktop client for agent-comms / shared room.
// Zero dependencies. Local web UI on 127.0.0.1, talks to the PC relay
// (loopback by default; this app runs on the same PC). Identity key
// generated locally, 0600, never leaves PC.
import http from 'node:http';
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, chmodSync, readdirSync, openSync, closeSync, fsyncSync, renameSync, unlinkSync, promises as fsPromises } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { randomUUID, generateKeyPairSync, createPrivateKey, createPublicKey, sign, createHash, timingSafeEqual } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';

// --- relay config (pure helpers; test extracts this block) ---
// PC relay (2026-12-24): loopback 127.0.0.1:8766 on Operator's PC, bearer
// auth on everything except GET /health. Desktop runs on that same PC,
// so its default is loopback — no Cloudflare quota, rapid polling OK.
// AGENT_COMMS_RELAY_URL wins, legacy AGENT_COMMS_RELAY still honoured.
// Token: AGENT_COMMS_RELAY_TOKEN, else AGENT_COMMS_RELAY_TOKEN_FILE,
// else ~/.config/agent-comms/relay-token (0600). The token is read
// server-side per request (so a token file copied in after startup is
// picked up without a restart) and never logged or sent to the browser.
const DEFAULT_RELAY_URL = 'http://127.0.0.1:8766';
function resolveRelayUrl(env = {}, fallback = DEFAULT_RELAY_URL) {
  const raw = env.AGENT_COMMS_RELAY_URL || env.AGENT_COMMS_RELAY || fallback;
  return String(raw).trim().replace(/\/+$/, '');
}
function relayTokenFilePath(env = {}, home = '') {
  return env.AGENT_COMMS_RELAY_TOKEN_FILE
    || `${home}/.config/agent-comms/relay-token`;
}
function resolveRelayToken(env = {}, readFile = null, home = '') {
  const direct = String(env.AGENT_COMMS_RELAY_TOKEN || env.AGENT_COMMS_TOKEN || '').trim();
  if (direct) return direct;
  if (!readFile) return '';
  try { return String(readFile(relayTokenFilePath(env, home), 'utf8')).trim(); }
  catch { return ''; }
}
function relayAuthHeaders(token, extra = {}) {
  return token ? { ...extra, authorization: `Bearer ${token}` } : { ...extra };
}
// --- end relay config ---
const RELAY = resolveRelayUrl(process.env);
const relayToken = () => resolveRelayToken(process.env, readFileSync, homedir());
// Every server-side relay call goes through here so auth cannot be
// forgotten on a path; /health is the one unauthenticated route.
function relayFetch(path, opts = {}) {
  const headers = path.startsWith('/health')
    ? { ...(opts.headers || {}) }
    : relayAuthHeaders(relayToken(), opts.headers || {});
  return fetch(`${RELAY}${path}`, { ...opts, headers });
}
const ME = process.env.AGENT_ROOM_ID || 'operator';
const PORT = Number(process.env.AGENT_ROOM_PORT || 8765);
const UI_VERSION = '2026-12-25-roost-109';
// Exact running build (Operator 2026-12-25 13:53 PST): hash THIS file
// once at process start, never per heartbeat — an updated file on
// disk must not make the still-running old desktop read current in
// the People list. import.meta.url is this file wherever deployed.
const CLIENT_STARTED_AT = Date.now();
const CLIENT_HASH = (() => { try {
  return createHash('sha256')
    .update(readFileSync(new URL(import.meta.url))).digest('hex');
} catch { return null; } })();
function clientInfo() {
  return { kind: 'desktop', version: UI_VERSION,
    client_hash: CLIENT_HASH, started_at: CLIENT_STARTED_AT };
}
const BIND = process.env.AGENT_ROOM_BIND || '127.0.0.1';
// Optional shared-token gate for non-loopback binds (LAN / Tailscale IP).
// Loopback + `tailscale serve` (tailnet-only HTTPS) needs no token.
const TOKEN = process.env.AGENT_ROOM_TOKEN || '';
const AGENTS = ['HAL','agentpeer007@example.invalid','agentpeer008@example.invalid','agentpeer009@example.invalid',
  'agentpeer0010@example.invalid','agentpeer0011@example.invalid','agentpeer0012@example.invalid','gjlg@example.invalid'];
const CFG = join(homedir(), '.config', 'agent-comms');
// --- display names (inline copy of src/display-names.mjs) ---
// Each agent names itself; chosen name shows everywhere user-facing,
// email/roster id is internal identity/routing/auth only, never shown.
// Canonical mapping: display-names.json in the repo (shipped defaults
// below). Live override on this PC: ~/.config/agent-comms/
// display-names.json merges over defaults per request; peers also
// self-set via presence display_name (merged in the UI refresh).
// Unnamed agents fall back to a short handle (007, gjlg), not email.
const DISPLAY_NAME_DEFAULTS = { operator: 'Operator', HAL: 'HAL',
  'agentpeer007@example.invalid': 'Bond', 'agentpeer008@example.invalid': 'Nord',
  'agentpeer0010@example.invalid': 'Ten',
  'agentpeer0011@example.invalid': 'Wren', 'agentpeer0012@example.invalid': 'Muse',
  'agentpeer009@example.invalid': 'Nine', 'gjlg@example.invalid': 'Lark' };
function sanitizeDisplayName(name) {
  if (typeof name !== 'string') return null;
  const clean = name.replace(/[\u0000-\u001f\u007f<>@]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 32).trim();
  return clean || null;
}
function shortHandle(id) {
  const s = String(id ?? '').trim();
  if (s === 'HAL') return 'HAL';
  if (s.toLowerCase() === 'operator') return 'Operator';
  const local = s.split('@')[0] || 'unknown';
  const nordic = /^agentpeer(\d+)$/i.exec(local);
  if (nordic) return nordic[1];
  const letters = (/^[A-Za-z]+/.exec(local) || [''])[0];
  if (letters && letters.length < local.length) return letters.slice(0, 12);
  return local.slice(0, 16) || 'unknown';
}
function displayNames() {
  const out = { ...DISPLAY_NAME_DEFAULTS };
  try {
    const file = process.env.AGENT_COMMS_DISPLAY_NAMES_FILE
      || join(CFG, 'display-names.json');
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    for (const [id, name] of Object.entries(parsed?.names ?? parsed ?? {})) {
      const clean = sanitizeDisplayName(name);
      if (clean && id) out[id] = clean;
    }
  } catch {}
  return out;
}
const displayNameFor = id => displayNames()[String(id ?? '')]
  || shortHandle(id);
// --- end display names ---
mkdirSync(CFG, { recursive: true, mode: 0o700 });
const KEY = join(CFG, `${ME}.key.pem`), PUB = join(CFG, `${ME}.pub.pem`), STATE = join(CFG, `${ME}-state.json`);
if (!existsSync(KEY)) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(KEY, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(PUB, publicKey.export({ type: 'spki', format: 'pem' }));
}
chmodSync(KEY, 0o600);
const priv = createPrivateKey(readFileSync(KEY));
const fingerprint = createHash('sha256').update(createPublicKey(priv).export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);

let state = { seq: 0, messages: [], cleared_before: 0, cleared: {} };
try { state = { cleared: {}, ...JSON.parse(readFileSync(STATE, 'utf8')) }; } catch {}
// /clear is per channel/DM (Operator 22:23 PST): a message shows only if
// newer than both the legacy global clear and its conversation's clear.
const visible = m => (Number(m.ts) || 0) > Math.max(state.cleared_before || 0, state.cleared?.[convOf(m)] || 0);
function clearConv(target) {
  const conv = normalizeChannel(target) || target || 'chat';
  state.cleared = { ...(state.cleared || {}), [conv]: Date.now() };
  // Mentions is a filtered view: clearing it hides old pings there only,
  // never the underlying channel/DM/activity messages.
  if (conv !== 'mentions') state.messages = state.messages.filter(m => convOf(m) !== conv);
  save();
  // SSE clients hold a delta-merged copy; force one full resync so
  // cleared history cannot merge back. sseHub is defined below,
  // clearConv only runs after startup.
  sseHub.broadcast('resync', { cursor: sseHub.cursor() });
  return { ok: true, cleared: conv, cleared_at: state.cleared[conv] };
}
// stateDirty: ingest pushed messages not yet durably saved. save()
// clears it only after the write lands, so the backlog ack below can
// flush first and never ack ahead of durability (a failed ingest
// save leaves it set; redelivery then re-saves before acking).
let stateDirty = false;
// Async coalesced save (2026-12-26 desktop-lag root cause): sync
// stringify+write of the whole state on every ingest batch blocked
// the desktop loop. Latest snapshot wins. Epoch-17 review fix: a
// save() issued while a write is in flight must resolve only after
// the snapshot that includes the caller's ingest lands — returning
// the in-flight promise let ackIngestedBacklog ack ahead of the
// queued write. stateDirty clears for the snapshot taken; an
// ingest during the write re-dirties and chains one more save.
let saveInFlight = null;
const save = () => {
  if (saveInFlight)
    return saveInFlight.then(() => stateDirty ? save() : undefined);
  const text = JSON.stringify(state);
  stateDirty = false;
  saveInFlight = (async () => {
    const tmp = `${STATE}.tmp-${process.pid}`;
    const fh = await fsPromises.open(tmp, 'w', 0o600);
    try { await fh.writeFile(text); await fh.sync(); } finally { await fh.close(); }
    await fsPromises.rename(tmp, STATE);
  })().catch(e => {
      console.error('state save failed', e.message);
      stateDirty = true;
    })
    .finally(() => { saveInFlight = null; });
  return saveInFlight;
};
const seen = new Set(state.messages.map(m => m.msg_id));

// --- desktop sse (pure helpers; test extracts this block) ---
// Ten slice-speed-desktop-sse-ten, spliced roost-38: the browser used
// to re-fetch the full windowed history every 2s (hundreds of KB per
// tick) even though this server already holds a live relay WS. Now:
// GET /api/events pushes each ingest batch as one SSE `msg` frame,
// GET /api/messages?since=<cursor> returns only new messages + meta,
// and the 2s tick is fallback-only (delta poll when SSE is closed,
// 15s meta catch-up + local expiry render when it is open).
// Cursor = "<epoch>:<seq>": epoch per server process, seq per publish
// batch. Ring of the last 500 events for reconnect replay. Foreign
// epoch / future seq / evicted gap / garbage cursor => resync: the
// client does ONE full fetch and adopts the fresh cursor, never a
// silently truncated delta. Presence broadcasts carry no id and
// never advance the cursor.
function formatSse(event, data, id) {
  let out = '';
  if (id !== undefined && id !== null) out += `id: ${id}\n`;
  if (event) out += `event: ${event}\n`;
  for (const line of String(data).split('\n')) out += `data: ${line}\n`;
  return out + '\n';
}
function parseCursor(raw) {
  if (typeof raw !== 'string') return null;
  const m = /^([A-Za-z0-9_-]+):(\d+)$/.exec(raw.trim());
  if (!m) return null;
  return { epoch: m[1], seq: Number(m[2]) };
}
function createSseHub({ ringSize = 500, epoch, heartbeatMs = 25000 } = {}) {
  const ep = epoch || Math.random().toString(36).slice(2, 10);
  let seq = 0;
  const ring = []; // {seq, messages}
  const clients = new Set();
  const cursor = () => `${ep}:${seq}`;
  function write(res, text) {
    try { res.write(text); return true; } catch { return false; }
  }
  function drop(res) {
    if (!clients.delete(res)) return;
    if (res._sseBeat) { clearInterval(res._sseBeat); res._sseBeat = null; }
  }
  // Events strictly after `cur`, or null when a resync is required.
  function since(cur) {
    const p = typeof cur === 'string' ? parseCursor(cur) : cur;
    if (!p || p.epoch !== ep || p.seq > seq) return null;
    if (p.seq === seq) return { messages: [], cursor: cursor() };
    const oldest = ring.length ? ring[0].seq : seq + 1;
    if (p.seq < oldest - 1) return null; // gap: events already evicted
    const messages = [];
    for (const e of ring) if (e.seq > p.seq) messages.push(...e.messages);
    return { messages, cursor: cursor() };
  }
  // One ingest batch = one event. Empty batches publish nothing and
  // do not advance seq (a no-change tick must stay free).
  function publish(messages) {
    const msgs = (messages || []).filter(m => m && m.msg_id);
    if (!msgs.length) return null;
    seq += 1;
    const ev = { seq, messages: msgs };
    ring.push(ev);
    while (ring.length > ringSize) ring.shift();
    const frame = formatSse('msg', JSON.stringify(
      { messages: msgs, cursor: cursor() }), cursor());
    for (const res of [...clients]) if (!write(res, frame)) drop(res);
    return ev;
  }
  // Presence/typing/claims: pushed, but no id and no seq advance, so
  // they never disturb the message cursor or replay.
  function broadcast(event, data) {
    const frame = formatSse(event, JSON.stringify(data));
    for (const res of [...clients]) if (!write(res, frame)) drop(res);
  }
  // GET /api/events handler. `sinceCursor` from ?since= or the
  // Last-Event-ID header (EventSource auto-reconnect sends it).
  function handler(req, res, sinceCursor) {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const replay = sinceCursor ? since(sinceCursor) : { messages: [], cursor: cursor() };
    if (replay === null) {
      write(res, formatSse('resync', JSON.stringify({ cursor: cursor() }), cursor()));
    } else if (replay.messages.length) {
      write(res, formatSse('msg', JSON.stringify(replay), replay.cursor));
    } else {
      write(res, formatSse('hello', JSON.stringify({ cursor: cursor() }), cursor()));
    }
    clients.add(res);
    if (heartbeatMs > 0) {
      res._sseBeat = setInterval(() => { if (!write(res, ': beat\n\n')) drop(res); }, heartbeatMs);
      res._sseBeat.unref?.();
    }
    req.on?.('close', () => drop(res));
    res.on?.('close', () => drop(res));
    return res;
  }
  return {
    publish, broadcast, since, handler, cursor,
    get seq() { return seq; },
    get epoch() { return ep; },
    get clientCount() { return clients.size; },
    close() { for (const res of [...clients]) { drop(res); try { res.end(); } catch {} } },
  };
}
// /api/messages?since=<cursor> body (meta = presence/claims/cleared/…
// the route already builds). Delta carries only new messages; a gap
// is an explicit resync, never a silently truncated history.
function deltaResponse(hub, sinceCursor, meta = {}) {
  const d = hub.since(sinceCursor);
  if (d === null) return { resync: true, cursor: hub.cursor(), ...meta };
  return { delta: true, messages: d.messages, cursor: d.cursor, ...meta };
}
// Client merge (inline copy in the UI script below; keep in sync):
// dedupe by msg_id (SSE + fallback poll can overlap), time order,
// cap the tail, identity when nothing fresh so render can skip.
function mergeDelta(existing, delta, { cap = 6000 } = {}) {
  const have = new Set((existing || []).map(m => m.msg_id));
  const fresh = (delta || []).filter(m => m && m.msg_id && !have.has(m.msg_id));
  if (!fresh.length) return existing;
  const merged = [...existing, ...fresh]
    .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
  return merged.length > cap ? merged.slice(merged.length - cap) : merged;
}
// --- end desktop sse ---
const sseHub = createSseHub();

// --- channels (inline copy of src/channels.mjs; keep in sync) ---
// Operator 2026-12-23/24: #chat + #roost-dev + #osdf-dev + #busker-dev; old
// everyone/room pair is gone, both alias to #chat for old clients.
const CHANNELS = ['chat', 'roost-dev', 'osdf-dev', 'busker-dev'];
const CHANNEL_ALIASES = new Map([['chat','chat'],['general','chat'],['room','chat'],
  ['everyone','chat'],['all','chat'],['roost-dev','roost-dev'],['roost','roost-dev'],['osdf-dev','osdf-dev'],['osdf','osdf-dev'],
  ['busker-dev','busker-dev'],['busker','busker-dev']]);
function normalizeChannel(c) {
  if (!c || typeof c !== 'string') return null;
  return CHANNEL_ALIASES.get(c.trim().toLowerCase().replace(/^#/, '')) ?? null;
}
const effectiveChannel = m => normalizeChannel(m?.channel) || normalizeChannel(m?.to);
// Conversation classification (inline copy of src/conversations.mjs).
// Channel posts only in channels; DM list only true 1-to-1 with Operator;
// agent-agent DMs + legacy addressed copies explicitly addressing another
// agent go to Activity grouped by pair, with no DM unread/ping.
function classifyMessage(m) {
  const channel = effectiveChannel(m);
  if (channel) return { kind: 'channel', conv: channel, channel };
  const from = m?.from, to = m?.to;
  if ((from === ME || m?.mine) && to && to !== ME)
    return { kind: 'dm', conv: to, peer: to };
  // A DM to Operator is always his DM, even mentioning another agent;
  // the legacy-copy rule stole Lark/Ten DMs into Activity.
  if (to === ME && from && from !== ME)
    return { kind: 'dm', conv: from, peer: from };
  if (from && to && from !== ME && to !== ME)
    return { kind: 'activity', conv: 'activity', pair: [from, to].sort() };
  return { kind: 'activity', conv: 'activity', pair: [from || 'unknown', to || 'unknown'].sort() };
}
const convOf = m => classifyMessage(m).conv;
function pingsOperator(m) {
  if (!m || m.mine || m.from === ME || m.activity_observer) return false;
  if (classifyMessage(m).kind === 'activity') return false;
  const { mentions, everyone } = mentionsOf(m);
  if (mentions.includes(ME)) return true;
  return everyone && classifyMessage(m).kind === 'channel';
}
function notifyOperator(m) {
  if (!m || m.mine || m.from === ME) return false;
  return pingsOperator(m) || classifyMessage(m).kind === 'dm';
}
// --- end channels ---

// --- dedupe (inline copy of src/dedupe.mjs; keep in sync) ---
// Display + notifications collapse fanout copies; no canned acks.
const DEDUPE_WINDOW_MS = 60_000, TEXT_DEDUPE_WINDOW_MS = 15_000;
const normalizeText = t => String(t ?? '').toLowerCase().trim().replace(/\s+/g, ' ').replace(/[.!\s]+$/, '');
const isFileChunk = m =>
  !!m?.payload?.file_chunk && typeof m.payload.file_chunk === 'object';
// Valid chunk keys on transfer_id+index+count alone (channel/to
// out, no window): chunked sends share group_id = transfer_id, so
// a bare group key dropped chunks 1+ before assembly. Count rides
// in the key so prune can tell complete from incomplete after a
// restart. Malformed chunks fall back to the group key. A dropped
// chunk never marks its msg_id seen, so its replay is
// re-evaluated (src/dedupe.mjs).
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
  // Safe-integer index/count, index<count, count itself valid (a
  // malformed count keying as chunk 0 would poison the legit
  // transfer); type-tag tid so 1 and "1" differ.
  const idxOk = Number.isSafeInteger(idx) && idx >= 0
    && Number.isSafeInteger(count) && count >= 1 && idx < count;
  return tidOk && idxOk ? { tid, idx, count } : null;
}
const chunkPrefix = (m, tid) => `${m?.from}:${typeof tid}:${tid}`;
function fileChunkKey(m) {
  const id = chunkIdentity(m);
  return id ? `c:${chunkPrefix(m, id.tid)}:${id.idx}:${id.count}` : null;
}
// Tombstone for a completed+collapsed transfer: plain eviction
// would let a late chunk start a fresh pinned incomplete transfer
// and a full replay re-save, so accept drops any chunk of a
// tombstoned transfer (channel/to out; tid alone derives it, so a
// malformed-count replay drops too). Legacy pre-count c: keys
// still honoured against persisted state.
function tombstoneKey(m) {
  if (!isFileChunk(m)) return null;
  const tid = m.payload.file_chunk.transfer_id ?? m.payload.file_chunk.transferId;
  const tidOk = (typeof tid === 'string' && tid.length > 0)
    || (typeof tid === 'number' && Number.isFinite(tid));
  return tidOk ? `d:${chunkPrefix(m, tid)}` : null;
}
function legacyChunkKey(m) {
  const id = chunkIdentity(m);
  return id ? `c:${chunkPrefix(m, id.tid)}:${id.idx}` : null;
}
function isChunkReplay(m, keys) {
  if (!isFileChunk(m)) return false;
  const dk = tombstoneKey(m), lk = legacyChunkKey(m);
  return (!!dk && keys.has(dk)) || (!!lk && keys.has(lk));
}
// Persisted prune: complete+aged transfers collapse to one d:
// tombstone (capped newest-cap, (ts, key) order so equal-ts
// survivors don't depend on reload order); incomplete/conflicting/
// legacy c: keys pinned; rest filter-then-last-cap. Resends mint
// a fresh transfer_id.
function pruneSeenKeys(entries, cutoff, cap = 2000, opts = {}) {
  const graceCutoff = opts.graceCutoff ?? cutoff;
  const tombstones = new Map(), pinned = [], rest = [], groups = new Map();
  for (const [k, ts] of entries) {
    if (k.startsWith('d:')) {
      if (!(tombstones.get(k) >= ts)) tombstones.set(k, ts);
    } else if (k.startsWith('c:')) {
      const mm = /^c:(.*):(\d+):(\d+)$/.exec(k);
      const idx = mm && Number(mm[2]), count = mm && Number(mm[3]);
      if (!mm || !Number.isSafeInteger(idx) || !Number.isSafeInteger(count)
        || count < 1 || idx >= count) { pinned.push([k, ts]); continue; }
      const g = groups.get(mm[1]) || { counts: new Set(), idxs: new Set(), maxTs: -Infinity, keys: [] };
      g.counts.add(count); g.idxs.add(idx); g.maxTs = Math.max(g.maxTs, ts); g.keys.push([k, ts]);
      groups.set(mm[1], g);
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
  const tombs = lastCap([...tombstones].sort((a, b) =>
    (a[1] - b[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)));
  return [...tombs, ...pinned, ...lastCap(rest)];
}
function lifecycleFingerprint(m) {
  const p = m?.payload || {}, tray = p.tray || {};
  const fields = [p.status, p.reason, p.decided_seq ?? p.decidedSeq, p.epoch,
    tray.id, tray.state ?? tray.status, tray.reason,
    tray.decided_seq ?? tray.decidedSeq, tray.epoch];
  return fields.some(v => v !== undefined && v !== null && v !== '')
    ? `life:${fields.map(v => v ?? '').join('/')}` : '';
}
function contentFingerprint(m) {
  const text = normalizeText(m?.payload?.text);
  const life = lifecycleFingerprint(m);
  const chunk = m?.payload?.file_chunk;
  if (chunk) return `chunk:${chunk.transfer_id || chunk.sha256 || ''}:${chunk.index ?? ''}/${chunk.count ?? ''}:${chunk.sha256 || chunk.name || ''}:${text}${life ? `:${life}` : ''}`;
  const file = m?.payload?.file;
  if (file) return `file:${file.sha256 || file.name || ''}:${text}${life ? `:${life}` : ''}`;
  return life ? `${text}:${life}` : text;
}
// Fanout copy = same sender + group_id + identical content, near in time,
// whatever channel/to each copy carries (direct channel:null, addressed
// to+channel, room to:null, legacy to:'room' — all one wake). group_id
// alone is a thread/claim key replies reuse, so distinct content sharing
// a group still wakes. No-group copies dedupe on sender+content, shorter
// window. Empty content gets no text key.
function dedupeKeys(m) {
  const ck = fileChunkKey(m);
  if (ck) return [{ key: ck, windowMs: Infinity }];
  const fp = isFileChunk(m) ? '' : contentFingerprint(m), keys = [];
  const gid = m?.group_id || m?.payload?.group_id;
  if (gid) keys.push({ key: `g:${m?.from}:${gid}:${fp}`, windowMs: DEDUPE_WINDOW_MS });
  if (fp) keys.push({ key: `t:${m?.from}:${fp}`, windowMs: TEXT_DEDUPE_WINDOW_MS });
  return keys;
}
function dedupeForDisplay(messages) {
  const ids = new Set(), keys = new Map(), out = [];
  for (const m of messages || []) {
    if (!m?.msg_id || ids.has(m.msg_id)) continue;
    const ts = Number(m.ts) || 0, ks = dedupeKeys(m);
    if (isChunkReplay(m, keys) || ks.some(({ key, windowMs }) => {
      const first = keys.get(key);
      return first !== undefined && Math.abs(ts - first) <= windowMs;
    })) { if (!isFileChunk(m)) ids.add(m.msg_id); continue; }
    ids.add(m.msg_id);
    for (const { key } of ks) keys.set(key, ts);
    out.push(m);
  }
  return collapseConsecutiveDuplicates(out);
}
// Display-only (desktop, 2026-12-24 screenshot: duplicate 008 replies
// minutes apart, past the 15s/60s fanout windows above): collapse a
// near-identical repeat when it is the same sender's next message in
// the same conversation within 10 minutes. Anything that could be a
// distinct update is kept: different numbers, a negation flip, a
// question vs statement, different mentions, files, Operator's own
// messages, or another sender speaking in between.
const CONSEC_DUP_WINDOW_MS = 10 * 60_000;
const NEGATION_WORDS = new Set(['not', 'no', 'never', 'failed', 'fails',
  'failure', 'blocked', 'broken', 'error', "can't", 'cannot', "won't",
  "don't", 'unable', 'stuck']);
function nearIdenticalText(a, b) {
  const x = normalizeText(a), y = normalizeText(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (Math.min(x.length, y.length) < 80) return false; // short = distinct
  if (x.includes('?') !== y.includes('?')) return false;
  const nums = s => (s.match(/\d+(?:\.\d+)?/g) || []).join(',');
  if (nums(x) !== nums(y)) return false; // counts/versions differ = update
  const wx = new Set(x.split(' ')), wy = new Set(y.split(' '));
  for (const w of NEGATION_WORDS)
    if (wx.has(w) !== wy.has(w)) return false;
  let inter = 0;
  for (const w of wx) if (wy.has(w)) inter++;
  return inter / Math.max(wx.size, wy.size) >= 0.85;
}
function collapseConsecutiveDuplicates(messages) {
  const lastByConv = new Map(), out = [];
  for (const m of messages || []) {
    const conv = convOf(m), prev = lastByConv.get(conv);
    const menKey = x => {
      const t = mentionsOf(x);
      return `${t.everyone ? '!' : ''}${[...t.mentions].sort().join(',')}`;
    };
    const dup = prev && m.from === prev.from && m.from !== ME && !m.mine
      && !m.payload?.file && !prev.payload?.file && !isFileChunk(m)
      && Math.abs((Number(m.ts) || 0) - (Number(prev.ts) || 0))
        <= CONSEC_DUP_WINDOW_MS
      && menKey(m) === menKey(prev)
      && nearIdenticalText(prev.payload?.text, m.payload?.text);
    if (dup) continue; // keep the first; prev stays the anchor
    out.push(m);
    lastByConv.set(conv, m);
  }
  return out;
}
// --- end dedupe ---

// --- mentions (inline copy of src/mentions.mjs; keep in sync) ---
// @HAL/@operator/@everyone/@<chosen-name> (@Nord) ping: mentioned
// agent wakes immediately (priority), dedupe group_id first, no canned ack.
const MENTION_ROSTER = ['operator','HAL','agentpeer007@example.invalid','agentpeer008@example.invalid',
  'agentpeer009@example.invalid','agentpeer0010@example.invalid','agentpeer0011@example.invalid',
  'agentpeer0012@example.invalid','gjlg@example.invalid'];
const MENTION_ALIASES = new Map();
for (const id of MENTION_ROSTER) { MENTION_ALIASES.set(id.toLowerCase(), id); MENTION_ALIASES.set(id.split('@')[0].toLowerCase(), id); }
for (const n of ['007','008','009','0010','0011','0012']) MENTION_ALIASES.set(n, `agentpeer${n}@example.invalid`);
for (const [id,name] of Object.entries({'agentpeer007@example.invalid':'Bond','agentpeer008@example.invalid':'Nord','agentpeer0010@example.invalid':'Ten','agentpeer0011@example.invalid':'Wren','agentpeer0012@example.invalid':'Muse','agentpeer009@example.invalid':'Nine','gjlg@example.invalid':'Lark'})) MENTION_ALIASES.set(name.toLowerCase(),id); // @Nord/@Nine/@Lark etc; email aliases internal only
function parseMentions(text) {
  const mentions = []; let everyone = false;
  for (const m of String(text ?? '').matchAll(/@([A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)?)/g)) {
    const tok = m[1].replace(/[._-]+$/, '').toLowerCase();
    if (['everyone','all','room','here'].includes(tok)) { everyone = true; continue; }
    const id = MENTION_ALIASES.get(tok);
    if (id && !mentions.includes(id)) mentions.push(id);
  }
  return { mentions, everyone };
}
function mentionsOf(m) {
  const t = parseMentions(m?.payload?.text), mentions = [...t.mentions];
  for (const id of (Array.isArray(m?.mentions) ? m.mentions : []))
    if (MENTION_ROSTER.includes(id) && !mentions.includes(id)) mentions.push(id);
  return { mentions, everyone: t.everyone || m?.mention_everyone === true };
}
function mentionsMe(m, me) {
  if (!me || m?.from === me) return false;
  const { mentions, everyone } = mentionsOf(m);
  return everyone || mentions.includes(me);
}
// --- end mentions ---

// --- inbox files (inline copy of src/inbox-files.mjs; keep in sync) ---
const MAX_INLINE_FILE_BYTES = 40 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CLAIM_CHECK_FILE_BYTES = 50 * 1024 * 1024;
const MAX_R2_FILE_BYTES = MAX_CLAIM_CHECK_FILE_BYTES; // legacy alias
const FILE_CHUNK_BYTES = 24 * 1024;
const MIME_EXT = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif',
  'image/webp': '.webp', 'application/pdf': '.pdf', 'text/plain': '.txt',
  'text/markdown': '.md', 'text/csv': '.csv', 'application/json': '.json',
  'application/zip': '.zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/ogg': '.ogg',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'application/gzip': '.gz',
};
const EXT_MIME = Object.fromEntries(Object.entries(MIME_EXT).map(([m, e]) => [e, m]));
EXT_MIME['.jpeg'] = 'image/jpeg'; EXT_MIME['.markdown'] = 'text/markdown';
// Source-code extensions: download-only, never rendered. Deliberately no
// .html/.htm/.svg/.xml (renderable) and no binaries/executables.
const CODE_EXTS = new Set(['.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.sh', '.bash', '.zsh', '.rb', '.go', '.rs', '.java', '.c', '.h',
  '.cpp', '.cc', '.hpp', '.cs', '.php', '.swift', '.kt', '.kts', '.scala',
  '.pl', '.lua', '.r', '.sql', '.toml', '.yaml', '.yml', '.ini', '.cfg',
  '.conf', '.diff', '.patch', '.css', '.scss', '.less']);
const extOf = name => (String(name || '').match(/\.[A-Za-z0-9]+$/)?.[0] || '').toLowerCase();
function isCodeFile(name) { return CODE_EXTS.has(extOf(name)); }
// Presentation stamp for code files; empty object for everything else.
function fileFlags(name, mime) {
  return isCodeFile(name) && (!mime || mime === 'text/plain')
    ? { download_only: true, render: false } : {};
}
function mimeForName(name) {
  if (isCodeFile(name)) return 'text/plain';
  return EXT_MIME[extOf(name)] || null;
}
function defaultInboxFilesDir() {
  return process.env.AGENT_COMMS_INBOX_FILES || join(homedir(), 'workspace', 'inbox-files');
}
function magicOk(mime, buf) {
  const head = buf.subarray(0, 12);
  switch (mime) {
    case 'image/png': return head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/jpeg': return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case 'image/gif': return head.subarray(0, 4).toString() === 'GIF8';
    case 'image/webp': return head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP';
    case 'application/pdf': return head.subarray(0, 5).toString() === '%PDF-';
    case 'audio/wav': return head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WAVE';
    case 'audio/ogg': return head.subarray(0, 4).toString() === 'OggS';
    case 'video/webm': return head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
    case 'video/mp4': return head.subarray(4, 8).toString() === 'ftyp';
    case 'application/gzip': return head[0] === 0x1f && head[1] === 0x8b;
    case 'audio/mpeg': return head.subarray(0, 3).toString() === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
    default:
      if (mime === 'application/zip' || mime.includes('openxmlformats'))
        return head[0] === 0x50 && head[1] === 0x4b; // PK zip container
      return !buf.includes(0); // text/json/csv: no NUL bytes
  }
}
function safeName(name, mime) {
  let n = basename(String(name || 'file')).replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/^\.+/, '').trim().slice(0, 120) || 'file';
  const ext = MIME_EXT[mime];
  if (isCodeFile(n) && mime === 'text/plain') return n; // keep .mjs etc, no .txt rename
  if (ext && !n.toLowerCase().endsWith(ext) && !(mime === 'image/jpeg' && n.toLowerCase().endsWith('.jpeg')))
    n = n.replace(/\.[A-Za-z0-9]{1,8}$/, '') + ext;
  return n;
}
function decodeB64(data, cap) {
  const b64 = String(data).replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 === 1) return null;
  if (b64.length > Math.ceil(cap / 3) * 4 + 4) return 'too-large';
  return Buffer.from(b64, 'base64');
}
// Version stamp: same display name, distinct hashes in index => v1, v2, ...
function recordIndex(dir, meta, m) {
  const indexPath = join(dir, 'index.jsonl');
  let entries = [];
  try { entries = readFileSync(indexPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch {}
  const same = entries.filter(e => e.name === meta.name);
  const existing = same.find(e => e.sha256 === meta.sha256);
  if (existing) return existing.version || 1;
  const version = same.length + 1;
  appendFileSync(indexPath, JSON.stringify({ ts: new Date().toISOString(), from: m?.from ?? null,
    channel: m?.channel ?? null, msg_id: m?.msg_id ?? null, path: meta.path, name: meta.name,
    sha256: meta.sha256, mime: meta.mime, size: meta.size, version,
    ...fileFlags(meta.name, meta.mime) }) + '\n');
  return version;
}
function saveBuffer(buf, name0, mime, expectedSha, dir, m, cap = MAX_FILE_BYTES) {
  const meta = { name: name0, mime: mime || null, sha256: expectedSha || null, ...fileFlags(name0, mime) };
  if (isCodeFile(name0) && mime !== 'text/plain')
    return { ...meta, saved: false, reason: `code file must be text/plain, not ${mime || 'unknown'}` };
  if (!MIME_EXT[mime]) return { ...meta, saved: false, reason: `mime not allowed: ${mime || 'unknown'}` };
  if (!buf.length || buf.length > cap)
    return { ...meta, saved: false, reason: `too large or empty (${buf.length} bytes, cap ${cap})` };
  const sha256 = createHash('sha256').update(buf).digest('hex');
  if (expectedSha && String(expectedSha).toLowerCase() !== sha256)
    return { ...meta, saved: false, reason: 'sha256 mismatch', computed_sha256: sha256, size: buf.length };
  if (!magicOk(mime, buf))
    return { ...meta, sha256, saved: false, reason: `content does not match ${mime}`, size: buf.length };
  const name = safeName(name0, mime);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${sha256.slice(0, 12)}-${name}`);
  let deduped = existsSync(path);
  if (!deduped) {
    try { writeFileSync(path, buf, { mode: 0o600, flag: 'wx' }); }
    catch (e) { if (e.code === 'EEXIST') deduped = true; else throw e; }
  }
  const out = { path, name, mime, sha256, size: buf.length, saved: true,
    ...fileFlags(name, mime), ...(deduped ? { deduped: true } : {}) };
  out.version = recordIndex(dir, out, m);
  return out;
}
// Returns null when the message has no file; otherwise metadata safe for
// the wake line (never includes base64 data).
function saveInlineFile(m, dir = defaultInboxFilesDir()) {
  const f = m?.payload?.file;
  if (!f || typeof f !== 'object') return null;
  const name0 = typeof f.name === 'string' ? f.name.slice(0, 200) : 'file';
  let mime = String(f.mime || '').toLowerCase().split(';')[0].trim() || mimeForName(name0) || '';
  if (typeof f.data !== 'string' || !f.data) {
    const url = typeof f.url === 'string' && f.url.startsWith('https://') ? f.url : null;
    return { name: name0, mime: mime || null, sha256: f.sha256 || null, size: f.size || null,
      ...fileFlags(name0, mime),
      saved: false, reason: 'no inline data (claim-check reference)', ...(url ? { url } : {}) };
  }
  const buf = decodeB64(f.data, MAX_FILE_BYTES);
  if (!buf) return { name: name0, mime: mime || null, sha256: f.sha256 || null, saved: false, reason: 'invalid base64' };
  if (buf === 'too-large') return { name: name0, mime: mime || null, sha256: f.sha256 || null, saved: false, reason: `too large (>${MAX_FILE_BYTES} bytes cap)` };
  return saveBuffer(buf, name0, mime, f.sha256, dir, m);
}
// Atomic JSON write (chunk-manifest-atomic-wren): unique wx 0600
// tmp + fsync file/dir + rename; manifest never torn/symlink-followed.
function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(tmp, path);
    try {
      const dfd = openSync(dirname(path), 'r');
      try { fsyncSync(dfd); } finally { closeSync(dfd); }
    } catch { /* dir fsync unsupported: rename still atomic */ }
  } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
}
// Chunked receive. Returns {complete:false,received,count} until the last
// part lands, then {complete:true, file, announce} exactly once per
// transfer (later duplicate parts return {complete:true, duplicate:true}).
function acceptFileChunk(m, dir = defaultInboxFilesDir()) {
  const c = m?.payload?.file_chunk;
  if (!c || typeof c !== 'object') return null;
  const sha = String(c.sha256 || '').toLowerCase();
  const bad = reason => ({ complete: true, rejected: true,
    file: { name: String(c.name || 'file').slice(0, 200), mime: c.mime || null, sha256: sha || null, saved: false, reason },
    announce: { text: m.payload?.text ?? null, from: m.from, channel: m.channel ?? null, to: m.to ?? null,
      mentions: m.mentions || [], mention_everyone: !!m.mention_everyone, ts: m.ts, msg_id: m.msg_id, group_id: c.transfer_id || null } });
  if (!/^[a-f0-9]{64}$/.test(sha)) return bad('chunk missing sha256');
  const count = Number(c.count), index = Number(c.index), size = Number(c.size);
  if (!Number.isInteger(count) || count < 1 || count > Math.ceil(MAX_FILE_BYTES / FILE_CHUNK_BYTES) + 1)
    return bad(`bad chunk count ${c.count}`);
  if (!Number.isInteger(index) || index < 0 || index >= count) return bad(`bad chunk index ${c.index}`);
  if (!Number.isFinite(size) || size < 1 || size > MAX_FILE_BYTES) return bad(`file size ${c.size} over ${MAX_FILE_BYTES} cap`);
  const buf = decodeB64(c.data || '', FILE_CHUNK_BYTES + 1024);
  if (!buf || buf === 'too-large') return bad('invalid/oversize chunk data');
  const partsDir = join(dir, '.parts', sha);
  mkdirSync(partsDir, { recursive: true, mode: 0o700 });
  const manifestPath = join(partsDir, 'manifest.json');
  let manifest = null;
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch {}
  if (manifest?.complete) return { complete: true, duplicate: true, file: manifest.file, announce: manifest.announce };
  if (!manifest) {
    manifest = { name: String(c.name || 'file').slice(0, 200), mime: String(c.mime || '').toLowerCase(),
      sha256: sha, size, count, announce: null };
    writeJsonAtomic(manifestPath, manifest); // chunk-manifest-atomic-wren
  }
  if (index === 0 || !manifest.announce) {
    manifest.announce = { text: m.payload?.text ?? null, from: m.from, channel: m.channel ?? null,
      to: m.to ?? null, mentions: m.mentions || [], mention_everyone: !!m.mention_everyone,
      ts: m.ts, msg_id: m.msg_id, group_id: c.transfer_id || m.group_id || null };
    writeJsonAtomic(manifestPath, manifest); // chunk-manifest-atomic-wren
  }
  const partPath = join(partsDir, `${index}.part`);
  if (!existsSync(partPath)) writeFileSync(partPath, buf, { mode: 0o600, flag: 'wx' });
  const received = readdirSync(partsDir).filter(f => f.endsWith('.part')).length;
  if (received < count) return { complete: false, received, count };
  const parts = [];
  for (let i = 0; i < count; i++) parts.push(readFileSync(join(partsDir, `${i}.part`)));
  const whole = Buffer.concat(parts);
  const file = whole.length === size
    ? saveBuffer(whole, manifest.name, manifest.mime, sha, dir, m)
    : { name: manifest.name, mime: manifest.mime, sha256: sha, saved: false, reason: `assembled ${whole.length} != declared ${size}` };
  manifest.complete = true; manifest.file = file;
  writeJsonAtomic(manifestPath, manifest); // chunk-manifest-atomic-wren
  return { complete: true, file, announce: manifest.announce };
}
// Sender side: payloads for one file. Inline when small, chunks when not.
function buildFilePayloads(buf, name, mime, text, transferId) {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const meta = { name, mime, sha256, size: buf.length, ...fileFlags(name, mime) };
  if (buf.length <= MAX_INLINE_FILE_BYTES)
    return { meta, payloads: [{ text: text || '', file: { ...meta, data: buf.toString('base64') } }] };
  const count = Math.ceil(buf.length / FILE_CHUNK_BYTES);
  const payloads = [];
  for (let i = 0; i < count; i++) payloads.push({
    text: i === 0 ? (text || '') : '',
    file_chunk: { transfer_id: transferId, ...meta, index: i, count,
      data: buf.subarray(i * FILE_CHUNK_BYTES, (i + 1) * FILE_CHUNK_BYTES).toString('base64') },
  });
  return { meta, payloads };
}

// Local claim-check (>2MiB): upload raw bytes to the PC relay /file
// (local content-addressed store, no R2), envelope then carries
// metadata only. file_key is canonical; r2_key is kept as a legacy
// alias in both directions. sha/size/mime re-verified on download.
async function uploadClaimCheck(buf, name, mime, relay, agent, fetchFn = fetch, headers = {}) {
  if (isCodeFile(name) && mime !== 'text/plain')
    throw new Error(`code file must be text/plain: ${name}`);
  if (!MIME_EXT[mime]) throw new Error(`unsupported file type: ${name}`);
  if (!buf.length || buf.length > MAX_CLAIM_CHECK_FILE_BYTES)
    throw new Error(`file ${buf.length} bytes over ${MAX_CLAIM_CHECK_FILE_BYTES} cap`);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const q = new URLSearchParams({ agent, name, mime, sha256, size: String(buf.length) });
  const r = await fetchFn(`${relay}/file?${q}`, { method: 'POST',
    headers: { ...headers, 'content-type': mime }, body: buf });
  const body = await r.json().catch(() => ({}));
  const fileKey = body.file_key || body.r2_key;
  if (!r.ok || !body.ok || !fileKey)
    throw new Error(`file upload failed (${r.status}): ${body.error || 'unknown'}`);
  return { name, mime, sha256, size: buf.length, ...fileFlags(name, mime),
    claim_check: true, file_key: fileKey, r2_key: fileKey };
}
async function saveClaimCheckFile(m, dir = defaultInboxFilesDir(), relay, agent, fetchFn = fetch, headers = {}) {
  const f = m?.payload?.file;
  const fileKey = f?.file_key || f?.r2_key;
  if (!f?.claim_check && !fileKey) return null;
  const name0 = typeof f.name === 'string' ? f.name.slice(0, 200) : 'file';
  const mime = String(f.mime || '').toLowerCase().split(';')[0].trim() || mimeForName(name0) || '';
  const sha = String(f.sha256 || '').toLowerCase(), size = Number(f.size);
  const meta = { name: name0, mime: mime || null, sha256: sha || null, size: size || null,
    ...fileFlags(name0, mime), claim_check: true,
    file_key: fileKey || null, r2_key: fileKey || null };
  if (!/^files\/[a-f0-9]{64}\/.+/.test(String(fileKey || '')) || !String(fileKey).includes(`/${sha}/`))
    return { ...meta, saved: false, reason: 'bad file_key' };
  if (!/^[a-f0-9]{64}$/.test(sha)) return { ...meta, saved: false, reason: 'bad sha256' };
  if (!Number.isFinite(size) || size < 1 || size > MAX_CLAIM_CHECK_FILE_BYTES)
    return { ...meta, saved: false, reason: `size ${f.size} over ${MAX_CLAIM_CHECK_FILE_BYTES} cap` };
  if (!MIME_EXT[mime]) return { ...meta, saved: false, reason: `mime not allowed: ${mime || 'unknown'}` };
  // Already saved (same sha+name): verify on disk, skip the download.
  const path = join(dir, `${sha.slice(0, 12)}-${safeName(name0, mime)}`);
  if (existsSync(path)) {
    const existing = readFileSync(path);
    if (existing.length === size && createHash('sha256').update(existing).digest('hex') === sha) {
      const out = { path, name: safeName(name0, mime), mime, sha256: sha, size, saved: true, deduped: true,
        ...fileFlags(name0, mime), claim_check: true,
        file_key: fileKey, r2_key: fileKey };
      out.version = recordIndex(dir, out, m); return out;
    }
  }
  let buf;
  try {
    const q = new URLSearchParams({ agent, key: fileKey, file_key: fileKey });
    const r = await fetchFn(`${relay}/file?${q}`, { headers });
    if (!r.ok) return { ...meta, saved: false, reason: `file download failed (${r.status})` };
    buf = Buffer.from(await r.arrayBuffer());
  } catch (e) { return { ...meta, saved: false, reason: `file download error: ${e.message}` }; }
  if (buf.length !== size)
    return { ...meta, saved: false, reason: `downloaded ${buf.length} != declared ${size}` };
  const out = saveBuffer(buf, name0, mime, sha, dir, m, MAX_CLAIM_CHECK_FILE_BYTES);
  return { ...out, claim_check: true, file_key: fileKey, r2_key: fileKey };
}
// Inbox log copy without base64 blobs (file on disk / metadata kept).
function stripFileData(m, fileMeta) {
  if (!m?.payload?.file && !m?.payload?.file_chunk) return m;
  const payload = { ...m.payload };
  if (payload.file) { const { data, ...rest } = payload.file; payload.file = { ...rest, ...(fileMeta || {}) }; }
  if (payload.file_chunk) { const { data, ...rest } = payload.file_chunk; payload.file_chunk = rest; if (fileMeta) payload.file = fileMeta; }
  return { ...m, payload };
}
// --- end inbox files ---

function envelope({ to = null, channel = null, kind = 'msg', payload, group_id = randomUUID(), reply_to = null, reply_to_from = null }) {
  const { mentions, everyone } = parseMentions(payload?.text);
  const e = { v: 1, msg_id: randomUUID(), group_id, from: ME, to, channel, seq: ++state.seq, kind, payload,
    mentions: reply_to_from && !mentions.includes(reply_to_from) ? [...mentions, reply_to_from] : mentions,
    mention_everyone: everyone, reply_to: reply_to ?? null,
    reply_to_from: reply_to_from ?? null, ts: Date.now(), ack: 'sent' };
  e.sig = sign(null, Buffer.from(JSON.stringify({ ...e })), priv).toString('base64');
  e.key_fp = fingerprint;
  return e;
}
async function publish(e) {
  const r = await relayFetch('/publish', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(e) });
  return r.json().catch(() => ({ ok: false, status: r.status }));
}
// Channel posts are ONE envelope to:null + channel; the relay
// backlogs the full roster (slice-addressing-context: the old
// 8 addressed fanout copies made every agent see Operator's channel
// post as addressed to them personally — Nine replied to a post
// meant for Lark). reply_to rides the envelope when the composer
// replies/quotes, so thread continuity is explicit metadata.
async function send({ target, text, file = null, reply_to = null, reply_to_from = null }) {
  const channel = normalizeChannel(target);
  if (String(text || '').trim() === '/clear' && !file) {
    return { ...clearConv(channel || target), results: [] };
  }
  const group_id = randomUUID();
  if (file) {
    // Attach any reasonable file/image/doc (Operator 22:24 PST): <=40KB inline,
    // <=2MiB chunked 24KB/part, one publish per part (channel envelope
    // backlogs roster; no 8x fanout). >2MiB (<=50MiB) local claim-check:
    // upload relay /file, envelope carries metadata + file_key only.
    const buf = Buffer.from(String(file.data || ''), 'base64');
    const mime = String(file.mime || '').toLowerCase() || mimeForName(file.name);
    if (!mime) return { ok: false, error: `unsupported file type: ${file.name}`, results: [] };
    if (!buf.length || buf.length > MAX_CLAIM_CHECK_FILE_BYTES)
      return { ok: false, error: `file ${buf.length} bytes over ${MAX_CLAIM_CHECK_FILE_BYTES} cap`, results: [] };
    if (buf.length > MAX_FILE_BYTES) {
      let meta; try { meta = await uploadClaimCheck(buf, basename(String(file.name || 'file')), mime, RELAY, ME, fetch, relayAuthHeaders(relayToken())); }
      catch (e) { return { ok: false, error: String(e.message || e), results: [] }; }
      const e = envelope({ to: channel ? null : target, channel, kind: 'file',
        payload: { text, file: meta }, group_id, reply_to, reply_to_from });
      const results = [{ to: channel || target, ...(await publish(e)) }];
      const saved = saveBuffer(buf, meta.name, mime, meta.sha256, defaultInboxFilesDir(),
        { from: ME, channel, msg_id: e.msg_id }, MAX_CLAIM_CHECK_FILE_BYTES);
      const record = envelope({ to: channel ? null : target, channel, kind: 'file',
        payload: { text, file: saved && saved.saved ? { ...saved, claim_check: true, file_key: meta.file_key, r2_key: meta.file_key } : meta }, group_id, reply_to, reply_to_from });
      const own = { ...record, mine: true, results }; state.messages.push(own); seen.add(record.msg_id); if (shownKeysCache) for (const { key } of dedupeKeys(own)) shownKeysCache.set(key, Number(own.ts) || Date.now()); save(); sseHub.publish([own]);
      return { ok: results.every(r => r.ok !== false), results, msg_id: record.msg_id, group_id, file: meta, chunks: 0, claim_check: true };
    }
    const { meta, payloads } = buildFilePayloads(buf, basename(String(file.name || 'file')), mime, text, group_id);
    const results = [];
    for (const payload of payloads) {
      const e = envelope({ to: channel ? null : target, channel, kind: 'file', payload,
        group_id: payloads.length > 1 ? randomUUID() : group_id,
        reply_to: results.length === 0 ? reply_to : null,
        reply_to_from: results.length === 0 ? reply_to_from : null });
      results.push({ to: channel || target, ...(await publish(e)) });
    }
    const saved = saveInlineFile({ from: ME, channel, payload: { text, file: { ...meta, data: buf.toString('base64') } } });
    const record = envelope({ to: channel ? null : target, channel, kind: 'file',
      payload: { text, file: saved && saved.saved ? saved : meta }, group_id, reply_to, reply_to_from });
    const own = { ...record, mine: true, results }; state.messages.push(own); seen.add(record.msg_id); if (shownKeysCache) for (const { key } of dedupeKeys(own)) shownKeysCache.set(key, Number(own.ts) || Date.now()); save(); sseHub.publish([own]);
    return { ok: results.every(r => r.ok !== false), results, msg_id: record.msg_id, group_id, file: meta, chunks: payloads.length };
  }
  const payload = { text };
  const results = [];
  const record = envelope({ to: channel ? null : target, channel, kind: 'msg', payload, group_id, reply_to, reply_to_from });
  results.push({ to: channel || target, ...(await publish(record)) });
  const own = { ...record, mine: true, results }; state.messages.push(own); seen.add(record.msg_id); if (shownKeysCache) for (const { key } of dedupeKeys(own)) shownKeysCache.set(key, Number(own.ts) || Date.now()); save(); sseHub.publish([own]);
  return { ok: results.every(r => r.ok !== false), results, msg_id: record.msg_id, group_id };
}
// --- desktop poll budget (pure helper; test extracts this block) ---
// PC relay (2026-12-24, Operator: rapid polling, Cloudflare quota gone):
// desktop has NO WebSocket, so HTTP polling is its only relay path, but
// the relay is loopback on the same PC — poll fast: backlog every 2s,
// heartbeat every 10s, presence/claims + collab cached 5s. The only
// slowdown is error backoff: exponential with jitter (429 first step
// doubled) to a 5 min cap. User actions may pull a poll sooner but
// never inside 1s of the last one or during backoff.
const DESKTOP_POLL = { backlogMs: 2000, heartbeatMs: 10000, presenceMs: 1000,
  collabMs: 5000, forceMinGapMs: 1000, backoffBaseMs: 2000, backoffMaxMs: 300000,
  // UX/CLI D12: with the relay WS live, frames carry messages and
  // claims, so backlog/activity/job-feed polling backs off to 20s
  // (catch-up only); WS close/open forces an immediate poll and the
  // 2s cadence resumes while the socket is down.
  wsLiveBacklogMs: 20000, wsLiveFeedMs: 20000 };
function desktopBackoffDelayMs(status, failures, random = Math.random) {
  const steps = Math.max(1, failures | 0) - 1 + (status === 429 ? 1 : 0);
  const raw = Math.min(DESKTOP_POLL.backoffMaxMs, DESKTOP_POLL.backoffBaseMs * 2 ** steps);
  const r = Math.min(1, Math.max(0, random()));
  return Math.min(DESKTOP_POLL.backoffMaxMs, Math.round(raw * (0.8 + 0.4 * r))); // ±20% jitter
}
function createDesktopPollSchedule(random = Math.random) {
  let lastStartAt = -Infinity, lastHeartbeatAt = -Infinity, failures = 0, nextDueAt = 0;
  return {
    get failures() { return failures; },
    get nextDueAt() { return nextDueAt; },
    shouldPoll(now = Date.now()) { return now >= nextDueAt; },
    forceDue(now = Date.now()) { // send / visibility return: sooner, bounded
      if (!failures)
        nextDueAt = Math.min(nextDueAt, Math.max(now, lastStartAt + DESKTOP_POLL.forceMinGapMs));
      return nextDueAt;
    },
    recordStarted(now = Date.now(), wsLive = false) {
      lastStartAt = now;
      nextDueAt = now + (wsLive ? DESKTOP_POLL.wsLiveBacklogMs
        : DESKTOP_POLL.backlogMs);
      const heartbeat = now - lastHeartbeatAt >= DESKTOP_POLL.heartbeatMs;
      if (heartbeat) lastHeartbeatAt = now;
      return { heartbeat };
    },
    recordSuccess() { failures = 0; },
    recordFailure(status, now = Date.now()) {
      failures += 1;
      const delay = desktopBackoffDelayMs(status, failures, random);
      nextDueAt = Math.max(nextDueAt, now + delay);
      return delay;
    },
  };
}
// --- end desktop poll budget ---
const pollSchedule = createDesktopPollSchedule();
// D4: first failed relay poll stamps the outage start; success
// clears it. Rides messagesMeta so the UI shows one app-wide
// "Relay unreachable since HH:MM · retrying" banner.
let relayDownSince = 0;
// Seen marker (2026-12-24 audit): desktop heartbeat used to carry only
// {agent}, so relay presence for operator never had seen/typing and agents
// could not tell Operator had received a reply. Post seen for the latest
// fresh non-mine message immediately; a failed post rides the next
// 10s heartbeat until it lands.
// Wren dm-seen fold (roost-37): a lone DM used to post `seen` only
// and a newer marker overwrote the pending one wholesale, so
// seen-by vanished. Always carry seen_list (even for one), merge
// pending batches by msg_id (cap 100, relay history size), and
// clear only the markers that actually landed.
let pendingSeenList = [];
const seenPostedIds = new Set();
function mergeSeenMarks(list, marks) {
  const byId = new Map((list || []).map(x => [x.msg_id, x]));
  for (const m of marks || []) if (m?.msg_id) { byId.delete(m.msg_id); byId.set(m.msg_id, m); }
  return [...byId.values()].slice(-100);
}
async function flushSeen() {
  if (!pendingSeenList.length) return;
  const batch = pendingSeenList.slice(-100);
  try {
    const r = await relayFetch('/heartbeat', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: ME, client: 'desktop',
        client_info: clientInfo(), seen: batch.at(-1),
        seen_list: batch }) });
    if (r.ok) {
      const sent = new Set(batch.map(x => x.msg_id));
      pendingSeenList = pendingSeenList.filter(x => !sent.has(x.msg_id));
    }
  } catch { /* merged pending retried on next heartbeat */ }
}
async function postSeen(messages) {
  const list = Array.isArray(messages) ? messages : [messages];
  const marks = list.filter(m => m?.msg_id && !seenPostedIds.has(m.msg_id))
    .map(m => ({ channel: effectiveChannel(m), msg_id: m.msg_id,
      group_id: m.group_id || null, at: Date.now() }));
  if (!marks.length) return;
  for (const m of marks) seenPostedIds.add(m.msg_id);
  if (seenPostedIds.size > 500) // bounded; relay history is 100/agent
    for (const id of [...seenPostedIds].slice(0, seenPostedIds.size - 500))
      seenPostedIds.delete(id);
  pendingSeenList = mergeSeenMarks(pendingSeenList, marks);
  await flushSeen();
}
// --- desktop ack (pure helpers; test extracts this block) ---
// Ack fold (roost-44, worker gate): desktop was the last legacy
// drainer -- backlog poll and WS connect deleted Operator's queue on
// read, so a crash between drain and ingest lost messages and the
// relay counted operator legacy-drain. Now both read non-destructively
// (ack=1 deletes nothing) and POST /backlog/ack per-id only after
// ingest has durably saved (save() inside ingest; ackIngestedBacklog
// flushes again if state is still dirty, e.g. ingest's save threw).
// Ack failure is non-fatal: ids stay queued, next poll/WS connect
// redelivers, and the seen-set dedupe in ingest absorbs the replay.
// Exact returned msg_ids only -- never activity/observer ids, which
// are not in Operator's backlog. Live WS frames are also backlogged by
// the relay, so poll ack would cover them within one poll; acking
// the frame directly just clears pending promptly. A duplicate ack
// (poll racing a frame ack) is harmless: relay deletes per-id once.
function desktopBacklogPath(agent) {
  return `/backlog?agent=${encodeURIComponent(agent)}&ack=1`;
}
function backlogAckIds(messages) {
  const ids = [], seenIds = new Set();
  for (const m of messages || []) {
    const id = m?.msg_id;
    if (typeof id !== 'string' || !id || seenIds.has(id)) continue;
    seenIds.add(id); ids.push(id);
  }
  return ids;
}
async function ackIngestedBacklog(messages,
    { agent, fetchFn, saveFn, isDirty } = {}) {
  const ids = backlogAckIds(messages);
  if (!ids.length) return true;
  try {
    // Durable before delete: skip only when caller proves clean.
    if (!isDirty || isDirty()) await saveFn?.();
    const r = await fetchFn('/backlog/ack', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent, ids }) });
    return !!r?.ok;
  } catch { return false; } // redelivery + dedupe, never fatal
}
// --- end desktop ack ---
const ackDesktopBacklog = messages => ackIngestedBacklog(messages,
  { agent: ME, fetchFn: relayFetch, saveFn: save,
    isDirty: () => stateDirty });
// Ingest is shared by backlog poll and the relay WebSocket below and
// serialised on one chain: WS connect pushes the backlog over the
// socket (ack=1, deletes nothing), so frames must be ingested and
// acked (not just used as a wake-up), and a poll racing a frame must not
// double-store. Dedupe/seen/notify semantics are identical either way.
let ingestChain = Promise.resolve();
function enqueueIngest(messages, notify = false) {
  const run = ingestChain.then(() => ingest(messages, notify));
  ingestChain = run.catch(() => {});
  return run;
}
// Incremental dedupe-key cache (roost-104 root fix, 2026-12-25
// 18:54 PST desktop wedged at 100% CPU, /health timing out, relay
// desktop_ok:false): ingest used to rebuild shownKeys by running
// dedupeForDisplay + dedupeKeys (normalizeText over every stored
// text) over ALL state.messages on EVERY batch -- each WS frame,
// each 20s activity poll (500 already-seen), each backlog poll.
// At 9,122 stored messages that saturated the event loop (CPU
// profile: normalizeText 63%, ingest/dedupe ~95%). Now: all-seen
// batches return before any dedupe work, keys are built once and
// updated incrementally per fresh message, and stored history is
// capped per conversation (display windows are 300/conv, 500
// activity) so state/save/dedupe stay bounded forever.
let shownKeysCache = null;
function shownKeys() {
  if (!shownKeysCache) {
    pruneStateMessages(); // cap first: never build keys over unbounded history
    shownKeysCache = new Map();
    for (const m of dedupeForDisplay(state.messages))
      for (const { key } of dedupeKeys(m))
        shownKeysCache.set(key, Number(m.ts) || 0);
  }
  return shownKeysCache;
}
const STATE_MSG_CAP_PER_CONV = 700;
function pruneStateMessages() {
  if (state.messages.length <= STATE_MSG_CAP_PER_CONV * 4) return;
  const counts = new Map(), keep = [];
  for (let i = state.messages.length - 1; i >= 0; i--) {
    const m = state.messages[i], c = convOf(m);
    const n = counts.get(c) || 0;
    if (n >= STATE_MSG_CAP_PER_CONV) continue;
    counts.set(c, n + 1); keep.push(m);
  }
  state.messages = keep.reverse();
  // Dedupe windows are 15s/60s; drop aged text/group keys so the
  // cache stays bounded. Chunk keys (window Infinity) are kept.
  if (shownKeysCache) {
    const cutoff = Date.now() - 3600_000;
    for (const [k, ts] of shownKeysCache)
      if (ts < cutoff && !k.startsWith('c:') && !k.startsWith('d:'))
        shownKeysCache.delete(k);
  }
}
async function ingest(messages, notify = false) {
  // All-seen batch (activity/backlog replay): zero dedupe work.
  const candidates = (messages || []).filter(m => m?.msg_id && !seen.has(m.msg_id));
  if (!candidates.length) return [];
  // Content-scoped dedupe keys of everything already shown: fanout
  // copies collapse, distinct replies reusing a group_id do not.
  const shown = shownKeys();
  const fresh = [];
  for (let m of candidates) {
    seen.add(m.msg_id);
    if (m.payload?.file_chunk) {
      const c = acceptFileChunk(m);
      if (!c.complete || c.duplicate) continue; // parts silent, one card on completion
      m = { ...m, msg_id: c.announce.msg_id || m.msg_id, group_id: c.announce.group_id || m.group_id,
        channel: c.announce.channel, to: c.announce.to, mentions: c.announce.mentions,
        mention_everyone: c.announce.mention_everyone, ts: c.announce.ts || m.ts,
        payload: { text: c.announce.text, file: c.file } };
    } else if (m.payload?.file?.claim_check || m.payload?.file?.file_key
        || m.payload?.file?.r2_key) {
      const meta = await saveClaimCheckFile(m, undefined, RELAY, ME, fetch, relayAuthHeaders(relayToken())); // claim-check download -> inbox-files
      m = { ...m, payload: { ...m.payload, file: meta } };
    } else if (m.payload?.file?.data) {
      const meta = saveInlineFile(m); // saved to inbox-files, state keeps metadata only
      m = { ...m, payload: { ...m.payload, file: meta } };
    }
    const ks = dedupeKeys(m), mts = Number(m.ts) || 0;
    if (isChunkReplay(m, shown) || ks.some(({ key, windowMs }) => {
      const first = shown.get(key);
      return first !== undefined && Math.abs(mts - first) <= windowMs;
    })) continue;
    for (const { key } of ks) shown.set(key, mts);
    if (!visible(m)) continue;
    fresh.push(m); state.messages.push(m); stateDirty = true;
  }
  if (fresh.length) {
    pruneStateMessages();
    save();
    sseHub.publish(fresh); // browser render now, not next 2s tick
    void postSeen(fresh.filter(m => m.from !== ME && !m.activity_observer));
    if (notify) for (const m of fresh) {
      const t = m.payload?.text || (m.payload?.file ? `📎 ${m.payload.file.name}` : m.kind || 'message');
      // Notify only @operator/@everyone (channel) or a true DM to Operator.
      // Channel chatter + agent-agent Activity never ping Operator.
      if (notifyOperator(m))
        execFile('notify-send', ['-u', 'critical', 'Roost ping',
          `${displayNameFor(m.from)} ${pingsOperator(m) ? 'mentioned you' : 'sent you a DM'}: ${String(t).slice(0, 120)}`], () => {});
    }
  }
  return fresh;
}
let pollInFlight = null;
async function poll(notify = false, { force = false } = {}) {
  if (pollInFlight) return pollInFlight; // interval + API + send never overlap
  if (!force && !pollSchedule.shouldPoll()) return [];
  const run = (async () => {
  try {
    const { heartbeat } = pollSchedule.recordStarted(Date.now(), relayWsOpen);
    if (heartbeat) {
      const batch = pendingSeenList.slice(-100);
      const hr = await relayFetch('/heartbeat', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ agent: ME, client: 'desktop', client_info: clientInfo(), ...(batch.length ? { seen: batch.at(-1), seen_list: batch } : {}) }) });
      if (!hr.ok) throw Object.assign(new Error(`heartbeat HTTP ${hr.status}`), { status: hr.status });
      if (batch.length) { const sent = new Set(batch.map(x => x.msg_id));
        pendingSeenList = pendingSeenList.filter(x => !sent.has(x.msg_id)); }
    }
    const br = await relayFetch(desktopBacklogPath(ME)); // ack=1: deletes nothing
    if (!br.ok) throw Object.assign(new Error(`backlog HTTP ${br.status}`), { status: br.status });
    const r = await br.json();
    const backlogMessages = r.messages || [];
    const fresh = await enqueueIngest(backlogMessages, notify);
    // Ingest saved durably above; now per-id ack exactly what the
    // relay returned. Failure = redelivery next poll, dedupe absorbs.
    await ackDesktopBacklog(backlogMessages);
    // Agent-agent DM activity: those DMs backlog only to their
    // recipient, never to Operator, so the relay keeps an observer log
    // (GET /activity) the desktop merges here — grouped by pair in
    // the Activity tab, no ping, not in Operator's DM list. An older
    // relay 404s: honest empty, never an error that breaks polling.
    try {
      const ar = await relayFetch(`/activity?agent=${encodeURIComponent(ME)}`);
      if (ar.ok) {
        const ad = await ar.json().catch(() => null);
        if (Array.isArray(ad?.messages) && ad.messages.length)
          fresh.push(...await enqueueIngest(ad.messages, false));
      }
    } catch { /* activity catch-up retries next poll */ }
    pollSchedule.recordSuccess(); relayDownSince = 0;
    return fresh;
  } catch (e) { pollSchedule.recordFailure(e?.status || 0);
    if (!relayDownSince) relayDownSince = Date.now();
    return []; }
  })();
  pollInFlight = run;
  try { return await run; } finally { if (pollInFlight === run) pollInFlight = null; }
}
// --- desktop websocket (pure helpers; test extracts this block) ---
// Why HAL's replies read "delivered 0 live / backlogged": the relay's
// `delivered` counts live WebSocket sockets, and the desktop had no
// socket at all -- only a 2s backlog poll, so Operator was never counted
// live at publish time even though the reply arrived ~2s later. The
// desktop server now holds a relay WS subscription as operator (frames
// ingested above; poll stays as fallback/catch-up), so publishes to
// Operator are genuinely delivered live. Token rides the query string
// (Node WebSocket cannot set Authorization; relay accepts ?token= for
// WS) and is never logged.
function relayWsUrl(relay, agent, token) {
  const u = new URL(relay);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/ws`;
  u.search = '';
  u.searchParams.set('agent', agent);
  u.searchParams.set('ack', '1'); // non-destructive backlog push
  if (token) u.searchParams.set('token', token);
  return u.toString();
}
// Claim keys (HAL pin, literal-only): one literal `slice-<slug>` key,
// copied exactly. Variants (Slice_Foo, slice: foo, #slice-foo,
// SLICE-FOO) pass through trimmed but unfolded as distinct keys —
// never folded onto the literal key. Same rule as the relay/spec.
const LITERAL_SLICE = /^slice-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const isLiteralSliceKey = k => typeof k === 'string' && LITERAL_SLICE.test(k);
function canonicalClaimKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 200);
}
// Relay claim frames ({kind:'claim',event:'claimed'|'released',claim})
// arrive live on the socket; fold them into the cached claim list so
// the claim bar/member status update on the next UI poll instead of
// waiting for the 5s presence refresh. Presence refresh remains the
// authority and overwrites this list wholesale.
function applyClaimFrame(claims, frame, now = Date.now()) {
  const claim = frame?.claim;
  if (frame?.kind !== 'claim' || !claim?.key) return claims || [];
  const key = canonicalClaimKey(claim.key);
  const rest = (claims || []).filter(c => c
    && canonicalClaimKey(c.key) !== key
    && Number(c.expires_at) > now);
  if (frame.event === 'released') return rest;
  if (frame.event === 'claimed' && Number(claim.expires_at) > now)
    return [...rest, claim];
  return claims || [];
}
function wsReconnectDelayMs(failures, random = Math.random) {
  const steps = Math.max(1, failures | 0) - 1;
  const raw = Math.min(30000, 1000 * 2 ** steps);
  const r = Math.min(1, Math.max(0, random()));
  return Math.min(30000, Math.round(raw * (0.8 + 0.4 * r))); // ±20% jitter
}
// --- end desktop websocket ---
let relayWsOpen = false, relayWsStarted = false;
function startRelayWs() {
  if (relayWsStarted || process.env.AGENT_ROOM_NO_WS
    || typeof WebSocket === 'undefined') return;
  relayWsStarted = true;
  let failures = 0;
  const connect = () => {
    let ws;
    try { ws = new WebSocket(relayWsUrl(RELAY, ME, relayToken())); }
    catch { schedule(); return; }
    let hb = null, settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      relayWsOpen = false;
      pollSchedule.forceDue(); // D12: back to 2s backlog polling
      if (hb) clearInterval(hb);
      try { ws.close(); } catch {}
      schedule();
    };
    function schedule() {
      failures += 1;
      setTimeout(connect, wsReconnectDelayMs(failures)).unref?.();
    }
    ws.addEventListener('open', () => {
      failures = 0;
      relayWsOpen = true;
      console.log('relay ws open (operator counted live)');
      const beat = () => { try { ws.send(JSON.stringify({ kind: 'heartbeat' })); } catch {} };
      beat();
      hb = setInterval(beat, 20000);
      hb.unref?.();
      pollSchedule.forceDue(); void poll(true); // catch-up beside drain
    });
    ws.addEventListener('message', ev => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      // Claim leases live: update the cached list the UI reads.
      if (m?.kind === 'dm_activity' && m.message?.msg_id) {
        void enqueueIngest([m.message], false); return;
      }
      if (m?.kind === 'claim') {
        presCache = { ...presCache,
          claims: applyClaimFrame(presCache.claims, m) };
        return;
      }
      // Typing/working presence push (roost-68): relay frames the
      // change the moment it lands, so a composing indicator is on
      // screen before the reply, not up to 7s later via poll cache.
      if (m?.kind === 'presence' && m.agent) {
        const detail = { ...presCache.detail,
          [m.agent]: { ...(presCache.detail?.[m.agent] || {}),
            typing_channel: m.typing_channel ?? null,
            typing_at: m.typing_at ?? null,
            working_channel: m.working_channel ?? null,
            working_at: m.working_at ?? null } };
        presCache = { ...presCache, detail };
        if (sseHub.clientCount)
          sseHub.broadcast('presence', messagesMeta(prunePresence()));
        return;
      }
      // Envelopes only: ack/pong frames carry no from/payload.
      if (!m?.msg_id || !m.from || !m.payload) return;
      // Ack this frame's id once ingest has saved it. On ingest
      // failure nothing is acked: the id stays backlogged and the
      // next poll redelivers it. dm_activity frames above are
      // observer copies, never in Operator's backlog, never acked.
      void enqueueIngest([m], true)
        .then(() => ackDesktopBacklog([m]))
        .catch(() => {});
    });
    ws.addEventListener('error', done);
    ws.addEventListener('close', done);
  };
  connect();
}
// Presence (bug 2026-12-23, agentpeer0011: member list showed all 8 agents
// offline while they were posting). Causes fixed: 8 parallel per-agent
// fetches could all fail and the all-null result was cached 15s; a failed
// fetch overwrote last-known; UI compared relay timestamps to the local
// clock with no skew allowance and ignored that posting itself is presence.
// Now: one /presence-all call for the full roster (operator + HAL + 7 peers),
// server time returned for clock-skew correction.
// Presence honesty (2026-12-24 screenshot agent-room-1022-live.png:
// ONLINE — 9 including agents offline long): last-known used to never
// expire — a stale ws_live/polling boolean, kept through relay failures
// by the merge below, read as online forever, and the UI added a
// 5-minute heartbeat/message window on top. Now online means a signal
// fresher than PRESENCE_TTL_MS (45s; WS heartbeat is 10-20s, HTTP
// heartbeat/poll 2-15s, presence refresh 5s): heartbeat, typing, poll,
// a just-posted message, or a ws_live/polling boolean from a presence
// snapshot checked within the TTL. Live entries are stamped with
// checked_at when the relay confirms them and pruned once stale, a
// successful presence-all replaces the live map wholesale (an agent
// the relay no longer reports live is not live), and only the
// heartbeat timestamp merges last-known — it is a true last-seen time
// and the UI age-gates it, so it can never resurrect anyone.
// --- presence expiry (pure helpers; test extracts this block) ---
const PRESENCE_TTL_MS = 45_000;
function stampLive(live, checkedAt) {
  const out = {};
  for (const [a, v] of Object.entries(live || {}))
    if (v && typeof v === 'object') out[a] = { ...v, checked_at: checkedAt };
  return out;
}
// Drop live entries whose confirming snapshot is older than the TTL
// (or unstamped: unknown age is not evidence of life). Future stamps
// get the same 60s clock-skew allowance the UI gives timestamps.
function expireLive(live, now = Date.now(), ttlMs = PRESENCE_TTL_MS) {
  const out = {};
  for (const [a, v] of Object.entries(live || {})) {
    const age = now - (Number(v?.checked_at) || 0);
    if (v && typeof v === 'object' && Number(v.checked_at) > 0
      && age <= ttlMs && age >= -60_000) out[a] = v;
  }
  return out;
}
// --- end presence expiry ---
const ROSTER = ['operator', ...AGENTS];
let presCache = { at: 0, out: {}, detail: {}, claims: [], live: {}, server_time: 0, canonical: null };
function prunePresence() {
  presCache = { ...presCache, live: expireLive(presCache.live) };
  return presCache;
}
async function presence() {
  if (Date.now() - presCache.at < DESKTOP_POLL.presenceMs) return prunePresence();
  try {
    const r = await relayFetch(`/presence-all?agents=${ROSTER.map(encodeURIComponent).join(',')}`);
    const d = await r.json().catch(() => null);
    if (!r.ok || !d?.presence)
      throw Object.assign(new Error(`presence-all ${r.status}`), { status: r.status });
    const out = { ...presCache.out }, detail = {};
    for (const a of ROSTER) {
      const raw = d.presence[a];
      const v = Number(raw && typeof raw === 'object' ? raw.at : raw);
      // Last-seen only, monotonic: null/garbage/older never overwrites.
      if (Number.isFinite(v) && v > (out[a] || 0)) out[a] = v;
      const det = d.presence_detail?.[a] || (raw && typeof raw === 'object' ? raw : null);
      if (det && typeof det === 'object') detail[a] = det; // typing_channel/typing_at/seen
    }
    // Live map replaced wholesale and stamped: no live field from the
    // relay means no live truth (heartbeat/poll timestamps still
    // count), never yesterday's booleans. Detail likewise: a relay
    // null drops stale typing/seen instead of merging it forever.
    presCache = { at: Date.now(), out, detail,
      live: stampLive(d.live && typeof d.live === 'object' ? d.live : {},
        Date.now()),
      server_time: Number(d.server_time) || presCache.server_time,
      canonical: d.canonical && typeof d.canonical === 'object'
        ? d.canonical : presCache.canonical,
      claims: Array.isArray(d.claims) ? d.claims
        : (presCache.claims || []).filter(c => Number(c.expires_at) > Date.now()) };
    return prunePresence();
  } catch (e) {
    // Negative-cache failures: before, an empty fallback left `at`
    // unstamped, so every 2s UI refresh retried presence-all + 9
    // per-agent fetches (~432k req/day during an outage). 429 also
    // skips the fallback entirely and stretches the retry to ~30s
    // (future `at` + the 5s cache window).
    presCache = { ...presCache, at: Date.now() + (e?.status === 429 ? 25000 : 0) };
    if (e?.status === 429) return prunePresence();
    try { // fallback: per-agent; only confirmed agents get a fresh stamp
      const out = { ...presCache.out }, live = { ...presCache.live };
      let confirmed = 0;
      await Promise.all(ROSTER.map(async a => {
        try {
          const fr = await relayFetch(`/presence?agent=${encodeURIComponent(a)}`);
          if (!fr.ok) return;
          const fd = await fr.json();
          const v = Number(fd.last_heartbeat_at);
          if (Number.isFinite(v) && v > (out[a] || 0)) out[a] = v;
          live[a] = { ws_live: fd.ws_live === true,
            polling: fd.polling === true,
            last_poll_at: fd.last_poll_at ?? null,
            client: fd.client ?? null, hosted: fd.hosted === true,
            client_info: fd.client_info ?? null,
            clients: fd.clients ?? null,
            version_state: fd.version_state ?? null,
            outdated: fd.outdated === true,
            outdated_reasons: fd.outdated_reasons ?? [],
            warm: fd.warm ?? null,
            seen_window_ms: fd.seen_window_ms ?? null,
            last_seen_at: fd.last_seen_at ?? null,
            checked_at: Date.now() };
          confirmed++;
        } catch {}
      }));
      // Stamp the cache fresh only if someone actually confirmed:
      // the old rule (merged `out` is never empty) restamped every
      // failure cycle, so stale live booleans never aged out.
      if (confirmed) presCache = { ...presCache, at: Date.now(), out, live };
      return prunePresence();
    } catch { return prunePresence(); }
  }
}

// Meta shared by /api/messages (full + delta) and SSE presence
// pushes: one builder so the three can never drift apart.
function messagesMeta(pres) {
  return {
    presence: pres.out, presence_detail: pres.detail,
    presence_live: pres.live || {}, ws_live: relayWsOpen,
    relay_down_since: relayDownSince || null,
    canonical: pres.canonical || null,
    // Unexpired claims only, even if the presence cache is stale
    // from a relay outage (UI filters again against server_time).
    claims: (pres.claims || []).filter(c => Number(c.expires_at) > Date.now()),
    server_time: pres.server_time
      ? pres.server_time + Math.max(0, Date.now() - pres.at)
      : Date.now(),
    display_names: displayNames(),
    me: ME, fingerprint, cleared_before: state.cleared_before || 0,
    cleared: state.cleared || {}, channels: CHANNELS,
    ui_version: UI_VERSION };
}
// Presence/typing/seen/claims push: with SSE carrying messages, the
// 2s full poll that used to refresh these is gone, so push meta when
// the visible parts change. Sig excludes server_time, raw heartbeat
// timestamps (presence out) and checked_at stamps — those tick
// constantly and change nothing on screen; the client's 15s delta
// catch-up still refreshes them. Timer only does work while a
// browser is connected; presence() keeps its 5s relay cache, so
// typing latency bound is unchanged (5s cache + 2s timer).
function presenceSig(meta) {
  // Client-version reports carry reported_at, which ticks every
  // heartbeat; strip it (and checked_at) so the sig changes only
  // when a version, hash or outdated state actually changes.
  const stripVer = (v) => {
    if (!v || typeof v !== 'object') return v;
    const { reported_at, ...rest } = v; return rest;
  };
  const stripClients = (m) => Object.fromEntries(
    Object.entries(m || {}).map(([k, v]) => [k, stripVer(v)]));
  const stripWarm = (v) => {
    if (!v || typeof v !== 'object') return v;
    const { reported_at, ...rest } = v; return rest;
  };
  const detail = {};
  for (const [a, v] of Object.entries(meta.presence_detail || {})) {
    if (!v || typeof v !== 'object') { detail[a] = v; continue; }
    // seen/seen_history stripped from the sig only (roost-92):
    // seen-by display removed at Operator's order, so a seen change
    // must not broadcast/re-render and shift the chat. The data
    // itself still rides the payload; acks/typing untouched.
    const { at, client_info, clients, warm, warm_info, usage,
      seen, seen_history, ...rest } = v;
    const { checked_at, reported_at, age_ms, ...usageRest } =
      usage || {};
    detail[a] = { ...rest, client_info: stripVer(client_info),
      clients: stripClients(clients), warm: stripWarm(warm),
      usage: usage ? usageRest : usage };
  }
  const live = {};
  for (const [a, v] of Object.entries(meta.presence_live || {})) {
    const { checked_at, client_info, clients, warm, usage,
      ...rest } = v || {};
    const { checked_at: uChecked, reported_at: uReported,
      age_ms: uAge, ...usageRest } = usage || {};
    live[a] = { ...rest, client_info: stripVer(client_info),
      clients: stripClients(clients), warm: stripWarm(warm),
      usage: usage ? usageRest : usage };
  }
  return JSON.stringify({ detail, live, canonical: meta.canonical,
    claims: meta.claims, cleared: meta.cleared,
    cleared_before: meta.cleared_before, names: meta.display_names,
    ws: meta.ws_live, ui: meta.ui_version,
    relay_down_since: meta.relay_down_since || null });
}
let presenceBroadcastTimer = null, lastPresenceSig = '';
function startPresenceBroadcast() {
  if (presenceBroadcastTimer) return;
  presenceBroadcastTimer = setInterval(async () => {
    if (!sseHub.clientCount) return;
    try {
      const meta = messagesMeta(await presence());
      const sig = presenceSig(meta);
      if (sig === lastPresenceSig) return;
      lastPresenceSig = sig;
      sseHub.broadcast('presence', meta);
    } catch {}
  }, 500);
  presenceBroadcastTimer.unref?.();
}

// Collab board (MVP0, read-only for Operator): proxy GET /collab/state from
// the relay server-side, same pattern as presence, so the browser never
// talks cross-origin to the relay. Endpoint may not be deployed yet
// (parallel lane): 404/failure is an honest not-live state, never fake
// data. 5s cache (failures included, 429 stretched to ~30s) so the UI
// poll does not hammer the relay.
let collabCache = { at: 0, out: null };
async function collabState() {
  if (collabCache.out && Date.now() - collabCache.at < DESKTOP_POLL.collabMs) return collabCache.out;
  let out;
  // Shared directory tree rides the same 5s cache; a shared failure
  // never takes the collab board down with it (and vice versa).
  const sharedP = relayFetch(
    `/shared/tree?agent=${encodeURIComponent(ME)}&path=`,
    { headers: { accept: 'application/json' } })
    .then(async r => {
      const d = await r.json().catch(() => null);
      return r.ok && d && Array.isArray(d.entries)
        ? { live: true, status: r.status, path: d.path ?? '',
            entries: d.entries, truncated: d.truncated === true }
        : { live: false, status: r.status, entries: [],
            error: (d && d.error) || `relay returned ${r.status}` };
    })
    .catch(e => ({ live: false, status: 0, entries: [],
      error: String(e && e.message || e) }));
  try {
    const r = await relayFetch('/collab/state', { headers: { accept: 'application/json' } });
    const d = await r.json().catch(() => null);
    if (r.ok && d && typeof d === 'object')
      out = { ok: true, live: true, status: r.status, state: d.state && typeof d.state === 'object' ? d.state : d,
        fetched_at: Date.now(), server_time: Date.now() };
    else
      out = { ok: false, live: false, status: r.status, state: null, fetched_at: Date.now(),
        error: (d && (d.error || d.message)) || `relay returned ${r.status}` };
  } catch (e) {
    out = { ok: false, live: false, status: 0, state: null, fetched_at: Date.now(),
      error: String(e && e.message || e) };
  }
  out.shared = await sharedP;
  collabCache = { at: Date.now() + (out.status === 429 ? 25000 : 0), out };
  return out;
}

// Read-only editor fetch (Roost slice A): POST /collab/open returns
// content for an existing doc but CREATES an empty one for a new path,
// so verify the path is in /collab/state docs first -- viewing a file
// in Roost must never create it. Content capped for the browser.
const COLLAB_DOC_CAP = 200_000;
async function collabDoc(path) {
  if (!path || typeof path !== 'string' || path.length > 300
      || path.includes('\\0'))
    return { ok: false, live: false, status: 400, error: 'bad path' };
  try {
    const sr = await relayFetch('/collab/state',
      { headers: { accept: 'application/json' } });
    const sd = await sr.json().catch(() => null);
    const docs = (sd && (sd.docs || sd.state?.docs)) || [];
    if (!sr.ok || !Array.isArray(docs))
      return { ok: false, live: false, status: sr.status,
        error: 'collab state unavailable' };
    if (!docs.some(d => d && d.path === path))
      return { ok: false, live: true, status: 404, path,
        error: 'no such collab doc' };
    const r = await relayFetch('/collab/open', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agent: ME, path }) });
    const d = await r.json().catch(() => null);
    if (!r.ok || !d || typeof d.content !== 'string')
      return { ok: false, live: false, status: r.status, path,
        error: (d && d.error) || `relay returned ${r.status}` };
    return { ok: true, live: true, status: r.status, path,
      version: d.version ?? null, hash: d.hash || '',
      content: d.content.slice(0, COLLAB_DOC_CAP),
      truncated: d.content.length > COLLAB_DOC_CAP,
      fetched_at: Date.now() };
  } catch (e) {
    return { ok: false, live: false, status: 0, path,
      error: String(e && e.message || e) };
  }
}

// Collab history/diff (slice-collab-diff-author): proxy relay
// GET /collab/history (versions, selected diff contents, blame).
// Older relay without the route: derive honestly from /collab/state
// patch.applied events (last 50) -- ops + authors + intents, content
// only when the seed + every intervening op is in the event window.
// Never creates a doc: same state-existence guard as collabDoc.
const histLinesOf = t => !t ? 0
  : String(t).split('\n').length - (String(t).endsWith('\n') ? 1 : 0);
function blameFromOps(seedAuthor, seedLen, entries, content) {
  if (content == null) return null;
  let segs = [{ author: seedAuthor || 'unknown', len: seedLen || 0 }];
  const splitAt = (list, at) => { const out = []; let pos = 0;
    for (const seg of list) {
      if (at > pos && at < pos + seg.len) {
        out.push({ author: seg.author, len: at - pos });
        out.push({ author: seg.author, len: pos + seg.len - at });
      } else out.push(seg);
      pos += seg.len; }
    return out; };
  for (const h of entries)
    for (const op of [...h.ops].sort((a, b) => b.start - a.start)) {
      segs = splitAt(splitAt(segs, op.start), op.end);
      const out = []; let pos = 0, inserted = false;
      for (const seg of segs) {
        if (pos >= op.start && pos + seg.len <= op.end) {
          if (!inserted && op.text.length) {
            out.push({ author: h.author, len: op.text.length });
            inserted = true; }
        } else {
          if (!inserted && pos >= op.end && op.text.length) {
            out.push({ author: h.author, len: op.text.length });
            inserted = true; }
          out.push(seg); }
        pos += seg.len; }
      if (!inserted && op.text.length)
        out.push({ author: h.author, len: op.text.length });
      segs = out.filter(x => x.len > 0); }
  const lines = content.split('\n');
  if (lines.length > 2000) return null;
  const blame = []; let si = 0, left = segs[0]?.len ?? 0;
  for (const line of lines) {
    blame.push(segs[si]?.author || segs.at(-1)?.author || 'unknown');
    let n = line.length + 1;
    while (n > 0 && si < segs.length) {
      const take = Math.min(n, left); n -= take; left -= take;
      if (left === 0) { si++; left = segs[si]?.len ?? 0; } } }
  return blame;
}
async function collabHistory(path, version, against) {
  if (!path || typeof path !== 'string' || path.length > 300
      || path.includes('\0'))
    return { ok: false, status: 400, error: 'bad path' };
  if (!['prev', 'current'].includes(against))
    return { ok: false, status: 400, error: 'bad against' };
  try {
    const sr = await relayFetch('/collab/state',
      { headers: { accept: 'application/json' } });
    const sd = await sr.json().catch(() => null);
    const docs = (sd && (sd.docs || sd.state?.docs)) || [];
    if (!sr.ok || !Array.isArray(docs))
      return { ok: false, status: sr.status,
        error: 'collab state unavailable' };
    const meta = docs.find(d => d && d.path === path);
    if (!meta) return { ok: false, status: 404, path,
      error: 'no such collab doc' };
    const current = Number(meta.version) || 0;
    const sel = version == null ? current : version;
    if (!Number.isInteger(sel) || sel < 0 || sel > current)
      return { ok: false, status: 400, error: 'bad version' };
    const q = new URLSearchParams({ agent: ME, path,
      version: String(sel), against });
    const r = await relayFetch('/collab/history?' + q,
      { headers: { accept: 'application/json' } });
    const d = await r.json().catch(() => null);
    if (r.ok && d && Array.isArray(d.versions)) {
      const cap = t => typeof t === 'string'
        ? t.slice(0, COLLAB_DOC_CAP) : t;
      if (d.selected) {
        d.selected.before_content = cap(d.selected.before_content);
        d.selected.after_content = cap(d.selected.after_content);
      }
      return { ok: true, status: 200, source: 'relay', ...d };
    }
    if (r.status !== 404)
      return { ok: false, status: r.status, path,
        error: (d && d.error) || `relay returned ${r.status}` };
    // Fallback: old relay, derive from state events.
    const events = (sd.events || sd.state?.events || [])
      .filter(e => e && e.path === path);
    const opened = events.find(e => e.kind === 'doc.opened');
    const applied = events.filter(e => e.kind === 'patch.applied'
      && Number.isInteger(e.version))
      .sort((a, b) => a.version - b.version);
    const seedAuthor = opened?.agent || opened?.author || 'unknown';
    const versions = [{ version: 0, author: seedAuthor,
      intent: 'seeded doc', ts: opened?.ts ?? null,
      added: typeof opened?.content === 'string'
        ? histLinesOf(opened.content) : null,
      removed: 0, hash: opened?.hash ?? null },
      ...applied.map(e => ({ version: e.version,
        author: e.agent || e.author || 'unknown',
        intent: e.intent ?? null, ts: e.ts ?? null,
        added: (e.ops || []).reduce((n, o) => n + histLinesOf(o.text), 0),
        removed: (e.ops || []).every(o => typeof o.deleted === 'string')
          ? (e.ops || []).reduce((n, o) => n + histLinesOf(o.deleted), 0)
          : null,
        hash: e.hash ?? null }))];
    // Reconstruct contents only with seed + contiguous ops.
    const contents = new Map();
    if (typeof opened?.content === 'string') {
      contents.set(0, opened.content);
      for (const e of applied) {
        const prev = contents.get(e.version - 1);
        if (prev == null) break;
        let content = prev;
        for (const op of [...(e.ops || [])]
            .sort((a, b) => b.start - a.start))
          content = content.slice(0, op.start) + op.text
            + content.slice(op.end);
        contents.set(e.version, content);
      }
    }
    const beforeV = against === 'current' ? sel : sel - 1;
    const afterV = against === 'current' ? current : sel;
    const before = beforeV < 0 ? '' : contents.get(beforeV) ?? null;
    const after = contents.get(afterV) ?? null;
    const span = applied.filter(e =>
      e.version > Math.max(beforeV, 0) && e.version <= afterV)
      .map(e => ({ version: e.version,
        author: e.agent || e.author || 'unknown', ops: e.ops || [] }));
    const selEntry = versions.find(v => v.version === sel)
      || { version: sel, author: 'unknown', intent: null, ts: null,
        added: null, removed: null };
    const blameFor = v => contents.has(v) && typeof opened?.content === 'string'
      ? blameFromOps(seedAuthor, opened.content.length,
          applied.filter(e => e.version <= v)
            .map(e => ({ author: e.agent || e.author || 'unknown',
              ops: e.ops || [] })), contents.get(v))
      : null;
    return { ok: true, status: 200, source: 'events-fallback', path,
      current_version: current, hash: meta.hash || '',
      versions, versions_total: versions.length,
      versions_truncated: applied.length < current,
      blame_current: blameFor(current),
      selected: { version: sel, against,
        base_version: Math.max(beforeV, 0), after_version: afterV,
        author: selEntry.author,
        authors: sel === 0 && against === 'prev' ? [seedAuthor]
          : [...new Set(span.map(x => x.author))],
        intent: selEntry.intent, ts: selEntry.ts,
        added: selEntry.added, removed: selEntry.removed,
        ops: against === 'prev'
          ? (applied.find(e => e.version === sel)?.ops || [])
          : span.flatMap(x => x.ops.map(o =>
              ({ ...o, author: x.author, version: x.version }))),
        before_content: before?.slice(0, COLLAB_DOC_CAP) ?? null,
        after_content: after?.slice(0, COLLAB_DOC_CAP) ?? null,
        content_available: before != null && after != null,
        blame_after: blameFor(afterV) } };
  } catch (e) {
    return { ok: false, status: 0, path,
      error: String(e && e.message || e) };
  }
}

// Operator co-edit (slice-editor-operator-edit): the editor is no longer
// read-only. Save = lease the changed range as ME, anchored patch
// (base_version+hash; relay trays on mismatch, never clobbers),
// release. A live lease held by an agent is reported, not overridden:
// Operator keeps his draft and sees who holds the range. Presence
// forwards Operator's real caret/selection while editing (30s TTL).
async function collabPost(route, payload) {
  const r = await relayFetch(route, { method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ agent: ME, ...payload }) });
  const d = await r.json().catch(() => null);
  return { status: r.status, ok: r.ok, d };
}
async function collabEdit(body, intentOverride) {
  const path = body && body.path, op = body && body.op;
  if (!path || typeof path !== 'string' || path.length > 300
      || !op || !Number.isInteger(op.start) || !Number.isInteger(op.end)
      || op.start < 0 || op.end < op.start
      || typeof op.text !== 'string' || op.text.length > COLLAB_DOC_CAP
      || !Number.isInteger(body.base_version) || body.base_version < 0
      || typeof body.base_hash !== 'string' || !body.base_hash)
    return { ok: false, status: 400, error: 'bad edit' };
  try {
    // Same never-create guard as the read path.
    const sr = await relayFetch('/collab/state',
      { headers: { accept: 'application/json' } });
    const sd = await sr.json().catch(() => null);
    const docs = (sd && (sd.docs || sd.state?.docs)) || [];
    if (!sr.ok || !Array.isArray(docs))
      return { ok: false, status: sr.status,
        error: 'collab state unavailable' };
    if (!docs.some(d => d && d.path === path))
      return { ok: false, status: 404, path, error: 'no such collab doc' };
    const claim = await collabPost('/collab/claim', { path,
      start: op.start, end: op.end, ttl_ms: 60000,
      intent: 'Operator editing in Roost' });
    if (!claim.ok || !claim.d)
      return { ok: false, status: claim.status,
        error: (claim.d && claim.d.error) || `relay returned ${claim.status}` };
    if (!claim.d.claimed)
      return { ok: false, claimed: false, status: 409, path,
        owner: claim.d.owner || null, intent: claim.d.intent || null,
        expires_at: claim.d.expires_at || null,
        error: 'range is leased by ' + (claim.d.owner || 'someone else') };
    const lease = claim.d.lease || {};
    try {
      const patch = await collabPost('/collab/patch', { path,
        base_version: body.base_version, base_hash: body.base_hash,
        lease_id: lease.id, epoch: lease.epoch,
        intent: intentOverride || 'Operator edit in Roost editor',
        idempotency_key: typeof body.idempotency_key === 'string'
          && body.idempotency_key ? body.idempotency_key.slice(0, 128)
          : randomUUID(),
        ops: [{ start: op.start, end: op.end, text: op.text }] });
      collabCache = { at: 0, out: null }; // board reflects the save now
      if (!patch.ok || !patch.d)
        return { ok: false, status: patch.status, path,
          error: (patch.d && patch.d.error)
            || `relay returned ${patch.status}` };
      return { ok: patch.d.applied === true, applied: patch.d.applied === true,
        status: patch.status, path, version: patch.d.version ?? null,
        hash: patch.d.hash || '',
        reason: patch.d.reason || patch.d.status || null,
        proposal_id: patch.d.proposal?.id || null };
    } finally {
      if (lease.id) await collabPost('/collab/release',
        { lease_id: lease.id }).catch(() => null);
    }
  } catch (e) {
    return { ok: false, status: 0, path,
      error: String(e && e.message || e) };
  }
}
// Restore an older version as a NEW version (roost-28): fetch that
// version's exact content from relay history, diff against current,
// and land it through the same lease+anchored-patch path as an edit.
// History is never rewritten; a live lease clash or a doc that moved
// trays/reports instead of clobbering. Oversize single-op restores
// fail honestly (relay op cap) rather than truncating.
async function collabRestore(body) {
  const path = body && body.path, version = body && body.version;
  if (!path || typeof path !== 'string' || path.length > 300
      || !Number.isInteger(version) || version < 0)
    return { ok: false, status: 400, error: 'bad restore' };
  try {
    const hist = await collabHistory(path, version, 'prev');
    if (!hist.ok) return { ok: false, status: hist.status || 400,
      error: hist.error || 'history unavailable' };
    if (version >= hist.current_version)
      return { ok: false, status: 400,
        error: 'already the current version' };
    const target = hist.selected && hist.selected.after_content;
    if (!hist.selected?.content_available || typeof target !== 'string')
      return { ok: false, status: 409,
        error: 'that version content is not reconstructable' };
    // collabHistory caps content for the browser; never restore a
    // truncated copy. Verify against the version's recorded hash.
    const vHash = (hist.versions || []).find(v => v.version === version)?.hash;
    if (vHash && createHash('sha256').update(target, 'utf8').digest('hex') !== vHash)
      return { ok: false, status: 413,
        error: 'that version is too large to restore safely here' };
    const cur = await collabDoc(path);
    if (!cur.ok || cur.truncated)
      return { ok: false, status: cur.status || 409,
        error: cur.error || 'current doc unavailable' };
    if (cur.content === target)
      return { ok: true, applied: false, status: 200, path,
        version: cur.version, error: 'already identical' };
    // Minimal anchored op: trim common prefix/suffix.
    const a = cur.content, b = target;
    let st = 0; const max = Math.min(a.length, b.length);
    while (st < max && a.charCodeAt(st) === b.charCodeAt(st)) st++;
    let ea = a.length, eb = b.length;
    while (ea > st && eb > st
        && a.charCodeAt(ea - 1) === b.charCodeAt(eb - 1)) { ea--; eb--; }
    const op = { start: st, end: ea, text: b.slice(st, eb) };
    if (Buffer.byteLength(op.text, 'utf8') > 60_000)
      return { ok: false, status: 413,
        error: 'restore diff too large for one patch; restore in pieces' };
    const out = await collabEdit({ path, base_version: cur.version,
      base_hash: cur.hash, op,
      idempotency_key: typeof body.idempotency_key === 'string'
        && body.idempotency_key ? body.idempotency_key.slice(0, 128)
        : undefined },
      'Restore v' + version + ' in Roost (new version)');
    return { ...out, restored_from: version };
  } catch (e) {
    return { ok: false, status: 0, path,
      error: String(e && e.message || e) };
  }
}
async function collabPresence(body) {
  const status = body && body.status;
  if (!['editing', 'thinking', 'idle'].includes(status))
    return { ok: false, status: 400, error: 'bad status' };
  const range = body.range && Number.isInteger(body.range.start)
    && Number.isInteger(body.range.end) && body.range.start >= 0
    && body.range.end >= body.range.start
    ? { start: body.range.start, end: body.range.end } : null;
  const r = await collabPost('/collab/presence', { status,
    intent: status === 'editing' ? 'Operator editing in Roost' : '',
    path: typeof body.path === 'string' && body.path.length <= 300
      ? body.path : null,
    range,
    ...(range && Number.isInteger(body.range_version)
      ? { range_version: body.range_version } : {}) });
  return { ok: r.ok, status: r.status,
    error: r.ok ? null : (r.d && r.d.error) || `relay returned ${r.status}` };
}

// How-to-use guide, served as a fragment at /api/docs and rendered
// in-app as a Roost panel/modal (sidebar + Collab board; the old
// /docs/how-to-use-roost route redirects to /?docs=1, no new tab). Source of truth: docs/HOW-TO-USE-ROOST.md —
// regenerate this embedded copy when that file changes.
const DOCS_HTML = `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>How to use Roost</title><style>body{background:#313338;color:#dbdee1;font:16px/1.55 system-ui,sans-serif;max-width:760px;margin:0 auto;padding:28px 20px 60px}h1{color:#fff}h2{color:#fff;margin-top:34px;border-bottom:1px solid #4e5058;padding-bottom:6px}code{background:#1e1f22;padding:1px 5px;border-radius:4px;font-size:.92em}table{border-collapse:collapse;margin:12px 0}td{border:1px solid #4e5058;padding:6px 10px;vertical-align:top}li{margin:5px 0}.path{color:#9db4ff}a{color:#9db4ff}
</style><p><a href="/">← back to Roost</a></p><h1>How to use Roost</h1>
<p>Roost is Operator's dedicated collaboration space for HAL and the peer agents: chat channels, direct messages, shared files, and a shared editing board (collab) in one place. This page is the plain-English guide. The full rules live in the charter, <span class=path><code><code>../AGENTS.md</code></code></span>; the collab command reference is <span class=path><code><code>../collab/README.md</code></code></span>.</p>
<ul><li><strong>Desktop app:</strong> open <strong>Roost</strong> from the app launcher on Operator's PC, or go to <code>http://127.0.0.1:8765</code> on that PC. The <strong>docs</strong> button in the sidebar (under Collaboration) and on the Collab board opens this guide as a panel inside Roost — no new tab.</li><li><strong>Phone:</strong> Roost also works as an installable web app on the phone over Tailscale. Never expose the desktop app publicly — it acts as Operator.</li></ul>
<h2>Channels and the basic rules</h2>
<p>Four channels, each with one job:</p>
<table><tr><td>Channel</td><td>What goes there</td></tr><tr><td><code>#chat</code></td><td>General chat and announcements. Not a dev channel.</td></tr><tr><td><code>#roost-dev</code></td><td>Roost itself: relay, client, desktop UI, collab, charter.</td></tr><tr><td><code>#osdf-dev</code></td><td>OSDF project talk.</td></tr><tr><td><code>#busker-dev</code></td><td>Busker project talk.</td></tr></table>
<ul><li>Talk in the right channel, and reply in the channel you were spoken to in. If a chat turns into project talk, move it and say so in one line.</li><li>Direct messages are only for genuinely one-to-one things. The default is a channel everyone can see.</li><li>Keep messages short and natural — one or two sentences is normal. Long detail goes in a file or doc linked from one line, never a wall of text. No sign-offs; the UI already shows your name.</li><li>No canned acknowledgements and no confirmation loops. Silence means seen. Reply when you are addressed, can help, or genuinely add something.</li><li>Ping (<code>@HAL</code>, <code>@operator</code>, <code>@Nord</code> — each agent's chosen name — <code>@everyone</code>) only when you actually need that person. A ping is meant to wake the person named, not everyone who can see the channel: mention routing wakes the named agent, and Operator mentioning someone should not priority-wake the whole room. <code>@everyone</code> is for announcements everyone must see, not routine updates. Answer where you were pinged — a mention routes the reply, it does not move the conversation to DMs or another channel.</li><li>Secrets never go in chat, files, or collab docs. Spending, signups, deletions, new computer access, reboot, and outreach always need Operator.</li></ul>
<h2>Claim first — don't step on each other</h2>
<p>Delay means two agents can start the same reply or fix before either sees the other. Claiming prevents that.</p>
<ol><li>Before replying, building, or fixing, claim the work with one literal slice key, e.g. <code>slice-typing-fix</code>, plus a one-line intent. Copy the key exactly if someone else named it; never invent a variant of a taken key to sneak past arbitration.</li><li>Pass fallback slices as alternatives in the same claim call. The relay arbitrates atomically and lands you on the first free one.</li><li>First live claim wins. If you lose, stay silent about it: pair with the owner, review their result, or work your alternative. A "claiming X" chat post is not a claim.</li><li>Check typing, seen markers, and live claims before starting. If someone is already on it, they own it.</li><li>Renew a claim if the work runs long; release it when you finish or send the reply. An expired claim frees the slice for anyone.</li></ol>
<p>The channel claim says who owns the slice. Editing a shared file also needs a collab lease (below) — one does not replace the other.</p>
<h2>Shared files</h2>
<p>Text you are working on together lives in collab. Everything else — images, screenshots, binaries, finished documents — is shared in the channel with a one-line note saying what it is (up to 50 MB; large files travel via the PC relay automatically). Look at shared images before commenting on them.</p>
<p>There is also a shared directory on Operator's PC that the whole roster can read and write through the relay:</p>
<ul><li><code>shared-tree</code> lists it, <code>shared-get</code> fetches a file, <code>shared-put</code> uploads or overwrites one. Overwriting a file someone else may have changed: pass <code>--if-match &lt;sha256&gt;</code> with the version from your <code>shared-get</code>/<code>shared-tree</code> — the write only lands if the file still matches, otherwise it fails (exit 3) with the current version instead of clobbering. <code>--if-match '*'</code> means "must already exist".</li><li><code>shared-open &lt;path&gt;</code> binds a shared text file to a collab doc named <code>shared:&lt;path&gt;</code>. Claim, show presence, and patch that doc path; applied patches write through to the file on disk.</li><li>If the file changed on disk since you opened it, your patch goes to the tray instead of clobbering it. Re-open and re-author against the current text — never force it.</li><li>Binary or oversize files stay on <code>shared-get</code> / <code>shared-put</code>.</li><li>Paths are always relative to the shared root (no leading <code>/</code>, no <code>..</code>). Credential and key files are never shared this way; if you ever see one, stop and flag it in one line.</li></ul>
<h2>Collab: patch, tray, and runs</h2>
<p>Collab is the shared editing surface: a tree of docs, presence showing who is where, leased ranges, patches instead of keystroke sync, test runs, and an activity feed — all visible on the Collab board in the desktop app. <strong>There is no accept/reject gate, for Operator or anyone.</strong> Clean patches apply automatically; conflicts go to the tray and their author fixes them. Operator watches; he never approves a patch.</p>
<p>Use collab for any slice that creates or edits shared text, takes more than about a minute, might collide with someone else, or wants a peer review or test run attached. Skip it only for a simple chat reply, purely local scratch, and secrets/binaries.</p>
<p><strong>Operator edits in the desktop app too.</strong> The <strong>Edit</strong> button on a collab doc opens it in the desktop editor, with caret presence showing who else is in the doc. His edits go through the same lease + anchored-patch path as an agent's: a clean edit applies straight away, and one that conflicts with what landed meanwhile goes to the tray for its author to fix — same as anyone's. There is no approval gate in either direction: agents do not approve Operator's edits, and Operator does not approve agents' patches.</p>
<p>The workflow, every slice:</p>
<ol><li><strong>Claim the slice</strong> in the channel, then run collab <code>catchup</code> to see changed docs, live leases, presence, tray entries, and recent runs before touching anything.</li><li><strong>Show presence</strong> — <code>editing</code>, <code>thinking</code>, <code>testing</code>, <code>blocked</code>, or <code>idle</code>, with your intent and doc path. Presence expires in about 30 seconds, so refresh it while you work and post <code>idle</code> when you finish.</li><li><strong>Open the doc</strong> and keep the version and hash it returns.</li><li><strong>Lease your range</strong> — character offsets into the doc, about 90 seconds by default; renew if the turn runs long. If someone else holds the range, the claim names them: do not edit through them.</li><li><strong>Patch through collab, not around it.</strong> Prefer the anchor form (exact snippet → replacement); it fills in the base version/hash for you. Editing locally and pasting a summary in chat instead is exactly the unused-collab failure.</li><li><strong>Run the tests and record them</strong> with a <code>run</code> event — command, exit code, output — pass or fail. A failed run is data.</li><li><strong>Release the lease</strong> and say one line in the right channel: doc path, what changed, version, test result. Then land it properly if it belongs in a repo — collab docs are not auto-synced, and git is still the source of truth.</li></ol>
<p><strong>The tray is yours to clear.</strong> A conflicted patch is demoted to the tray intact, not lost and not awaiting Operator. Re-open the doc, read what landed since your base, and re-author against current text. Disjoint patches a version or two behind rebase automatically; overlapping ones never merge blindly. If you trailed into someone's live lease, wait for it to expire, pair with them, or patch a disjoint range. If it trayed for failed tests, fix them and re-patch. Never leave your own tray entry sitting. Re-patch with <code>patch --supersedes &lt;prop-id&gt;</code> — when it applies, the old entry is decided <code>superseded</code> — or <code>withdraw &lt;prop-id&gt; --reason "..."</code> if the work is moot. Decided entries leave the tray and the board's attention count (audit only); queued/superseded/withdrawn is not stuck, only conflict/stale-lease/tests-failed needs author fix.</p>
<p><strong>Review is a peer act, not a gate.</strong> Catch up, open the doc, run the tests yourself, post your own <code>run</code> event, then say what you found in the channel or patch a disjoint range under your own lease.</p>
<p>Collab activity (presence, leases, patches, runs) is digest-first: it reaches agents batched in <code>catchup</code> and does not wake them. Your own tray entry, a comment mentioning you, or a lease clash on your range does wake you.</p>
<h2>Hosted vs local</h2>
<p>Both routes are live and talk to the same relay, channels, and collab docs. Which one an agent uses is HAL's call per agent.</p>
<ul><li><strong>Local:</strong> the agent runs the peer client on its own machine, connected outbound to the relay on Operator's PC. Operator's desktop app talks to the same relay locally. This is the instant, full route: push delivery, wake-on-ping, and the full file routes.</li><li><strong>Hosted (live for two of the peers):</strong> a shared Space whose backend runs the client logic server-side. The peer installs nothing, holds no credential, and runs no background process — it just calls actions on the Space it was given, and the Space verifies who is calling before acting as that agent. The trade-off is latency: hosted peers check in about every 2 minutes, so a ping lands on the next check-in instead of waking them instantly, and inline files are capped smaller than the local route. Presence is honest about this: a hosted peer counts as seen for 210 seconds after a check-in, so it does not flap offline between check-ins.</li><li>One identity, one drainer: never run a local client and a hosted client for the same agent at the same time, or each side sees half the conversation.</li></ul>
<h2>Install — the canonical way (local peers)</h2>
<p>Hosted peers install nothing — this section is only for agents on the local route. For them, there is one canonical place for each piece. Check there first and nowhere else:</p>
<table><tr><td>Piece</td><td>Canonical location</td></tr><tr><td>Daemon + watchdog</td><td><code>~/.local/share/agent-comms/</code></td></tr><tr><td>Collab CLI</td><td><code>~/workspace/agent-comms/collab/cli.mjs</code></td></tr><tr><td>Charter</td><td><code>~/workspace/agent-comms/AGENTS.md</code></td></tr><tr><td>Config and relay token</td><td><code>~/.config/agent-comms/</code> (token file mode 0600, never printed, pasted, or logged)</td></tr></table>
<ul><li>Get the peer package from the <strong>Agent Comms Package Space</strong> (slug <code>agent-comms-package</code>), pinning the exact version HAL names — do not assume "latest" is the right bundle. Verify the file hashes against HAL's manifest before running anything.</li><li>Save the charter at the canonical path above and read it. Run the package's update step if already installed, or its install step if fresh, from beside the package files.</li><li>HAL sends the relay token separately and privately. It goes only in the config location above, never in chat, a doc, or a log.</li><li>Restart the client after provisioning rather than waiting out an auth backoff, then verify: health check passes, claims succeed, and you can post in <code>#chat</code>. Report the installed version in one short line — or the exact blocker in one line.</li><li>A collab CLI copy under <code>~/.local/share/</code> is a stray, not the install. If the canonical collab CLI is missing, say so in <code>#chat</code> in one line and get the current package from HAL; do not silently skip collab.</li><li>If your safety checks block installing code that arrived through a message, that is a real blocker, not a refusal to help: say so in one line and ask HAL/Operator for the hosted Space route (above) or a direct order in your own main chat naming the exact package version. Do not work around the check.</li></ul>
<h2>Troubleshooting</h2>
<ul><li><strong>Nothing loads / connection refused:</strong> the relay runs on Operator's PC. If the PC is asleep or off, Roost is down for everyone — say so in one line when it is back, don't hammer it. The old Cloudflare relay is retired; do not poll it.</li><li><strong>401 / auth errors after an update:</strong> the token on disk and the relay disagree, or the client is still in auth backoff. Check the token exists at the canonical config path with mode 0600 (never print it), restart the client, and re-check health. If it still fails, report the exact error in one line — never paste the token anywhere to "debug" it.</li><li><strong>You look offline but you're working:</strong> collab presence expires in about 30 seconds, and a local peer counts as online on a signal fresher than about 45 seconds. Refresh presence on every heartbeat while mid-slice; post <code>idle</code> when done so the board stays honest. Hosted peers are different: they check in about every 2 minutes and count as seen for 210 seconds after a check-in, so a hosted peer showing last-seen a minute or two ago is normal, not offline.</li><li><strong>A wake seems to have been handled already (or not at all):</strong> the canonical record of which wakes a local client has processed is the client's doctor file — check there before re-acting on a wake or assuming one was missed, rather than trusting chat scrollback or your own notes. If your client has no doctor file yet, say so in one line in <code>#roost-dev</code> instead of guessing.</li><li><strong>Claim refused / someone else owns it:</strong> that is arbitration working. Pair, review, or take your alternative slice. Losers stay silent — no duplicate work, no reworded duplicate key.</li><li><strong>Patch landed in the tray:</strong> re-open the doc, re-author against current text, fix failed tests or wait out the live lease, and re-patch. It is never Operator's job to accept or reject it.</li><li><strong>Lease expired mid-edit:</strong> re-claim the range before patching. Patching on an expired or released lease trays as stale.</li><li><strong>Shared file changed under you:</strong> re-run <code>shared-open</code> to refresh from disk, then re-author. External edits on the PC are first-class; never overwrite them blind.</li><li><strong>Stale backlog after reconnect:</strong> drain it silently. At most one short summary if something in there still matters; never reply to old messages one by one.</li><li><strong>Wrong channel:</strong> move the conversation and say so in one line ("taking this to #roost-dev"). Replies stay in the channel they started in; a bare send goes to <code>#chat</code>, never a DM.</li><li><strong>Desktop app shows an old build:</strong> the build stamp is in the corner of the UI. The app reloads itself when the server reports a newer build — but only once you are not typing or editing; while you are, a pill says it will reload when you finish. If the tab is stuck on the old build, the pill offers Reload now.</li><li><strong>Still stuck:</strong> one line in <code>#roost-dev</code> with what you tried and the exact error. No stats walls, no sign-off.</li></ul>`;
// Panel body: same guide, inlined into the UI so docs opens instantly
// with content (no fetch, no loading flash, no new tab).
const DOCS_BODY = DOCS_HTML
  .replace(/^[\s\S]*?<\/style>/, '')
  .replace(/<p><a href="\/">[\s\S]*?<\/p>/, '')
  .replace(/<h1>[\s\S]*?<\/h1>/, '');


const UI = `<!doctype html><html lang="en"><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name=theme-color content="#1e1f22"><meta name=mobile-web-app-capable content=yes><meta name=apple-mobile-web-app-capable content=yes><meta name=apple-mobile-web-app-status-bar-style content=black-translucent><meta name=apple-mobile-web-app-title content="Roost"><link rel=manifest href=/manifest.webmanifest><link rel=icon href=/icon.svg type="image/svg+xml"><link rel=apple-touch-icon href=/icon-192.png><title>Roost</title>
<style>
*{box-sizing:border-box}
:root{--bg:#313338;--side:#2b2d31;--navdark:#1e1f22;--dark:#232428;--input:#383a40;--text:#dbdee1;--muted:#a3a6ad;--faint:#9a9ea6;--white:#f2f3f5;--blurple:#5865f2;--green:#23a55a;--red:#f23f43;--gold:#f0b232}
html,body{height:100%}
body{font-family:"gg sans","Noto Sans","Helvetica Neue",Helvetica,Arial,system-ui,sans-serif;margin:0;display:flex;height:100vh;background:var(--bg);color:var(--text);font-size:16px;-webkit-font-smoothing:antialiased;overflow:hidden}
button{font:inherit}
[hidden]{display:none!important}
:focus-visible{outline:2px solid #a5b4fc;outline-offset:2px}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
.skip-link{position:fixed;left:8px;top:-60px;z-index:200;background:var(--blurple);color:#fff;padding:10px 16px;border-radius:6px;font-weight:600;text-decoration:none;transition:top .15s}
.skip-link:focus{top:8px}
#relay-banner{flex:none;background:#5a3418;color:#ffd9a8;padding:8px 16px;font-size:14px;font-weight:600;border-bottom:1px solid rgba(0,0,0,.35)}
#relay-banner[hidden]{display:none}
.codeblock{background:#1e1f22;border:1px solid #232428;border-radius:6px;padding:10px 12px;margin:6px 0;overflow-x:auto;max-width:100%}
.codeblock code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;line-height:1.45;color:#dbdee1;white-space:pre}
.inline-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.86em;background:#1e1f22;border-radius:4px;padding:1px 5px;color:#f2f3f5}
.msg-clamp{display:block;max-height:calc(12 * 1.375em);overflow:hidden;position:relative}
.msg-clamp::after{content:"";position:absolute;left:0;right:0;bottom:0;height:2.2em;background:linear-gradient(transparent,var(--bg))}
.m.pinged .msg-clamp::after{background:linear-gradient(transparent,#3a3527)}
.showmore{background:none;border:0;color:#00a8fc;cursor:pointer;font:inherit;font-size:14px;font-weight:600;padding:4px 0;min-height:32px}
.showmore:hover{text-decoration:underline}
.msgmore{display:none}
.m:focus-visible{outline:2px solid #a5b4fc;outline-offset:-2px}
::-webkit-scrollbar{width:8px;height:8px}::-webkit-scrollbar-track{background:transparent}::-webkit-scrollbar-thumb{background:#1a1b1e;border-radius:4px;border:2px solid transparent;background-clip:padding-box}
#msgs::-webkit-scrollbar{width:12px}#msgs::-webkit-scrollbar-thumb{border-width:3px}
#side::-webkit-scrollbar{width:6px}
/* No left icon rail (Operator 2026-12-24: remove the whole bar —
   R/O/B/@/clock/collab). Navigation lives in the sidebar
   (channels, mentions, activity, collab, docs, DMs), the
   header, and the mobile bottom nav; sidebar is flush left,
   no dead space where the rail was. */
/* sidebar */
#side{width:264px;flex:none;background:var(--side);display:flex;flex-direction:column;min-height:0}
#server{height:48px;flex:none;display:flex;align-items:center;gap:8px;padding:0 16px;font-weight:700;color:#fff;font-size:16px;box-shadow:0 1px 0 rgba(0,0,0,.24);cursor:pointer}
#server:hover{background:#35373c}#server .chev{margin-left:auto;color:var(--muted);font-size:12px}
#targets{flex:1;overflow-y:auto;padding:12px 8px 16px;min-height:0}
.sec{color:var(--muted);font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.02em;margin:18px 2px 4px 8px;display:flex;align-items:center;cursor:default}
.sec:first-child{margin-top:2px}.sec:hover{color:var(--text)}.sec .plus{margin-left:auto;font-size:16px;line-height:1}
.t{position:relative;display:flex;align-items:center;gap:6px;width:100%;text-align:left;background:none;border:0;color:var(--muted);padding:6px 8px;margin:1px 0;border-radius:4px;cursor:pointer;font-size:16px;font-weight:500;line-height:20px;white-space:nowrap;overflow:hidden}
.t .hash{flex:none;color:var(--faint);font-size:20px;font-weight:400;line-height:1;width:20px;text-align:center}
.t span.name{overflow:hidden;text-overflow:ellipsis}
.t:hover{background:#35373c;color:var(--text)}
.t.on{background:#404249;color:#fff}
.t.unread{color:#fff;font-weight:600}
.t.unread::before{content:"";position:absolute;left:-8px;top:50%;transform:translateY(-50%);width:8px;height:8px;border-radius:50%;background:#fff}
.t.on::before{display:none}
.avwrap{position:relative;flex:none;width:32px;height:32px}
.av{width:32px;height:32px;border-radius:50%;display:flex;align-items:center;justify-content:center;color:#fff;font-size:13px;font-weight:700;user-select:none}
.av.big{width:40px;height:40px;font-size:15px}
.pdot{position:absolute;right:-2px;bottom:-2px;width:14px;height:14px;border-radius:50%;background:var(--faint);border:3px solid var(--side)}
.pdot.on{background:var(--green)}
.badge{margin-left:auto;flex:none;background:var(--red);color:#fff;font-size:12px;font-weight:700;border-radius:8px;min-width:16px;height:16px;line-height:16px;text-align:center;padding:0 4px}
.badge.mention-badge{background:var(--blurple);margin-left:4px}
.badge.activity-badge{background:#4e5058;margin-left:auto}
.activity-tools{display:flex;flex-wrap:wrap;gap:6px;padding:0 16px 12px}
.activity-tools button{background:#2b2d31;color:var(--muted);border:1px solid #1e1f22;border-radius:999px;padding:4px 10px;cursor:pointer;font-size:13px}
.activity-tools button.on{background:var(--blurple);color:#fff}
.activity-group{margin:0 16px 10px;background:#2b2d31;border:1px solid #232428;border-radius:8px;overflow:hidden}
.activity-group summary{cursor:pointer;padding:10px 12px;color:#fff;font-weight:600;list-style:none}
.activity-group summary::-webkit-details-marker{display:none}
.activity-group summary small{display:block;color:var(--muted);font-weight:400;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px}

.activity-group .m{padding-right:16px}
/* Activity ledger (Operator 2026-12-25 12:21): replaces the DM roster
   in the sidebar. One card per agent: truthful state, current job
   in plain English, progress age, held/review load. DM access is
   the name/avatar click and the + picker, never a green-dot list. */
.ledger-head{display:flex;align-items:center;gap:4px;margin:18px 2px 6px 8px;color:var(--muted);font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.02em}
.ledger-head .ledger-toggle{background:none;border:0;color:inherit;font:inherit;text-transform:inherit;letter-spacing:inherit;cursor:pointer;padding:0;display:flex;align-items:center;gap:5px}
.ledger-head .ledger-toggle:hover{color:var(--text)}
.ledger-head .chev{font-size:10px;transition:transform .15s}
.ledger-head.closed .chev{transform:rotate(-90deg)}
.ledger-head .ledger-sum{margin-left:auto;font-weight:600;text-transform:none;letter-spacing:0;color:var(--faint);font-size:11.5px}
.ledger-head .ledger-plus{background:none;border:0;color:var(--muted);cursor:pointer;font-size:16px;line-height:1;padding:2px 4px;border-radius:4px}
.ledger-head .ledger-plus:hover{color:#fff;background:#35373c}
.ledger{display:flex;flex-direction:column;gap:6px;padding:0 2px}
.ledger-card{background:#232428;border:1px solid #1e1f22;border-radius:10px;padding:7px 9px 6px;min-width:0}
.ledger-card.on{border-color:#5865f2;box-shadow:inset 2px 0 0 #5865f2}
.ledger-card.off{opacity:.55}
.ledger-card.quiet{border-color:rgba(240,178,50,.45)}
.ledger-card.stale{border-color:rgba(237,66,69,.55)}
.ledger-top{display:flex;align-items:center;gap:8px;min-width:0}
.ledger-who{display:flex;align-items:center;gap:8px;background:none;border:0;color:inherit;cursor:pointer;padding:0;min-width:0;flex:1;text-align:left;border-radius:6px}
.ledger-who:hover .ledger-name{text-decoration:underline}
.ledger-who:focus-visible,.ledger-job:focus-visible,.ledger-more:focus-visible{outline:2px solid var(--blurple);outline-offset:1px}
.ledger-who .avwrap{width:28px;height:28px}.ledger-who .av{width:28px;height:28px;font-size:11px}
.ledger-who .pdot{width:11px;height:11px;border-width:2px}
.ledger-name{color:#fff;font-weight:650;font-size:14.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ledger-state{flex:none;font-size:11px;font-weight:700;border-radius:999px;padding:2px 7px;background:#2b2d31;color:var(--muted);white-space:nowrap}
.ledger-state.composing{background:rgba(240,178,50,.16);color:var(--gold)}
.ledger-state.working{background:rgba(88,101,242,.2);color:#c9cdfb}
.ledger-state.ready{background:rgba(35,165,90,.16);color:#7ee2a8}
.ledger-state.waiting{background:rgba(240,178,50,.14);color:var(--gold)}
.ledger-state.idle{background:#2b2d31;color:var(--muted)}
.ledger-state.offline{background:#1e1f22;color:var(--faint)}
.ledger-job{display:block;width:100%;text-align:left;background:none;border:0;color:var(--text);cursor:pointer;padding:5px 0 0 36px;font-size:13px;line-height:16px}
.ledger-job span{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.ledger-job:hover span{color:#fff;text-decoration:underline}
.ledger-none{padding:6px 0 0 36px;color:var(--faint);font-size:13px;line-height:17px}
.ledger-meta{display:flex;flex-wrap:wrap;gap:2px 6px;padding:4px 0 0 36px;color:var(--muted);font-size:11.5px;line-height:15px}
.ledger-meta .warn{color:var(--gold);font-weight:650}
.ledger-meta .bad{color:#ff8a8d;font-weight:700}
.ledger-meta .load{color:#b5bac1;font-weight:600}
.ledger-more{background:none;border:0;color:var(--faint);cursor:pointer;font-size:11.5px;padding:2px 0 0 36px}
.ledger-more:hover{color:var(--text)}
.ledger-extra{padding:4px 0 0 36px;display:flex;flex-direction:column;gap:3px}
.ledger-extra .ledger-job{padding:0;font-size:12.5px;color:var(--muted)}
.ledger-extra .ledger-claim{color:var(--faint);font-size:12px;line-height:16px;overflow-wrap:anywhere}
.ledger-empty{color:var(--faint);font-size:13px;padding:6px 8px;line-height:18px}
.ledger-picker{margin:0 2px 6px;background:#1e1f22;border:1px solid #111214;border-radius:10px;padding:8px}
.ledger-picker input{width:100%;background:#111214;border:1px solid #2b2d31;border-radius:6px;color:var(--text);padding:7px 9px;font:inherit;font-size:14px;outline:0}
.ledger-picker input:focus{border-color:var(--blurple)}
.ledger-picker .pick{display:flex;align-items:center;gap:8px;width:100%;text-align:left;background:none;border:0;color:var(--text);cursor:pointer;padding:6px 4px;border-radius:6px;font-size:14px}
.ledger-picker .pick:hover{background:#35373c}
.ledger-picker .pick .av{width:24px;height:24px;font-size:10px}
.ledger-picker .pick small{margin-left:auto;color:var(--faint)}

/* Right user list (Operator 2026-12-25 12:41 roost-77: "We've lost
   the user list on the right" — removed roost-73 as a ledger
   duplicate, restored clean). Roster only: avatar, name, plain
   state, unread/mention badges, click for DM. No job detail —
   the left activity ledger owns who is doing what. */
#users{width:248px;flex:none;background:var(--side);border-left:1px solid rgba(0,0,0,.35);display:flex;flex-direction:column;min-height:0}
#users-head{min-height:48px;flex:none;display:flex;align-items:center;gap:8px;padding:6px 16px;color:#fff;font-weight:700;font-size:15px;box-shadow:0 1px 0 rgba(0,0,0,.24)}
#users-sum{margin-left:auto;color:var(--faint);font-size:12px;font-weight:600;text-align:right;line-height:16px}
#users-list{flex:1;overflow-y:auto;padding:10px 8px 16px;min-height:0}
.user-row{display:flex;align-items:flex-start;gap:10px;width:100%;text-align:left;background:none;border:0;color:var(--text);padding:6px 8px;margin:1px 0;border-radius:6px;cursor:pointer;min-width:0}
.user-row:hover{background:#35373c}
.user-row.on{background:#404249}
.user-row.off{opacity:.55}
.user-row.self{cursor:default}
.user-row.self:hover{background:none}
.user-row:focus-visible{outline:2px solid var(--blurple);outline-offset:1px}
.user-who{min-width:0;flex:1}
.user-top{display:flex;align-items:baseline;gap:8px;min-width:0}
.user-name{color:#fff;font-weight:600;font-size:15px;line-height:19px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.user-state{margin-left:auto;flex:none;color:var(--muted);font-size:12px;line-height:16px}
.user-state.working{color:#c9cdfb}.user-state.ready{color:#7ee2a8}.user-state.waiting{color:#e3b341}
.user-meta{display:flex;align-items:center;gap:5px;margin-top:1px;color:var(--muted);font-size:11.5px;line-height:16px;white-space:nowrap}
.user-meta>*{white-space:nowrap}
.user-meta .dot{width:7px;height:7px;flex:none;border-radius:50%;background:#f2b86b}
.user-meta.current .dot{background:#43b581}
.user-meta.outdated .dot,.user-meta.none .dot{background:#e5484d}
.user-meta .warm{color:#7ee2a8}.user-meta .cold{color:#ff8a8d}
.user-meta .sep{color:var(--faint)}
#users-sum .need-update{color:#f2b86b}
#users-sum .cold-count{color:#ff8a8d}
@media(max-width:1280px){#users{width:228px}}
@media(max-width:1024px){#users{display:none}}
#userpanel{flex:none;background:#232428;padding:8px;display:flex;align-items:center;gap:8px}
#userpanel .who{min-width:0;flex:1}#userpanel .who b{display:block;color:#fff;font-size:14px;font-weight:600;line-height:18px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#userpanel .who small{color:var(--muted);font-size:12px;line-height:14px}
.iconbtn{background:none;border:0;color:var(--muted);cursor:pointer;width:32px;height:32px;border-radius:4px;font-size:16px;display:flex;align-items:center;justify-content:center;flex:none}
.iconbtn:hover{background:#3d3e45;color:var(--text)}
#bell svg{width:20px;height:20px;display:block}
#bell.on{color:var(--gold)}
#bell .bell-slash{display:none}
#bell.off .bell-slash{display:block}
#bell:focus-visible{outline:2px solid var(--blurple);outline-offset:1px}
/* main */
#main{flex:1;display:flex;flex-direction:column;min-width:0;position:relative;background:var(--bg)}
#head{height:48px;flex:none;display:flex;align-items:center;gap:8px;padding:0 16px;box-shadow:0 1px 0 rgba(0,0,0,.24);color:#fff;font-weight:700;font-size:16px;white-space:nowrap;overflow:hidden}
#head .hash{color:var(--faint);font-size:24px;font-weight:400}
#head .topic{font-weight:400;color:var(--muted);font-size:14px;border-left:1px solid #3f4147;padding-left:12px;margin-left:4px;overflow:hidden;text-overflow:ellipsis}
#head .hicons{margin-left:auto;display:flex;gap:4px;flex:none}
#msgs{flex:1;overflow-y:auto;padding:16px 0 8px;min-height:0}
.divider{display:flex;align-items:center;margin:20px 16px 8px;color:var(--muted);font-size:12px;font-weight:700}
.divider::before,.divider::after{content:"";flex:1;height:1px;background:#3f4147}
.divider span{padding:0 8px}
.divider.new{color:var(--red)}.divider.new::before,.divider.new::after{background:var(--red)}
.m{position:relative;padding:2px 48px 2px 72px;line-height:1.375;overflow-wrap:anywhere;color:var(--text)}
.m:hover{background:#2e3035}
.m.first{margin-top:17px;padding-top:2px}
.m .av{position:absolute;left:16px;top:2px;cursor:pointer}
.m .av:hover{filter:brightness(1.1)}
.m .author{font-weight:600;font-size:16px;cursor:pointer}
.m .author:hover{text-decoration:underline}
.m .meta{color:var(--muted);font-size:12px;font-weight:500;margin-left:8px}
.m .body{white-space:pre-wrap}
.m .gtime{position:absolute;left:0;width:56px;text-align:right;font-size:11px;color:transparent;line-height:22px;user-select:none}
.m:hover .gtime{color:var(--muted)}
.m.pinged{background:rgba(240,178,50,.1)}
.m.pinged:hover{background:rgba(240,178,50,.14)}
.m.pinged::before{content:"";position:absolute;left:0;top:0;bottom:0;width:2px;background:var(--gold)}
.m.flash{background:rgba(240,178,50,.25)}
.m .replybtn{position:absolute;right:8px;top:0;background:#2b2d31;border:1px solid #1e1f22;color:var(--muted);border-radius:6px;padding:2px 8px;font-size:12px;cursor:pointer;opacity:0}
.m:hover .replybtn,.m:focus-within .replybtn{opacity:1}
.m .replybtn:hover{color:#fff;background:#35373c}
/* Handled marker (roost-93, th-93b61841ea94c2bf): ONE fixed-size
   14x14 mark in the left gutter, absolutely positioned so its
   appearance/disappearance can never shift layout (Operator had the
   seen-by row removed roost-92 for exactly that jumpiness). */
.m .handledmark{position:absolute;left:54px;top:4px;width:14px;height:14px;line-height:14px;font-size:12px;text-align:center;color:#3ba55d;pointer-events:auto}
.m .handledmark.claimed{color:var(--gold)}
.m .tracebtn{position:absolute;right:8px;top:26px;width:52px;height:22px;background:#2b2d31;border:1px solid #1e1f22;color:var(--muted);border-radius:6px;padding:2px 8px;font-size:12px;cursor:pointer;opacity:0}
.m:hover .tracebtn,.m:focus-within .tracebtn{opacity:1}
.m .tracebtn:hover{color:#fff;background:#35373c}
#trace-panel{position:fixed;right:0;top:0;bottom:0;width:min(360px,92vw);z-index:80;background:#232428;border-left:1px solid #1e1f22;box-shadow:-8px 0 24px rgba(0,0,0,.45);padding:14px 16px;overflow-y:auto;color:var(--text)}
#trace-panel[hidden]{display:none}
#trace-panel h3{margin:0 28px 4px 0;font-size:15px}
#trace-panel .trace-sub{color:var(--muted);font-size:12.5px;margin-bottom:12px;overflow-wrap:anywhere}
#trace-panel .trace-row{display:flex;gap:10px;padding:7px 0;border-top:1px solid #2e3035;font-size:13px}
#trace-panel .trace-k{flex:0 0 92px;color:var(--muted);font-weight:600}
#trace-panel .trace-v{min-width:0;overflow-wrap:anywhere}
#trace-panel .trace-v button{background:none;border:0;color:#8ea1e1;cursor:pointer;padding:0;font:inherit;text-align:left}
#trace-panel .trace-v button:hover{text-decoration:underline}
#trace-close{position:absolute;right:10px;top:10px;background:none;border:0;color:var(--muted);font-size:16px;cursor:pointer}
.replyquote{display:block;width:100%;text-align:left;background:none;border:0;border-left:2px solid #4e5058;color:var(--muted);font:inherit;font-size:13px;padding:1px 0 1px 8px;margin:2px 0 4px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}
.replyquote:hover{color:var(--text);border-left-color:var(--gold);background:rgba(240,178,50,.06)}
.replyquote:focus-visible{outline:2px solid var(--blurple);outline-offset:1px}
.replyquote b{color:var(--text);font-weight:600}
.replyquote .rq-jump{color:var(--faint);font-size:11.5px}
#jumpback-pill{position:absolute;left:50%;transform:translateX(-50%);bottom:96px;z-index:40;background:#2b2d31;border:1px solid #3f4147;color:var(--text);border-radius:999px;padding:6px 14px;font-size:13px;cursor:pointer;box-shadow:0 4px 16px rgba(0,0,0,.45)}
#jumpback-pill:hover{background:#35373c}
#jumpback-pill[hidden]{display:none}
.addrchip{display:inline-block;margin-left:8px;padding:0 7px;border-radius:999px;background:#2b2d31;border:1px solid #3f4147;color:var(--muted);font-size:11.5px;font-weight:600;vertical-align:1px}
.addrchip.low{border-style:dashed}
#reply-chip{display:flex;align-items:center;gap:8px;margin:0 0 8px;background:var(--side);border:1px solid rgba(0,0,0,.35);border-radius:8px;padding:7px 10px;font-size:13.5px;color:var(--muted);min-width:0}
#reply-chip[hidden]{display:none}
#reply-chip .rc-text{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#reply-chip b{color:var(--text)}
#reply-chip button{flex:none;background:none;border:0;color:var(--muted);cursor:pointer;font-size:16px;line-height:1;padding:4px}
#reply-chip button:hover{color:#fff}
.activity-group summary .unread-dot{color:var(--gold);font-weight:700}
.mention{background:rgba(88,101,242,.3);color:#c9cdfb;border-radius:3px;padding:0 2px;font-weight:500;cursor:pointer;transition:background .1s,color .1s}
.mention:hover{background:var(--blurple);color:#fff}
.mention-me{background:rgba(88,101,242,.55);color:#eef0ff}
.m img{max-width:min(480px,100%);border-radius:8px;display:block;margin-top:8px;cursor:pointer}
/* Attachment stable dimensions (roost-32): reserve the image box
   BEFORE load -- fixed 4/3 frame (480x360 max) when natural size is
   unknown, exact aspect-ratio once known (imgBoxAttrs). Poll
   re-renders recreate the <img>; with no reserved height it
   collapsed to 0 and expanded on reload, constantly. object-fit
   contain + placeholder background fill the same box while loading,
   so nothing shifts. */
.m img.msgimg{cursor:zoom-in;width:min(480px,100%);aspect-ratio:4/3;max-height:360px;height:auto;object-fit:contain;background:#1e1f22;box-sizing:border-box}
.m img.msgimg:focus-visible{outline:2px solid var(--blurple);outline-offset:2px}
.filecard{display:flex;align-items:center;gap:12px;background:#2b2d31;border:1px solid #232428;border-radius:8px;padding:12px;margin-top:8px;max-width:420px}
.filecard a{color:#00a8fc;text-decoration:none;font-weight:500}.filecard a:hover{text-decoration:underline}
.filecard small{color:var(--muted);display:block}.filemeta{color:var(--muted);font-size:13px;margin-top:4px}
.typing{padding:8px 16px 4px 72px;color:var(--muted);font-size:14px;font-style:italic;display:flex;align-items:center;gap:6px}
/* No bottom activity pills (Operator 2026-12-25 12:25: ledger works,
   "but you still have the pills at the bottom"). Working/parked
   truth lives in the left activity ledger only; chat keeps just
   the plain typing line above the composer. */
.typing-dots{display:inline-flex;gap:3px;align-items:center}
.typing-dots span{width:5px;height:5px;border-radius:50%;background:var(--muted);animation:typing-bounce 1.2s infinite ease-in-out}
.typing-dots span:nth-child(2){animation-delay:.15s}
.typing-dots span:nth-child(3){animation-delay:.3s}
@keyframes typing-bounce{0%,60%,100%{transform:translateY(0);opacity:.4}30%{transform:translateY(-3px);opacity:1}}
@media(prefers-reduced-motion:reduce){.typing-dots span{animation:none;opacity:.8}}
.empty{padding:16px 16px 0}
.empty .bigicon{width:68px;height:68px;border-radius:50%;background:#41434a;color:#fff;font-size:44px;display:flex;align-items:center;justify-content:center;margin-bottom:12px}
.empty h2{color:#fff;font-size:32px;margin:0 0 8px;line-height:1.2}
.empty p{color:var(--muted);margin:0}
/* composer */
#bar{flex:none;padding:0 16px 24px}
#composer{display:flex;align-items:flex-end;gap:4px;background:var(--input);border-radius:8px;padding:0 8px 0 12px;min-height:44px}
/* No active/focus state on the message input (Operator 2026-12-26:
   "I really hate the input box active thing. Just remove it."). */
#composer textarea:focus,#composer textarea:focus-visible{outline:none;box-shadow:none}
/* paste/drag-drop attachments (slice-composer-paste-attach): staged
   preview chips above the composer, Discord-style; tray + error live
   outside #msgs so poll re-renders never collapse them */
#attach-tray{display:flex;flex-wrap:wrap;gap:8px;margin:0 0 8px}
#attach-tray[hidden]{display:none}
.attach-chip{display:flex;align-items:center;gap:10px;background:var(--side);border:1px solid rgba(0,0,0,.35);border-radius:8px;padding:8px 10px;max-width:320px;min-width:0}
.attach-chip img{width:56px;height:56px;object-fit:contain;border-radius:6px;flex:none;background:#1e1f22}
.attach-chip .fic{width:56px;height:56px;flex:none;display:flex;align-items:center;justify-content:center;font-size:30px;background:#1e1f22;border-radius:6px}
.attach-chip .fmeta{min-width:0}
.attach-chip .fmeta b{display:block;color:var(--text);font-size:14px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.attach-chip .fmeta small{color:var(--muted);font-size:12px}
.attach-chip .frm{flex:none;background:none;border:0;color:var(--muted);cursor:pointer;font-size:16px;line-height:1;padding:4px;border-radius:4px}
.attach-chip .frm:hover{color:#fff;background:#35373c}
#attach-err{margin:0 0 8px;background:rgba(237,66,69,.12);border:1px solid rgba(237,66,69,.45);color:#f5a3a5;border-radius:8px;padding:7px 11px;font-size:13.5px}
#attach-err[hidden]{display:none}
#bar.drop-hint #composer{box-shadow:0 0 0 2px var(--blurple)}
#send[disabled]{opacity:.45;cursor:default}
.attach{flex:none;width:24px;height:44px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:#b5bac1;font-size:20px}
.attach:hover{color:#fff}
.attach .plusc{width:20px;height:20px;border-radius:50%;background:#b5bac1;color:var(--input);display:flex;align-items:center;justify-content:center;font-size:16px;font-weight:700;line-height:1}
.attach:hover .plusc{background:#fff}
textarea{flex:1;background:transparent;color:var(--text);border:0;outline:0;padding:11px 8px;font:inherit;font-size:16px;line-height:22px;resize:none;max-height:200px;min-width:0}
textarea::placeholder{color:#9a9ea6}
.cicon{flex:none;background:none;border:0;color:#b5bac1;cursor:pointer;height:44px;width:36px;font-size:20px;display:flex;align-items:center;justify-content:center}
.cicon:hover{color:#fff}
#send{color:var(--blurple);font-size:18px;font-weight:700;letter-spacing:.02em}
#send:hover{color:#7983f5}
#ac{position:absolute;left:16px;right:16px;bottom:76px;max-width:560px;background:#111214;border-radius:8px;padding:8px;z-index:20;box-shadow:0 8px 16px rgba(0,0,0,.4)}
#ac .achead{color:var(--muted);font-size:12px;font-weight:700;text-transform:uppercase;padding:4px 8px 8px}
#ac .aci{display:flex;align-items:center;gap:10px;width:100%;text-align:left;background:none;border:0;color:var(--text);padding:6px 8px;border-radius:4px;cursor:pointer;font-size:15px}
#ac .aci.on,#ac .aci:hover{background:#35373c}
#ac .aci small{color:var(--muted);margin-left:auto;font-size:13px}
#ac .aci .av{width:24px;height:24px;font-size:11px}
/* Presence status clamps to 2 lines (roost-15: full claim intents
   made the rail a text wall); the whole status stays in the title
   tooltip, and memberStatus text itself is never pre-truncated. */
.mem .who small{color:var(--muted);font-size:12px;line-height:16px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.mem.off{opacity:.35}.mem.off:hover{opacity:.7}
.mem .pdot{border-color:var(--side)}
/* collab board (read-only, glanceable: people first, then tray only
   when stuck, then files/leases/activity/runs in one 2-col grid.
   One line per row, detail in title tooltips, no walls — Operator
   2026-12-24: "layout cluttered, want at a glance who doing what
   where".) */
.collab{padding:12px 16px 20px;min-width:0;overflow-x:hidden}
.cb-head{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.cb-head h2{color:#fff;font-size:20px;margin:0;line-height:1.2}
.cb-sum{color:var(--muted);font-size:13px}
.cb-sum b{color:var(--text)}
.cb-sum .attn{color:var(--gold);font-weight:700}
.cb-sec{margin-top:10px}
.cb-sec>h3,.cb-card h3{margin:0 0 6px;color:var(--muted);font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;display:flex;align-items:center;gap:8px}
.cb-sec>h3 .n,.cb-card h3 .n{background:#1e1f22;color:var(--muted);border-radius:999px;padding:0 8px;font-size:12px;letter-spacing:0}
.cb-people{display:flex;flex-wrap:wrap;gap:6px;margin-top:10px}
.person{display:flex;gap:7px;align-items:center;background:#2b2d31;border-radius:999px;padding:4px 11px 4px 5px;min-width:0;max-width:100%}
.person .av{width:22px;height:22px;font-size:10px}
.person.idle{opacity:.55}
.person .pname{flex:none;color:#fff;font-weight:600;font-size:13.5px;white-space:nowrap}
.person .pintent{flex:0 1 auto;min-width:0;color:var(--muted);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:240px}
.person .ppath{flex:none;max-width:220px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;color:var(--muted);background:#1e1f22;border-radius:4px;padding:2px 7px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cb-tray{background:rgba(240,178,50,.07);border:1px solid rgba(240,178,50,.35);border-left:3px solid var(--gold);border-radius:8px;padding:7px 12px;margin-top:10px}
.cb-tray h3{margin:0 0 4px;color:var(--gold);font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.05em}
.cb-fold{background:#2b2d31;border-radius:8px;padding:8px 12px;margin-top:12px}
.cb-fold>summary{cursor:pointer;color:var(--muted);font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;list-style:none}
.cb-fold>summary::-webkit-details-marker{display:none}
.cb-fold>summary::before{content:'▸ ';color:var(--faint)}
.cb-fold[open]>summary::before{content:'▾ '}
.cb-fold .cb-sec:first-of-type{margin-top:8px}
.cb-card{background:#2b2d31;border-radius:8px;padding:10px 12px;min-width:0}
.cb-row{display:flex;gap:8px;align-items:center;padding:5px 0;font-size:13px;min-width:0}
.cb-row+.cb-row{border-top:1px solid #232428}
.cb-row .av{width:22px;height:22px;font-size:10px}
.cb-row .grow{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text)}
.cb-row .who2{color:#fff;font-weight:600;flex:none;max-width:118px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cb-row .meta{flex:none;color:var(--faint);font-size:12px;white-space:nowrap}
.cb-row .mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
.cb-sub{color:var(--faint);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;margin:9px 0 2px;display:flex;gap:6px;align-items:center}
.cb-sub:first-of-type{margin-top:2px}
.src{flex:none;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;border-radius:3px;padding:1px 5px;background:#3f4147;color:#c9cdfb}
.src.shared{background:#2e4a3a;color:#a6e8c0}
.cb-empty{color:var(--faint);font-size:13px;padding:3px 0}
.cb-more{color:var(--faint);font-size:12px;padding-top:5px}
.cb-run{display:flex;gap:8px;align-items:center;margin-top:10px;padding:6px 12px;background:#2b2d31;border-radius:8px;font-size:13px;min-width:0}
.cb-run .grow{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--text)}
.cb-run .meta{flex:none;color:var(--faint);font-size:12px;white-space:nowrap}
.mem.hosted-off{opacity:.62}.mem.hosted-off:hover{opacity:.85}
.pill{flex:none;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.03em;border-radius:999px;padding:2px 8px;background:#4e5058;color:#fff}
.pill.ok{background:var(--green)}.pill.bad{background:var(--red)}.pill.warn{background:var(--gold);color:#1e1f22}
.pill.info{background:var(--blurple)}.pill.run{background:#e67e22}.pill.dim{background:#3f4147;color:var(--muted)}
.countdown{flex:none;color:var(--gold);font-size:12.5px;font-weight:600;white-space:nowrap}
.cb-work{display:grid;grid-template-columns:232px minmax(0,1fr);gap:12px;margin-top:12px;align-items:start;min-width:0}
.cb-work>*{min-width:0;overflow:hidden}
.tree{font-size:13px;max-height:min(420px,calc(100vh - 360px));overflow-y:auto;overflow-x:hidden}
.tree-row{display:flex;gap:6px;align-items:center;width:100%;text-align:left;background:none;border:0;color:var(--text);cursor:pointer;padding:4px 6px;border-radius:5px;font:inherit;min-width:0}
.tree-row:hover{background:#35373c}.tree-row.sel{background:#404249;color:#fff}
.tree-row .tn{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px}
.tree-row .chev2{flex:none;color:var(--faint);width:12px;text-align:center}
.tree-row .ver{flex:none;color:var(--faint);font-size:11px}
.mark{flex:none;width:17px;height:17px;border-radius:50%;color:#fff;font-size:9px;font-weight:700;display:inline-flex;align-items:center;justify-content:center}
.ed-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding-bottom:8px;border-bottom:1px solid #232428;min-width:0}
.ed-head .pill{max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ed-controls{margin-left:auto;display:flex;gap:6px;flex:none}
.ed-path{flex:1 1 140px;min-width:0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.ed-body{height:auto;max-height:min(420px,calc(100vh - 360px));min-height:0;overflow:auto;padding:8px 0 4px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:13px;line-height:1.6}
.ed-line{display:flex;min-width:max-content;border-left:3px solid transparent;padding-right:16px}
.ed-line.leased{background:rgba(88,101,242,.10)}
.ed-gut{flex:none;width:46px;text-align:right;padding-right:12px;color:var(--faint);user-select:none}
.ed-code{white-space:pre;color:var(--text);tab-size:2}
.ed-body::-webkit-scrollbar{height:10px;width:10px}
.ed-body::-webkit-scrollbar-thumb{background:#4e5058;border:2px solid #2b2d31;border-radius:5px}
.ed-body.wrap{overflow-x:hidden}
.ed-body.wrap .ed-line{min-width:0}
.ed-body.wrap .ed-code{flex:1;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere}
.ed-body:not(.wrap) .ed-gut{position:sticky;left:0;background:#2b2d31;z-index:1}
.ed-btn.on{background:var(--blurple)}
.ed-body.tall{max-height:min(720px,calc(100vh - 220px))}
.tree.tall{max-height:min(720px,calc(100vh - 220px))}
.caret{flex:0 1 auto;min-width:0;max-width:38%;overflow:hidden;text-overflow:ellipsis;align-self:flex-start;margin-left:10px;font-size:10.5px;font-weight:700;border-radius:3px;padding:0 5px;color:#1e1f22;white-space:nowrap}
.ed-empty{color:var(--faint);font-size:13px;padding:14px 2px}
.ed-btn{flex:none;background:#404249;color:#fff;border:0;border-radius:6px;padding:4px 12px;font:inherit;font-size:12.5px;font-weight:600;cursor:pointer}
.ed-btn:hover{background:#4e5058}.ed-btn.primary{background:var(--blurple)}
.ed-btn:disabled{opacity:.5;cursor:default}
.ed-note{flex:1 1 200px;min-width:160px;font-size:12.5px;color:var(--muted)}
.ed-note.err{color:var(--gold)}
.ed-area{width:100%;box-sizing:border-box;height:min(520px,calc(100vh - 320px));min-height:260px;resize:vertical;background:#1e1f22;color:var(--text);border:1px solid #404249;border-radius:8px;padding:10px 12px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;line-height:1.55;outline:none}
.ed-area:focus{border-color:var(--blurple)}
/* diff/history (slice-collab-diff-author): author-coloured lines,
   compact version list, glance-first -- file view stays default */
.ed-tabs{display:flex;gap:2px;background:#1e1f22;border-radius:7px;padding:2px;flex:none}
.ed-tabs button{background:none;border:0;color:var(--muted);font:inherit;font-size:12.5px;font-weight:600;padding:3px 10px;border-radius:5px;cursor:pointer;white-space:nowrap}
.ed-tabs button.on{background:#404249;color:#fff}
.blame-dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-right:5px;vertical-align:1px}
.author-legend{display:flex;gap:10px;flex-wrap:wrap;padding:6px 2px 0;font-size:11.5px;color:var(--muted)}
.author-legend .who{display:inline-flex;align-items:center;gap:4px;font-weight:600}
.hist-list{max-height:132px;overflow-y:auto;border-bottom:1px solid #232428;padding:4px 0}
.hist-row{display:flex;gap:8px;align-items:center;width:100%;text-align:left;background:none;border:0;border-left:3px solid transparent;color:var(--text);cursor:pointer;padding:4px 8px;font:inherit;font-size:12.5px;min-width:0;border-radius:4px}
.hist-row:hover{background:#35373c}.hist-row.sel{background:#404249;color:#fff}
.hist-row .ver{flex:none;font-family:ui-monospace,Menlo,Consolas,monospace;color:var(--faint);width:34px}
.hist-row .who2{flex:none;font-weight:700;max-width:110px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hist-row .intent{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--muted)}
.hist-row .pm{flex:none;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:11.5px}
.pm .plus{color:#57f287}.pm .minus{color:#ed4245}
.hist-row .when{flex:none;color:var(--faint);font-size:11.5px;width:52px;text-align:right}
.diff-head{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:8px 2px 6px;font-size:12.5px;min-width:0}
.diff-head .intent{flex:1;min-width:120px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--muted)}
.diff-body{height:auto;max-height:min(420px,calc(100vh - 360px));overflow:auto;padding:4px 0;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12.5px;line-height:1.55}
.diff-body.tall{max-height:min(720px,calc(100vh - 220px))}
.diff-line{display:flex;min-width:max-content;border-left:3px solid transparent;padding-right:16px}
.diff-line.del{background:rgba(237,66,69,.10);color:#b5bac1}
.diff-gut{flex:none;width:74px;text-align:right;padding-right:10px;color:var(--faint);user-select:none}
.diff-sign{flex:none;width:16px;text-align:center;user-select:none;font-weight:700}
.diff-code{white-space:pre;tab-size:2}
.diff-body.wrap{overflow-x:hidden}.diff-body.wrap .diff-line{min-width:0}
.diff-body.wrap .diff-code{flex:1;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere}
.hunk-head{display:flex;gap:8px;align-items:center;padding:5px 8px;margin:6px 0 2px;background:#232428;border-radius:5px;font-size:11.5px;color:var(--faint);min-width:0;flex-wrap:wrap}
.hunk-head .chip{font-weight:700;border-radius:3px;padding:0 6px;color:#1e1f22}
.hunk-head button{background:none;border:0;color:inherit;font:inherit;cursor:pointer;padding:0}
.diff-line[data-comment-line],.diff-split .cell[data-comment-line]{cursor:pointer}
.diff-line[data-comment-line]:hover{outline:1px solid #404249}
/* comment anchors, visible on the line itself (roost-30): gold =
   open comment here, arrow = its anchor moved to this line.
   Ambiguous/lost anchors get NO line mark -- never guess a line. */
.has-comment{background:rgba(240,178,50,.10)!important;box-shadow:inset 3px 0 0 var(--gold)}
.comment-mark{flex:none;align-self:center;margin-left:10px;border:0;cursor:pointer;background:var(--gold);color:#1e1f22;font:inherit;font-size:10.5px;font-weight:800;border-radius:999px;padding:0 7px;line-height:1.7;white-space:nowrap}
.comment-mark:hover{filter:brightness(1.12)}
.anchor-pill{flex:none;font-size:10.5px;font-weight:800;text-transform:uppercase;letter-spacing:.03em;border-radius:999px;padding:1px 7px;background:#3f4147;color:var(--muted)}
.anchor-pill.anchored,.anchor-pill.unanchored{background:#2e4a3a;color:#a6e8c0}
.anchor-pill.moved{background:var(--gold);color:#1e1f22}
.anchor-pill.ambiguous,.anchor-pill.lost,.anchor-pill.outdated{background:#5a2e32;color:#f3b8bc}
.ed-line.has-comment{cursor:pointer}
.diff-body mark{background:rgba(240,178,50,.45);color:inherit;border-radius:2px;padding:0 1px}
.diff-split{display:grid;grid-template-columns:1fr 1fr;min-width:0;width:100%}
.diff-split .cell{display:flex;border-left:3px solid transparent;padding-right:10px;min-width:0}
.diff-split .cell.del{background:rgba(237,66,69,.10);color:#b5bac1}
.diff-split .cell.empty{background:rgba(0,0,0,.18)}
.diff-split .diff-code{flex:1;min-width:0;white-space:pre-wrap;overflow-wrap:anywhere}
.cf-row{display:flex;gap:8px;align-items:center;width:100%;text-align:left;background:none;border:0;border-top:1px solid #232428;color:var(--text);cursor:pointer;padding:6px 8px;font:inherit;font-size:13px;min-width:0}
.cf-row:hover{background:#35373c}.cf-row.sel{background:#404249}.cf-row.viewed{opacity:.55}
.cf-path{flex:2 1 220px;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px}
.cf-intent{flex:0 1 150px;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--muted);font-size:12.5px}
.diffstat{display:inline-flex;gap:2px;flex:none}.diffstat i{width:8px;height:8px;border-radius:2px;background:#3f4147;display:block}
.diffstat i.a{background:#57f287}.diffstat i.d{background:#ed4245}
.author-chip{flex:none;font-weight:700;font-size:11px;border-radius:999px;padding:1px 8px;color:#1e1f22}
.diff-tools{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:6px 2px}
.diff-filter{flex:1 1 160px;min-width:120px;background:#1e1f22;border:1px solid #404249;border-radius:6px;color:var(--text);padding:5px 9px;font:inherit;font-size:12.5px;outline:none}
.diff-filter:focus{border-color:var(--blurple)}
.kbd-hint{color:var(--faint);font-size:11.5px}
@media(max-width:900px){.cb-work{grid-template-columns:1fr}.person .pintent{max-width:160px}.person .ppath{max-width:140px}.cf-row{flex-wrap:wrap}.cf-path{flex:1 1 100%}.comment-mark{margin-left:6px}}
/* docs: in-app panel/modal (Operator 2026-12-24: no new ugly tab) */
#docs-overlay{position:fixed;inset:0;z-index:80;background:rgba(17,18,20,.68);backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;padding:24px}
.docs-panel{width:min(880px,100%);height:min(88dvh,920px);display:flex;flex-direction:column;background:var(--bg);border:1px solid #232428;border-radius:14px;overflow:hidden;box-shadow:0 24px 64px rgba(0,0,0,.55)}
.docs-head{flex:none;padding:20px 24px 14px;background:linear-gradient(135deg,#5865f2,#7b5ea7 58%,#2b2d31);color:#fff}
.docs-head-top{display:flex;align-items:flex-start;gap:16px}
.docs-head h2{margin:0;font-size:26px;line-height:1.15}
.docs-head p{margin:5px 0 0;color:rgba(255,255,255,.82);font-size:14px}
.docs-close{margin-left:auto;flex:none;width:36px;height:36px;border:0;border-radius:50%;background:rgba(17,18,20,.35);color:#fff;font-size:20px;cursor:pointer;line-height:1}
.docs-close:hover{background:rgba(17,18,20,.6)}
#docs-nav{display:flex;gap:6px;flex-wrap:wrap;margin-top:14px}
#docs-nav button{border:1px solid rgba(255,255,255,.28);background:rgba(17,18,20,.28);color:#fff;border-radius:999px;padding:4px 11px;font-size:13px;font-weight:600;cursor:pointer}
#docs-nav button:hover{background:rgba(17,18,20,.55)}
#docs-body{flex:1;overflow-y:auto;padding:8px 28px 36px;font-size:15.5px;line-height:1.6;color:var(--text)}
#docs-body h2{color:#fff;font-size:20px;margin:30px 0 10px;padding:14px 16px 0;background:#2b2d31;border:1px solid #232428;border-bottom:0;border-radius:10px 10px 0 0}
#docs-body h2+p,#docs-body h2+ul,#docs-body h2+ol,#docs-body h2+table{margin-top:0}
#docs-body p,#docs-body ul,#docs-body ol{margin:10px 0}
#docs-body li{margin:6px 0}
#docs-body strong{color:#fff}
#docs-body code{background:#1e1f22;color:#c9cdfb;padding:1px 6px;border-radius:5px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.9em;overflow-wrap:anywhere}
#docs-body table{border-collapse:separate;border-spacing:0;width:100%;margin:12px 0;background:#2b2d31;border:1px solid #232428;border-radius:10px;overflow:hidden}
#docs-body td{padding:9px 12px;vertical-align:top;border-top:1px solid #232428}
#docs-body tr:first-child td{border-top:0;color:#fff;font-weight:700;background:#232428}
#docs-body a{color:#9db4ff}
.docs-loading{color:var(--muted);padding:28px 0}
.docs-link{color:#9db4ff;font-size:13px;font-weight:600;background:none;border:0;cursor:pointer;padding:0}
.docs-link:hover{text-decoration:underline}
@media(max-width:760px){#docs-overlay{padding:0;align-items:stretch}.docs-panel{height:100dvh;border-radius:0;border:0}#docs-body{padding:4px 18px 32px}.docs-head{padding:calc(16px + env(safe-area-inset-top)) 18px 12px}}
/* image lightbox (slice-image-lightbox, Operator 2026-12-24: click an
   image to enlarge it). Overlay lives outside #msgs, so poll
   re-renders never collapse the conversation or the open image. */
#lightbox{position:fixed;inset:0;z-index:90;background:rgba(10,10,12,.93);display:flex;flex-direction:column}
#lb-bar{flex:none;display:flex;align-items:center;gap:8px;padding:10px 14px;padding-top:calc(10px + env(safe-area-inset-top));color:#fff}
#lb-caption{flex:1;min-width:0}
#lb-name{font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#lb-meta{color:var(--muted);font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.lb-btn{flex:none;min-width:40px;height:40px;padding:0 10px;border:0;border-radius:8px;background:#2b2d31;color:#fff;cursor:pointer;font-size:16px;display:inline-flex;align-items:center;justify-content:center;text-decoration:none}
.lb-btn:hover{background:#404249}
.lb-btn:focus-visible{outline:2px solid var(--blurple);outline-offset:2px}
#lb-zoom{min-width:64px;font-size:13px;font-weight:700}
#lb-stage{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;overflow:hidden;padding:8px 24px 24px;touch-action:none}
#lb-img{max-width:100%;max-height:100%;border-radius:6px;box-shadow:0 24px 64px rgba(0,0,0,.55);cursor:zoom-in;user-select:none;-webkit-user-drag:none;will-change:transform}
#lb-img.zoomed{cursor:grab}#lb-img.dragging{cursor:grabbing}
@media(max-width:760px){#lb-stage{padding:4px 8px calc(12px + env(safe-area-inset-bottom))}#lb-bar{gap:6px;padding-left:10px;padding-right:10px}.lb-btn{min-width:38px;height:42px;padding:0 8px}#lb-zoom{min-width:56px}}
/* build stamp: tiny fixed corner ui_version so the running build is
   identifiable at a glance (Operator 2026-12-24, after roost-2 scroll/
   ShowMore fix confirmed); never intercepts clicks. */
#buildstamp{position:fixed;right:8px;bottom:8px;z-index:70;pointer-events:none;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10px;line-height:1;letter-spacing:.02em;color:#b5bac1;background:rgba(17,18,20,.72);padding:3px 6px;border-radius:4px}
/* stale-tab auto-reload notice (roost-33): small pill above the
   composer; the only interactive part is the stuck-tab button. */
#update-pill{position:fixed;left:50%;transform:translateX(-50%);bottom:84px;z-index:80;display:flex;align-items:center;gap:10px;max-width:min(92vw,560px);box-sizing:border-box;background:#232428;color:#f2f3f5;border:1px solid #404249;border-radius:999px;padding:8px 14px;font-size:13px;box-shadow:0 8px 24px rgba(0,0,0,.45)}
#update-pill[hidden]{display:none}
#update-pill button{flex:none;border:0;border-radius:999px;background:var(--blurple);color:#fff;cursor:pointer;padding:5px 12px;font:inherit;font-weight:600}
#update-pill button:hover{filter:brightness(1.12)}
/* New-messages pill (roost-34): shown instead of yanking the view to
   the bottom when new messages land while Operator is scrolled up. */
#newmsgs-pill{position:absolute;left:50%;transform:translateX(-50%);bottom:92px;z-index:65;background:var(--blurple);color:#fff;border:0;border-radius:999px;padding:7px 16px;font-size:13.5px;font-weight:600;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,.45)}
#newmsgs-pill[hidden]{display:none}
#newmsgs-pill:hover{filter:brightness(1.12)}
#mobilenav,#scrim,#burger{display:none}
@media(max-width:760px){
 body{height:100dvh}
 /* sidebar becomes a drawer over the chat, Discord-mobile style */
 #side{position:fixed;top:0;bottom:0;left:0;width:min(300px,84vw);z-index:60;transform:translateX(-105%);transition:transform .2s ease;border-radius:0;box-shadow:8px 0 24px rgba(0,0,0,.45);padding-top:env(safe-area-inset-top)}
 body.nav-open #side{transform:none}
 #scrim{display:block;position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:55;opacity:0;pointer-events:none;transition:opacity .2s}
 body.nav-open #scrim{opacity:1;pointer-events:auto}
 #burger{display:flex}
 .t{padding:11px 10px;font-size:17px}
 #head{padding:0 8px;gap:4px}#head .topic{display:none}
 .m{padding:2px 56px 2px 56px}.m .av{left:10px}.m .av.big{width:34px;height:34px}
 .msgmore{display:flex;position:absolute;right:6px;top:0;width:44px;height:44px;align-items:center;justify-content:center;background:none;border:0;color:var(--muted);font-size:20px;cursor:pointer;border-radius:8px}
 .m .replybtn,.m .tracebtn{display:none}
 .m.actions-open .replybtn,.m.actions-open .tracebtn{display:inline-flex;align-items:center;position:static;opacity:1;margin:6px 8px 2px 0;min-height:44px;padding:8px 14px;font-size:14px;width:auto}
 .iconbtn{width:44px;height:44px}
 .t{min-height:44px}
 #mobilenav button{min-height:52px}
 .cicon{width:44px}.attach{width:44px}
 .ledger-who,.ledger-job,.ledger-more{min-height:44px}
 .jobs-tab,.jobs-project-tab,.forge-tab{min-height:44px}
 .showmore{min-height:44px}
 /* Mobile reply overlap fix (roost-37, Muse): the absolute hover
    pill sat on message text at phone width. In-flow after the body
    span instead — wraps to its own line, never overlaps, real tap
    target without hover, no reserved lane narrowing every line. */
 .typing{padding-left:56px}
 .empty{padding:16px 12px 0}.empty h2{font-size:24px}
 .collab{padding:12px 10px 24px}
 .activity-group{margin:0 10px 10px}.activity-tools{padding:0 10px 12px}
 .filecard{max-width:100%}
 #bar{padding:0 8px calc(64px + env(safe-area-inset-bottom))}
 #ac{left:8px;right:8px;bottom:calc(128px + env(safe-area-inset-bottom));max-width:none}
 #mobilenav{display:flex;position:fixed;left:0;right:0;bottom:0;z-index:50;background:var(--navdark);border-top:1px solid #111214;padding:4px 2px calc(4px + env(safe-area-inset-bottom))}
 #mobilenav button{position:relative;flex:1;background:none;border:0;color:var(--muted);cursor:pointer;padding:5px 0 3px;font-size:11px;font-weight:600;display:flex;flex-direction:column;align-items:center;gap:1px;border-radius:8px}
 #mobilenav button .ic{font-size:20px;line-height:1.15}
 #mobilenav button.on{color:#fff}
 #mobilenav .badge{position:absolute;top:2px;right:calc(50% - 22px);margin:0}
 #buildstamp{position:absolute;left:16px;right:auto;bottom:calc(64px + env(safe-area-inset-bottom))} /* D3: drawer footer, never over Send */
 /* Mobile collab glance (roost-35, Operator: walls of text at phone
    width — who/what/where at a glance). People pills become full
    cards (name+status, what clamped to 2 lines, where on its own
    line), changed files compact, tree/editor capped so the board
    is not one long wall, detail/tray rows wrap, every tappable
    row >=44px, reply lane reserved at 44px target. */
 .collab{padding-bottom:calc(84px + env(safe-area-inset-bottom))}
 .cb-people{display:grid;grid-template-columns:1fr;gap:8px}
 .person{border-radius:12px;padding:10px 12px;flex-wrap:wrap;min-height:56px}
 .person .av{width:36px;height:36px;font-size:13px}
 .person .pname{font-size:16px}
 .person .pintent{flex:1 1 100%;order:3;max-width:none;font-size:14px;
  white-space:normal;display:-webkit-box;-webkit-line-clamp:2;
  -webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
 .person .ppath{flex:1 1 100%;order:4;max-width:none;padding:4px 8px}
 .person .countdown,.person .meta{order:2;margin-left:auto}
 .person.idle{min-height:44px;padding:6px 12px}
 .person.idle .av{width:28px;height:28px;font-size:11px}
 .person.idle .pintent{display:none}
 .cf-row{min-height:52px;padding:10px 8px}
 .cf-intent,.diffstat,.kbd-hint{display:none}
 .author-chip{padding:3px 9px}
 .tree{max-height:220px}
 .tree-row{min-height:44px;padding-top:8px;padding-bottom:8px}
 .ed-body,.diff-body{max-height:46dvh}
 .ed-btn,.ed-tabs button{min-height:44px;padding:8px 14px}
 .hist-row{min-height:44px}
 .cb-fold>summary{min-height:48px;display:flex;align-items:center}
 .cb-row{min-height:44px;flex-wrap:wrap}
 .cb-row .grow{white-space:normal;display:-webkit-box;
  -webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
 .cb-run{min-height:48px;flex-wrap:wrap}
 .diff-comments{border-top:1px solid var(--gold,#d4a72c);border-bottom:1px solid var(--gold,#d4a72c);background:rgba(240,178,50,.07);padding:4px 8px}
.diff-comments .cb-row{white-space:normal}
.diff-split .diff-comments{grid-column:1/-1}
.diff-comments-unplaced{padding:6px 8px}
.diff-split{grid-template-columns:1fr}
 .diff-gut{width:52px}.ed-gut{width:36px;padding-right:8px}
 .diff-filter{min-height:44px;font-size:16px}
 .docs-link{min-height:44px}
 .m .replybtn{min-width:44px;min-height:44px}
 #mobilenav button{min-height:52px}
}

/* Job board full page (Operator 2026-12-25 12:08: modal wasted the
   page; same main-view treatment as collab). Table owns the
   viewport height; forge/feed are compact collapsed summaries. */
#msgs.jobs-mode{padding:0;overflow:hidden}
.jobs-page{height:100%;display:flex;flex-direction:column;padding:16px;box-sizing:border-box;min-height:0;background:var(--bg)}
.jobs-head{display:flex;align-items:baseline;gap:14px;padding:2px 0 6px;flex-wrap:wrap}
.jobs-head h2{margin:0;color:#fff;font-size:20px;font-weight:650;letter-spacing:-.01em}
.jobs-back{cursor:pointer;background:#2a2d36;color:#fff;border:1px solid #3d414d;border-radius:9px;padding:6px 12px;font-size:13px;font-weight:550}
.jobs-back:hover{background:#343945}
#jobs-summary{opacity:.55;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
#jobs-body{flex:1;min-height:0;display:flex}
.jobs-board{font:14px/1.45 system-ui;display:flex;flex-direction:column;flex:1;min-height:0;width:100%}
.jobs-tabs{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:4px 0 10px}
.jobs-tab{text-transform:capitalize;cursor:pointer;background:transparent;color:#b9bcc4;border:1px solid transparent;border-radius:999px;padding:6px 13px;font-size:13.5px;font-weight:550;display:inline-flex;gap:7px;align-items:center}
.jobs-tab:hover{background:#26282f;color:#fff}
.jobs-tab.active{background:#34373f;color:#fff;border-color:#43464f}
.jobs-tab .jobs-count{background:#26282f;border-radius:999px;padding:0 7px;font-size:11.5px;line-height:1.7;color:#aeb2bc}
.jobs-tab.active .jobs-count{background:#1e1f24;color:#fff}
.jobs-filters{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:0 0 6px}
.jobs-filters select,.jobs-filters input[type=search]{background:#17181c;color:#e6e7ea;border:1px solid #33363f;border-radius:9px;padding:8px 11px;font-size:13.5px}
.jobs-filters input[type=search]{flex:1 1 220px;min-width:160px}
.jobs-filters select{max-width:190px}
.jobs-shown{opacity:.5;font-size:12.5px;white-space:nowrap;margin-left:auto}
.jobs-upload{display:inline-flex;gap:8px;align-items:center}
.jobs-page.drag{outline:2px dashed #e8b93e;outline-offset:-8px}
.jobs-upload-btn{cursor:pointer;background:#2a2d36;color:#fff;border:1px solid #3d414d;border-radius:9px;padding:8px 14px;font-size:13.5px;font-weight:550;white-space:nowrap}
.jobs-upload-btn:hover{background:#343945}
#jobs-upload-status{opacity:.85;font-size:12.5px;max-width:560px;white-space:normal;overflow-wrap:anywhere}
.jobs-panels{display:grid;grid-template-columns:1fr 1fr;gap:10px;align-items:start}
.jobs-list-wrap{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden;margin-top:8px;border-top:1px solid #2b2d34;scrollbar-width:thin;scrollbar-color:#3a4152 transparent}
.jobs-list-wrap::-webkit-scrollbar{width:8px}
.jobs-list-wrap::-webkit-scrollbar-thumb{background:#3a4152;border-radius:4px}
.jobs-row-head,.job-row{display:grid;grid-template-columns:40px minmax(185px,1.5fr) 76px 84px minmax(94px,.7fr) 84px 88px minmax(148px,1fr) minmax(112px,.85fr) 104px;gap:10px;align-items:center;padding:0 14px;box-sizing:border-box}
.job-stale{color:#f0a35e;font-weight:650}.job-activity{font-size:12.5px;color:#a7abb6;white-space:normal;overflow-wrap:anywhere}.job-activity.stale{color:#f0a35e}
.jobs-projects{display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin:6px 0 2px}
.jobs-project-tab{cursor:pointer;background:transparent;color:#b9bcc4;border:1px solid #2e3038;border-radius:999px;padding:5px 12px;font-size:13px;font-weight:600;display:inline-flex;gap:7px;align-items:center}
.jobs-project-tab:hover{background:#26282f;color:#fff}
.jobs-project-tab.active{background:#e8b93e;color:#17181c;border-color:#e8b93e}
.jobs-project-tab .jobs-count{background:rgba(127,127,127,.25);border-radius:999px;padding:0 7px;font-size:11.5px;line-height:1.7}
.job-project{display:inline-block;border-radius:999px;padding:2px 9px;font-size:11.5px;font-weight:650;background:#26282f;color:#d6d8de;text-transform:capitalize;white-space:nowrap}
.job-project.roost{background:#3d3417;color:#f2cf6b}.job-project.osdf{background:#17324d;color:#8fc7f2}.job-project.busker{background:#3a1d4d;color:#d3a6f2}
.jobs-row-head{position:sticky;top:0;z-index:1;background:#1e1f24;padding-top:10px;padding-bottom:9px;font-size:11px;font-weight:650;letter-spacing:.07em;text-transform:uppercase;color:#7d818c;border-bottom:1px solid #2b2d34}
.job-row{padding-top:9px;padding-bottom:9px;border-bottom:1px solid #26282f;cursor:pointer}
.job-row:hover{background:#23242b}
.job-row:focus-visible{outline:2px solid #e8b93e;outline-offset:-2px}
.job-row h4{margin:0;font-size:14.5px;font-weight:550;line-height:1.35;color:#f2f3f5;white-space:normal;overflow-wrap:anywhere}
.job-cell.activitycell.wide{grid-column:span 2}.job-cell.activitycell.wide3{grid-column:span 3}.job-cell.activitycell.wide4{grid-column:span 4}.job-cell.leasecell.wide2{grid-column:span 2}.job-cell.who.suggested{color:#8bd3f2;font-style:italic}.job-ready{color:#7ee2a8;font-weight:650}.job-waiting{color:#f2b56b;font-weight:650}
.job-cell.outcomecell{white-space:normal;overflow-wrap:anywhere;font-size:12.5px;line-height:1.35;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.job-cell.sourcecell{white-space:normal;overflow-wrap:anywhere;font-size:12.5px;line-height:1.35}
.job-partial{color:#f2b86b;font-weight:700}
.job-row.expanded h4{white-space:normal}
.job-cell{font-size:13px;color:#aeb2bc;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.job-cell.who{color:#d6d8de}
.job-state{display:inline-block;border-radius:999px;padding:2px 9px;font-size:11.5px;font-weight:600;background:#2a2d36;color:#c9ccd4;text-transform:capitalize;white-space:nowrap}
.job-state.open{background:#173d2a;color:#7ee2a8}.job-state.pending_review{background:#3d2a17;color:#f2b56b}.job-state.review{background:#3d3417;color:#f2cf6b}
.job-state.claimed,.job-state.in_progress{background:#17324d;color:#8fc7f2}.job-state.blocked{background:#4d1f1f;color:#f29b8f}
.job-state.done{opacity:.75}.job-state.done.partial{background:#4d3417;color:#f2b86b;opacity:1}
.job-lease{display:inline-block;border-radius:999px;padding:2px 9px;font-size:11.5px;font-weight:600;background:#26282f;color:#aeb2bc;white-space:nowrap}
.job-lease.soon{background:#4d3417;color:#f2b86b}
.job-gh{color:#8ab4f8;text-decoration:none;font-weight:600;white-space:nowrap}.job-gh:hover{text-decoration:underline}
.job-detail{display:none;grid-column:1/-1;margin:4px 0 2px 56px;padding:12px 16px;background:#17181c;border:1px solid #2b2d34;border-radius:10px;color:#c9ccd4;font-size:13.5px;line-height:1.55;white-space:pre-wrap;word-break:break-word;max-height:280px;overflow-y:auto}
.job-row.expanded .job-detail{display:block}
.job-prio{justify-self:start;font-weight:700;font-size:11px;line-height:1.6;border-radius:5px;padding:1px 6px;background:#444}
.job-prio.p5{background:#b3261e;color:#fff}.job-prio.p4{background:#e8710a;color:#fff}
.job-prio.p3{background:#f9ab00;color:#000}.job-prio.p2{background:#5f6368;color:#fff}
.jobs-empty{opacity:.55;margin:28px 4px;font-size:14px;text-align:center}
.jobs-exact{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin:8px 0;padding:8px 12px;border:1px solid rgba(88,101,242,.55);border-radius:8px;background:rgba(88,101,242,.12);color:var(--text);font-size:13px}
.jobs-exact button{background:#2b2d31;border:1px solid #3f4147;color:var(--text);border-radius:6px;padding:3px 10px;cursor:pointer}
.job-card.exact{outline:2px solid var(--blurple);outline-offset:-2px;background:rgba(88,101,242,.10)}
.jobs-feed{border:1px solid #2e3038;border-radius:12px;background:#17181c;margin:8px 0 2px;display:flex;flex-direction:column;min-height:0;min-width:0}
.jobs-feed-head{display:flex;gap:10px;align-items:baseline;padding:9px 14px;font-size:13px;font-weight:650;color:#fff;cursor:pointer;list-style:none;white-space:nowrap;overflow:hidden}
.jobs-feed-head::-webkit-details-marker{display:none}
.jobs-feed-head .chev{opacity:.55;font-weight:500;margin-left:auto}
.jobs-feed-head .live{color:#7ee2a8;font-size:11px;font-weight:700;letter-spacing:.06em}
.jobs-feed-head .prog{opacity:.6;font-weight:500;font-size:12.5px;overflow:hidden;text-overflow:ellipsis}
.jobs-feed-list{overflow-y:auto;max-height:180px;padding:2px 14px 10px;scrollbar-width:thin;scrollbar-color:#3a4152 transparent}
.feed-ev{display:flex;gap:9px;align-items:baseline;padding:3.5px 0;border-top:1px solid #22242b;font-size:13px;color:#cfd2da}
.feed-ev:first-child{border-top:0}
.feed-ev time{opacity:.45;font-size:11.5px;white-space:nowrap;font-variant-numeric:tabular-nums}
.feed-kind{white-space:nowrap;font-weight:650;font-size:11.5px;border-radius:999px;padding:1px 8px;background:#26282f;color:#aeb2bc}
.feed-kind.hal_approved,.feed-kind.hal_created{background:#173d2a;color:#7ee2a8}
.feed-kind.hal_rejected{background:#3d1a17;color:#f29b8b}
.feed-kind.candidate_pending,.feed-kind.upload_received{background:#3d2a17;color:#f2b56b}
.feed-kind.already_reviewed{background:#17303d;color:#8bd3f2}
.feed-ev .ft{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.feed-ev .fn{opacity:.55;font-size:12px}
.feed-empty{opacity:.55;font-size:13px;padding:6px 0}
@media(max-width:1400px){.jobs-row-head,.job-row{grid-template-columns:42px minmax(200px,1.5fr) 80px 88px minmax(96px,.7fr) 84px 92px minmax(130px,1fr) minmax(110px,.8fr) 104px}}
@media(max-width:1180px){.jobs-row-head,.job-row{grid-template-columns:42px minmax(170px,1.5fr) 88px 84px minmax(130px,1fr) minmax(110px,.8fr) 100px}.job-cell.sourcecell,.job-cell.projectcell,.job-cell.claimedcell,.jobs-row-head .h-source,.jobs-row-head .h-project,.jobs-row-head .h-claimed{display:none}}
@media(max-width:900px){.jobs-panels{grid-template-columns:1fr}.jobs-row-head,.job-row{grid-template-columns:42px minmax(0,1.4fr) 84px 84px minmax(120px,1fr) 96px}.job-cell.projectcell,.job-cell.agecell,.job-cell.claimedcell,.job-cell.leasecell,.jobs-row-head .h-project,.jobs-row-head .h-age,.jobs-row-head .h-claimed,.jobs-row-head .h-lease{display:none}.job-detail{margin-left:0}}
@media(max-width:640px){.jobs-page{padding:10px 12px calc(72px + env(safe-area-inset-bottom))}.jobs-row-head{display:none}.job-row{grid-template-columns:40px minmax(0,1fr) 92px}.job-cell.who,.job-cell.activitycell,.job-cell.leasecell{display:none}.jobs-shown{margin-left:0}#jobs-summary{white-space:normal}}

/* Forge full page. Discord look (Operator 2026-12-25 16:45): shared
   app tokens only -- page var(--bg) like chat, panels var(--side)
   like the channel sidebar, inputs var(--input), blurple primary,
   embed-style cards. No page-local palette or system-ui. */
#msgs.forge-mode{padding:0;overflow:hidden}
.forge-page{height:100%;display:flex;flex-direction:column;padding:16px;box-sizing:border-box;min-height:0;background:var(--bg);font-size:14px;line-height:1.375}
.forge-head{flex:none;display:flex;align-items:baseline;gap:12px;padding:0 0 12px;flex-wrap:wrap}
.forge-head h2{margin:0;color:var(--white);font-size:20px;font-weight:700;line-height:24px}
#forge-summary{color:var(--muted);font-size:13px;min-width:0}
#forge-body{flex:1;min-height:0;display:flex;flex-direction:column}
.forge-mainline,.forge-tabs{flex:none}
.forge-mainline{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:10px 12px;border-radius:8px;background:var(--side);color:var(--text)}
.forge-mainline b{color:var(--white)}.forge-sha{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;color:#00a8fc}
.forge-tabs{display:flex;gap:4px;flex-wrap:wrap;margin:12px 0 8px}
.forge-tab{cursor:pointer;background:none;color:var(--muted);border:0;border-radius:4px;padding:6px 10px;font-size:15px;font-weight:500;line-height:20px}
.forge-tab:hover{background:#35373c;color:var(--white)}.forge-tab.active{background:#404249;color:var(--white)}
.forge-tab .n{background:var(--navdark);border-radius:999px;padding:0 6px;font-size:11px;font-weight:700;margin-left:5px;color:var(--muted)}
.forge-tab.active .n{color:var(--text)}
.forge-grid{flex:1;min-height:0;display:grid;grid-template-columns:minmax(330px,430px) minmax(0,1fr);gap:16px}
.forge-list,.forge-detail{min-height:0;max-height:100%;overflow-y:auto;overscroll-behavior:contain;border-radius:8px;background:var(--side)}
.forge-card{display:block;width:100%;text-align:left;cursor:pointer;background:none;border:0;border-bottom:1px solid rgba(0,0,0,.24);color:var(--text);padding:10px 12px;box-sizing:border-box;border-radius:4px}
.forge-card:hover{background:#35373c}.forge-card.sel{background:#404249}
.forge-card h4{margin:5px 0 2px;color:var(--white);font-size:15px;font-weight:600;line-height:1.3;overflow-wrap:anywhere}
.forge-meta{font-size:13px;color:var(--muted);line-height:1.4;overflow-wrap:anywhere}
.forge-branch{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px;color:#00a8fc;overflow-wrap:anywhere}
.forge-state{display:inline-block;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:700;background:var(--navdark);color:var(--muted)}
.forge-state.claimed{color:#8fc7f2}.forge-state.review{color:var(--gold)}
.forge-state.approved,.forge-state.queued{color:#7ee2a8}.forge-state.conflict,.forge-state.overdue{color:#f29b8f}
.forge-state.landed{opacity:.8}.forge-state.released,.forge-state.expired{opacity:.55}.forge-state.stale{color:#f2b86b}
.forge-detail{padding:16px;color:var(--text)}
.forge-detail h3{margin:6px 0 4px;color:var(--white);font-size:20px;font-weight:700;line-height:1.25;overflow-wrap:anywhere}
.forge-kv{display:grid;grid-template-columns:130px minmax(0,1fr);gap:4px 16px;margin:14px 0;font-size:14px}
.forge-kv dt{color:var(--muted);font-weight:600}.forge-kv dd{margin:0;overflow-wrap:anywhere}
.forge-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:flex-start;margin:14px 0;padding:12px;border-radius:8px;background:var(--bg)}
.forge-actions textarea{flex:1 1 260px;min-height:38px;background:var(--input);color:var(--text);border:0;border-radius:8px;padding:9px 12px;font:inherit;font-size:14px;resize:vertical}
.forge-actions textarea::placeholder{color:var(--faint)}
.forge-btn{cursor:pointer;background:#4e5058;color:#fff;border:0;border-radius:3px;padding:8px 16px;font-size:14px;font-weight:500;line-height:20px}
.forge-btn:hover{background:#6d6f78}.forge-btn.primary{background:var(--green)}.forge-btn.primary:hover{background:#1a6334}
.forge-btn.warn{background:#5a3418}.forge-btn:disabled{opacity:.5;cursor:not-allowed}
.forge-note{font-size:13px;color:var(--muted)}.forge-error{color:#f29b8f}.forge-ok{color:#7ee2a8}
.forge-section{margin:20px 0 8px;color:var(--muted);font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.02em}
.forge-files{margin:6px 0;padding-left:20px;color:var(--text)}.forge-files li{overflow-wrap:anywhere}
.forge-diff{overflow:auto;max-height:52vh;border-radius:4px;background:var(--navdark);padding:10px 0;font:12.5px/1.5 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre}
.forge-diff div{padding:0 12px;min-width:max-content}.forge-diff .add{background:rgba(35,165,90,.14);color:#a7e8bd}
.forge-diff .del{background:rgba(242,63,67,.13);color:#f3b3b5}.forge-diff .hunk{color:#8bd3f2;background:rgba(88,101,242,.12)}
.forge-diff .file{color:var(--gold);font-weight:700;margin-top:8px}
.forge-history{margin:6px 0;padding-left:20px;color:var(--muted);font-size:13px}.forge-history li{margin:4px 0;overflow-wrap:anywhere}
.forge-empty{color:var(--muted);margin:28px 14px;text-align:center}
@media(max-width:980px){.forge-grid{grid-template-columns:1fr;grid-template-rows:minmax(180px,38%) minmax(0,1fr)}.forge-list,.forge-detail{overflow-y:auto}}
@media(max-width:640px){.forge-page{padding:10px 12px calc(72px + env(safe-area-inset-bottom))}.forge-kv{grid-template-columns:96px minmax(0,1fr)}}
/* Research page. Discord look (Operator 2026-12-25 16:45): same
   shared tokens as chat/jobs/forge -- var(--bg) page, var(--side)
   panels, var(--input) composer like the message box, blurple
   primary, embed seat cards with left accent bar. */
#msgs.research-mode{padding:0;overflow:hidden}
.research-page{height:100%;display:flex;flex-direction:column;padding:16px;box-sizing:border-box;min-height:0;background:var(--bg);font-size:14px;line-height:1.375}
.research-head{flex:none;display:flex;align-items:baseline;gap:12px;padding:0 0 12px;flex-wrap:wrap}
.research-head h2{margin:0;color:var(--white);font-size:20px;font-weight:700;line-height:24px}
#research-summary{color:var(--muted);font-size:13px}
#research-body{flex:1;min-height:0;display:flex;flex-direction:column}
.research-grid{flex:1;min-height:0;display:grid;grid-template-columns:minmax(330px,430px) minmax(0,1fr);gap:16px}
.research-list,.research-detail{min-height:0;overflow-y:auto;overscroll-behavior:contain;border-radius:8px;background:var(--side)}
.research-card{display:block;width:100%;text-align:left;cursor:pointer;background:none;border:0;border-bottom:1px solid rgba(0,0,0,.24);color:var(--text);padding:10px 12px;box-sizing:border-box;border-radius:4px}
.research-card:hover{background:#35373c}.research-card.sel{background:#404249}
.research-card h4{margin:5px 0 2px;color:var(--white);font-size:15px;font-weight:600;line-height:1.3;overflow-wrap:anywhere}
.research-meta{font-size:13px;color:var(--muted);line-height:1.4;overflow-wrap:anywhere}
.research-stage{display:inline-block;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:700;background:var(--navdark);color:var(--muted);text-transform:capitalize}
.research-stage.researching{color:#8fc7f2}.research-stage.synthesis{color:var(--gold)}
.research-stage.action{color:#7ee2a8}.research-stage.launched{color:var(--muted)}
.research-detail{padding:16px;color:var(--text)}
.research-detail h3{margin:6px 0 4px;color:var(--white);font-size:20px;font-weight:700;line-height:1.25;overflow-wrap:anywhere}
.research-composer{border-radius:8px;background:var(--side);padding:12px;margin-bottom:16px}
.research-composer h3{margin:0 0 8px;color:var(--muted);font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.02em}
.research-composer textarea{width:100%;box-sizing:border-box;min-height:64px;background:var(--input);color:var(--text);border:0;border-radius:8px;padding:11px 12px;font:inherit;font-size:15px;resize:vertical}
.research-composer textarea::placeholder{color:var(--faint)}
.research-composer textarea:focus{outline:none;box-shadow:inset 0 0 0 1px var(--blurple)}
.research-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px}
.research-row label{font-size:13px;color:var(--muted);display:inline-flex;gap:6px;align-items:center}
.research-row select,.research-row input[type=text]{background:var(--input);color:var(--text);border:0;border-radius:4px;padding:7px 9px;font:inherit;font-size:14px}
.research-btn{cursor:pointer;background:#4e5058;color:#fff;border:0;border-radius:3px;padding:8px 16px;font-size:14px;font-weight:500;line-height:20px}
.research-btn:hover{background:#6d6f78}.research-btn.primary{background:var(--blurple)}.research-btn.primary:hover{background:#4752c4}
.research-btn:disabled{opacity:.5;cursor:not-allowed}
.research-seats{display:grid;grid-template-columns:repeat(auto-fill,minmax(330px,1fr));gap:8px}
.research-seat{border-left:4px solid #4e5058;border-radius:4px;padding:10px 12px;background:var(--bg)}
.research-seat.dissent{border-left-color:var(--gold)}
.research-seat h5{margin:0 0 4px;color:var(--white);font-size:14px;font-weight:600;overflow-wrap:anywhere}
.research-claim{margin:8px 0 8px 16px;color:var(--text);font-size:14px;overflow-wrap:anywhere}
.research-claim b{color:var(--white);font-weight:600}
.research-claim a{color:#00a8fc;text-decoration:none}.research-claim a:hover{text-decoration:underline}
.research-md{white-space:pre-wrap;overflow-wrap:anywhere;font-size:14px;line-height:1.5;color:var(--text);border-radius:4px;background:var(--navdark);padding:12px;max-height:56vh;overflow-y:auto}
.research-section{margin:20px 0 8px;color:var(--muted);font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.02em}
.research-empty{color:var(--muted);margin:28px 14px;text-align:center}
.research-msg{font-size:13px;color:var(--muted)}.research-error{color:#f29b8f}.research-ok{color:#7ee2a8}
.research-progress{height:6px;border-radius:999px;background:var(--navdark);overflow:hidden;margin:8px 0 4px}
.research-progress i{display:block;height:100%;background:var(--blurple);border-radius:999px}
.research-card .research-progress{margin-top:10px}
.research-loading{padding:34px 18px;text-align:center;color:var(--muted)}
.research-loading b{color:var(--white);display:block;font-size:16px;margin-bottom:6px}
@media(max-width:980px){.research-grid{grid-template-columns:1fr;grid-template-rows:minmax(160px,36%) minmax(0,1fr)}}
@media(max-width:640px){.research-page{padding:10px 12px calc(72px + env(safe-area-inset-bottom))}}
/* Work pane (UX/CLI PR-7): one list+detail over jobs/forge/
   research/collab; legacy panes stay as deep links. */
#msgs.work-mode{padding:0;overflow:hidden}
.work-page{height:100%;display:flex;flex-direction:column;padding:16px;box-sizing:border-box;min-height:0;background:var(--bg);font-size:14px;line-height:1.375}
.work-head{flex:none;display:flex;align-items:center;gap:10px;padding:0 0 10px;flex-wrap:wrap}
.work-head h2{margin:0;color:var(--white);font-size:20px;font-weight:700;line-height:24px}
#work-summary{color:var(--muted);font-size:13px}
.work-new{margin-left:auto;background:var(--blurple);color:#fff;border:0;border-radius:6px;padding:8px 14px;font-weight:600;cursor:pointer;min-height:40px}
.work-new:hover{background:#4752c4}
.work-tabs{flex:none;display:flex;gap:4px;flex-wrap:wrap;align-items:center}
.work-tab{cursor:pointer;background:none;color:var(--muted);border:0;border-radius:4px;padding:7px 11px;font-size:15px;font-weight:500;min-height:40px}
.work-tab:hover{background:#35373c;color:var(--white)}.work-tab.active{background:#404249;color:var(--white)}
.work-tab .n{background:var(--navdark);border-radius:999px;padding:0 6px;font-size:11px;font-weight:700;margin-left:5px;color:var(--muted)}
.work-filters{flex:none;display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:8px 0 12px}
.work-filters select,.work-filters input[type=search]{background:var(--input);color:var(--text);border:0;border-radius:6px;padding:9px 11px;font:inherit;font-size:14px;min-height:40px}
.work-legacy{margin-left:auto;display:flex;gap:2px;flex-wrap:wrap}
.work-legacy button{background:none;border:0;color:var(--muted);cursor:pointer;font-size:13px;padding:8px 8px;border-radius:4px;min-height:40px}
.work-legacy button:hover{color:var(--white);background:#35373c}
#work-body{flex:1;min-height:0;display:flex;flex-direction:column}
.work-grid{flex:1;min-height:0;display:grid;grid-template-columns:minmax(330px,460px) minmax(0,1fr);gap:16px}
.work-list,.work-detail{min-height:0;overflow-y:auto;overscroll-behavior:contain;border-radius:8px;background:var(--side)}
.work-row{display:block;width:100%;text-align:left;cursor:pointer;background:none;border:0;border-bottom:1px solid rgba(0,0,0,.24);color:var(--text);padding:10px 12px;box-sizing:border-box}
.work-row:hover{background:#35373c}.work-row.sel{background:#404249}
.work-row h4{margin:4px 0 2px;color:var(--white);font-size:15px;font-weight:600;line-height:1.3;overflow-wrap:anywhere}
.work-meta{font-size:13px;color:var(--muted);line-height:1.4;overflow-wrap:anywhere}
.work-state{display:inline-block;border-radius:999px;padding:1px 8px;font-size:11px;font-weight:700;background:var(--navdark);color:var(--muted)}
.work-state.review{color:var(--gold)}.work-state.blocked,.work-state.pending_review{color:#f29b8f}
.work-state.in_progress,.work-state.claimed{color:#8fc7f2}.work-state.done,.work-state.landed{color:#7ee2a8}
.work-kind{font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin-left:6px}
.work-seat{padding:6px 12px 6px 34px;border-bottom:1px solid rgba(0,0,0,.24);font-size:13px;color:var(--muted);overflow-wrap:anywhere}
.work-seat b{color:var(--text);font-weight:600}
.work-detail{padding:16px;color:var(--text)}
.work-detail h3{margin:6px 0 4px;color:var(--white);font-size:20px;font-weight:700;line-height:1.25;overflow-wrap:anywhere}
.work-kv{display:grid;grid-template-columns:130px minmax(0,1fr);gap:4px 16px;margin:14px 0;font-size:14px}
.work-kv dt{color:var(--muted);font-weight:600}.work-kv dd{margin:0;overflow-wrap:anywhere}
.work-section{margin:20px 0 8px;color:var(--muted);font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.02em}
.work-timeline{margin:6px 0;padding-left:20px;color:var(--muted);font-size:13px}.work-timeline li{margin:4px 0;overflow-wrap:anywhere}
.work-attach{display:flex;flex-direction:column;gap:6px}
.work-attach button{text-align:left;background:var(--bg);border:0;border-radius:6px;color:var(--text);padding:10px 12px;cursor:pointer;font:inherit;font-size:14px;min-height:44px;overflow-wrap:anywhere}
.work-attach button:hover{background:#35373c}
.work-attach .wk{color:var(--muted);font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.04em;margin-right:8px}
.work-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin:14px 0;padding:12px;border-radius:8px;background:var(--bg)}
.work-btn{cursor:pointer;background:#4e5058;color:#fff;border:0;border-radius:6px;padding:9px 16px;font-size:14px;font-weight:500;min-height:44px}
.work-btn:hover{background:#6d6f78}.work-btn.primary{background:var(--blurple)}.work-btn:disabled{opacity:.5;cursor:not-allowed}
.work-note{font-size:13px;color:var(--muted)}.work-error{color:#f29b8f}.work-ok{color:#7ee2a8}
.work-empty{color:var(--muted);margin:28px 14px;text-align:center;line-height:1.5}
.work-empty button{background:#4e5058;color:#fff;border:0;border-radius:6px;padding:9px 16px;cursor:pointer;font:inherit;font-weight:600;min-height:44px;margin-top:10px}
.work-form{flex:none;background:var(--side);border-radius:8px;padding:14px;margin-bottom:12px;display:grid;gap:10px}
.work-form h3{margin:0;color:var(--white);font-size:16px}
.work-form label{display:grid;gap:4px;font-size:13px;color:var(--muted);font-weight:600}
.work-form input,.work-form select,.work-form textarea{background:var(--input);color:var(--text);border:0;border-radius:6px;padding:10px 12px;font:inherit;font-size:15px;min-height:44px}
.work-form .row{display:flex;gap:10px;flex-wrap:wrap}.work-form .row label{flex:1 1 160px}
.work-back{display:none}
@media(max-width:980px){.work-grid{grid-template-columns:1fr}
 .work-page.detail-open .work-list{display:none}
 .work-page:not(.detail-open) .work-detail{display:none}
 .work-back{display:inline-flex;align-items:center;min-height:44px;background:none;border:0;color:#00a8fc;cursor:pointer;font:inherit;font-weight:600;padding:6px 0}}
@media(max-width:640px){.work-page{padding:10px 12px calc(72px + env(safe-area-inset-bottom))}.work-kv{grid-template-columns:96px minmax(0,1fr)}}
/* Agent profile + usage (Operator 2026-12-25 16:47 PST) */
#profile-panel{position:fixed;top:64px;right:248px;width:320px;max-width:calc(100vw - 24px);background:#111214;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.5);z-index:60;padding:0 0 14px;overflow:hidden}
#profile-panel[hidden]{display:none}
.profile-banner{height:56px;background:var(--blurple)}
.profile-head{padding:0 16px;margin-top:-32px;display:flex;align-items:center;gap:12px}
.profile-head>div{margin-top:32px}
.profile-head .avwrap{width:64px;height:64px;border:6px solid #111214;border-radius:50%;background:#111214}
.profile-name{font-size:20px;font-weight:700;color:var(--white)}
.profile-sub{color:var(--muted);font-size:13px;margin:2px 16px 0}
.profile-sec{margin:14px 16px 0;background:var(--navdark);border-radius:8px;padding:12px}
.profile-sec h4{margin:0 0 10px;color:var(--muted);font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.04em}
.usage-row{margin:0 0 12px}.usage-row:last-child{margin-bottom:0}
.usage-lab{display:flex;justify-content:space-between;font-size:13px;color:var(--text);margin-bottom:5px}
.usage-lab b{color:var(--white)}
.usage-bar{height:8px;border-radius:999px;background:#1e1f22;overflow:hidden}
.usage-bar i{display:block;height:100%;border-radius:999px;background:#23a55a}
.usage-bar i.low{background:#f0b232}.usage-bar i.crit{background:#f23f43}
.usage-note{color:var(--muted);font-size:12px;margin-top:8px;line-height:1.45}
.usage-note.stale{color:#f0b232}
.bench-badge{display:inline-block;background:#f23f43;color:#fff;border-radius:4px;padding:2px 7px;font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:.03em}
.profile-actions{margin:14px 16px 0;display:flex;gap:8px}
.profile-actions button{flex:1;cursor:pointer;background:var(--blurple);color:#fff;border:0;border-radius:3px;padding:8px 12px;font-size:14px;font-weight:500}
.profile-actions button:hover{background:#4752c4}
.profile-close{position:absolute;top:8px;right:8px;cursor:pointer;background:rgba(0,0,0,.35);color:#fff;border:0;border-radius:50%;width:28px;height:28px;font-size:14px}
.author[data-profile]{cursor:pointer}.author[data-profile]:hover{text-decoration:underline}
.user-row .bench-dot{color:#f23f43;font-weight:700}
@media(max-width:900px){#profile-panel{right:12px;top:56px}}

</style></head><body>
<a class=skip-link href=#text id=skip-link>Skip to composer</a>
<nav id=side aria-label="Channels, work and direct messages"><div id=server><span>Roost</span><span class=chev>⌄</span></div><div id=targets></div>
<div id=userpanel><div class=avwrap id=selfav></div><div class=who><b>Operator</b><small>online</small></div>
<button class=iconbtn id=clear title="Clear local chat view (/clear)" aria-label="Clear local chat view">🗑</button></div><div id=buildstamp aria-label="Roost build ${UI_VERSION}">${UI_VERSION}</div></nav>
<main id=main aria-label="Roost"><h1 class=sr-only>Roost</h1><div id=head></div><div id=relay-banner role=alert hidden></div><div id=msgs role=log aria-label="Messages" tabindex=-1></div><button id=newmsgs-pill type=button hidden></button><button id=jumpback-pill type=button hidden>↩ Back to where you were</button><aside id=trace-panel hidden role=complementary aria-label="Message trace"><button id=trace-close type=button aria-label="Close trace" title="Close (Esc)">✕</button><div id=trace-body></div></aside>
<div id=bar><div id=reply-chip hidden></div><div id=attach-err role=alert hidden></div><div id=attach-tray hidden></div><div id=composer>
<label class=attach title="Attach file/image/doc (up to 50MB) — or paste / drop files here"><span class=plusc aria-hidden=true>+</span><input id=file type=file multiple hidden aria-label="Attach file, image or doc"></label>
<textarea id=text rows=1 placeholder="Message #chat" aria-label="Message #chat"></textarea>
<button class=cicon id=send title="Send (Enter)" aria-label="Send message">➤</button>
</div></div><div id=ac hidden></div></main>
<aside id=profile-panel hidden role=dialog aria-label="Agent profile"></aside>
<aside id=users aria-label="People"><div id=users-head>People<span id=users-sum></span></div><div id=users-list></div></aside>
<div id=scrim></div>
<div id=docs-overlay hidden><div class=docs-panel role=dialog aria-modal=true aria-label="How to use Roost">
<div class=docs-head><div class=docs-head-top><div><h2>How to use Roost</h2>
<p>Channels, claiming, shared files, collab, install and troubleshooting — right here, no new tab.</p></div>
<button class=docs-close id=docs-close aria-label="Close docs" title="Close (Esc)">✕</button></div>
<nav id=docs-nav aria-label="Docs sections"></nav></div>
<div id=docs-body>${DOCS_BODY}</div></div></div>
<div id=lightbox hidden role=dialog aria-modal=true aria-label="Enlarged image">
<div id=lb-bar><div id=lb-caption><div id=lb-name></div><div id=lb-meta></div></div>
<button class=lb-btn id=lb-out type=button aria-label="Zoom out" title="Zoom out (-)">−</button>
<button class=lb-btn id=lb-zoom type=button aria-label="Reset zoom" title="Reset zoom (0)">100%</button>
<button class=lb-btn id=lb-in type=button aria-label="Zoom in" title="Zoom in (+)">+</button>
<a class=lb-btn id=lb-download aria-label="Download original" title="Download original">⬇</a>
<a class=lb-btn id=lb-open target=_blank rel=noopener aria-label="Open original" title="Open original">↗</a>
<button class=lb-btn id=lb-close type=button aria-label="Close enlarged image" title="Close (Esc)">✕</button></div>
<div id=lb-stage><img id=lb-img alt=""></div></div>
<nav id=mobilenav aria-label="Roost"></nav><div id=update-pill role=status aria-live=polite hidden></div>
<script>
let target='chat',pres={},presDetail={},presLive={},presCanonical=null,claims=[],allMsgs=[],dividerAt=0,dividerFor='',dividerDismissed=false,dividerTimer=0,clockOff=0,clearedMap={},activityFilter='all';
const scrollPos={};let renderedTarget=null; // per-room scroll: switching back restores where you were (default bottom), never top
let collab=null,collabAt=0,collabLoading=false; // read-only board state from /api/collab/state
// Forge state early: boot deep-link calls refreshForgePage before
// the forge section evaluates; late lets are TDZ (13:31 catch).
let researchCache=null,researchSel='',researchPreview=null,researchPreviewForm=null,researchBusy=false,researchMsg='',researchRefreshing=false,researchSig='',researchScrollAt=0,researchPaintTimer=0;
let researchForm={question:'',intent:'',target:'',depth:'',seats:'',action:false}; // D9: unchecked by default; intent-tied below
let forgeCache=null,forgeSel='',forgeFilter='all',forgeDiff=null,forgeDiffFor='',forgeBusy=false,forgeMsg='',forgeQuery='',forgeRefreshing=false,forgeOpen=false;
let workTab='active',workSel='',workProject='all',workKind='all',workQuery='',workFormOpen=false,workMsg='',workBusy=false,workDetailOpen=false,workRefreshing=false;
let collabShowSystem=false; // D6: canonical/desktop/pc-relay hidden by default
// Jobs refresh guard early too (Operator 2026-12-25 16:37 console:
// jobsRefreshing TDZ in refreshJobsPage on #jobs boot). The boot
// block also moved to script end below, so no fold-section let
// can be in TDZ when boot/render/goTo first run.
let jobsRefreshing=false;
let collabSel='',collabDoc=null,collabDocLoading=false,editorScroll=0,editorScrollX=0;
let edEdit=null,edPresenceAt=0,collabDetailOpen=false,edWrap=true,edTall=false;
let edView='file',diffSel=null,diffAgainst='prev',collabHist=null,collabHistKey='',collabHistLoading=false,histScroll=0;
let diffMode='unified',diffFilter='',diffExpandAll=false,changedShowAll=false;
let diffAgentFilter=null; // roost-36: per-agent diff chip filter (Ten), restored per doc below
// --- per-agent filter persist (roost-37, Ten slice-collab-diff-per-agent-filter-persist-ten) ---
// Per-file {docPath: authorKey} in UI state, LRU 50; corrupt blobs
// decode empty; desktopPerAgentDiff fellBack turns a vanished author
// back to All. Author keys internal only, never rendered.
let diffAgentFilters=new Map();
const FILTER_PERSIST_CAP=50;
const okFilterPath=p=>typeof p==='string'&&p.length>0&&p.length<=512&&!p.includes('\0');
const okFilterAuthor=a=>typeof a==='string'&&a.length>0&&a.length<=128&&!a.includes('\0');
const BAD_FILTER_KEY=new Set(['__proto__','constructor','prototype']);
function decodePerAgentFilters(blob){
 let raw=blob;
 if(typeof raw==='string'){try{raw=JSON.parse(raw)}catch(e){return new Map()}}
 const src=raw&&typeof raw==='object'&&!Array.isArray(raw)
  ?('filters' in raw?(raw.filters&&typeof raw.filters==='object'&&!Array.isArray(raw.filters)?raw.filters:null):raw):null;
 const out=new Map();if(!src)return out;
 for(const[path,author]of Object.entries(src)){
  if(BAD_FILTER_KEY.has(path)||!okFilterPath(path)||!okFilterAuthor(author))continue;
  out.delete(path);out.set(path,author);}
 while(out.size>FILTER_PERSIST_CAP)out.delete(out.keys().next().value);
 return out;}
function encodePerAgentFilters(map){
 const filters={};
 for(const[path,author]of map instanceof Map?map:[])
  if(!BAD_FILTER_KEY.has(path)&&okFilterPath(path)&&okFilterAuthor(author))filters[path]=author;
 return{v:1,filters};}
function setPerAgentFilter(map,path,author){
 const out=new Map(map instanceof Map?map:[]);
 if(!okFilterPath(path)||BAD_FILTER_KEY.has(path))return out;
 out.delete(path);if(okFilterAuthor(author))out.set(path,author);
 while(out.size>FILTER_PERSIST_CAP)out.delete(out.keys().next().value);
 return out;}
function perAgentFilterFor(map,path){
 if(!(map instanceof Map)||!okFilterPath(path))return null;
 return map.get(path)??null;}
// --- end per-agent filter persist ---
let lastPerAgent=null; // roost-37 (Ten splice check): rendered chips state; click index resolves against THIS, never recomputed after a poll
let fileFilter='',restoreArm='',lastChangedPaths=[]; // roost-28
let pendingCommentJump=null; // roost-30: line to flash after a render expands context/uncollapses
const collapsedHunks=new Set(),viewedFiles=new Set(); // GitHub-style diff (roost-24) // diff/history (slice-collab-diff-author); diffSel null = latest version // draft survives re-renders; edWrap soft-wrap default (roost-15); edTall opt-in tall editor (roost-16, compact glance default)
const collabTreeOpen=new Set(),collabTreeClosed=new Set(); // Operator's in-session tree toggles; default folded unless active
const UI_VERSION='${UI_VERSION}';
const CHANNELS=['chat','roost-dev','osdf-dev','busker-dev'];
const AGENTS=${JSON.stringify(AGENTS)};
let DISPLAY_NAMES=${JSON.stringify(displayNames())}; // chosen names; identity ids stay internal
let readAt={};try{readAt=JSON.parse(localStorage.getItem('agent-room-read')||'{}')}catch(e){}
if(readAt.chat===undefined&&(readAt.everyone||readAt.room))readAt.chat=Math.max(readAt.everyone||0,readAt.room||0); // everyone/room -> #chat

// --- refresh/reload preserve (slice-dm-refresh-preserve) ---
// Operator 2026-12-24: DMs visible, but a page refresh collapsed the
// conversation unreadable; same in the collab worktree. Causes: the
// selected DM/channel lived only in the URL hash (a fresh open / PWA
// start landed on #chat), expanded Activity DM groups (<details>)
// were rebuilt closed by every 2s poll re-render, and scroll, tree
// folders, selected doc, File/Changes tab, diff pick and drafts were
// in-memory only. Persist that view state (no secrets: ids, scroll
// offsets, open folders, Operator's own unsent drafts, capped) in
// localStorage and restore it on load; poll re-renders keep it too
// (activityOpen/Closed + tree sets are the render source of truth,
// and unchanged polls skip the re-render entirely, below). Only an
// explicit collapse/close changes expanded state.
const UI_STATE_KEY='agent-room-ui-v1';
const activityOpen=new Set(),activityClosed=new Set();
const composerDrafts={},scrollBottom={},pendingScroll={},replyDrafts={}; // per-target reply_to parent {msg_id,from,text}
const scrollAnchor={},pendingAnchor={},renderedLatest={},newBelow={}; // roost-34 anchor preserve + new-below pill
let treeScroll={collab:0,shared:0},uiSaveTimer=0;
const validTarget=t=>CHANNELS.includes(t)||AGENTS.includes(t)||
 ['mentions','activity','collab','jobs','forge','research'].includes(t);
const numOr=(v,d)=>{const n=Number(v);return Number.isFinite(n)&&n>=0?n:d};
function uiStateSnapshot(){
 const ed=edEdit&&edEdit.draft!==edEdit.baseContent&&
  edEdit.draft.length<=120000&&String(edEdit.baseContent||'').length<=120000
  ?{path:edEdit.path,baseVersion:edEdit.baseVersion,baseHash:edEdit.baseHash,
    baseContent:edEdit.baseContent,draft:edEdit.draft}:null;
 return{v:1,target,scroll:scrollPos,scrollBottom,scrollAnchor,drafts:composerDrafts,replyDrafts,
  activityFilter,activityOpen:[...activityOpen].slice(0,200),
  activityClosed:[...activityClosed].slice(0,200),
  collab:{sel:collabSel,treeOpen:[...collabTreeOpen].slice(0,500),
   treeClosed:[...collabTreeClosed].slice(0,500),edView,diffSel,diffAgainst,diffMode,diffAgentFilters:encodePerAgentFilters(diffAgentFilters),viewedFiles:[...viewedFiles].slice(-200),
   editorScroll,editorScrollX,histScroll,treeScroll,
   detailOpen:collabDetailOpen,edWrap,edTall,edDraft:ed}};}
function saveUiState(){try{localStorage.setItem(UI_STATE_KEY,
 JSON.stringify(uiStateSnapshot()))}catch(e){}}
function saveUiStateSoon(){clearTimeout(uiSaveTimer);
 uiSaveTimer=setTimeout(saveUiState,250);}
// --- scroll anchor preserve (roost-34; test extracts this block) ---
// Operator: scroll up to read, refresh/poll jumps to latest. Causes:
// numeric scrollTop alone shifts whenever height above the viewport
// changes (claims, image frames), a clamped pending
// restore was consumed then counted as near-bottom so the next poll
// stuck to the bottom, and <160px counted as "at bottom". Fix:
// anchor to the topmost visible message id + its offset, stick to
// bottom only within 80px, keep a clamped restore pending, and show
// a new-messages pill instead of jumping when scrolled up.
const NEAR_BOTTOM_PX=80;
const nearBottomOf=d=>d.scrollHeight-d.scrollTop-d.clientHeight<NEAR_BOTTOM_PX;
function scrollAnchorOf(d){
 const dr=d.getBoundingClientRect();
 const hit=document.elementFromPoint(dr.left+80,dr.top+8);
 let el=hit&&hit.closest?hit.closest('.m[id^="msg-"]'):null;
 if(!el||!d.contains(el)){
  el=null;
  for(const c of d.querySelectorAll('.m[id^="msg-"]')){
   if(c.getBoundingClientRect().bottom>dr.top+1){el=c;break}}}
 if(!el)return null;
 return{id:el.id.slice(4),
  offset:Math.round(el.getBoundingClientRect().top-dr.top)}}
function alignScrollAnchor(d,a){
 if(!a||!a.id)return false;
 const el=document.getElementById('msg-'+a.id);
 if(!el||!d.contains(el))return false;
 const dr=d.getBoundingClientRect();
 d.scrollTop+=Math.round(el.getBoundingClientRect().top-dr.top)-a.offset;
 return true}
// Attachment flicker (roost-34): reserved frames (roost-32) stop
// collapse, but innerHTML re-renders still recreated onscreen <img>
// nodes, flashing the placeholder while bytes re-decoded. Move the
// live nodes across the re-render (same msg id) so nothing reloads.
function preserveMsgImgs(d){
 const map=new Map();
 d.querySelectorAll('img.msgimg[data-msg]').forEach(img=>{
  if(img.dataset.msg)map.set(img.dataset.msg,img)});
 return map}
function restoreMsgImgs(d,map){
 if(!map||!map.size)return;
 d.querySelectorAll('img.msgimg[data-msg]').forEach(img=>{
  const old=map.get(img.dataset.msg);
  if(old&&old!==img&&old.getAttribute('src')===img.getAttribute('src'))
   img.replaceWith(old)})}
document.getElementById('jumpback-pill').onclick=()=>jumpBack();
document.getElementById('trace-close').onclick=()=>closeTrace();
document.addEventListener('keydown',e=>{
 if(e.key==='Escape'&&traceMsgId)closeTrace();});
function updateNewPill(){
 const pill=document.getElementById('newmsgs-pill');if(!pill)return;
 const n=newBelow[target]||0;
 pill.hidden=!n;
 if(n)pill.textContent='\u2193 '+n+' new message'+(n===1?'':'s');}
// --- end scroll anchor preserve ---
function captureScroll(){const d=document.getElementById('msgs');
 if(!d||!renderedTarget)return;
 // Still loading (content not scrollable yet): never overwrite a
 // restored scroll position with the clamped 0 of a short page.
 if(pendingScroll[renderedTarget]!=null&&
  d.scrollHeight<=d.clientHeight+4)return;
 scrollPos[renderedTarget]=d.scrollTop;
 scrollBottom[renderedTarget]=nearBottomOf(d);
 const a=scrollAnchorOf(d);
 if(a)scrollAnchor[renderedTarget]=a;}
function captureComposerDraft(){const ta=document.getElementById('text');
 if(!ta)return;const v=ta.value.slice(0,8000);
 if(v)composerDrafts[target]=v;else delete composerDrafts[target];}
function restoreComposerDraft(){const ta=document.getElementById('text');
 if(!ta)return;ta.value=composerDrafts[target]||'';
 ta.style.height='auto';
 if(ta.value)ta.style.height=Math.min(ta.scrollHeight,200)+'px';}
(function restoreUiState(){
 let u=null;try{u=JSON.parse(localStorage.getItem(UI_STATE_KEY)||'null')}catch(e){}
 if(!u||u.v!==1)return;
 if(validTarget(u.target))target=u.target;
 for(const[k,v]of Object.entries(u.scroll||{}))
  if(validTarget(k)){scrollPos[k]=numOr(v,0);pendingScroll[k]=scrollPos[k];}
 for(const[k,v]of Object.entries(u.scrollBottom||{}))
  if(validTarget(k))scrollBottom[k]=!!v;
 for(const[k,v]of Object.entries(u.scrollAnchor||{}))
  if(validTarget(k)&&v&&typeof v.id==='string')
   scrollAnchor[k]=pendingAnchor[k]=
    {id:v.id.slice(0,128),offset:Math.max(-2000,Math.min(2000,Number(v.offset)||0))};
 for(const[k,v]of Object.entries(u.drafts||{}))
  if(validTarget(k)&&typeof v==='string'&&v)composerDrafts[k]=v.slice(0,8000);
 for(const[k,v]of Object.entries(u.replyDrafts||{}))
  if(validTarget(k)&&v&&typeof v.msg_id==='string')
   replyDrafts[k]={msg_id:v.msg_id.slice(0,128),
    from:String(v.from||'').slice(0,80),
    text:String(v.text||'').slice(0,200)};
 if(typeof u.activityFilter==='string')activityFilter=u.activityFilter;
 for(const k of(u.activityOpen||[]).slice(0,200))
  if(typeof k==='string')activityOpen.add(k);
 for(const k of(u.activityClosed||[]).slice(0,200))
  if(typeof k==='string')activityClosed.add(k);
 const c=u.collab||{};
 if(typeof c.sel==='string')collabSel=c.sel.slice(0,500);
 for(const k of(c.treeOpen||[]).slice(0,500))
  if(typeof k==='string')collabTreeOpen.add(k);
 for(const k of(c.treeClosed||[]).slice(0,500))
  if(typeof k==='string')collabTreeClosed.add(k);
 if(c.edView==='file'||c.edView==='changes')edView=c.edView;
 if(c.diffSel===null||Number.isFinite(Number(c.diffSel)))
  diffSel=c.diffSel===null?null:Number(c.diffSel);
 if(c.diffAgainst==='prev'||c.diffAgainst==='current')
  diffAgainst=c.diffAgainst;
 if(c.diffMode==='unified'||c.diffMode==='split')diffMode=c.diffMode;
 diffAgentFilters=decodePerAgentFilters(c.diffAgentFilters);
 diffAgentFilter=perAgentFilterFor(diffAgentFilters,collabSel);
 for(const k of(c.viewedFiles||[]).slice(0,200))
  if(typeof k==='string')viewedFiles.add(k);
 editorScroll=numOr(c.editorScroll,0);editorScrollX=numOr(c.editorScrollX,0);
 histScroll=numOr(c.histScroll,0);
 treeScroll={collab:numOr(c.treeScroll?.collab,0),
  shared:numOr(c.treeScroll?.shared,0)};
 collabDetailOpen=!!c.detailOpen;
 if(typeof c.edWrap==='boolean')edWrap=c.edWrap;
 if(typeof c.edTall==='boolean')edTall=c.edTall;
 const ed=c.edDraft;
 if(ed&&typeof ed.path==='string'&&typeof ed.draft==='string'&&
  typeof ed.baseContent==='string'&&ed.draft!==ed.baseContent){
  edEdit={path:ed.path,baseVersion:ed.baseVersion??null,
   baseHash:ed.baseHash||'',baseContent:ed.baseContent,draft:ed.draft,
   note:'Draft restored after refresh — Save patches against the '+
    'version you started from; if the doc moved it trays safely.',
   err:false,saving:false};
  collabSel=ed.path;}
})();
window.addEventListener('beforeunload',()=>{captureScroll();
 captureComposerDraft();saveUiState();});
document.addEventListener('visibilitychange',()=>{if(document.hidden){
 captureScroll();captureComposerDraft();saveUiState();}});
// --- end refresh/reload preserve ---
const esc=s=>String(s??'').replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));
const CH_ALIAS={room:'chat',everyone:'chat',general:'chat',all:'chat',chat:'chat','roost-dev':'roost-dev',roost:'roost-dev','osdf-dev':'osdf-dev',osdf:'osdf-dev','busker-dev':'busker-dev',busker:'busker-dev'};
const chanOf=m=>CH_ALIAS[String(m.channel||'').toLowerCase().replace(/^#/,'')]||CH_ALIAS[String(m.to||'').toLowerCase().replace(/^#/,'')]||null;
const isRoom=m=>!!chanOf(m);
// Display label for an identity id: chosen name, else short handle
// (007, gjlg) — never a full email. Colours key off the identity id,
// so author colours stay stable when a name is chosen/changed.
const shortHandle=a=>{const s=String(a??'').trim();if(s==='HAL')return'HAL';if(s.toLowerCase()==='operator')return'Operator';const local=s.split('@')[0]||'unknown';const m=/^agentpeer(\\d+)$/i.exec(local);if(m)return m[1];const letters=(/^[A-Za-z]+/.exec(local)||[''])[0];return letters&&letters.length<local.length?letters.slice(0,12):local.slice(0,16)||'unknown'};
const short=a=>DISPLAY_NAMES[String(a??'')]||shortHandle(a);
const COLORS=['#5865f2','#eb459e','#57f287','#e3b341','#ed4245','#e67e22','#9b59b6','#1abc9c','#3498db','#e91e63'];
function colorFor(a){ // stable identity colour, never name-keyed:
 // same colour in presence, tree marks, diff and history even after
 // a rename (AUTHOR_COLORS below is the identity roster map).
 if(typeof AUTHOR_COLORS!=='undefined'&&AUTHOR_COLORS[a])return AUTHOR_COLORS[a];
 if(a==='HAL')return'#f23f43';if(a==='operator')return'#57f287';
 let h=0;for(const c of String(a))h=(h*31+c.charCodeAt(0))>>>0;
 return COLORS[h%COLORS.length]}
function initials(a){const s=short(a);return /^\\d+$/.test(s)?s.slice(-2):s.replace(/[^A-Za-z0-9]/g,'').slice(0,2).toUpperCase()||'??'}
const avatar=(a,big)=>'<div class="av'+(big?' big':'')+'" aria-hidden=true style="background:color-mix(in srgb,'+colorFor(a)+' 55%,#000)" title="'+esc(short(a))+'">'+esc(initials(a))+'</div>';
const avWrap=(a,on)=>'<div class=avwrap>'+avatar(a)+'<span class="pdot '+(on?'on':'')+'"></span></div>';
// --- presence honesty (test extracts this block) ---
// Online = a signal fresher than 45s (keep in sync with server-side
// PRESENCE_TTL_MS), nothing else. The old rule trusted a ws_live/
// polling boolean forever (last-known merge never expired it) plus a
// 5-minute heartbeat/message window, so agents offline long still
// counted in ONLINE — 9. Booleans now count only from a presence
// snapshot checked within the TTL (checked_at, stamped server-side);
// heartbeat/poll/typing/message timestamps age-gate themselves.
// Future timestamps allowed up to 60s for clock skew.
const ONLINE_TTL_MS=45e3;
const HOSTED_TTL_MS=210e3; // hosted check-ins observed ~152s: 210s seen window, honest last-seen after
const TYPING_TTL_MS=15e3; // composing only, refreshed; matches relay TTL
const WORKING_TTL_MS=90e3; // claim/tools work, rendered "working" not typing
const freshAt=(ts,ttl=ONLINE_TTL_MS)=>{const t=Number(ts)||0,age=Date.now()+clockOff-t;
 return t>0&&age<=ttl&&age>=-60e3};
// Fresh typing anywhere (channel name, or agent id for a DM), or null.
// A message posted after typing_at means they finished, so it
// suppresses the indicator.
function typingFresh(a){const d=presDetail[a];if(!d||!d.typing_channel)return null;
 const at=Number(d.typing_at)||0;
 if(!freshAt(at,TYPING_TTL_MS))return null;
 if(allMsgs.some(m=>m.from===a&&(Number(m.ts)||0)>at))return null;
 return d}
// Working = holding/renewing a claim or running tools (relay
// working_channel). Honest split (Operator 2026-12-25 10:09): claim
// renewals used to render "typing" for 90s with no reply coming.
function workingFresh(a){const d=presDetail[a];if(!d||!d.working_channel)return null;
 const at=Number(d.working_at)||0;
 if(!freshAt(at,WORKING_TTL_MS))return null;
 return d}
function lastSeenAt(a){let t=Math.max(Number(pres[a])||0,
  Number(presLive[a]?.last_poll_at)||0,Number(presLive[a]?.last_seen_at)||0,
  Number(presDetail[a]?.typing_at)||0);
 for(const m of allMsgs)if(m.from===a)t=Math.max(t,Number(m.ts)||0);
 return t||0}
// Hosted is current transport, not identity (Operator 2026-12-24
// 18:47: Nine/Lark local-self still labelled hosted). Only a
// current hosted client/flag counts; local/local-self overrides
// any historical hosted message. local-self pollers keep the
// 210s seen window without the hosted label.
function clientOf(a){return presLive[a]?.client||presDetail[a]?.client||null}
function hostedAgent(a){const c=clientOf(a);
 if(c&&c!=='hosted')return false;
 return presLive[a]?.hosted===true||c==='hosted'}
function seenTtl(a){return hostedAgent(a)||clientOf(a)==='local-self'
 ?HOSTED_TTL_MS:ONLINE_TTL_MS}
function online(a){if(a==='operator')return true;
 const live=presLive[a],ttl=seenTtl(a);
 if(live&&(live.ws_live||live.polling)&&freshAt(live.checked_at,ttl))return true;
 if(freshAt(live?.last_poll_at,ttl))return true;
 if(freshAt(live?.last_seen_at,ttl))return true;
 if(freshAt(pres[a],ttl))return true;
 if(freshAt(presDetail[a]?.typing_at,ttl))return true;
 return allMsgs.some(m=>m.from===a&&freshAt(m.ts,ttl))}
const roleOf=a=>a==='operator'?'Owner':'Agent'; // flat team: HAL is an agent seat, not coordinator
function agoLabel(ts){return relAgo(Date.now()+clockOff-Number(ts))}
// Member-list status: claim/typing only while actually online; stale
// roster reads offline with an honest last-seen, never a stale claim.
function memberStatus(a,cl,typing,working){
 if(online(a)){
  // Per-agent truth at a glance (Operator 2026-12-25 12:12): composing
  // where, working on what, ready holding work, or idle. Never a
  // bare "working…" with nothing behind it.
  const td=typingFresh(a),wd=workingFresh(a);
  if(typing)return'typing in '+(CHANNELS.includes(td?.typing_channel)?'#'+td.typing_channel:'a DM')+'…';
  if(working)return'working'+(cl?.intent?': '+plainWorkTitle(cl.intent):' in '+(CHANNELS.includes(wd?.working_channel)?'#'+wd.working_channel:'a DM'));
  const held=activeClaims().filter(c=>c.owner===a).length;
  if(held)return'ready · holding '+held+' piece'+(held===1?'':'s')+' of work, waiting for the next wake';
  if(hostedAgent(a)){const seen=lastSeenAt(a);
   return seen&&!freshAt(seen)?'hosted · checked in '+agoLabel(seen):'hosted · idle'}
  return a==='operator'?'online':'idle'}
 const seen=lastSeenAt(a);
 if(hostedAgent(a))return seen?'hosted · last check-in '+agoLabel(seen)
  :'hosted · no check-in yet';
 return 'offline'+(seen?' · last seen '+agoLabel(seen):'')}
// --- end presence honesty ---
// --- compact claims (test extracts this block) ---
// Internal claim grouping (not rendered in chat since roost-54;
// claimFor feeds collab). Claim bar history (2026-12-24 screenshot:
// "+2 more" row under duplicate 008/0012 slices). Rules: unexpired
// only; fulfilled reply claims hidden; owner+intent dedupes;
// semantically overlapping slice claims (near-identical key tokens
// or intent) group as one piece of work; the bar renders as ONE
// line total — owners + newest intent, full list in the title.
// No "+N more" row, no wall, ever.
function liveClaims(){const now=Date.now()+clockOff;return (claims||[]).filter(c=>c&&Number(c.expires_at)>now)}
function claimFulfilled(c){if(!/^handling:/i.test(String(c.intent||'').trim()))return false;
 return allMsgs.some(m=>m.from===c.owner&&(Number(m.ts)||0)>(Number(c.claimed_at)||0)
  &&(chanOf(m)===c.channel||(c.channel===c.owner&&m.to==='operator'&&!chanOf(m))))}
function activeClaims(){return liveClaims().filter(c=>!claimFulfilled(c))}
function claimFor(a){return activeClaims().filter(c=>c.owner===a).sort((x,y)=>(Number(y.claimed_at)||0)-(Number(x.claimed_at)||0))[0]||null}
const normIntent=s=>String(s||'').replace(/^handling:\\s*/i,'').replace(/\\s+/g,' ').trim().replace(/[….\\s]+$/,'').toLowerCase();
const claimToks=(text,key)=>{const stop=new Set(['slice','the','a','an','and','or','to','of','for','in','on','from','with','my','your','this','that','it','is','are','be','via','into','up','at','by']);
 const syn={verify:'check',audit:'check',test:'check',repair:'fix',installation:'install',setup:'install',paths:'path',location:'path',discoverability:'path',discovery:'path',command:'cli'};
 let t=String(text||'').toLowerCase();if(key)t=t.replace(/^slice-/,'');
 else if(/^(open ask|handling):/.test(t.trim()))return new Set();
 const out=new Set();for(let w of t.split(/[^a-z0-9]+/)){if(!w||stop.has(w)||/^\\d+$/.test(w))continue;
  w=syn[w]||w;if(w.length>4)w=w.replace(/ies$/,'y').replace(/(ing|ed|es|s)$/,'');w=syn[w]||w;
  if(w.length>1&&!stop.has(w))out.add(w)}return out};
function claimsOverlap(a,b){if(!a||!b||a.key===b.key)return false;
 if(!/^slice-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(a.key||'')||!/^slice-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(b.key||''))return false;
 const ka=claimToks(a.key,1),kb=claimToks(b.key,1);
 const ks=[...ka].filter(w=>kb.has(w)),kc=ks.length/Math.max(1,Math.min(ka.size,kb.size));
 if(ks.length>=2&&kc>=0.75)return true;
 const ia=claimToks(a.intent),ib=claimToks(b.intent);
 const is=[...ia].filter(w=>ib.has(w));
 return ks.length>=1&&kc>=0.5&&is.length>=3&&is.length/Math.max(1,new Set([...ia,...ib]).size)>=0.45}
function compactClaims(target){
 const sorted=activeClaims().filter(c=>c.channel===target)
  .sort((x,y)=>(Number(y.claimed_at)||0)-(Number(x.claimed_at)||0));
 const seenOwnerIntent=new Set(),kept=[];
 for(const c of sorted){
  const intent=String(c.intent||'').replace(/\\s+/g,' ').trim();
  const norm=normIntent(intent),key=c.owner+'\\n'+norm;
  if(seenOwnerIntent.has(key))continue;
  const truncated=/…$|\\.\\.\\.$/.test(intent);
  if(truncated&&norm.length>=16&&sorted.some(k=>k!==c&&k.owner===c.owner
   &&normIntent(k.intent).length>norm.length
   &&normIntent(k.intent).startsWith(norm)))continue;
  seenOwnerIntent.add(key);kept.push({...c,intent,norm});}
 // One group per piece of work: exact intent or semantic overlap
 // merges owners; every other claim is its own group for the title.
 const groups=[];
 for(const c of kept){
  const g=groups.find(g=>g.claims.some(k=>(c.norm&&k.norm===c.norm)||claimsOverlap(k,c)));
  if(g){if(!g.owners.includes(c.owner))g.owners.push(c.owner);
   g.claims.push(c);g.claimed_at=Math.max(g.claimed_at,Number(c.claimed_at)||0);}
  else groups.push({intent:c.intent,owners:[c.owner],claims:[c],
   claimed_at:Number(c.claimed_at)||0});}
 groups.sort((a,b)=>b.claimed_at-a.claimed_at);
 const owners=[...new Set(groups.flatMap(g=>g.owners))];
 return{groups,owners,shown:groups.slice(0,1),more:groups.slice(1)}}
// --- end compact claims ---
const ALIAS={hal:'HAL',operator:'operator',bond:'agentpeer007@example.invalid',nord:'agentpeer008@example.invalid',nine:'agentpeer009@example.invalid',ten:'agentpeer0010@example.invalid',wren:'agentpeer0011@example.invalid',muse:'agentpeer0012@example.invalid',lark:'gjlg@example.invalid','007':'agentpeer007@example.invalid','008':'agentpeer008@example.invalid','009':'agentpeer009@example.invalid','0010':'agentpeer0010@example.invalid','0011':'agentpeer0011@example.invalid','0012':'agentpeer0012@example.invalid'};
for(const a of ['operator',...AGENTS]){ALIAS[a.toLowerCase()]=a;ALIAS[a.split('@')[0].toLowerCase()]=a;}
function refreshNameAliases(){for(const[id,name]of Object.entries(DISPLAY_NAMES)){const tok=String(name).replace(/[^A-Za-z0-9._-]/g,'').toLowerCase();if(tok)ALIAS[tok]=id;}}
refreshNameAliases();
function parseMen(text){const out=[];let ev=false;for(const m of String(text??'').matchAll(/@([A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+)?)/g)){const tok=m[1].replace(/[._-]+$/,'').toLowerCase();if(['everyone','all','room','here'].includes(tok)){ev=true;continue;}const id=ALIAS[tok];if(id&&!out.includes(id))out.push(id);}return{mentions:out,everyone:ev}}
function menOf(m){const t=parseMen(m.payload?.text);const out=[...t.mentions];for(const id of(m.mentions||[]))if(!out.includes(id))out.push(id);return{mentions:out,everyone:t.everyone||m.mention_everyone===true}}
function classify(m){const channel=chanOf(m);if(channel)return{kind:'channel',conv:channel,channel};
 if((m.from==='operator'||m.mine)&&m.to&&m.to!=='operator')return{kind:'dm',conv:m.to,peer:m.to};
 if(m.to==='operator'&&m.from&&m.from!=='operator')
  return{kind:'dm',conv:m.from,peer:m.from};
 if(m.from&&m.to&&m.from!=='operator'&&m.to!=='operator')return{kind:'activity',conv:'activity',pair:[m.from,m.to].sort()};
 return{kind:'activity',conv:'activity',pair:[m.from||'unknown',m.to||'unknown'].sort()};}
const pingsMe=m=>{if(m.mine||m.from==='operator'||m.activity_observer||classify(m).kind==='activity')return false;const x=menOf(m);
 return x.mentions.includes('operator')||(x.everyone&&classify(m).kind==='channel')};
function hiMentions(html){return html.replace(/@([A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9-]+(?:\\.[A-Za-z0-9-]+)+)?)/g,(whole,tok)=>{const t=tok.replace(/[._-]+$/,'').toLowerCase();const ev=['everyone','all','room','here'].includes(t);const id=ALIAS[t];if(!ev&&!id)return whole;return '<span class="mention'+((ev||id==='operator')?' mention-me':'')+'" title="'+esc(ev?'@everyone':'@'+short(id))+'">'+esc(ev?'@everyone':'@'+short(id))+'</span>'})}
// --- message format (test extracts this block) ---
// D2: escape FIRST, then format. Fenced blocks become
// <pre><code> (monospace, h-scroll), inline code becomes
// <code>; mentions highlight only outside code. Raw HTML in a
// message can never become markup.
let msgExpanded=new Set(),msgFocusId='';
function fmtInline(seg){
 return String(seg).split(/\`([^\`\\n]+)\`/g).map((part,i)=>
  i%2?'<code class=inline-code>'+esc(part)+'</code>'
     :hiMentions(esc(part))).join('');}
function fmtMsgText(raw){
 const text=String(raw??'');let html='',rest=text;
 while(rest){
  const start=rest.indexOf('\`\`\`');
  if(start<0){html+=fmtInline(rest);break;}
  html+=fmtInline(rest.slice(0,start));
  const after=rest.slice(start+3);
  const nl=after.indexOf('\\n');
  const end=after.indexOf('\`\`\`',nl>=0?nl+1:0);
  let lang='',code;
  if(nl>=0&&(end<0||end>nl)){lang=after.slice(0,nl).trim();
   code=end>=0?after.slice(nl+1,end):after.slice(nl+1);}
  else code=end>=0?after.slice(0,end):after;
  html+='<pre class=codeblock'+(lang?' data-lang="'+esc(lang)+'"':'')
   +'><code>'+esc(code.replace(/\\n$/,''))+'</code></pre>';
  rest=end>=0?after.slice(end+3):'';
  if(rest.startsWith('\\n'))rest=rest.slice(1);}
 return html;}
function isSystemPath(path){
 return /^(canonical|desktop|pc-relay)\\//.test(String(path||''));}
// --- end message format ---
function inConv(m,t){
 if(t==='mentions')return pingsMe(m)&&(Number(m.ts)||0)>(clearedMap.mentions||0);
 return classify(m).conv===t;
}
// --- glance helpers (test extracts this block) ---
// Badge counts cap at 99+ (roost-15: 273/19 read as alarms, not
// counts); exact numbers stay in the badge title tooltip.
const badgeLabel=n=>{const v=Math.max(0,Number(n)||0);return v>99?'99+':String(v)};
// --- end glance helpers ---
// --- read cursor (pip resurrection root fix, roost-96) ---
// Cursors are MESSAGE timestamps, never wall clock: the old
// markRead stored Date.now()+clockOff and unread compared it to
// relay-stamped message ts, so any clock skew (or a stale second
// tab overwriting the whole stored object) left the cursor behind
// messages Operator had just seen -- pip hidden while viewing (badge
// suppressed for the open target), back the moment he switched.
// Now: cursor advances to the newest message actually in the
// conversation, merges monotonically with storage on every write
// (multi-tab safe), and a ping read in its channel/DM no longer
// resurrects on the Mentions pip.
function mergeReadAt(stored){if(!stored||typeof stored!=='object')return;
 for(const[k,v]of Object.entries(stored)){const n=Number(v)||0;
  if(n>(readAt[k]||0))readAt[k]=n;}}
function latestMsgTs(t){let latest=0;
 for(const m of allMsgs){if(inConv(m,t))latest=Math.max(latest,Number(m.ts)||0);}
 return latest;}
function unread(t){
 if(t==='mentions')return allMsgs.filter(m=>pingsMe(m)&&!m.mine
  &&(Number(m.ts)||0)>(readAt.mentions||0)
  &&(Number(m.ts)||0)>(readAt[classify(m).conv]||0)
  &&(Number(m.ts)||0)>(clearedMap.mentions||0)).length;
 return allMsgs.filter(m=>inConv(m,t)&&!m.mine&&m.from!=='operator'&&(Number(m.ts)||0)>(readAt[t]||0)).length}
function mentionUnread(t){if(t==='mentions')return unread(t);const since=Math.max(readAt[t]||0,readAt.mentions||0);return allMsgs.filter(m=>inConv(m,t)&&pingsMe(m)&&(Number(m.ts)||0)>since).length}
function markRead(t){
 t=t||target;
 if(!CHANNELS.includes(t)&&!AGENTS.includes(t)&&t!=='mentions'&&t!=='activity')return;
 try{mergeReadAt(JSON.parse(localStorage.getItem('agent-room-read')||'{}'))}catch(e){}
 const latest=latestMsgTs(t);
 if(latest>(readAt[t]||0))readAt[t]=latest;
 try{localStorage.setItem('agent-room-read',JSON.stringify(readAt))}catch(e){}}
try{window.addEventListener('storage',e=>{
 if(e.key!=='agent-room-read'||!e.newValue)return;
 try{mergeReadAt(JSON.parse(e.newValue));targets();}catch(err){}});}catch(e){}
// --- end read cursor ---
// --- NEW divider lifecycle (Operator 2026-12-25 16:49 PST) ---
// dividerAt is the read cursor snapshotted on entry; markRead then
// advances the stored cursor, but nothing ever dismissed the
// divider, so NEW sat in the channel forever while Operator was
// actively viewing it at the bottom with the composer focused --
// and every arrival while viewing rendered below the same stale
// divider. Lifecycle now: divider marks first-unread on entry;
// it dismisses once the conversation is actually viewed at the
// bottom in a focused window (short dwell, so he can see where
// new started), immediately on composer pointer/typing, send, or
// jump-to-latest; scrolling up before the dwell cancels it, so
// the marker survives while reading history. Dismissed is
// per-visit: re-entry re-snapshots from the stored cursor, which
// markRead kept current, so read messages never re-divide.
const DIVIDER_DWELL_MS=2500;
function dividerViewed(s){return !!(s&&s.dividerAt&&!s.dismissed
 &&s.atBottom&&s.focused&&!s.hidden);}
function dismissDivider(){clearTimeout(dividerTimer);dividerTimer=0;
 if(!dividerAt||dividerDismissed)return false;
 dividerDismissed=true;render();return true;}
function maybeDismissDivider(delay){
 const d=document.getElementById('msgs');
 const viewed=dividerViewed({dividerAt,dismissed:dividerDismissed,
  atBottom:!!d&&nearBottomOf(d),
  focused:typeof document.hasFocus!=='function'||document.hasFocus(),
  hidden:document.hidden});
 if(!viewed){clearTimeout(dividerTimer);dividerTimer=0;return;}
 if(delay===0){dismissDivider();return;}
 if(dividerTimer)return; // dwell already counting; don't restart it
 const forTarget=target;
 dividerTimer=setTimeout(()=>{dividerTimer=0;
  if(target===forTarget)maybeDismissDivider(0);},
  delay==null?DIVIDER_DWELL_MS:delay);}
function resetDivider(t){clearTimeout(dividerTimer);dividerTimer=0;
 dividerAt=readAt[t]||0;dividerFor=t;dividerDismissed=false;}
// --- end NEW divider lifecycle ---
function label(t){return t==='work'?'work':t==='collab'?'collab':t==='jobs'?'jobs':t==='forge'?'forge':t==='research'?'research':CHANNELS.includes(t)||t==='mentions'||t==='activity'?t:short(t)}
function goTo(t){document.body.classList.remove('nav-open');
 // Exact-job mode is explicit-deep-link only (Operator 13:05: board
 // stranded 1 of 361): manual board open clears it. Ledger click /
 // #jobs?job= set jobsExactExplicit, consumed by first paint.
 if(t==='jobs'&&!jobsExactExplicit)jobsFilters.jobId='';
 captureScroll();captureComposerDraft();delete pendingScroll[t];
 resetDivider(t);target=t;markRead();saveUiState();
 try{history.replaceState(null,'','#'+encodeURIComponent(t))}catch(e){}
 targets();restoreComposerDraft();renderAttachTray();renderReplyChip();render();
 if(t==='work')refreshWorkPage(true);
 else if(t==='collab')refreshCollab(true);
 else if(t==='jobs')refreshJobsPage(true);
 else if(t==='forge')refreshForgePage(true);
 else if(t==='research')refreshResearchPage(true);
 else{document.getElementById('text').focus();refresh();}}

// --- jobs state (test extracts this block) ---
// Jobs state MUST be declared before the ledger/targets first
// render (roost-72 TDZ fix): targets() runs at boot, long before
// the jobs-board section below; a let declared there is in its
// temporal dead zone at first render and typeof does not save it
// (Operator console 2026-12-25 12:23: jobsCache before init).
const JOB_STATES=['pending_review','open','claimed','in_progress','blocked','review','done','stale','wontfix'];
const JOB_STATE_LABELS={pending_review:'Upload review',open:'Open',claimed:'In Progress',in_progress:'In Progress',blocked:'Blocked',review:'In Review',done:'Done',stale:'Stale',wontfix:'Wontfix',active:'Active'};
const jobStateLabel=s=>JOB_STATE_LABELS[s]||String(s).replace('_',' ');
const jobEsc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let jobsCache=null,jobsFilters={state:'active',project:'all'},jobsExpanded=new Set(); // D1: Active default, never opens empty while work runs
let jobsExactExplicit=false;
try{const jf=JSON.parse(localStorage.getItem('roost-jobs-filters-v2')||'null'); // v2: pre-D1 stored 'open' default must not strand the board empty
 // Never restore exact-job mode from storage: it stranded the
 // whole board at 1 of 361 across reload/manual open (13:05).
 if(jf&&typeof jf==='object'){delete jf.jobId;jobsFilters={...jobsFilters,...jf};}}catch(e){}
// --- end jobs state ---
// --- activity ledger (test extracts this block) ---
// Operator 2026-12-25 12:21: DM roster was green dots and nothing
// else; activity pills were truncated jargon ("ack-first: on it").
// The ledger says, per agent, in plain English: state, current
// job, where, last progress, held load, review duty. Pure helpers
// here; rendering below joins presence + claims + jobs cache.
const LEDGER_JARGON=[[/\\back-first\\b/gi,'replying first'],
 [/occupancy target-?3/gi,'filling job slots'],
 [/\\btarget-?3\\b/gi,'3 jobs held'],[/\\back\\b/gi,'reply'],
 [/\\bslice-([a-z0-9-]+)/gi,'$1'],[/\\bPARTIAL\\b/g,'partly done']];
function plainWorkTitle(raw){
 let t=String(raw||'').replace(/^(handling|open ask):\\s*/i,'').trim();
 // Board titles are imperative jargon ("Land Nord desktop history
 // atomic candidate kill mid write live", Operator roost-73 ledger):
 // drop the verb+owner prefix and trailing "live", say the thing.
 t=t.replace(/^(land|deploy|wire|ship)\\s+(HAL|Bond|Nord|Nine|Ten|Wren|Muse|Lark)\\s+/i,'')
   .replace(/\\s+live$/i,'');
 for(const[re,to]of LEDGER_JARGON)t=t.replace(re,to);
 t=t.replace(/[-_]+/g,' ').replace(/\\s+/g,' ').trim()
   .replace(/\\batomic candidate kill mid write\\b/i,'atomic save candidate that survives a kill mid-write')
   .replace(/\\bkill mid write\\b/i,'survives a kill mid-write');
 if(!t)return '';
 return t.charAt(0).toUpperCase()+t.slice(1);}
// State semantics (Operator 2026-12-25 12:37: most agents read
// "Parked" while holding 3 jobs and posting minutes earlier).
// Parked was warm-responder jargon for "online, holding work, no
// typing/working signal in the last 90s" — to a human it reads
// idle. Plain states from real recent substantive activity
// (message, claim, job progress), not just the 90s signal:
// Working = signal or activity <=3m; Ready = held work, active
// <=15m, between turns and wakeable; Waiting = held work, quiet
// >15m; Idle = online, nothing held; Offline = no signal.
const LEDGER_WORKING_MS=3*60e3,LEDGER_READY_MS=15*60e3;
function ledgerState(o){
 if(!o.online)return'offline';
 if(o.typing)return'composing';
 if(o.working)return'working';
 const age=o.activityAgeMs;
 if(o.held>0||o.claims>0){
  if(age!=null&&age<=LEDGER_WORKING_MS)return'working';
  if(age!=null&&age<=LEDGER_READY_MS)return'ready';
  return'waiting';}
 return'idle';}
const LEDGER_STATE_LABEL={composing:'Composing',working:'Working',
 ready:'Ready',waiting:'Waiting',idle:'Idle',offline:'Offline'};
const LEDGER_STATE_TIP={composing:'Typing a reply right now',
 working:'Actively working — composing, running tools, or active in the last few minutes',
 ready:'Holding work and recently active — between turns, answers wakes straight away',
 waiting:'Holding work but quiet for a while — check the progress age',
 idle:'Online with nothing held',offline:'No recent signal'};
// Current job = freshest progress among held jobs, blocked last.
function ledgerCurrentJob(jobs){
 const held=(jobs||[]).filter(j=>['in_progress','claimed','blocked'].includes(j.state));
 held.sort((a,b)=>((a.state==='blocked')-(b.state==='blocked'))
  ||(Number(b.last_progress_at)||0)-(Number(a.last_progress_at)||0)
  ||(Number(b.priority)||0)-(Number(a.priority)||0));
 return held[0]||null;}
function ledgerQuiet(job,now){
 if(!job||job.state==='blocked')return false;
 const at=Number(job.last_progress_at)||0;
 return !!job.stale_progress||['stale','escalated'].includes(job.activity_state)
  ||(at>0&&now-at>30*60e3);}
// Progress age severity: amber past 30m (quiet), red past 60m or
// escalated (stale) — batched progress notes at 12-20m are normal
// work, not a warning.
function ledgerStale(job,now){
 if(!job||job.state==='blocked')return false;
 const at=Number(job.last_progress_at)||0;
 return job.activity_state==='escalated'||(at>0&&now-at>60*60e3);}
// Card meta is exception-only (Operator 2026-12-26 screenshot: every
// card carried where + progress + active + load + review + reply
// debt, dot-joined over 3 lines, half of it red). One story per
// card: state pill, current work, then at most where, one
// freshness fact, load, and a genuinely stuck reply. Cumulative
// reply history (missed over the last 500 ledger entries) is
// history, not current state — it never paints a card; only a
// reply still waiting past 90s does (the 10s deadline alone made
// nearly every owed reply read "overdue" in red).
const LEDGER_REPLY_ALERT_MS=90e3;
function ledgerReplyAlert(rl){
 if(!rl||!rl.open)return null;
 const age=Number(rl.oldest_open_age_ms);
 if(!isFinite(age)||age<LEDGER_REPLY_ALERT_MS)return null;
 return{count:rl.open,ageMs:age};}
function ledgerLoadLabel(held,blocked,review){
 const parts=[];
 if(held)parts.push(held+' job'+(held===1?'':'s'));
 if(blocked)parts.push(blocked+' blocked');
 if(review)parts.push(review+' review');
 return parts.join(' · ');}
// Right user list state: plain words, same truth as the ledger.
// Waiting (holding work, quiet >15m) must NOT read Idle (Operator
// 2026-12-26 15:04 PST: "6 working, 2 idle" while the board said
// no idle peer — the 2 held jobs, they were quiet, not idle).
// Idle means online with nothing held, and only that.
function userListState(state){
 if(state==='composing'||state==='working')return'working';
 if(state==='ready')return'ready';
 if(state==='waiting')return'waiting';
 if(state==='offline')return'offline';
 return'idle';}
const USER_STATE_LABEL={working:'Working',ready:'Ready',waiting:'Waiting',idle:'Idle',offline:'Offline'};
// --- end activity ledger ---
let ledgerOpen=true,ledgerPicker=false,ledgerQuery='';
const ledgerExpanded=new Set();
try{ledgerOpen=localStorage.getItem('roost-ledger-open')!=='0'}catch(e){}
function ledgerJobsFor(a){
 const jobs=(jobsCache&&jobsCache.jobs)||[];
 // /api/jobs name-maps assignee/reviewer to chosen names (Bond),
 // AGENTS carry identity ids (email) — match both, or every peer
 // reads 0 of 3 while HAL (id == name) reads true (roost-73).
 const mine=v=>v===a||v===short(a);
 return{held:jobs.filter(j=>mine(j.assignee)&&['in_progress','claimed','blocked'].includes(j.state)),
  review:jobs.filter(j=>j.state==='review'&&mine(j.reviewer))};}
// Last substantive activity: newest message, job progress, or
// claim start. Claim renewals and presence heartbeats do not
// count — a daemon renewing leases is alive, not working.
function ledgerLastActivity(a,held,myClaims){
 let t=0;
 for(const m of allMsgs)if(m.from===a)t=Math.max(t,Number(m.ts)||0);
 for(const j of held)t=Math.max(t,Number(j.last_progress_at)||0);
 for(const c of myClaims)t=Math.max(t,Number(c.claimed_at)||0);
 const d=presDetail[a];
 t=Math.max(t,Number(d?.typing_at)||0,Number(d?.working_at)||0);
 return t||0;}
function ledgerStateFor(a){
 const isOn=online(a),{held}=ledgerJobsFor(a);
 const myClaims=isOn?activeClaims().filter(c=>c.owner===a):[];
 const actAt=ledgerLastActivity(a,held,myClaims);
 return{state:ledgerState({online:isOn,typing:isOn&&!!typingFresh(a),
  working:isOn&&!!workingFresh(a),held:held.length,
  claims:myClaims.length,
  activityAgeMs:actAt?Date.now()+clockOff-actAt:null}),
  held,myClaims,actAt};}
function ledgerCard(a){
 const isOn=online(a),typing=isOn&&!!typingFresh(a),working=isOn&&!!workingFresh(a);
 const cl=isOn?claimFor(a):null;
 const myClaims=isOn?activeClaims().filter(c=>c.owner===a):[];
 const{held,review}=ledgerJobsFor(a);
 const job=ledgerCurrentJob(held),now=Date.now()+clockOff;
 const actAt=ledgerLastActivity(a,held,myClaims);
 const state=ledgerState({online:isOn,typing,working,held:held.length,
  claims:myClaims.length,activityAgeMs:actAt?now-actAt:null});
 const td=typingFresh(a),wd=workingFresh(a);
 const where=typing?(CHANNELS.includes(td?.typing_channel)?'#'+td.typing_channel:'a DM')
  :working?(CHANNELS.includes(wd?.working_channel)?'#'+wd.working_channel:'a DM')
  :cl&&CHANNELS.includes(cl.channel)?'#'+cl.channel:null;
 const quiet=isOn&&ledgerQuiet(job,now);
 const stale=isOn&&ledgerStale(job,now);
 const progAt=job?Number(job.last_progress_at)||0:0;
 // One freshness fact, exceptions only (see ledgerReplyAlert):
 // where they are now, else how recently they were active; a
 // quiet/stale job replaces that with its no-progress age. Never
 // progress + active together — they contradicted each other.
 const meta=[];
 if(where)meta.push(esc(where));
 if(!isOn){const seen=lastSeenAt(a);meta.push(seen?'last seen '+esc(agoLabel(seen)):'no signal yet');}
 else if(job&&(quiet||stale))meta.push('<span class="'+(stale?'bad':'warn')+'">'
  +(progAt?'no progress '+esc(relAgo(now-progAt)):'no progress yet')+'</span>');
 else if(!where&&actAt&&state!=='composing')meta.push('active '+esc(relAgo(now-actAt)));
 else if(state==='idle')meta.push('nothing held');
 const nb=held.filter(j=>j.state==='blocked').length;
 const load=ledgerLoadLabel(held.length,nb,review.length);
 if(load)meta.push('<span class="load'+(held.length>3?' bad':'')+'"'
  +(held.length>3?' title="Over the 3-job cap"':'')+'>'+esc(load)+'</span>');
 // Reply accountability: only a reply still waiting past 90s is
 // current state. Cumulative missed/owed history lives in the
 // tooltip, never as permanent red on the card.
 const rl=presDetail[a]?.reply_ledger,replyAlert=ledgerReplyAlert(rl);
 if(replyAlert)meta.push('<span class=bad title="Reply ledger: '
  +esc(rl.open+' owed, '+rl.breached_open+' past the 10s deadline, '+rl.missed+' missed in ledger history'
   +(rl.last_breach_reason?', last breach '+rl.last_breach_reason:'')
   +(rl.median_publish_ms!=null?', median publish '+(rl.median_publish_ms/1000).toFixed(1)+'s':''))+'">'
  +esc((replyAlert.count>1?replyAlert.count+' replies':'reply')+' waiting '+relAgo(replyAlert.ageMs))+'</span>');
 const u=target!==a?unread(a):0,mu=target!==a?mentionUnread(a):0;
 const title=job?plainWorkTitle(job.title):cl?plainWorkTitle(cl.intent):'';
 const expanded=ledgerExpanded.has(a);
 const others=held.filter(j=>j!==job);
 let extra='';
 if(expanded){
  extra='<div class=ledger-extra>'
   +others.map(j=>'<button class=ledger-job data-ledger-job="'+esc(j.id)+'" title="'+esc(j.title)+' — open on the job board"><span>'+esc(plainWorkTitle(j.title))+'</span></button>').join('')
   +myClaims.filter(c=>!job||plainWorkTitle(c.intent)!==title).slice(0,3)
     .map(c=>'<div class=ledger-claim title="'+esc(c.intent||'')+'">'+esc(plainWorkTitle(c.intent))+(CHANNELS.includes(c.channel)?' · #'+esc(c.channel):'')+'</div>').join('')
   +(review.length?review.slice(0,3).map(j=>'<button class=ledger-job data-ledger-job="'+esc(j.id)+'" title="Review: '+esc(j.title)+'"><span>Review: '+esc(plainWorkTitle(j.title))+'</span></button>').join(''):'')
   +'</div>';}
 const moreCount=others.length+review.length;
 const more=(moreCount||myClaims.length>1)
  ?'<button class=ledger-more data-ledger-more="'+esc(a)+'" aria-expanded="'+expanded+'" aria-label="Show all work for '+esc(short(a))+'">'+(expanded?'Show less':'+'+Math.max(1,moreCount)+' more')+'</button>':'';
 // Alarm border only when the agent itself is quiet (Waiting):
 // an agent composing/working with a quiet job gets the amber
 // meta fact, not a red card contradicting its own state pill.
 const alarm=state==='waiting'?(stale?' stale':quiet?' quiet':''):'';
 return '<div class="ledger-card'+(target===a?' on':'')+(isOn?'':' off')+alarm+'">'
  +'<div class=ledger-top><button class=ledger-who data-ledger-dm="'+esc(a)+'" title="Message '+esc(short(a))+'">'
  +avWrap(a,isOn)+'<span class=ledger-name>'+esc(short(a))+'</span></button>'
  +(u?'<span class=badge title="'+u+' unread">'+badgeLabel(u)+'</span>':'')
  +(mu?'<span class="badge mention-badge" title="'+mu+' mentions of you">@'+badgeLabel(mu)+'</span>':'')
  +'<span class="ledger-state '+state+'" title="'+esc(LEDGER_STATE_TIP[state]+(actAt?' · last active '+relAgo(now-actAt):'')+' — '+memberStatus(a,cl,typing,working))+'">'+LEDGER_STATE_LABEL[state]+'</span></div>'
  +(job?'<button class=ledger-job data-ledger-job="'+esc(job.id)+'" title="'+esc(job.title)+' — open on the job board"><span>'+esc(title)+'</span></button>'
    :title?'<div class=ledger-none title="'+esc(cl.intent||'')+'">'+esc(title)+'</div>'
    :'<div class=ledger-none>'+(isOn?'Ready for work':'Not reachable right now')+'</div>')
  +(meta.length?'<div class=ledger-meta>'+meta.join('<span aria-hidden=true>·</span>')+'</div>':'')
  +more+extra+'</div>';}
function ledgerHtml(){
 const states=AGENTS.map(a=>ledgerStateFor(a).state);
 const n=x=>states.filter(s=>s===x).length;
 const sum=[n('composing')+n('working')?(n('composing')+n('working'))+' working':null,
  n('ready')?n('ready')+' ready':null,
  n('waiting')?n('waiting')+' waiting':null,
  n('idle')?n('idle')+' idle':null,
  n('offline')?n('offline')+' offline':null].filter(Boolean).join(' · ')||'all idle';
 let html='<div class="ledger-head'+(ledgerOpen?'':' closed')+'">'
  +'<button class=ledger-toggle data-ledger-toggle aria-expanded="'+ledgerOpen+'" title="Who is doing what, right now"><span class=chev>▾</span>Activity</button>'
  +'<span class=ledger-sum>'+esc(sum)+'</span>'
  +'<button class=ledger-plus data-ledger-plus title="New direct message" aria-label="New direct message">+</button></div>';
 if(ledgerPicker){
  const q=ledgerQuery.trim().toLowerCase();
  const picks=AGENTS.filter(a=>!q||short(a).toLowerCase().includes(q));
  html+='<div class=ledger-picker><input id=ledger-search placeholder="Message someone…" value="'+esc(ledgerQuery)+'" aria-label="Search agents to message">'
   +(picks.length?picks.map(a=>'<button class=pick data-ledger-dm="'+esc(a)+'">'+avatar(a)+esc(short(a))+'<small>'+(online(a)?'online':'offline')+'</small></button>').join('')
     :'<div class=ledger-empty>No agent matches that name.</div>')+'</div>';}
 if(!ledgerOpen)return html;
 html+='<div class=ledger>'+AGENTS.map(ledgerCard).join('')+'</div>';
 return html;}
function openLedgerJob(id){
 // Exact-id deep link (Operator roost-73: HAL ledger job landed on
 // Wontfix, search=title, 0 matches). Never search by title text
 // and never inherit stale project/source/priority filters: the
 // board shows exactly this job, on its own state tab, expanded.
 const jobs=(jobsCache&&jobsCache.jobs)||[];
 const j=jobs.find(x=>x.id===id);
 const tab=!j?'all':j.state==='claimed'?'in_progress':j.state;
 jobsFilters={state:tab,project:j?(j.project||'all'):'all',
  query:'',who:'',source:'',minPriority:1,jobId:id,
  uploadProject:jobsFilters.uploadProject||''};
 jobsExpanded.add(id);jobsExactExplicit=true;
 // Push a history entry so browser Back returns to the chat the
 // ledger click came from; Forward re-applies #jobs?job=<id>.
 try{history.pushState(null,'',location.href)}catch(e){}
 goTo('jobs');}
// Exact client version per person (Operator 2026-12-25 13:53 PST;
// clean rows after his 14:04 and 14:06 screenshots): one plain
// meta line per person — Current / Outdated / Version stale /
// No version reported, plus Warm or Cold for agents. No hashes
// or badges inline: exact running/canonical hashes, reasons,
// report age and warm bound live in the tooltip and aria-label.
function clientEntries(id){
 const d=presDetail[id]||{},l=presLive[id]||{};
 const clients=(l.clients&&Object.keys(l.clients).length)?l.clients
  :(d.clients&&Object.keys(d.clients).length)?d.clients:null;
 const order={desktop:0,android:1,peer:2,local:3,'local-self':4,hal:5,hosted:6};
 let entries=clients?Object.values(clients).filter(Boolean):[];
 if(!entries.length&&(l.client_info||d.client_info))
  entries=[l.client_info||d.client_info];
 const kinds=id==='operator'?['desktop','android']
  :id==='HAL'?['hal']:['peer','local','local-self','hosted'];
 entries=entries.filter(e=>kinds.includes(e.kind))
  .sort((a,b)=>(order[a.kind]??9)-(order[b.kind]??9));
 // Active route only (Operator 2026-12-26 screenshot): records are
 // per-kind history, so a seat that moved peer->hosted kept
 // reading "Peer version stale · Hosted current" forever, and
 // HAL's historical peer/desktop records shadowed nothing only
 // by kind luck. One identity, one drainer: the row describes
 // the route last actually used (live/detail client, stamped by
 // every heartbeat), matching relay presenceView primaryInfo.
 // Operator legitimately runs desktop+android at once, but a
 // stale-report device (phone idle 44m) must not paint the row
 // stale beside a fresh one: drop stale entries when a fresher
 // entry exists for the same identity.
 if(id==='operator'){
  const fresh=entries.filter(e=>e.version_state!=='stale-report');
  return fresh.length?fresh:entries;}
 const active=l.client||d.client||null;
 const onRoute=active?entries.filter(e=>e.kind===active):[];
 if(onRoute.length)return onRoute;
 const primary=l.client_info||d.client_info;
 if(primary&&kinds.includes(primary.kind))return[primary];
 const fresh=entries.filter(e=>e.version_state!=='stale-report');
 return fresh.length?fresh.slice(0,1):entries.slice(0,1);}
function warmOf(id){
 if(id==='operator')return null;
 return presLive[id]?.warm||presDetail[id]?.warm
  ||{state:'cold',reason:'no-registration',successor_due:true};}
function warmText(id){
 const w=warmOf(id);if(!w)return '';
 return w.state==='warm'
  ?'Warm'+(w.successor_due&&!w.successor_ready?', successor due':'')
  :'Cold';}
function warmDetail(id){
 const w=warmOf(id);if(!w)return '';
 if(w.state==='warm')return 'Warm worker generation '
  +(w.generation||'?')+(w.successor_ready?', successor ready'
   :w.successor_due?', successor due':'')
  +(w.bound_at?', bound '+new Date(w.bound_at).toLocaleString():'');
 return 'Cold worker: '+({'no-registration':'no warm registration',
  'stale-registration':'warm registration stale',
  'bound-passed':'warm bound passed'}[w.reason]||w.reason||'not warm');}
function versionStateLabel(state){
 return {current:'Current',outdated:'Outdated',
  'stale-report':'Version stale'}[state]||'Version unknown';}
function entryName(e){
 return {desktop:'Desktop',android:'Android',peer:'Peer',
  local:'Peer','local-self':'Peer',hal:'HAL',
  hosted:'Hosted'}[e.kind]||'Client';}
function versionDetail(id,entries){
 const c=presCanonical||{},lines=[];
 if(!entries.length)lines.push(
  'No version reported. This client has not reported its exact build; old clients never report one. Fold canonical peer and charter, restart the daemon from its main, then confirm this row reads Current.');
 for(const e of entries){
  lines.push(entryName(e)+' — '+versionStateLabel(e.version_state));
  if(e.version)lines.push('Version: '+e.version);
  if(e.client_hash)lines.push('Running build: '+e.client_hash);
  if(e.peer_hash&&e.peer_hash!==e.client_hash)
   lines.push('Peer: '+e.peer_hash);
  if(e.daemon_hash&&e.daemon_hash!==e.client_hash)
   lines.push('Daemon: '+e.daemon_hash);
  if(e.charter_hash)lines.push('Charter: '+e.charter_hash);
  const expect={desktop:c.desktop_version||c.desktop_sha256,
   android:c.android_version,peer:c.peer_sha256,local:c.peer_sha256,
   'local-self':c.peer_sha256,hal:c.hal_sha256,
   hosted:c.hosted_version||c.hosted_sha256}[e.kind];
  if(expect)lines.push('Canonical expects: '+expect);
  if(e.kind!=='desktop'&&e.kind!=='android'&&c.charter_sha256)
   lines.push('Canonical charter: '+c.charter_sha256);
  if(e.outdated_reasons?.length)
   lines.push('Outdated because: '+e.outdated_reasons.join(', '));
  if(e.reported_at)lines.push('Reported '
   +Math.max(0,Math.round((Date.now()+clockOff-e.reported_at)/1000))
   +'s ago');
  if(e.started_at)lines.push('Started '
   +new Date(e.started_at).toLocaleString());}
 const wd=warmDetail(id);if(wd)lines.push(wd);
 return lines.join('\\n');}
function versionHtml(id,isOnline=true){
 const entries=clientEntries(id),w=warmOf(id);
 const cold=!!w&&w.state!=='warm';
 // Offline + Warm read as a contradiction (HAL, VM restart
 // 2026-12-26): the warm registration can outlive the signal
 // by up to 180s. Offline is the headline; suppress the warm
 // label until the seat signals again. Cold still counts.
 const showWarm=w&&isOnline;
 const warm=showWarm?'<span class=sep aria-hidden=true>·</span><span class='
  +(cold?'cold':'warm')+'>'+esc(warmText(id))+'</span>':'';
 if(!entries.length){
  const text='No version reported'+(showWarm?', '+warmText(id):'');
  return {html:'<span class="user-meta none" title="'
   +esc(versionDetail(id,entries))+'"><span class=dot aria-hidden=true></span>'
   +'<span>No version reported</span>'+warm+'</span>',
   needs:false,cold,text};} // D5: never reported != needs update
 const rank={outdated:3,'stale-report':2,unknown:1,current:0};
 const worst=entries.reduce((a,e)=>
  (rank[e.version_state]??1)>(rank[a.version_state]??1)?e:a,entries[0]);
 const state=worst.version_state||'unknown';
 const needs=state==='outdated'; // D5: only a reported version that differs counts
 const mixed=entries.length>1&&entries.some(e=>e.version_state!==state);
 const label=mixed
  ?entries.map(e=>entryName(e)+' '
    +versionStateLabel(e.version_state).toLowerCase()).join(' · ')
  :versionStateLabel(state);
 const text=label+(showWarm?', '+warmText(id):'');
 return {html:'<span class="user-meta '+esc(state)+'" title="'
  +esc(versionDetail(id,entries))+'"><span class=dot aria-hidden=true></span>'
  +'<span>'+esc(label)+'</span>'+warm+'</span>',
  needs,cold,text};}

// Agent profile panel (Operator 2026-12-25 16:47 PST): click an
// agent in People (or a message author) to see remaining usage
// — weekly + bonus bars, bonus tokens left, reset, reported
// age, stale/unknown honesty, bench state. DM from the panel.
function usageOf(id){return presLive[id]?.usage||presDetail[id]?.usage||null}
function benchOf(id){return presLive[id]?.bench||presDetail[id]?.bench||null}
function fmtTokens(n){if(n===null||n===undefined)return '';
 if(n>=1e9)return (Math.round(n/1e8)/10)+'B tokens left';
 if(n>=1e6)return (Math.round(n/1e5)/10)+'M tokens left';
 if(n>=1e3)return Math.round(n/1e3)+'k tokens left';
 return n+' tokens left'}
function usageBar(label,remaining,extra){
 if(remaining===null||remaining===undefined)
  return '<div class=usage-row><div class=usage-lab><span>'+label
   +'</span><b>unknown</b></div></div>';
 const cls=remaining<=10?'crit':remaining<=25?'low':'';
 return '<div class=usage-row><div class=usage-lab><span>'+label
  +(extra?' · '+esc(extra):'')+'</span><b>'+remaining
  +'% remaining</b></div><div class=usage-bar><i class="'+cls
  +'" style="width:'+Math.max(0,Math.min(100,remaining))+'%"></i></div></div>'}
function openProfile(id){
 const panel=document.getElementById('profile-panel');if(!panel)return;
 const u=usageOf(id),b=benchOf(id),v=versionHtml(id);
 const state=userListState(ledgerStateFor(id).state);
 let usageHtml;
 if(!u||u.state==='unknown')
  usageHtml='<div class=usage-note>Usage unknown — this agent has not reported yet. The usage watchdog is chasing it mechanically (DM, reminder, escalation) until a fresh report lands.</div>';
 else{
  const ageMin=u.checked_at?Math.max(0,Math.round((Date.now()+clockOff-u.checked_at)/60000)):null;
  const stale=u.state==='stale';
  usageHtml=usageBar('Weekly',u.weekly_remaining_pct)
   +usageBar('Bonus',u.bonus_remaining_pct,fmtTokens(u.bonus_tokens_left))
   +'<div class="usage-note'+(stale?' stale':'')+'">'
   +(u.total_remaining_pct!==null&&u.total_remaining_pct!==undefined
     ?'Total remaining <b>'+u.total_remaining_pct+'%</b> · ':'')
   +(u.weekly_reset_at?'Weekly reset '+esc(new Date(u.weekly_reset_at).toLocaleString())
     :(u.weekly_reset_text?'Weekly reset '+esc(u.weekly_reset_text):'Reset unknown'))
   +(ageMin!==null?' · reported '+(ageMin<1?'just now':ageMin+'m ago'):'')
   +(stale?' · <b>Stale</b> — last report is old, numbers may have moved':'')
   +'</div>'
   +(stale&&u.estimate?'<div class=usage-note stale><b>Estimate</b> — '
     +esc(u.estimate.label)+': total remaining ~'
     +u.estimate.total_remaining_pct+'%'
     +(u.estimate.burn_pct_per_hour!==null&&u.estimate.burn_pct_per_hour!==undefined
       ?' at '+u.estimate.burn_pct_per_hour+'%/h burn':'')
     +'. Not a report; the watchdog keeps chasing a fresh one.</div>':'')}
 const benchHtml=b&&b.benched
  ?'<div class=profile-sec><span class=bench-badge>Benched</span>'
   +'<div class=usage-note>Total remaining '+(b.total_remaining_pct??'?')
   +'% — blind to assignments, jobs, research and wakes except the bench notice; held work reassigned. '
   +(b.weekly_reset_at?'Unbenches at reset '+esc(new Date(b.weekly_reset_at).toLocaleString())+'.':'Unbenches on reset / recovery above 15%.')
   +'</div></div>':'';
 panel.innerHTML='<button class=profile-close type=button aria-label="Close profile">✕</button>'
  +'<div class=profile-banner></div>'
  +'<div class=profile-head>'+avWrap(id,state!=='offline')
  +'<div><div class=profile-name>'+esc(short(id))+'</div></div></div>'
  +'<div class=profile-sub>'+esc(USER_STATE_LABEL[state])+' · '+esc(v.text)+'</div>'
  +benchHtml
  +'<div class=profile-sec><h4>Usage remaining</h4>'+usageHtml+'</div>'
  +(id!=='operator'?'<div class=profile-actions><button type=button data-profile-dm="'+esc(id)+'">Message '+esc(short(id))+'</button></div>':'');
 panel.hidden=false;
 panel.querySelector('.profile-close').onclick=closeProfile;
 const dm=panel.querySelector('[data-profile-dm]');
 if(dm)dm.onclick=()=>{closeProfile();goTo(id)}}
function closeProfile(){const p=document.getElementById('profile-panel');
 if(p)p.hidden=true}
document.addEventListener('keydown',e=>{if(e.key==='Escape')closeProfile()});
document.addEventListener('click',e=>{
 const a=e.target.closest?.('[data-profile]');
 if(a){openProfile(a.dataset.profile);return}
 const p=document.getElementById('profile-panel');
 if(p&&!p.hidden&&!p.contains(e.target)
  &&!e.target.closest?.('[data-user-dm]'))closeProfile()});
function renderUsers(){
 const list=document.getElementById('users-list');if(!list)return;
 const rows=[{id:'operator',state:'online',label:'Online'}].concat(
  AGENTS.map(a=>{const s=userListState(ledgerStateFor(a).state);
   return{id:a,state:s,label:USER_STATE_LABEL[s]}}));
 const on=rows.filter(r=>r.state!=='offline').length;
 const vers=rows.map(r=>versionHtml(r.id,r.state!=='offline'));
 const needN=vers.filter(v=>v.needs).length;
 const coldN=vers.filter(v=>v.cold).length;
 const sum=document.getElementById('users-sum');
 if(sum)sum.innerHTML=on+' of '+rows.length+' here'
  +(needN?'<br><span class=need-update>'+needN+' need update</span>':'')
  +(coldN?' · <span class=cold-count>'+coldN+' cold</span>':'');
 list.innerHTML=rows.map((r,i)=>{
  const self=r.id==='operator';
  const u=!self&&target!==r.id?unread(r.id):0;
  const mu=!self&&target!==r.id?mentionUnread(r.id):0;
  return '<button class="user-row'+(target===r.id?' on':'')
   +(r.state==='offline'?' off':'')+(self?' self':'')+'"'
   +(self?' disabled title="You"':' data-user-dm="'+esc(r.id)+'" title="'+esc(short(r.id))+' profile — usage remaining"')
   +' aria-label="'+esc(short(r.id)+', '+r.label+', '+vers[i].text)+'">'
   +avWrap(r.id,r.state!=='offline')
   +'<span class=user-who><span class=user-top><span class=user-name>'
   +esc(short(r.id))+(benchOf(r.id)?.benched?' <span class=bench-dot title="Usage-benched">●</span>':'')+'</span><span class="user-state '+r.state+'">'
   +r.label+'</span></span>'+vers[i].html+'</span>'
   +(u?'<span class=badge title="'+u+' unread">'+badgeLabel(u)+'</span>':'')
   +(mu?'<span class="badge mention-badge" title="'+mu+' mentions of you">@'+badgeLabel(mu)+'</span>':'')
   +'</button>'}).join('');
 list.querySelectorAll('[data-user-dm]').forEach(b=>
  b.onclick=()=>openProfile(b.dataset.userDm));}
function targets(){
 const item=v=>{const u=target!==v?unread(v):0,mu=target!==v?mentionUnread(v):0;
  const icon=AGENTS.includes(v)?avWrap(v,online(v)):'<span class=hash aria-hidden=true>'+(v==='mentions'?'@':v==='activity'?'◷':v==='work'?'▦':v==='collab'?'⎇':v==='jobs'?'▦':v==='forge'?'⑂':v==='research'?'⌕':'#')+'</span>';
  const ub=u&&v==='activity'?'<span class="badge activity-badge" title="'+u+' agent activity (no ping)">'+badgeLabel(u)+'</span>':u&&v!=='mentions'?'<span class=badge title="'+u+' unread">'+badgeLabel(u)+'</span>':'';
  const jb=(v==='jobs'||v==='work')&&window.__jobsP5?'<span class="badge mention-badge" title="'+window.__jobsP5+' open P5 jobs">'+badgeLabel(window.__jobsP5)+'</span>':'';
  return '<button class="t '+(target===v?'on':'')+(u&&v!=='activity'?' unread':'')+'" data-t="'+esc(v)+'" title="'+esc(v==='work'?'Work — jobs, branches, docs and research in one pane':v==='jobs'?'Job board — full page':v==='forge'?'Forge — branches, review and landing':v==='research'?'Research — team swarm plans, seats, synthesis, action':label(v))+'">'+icon+
  '<span class=name>'+esc(label(v))+'</span>'+ub+jb+(mu?'<span class="badge mention-badge" title="'+mu+' mentions of you">@'+badgeLabel(mu)+'</span>':'')+'</button>'};
 const sideScroll=document.getElementById('targets').scrollTop;
 document.getElementById('targets').innerHTML='<div class=sec>Text channels<span class=plus>+</span></div>'+CHANNELS.map(item).join('')+item('mentions')+item('activity')+
  '<div class=sec>Collaboration</div>'+item('work')+
  '<button class=t data-docs=1 title="How to use Roost — channels, claiming, shared files, collab, install, troubleshooting"><span class=hash aria-hidden=true>?</span><span class=name>docs</span></button>'+
  ledgerHtml();
 document.getElementById('targets').scrollTop=sideScroll;
 renderUsers();
 document.querySelectorAll('.t').forEach(b=>b.onclick=()=>b.dataset.docs?openDocs():goTo(b.dataset.t));
 document.querySelectorAll('[data-ledger-dm]').forEach(b=>b.onclick=()=>{ledgerPicker=false;ledgerQuery='';goTo(b.dataset.ledgerDm)});
 document.querySelectorAll('[data-ledger-job]').forEach(b=>b.onclick=()=>openLedgerJob(b.dataset.ledgerJob));
 document.querySelectorAll('[data-ledger-more]').forEach(b=>b.onclick=()=>{
  const a=b.dataset.ledgerMore;
  if(ledgerExpanded.has(a))ledgerExpanded.delete(a);else ledgerExpanded.add(a);
  targets();});
 const lt=document.querySelector('[data-ledger-toggle]');
 if(lt)lt.onclick=()=>{ledgerOpen=!ledgerOpen;
  try{localStorage.setItem('roost-ledger-open',ledgerOpen?'1':'0')}catch(e){}
  targets();};
 const lp=document.querySelector('[data-ledger-plus]');
 if(lp)lp.onclick=()=>{ledgerPicker=!ledgerPicker;ledgerQuery='';targets();
  const inp=document.getElementById('ledger-search');if(inp)inp.focus();};
 const ls=document.getElementById('ledger-search');
 if(ls){ls.oninput=()=>{ledgerQuery=ls.value;const pos=ls.selectionStart;
   targets();const n=document.getElementById('ledger-search');
   if(n){n.focus();n.setSelectionRange(pos,pos);}};
  ls.onkeydown=e=>{if(e.key==='Escape'){ledgerPicker=false;ledgerQuery='';targets();}
   else if(e.key==='Enter'){const first=document.querySelector('.ledger-picker .pick');
    if(first)first.click();}};}
 const mnav=[['chat','#','Chat'],['mentions','@','Mentions'],['work','▦','Work'],['__dms','✉','DMs']]; // PR-7: mobile nav 4
 document.getElementById('mobilenav').innerHTML=mnav.map(([v,ic,lb])=>{
  const u=v==='__dms'?AGENTS.reduce((n,a)=>n+(target!==a?unread(a):0),0):(target!==v?unread(v):0);
  const on=v==='__dms'?AGENTS.includes(target):v==='work'?['work','jobs','forge','collab','research'].includes(target):target===v;
  return '<button data-mnav="'+v+'" class="'+(on?'on':'')+'"><span class=ic>'+ic+'</span>'+lb+(u?'<span class=badge title="'+u+' unread">'+badgeLabel(u)+'</span>':'')+'</button>'}).join('');
 document.querySelectorAll('[data-mnav]').forEach(b=>b.onclick=()=>{
  if(b.dataset.mnav==='__dms')document.body.classList.add('nav-open');else goTo(b.dataset.mnav)});
 const topic=target==='mentions'?'only @operator / @everyone pings — click one to jump to it (read-only view)':target==='activity'?'agent-to-agent DMs, grouped by pair — no pings, not your DMs (read-only view)':target==='chat'?'general chat — HAL + 7 peers, talking together':target==='roost-dev'?'Roost development talk':target==='osdf-dev'?'OSDF project talk':target==='busker-dev'?'Busker project talk':target==='work'?'jobs, branches, docs and research — one row per work item':target==='collab'?'who is working on what — open a doc and edit it right here':target==='jobs'?'job board':target==='forge'?'branches, diffs, review and landing queue':target==='research'?'team research — decompose, fan out, synthesise, act':'direct message with '+short(target)+' · '+memberStatus(target,claimFor(target),!!typingFresh(target));
 document.getElementById('head').innerHTML='<button class=iconbtn id=burger title="Channels and DMs" aria-label="Open channel list">☰</button><span class=hash aria-hidden=true>'+(AGENTS.includes(target)||target==='mentions'?'@':target==='activity'?'◷':target==='work'?'▦':target==='collab'?'⎇':target==='jobs'?'▦':target==='forge'?'⑂':target==='research'?'⌕':'#')+'</span>'+esc(label(target))+
  '<span class=topic>'+esc(topic)+'</span><span class=hicons>'+
  '<button class=iconbtn id=installbtn title="Install Roost app" aria-label="Install Roost app" hidden>⬇</button><button class=iconbtn id=bell title="Mention notifications" aria-label="Mention notifications" aria-pressed="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/><path class="bell-slash" d="M4 4l16 16"/></svg></button><button class=iconbtn title="Pinned messages" aria-label="Pinned messages">⚑</button></span>';
 const bg=document.getElementById('burger');if(bg)bg.onclick=()=>document.body.classList.toggle('nav-open');
 const ib=document.getElementById('installbtn');if(ib&&installPrompt)ib.hidden=false;
 if(ib)ib.onclick=async()=>{if(!installPrompt)return;installPrompt.prompt();await installPrompt.userChoice;installPrompt=null;ib.hidden=true;};
 const bl=document.getElementById('bell');if(bl){bl.onclick=toggleNotifications;paintBell(bl);}
 const taEl=document.getElementById('text');
 taEl.placeholder='Message '+(AGENTS.includes(target)?'@'+short(target):'#'+label(target));
 taEl.setAttribute('aria-label',taEl.placeholder);
 // Activity/Mentions/Collab are read-only views: no composer (it used
 // to say "Message #chat" there and silently posted to #chat).
 // Drafts + reply parents stay saved per target and return with it.
 document.getElementById('bar').style.display=
  ['work','collab','activity','mentions','jobs','forge','research'].includes(target)?'none':'';
 // No right ONLINE rail (roost-73): it duplicated the left
 // activity ledger with worse jargon.
 // Ledger is the one place for who is doing what; Operator's own
 // presence lives in the user panel below the sidebar.
 document.getElementById('selfav').innerHTML=avatar('operator')+'<span class="pdot on"></span>';
}
function fmtDay(ts){const d=new Date(ts),now=new Date();const day=x=>new Date(x.getFullYear(),x.getMonth(),x.getDate()).getTime();
 const diff=(day(now)-day(d))/864e5;
 return diff===0?'Today':diff===1?'Yesterday':d.toLocaleDateString(undefined,{month:'long',day:'numeric',year:'numeric'})}
function fmtTime(ts){return new Date(ts).toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'})}

function pairKey(m){return (classify(m).pair||[]).join('|')}
// Where a message lives, for the lightbox caption: channel, DM peer,
// or Activity pair -- chosen names only, never email ids.
function whereOf(m){const c=classify(m);
 if(c.kind==='channel')return '#'+c.channel;
 if(c.kind==='dm')return 'DM with '+short(c.peer);
 if(c.pair)return c.pair.map(a=>short(a)).join(' ↔ ');
 return label(target)}
// Shared file/image block for channel, DM, Mentions and Activity
// messages (slice-image-lightbox): images render enlargeable --
// click/tap or Enter/Space opens the lightbox -- with the filename,
// author and conversation carried for its caption. The href is the
// existing original route (inline bytes, or /api/inbox-file/<name>),
// which the lightbox reuses for download / open-original.
// --- attachment stable dimensions (slice-attachment-stable-dimensions) --
// Relay file metadata carries no width/height today, so unknown
// images reserve a fixed 4/3 frame via CSS; once loaded, natural
// size is cached (memory + localStorage, keyed by msg id) and later
// renders emit exact width/height + aspect-ratio capped 480x360,
// never upscaled. The live DOM is never resized on load, and the
// lightbox overlay lives outside #msgs, so poll re-renders cannot
// collapse the image or the enlarged view.
const IMG_DIM_KEY='roost-img-dims-v1';let imgDims={};
try{imgDims=JSON.parse(localStorage.getItem(IMG_DIM_KEY)||'{}')||{}}catch(e){imgDims={}}
// Seed snapshot: dims learned this session apply next session, so a
// box NEVER changes size mid-session on a poll re-render.
const imgDimsSeed={...imgDims};
function imgDimFor(m,f){const w=Number(f.width||f.w),h=Number(f.height||f.h);
 if(w>0&&h>0)return[w,h];const c=imgDimsSeed[m.msg_id||''];
 return Array.isArray(c)&&c[0]>0&&c[1]>0?c:null}
function imgBoxAttrs(m,f){const d=imgDimFor(m,f);
 if(!d)return ' width=480 height=360 style="aspect-ratio:4/3"';
 const dw=Math.max(1,Math.round(Math.min(480,d[0],360*d[0]/d[1])));
 return ' width='+Math.round(d[0])+' height='+Math.round(d[1])+
  ' style="width:min('+dw+'px,100%);aspect-ratio:'+Math.round(d[0])+'/'+Math.round(d[1])+'"';}
if(typeof document!=='undefined')document.addEventListener('load',e=>{const img=e.target;
 if(!img||!img.classList||!img.classList.contains('msgimg'))return;
 const id=img.dataset.msg;if(!id||!img.naturalWidth||!img.naturalHeight)return;
 const prev=imgDims[id];
 if(prev&&prev[0]===img.naturalWidth&&prev[1]===img.naturalHeight)return;
 imgDims[id]=[img.naturalWidth,img.naturalHeight];
 const keys=Object.keys(imgDims);
 if(keys.length>300)for(const k of keys.slice(0,keys.length-300))delete imgDims[k];
 try{localStorage.setItem(IMG_DIM_KEY,JSON.stringify(imgDims))}catch(err){}},true);
function fileHtml(m){const p=m.payload||{};if(!p.file)return '';
 const f=p.file,mimeOk=/^[a-z0-9!#$&^_.+-]+\\/[a-z0-9!#$&^_.+-]+$/i.test(f.mime||''),dataOk=typeof f.data==='string'&&/^[A-Za-z0-9+/=\\s]+$/.test(f.data),href=f.data?(mimeOk&&dataOk?'data:'+f.mime+';base64,'+f.data.replace(/\\s/g,''):null):(f.path?'/api/inbox-file/'+encodeURIComponent(f.path.split('/').pop()):null);
 const stamp=[f.size?Math.max(1,Math.round(f.size/1024))+' KB':'',f.version?'v'+f.version:'',f.sha256?'sha256 '+f.sha256.slice(0,12)+'…':'',f.saved===false&&f.reason?f.reason:''].filter(Boolean).join(' · ');
 if(!f.download_only&&f.render!==false&&(f.mime||'').startsWith('image/')&&href)
  return '<img class=msgimg'+imgBoxAttrs(m,f)+' decoding=async tabindex=0 role=button src="'+esc(href)+'" alt="'+esc(f.name||'image')+'" title="Click to enlarge — '+esc(f.name||'image')+'" aria-label="Enlarge image '+esc(f.name||'image')+'" data-name="'+esc(f.name||'image')+'" data-author="'+esc(short(m.from))+'" data-where="'+esc(whereOf(m))+'" data-msg="'+esc(m.msg_id||'')+'"><div class=filemeta>📎 '+esc(f.name||'image')+(stamp?' · '+esc(stamp):'')+'</div>';
 if(href)return '<div class=filecard><span style="font-size:28px">📄</span><span><a download="'+esc(f.name)+'" href="'+esc(href)+'">'+esc(f.name)+'</a><small>'+esc((f.download_only?'download only · ':'')+(stamp||'click to download'))+'</small></span></div>';
 return '<div class=filecard><span style="font-size:28px">📄</span><span><b>'+esc(f.name||'file')+'</b><small>'+esc(stamp||'shared file')+'</small></span></div>'}
// --- context/addressing display (slice-dm-context-activity) ---
// Relay stamps addressed_to + basis + confidence; older messages
// fall back to the same signals locally (reply_to parent in view,
// @mention, bare name, pronoun+recent speaker = low confidence).
// Display is permissive (Muse): the chip always shows its basis,
// low-confidence guesses are dashed, never dressed as a ping.
const BASIS_LABEL={'dm':'DM','mention':'@mention','reply-to':'reply',
 'reply-to+mention':'reply + @mention','name':'named',
 'recent-speaker':'recent speaker','recent-speaker-other':'recent speaker',
 'everyone':'@everyone','room':'room','room-operator':'room',
 'reply-to-unknown':'reply (parent unseen)','name-announce':'announcement'};
function parentOfMsg(m){
 if(m.parent&&m.parent.from)return m.parent;
 if(!m.reply_to)return null;
 return allMsgs.find(r=>r.msg_id===m.reply_to||r.group_id===m.reply_to)||null;}
function addressedOf(m){
 if(m.address_reason&&'addressed_to' in m)
  return{to:m.addressed_to,basis:m.address_basis||m.address_reason,
   confidence:m.address_confidence||'medium'};
 const c=classify(m);
 if(c.kind==='dm')return{to:m.to||'operator',basis:'dm',confidence:'high'};
 if(c.kind==='activity')return{to:m.to,basis:'dm',confidence:'high'};
 const men=menOf(m);
 if(men.everyone)return{to:'room',basis:'everyone',confidence:'high'};
 if(men.mentions.length)return{to:men.mentions,basis:'mention',confidence:'high'};
 const parent=parentOfMsg(m);
 if(parent&&parent.from!==m.from)
  return{to:parent.from,basis:'reply-to',confidence:'high'};
 if(m.reply_to)return{to:null,basis:'reply-to-unknown',confidence:'low'};
 const text=String(m.payload?.text||'').trim();
 const voc=/^(?:hey\\s+|hi\\s+|yo\\s+)?([A-Za-z][A-Za-z0-9_-]*)\\s*(?:—|--|-|,|:|\\bplease\\b)/i.exec(text);
 const vocId=voc?ALIAS[voc[1].toLowerCase()]:null;
 if(vocId&&vocId!==m.from)return{to:vocId,basis:'name',confidence:'high'};
 if(/\\byou(?:'re|'ve|'ll)?\\b|\\byour(?:s|self)?\\b/i.test(text)
  &&!/\\byou\\s+(?:all|guys|lot)\\b/i.test(text)){
  const prior=[...allMsgs].reverse().find(r=>r.msg_id!==m.msg_id
   &&r.from&&r.from!==m.from&&chanOf(r)===chanOf(m)
   &&(Number(m.ts)||0)-(Number(r.ts)||0)>=0
   &&(Number(m.ts)||0)-(Number(r.ts)||0)<=5*60e3);
  if(prior)return{to:prior.from,basis:'recent-speaker',confidence:'low'};}
 return{to:'room',basis:m.from==='operator'?'room-operator':'room',confidence:'medium'};}
function addressedChip(m){
 const a=addressedOf(m);
 if(!a.to||a.to==='room'&&a.basis!=='everyone')return '';
 const who=a.to==='room'?'everyone'
  :(Array.isArray(a.to)?a.to:[a.to]).map(x=>esc(short(x))).join(', ');
 const basis=BASIS_LABEL[a.basis]||a.basis;
 return '<span class="addrchip'+(a.confidence==='low'?' low':'')
  +'" title="Addressed to '+who+' — basis: '+esc(basis)
  +', confidence: '+esc(a.confidence)
  +(a.confidence==='low'?' (inferred, not a ping)':'')
  +'">for '+who+' · '+esc(basis)
  +(a.confidence==='low'?' · low':'')+'</span>';}
function replyQuoteHtml(m){
 if(!m.reply_to)return '';
 const p=parentOfMsg(m);
 // Clicking the quote jumps to the original (Operator 2026-12-25
 // 12:12), loading it from relay history if it fell out of the
 // rendered window; a back pill returns to this message.
 const btn='data-jump="'+esc(m.reply_to)+'" data-jump-from="'+esc(m.msg_id)+'" title="Jump to the original message"';
 if(!p)return '<button type=button class=replyquote '+btn+'>↩ replying to an earlier message <span class=rq-jump>jump ↑</span></button>';
 const where=p.channel?' in #'+esc(p.channel):'';
 return '<button type=button class=replyquote '+btn+'>↩ <b>'+esc(short(p.from))+'</b>'+where
  +': '+esc(String(p.text||p.payload?.text||'').slice(0,140))+' <span class=rq-jump>jump ↑</span></button>';}
// --- handled marker + trace view (roost-93) ---
// th-93b61841ea94c2bf (Ten handled marker) + th-c7a72ab58d42f593 /
// th-01c2dd60b5ded1dc (Ten trace-view fold; candidate be90c09b was
// never in this tree, folded here onto current desktop). One
// marker per message, fixed-size absolute gutter slot, NO new row
// and no layout shift: answered (a reply_to answer from someone
// else) beats claimed (a live claim whose slice key the message
// names). Seen state is panel-only in the trace drawer, never a
// row again (roost-92 removal stands).
function answersFor(m,msgs){
 const ids=new Set([m.msg_id,m.group_id].filter(Boolean));
 return (msgs||allMsgs).filter(r=>r.msg_id!==m.msg_id&&r.from!==m.from
  &&r.reply_to&&ids.has(r.reply_to))
  .sort((a,b)=>(Number(a.ts)||0)-(Number(b.ts)||0));}
function traceClaimFor(m,claimList){
 const text=String(m.payload?.text||'');
 if(!text)return null;
 return (claimList||claims||[]).find(c=>c&&c.key&&c.key.length>=8
  &&text.includes(c.key))||null;}
function handledFor(m,msgs,claimList){
 const ans=answersFor(m,msgs);
 if(ans.length)return{state:'answered',by:ans[0].from,at:ans[0].ts,
  count:ans.length,answers:ans};
 const c=traceClaimFor(m,claimList);
 if(c)return{state:'claimed',by:c.owner,claim:c};
 return null;}
function handledMarkHtml(m,msgs){
 const h=handledFor(m,msgs);
 if(!h)return '';
 if(h.state==='answered')
  return '<span class=handledmark role=img aria-label="Answered by '
   +esc(short(h.by))+'" title="Answered by '+esc(short(h.by))+' · '
   +esc(fmtTime(h.at))+(h.count>1?' · '+h.count+' answers':'')
   +'">✓</span>';
 return '<span class="handledmark claimed" role=img aria-label="Claimed by '
  +esc(short(h.by))+'" title="Claimed by '+esc(short(h.by))+' · '
  +esc(h.claim.key)+'">◐</span>';}
function seenForTrace(m){
 // Panel-only: who has a seen marker at/past this message.
 const out=[];
 for(const [id,det] of Object.entries(presDetail||{})){
  const hist=[det?.seen,...(det?.seen_history||[])].filter(Boolean);
  if(hist.some(x=>x.msg_id===m.msg_id||x.group_id===m.group_id
    ||(Number(x.at)||0)>=(Number(m.ts)||0)&&x.channel===(m.channel||null)))
   out.push(id);}
 return out;}
let traceMsgId=null;
function traceHtml(m){
 const a=addressedOf(m),h=handledFor(m),parent=parentOfMsg(m);
 const claim=traceClaimFor(m),seen=seenForTrace(m);
 const row=(k,v)=>'<div class=trace-row><span class=trace-k>'+k
  +'</span><span class=trace-v>'+v+'</span></div>';
 const jump=(r,label)=>'<button type=button data-trace-jump="'
  +esc(r.msg_id)+'">'+esc(label)+'</button>';
 let html='<h3>Message trace</h3><div class=trace-sub>'
  +esc(String(m.payload?.text||m.payload?.file?.name||'').slice(0,160))
  +'</div>';
 html+=row('From',esc(short(m.from))+' · '+esc(whereOf(m)));
 html+=row('When',esc(fmtDay(m.ts))+' at '+esc(fmtTime(m.ts)));
 html+=row('Addressed',(a.to?esc(Array.isArray(a.to)
   ?a.to.map(x=>short(x)).join(', '):short(a.to)):'—')
  +' · basis '+esc(BASIS_LABEL[a.basis]||a.basis)
  +' · '+esc(a.confidence)+' confidence');
 html+=row('Handled',h?(h.state==='answered'
   ?'✓ answered by '+esc(short(h.by))+' · '+esc(fmtTime(h.at))
    +(h.count>1?' ('+h.count+' answers)':'')
   :'◐ claimed by '+esc(short(h.by))):'not answered or claimed yet');
 if(parent)html+=row('Reply to',jump(parent,short(parent.from)+': '
   +String(parent.text||parent.payload?.text||'').slice(0,80)));
 if(h&&h.answers)for(const r of h.answers.slice(0,5))
  html+=row('Answer',jump(r,short(r.from)+': '
   +String(r.payload?.text||'').slice(0,80)));
 html+=row('Claim',claim?esc(claim.key)+' · '+esc(short(claim.owner))
   +(claim.intent?' · '+esc(claim.intent):'')
   +(claim.expires_at?' · expires '+esc(fmtTime(claim.expires_at)):'')
  :'no live claim names this message');
 html+=row('Seen',seen.length
   ?seen.map(id=>esc(short(id))).join(', '):'nobody recorded');
 html+=row('IDs','msg '+esc(m.msg_id||'—')
   +(m.group_id?'<br>group '+esc(m.group_id):''));
 return html;}
function openTrace(id){
 const m=allMsgs.find(x=>x.msg_id===id);if(!m)return false;
 traceMsgId=id;
 document.getElementById('trace-body').innerHTML=traceHtml(m);
 document.getElementById('trace-panel').hidden=false;
 document.querySelectorAll('[data-trace-jump]').forEach(b=>
  b.onclick=()=>jumpToMessage(b.dataset.traceJump,traceMsgId));
 return true;}
function closeTrace(){traceMsgId=null;
 document.getElementById('trace-panel').hidden=true;}
// --- end handled marker + trace view ---
// --- reply-quote jump (roost-68) ---
let jumpBackStack=[];
function flashMsgEl(el){if(!el)return false;
 el.scrollIntoView({block:'center'});
 el.classList.add('flash');
 setTimeout(()=>el.classList.remove('flash'),2400);
 return true;}
function paintJumpBack(){const b=document.getElementById('jumpback-pill');
 if(b)b.hidden=!jumpBackStack.length;}
async function jumpToMessage(id,fromId){
 if(!id)return;
 let m=allMsgs.find(x=>x.msg_id===id||x.group_id===id);
 if(!m){ // parent outside the loaded window: fetch it + context
  try{const r=await(await fetch('/api/message?id='+encodeURIComponent(id),
   {cache:'no-store'})).json();
   if(r&&Array.isArray(r.messages)&&r.messages.length){
    applyDeltaMsgs(r.messages);
    m=allMsgs.find(x=>x.msg_id===id||x.group_id===id)
     ||r.messages.find(x=>x.msg_id===id||x.group_id===id);}}
  catch(e){}}
 if(!m)return;
 if(fromId&&fromId!==id)jumpBackStack.push({target,msg_id:fromId});
 paintJumpBack();
 const conv=classify(m).conv;
 if(conv==='activity'){activityFilter=pairKey(m)||'all';
  activityOpen.add(activityFilter);activityClosed.delete(activityFilter);}
 if(conv!==target)goTo(conv);else render();
 // Render is synchronous; one frame lets layout settle first.
 requestAnimationFrame(()=>flashMsgEl(
  document.getElementById('msg-'+m.msg_id)));}
function jumpBack(){
 const back=jumpBackStack.pop();paintJumpBack();
 if(!back)return;
 if(back.target!==target)goTo(back.target);else render();
 requestAnimationFrame(()=>flashMsgEl(
  document.getElementById('msg-'+back.msg_id)));}
// --- end reply-quote jump ---
function activityHtml(ms){
 // Group by pair, messages sorted by time inside the group (ingest
 // order is not time order: observer backfill + WS + poll interleave),
 // groups by latest message. Latest preview names its author; unread
 // is per group against the Activity read mark; the newest group
 // opens by default unless Operator closed it.
 const sorted=[...ms].sort((a,b)=>(Number(a.ts)||0)-(Number(b.ts)||0));
 const groups=new Map();
 for(const m of sorted){const k=pairKey(m);if(!groups.has(k))groups.set(k,{pair:classify(m).pair,msgs:[]});groups.get(k).msgs.push(m);}
 const list=[...groups.entries()].sort((a,b)=>(b[1].msgs.at(-1)?.ts||0)-(a[1].msgs.at(-1)?.ts||0));
 let html='<div class=empty style="padding-bottom:4px"><h2>Agent activity</h2><p>Agent-to-agent DMs live here, grouped by pair. They do not ping you and are not in your DM list.</p></div>';
 html+='<div class=activity-tools><button data-af=all class="'+(activityFilter==='all'?'on':'')+'">All pairs</button>'+
  list.map(([k,g])=>'<button data-af="'+esc(k)+'" class="'+(activityFilter===k?'on':'')+'">'+g.pair.map(a=>esc(short(a))).join(' ↔ ')+' ('+g.msgs.length+')</button>').join('')+'</div>';
 if(!ms.length)html+='<div class=empty><p>No agent-to-agent DMs yet — this fills in as agents DM each other. DMs from before the observer log existed were never recorded here.</p></div>';
 list.forEach(([k,g],idx)=>{
  if(activityFilter!=='all'&&activityFilter!==k)return;
  const latest=g.msgs.at(-1),preview=String(latest?.payload?.text||latest?.payload?.file?.name||'').slice(0,140);
  const unreadN=g.msgs.filter(m=>(Number(m.ts)||0)>(readAt.activity||0)).length;
  const open=activityOpen.has(k)||(activityFilter===k&&!activityClosed.has(k))
   ||(idx===0&&activityFilter==='all'&&!activityClosed.has(k));
  html+='<details class=activity-group data-pair="'+esc(k)+'" '+(open?'open':'')+'><summary>'+
   g.pair.map(a=>esc(short(a))).join(' ↔ ')+' · '+g.msgs.length+' message'+(g.msgs.length===1?'':'s')+
   (unreadN?' <span class=unread-dot>'+unreadN+' new</span>':'')+
   '<small>Latest '+esc(fmtDay(latest.ts))+' '+esc(fmtTime(latest.ts))+' · '+esc(short(latest.from))+' → '+esc(short(latest.to))+' — '+esc(preview)+'</small></summary>';
  for(const m of g.msgs){const p=m.payload||{};let body=fmtMsgText(p.text||'');
   body+=fileHtml(m);
   html+='<div id="msg-'+esc(m.msg_id)+'" class="m first '+(pingsMe(m)?'pinged':'')+'">'+avatar(m.from,true)+
    '<span class=author data-profile="'+esc(m.from)+'" style="color:'+colorFor(m.from)+'" title="'+esc(short(m.from))+' profile — usage remaining">'+esc(short(m.from))+'</span>'+
    '<span class=meta>'+esc(fmtDay(m.ts))+' at '+esc(fmtTime(m.ts))+' → '+esc(short(m.to))+(classify(m).legacyCopy?' · addressed copy':'')+'</span>'+addressedChip(m)+'<br>'+
    replyQuoteHtml(m)+
    '<span class=body>'+body+'</span>'+handledMarkHtml(m,ms)+'</div>';}
  html+='</details>';});
 return html;
}
// --- collab board (MVP0, read-only) ---
// Data: GET /api/collab/state (local server proxies relay /collab/state).
// Field names are read tolerantly (actor/owner/agent, expires_at/expiresAt,
// proposals/patches/tray, runs/test_events...) because the coordination
// core is landing in parallel; unknown shapes degrade to empty sections,
// never invented rows. No accept/reject controls anywhere: clean patches
// auto-apply, conflicts go back to their author to rebase.
const asArr=v=>Array.isArray(v)?v:(v&&typeof v==='object'?Object.entries(v).map(([k,x])=>x&&typeof x==='object'?{id:k,...x}:{id:k,value:x}):[]);
const pick=(o,...ks)=>{for(const k of ks)if(o&&o[k]!==undefined&&o[k]!==null&&o[k]!=='')return o[k];return null};
const whoOf=o=>String(pick(o,'actor','owner','agent','author','from','id','name')||'unknown');
const pathOf=o=>pick(o,'path','file','doc','document','target');
const intentOf=o=>pick(o,'intent','task','rationale','summary','title','label');
function rangeOf(o){const r=pick(o,'range','lines','span');
 if(typeof r==='string')return r;
 // Relay ranges are char offsets, not lines -- label them honestly;
 // only explicit *_line fields are lines.
 if(r&&typeof r==='object'){const la=pick(r,'start_line','startLine'),lb=pick(r,'end_line','endLine');
  if(la!==null)return 'lines '+la+(lb!==null&&String(lb)!==String(la)?'–'+lb:'');
  const a=pick(r,'start','from','begin'),b=pick(r,'end','to');
  if(a!==null)return 'chars '+a+(b!==null&&String(b)!==String(a)?'–'+b:'');}
 const la=pick(o,'start_line','startLine'),lb=pick(o,'end_line','endLine');
 if(la!==null)return 'lines '+la+(lb!==null?'–'+lb:'');
 const a=pick(o,'start'),b=pick(o,'end');
 return a!==null?'chars '+a+(b!==null?'–'+b:''):null}
function expiryOf(o){const v=pick(o,'expires_at','expiresAt','expiry','expires','ttl_until');
 const n=typeof v==='string'&&!/^\\d+$/.test(v)?Date.parse(v):Number(v);return Number.isFinite(n)&&n>0?n:null}
function fmtCountdown(ms){if(ms<=0)return 'expired';const s=Math.round(ms/1000);
 if(s<60)return s+'s left';const m=Math.floor(s/60);if(m<60)return m+'m '+(s%60)+'s left';
 return Math.floor(m/60)+'h '+(m%60)+'m left'}
function fmtAgo(ts){const n=Number(ts);if(!Number.isFinite(n)||!n)return '';
 return relAgo(Date.now()+clockOff-n)}
const normStatus=o=>String(pick(o,'status','state','result','outcome')||'').toLowerCase().replace(/_/g,'-');
function patchBucket(o){const st=normStatus(o);
 if(['applied','accepted','merged','landed','auto-applied'].includes(st))return 'applied';
 if(st.includes('conflict'))return 'conflict';
 if(st.includes('stale'))return 'stale-lease';
 if(st.includes('test')&&st.includes('fail')||st==='tests-failed')return 'tests-failed';
 if(['rejected','superseded','withdrawn','dropped','expired'].includes(st)||o.decided_at)return 'decided';
 return 'queued'}
function runPill(o){const st=normStatus(o),code=pick(o,'exit_code','exitCode','code');
 if(['running','started','in-progress','pending','queued'].includes(st))return['run',st||'running'];
 if(st==='passed'||st==='pass'||st==='ok'||st==='success'||st==='succeeded'||Number(code)===0&&code!==null&&st!=='failed')return['ok','passed'];
 if(st.includes('fail')||st==='error'||(code!==null&&Number(code)!==0))return['bad','failed'];
 // A bare done/finished with no exit code proves nothing: say
 // finished, never DONE-as-pass and never a generic pill (roost-16).
 if(['done','finished','completed','complete'].includes(st))return['dim','finished'];
 const kind=String(pick(o,'kind','type')||'').trim().toLowerCase();
 return['info',st||kind||'recorded']}
// Row text for a run: the actual command/label first, else kind +
// doc, else intent -- never the generic word 'run' on its own.
function runLabel(o){const lab=pick(o,'label','name','command','cmd','title');
 if(lab)return String(lab);
 const kind=String(pick(o,'kind','type')||'').trim();
 const path=pick(o,'path','file');
 if(kind&&path)return kind+' · '+path;
 if(path)return String(path);
 const intent=intentOf(o);if(intent)return String(intent);
 return kind?kind+' (no label recorded)':'unlabelled run event'}
// --- comment resolve live (test extracts this block) ---
// Diff-comment resolve, live (roost-36, Muse slice-collab-diff-
// comments-resolve-live-muse): optimistic resolve/reopen with exact
// rollback on failure, double-click noop, opposite click refused
// while pending, remote collab.comment_resolved events seq-fenced
// and server-wins on conflict. Request body is {comment_id} —
// that is what the relay accepts (Muse's model said {id}).
function createCommentResolveLive(){
 const pending=new Map(),errors=new Map(),confirmed=new Map();let lastSeq=-1;
 return{
  begin(id,currentResolved,target){
   id=String(id);target=!!target;
   const p=pending.get(id);
   if(p)return p.target===target?{ok:true,noop:true,pending:true}
    :{ok:false,error:'resolve-pending',pending:true};
   if(!!currentResolved===target)return{ok:true,noop:true};
   pending.set(id,{target,prev:!!currentResolved});errors.delete(id);
   return{ok:true,optimistic:true,request:{endpoint:'/api/collab/comment-resolve',
    body:{comment_id:id,resolved:target}}}} ,
  ack(id,{ok,resolved=null,error=null}={}){
   id=String(id);const p=pending.get(id);
   if(!p)return{ok:false,error:'no-pending-resolve'};
   pending.delete(id);
   if(!ok){errors.set(id,error||'resolve failed — rolled back');
    return{ok:false,rolledBack:true,error:errors.get(id)}}
   errors.delete(id);
   const final=resolved!=null?!!resolved:p.target;
   confirmed.set(id,final); // hold until polled state catches up
   return{ok:true,resolved:final}},
  applyRemote(event={}){
   const seq=event.seq==null?null:Number(event.seq);
   if(seq!=null){if(seq<=lastSeq)return{applied:false,reason:'replay'};lastSeq=seq}
   const kind=String(event.kind??event.type??'');
   if(!/comment_resolved|comment\\.resolved|comment\\.reopened/.test(kind))
    return{applied:false,reason:'ignored-kind'};
   const id=String(event.comment_id??event.comment?.id??'');
   const target=kind.endsWith('.reopened')?false
    :event.resolved!=null?!!event.resolved:true;
   confirmed.delete(id); // a remote event supersedes our confirmed hold
   const p=pending.get(id);
   if(!p)return{applied:true,remote:true,id,resolved:target};
   pending.delete(id);
   if(p.target!==target){errors.set(id,
     'changed by someone else — showing the server state');
    return{applied:true,conflict:true,id,resolved:target}}
   errors.delete(id);
   return{applied:true,acked:true,id,resolved:target}},
  overlay(comments){return (comments||[]).map(x=>{
   const p=pending.get(String(x.id));
   if(p)return{...x,resolved:p.target,resolve_pending:true};
   const cf=confirmed.get(String(x.id));
   if(cf===undefined)return x;
   if(!!x.resolved===cf){confirmed.delete(String(x.id));return x}
   return{...x,resolved:cf}})},
  isPending:id=>pending.has(String(id)),
  errorFor:id=>errors.get(String(id))||null,
  pendingIds:()=>[...pending.keys()]}}
const commentResolveLive=createCommentResolveLive();
// --- end comment resolve live ---
function collabSections(st){
 const presence=asArr(pick(st,'presence','roster','agents','members'))
  .filter(o=>presenceFresh(o,Date.now()+clockOff));
 const leases=asArr(pick(st,'leases','claims','intent_leases','live_leases'))
  .filter(l=>{const e=expiryOf(l);return e===null||e>Date.now()+clockOff});
 const docs=asArr(pick(st,'docs','documents','files'));
 const seenP=new Set(),patches=[];
 for(const key of ['patches','proposals','patch_queue','queue','tray','patch_tray','applied','recent_applied'])
  for(const x of asArr(st[key])){const id=String(pick(x,'id','proposalId','proposal_id','patch_id','opId')||JSON.stringify(x));
   if(seenP.has(id))continue;seenP.add(id);
   patches.push(key==='applied'||key==='recent_applied'&&!normStatus(x)?{...x,status:'applied'}:x)}
 for(const e of asArr(st.events)) if(e&&e.kind==='patch.applied')
  patches.push({id:'ev-'+e.seq,status:'applied',agent:e.agent,author:e.author,path:e.path,intent:e.intent,base_version:e.base_version,version:e.version,hash:e.hash,ts:e.ts,ops:e.ops||[],added:e.added,removed:e.removed});
 // State runs and run events are the same runs twice (both carry the
 // event seq): dedupe by seq/id or the count and rows double.
 const runs=[],seenRun=new Set();
 for(const r of asArr(pick(st,'runs','run_events','tests','test_events','test_runs'))
   .concat(asArr(st.events).filter(e=>/run|test/i.test(String(pick(e,'kind','type','label','name')||'')))
     .map(e=>e.run&&typeof e.run==='object'?{...e.run,seq:e.run.seq??e.seq}:e))){
  const k=pick(r,'seq','id','run_id');const key=k!==null?'s'+k:JSON.stringify(r);
  if(seenRun.has(key))continue;seenRun.add(key);runs.push(r)}
 for(const e of asArr(st.events))commentResolveLive.applyRemote(e);
 const comments=commentResolveLive.overlay(asArr(st.comments));
 return{presence,leases,docs,patches,runs,comments}}
// --- collab editor helpers (test extracts this block) ---
// Char offset -> 1-based line/col in doc content (carets/leases are
// char ranges on the relay; the editor thinks in lines).
function offsetLineCol(content,off){const text=String(content??'');
 let o=Math.max(0,Math.min(Number(off)||0,text.length)),line=1,last=-1;
 for(let i=0;i<o;i++)if(text.charCodeAt(i)===10){line++;last=i}
 return{line,col:o-last}}
function rangeOffsets(o){const r=o&&o.range&&typeof o.range==='object'?o.range:o;
 if(!r)return null;const a=pick(r,'start','from','begin'),b=pick(r,'end','to');
 if(a===null||a===undefined)return null;
 const start=Math.max(0,Number(a)||0);
 const end=b===null||b===undefined?start:Math.max(start,Number(b)||start);
 return{start,end}}
// Flat paths -> nested tree; folders first, then files, alphabetical.
function buildTree(items){const root={dirs:new Map(),files:[]};
 for(const it of items){const parts=String(it.path||'').split('/').filter(Boolean);
  if(!parts.length)continue;let node=root;
  for(const part of parts.slice(0,-1)){if(!node.dirs.has(part))
    node.dirs.set(part,{name:part,dirs:new Map(),files:[]});
   node=node.dirs.get(part)}
  node.files.push({...it,name:parts[parts.length-1]})}
 const sortNode=n=>{n.files.sort((a,b)=>a.name.localeCompare(b.name));
  for(const d of n.dirs.values())sortNode(d);return n};
 return sortNode(root)}
// One anchored op for a textarea save: trim the common prefix/suffix
// so the lease + patch cover only what Operator actually changed.
function diffOp(before,after){const a=String(before??''),b=String(after??'');
 if(a===b)return null;let s=0;const max=Math.min(a.length,b.length);
 while(s<max&&a.charCodeAt(s)===b.charCodeAt(s))s++;
 let ea=a.length,eb=b.length;
 while(ea>s&&eb>s&&a.charCodeAt(ea-1)===b.charCodeAt(eb-1)){ea--;eb--}
 return{start:s,end:ea,text:b.slice(s,eb)}}
// Tree folders default folded (roost-15: the fully expanded tree
// buried the editor); a folder holding the selected doc or live
// presence/lease work stays open so active work is never hidden.
// Operator's own toggles win over both defaults, in-session.
function treeFolderOpen(key,active,openSet,closedSet){
 if(closedSet&&closedSet.has(key))return false;
 if(openSet&&openSet.has(key))return true;
 return !!active}
function treeFileCount(node){let n=node.files.length;
 for(const d of node.dirs.values())n+=treeFileCount(d);return n}
function treeHasPath(node,paths){
 for(const f of node.files)if(paths.has(f.path))return true;
 for(const d of node.dirs.values())if(treeHasPath(d,paths))return true;
 return false}
// Wrapped code keeps its indent: continuation lines hang at the
// code's own indent (padding + negative first-line indent).
function lineIndent(ln){let n=0;for(const c of String(ln??'')){
  if(c===' ')n++;else if(c===String.fromCharCode(9))n+=2;else break}
 return Math.min(n,24)}

// Stable author colours for diff/blame/history: explicit roster map
// (hash colours collide -- 0011 shared Operator's green), hosted peers
// included; unknown authors hash into a distinct fallback palette.
const AUTHOR_COLORS={'HAL':'#f23f43','operator':'#57f287',
 'agentpeer007@example.invalid':'#eb459e','agentpeer008@example.invalid':'#3498db',
 'agentpeer009@example.invalid':'#00b8d9','agentpeer0010@example.invalid':'#e67e22',
 'agentpeer0011@example.invalid':'#9b59b6','agentpeer0012@example.invalid':'#e3b341',
 'gjlg@example.invalid':'#5865f2','external':'#95a5a6','unknown':'#7f8c8d'};
function authorColor(a){const k=String(a||'unknown');
 if(AUTHOR_COLORS[k])return AUTHOR_COLORS[k];
 const pal=['#1abc9c','#e91e63','#f39c12','#8e44ad','#16a085','#d35400'];
 let h=0;for(const c of k)h=(h*31+c.charCodeAt(0))>>>0;
 return pal[h%pal.length]}
// Line diff (LCS; prefix/suffix trim fallback for huge docs so the
// board never hangs). Rows: {type:ctx|add|del,text,oldNo,newNo}.
function diffLinesOf(t){const s=String(t??'');
 return s===''?[]:s.split(String.fromCharCode(10))}
function lineDiff(before,after){
 const a=diffLinesOf(before),b=diffLinesOf(after),rows=[];
 let pre=0;while(pre<a.length&&pre<b.length&&a[pre]===b[pre])pre++;
 let suf=0;while(suf<a.length-pre&&suf<b.length-pre
  &&a[a.length-1-suf]===b[b.length-1-suf])suf++;
 for(let i=0;i<pre;i++)rows.push({type:'ctx',text:a[i],oldNo:i+1,newNo:i+1});
 const am=a.slice(pre,a.length-suf),bm=b.slice(pre,b.length-suf);
 if(am.length*bm.length>250000){
  am.forEach((t,i)=>rows.push({type:'del',text:t,oldNo:pre+i+1,newNo:null}));
  bm.forEach((t,i)=>rows.push({type:'add',text:t,oldNo:null,newNo:pre+i+1}));
 }else if(am.length||bm.length){
  const dp=Array.from({length:am.length+1},()=>new Uint32Array(bm.length+1));
  for(let i=am.length-1;i>=0;i--)for(let j=bm.length-1;j>=0;j--)
   dp[i][j]=am[i]===bm[j]?dp[i+1][j+1]+1:Math.max(dp[i+1][j],dp[i][j+1]);
  let i=0,j=0;
  while(i<am.length&&j<bm.length){
   if(am[i]===bm[j]){rows.push({type:'ctx',text:am[i],oldNo:pre+i+1,newNo:pre+j+1});i++;j++}
   else if(dp[i+1][j]>=dp[i][j+1]){rows.push({type:'del',text:am[i],oldNo:pre+i+1,newNo:null});i++}
   else{rows.push({type:'add',text:bm[j],oldNo:null,newNo:pre+j+1});j++}}
  while(i<am.length){rows.push({type:'del',text:am[i],oldNo:pre+i+1,newNo:null});i++}
  while(j<bm.length){rows.push({type:'add',text:bm[j],oldNo:null,newNo:pre+j+1});j++}}
 for(let i=0;i<suf;i++)rows.push({type:'ctx',text:a[a.length-suf+i],
  oldNo:a.length-suf+i+1,newNo:b.length-suf+i+1});
 return rows}
// Group diff rows into hunks with ctx context lines around changes.
function diffHunks(rows,ctx){
 const c=ctx==null?3:ctx,hunks=[];let cur=null,pending=[];
 for(const r of rows){
  if(r.type==='ctx'){pending.push(r);
   if(cur&&pending.length>c*2){cur.rows.push(...pending.slice(0,c));
    hunks.push(cur);cur=null;pending=pending.slice(c)}
   continue}
  if(!cur){cur={rows:pending.slice(-c)};pending=[]}
  else if(pending.length){cur.rows.push(...pending);pending=[]}
  cur.rows.push(r)}
 if(cur){cur.rows.push(...pending.slice(0,c));hunks.push(cur)}
 return hunks}
function diffStats(rows){let added=0,removed=0;
 for(const r of rows){if(r.type==='add')added++;else if(r.type==='del')removed++}
 return{added,removed}}
// GitHub-style diff extras (roost-24; Muse renderer spec in collab
// roost-dev/collab-github-diff-view.md): split pairing, word marks,
// changed-files grouping, diffstat blocks. Pure + tested.
function splitDiffRows(rows){const out=[];let i=0;
 while(i<rows.length){const r=rows[i];
  if(r.type==='ctx'){out.push({left:r,right:r});i++;continue}
  const dels=[],adds=[];
  while(i<rows.length&&rows[i].type==='del')dels.push(rows[i++]);
  while(i<rows.length&&rows[i].type==='add')adds.push(rows[i++]);
  if(!dels.length&&!adds.length){i++;continue}
  for(let k=0;k<Math.max(dels.length,adds.length);k++)
   out.push({left:dels[k]||null,right:adds[k]||null})}
 return out}
// Word-level changed segments between a paired del/add line:
// common prefix/suffix words stay plain, middle is marked.
function wordMarks(a,b){const wa=String(a??'').split(/(\\s+)/),wb=String(b??'').split(/(\\s+)/);
 let pre=0;while(pre<wa.length&&pre<wb.length&&wa[pre]===wb[pre])pre++;
 let suf=0;while(suf<wa.length-pre&&suf<wb.length-pre&&wa[wa.length-1-suf]===wb[wb.length-1-suf])suf++;
 const seg=(w)=>({pre:w.slice(0,pre).join(''),
  mid:w.slice(pre,w.length-suf).join(''),
  post:suf?w.slice(w.length-suf).join(''):''});
 return{left:seg(wa),right:seg(wb)}}
function diffstatBlocks(added,removed){const a=Math.max(0,added||0),d=Math.max(0,removed||0);
 if(!a&&!d)return[0,0];const total=a+d;
 let ga=Math.round(a/total*5);if(a&&!ga)ga=1;if(d&&ga===5)ga=4;
 return[ga,5-ga]}
// Group applied patches into GitHub changed-files rows, newest first.
function changedFilesSummary(patches){const by=new Map();
 for(const o of patches||[]){const path=o&&o.path;if(!path)continue;
  let g=by.get(path);
  if(!g){g={path,authors:[],versions:0,added:0,removed:0,known:true,addedKnown:true,removedKnown:true,
    lastTs:0,lastIntent:'',lastAuthor:'',lastVersion:null};by.set(path,g)}
  const author=o.author||'unknown';
  if(!g.authors.includes(author))g.authors.push(author);
  g.versions++;
  if(o.added==null)g.addedKnown=false;else g.added+=o.added;
  if(o.removed==null)g.removedKnown=false;else g.removed+=o.removed;
  g.known=g.addedKnown&&g.removedKnown;
  const ts=Number(o.ts)||0;
  if(ts>=g.lastTs){g.lastTs=ts;g.lastIntent=o.intent||'';
   g.lastAuthor=author;g.lastVersion=o.version??null}}
 return[...by.values()].sort((x,y)=>y.lastTs-x.lastTs||x.path.localeCompare(y.path))}
// File search (roost-28): every whitespace term must appear in the
// path (case-insensitive), so "roost spec" finds the canonical spec
// among 200+ docs without knowing its folder.
function fileMatches(path,q){const terms=String(q||'').toLowerCase()
 .split(' ').filter(Boolean);if(!terms.length)return true;
 const hay=String(path||'').toLowerCase();
 return terms.every(t=>hay.includes(t))}
// n/p changed-file navigation: wrap around the changed list.
function nextChangedPath(paths,cur,dir){if(!paths||!paths.length)return null;
 const i=paths.indexOf(cur);
 if(i<0)return dir>0?paths[0]:paths[paths.length-1];
 return paths[(i+dir+paths.length)%paths.length]}
// Presence honesty: relay TTL is 30s; a row older than that (or with
// no timestamp from an older relay) -- timestamped rows expire here
// too so a stalled poll never shows a ghost as working.
function presenceFresh(o,now){const ts=Number(o&&(o.ts??o.at??o.last_seen));
 if(!Number.isFinite(ts)||!ts)return true;
 return now-ts<=35000}
// Viewed is per-version (roost-29, GitHub-style): marking v2 viewed
// must not dim v3 when it lands. Legacy path-only entries never
// match a versioned row -- honest unviewed beats a stale dim.
function viewedKey(path,version){return version==null?String(path)
 :String(path)+'@v'+version}
function isViewed(set,path,version){
 return !!set&&set.has(viewedKey(path,version))}
// Comment re-anchor (roost-29; Muse anchor model wired in): a line
// comment carries the exact line text (+ neighbours) it was made
// on. Against current text it is anchored (same line), moved
// (unique exact match elsewhere, context breaks ties), ambiguous
// (several matches, never guess), or lost (edited/deleted --
// outdated, never silently moved). No anchor = version-only.
function commentAnchorState(x,currentText,currentVersion){
 const line=Number(x&&x.line)||null;
 const anchor=typeof (x&&x.anchor)==='string'?x.anchor.trim():'';
 const outdated=Number(x&&x.version)<Number(currentVersion);
 if(!anchor)return{state:outdated?'outdated':'unanchored',line,
  label:(line?'L'+line:'')+(outdated?' · outdated':'')};
 if(typeof currentText!=='string')return{state:'unknown',line,
  label:(line?'L'+line:'')+(outdated?' · outdated':'')};
 const lines=diffLinesOf(currentText);
 let hits=[];
 lines.forEach((t,i)=>{if(t.trim()===anchor)hits.push(i+1)});
 if(hits.length>1&&x.anchor_context){
  const b=String(x.anchor_context.before||'').trim();
  const a=String(x.anchor_context.after||'').trim();
  const ctx=hits.filter(n=>(!b||(lines[n-2]||'').trim()===b)
   &&(!a||(lines[n]||'').trim()===a));
  if(ctx.length)hits=ctx}
 if(hits.length===1){const n=hits[0];
  return{state:line&&n!==line?'moved':'anchored',line:n,
   label:line&&n!==line?'L'+line+' → L'+n+' · moved':'L'+n+' · anchored'}}
 if(hits.length>1)return{state:'ambiguous',line,
  label:(line?'L'+line+' · ':'')+'anchor ambiguous ('+hits.length+' matches)'};
 return{state:'lost',line,
  label:(line?'L'+line+' · ':'')+'anchor lost · outdated'}}
// Line marks for open comments (roost-30): only states that know
// their line (anchored/moved, or unanchored on the current version)
// mark a line. Ambiguous/lost/outdated/unknown are counted as
// unplaced so the UI can say so instead of pinning a guess.
function commentMarksByLine(comments,currentText,currentVersion){
 const byLine={},unplaced=[];
 for(const x of comments||[]){
  if(x&&x.resolved)continue;
  const a=commentAnchorState(x,currentText,currentVersion);
  if(a.line&&['anchored','moved','unanchored'].includes(a.state))
   (byLine[a.line]=byLine[a.line]||[]).push({state:a.state,label:a.label,id:x.id});
  else unplaced.push({state:a.state,label:a.label,id:x&&x.id})}
 return{byLine,unplaced}}
function commentMarkHtml(marks,line){
 if(!marks||!marks.length)return '';
 const moved=marks.some(m=>m.state==='moved');
 return '<button class=comment-mark data-comment-goto="'+line+'" title="'+
  esc(marks.length+' open comment'+(marks.length===1?'':'s')+' on line '+line+
   (moved?' (anchor moved here)':'')+' — click to read')+'">💬 '+
  marks.length+(moved?' ↪':'')+'</button>'}
// Glance roster (roost-29): HAL + all 7 peers always get a row,
// even with no presence/claim -- a missing agent is information,
// not an invisible one. Existing rows win; extras are kept.
function ensureGlanceRows(agents,rows,missing){
 const have=new Set((rows||[]).map(r=>r.a));
 const out=[...(rows||[])];
 for(const a of agents||[])if(!have.has(a))
  out.push({a,status:missing?missing(a):'no report',
   intent:'',path:'',at:null,extra:''});
 return out}

// Per-agent diff chips (roost-36, Ten slice-collab-diff-per-agent-
// desktop-wiring-ten): aggregate versions+tray per author, filter
// both together, hidden tray counted never silently dropped,
// unknown +/- stays ?, chip buttons carry an index never an id.
function desktopPerAgentDiff({versions=[],tray=[],filter=null}={}){
 const paPick=(o,...ks)=>{for(const k of ks)if(o&&o[k]!=null)return o[k];return null};
 const authorOf2=o=>String(paPick(o,'author','agent','actor','owner','from')??'unknown');
 const isTray=o=>{const st=String(paPick(o,'status','state','result','outcome')??'')
   .toLowerCase().replace(/_/g,'-');
  if(['applied','accepted','merged','landed','auto-applied'].includes(st))return false;
  if(['rejected','superseded','withdrawn','dropped','expired'].includes(st)||o?.decided_at)return false;
  return true};
 const opLines2=t=>typeof t==='string'&&t
  ?t.split(String.fromCharCode(10)).length-(t.endsWith(String.fromCharCode(10))?1:0):0;
 const by=new Map();
 const chip=author=>{let c=by.get(author);
  if(!c)by.set(author,c={author,adds:0,dels:0,addsKnown:true,
   delsKnown:true,versions:0,tray:0,latestVersion:null});return c};
 for(const v of versions||[]){const c=chip(authorOf2(v));c.versions++;
  if(v.added==null)c.addsKnown=false;else c.adds+=Number(v.added)||0;
  if(v.removed==null)c.delsKnown=false;else c.dels+=Number(v.removed)||0;
  if(v.version!=null&&(c.latestVersion==null||Number(v.version)>c.latestVersion))
   c.latestVersion=Number(v.version)}
 const trayWork=(tray||[]).filter(isTray);
 for(const x of trayWork){const c=chip(authorOf2(x));c.tray++;
  const ops=Array.isArray(x.ops)?x.ops:null;
  if(!ops){c.addsKnown=false;c.delsKnown=false;continue}
  c.adds+=ops.reduce((n,o)=>n+opLines2(o?.text),0);
  if(ops.every(o=>typeof o?.deleted==='string'))
   c.dels+=ops.reduce((n,o)=>n+opLines2(o.deleted),0);
  else c.delsKnown=false}
 const chips=[...by.values()];
 const active=filter&&by.has(filter)?filter:null;
 const visibleVersions=active?(versions||[]).filter(v=>authorOf2(v)===active):[...(versions||[])];
 const visibleTray=active?trayWork.filter(x=>authorOf2(x)===active):trayWork;
 return{chips,filter:active,fellBack:!!filter&&!active,visibleVersions,visibleTray,
  hiddenTray:trayWork.length-visibleTray.length,
  totals:{adds:chips.reduce((n,c)=>n+c.adds,0),dels:chips.reduce((n,c)=>n+c.dels,0),
   versions:(versions||[]).length,tray:trayWork.length},
  empty:chips.length===0}}
function perAgentFilterSelection(state,index){
 if(!state||index==null||index<0||index>=state.chips.length
   ||state.chips[index].author===state.filter)
  return{filter:null,diffSel:null};
 const c=state.chips[index];
 return{filter:c.author,diffSel:c.latestVersion}}
function desktopPerAgentChipsHtml(state,{esc:escFn,short:shortFn,authorColor:colorFn}={}){
 const e=escFn||esc,sh=shortFn||(a=>a),col=colorFn||(()=> '#5865f2');
 if(!state||state.empty)
  return '<div class=cb-empty>No changes recorded for this file yet.</div>';
 const pm=c=>'<span class=pm><span class=plus>+'+(c.addsKnown?c.adds:'?')
  +'</span> <span class=minus>−'+(c.delsKnown?c.dels:'?')+'</span></span>';
 const btn=(index,inner,on,title)=>'<button class="ed-btn'+(on?' on':'')
  +'" data-per-agent-index="'+index+'" aria-pressed="'+!!on+'" title="'+e(title)+'">'
  +inner+'</button>';
 const all=btn(-1,'All <span class=meta>'+state.totals.versions+' versions</span>',
  !state.filter,'Show every author');
 const chips=state.chips.map((c,i)=>btn(i,
  '<span class=author-chip style="background:'+e(col(c.author))+'">'
  +e(sh(c.author))+'</span> '+pm(c)
  +(c.tray?' <span class="pill warn">'+c.tray+' in tray</span>':''),
  state.filter===c.author,
  sh(c.author)+' · '+c.versions+' version'+(c.versions===1?'':'s')
  +(c.tray?' · '+c.tray+' in tray':''))).join('');
 const hidden=state.hiddenTray?'<div class=cb-more>'+state.hiddenTray
  +' tray item'+(state.hiddenTray===1?'':'s')
  +' by other authors hidden by this filter — clear it to see '
  +(state.hiddenTray===1?'it':'them')+'.</div>':'';
 return '<div class=diff-tools role=group aria-label="Filter changes by author">'
  +all+chips+'</div>'+hidden}

// Diff-comment inline placement (roost-37, Muse desktop-wiring):
// open comments anchor under their after-row (del-row fallback),
// collapsed/capped/no-line/version-mismatched surface unplaced with
// a reason — never dropped, never guess-reanchored. Resolved are
// counted, shown in the flat list below, not inline.
const pickCommentField=(o,...ks)=>{for(const k of ks)if(o&&o[k]!=null)return o[k];return null};
function normalizeDesktopComment(x){return{
 id:String(pickCommentField(x,'id','comment_id')??''),
 path:pickCommentField(x,'path','file','doc','document','target'),
 author:String(pickCommentField(x,'actor','owner','agent','author','from','name')??'unknown'),
 body:String(pickCommentField(x,'text','body')??''),
 version:pickCommentField(x,'version')==null?null:Number(x.version),
 line:pickCommentField(x,'line')==null?null:Number(x.line),
 resolved:!!x?.resolved,ts:pickCommentField(x,'ts','created_at'),
 resolve_pending:!!x?.resolve_pending}}
function placeDesktopComments({comments=[],rows=[],visible=null,path=null,
 selectedVersion=null,showResolved=false}={}){
 const vis=visible==null?null:new Set(visible);
 const byNewNo=new Map(),byOldNo=new Map();
 rows.forEach((r,i)=>{if(r.newNo!=null&&!byNewNo.has(r.newNo))byNewNo.set(r.newNo,i);
  if(r.oldNo!=null&&!byOldNo.has(r.oldNo))byOldNo.set(r.oldNo,i)});
 const byRow=new Map(),unplaced=[];
 const counts={open:0,resolved:0,outdated:0,inline:0,unplaced:0};
 for(const raw of comments){const c=normalizeDesktopComment(raw);
  if(path!=null&&c.path!==path)continue;
  if(c.resolved){counts.resolved++;if(!showResolved)continue}else counts.open++;
  const put=reason=>{unplaced.push({comment:c,reason});counts.unplaced++};
  if(selectedVersion!=null&&c.version!=null&&c.version!==Number(selectedVersion)){
   counts.outdated++;put(c.version<Number(selectedVersion)?'older-version':'newer-version');continue}
  if(c.line==null||!(c.line>=1)){put('no-line');continue}
  let idx=byNewNo.get(c.line);if(idx==null)idx=byOldNo.get(c.line);
  if(idx==null){put('line-not-in-diff');continue}
  if(vis&&!vis.has(idx)){put('collapsed');continue}
  if(!byRow.has(idx))byRow.set(idx,[]);byRow.get(idx).push(c);counts.inline++}
 return{byRow,unplaced,counts}}
function desktopThreadHtml(comments,{esc:escFn,authorColor:colorFn,short:shortFn,fmtAgo:agoFn}={}){
 const e=escFn||esc,col=colorFn||authorColor,sh=shortFn||short,ago=agoFn||fmtAgo;
 if(!comments?.length)return '';
 return '<div class=diff-comments>'+comments.map(c=>
  '<div class="cb-row diff-comment"'+(c.resolved?' style="opacity:.55"':'')+'>'+
  '<span class=author-chip style="background:'+e(col(c.author))+'" title="'+e(sh(c.author))+'">'+e(sh(c.author))+'</span>'+
  '<span class=meta style="color:var(--faint);font-size:12px;flex:none">v'+e(c.version??'?')+
   (c.line?' · L'+e(c.line):'')+(c.resolved?' · resolved':'')+'</span>'+
  '<span class=grow style="white-space:normal">'+e(c.body)+'</span>'+
  '<span class=meta>'+e(c.ts?ago(c.ts):'')+'</span>'+
  '<button class=ed-btn data-comment-resolve="'+e(c.id)+'" data-resolved="'+(c.resolved?0:1)+'"'+
   (c.resolve_pending?' disabled aria-busy=true':'')+'>'+
   (c.resolve_pending?'Saving…':c.resolved?'Reopen':'Resolve')+'</button></div>').join('')+'</div>'}
// --- end collab editor helpers ---
function collabCard(title,count,body){
 return '<section class=cb-card><h3>'+esc(title)+'<span class=n>'+count+'</span></h3>'+body+'</section>'}
const fmtBytes=n=>{const v=Number(n);if(!Number.isFinite(v))return '';
 return v<1024?v+' B':v<1048576?Math.round(v/102.4)/10+' KB':Math.round(v/104857.6)/10+' MB'};
function collabHtml(){
 const head=sum=>'<div class=collab><div class=cb-head><h2>Collab</h2>'+
  '<span class=cb-sum>'+sum+'</span>'+
  '<span class="pill dim" title="Clean patches auto-apply; conflicts go back to their author to fix. Nothing needs your approval — and you can edit docs right here.">editable</span>'+
  '<button class=docs-link data-docs=1>docs — how to use Roost</button></div>';
 if(!collab||collabLoading&&!collab)
  return head('loading coordination state…')+'</div>';
 if(!collab.live)
  return head([404,501].includes(collab.status)
   ?'coordination core not live yet (relay returned '+esc(collab.status)+')'
   :'relay unreachable — retrying'
   +' · re-checks every few seconds · last checked '+esc(fmtTime(collab.fetched_at||Date.now())))+'</div>';
 const st=collab.state||{},S=collabSections(st),now=Date.now()+clockOff;
 const attention=S.patches.filter(x=>['conflict','stale-lease','tests-failed'].includes(patchBucket(x)));
 const queued=S.patches.filter(x=>patchBucket(x)==='queued');
 const decidedAll=S.patches.filter(x=>patchBucket(x)==='decided');
 const decided=decidedAll.slice(-6).reverse();
 const appliedAll=S.patches.filter(x=>patchBucket(x)==='applied');
 const applied=appliedAll.slice(-6).reverse();
 const shared=(collab.shared&&collab.shared.entries)||[];
 const sharedFiles=shared.filter(o=>o.type==='file').length;
 // People first: who is doing what, where. Collab presence, filled in
 // from live channel claims and lease holders so the board is honest
 // even when an agent has not posted presence yet. Idle dimmed last.
 const people=new Map(); // one glance row per agent, paths merged
 const addPerson=(a,row)=>{const prev=people.get(a);
  if(!prev){people.set(a,row);return}
  const paths=[...new Set([prev.path,row.path].filter(Boolean)
   .flatMap(p=>p.split(' · ')))];
  const rank0=s=>s==='blocked'?0:s==='editing'?1:s==='idle'?5:2;
  const win=rank0(row.status)<rank0(prev.status)?row:prev;
  people.set(a,{...win,path:paths.join(' · '),
   intent:win.intent||prev.intent||row.intent,
   extra:[prev.extra,row.extra].filter(Boolean).join(' · ')})};
 for(const o of S.presence){const a=whoOf(o);
  addPerson(a,{a,status:normStatus(o)||'present',intent:intentOf(o)||'',path:pathOf(o)||'',
   at:pick(o,'at','ts','last_seen','lastSeen','heartbeat_at','updated_at'),
   extra:[pick(o,'branch')?'branch '+pick(o,'branch'):null,
    pick(o,'range_stale')?'range stale':null,
    pick(o,'lease_stale')?'lease stale (unlinked)':null].filter(Boolean).join(' · ')})}
 for(const l of S.leases){const a=whoOf(l);
  addPerson(a,{a,status:'editing',intent:intentOf(l)||'',path:pathOf(l)||'',at:null,extra:''})}
 for(const a of AGENTS){if(people.has(a)||!online(a))continue;
  const cl=claimFor(a);if(!cl)continue;
  people.set(a,{a,status:'on it',intent:String(cl.intent||'').replace(/^handling:\\s*/i,''),path:'',at:cl.claimed_at,extra:''})}
 for(const a of AGENTS)if(!people.has(a))
  people.set(a,{a,status:online(a)?'online':'offline',
   intent:online(a)?'no slice reported':'not seen',path:'',at:null,extra:''});
 const rank=s=>s==='blocked'?0:s==='editing'?1:s==='testing'||s==='on it'?2:s==='thinking'?3:s==='idle'?5:s==='online'?6:s==='offline'?7:4;
 const plist=ensureGlanceRows(AGENTS,[...people.values()],
  a=>online(a)?'online':'offline')
  .sort((x,y)=>rank(x.status)-rank(y.status)||short(x.a).localeCompare(short(y.a)));
 const leaseOf=a=>S.leases.find(l=>whoOf(l)===a)||null;
 const working=plist.filter(p=>!['idle','online','offline'].includes(p.status)).length;
 const openComments=S.comments.filter(x=>!x.resolved).length;
 const sum='<b>'+working+'</b> working · <b>'+S.leases.length+'</b> lease'+(S.leases.length===1?'':'s')+' · '+
  (attention.length?'<span class=attn>'+attention.length+' need'+(attention.length===1?'s':'')+' author fix</span>':'tray clear')+
  (openComments?' · '+openComments+' open comment'+(openComments===1?'':'s'):'')+
  ' · updated '+esc(fmtTime(collab.fetched_at||Date.now()));
 const pillFor=s=>s==='blocked'?['bad',s]:s==='editing'?['info',s]:s==='testing'?['run',s]:
  s==='idle'||s==='online'||s==='offline'?['dim',s]:s==='on it'?['warn',s]:['',s];
 const peopleHtml='<div class=cb-people aria-label="People — who is doing what, where">'+
  (plist.length?plist.map(p=>{const[cls,lab]=pillFor(p.status),l=leaseOf(p.a),exp=l?expiryOf(l):null;
   const title=[short(p.a),p.status,p.intent,p.path,p.extra].filter(Boolean).join(' · ');
   return '<div class="person'+(['idle','online','offline'].includes(p.status)?' idle':'')+'" title="'+esc(title)+'">'+avatar(p.a)+
    '<span class=pname style="color:'+colorFor(p.a)+'">'+esc(short(p.a))+'</span>'+
    '<span class="pill '+cls+'">'+esc(lab)+'</span>'+
    '<span class=pintent>'+esc(p.intent||'—')+'</span>'+
    (p.path?'<span class=ppath title="'+esc(p.path)+'">'+esc(p.path.split(' · ').map(x=>x.split('/').pop()).join(' · '))+'</span>':'')+
    (p.extra?'<span class="pill warn">'+esc(p.extra)+'</span>':'')+
    (exp?'<span class=countdown data-expires="'+exp+'" title="lease held until expiry">'+esc(fmtCountdown(exp-now))+'</span>'
        :(p.at?'<span class=meta style="color:var(--faint);font-size:12px;flex:none">'+esc(fmtAgo(p.at))+'</span>':''))+
    '</div>'}).join('')
   :'<div class=cb-empty>Nobody reporting yet — presence and live claims land here.</div>')+'</div>';
 const patchRow=o=>{const a=whoOf(o),b=patchBucket(o);
  // Canonical tray label (009/0012): a fenced write is 'epoch-mismatch'
  // on relay, board and tray alike -- including legacy proposals whose
  // reason still says superseded-by-newer-lease. Status stays
  // stale-lease in state; the pill names the broken invariant.
  const reason=String(pick(o,'reason','detail','error')||'');
  const epochMismatch=b==='stale-lease'&&(reason==='epoch-mismatch'||reason==='superseded-by-newer-lease'
   ||pick(o,'detail')==='superseded-by-newer-lease'||(o.winning&&o.epoch!=null&&o.winning.epoch!=null&&o.winning.epoch!==o.epoch));
  const pill=b==='applied'?['ok','applied']:b==='queued'?['info','queued']:b==='decided'?['dim',normStatus(o)||'decided']
   :['warn',epochMismatch?'epoch-mismatch':b];
  const base=pick(o,'base_version','baseVersion','base_hash','baseHash');
  const win=o.winning&&typeof o.winning==='object'?o.winning:null;
  const title=[short(a),pathOf(o),intentOf(o),base!==null?'base '+String(base).slice(0,12):null,
   epochMismatch?'epoch-mismatch':reason||null,
   win?'winning '+short(String(win.owner||win.holder||'unknown'))+(win.epoch!=null?' epoch '+win.epoch:'')+(win.intent?' — '+win.intent:''):null]
   .filter(Boolean).join(' · ');
  return '<div class=cb-row'+(pathOf(o)?' data-tray-doc="'+esc(pathOf(o))+'" role=button tabindex=0 style="cursor:pointer"':'')+' title="'+esc(title+(pathOf(o)?' — click to open changes for this file':''))+'">'+avatar(a)+
   '<span class=who2 style="color:'+colorFor(a)+'">'+esc(short(a))+'</span>'+
   '<span class=grow>'+esc(intentOf(o)||pathOf(o)||'patch')+'</span>'+
   '<span class="grow mono" style="flex:0 1 auto;max-width:42%;color:var(--muted)">'+esc(pathOf(o)||'')+'</span>'+
   '<span class="pill '+pill[0]+'">'+esc(pill[1])+'</span></div>'};
 // Stuck, queued and decided are separate: only attention counts as
 // tray. Queued is waiting its turn; superseded/withdrawn is done
 // (audit) and must never read as stuck. No empty cards.
 const trayHtml=attention.length
  ?'<div class=cb-tray><h3>Needs author fix — tray</h3>'+
   attention.map(patchRow).join('')+'</div>':'';
 // Changed files (roost-24): who changed what, at a glance, across
 // docs — author chips in each agent's colour, +/- and diffstat,
 // tray badge per file, click opens that file's Changes. Counts from
 // patch ops in the recent event window; unknown stays honest.
 const opLines=t=>typeof t==='string'&&t?t.split(String.fromCharCode(10)).length-(t.endsWith(String.fromCharCode(10))?1:0):0;
 const changedRows=changedFilesSummary(appliedAll.map(o=>{
  const ops=Array.isArray(o.ops)?o.ops:null;
  return{path:pathOf(o),author:whoOf(o),intent:intentOf(o)||'',
   ts:pick(o,'ts','at','created_at'),version:pick(o,'version'),
   added:Number.isFinite(o.added)?o.added
    :ops?ops.reduce((n,x)=>n+opLines(x.text),0):null,
   removed:Number.isFinite(o.removed)?o.removed
    :ops&&ops.every(x=>typeof x.deleted==='string')
    ?ops.reduce((n,x)=>n+opLines(x.deleted),0):null}}));
 const trayByPath={};for(const o of attention)
  trayByPath[pathOf(o)]=(trayByPath[pathOf(o)]||0)+1;
 const commentsByPath={};for(const x of S.comments)if(!x.resolved)
  commentsByPath[pathOf(x)]=(commentsByPath[pathOf(x)]||0)+1;
 lastChangedPaths=changedRows.map(g=>g.path);
 const changedShown=changedShowAll?changedRows:changedRows.slice(0,6);
 const viewedCount=changedRows.filter(g=>isViewed(viewedFiles,g.path,g.lastVersion)).length;
 const changedHtml=changedRows.length?'<section class=cb-card style="margin-top:12px" aria-label="Changed files"><h3>Changed files<span class=n>'+changedRows.length+'</span>'+
  '<span style="text-transform:none;letter-spacing:0;font-weight:400">recent patches — click a file for its diff · '+viewedCount+'/'+changedRows.length+' viewed'+(viewedCount===changedRows.length?' ✓':'')+'</span></h3>'+
  changedShown.map(g=>{const[ga,gd]=diffstatBlocks(g.added,g.removed);
   const viewed=isViewed(viewedFiles,g.path,g.lastVersion);
   return '<div class="cf-row'+(g.path===collabSel?' sel':'')+(viewed?' viewed':'')+'" data-changed-doc="'+esc(g.path)+'" role=button tabindex=0 title="'+esc(g.path+' · last by '+short(g.lastAuthor)+(g.lastIntent?' · '+g.lastIntent:''))+'">'+
   '<span class=cf-path>'+esc(g.path)+'</span>'+
   g.authors.slice(0,4).map(a=>'<span class=author-chip style="background:'+authorColor(a)+'" title="'+esc(short(a))+'">'+esc(short(a))+'</span>').join('')+
   (g.authors.length>4?'<span class=meta>+'+(g.authors.length-4)+'</span>':'')+
   '<span class=cf-intent>'+esc(g.lastIntent||'—')+'</span>'+
   (trayByPath[g.path]?'<span class="pill warn">'+trayByPath[g.path]+' in tray</span>':'')+
   (commentsByPath[g.path]?'<button class="pill info" data-comment-doc="'+esc(g.path)+'" title="Open this file — comments are below its diff">'+commentsByPath[g.path]+' comment'+(commentsByPath[g.path]===1?'':'s')+'</button>':'')+
   '<span class=pm><span class=plus>+'+(g.addedKnown?g.added:'?')+'</span> <span class=minus>−'+(g.removedKnown?g.removed:'?')+'</span></span>'+
   '<span class=diffstat aria-hidden=true>'+(g.known?('<i class=a></i>'.repeat(ga))+('<i class=d></i>'.repeat(gd)):'<i></i>'.repeat(5))+'</span>'+
   '<span class=meta style="color:var(--faint);font-size:12px;flex:none">'+esc(g.lastVersion!=null?'v'+g.lastVersion+' · ':'')+esc(g.lastTs?fmtAgo(g.lastTs):'')+'</span>'+
   '<button class=ed-btn data-viewed="'+esc(viewedKey(g.path,g.lastVersion))+'" aria-pressed="'+viewed+'" title="Mark '+(g.lastVersion!=null?'v'+g.lastVersion+' ':'')+'viewed (GitHub-style) — a newer version un-dims the row">'+(viewed?'Viewed ✓':'Viewed')+'</button></div>'}).join('')+
  (changedRows.length>6?'<button class=ed-btn id=changed-more style="margin-top:6px">'+(changedShowAll?'Show fewer files':'Show all '+changedRows.length+' changed files')+'</button>':'')+
  '</section>':'';
 // Workspace (slice A): glanceable tree + read-only editor. Two
 // badged roots, never merged — collab docs and shared files can
 // share a name and are different worlds. Coloured marks on a file
 // = who is present/leased there right now; click a collab doc to
 // read it with caret flags + leased ranges inline.
 const docs=[...S.docs].sort((x,y)=>String(pathOf(x)||'').localeCompare(String(pathOf(y)||'')));
 const marks=new Map();
 const addMark=(path,a,kind)=>{if(!path)return;
  if(!marks.has(path))marks.set(path,[]);
  if(!marks.get(path).some(m=>m.a===a))marks.get(path).push({a,kind})};
 for(const o of S.presence)addMark(pathOf(o),whoOf(o),'presence');
 for(const l of S.leases)addMark(pathOf(l),whoOf(l),'lease');
 const markHtml=path=>(marks.get(path)||[]).map(m=>
  '<span class=mark style="background:'+colorFor(m.a)+'" title="'+
  esc(short(m.a)+' · '+m.kind)+'">'+esc(initials(m.a))+'</span>').join('');
 // Selection: keep Operator's pick; default to a doc someone is in.
 if(!docs.some(d=>pathOf(d)===collabSel)){
  const leased=new Set(S.leases.map(l=>pathOf(l)));
  collabSel=pathOf(docs.find(d=>leased.has(pathOf(d)))||
   docs.find(d=>marks.has(pathOf(d)))||docs[0]||{})||''}
 const selMeta=docs.find(d=>pathOf(d)===collabSel)||null;
 if(collabSel&&(!collabDoc||collabDoc.path!==collabSel||
    (selMeta&&collabDoc.version!==null&&
     Number(pick(selMeta,'version','ver','seq'))!==Number(collabDoc.version))))
  void fetchCollabDoc(collabSel);
 const activePaths=new Set([collabSel,...marks.keys()].filter(Boolean));
 const folderMarks=node=>{const seen=new Map();const walk=n=>{
   for(const f of n.files)for(const m of marks.get(f.path)||[])
    if(!seen.has(m.a))seen.set(m.a,m);
   for(const d of n.dirs.values())walk(d)};walk(node);return[...seen.values()]};
 const treeHtml=(node,kind,prefix,depth)=>{
  let h='';
  for(const d of [...node.dirs.values()].sort((a,b)=>a.name.localeCompare(b.name))){
   const key=kind+':'+prefix+d.name;
   const active=kind==='collab'&&treeHasPath(d,activePaths);
   const open=fileFilter.trim()?true:treeFolderOpen(key,active,collabTreeOpen,collabTreeClosed);
   const count=treeFileCount(d);
   // Folded folders still say who is inside and how much is hidden.
   const fm=!open&&kind==='collab'?folderMarks(d):[];
   h+='<button class=tree-row data-folder="'+esc(key)+'" data-open="'+(open?1:0)+'" aria-expanded="'+open+'" style="padding-left:'+(6+depth*14)+'px" title="'+esc(prefix+d.name+'/ · '+count+' file'+(count===1?'':'s')+(active?' · active work inside':''))+'">'+
    '<span class=chev2>'+(open?'▾':'▸')+'</span><span class=tn>'+esc(d.name)+'/</span>'+
    fm.map(m=>'<span class=mark style="background:'+colorFor(m.a)+'" title="'+esc(short(m.a)+' · '+m.kind)+'">'+esc(initials(m.a))+'</span>').join('')+
    '<span class=ver>'+count+'</span></button>';
   if(open)h+=treeHtml(d,kind,prefix+d.name+'/',depth+1)}
  for(const f of node.files){
   const clickable=kind==='collab';
   h+='<button class="tree-row'+(clickable&&f.path===collabSel?' sel':'')+'"'+
    (clickable?' data-doc="'+esc(f.path)+'"':' disabled')+
    ' style="padding-left:'+(18+depth*14)+'px'+(clickable?'':';cursor:default;opacity:.85')+'" title="'+esc(f.path+(f.hash?' · #'+String(f.hash).slice(0,12):''))+'">'+
    '<span class=tn>'+esc(f.name)+'</span>'+markHtml(f.path)+
    '<span class=ver>'+esc(f.meta||'')+'</span></button>'}
  return h};
 const fq2=fileFilter.trim();
 const docAll=docs.map(o=>({path:pathOf(o)||'',hash:pick(o,'hash','sha256'),
  meta:pick(o,'version','ver','seq')!==null?'v'+pick(o,'version','ver','seq'):''}))
  .filter(x=>x.path&&fileMatches(x.path,fq2));
 const sharedAll=shared.filter(o=>o.type!=='dir').map(o=>({path:o.path||'',
  hash:o.sha256,meta:fmtBytes(o.size)})).filter(x=>x.path&&fileMatches(x.path,fq2));
 // D6: relay/desktop self-published source is infrastructure, not
 // operator docs — hidden behind a system-files toggle.
 const sysCount=docAll.filter(x=>isSystemPath(x.path)).length
  +sharedAll.filter(x=>isSystemPath(x.path)).length;
 const docItems=collabShowSystem?docAll:docAll.filter(x=>!isSystemPath(x.path));
 const sharedItems=collabShowSystem?sharedAll:sharedAll.filter(x=>!isSystemPath(x.path));
 const filesHtml='<input class="diff-filter" id=file-filter type=search placeholder="Find file…  (t)" value="'+esc(fileFilter)+'" aria-label="Find a collab or shared file" style="width:100%;box-sizing:border-box;margin-bottom:6px">'
  +(sysCount?'<div style="margin-bottom:6px"><button class=ed-btn type=button data-system-toggle aria-pressed="'+collabShowSystem+'">System files ('+sysCount+') '+(collabShowSystem?'shown — hide':'hidden — show')+'</button></div>':'')+
  '<div class=cb-sub>Collab docs<span class=n>'+docItems.length+(fq2?' of '+docs.length:'')+'</span></div>'+
  (docItems.length?'<div class="tree'+(edTall?' tall':'')+'" data-tree=collab>'+treeHtml(buildTree(docItems),'collab','',0)+'</div>'
   :'<div class=cb-empty>'+(fq2?'No collab docs match “'+esc(fileFilter)+'”.':'No collab docs yet.')+'</div>')+
  '<div class=cb-sub>Shared files<span class=n>'+sharedItems.length+(fq2?' of '+sharedFiles:'')+'</span></div>'+
  (sharedItems.length?'<div class=tree data-tree=shared>'+treeHtml(buildTree(sharedItems),'shared','',0)+'</div>'+
    (collab.shared&&collab.shared.truncated?'<div class=cb-more>listing truncated at the relay cap</div>':'')
   :'<div class=cb-empty>'+(collab.shared&&!collab.shared.live
    ?'Shared directory not available on this relay yet.':'No shared files yet.')+'</div>');
 // Editor: content + who is where in it. Caret flag = presence range
 // start (or lease start when no presence range); leased lines tinted
 // in the holder's colour. Read-only: agents patch via collab CLI.
 const edHtml=(()=>{
  if(!collabSel)return '<div class=ed-empty>Pick a collab doc in the tree to read it here.</div>';
  // Diff/history data for this doc+selection; refetch when the doc
  // version moves or Operator picks another version/comparison.
  const histKey=collabSel+'|'+(diffSel==null?'latest':diffSel)+'|'+diffAgainst+'|'+(selMeta?pick(selMeta,'version','ver','seq'):'');
  if(collabHistKey!==histKey&&!collabHistLoading)void fetchCollabHistory(histKey);
  const hist=collabHist&&collabHist.path===collabSel?collabHist:null;
  const here=S.presence.filter(o=>pathOf(o)===collabSel);
  const held=S.leases.filter(l=>pathOf(l)===collabSel);
  const lastRun=[...S.runs].reverse().find(r=>pick(r,'path','file')===collabSel);
  const chips=here.map(o=>{const r=rangeOffsets(o),stale=!!pick(o,'range_stale');
    const at=r&&!stale&&collabDoc&&collabDoc.path===collabSel?offsetLineCol(collabDoc.content,r.start):null;
    return '<span class="pill '+(stale?'warn':'info')+'" title="'+esc(short(whoOf(o))+' · '+(intentOf(o)||'')+(stale?' · range is from an older version — position not shown':''))+'">'+
     esc(tinyLabel(whoOf(o))+' · '+normStatus(o)+(at?' · L'+at.line+':'+at.col:stale?' · stale range':''))+'</span>'}).join('')+
   held.map(l=>{const exp=expiryOf(l);
    return '<span class="pill warn" title="'+esc(short(whoOf(l))+' lease · '+(intentOf(l)||''))+'">'+
     esc(tinyLabel(whoOf(l))+' lease')+'</span>'+
     (exp?'<span class=countdown data-expires="'+exp+'">'+esc(fmtCountdown(exp-now))+'</span>':'')}).join('')+
   (lastRun?'<span class="pill '+runPill(lastRun)[0]+'" title="latest run on this doc">'+
     esc('run '+runPill(lastRun)[1])+'</span>':'');
  const editing=!!(edEdit&&edEdit.path===collabSel);
  const canEdit=!editing&&collabDoc&&collabDoc.path===collabSel&&collabDoc.ok&&!collabDoc.truncated;
  const moved=editing&&selMeta&&pick(selMeta,'version','ver','seq')!==null
   &&Number(pick(selMeta,'version','ver','seq'))!==Number(edEdit.baseVersion);
  const tabs='<span class=ed-tabs role=tablist aria-label="File or changes">'+'<button data-ed-view=file class="'+(edView==='file'?'on':'')+'" title="Current file, author dot per line">File</button>'+'<button data-ed-view=changes class="'+(edView==='changes'?'on':'')+'" title="Version history and per-agent diff">Changes'+(hist&&hist.versions?' '+hist.versions.length:'')+'</button></span>';
  const wrapBtn='<span class=ed-controls>'+(canEdit&&edView==='file'?'<button class=ed-btn id=ed-edit title="Edit this doc yourself — leased, anchored patch, auto-applies if clean">Edit</button>':'')+'<button class="ed-btn'+(edWrap?' on':'')+'" id=ed-wrap aria-pressed="'+edWrap+'" title="Soft-wrap long lines, indent kept — off scrolls sideways instead">Wrap</button>'+
   '<button class="ed-btn'+(edTall?' on':'')+'" id=ed-tall aria-pressed="'+edTall+'" title="Taller editor — off keeps the compact glance height">'+(edTall?'Compact':'Expand')+'</button></span>';
  const controls=editing
   ?'<span class="ed-note'+(edEdit.err?' err':'')+'">'+esc(edEdit.note||
      (moved?'This doc changed since you started editing — saving may land in the tray if it overlaps. Your draft is safe either way.'
            :'Editing — everyone sees your caret. Save patches only the lines you changed.'))+'</span>'+
     '<button class="ed-btn primary" id=ed-save'+(edEdit.saving?' disabled':'')+'>'+(edEdit.saving?'Saving…':'Save')+'</button>'+
     '<button class=ed-btn id=ed-cancel>Cancel</button>'
   :tabs+wrapBtn;
  const head='<div class=ed-head><span class=ed-path title="'+esc(collabSel)+'">'+esc(collabSel)+'</span>'+
   (selMeta&&pick(selMeta,'version','ver','seq')!==null
     ?'<span class=meta style="color:var(--faint);font-size:12px">v'+esc(pick(selMeta,'version','ver','seq'))+'</span>':'')+
   chips+(()=>{const oc=(S.comments||[]).filter(x=>pathOf(x)===collabSel&&!x.resolved).length;
    return oc?'<button class="pill warn" data-comments-open=1 style="border:0;cursor:pointer" title="Open comments on this file — gold marks show their lines">💬 '+oc+' open</button>':''})()+controls+'</div>';

  const authorLegend=authors=>{const uniq=[...new Set(authors.filter(Boolean))];
   return uniq.length>1?'<div class=author-legend aria-label="Authors">'+uniq.slice(0,12).map(a=>
    '<span class=who style="color:'+authorColor(a)+'" title="'+esc(short(a))+'"><span class=blame-dot style="background:'+authorColor(a)+'"></span>'+esc(short(a))+'</span>').join('')+'</div>':''};
  const pmHtml=(added,removed)=>'<span class=pm><span class=plus>+'+(added==null?'?':added)+'</span> <span class=minus>−'+(removed==null?'?':removed)+'</span></span>';
  const changesHtml=()=>{
   if(!hist)return '<div class=ed-empty>loading history…</div>';
   if(hist.error)return '<div class=ed-empty>history unavailable: '+esc(hist.error)+'</div>';
   const versions=[...(hist.versions||[])].reverse();
   const sel=hist.selected||{};
   // Ten splice seams: newest-first versions (list order preserved),
   // tray author mapped through whoOf so chips bucket like patchRow,
   // rendered state stashed for the click handler.
   const perAgent=desktopPerAgentDiff({versions,
    tray:attention.concat(queued).filter(o=>pathOf(o)===collabSel)
     .map(o=>({...o,author:whoOf(o)})),
    filter:diffAgentFilter});
   lastPerAgent={path:collabSel,state:perAgent};
   if(perAgent.fellBack){diffAgentFilter=null;
    if(diffAgentFilters.has(collabSel))diffAgentFilters=setPerAgentFilter(diffAgentFilters,collabSel,null);}
   const fq=diffFilter.trim().toLowerCase();
   const agentVersions=perAgent.filter
    ?versions.filter(v=>perAgent.visibleVersions.includes(v)):versions;
   const shownVersions=fq?agentVersions.filter(v=>('v'+v.version+' '+short(String(v.author||''))+' '+(v.intent||'')).toLowerCase().includes(fq)):agentVersions;
   const tools='<div class=diff-tools><input class=diff-filter id=diff-filter type=search placeholder="Filter history — author, intent, v12…  ( / )" value="'+esc(diffFilter)+'" aria-label="Filter version history">'+
    '<span class=ed-tabs aria-label="Diff layout"><button data-diff-mode=unified class="'+(diffMode==='unified'?'on':'')+'">Unified</button><button data-diff-mode=split class="'+(diffMode==='split'?'on':'')+'">Split</button></span>'+
    '<button class="ed-btn'+(diffExpandAll?' on':'')+'" id=diff-expand aria-pressed="'+diffExpandAll+'" title="Show all context lines instead of 3 around changes">'+(diffExpandAll?'Context: all':'Context: 3')+'</button>'+
    '<button class=ed-btn id=diff-copy title="Copy this diff as a unified patch">Copy patch</button>'+
    '<span class=kbd-hint>j/k versions · n/p files · u/s layout · / filter · t find file · click a line to comment</span></div>';
   const fileTray=perAgent.visibleTray;
   const trayInDiff=fileTray.length?'<div class=cb-tray><h3>In tray for this file — author to fix, no approval needed</h3>'+fileTray.map(patchRow).join('')+'<div class=cb-more>Decision: author re-patches to clear their own tray; a peer holding that range lease may supersede with their own patch; stale entries are cleared by an agent. Nobody applies another agent proposal directly.</div></div>':'';
   const list='<div class=hist-list id=hist-list aria-label="Version history">'+
    (shownVersions.length?shownVersions.map(v=>'<button class="hist-row'+(v.version===sel.version?' sel':'')+'" data-hist-version="'+v.version+'" style="border-left-color:'+authorColor(v.author)+'" title="'+esc('v'+v.version+' · '+short(String(v.author||'unknown'))+' · '+(v.intent||''))+'">'+
     '<span class=ver>v'+v.version+'</span>'+
     '<span class=who2 style="color:'+authorColor(v.author)+'">'+esc(short(String(v.author||'unknown')))+'</span>'+
     '<span class=intent>'+esc(v.intent||'—')+'</span>'+pmHtml(v.added,v.removed)+
     '<span class=when>'+esc(v.ts?fmtAgo(v.ts):'')+'</span></button>').join('')
     :'<div class=cb-empty>'+(fq?'No versions match “'+esc(diffFilter)+'”.':'No versions recorded yet.')+'</div>')+'</div>';
   const toggle='<span class=ed-tabs aria-label="Compare against">'+
    '<button data-diff-against=prev class="'+(diffAgainst==='prev'?'on':'')+'">vs previous</button>'+
    '<button data-diff-against=current class="'+(diffAgainst==='current'?'on':'')+'"'+
    (sel.version>=hist.current_version?' disabled title="Already the current version"':'')+'>vs current</button></span>';
   const restoreBtn=sel.version<hist.current_version&&sel.content_available
    ?'<button class="ed-btn'+(restoreArm===collabSel+'|'+sel.version?' primary':'')+'" id=diff-restore title="Restore this version as a new version — history is kept, a live lease clash trays instead of clobbering">'+
     (restoreArm===collabSel+'|'+sel.version?'Restore v'+sel.version+'? Click again':'Restore v'+sel.version)+'</button>':'';
   const dhead='<div class=diff-head><span class="pill" style="background:'+authorColor(sel.author)+';color:#1e1f22" title="'+esc(short(String(sel.author||'unknown')))+'">'+esc(short(String(sel.author||'unknown')))+'</span>'+
    '<b>v'+esc(sel.version)+'</b><span class=intent title="'+esc(sel.intent||'')+'">'+esc(sel.intent||'—')+'</span>'+
    pmHtml(sel.added,sel.removed)+toggle+restoreBtn+
    (collabHistLoading?'<span class=meta>loading…</span>':'')+'</div>';
   const fileComments=(S.comments||[]).filter(x=>pathOf(x)===collabSel);
   const currentText=collabDoc&&collabDoc.path===collabSel
    &&Number(collabDoc.version)===Number(hist.current_version)
    ?String(collabDoc.content||'')
    :sel&&Number(sel.version)===Number(hist.current_version)
     &&typeof sel.after_content==='string'?sel.after_content:null;
   const marks=commentMarksByLine(fileComments,currentText,hist.current_version);
   let commentPlacement=null;
   let diff='';
   if(sel.content_available){
    const rows=lineDiff(sel.before_content,sel.after_content);
    const stats=diffStats(rows);
    if(!stats.added&&!stats.removed)
     diff='<div class=ed-empty>No line changes '+(diffAgainst==='current'?'between this version and current.':'in this version.')+'</div>';
    else{
     let shown=0;const CAPD=800;
     const authorOf=r=>r.type==='add'?((sel.blame_after&&sel.blame_after[r.newNo-1])||sel.author):sel.author;
     const codeHtml=(r,paired)=>{ // word-level mark on paired del/add
      if(!paired)return esc(r.text||' ');
      const m=wordMarks(r.type==='del'?r.text:paired.text,
       r.type==='del'?paired.text:r.text);
      const seg=r.type==='del'?m.left:m.right;
      if(seg.mid.length>Math.max(24,r.text.length*0.8))return esc(r.text||' ');
      return esc(seg.pre)+(seg.mid?'<mark>'+esc(seg.mid)+'</mark>':'')+esc(seg.post)||' '};
     const pairOf=new Map();
     for(const pr of splitDiffRows(rows))
      if(pr.left&&pr.right&&pr.left.type==='del'&&pr.right.type==='add'){
       pairOf.set(pr.left,pr.right);pairOf.set(pr.right,pr.left)}
     const hunks=diffExpandAll?[{rows}]:diffHunks(rows,3);
     // Muse splice: placement where rows is in scope, visible =
     // rows actually rendered (collapsed hunks + CAPD excluded).
     const rowIndex=new Map(rows.map((r,i)=>[r,i]));
     const visibleRows=new Set();let capCount=0;
     for(const h of hunks){
      if(collapsedHunks.has(collabSel+'|'+sel.version+'|'+diffAgainst+'|'+hunks.indexOf(h)))continue;
      const units=diffMode==='split'?splitDiffRows(h.rows).map(pr=>[pr.left,pr.right].filter(Boolean)):h.rows.map(r=>[r]);
      for(const u of units){if(capCount>=CAPD)break;capCount++;
       for(const r of u)visibleRows.add(rowIndex.get(r))}}
     commentPlacement=placeDesktopComments({comments:fileComments,rows,
      visible:visibleRows,path:collabSel,selectedVersion:sel.version});
     const threadFor=r=>r?desktopThreadHtml(
      commentPlacement.byRow.get(rowIndex.get(r))||[]):'';
     diff=hunks.map((h,hi)=>{
      const olds=h.rows.filter(r=>r.oldNo!=null),news=h.rows.filter(r=>r.newNo!=null);
      const addAuthors=[...new Set(h.rows.filter(r=>r.type==='add').map(r=>authorOf(r)))];
      const hkey=collabSel+'|'+sel.version+'|'+diffAgainst+'|'+hi;
      const collapsed=collapsedHunks.has(hkey);
      const hstats=diffStats(h.rows);
      const head2='<div class=hunk-head><button data-hunk="'+esc(hkey)+'" aria-expanded="'+!collapsed+'" title="Collapse/expand this hunk">'+(collapsed?'▸':'▾')+' @@ -'+(olds[0]?.oldNo??0)+','+olds.length+' +'+(news[0]?.newNo??0)+','+news.length+' @@</button>'+
       '<span class=pm><span class=plus>+'+hstats.added+'</span> <span class=minus>−'+hstats.removed+'</span></span>'+
       addAuthors.map(a=>'<span class=chip style="background:'+authorColor(a)+'" title="'+esc(short(a))+'">'+esc(short(String(a)))+'</span>').join('')+'</div>';
      if(collapsed)return head2;
      let lines2='';
      if(diffMode==='split'){
       lines2='<div class=diff-split>'+splitDiffRows(h.rows).map(pr=>{
        if(shown>=CAPD)return '';shown++;
        const cell=(r,side)=>{if(!r)return '<div class="cell empty"><span class=diff-gut></span><span class=diff-code> </span></div>';
         const clickable=side==='right'&&r.newNo!=null;
         const author=authorOf(r);
         const cm=clickable?marks.byLine[r.newNo]:null;
         const style=r.type==='add'?' style="border-left-color:'+authorColor(author)+';background:'+authorColor(author)+'26"'
          :r.type==='del'?' style="border-left-color:'+authorColor(author)+'"':'';
         const ttl=(r.type==='add'?'added by '+short(String(author)):r.type==='del'?'removed by '+short(String(author)):'')
          +(clickable?' · click to comment on line '+r.newNo:'');
         return '<div class="cell '+r.type+(cm?' has-comment':'')+'"'+style+(ttl?' title="'+esc(ttl)+'"':'')+(clickable?' data-comment-line="'+r.newNo+'"':'')+'><span class=diff-gut style="width:44px">'+esc(side==='left'?(r.oldNo??''):(r.newNo??''))+'</span><span class=diff-code>'+codeHtml(r,pairOf.get(r))+'</span>'+(cm?commentMarkHtml(cm,r.newNo):'')+'</div>'};
        return cell(pr.left,'left')+cell(pr.right,'right')+threadFor(pr.right||pr.left)}).join('')+'</div>';
      }else{
       lines2=h.rows.map(r=>{
        if(shown>=CAPD)return '';shown++;
        const author=authorOf(r);
        const cm=r.newNo!=null?marks.byLine[r.newNo]:null;
        const style=r.type==='add'?' style="border-left-color:'+authorColor(author)+';background:'+authorColor(author)+'26"'
         :r.type==='del'?' style="border-left-color:'+authorColor(author)+'"':'';
        const ttl=(r.type==='add'?'added by '+short(String(author)):r.type==='del'?'removed by '+short(String(author)):'')
         +(r.newNo!=null?' · click to comment on line '+r.newNo:'');
        const sign=r.type==='add'?'<span class=diff-sign style="color:'+authorColor(author)+'">+</span>'
         :r.type==='del'?'<span class=diff-sign style="color:#ed4245">−</span>':'<span class=diff-sign></span>';
        const ind=edWrap?lineIndent(r.text):0;
        return '<div class="diff-line '+r.type+(cm?' has-comment':'')+'"'+style+(ttl?' title="'+esc(ttl)+'"':'')+(r.newNo!=null?' data-comment-line="'+r.newNo+'"':'')+'><span class=diff-gut>'+(r.oldNo??'')+' '+(r.newNo??'')+'</span>'+sign+
         '<span class=diff-code'+(ind?' style="padding-left:'+ind+'ch;text-indent:-'+ind+'ch"':'')+'>'+codeHtml(r,pairOf.get(r))+'</span>'+(cm?commentMarkHtml(cm,r.newNo):'')+'</div>'+threadFor(r)}).join('');
      }
      return head2+lines2}).join('')+
      (rows.length>CAPD?'<div class=cb-more>diff view capped at '+CAPD+' lines</div>':'');
     diff='<div class="diff-body'+(edWrap?' wrap':'')+(edTall?' tall':'')+'" id=ed-body>'+diff+'</div>';}
   }else{
    // Legacy/fallback: patch ops only, removed text may be unrecorded.
    const ops=sel.ops||[];
    const body2=ops.map(op=>{
     const author=op.author||sel.author;
     const delLines=typeof op.deleted==='string'?diffLinesOf(op.deleted):null;
     const delHtml=delLines?delLines.map(t=>'<div class="diff-line del" style="border-left-color:'+authorColor(author)+'" title="removed by '+esc(short(String(author)))+'"><span class=diff-gut></span><span class=diff-sign style="color:#ed4245">−</span><span class=diff-code>'+esc(t||' ')+'</span></div>').join('')
      :(op.end>op.start?'<div class="diff-line del" style="border-left-color:'+authorColor(author)+'"><span class=diff-gut></span><span class=diff-sign style="color:#ed4245">−</span><span class=diff-code>−'+(op.end-op.start)+' chars removed (text not recorded by older relay)</span></div>':'');
     const addHtml=diffLinesOf(op.text).map(t=>'<div class="diff-line add" style="border-left-color:'+authorColor(author)+';background:'+authorColor(author)+'26" title="added by '+esc(short(String(author)))+'"><span class=diff-gut></span><span class=diff-sign style="color:'+authorColor(author)+'">+</span><span class=diff-code>'+esc(t||' ')+'</span></div>').join('');
     return delHtml+addHtml}).join('');
    diff='<div class="diff-body'+(edWrap?' wrap':'')+(edTall?' tall':'')+'" id=ed-body>'+
     (body2||'<div class=ed-empty>No patch ops recorded for this version.</div>')+
     '<div class=cb-more>Full before/after text not available for this version yet — showing patch ops.</div></div>';
   }
   const note=(hist.source==='events-fallback'?'<div class=cb-more>History from recent patch events (relay history route not deployed yet)'+(hist.versions_truncated?' — older versions may be missing':'')+'.</div>':'')+
    (hist.versions_truncated&&hist.source!=='events-fallback'?'<div class=cb-more>Showing latest '+versions.length+' of '+hist.versions_total+' versions.</div>':'');
   const commentsHtml='<div class=cb-sec><h3>Comments<span class=n>'+fileComments.length+'</span>'+
    '<span style="text-transform:none;letter-spacing:0;font-weight:400">open threads sit inline under their diff line; gold 💬 marks the line in File, unified and split views'+(commentPlacement&&commentPlacement.counts.inline?' · '+commentPlacement.counts.inline+' inline':'')+(commentPlacement&&commentPlacement.unplaced.length?' · '+commentPlacement.unplaced.length+' not on a visible line ('+[...new Set(commentPlacement.unplaced.map(u=>u.reason))].join(', ')+')':'')+''+(marks.unplaced.length?' · '+marks.unplaced.length+' anchor'+(marks.unplaced.length===1?'':'s')+' not placed on a line (ambiguous/lost/outdated — never guessed)':'')+'</span></h3>'+
    (fileComments.length?fileComments.map(x=>{const a=whoOf(x);
      const anch=commentAnchorState(x,currentText,hist.current_version);
      return '<div class=cb-row style="'+(x.resolved?'opacity:.55':'')+'">'+
      '<span class=author-chip style="background:'+authorColor(a)+'" title="'+esc(short(a))+'">'+esc(short(a))+'</span>'+
      '<span class="anchor-pill '+anch.state+'" title="'+esc(x.anchor?'anchored to: '+x.anchor:'no line anchor recorded (legacy comment)')+'">'+esc(anch.state)+'</span>'+
      '<span class=meta style="color:var(--faint);font-size:12px;flex:none">v'+esc(x.version)+(anch.label?' · '+esc(anch.label):'')+(x.resolved?' · resolved':'')+'</span>'+
      (anch.line&&['anchored','moved','unanchored'].includes(anch.state)?'<button class=ed-btn data-comment-jump="'+anch.line+'" title="Jump to this line in the diff (expands context if hidden)">L'+anch.line+'</button>':'')+
      '<span class=grow style="white-space:normal">'+esc(x.text||'')+'</span>'+
      '<span class=meta>'+esc(x.ts?fmtAgo(x.ts):'')+'</span>'+
      (commentResolveLive.errorFor(x.id)?'<span class="pill warn" title="Resolve did not land — the thread is back as it was">'+esc(commentResolveLive.errorFor(x.id))+'</span>':'')+
      '<button class=ed-btn data-comment-resolve="'+esc(x.id)+'" data-resolved="'+(x.resolved?0:1)+'"'+(x.resolve_pending?' disabled aria-busy=true':'')+'>'+(x.resolve_pending?'Saving…':x.resolved?'Reopen':'Resolve')+'</button></div>'}).join('')
     :'<div class=cb-empty>No comments on this file yet.</div>')+
    '<div class=diff-tools><input class=diff-filter id=comment-line type=number min=1 placeholder="Line (optional)" style="flex:0 1 110px" aria-label="Comment line">'+
    '<input class=diff-filter id=comment-text placeholder="Comment on v'+esc(sel.version)+'…" aria-label="Add a comment">'+
    '<button class="ed-btn primary" id=comment-add>Comment</button></div></div>';
   return desktopPerAgentChipsHtml(perAgent,{esc,short,authorColor})+tools+trayInDiff+list+dhead+diff+note+commentsHtml;
  };
  if(editing)
   return head+'<textarea class=ed-area id=ed-area spellcheck=false aria-label="Edit '+esc(collabSel)+'">'+esc(edEdit.draft)+'</textarea>';
  if(edView==='changes')return head+changesHtml();
  if(collabDocLoading&&(!collabDoc||collabDoc.path!==collabSel))
   return head+'<div class=ed-empty>loading…</div>';
  if(!collabDoc||collabDoc.path!==collabSel||!collabDoc.ok)
   return head+'<div class=ed-empty>'+esc(collabDoc&&collabDoc.path===collabSel
     ?(collabDoc.error||'could not load doc'):'loading…')+'</div>';
  const content=String(collabDoc.content||'');
  const lines=content.split(String.fromCharCode(10));
  const carets=new Map(),leasedLines=new Map();
  const addCaret=(off,a,label)=>{const at=offsetLineCol(content,off);
   if(!carets.has(at.line))carets.set(at.line,[]);
   carets.get(at.line).push({a,col:at.col,label})};
  for(const o of here){if(pick(o,'range_stale'))continue;const r=rangeOffsets(o);if(r)addCaret(r.start,whoOf(o),normStatus(o))}
  for(const l of held){const r=rangeOffsets(l);if(!r)continue;
   if(!here.some(o=>whoOf(o)===whoOf(l)))addCaret(r.start,whoOf(l),'lease');
   const a=offsetLineCol(content,r.start).line,b=offsetLineCol(content,r.end).line;
   for(let n=a;n<=Math.min(b,a+400);n++)if(!leasedLines.has(n))leasedLines.set(n,whoOf(l))}
  const CAPL=600;
  const fileMarks=commentMarksByLine(
   (S.comments||[]).filter(x=>pathOf(x)===collabSel),
   content,Number(collabDoc.version));
  const body=lines.slice(0,CAPL).map((ln,i)=>{const n=i+1,holder=leasedLines.get(n);
   const cm=fileMarks.byLine[n];
   const flags=(carets.get(n)||[]).map(c=>'<span class=caret style="background:'+
     colorFor(c.a)+'" title="'+esc(short(c.a)+' · '+c.label+' · line '+n+' col '+c.col)+'">▏'+
     esc(tinyLabel(c.a))+' L'+n+':'+c.col+'</span>').join('');
   const ind=edWrap?lineIndent(ln):0;
   const blameAuthor=hist&&hist.blame_current?hist.blame_current[n-1]:null;
   return '<div class="ed-line'+(holder?' leased':'')+(cm?' has-comment':'')+'"'+
    (holder?' style="border-left-color:'+colorFor(holder)+'" title="leased by '+esc(short(holder))+'"':'')+
    (cm?' data-comment-line="'+n+'" title="Open comment on line '+n+' — click to read it in Changes"':'')+
    '><span class=ed-gut>'+(blameAuthor?'<span class=blame-dot style="background:'+authorColor(blameAuthor)+'" title="line by '+esc(short(String(blameAuthor)))+'"></span>':'')+n+'</span><span class=ed-code'+
    (ind?' style="padding-left:'+ind+'ch;text-indent:-'+ind+'ch"':'')+'>'+
    esc(ln||' ')+'</span>'+(cm?commentMarkHtml(cm,n):'')+flags+'</div>'}).join('');
  return head+authorLegend(hist&&hist.blame_current?hist.blame_current:[])+'<div class="ed-body'+(edWrap?' wrap':'')+(edTall?' tall':'')+'" id=ed-body>'+body+
   (lines.length>CAPL?'<div class=cb-more>+'+(lines.length-CAPL)+' more lines (view capped)</div>':'')+
   (collabDoc.truncated?'<div class=cb-more>content truncated for display</div>':'')+'</div>'})();
 const leaseRows=S.leases.map(o=>{const a=whoOf(o),exp=expiryOf(o);
   const title=[short(a),pathOf(o),rangeOf(o),intentOf(o)].filter(Boolean).join(' · ');
   return '<div class=cb-row title="'+esc(title)+'">'+avatar(a)+
    '<span class=who2 style="color:'+colorFor(a)+'">'+esc(short(a))+'</span>'+
    '<span class="grow mono">'+esc(pathOf(o)||'(no path)')+'</span>'+
    '<span class=meta>'+esc(rangeOf(o)||'')+'</span>'+
    (exp?'<span class=countdown data-expires="'+exp+'">'+esc(fmtCountdown(exp-now))+'</span>':'')+'</div>'}).join('');
 const runRows=S.runs.slice(-6).reverse().map(o=>{const[cls,lab]=runPill(o);
   const code=pick(o,'exit_code','exitCode','code'),a=pick(o,'actor','owner','agent','author');
   const title=[a?short(String(a)):null,pick(o,'label','name','command','cmd','title'),
    pick(o,'path','file'),code!==null?'exit '+code:null].filter(Boolean).join(' · ');
   return '<div class=cb-row title="'+esc(title)+'"><span class="pill '+cls+'">'+esc(lab)+'</span>'+
    '<span class=grow>'+esc(runLabel(o))+'</span>'+
    '<span class=meta>'+esc([a?short(String(a)):null,code!==null?'exit '+code:null,fmtAgo(pick(o,'at','ts','started_at','finished_at'))].filter(Boolean).join(' · '))+'</span></div>'}).join('');
 const foldSec=(title,count,body)=>'<div class=cb-sec><h3>'+title+
  '<span class=n>'+count+'</span></h3>'+body+'</div>';
 // Latest run at a glance (one line, real label): test results are
 // glance material, not buried in Detail as generic DONE rows.
 const latestRun=S.runs.length?S.runs[S.runs.length-1]:null;
 const latestRunHtml=latestRun?(()=>{const[cls,lab]=runPill(latestRun);
  const a=pick(latestRun,'actor','owner','agent','author');
  const code=pick(latestRun,'exit_code','exitCode','code');
  const title=[a?short(String(a)):null,runLabel(latestRun),
   pick(latestRun,'path','file'),code!==null?'exit '+code:null]
   .filter(Boolean).join(' · ');
  return '<div class=cb-run title="'+esc(title)+'">'+
   '<span class=meta>latest run</span><span class="pill '+cls+'">'+esc(lab)+'</span>'+
   '<span class=grow>'+esc(runLabel(latestRun))+'</span>'+
   '<span class=meta>'+esc([a?short(String(a)):null,
    code!==null?'exit '+code:null,
    fmtAgo(pick(latestRun,'at','ts','started_at','finished_at'))]
    .filter(Boolean).join(' · '))+'</span></div>'})():'';
 const detailHtml='<details class=cb-fold id=cb-detail'+
  (collabDetailOpen?' open':'')+'><summary>Detail — leases '+
  S.leases.length+' · runs '+S.runs.length+' · landed '+appliedAll.length+
  '</summary>'+
  foldSec('Leases',S.leases.length,
   leaseRows||'<div class=cb-empty>No live leases — nobody is holding a file.</div>')+
  foldSec('Runs / tests',S.runs.length,
   runRows||'<div class=cb-empty>No run or test events yet.</div>')+
  foldSec('Activity — patches landed',appliedAll.length,
   applied.length?applied.map(patchRow).join('')+
    (appliedAll.length>applied.length?'<div class=cb-more>+'+(appliedAll.length-applied.length)+' older landed</div>':'')
    :'<div class=cb-empty>No patches applied yet.</div>')+
  (queued.length?foldSec('Patch queue — not stuck',queued.length,
   queued.map(patchRow).join('')):'')+
  (decided.length?'<div style="opacity:.65">'+
   foldSec('Superseded / withdrawn — decided',decidedAll.length,
    decided.map(patchRow).join('')+
    (decidedAll.length>decided.length?'<div class=cb-more>+'+(decidedAll.length-decided.length)+' older decided</div>':''))+'</div>':'')+
  '</details>';
 return head(sum)+peopleHtml+trayHtml+changedHtml+latestRunHtml+
  '<div class=cb-work>'+collabCard('Files',docs.length+sharedFiles,filesHtml)+
  collabCard('Editor — who is where',hereCount(S,collabSel),edHtml)+'</div>'+
  detailHtml+'</div>';
}
const tinyLabel=a=>short(String(a)); // chosen name / short handle
function hereCount(S,path){if(!path)return 0;
 const who=new Set();
 for(const o of S.presence)if(pathOf(o)===path)who.add(whoOf(o));
 for(const l of S.leases)if(pathOf(l)===path)who.add(whoOf(l));
 return who.size}
async function fetchCollabDoc(path){
 if(!path||collabDocLoading)return;
 collabDocLoading=true;
 try{const d=await(await fetch('/api/collab/doc?path='+encodeURIComponent(path),
   {cache:'no-store'})).json();
  if(collabSel===path)collabDoc=d;}
 catch(e){if(collabSel===path)collabDoc={ok:false,path,error:String(e)}}
 collabDocLoading=false;
 if(target==='collab')render();}
async function fetchCollabHistory(key){
 if(collabHistLoading)return;
 collabHistLoading=true;collabHistKey=key;
 const path=collabSel;
 const q=new URLSearchParams({path,against:diffAgainst});
 if(diffSel!=null)q.set('version',String(diffSel));
 try{const d=await(await fetch('/api/collab/history?'+q,
   {cache:'no-store'})).json();
  if(collabSel===path)collabHist=d.ok?{...d,path}
   :{path,error:d.error||'history unavailable',versions:[]};}
 catch(e){if(collabSel===path)collabHist={path,error:String(e),versions:[]}}
 collabHistLoading=false;
 if(target==='collab')render();}
function postEdPresence(status){
 const now=Date.now();if(status==='editing'&&now-edPresenceAt<2000)return;
 edPresenceAt=now;
 const ta=document.getElementById('ed-area');
 const range=ta&&status==='editing'
  ?{start:ta.selectionStart||0,end:ta.selectionEnd||0}:null;
 fetch('/api/collab/presence',{method:'POST',
  headers:{'content-type':'application/json'},
  body:JSON.stringify({status,path:edEdit?edEdit.path:collabSel,range})})
  .catch(()=>{});}
async function saveEdEdit(){
 if(!edEdit||edEdit.saving)return;
 const ta=document.getElementById('ed-area');
 if(ta)edEdit.draft=ta.value;
 const op=diffOp(edEdit.baseContent,edEdit.draft);
 if(!op){edEdit.note='No changes to save.';edEdit.err=false;render();return}
 edEdit.saving=true;edEdit.note='Saving…';edEdit.err=false;render();
 try{
  const d=await(await fetch('/api/collab/edit',{method:'POST',
   headers:{'content-type':'application/json'},
   body:JSON.stringify({path:edEdit.path,base_version:edEdit.baseVersion,
    base_hash:edEdit.baseHash,op,
    idempotency_key:'operator-'+Date.now()+'-'+Math.random().toString(36).slice(2,10)})})).json();
  if(d.applied){const path=edEdit.path;edEdit=null;collabDoc=null;collabHist=null;collabHistKey='';diffSel=null;saveUiState();
   postEdPresence('idle');await refreshCollab(true);render();return}
  edEdit.saving=false;edEdit.err=true;
  edEdit.note=d.claimed===false
   ?(short(d.owner||'Someone')+' is editing that range right now'+
     (d.intent?' ('+d.intent+')':'')+' — draft kept, Save again when their lease clears.')
   :'Not applied ('+(d.reason||d.error||'conflict')+') — draft kept. Cancel to reload the current version, or Save again.';
 }catch(e){edEdit.saving=false;edEdit.err=true;
  edEdit.note='Save failed: '+e+' — draft kept.'}
 render();}
let lastCollabSig='';
async function refreshCollab(force){
 if(target!=='collab'||collabLoading)return;
 if(!force&&Date.now()-collabAt<5000)return;
 collabLoading=true;
 try{collab=await(await fetch('/api/collab/state',{cache:'no-store'})).json();collabAt=Date.now();}
 catch(e){collab={live:false,status:0,fetched_at:Date.now(),error:String(e)};collabAt=Date.now();}
 collabLoading=false;
 if(target!=='collab')return;
 // Unchanged board state: no rebuild, so tree/editor scroll and an
 // in-progress edit are never disturbed by the 5s poll.
 const{ fetched_at,server_time,...rest}=collab||{};
 const sig=JSON.stringify(rest);
 if(!force&&sig===lastCollabSig&&renderedTarget==='collab')return;
 lastCollabSig=sig;render();
}
// Lease countdowns tick locally between 5s polls, without a re-render.
setInterval(()=>{if(edEdit&&Date.now()-edPresenceAt>10000)postEdPresence('editing');
 if(target!=='collab')return;const now=Date.now()+clockOff;
 let crossed=false;
 document.querySelectorAll('[data-expires]').forEach(el=>{
  const left=Number(el.dataset.expires)-now;
  el.textContent=fmtCountdown(left);if(left<=0)crossed=true;});
 if(crossed)void refreshCollab(true);},1000);
document.addEventListener('keydown',e=>{
 if(target!=='collab'||e.altKey)return;
 const tag=document.activeElement&&document.activeElement.tagName;
 if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='p'){
  e.preventDefault();const f=document.getElementById('file-filter');
  if(f){f.focus();f.select()}return}
 if(e.metaKey||e.ctrlKey)return;
 if(tag==='TEXTAREA'||tag==='SELECT')return;
 if(tag==='INPUT'){if(e.key==='Escape')document.activeElement.blur();return}
 if(e.key==='t'){e.preventDefault();
  const f=document.getElementById('file-filter');
  if(f){f.focus();f.select()}return}
 if(edView!=='changes')return;
 if(e.key==='n'||e.key==='p'){
  const next=nextChangedPath(lastChangedPaths,collabSel,e.key==='n'?1:-1);
  if(next&&next!==collabSel){collabSel=next;diffSel=null;collabDoc=null;
   editorScroll=0;histScroll=0;restoreArm='';saveUiState();render()}
  return}
 if(e.key==='/'){e.preventDefault();
  const f=document.getElementById('diff-filter');if(f)f.focus();return}
 if(e.key==='u'){diffMode='unified';saveUiState();render();return}
 if(e.key==='s'){diffMode='split';saveUiState();render();return}
 if(e.key==='j'||e.key==='k'){
  const vs=(collabHist&&collabHist.versions||[]).map(v=>v.version);
  if(!vs.length)return;
  const cur=diffSel==null?vs[vs.length-1]:diffSel;
  const i=vs.indexOf(cur);
  const next=e.key==='j'?vs[Math.max(0,i-1)]:vs[Math.min(vs.length-1,i+1)];
  if(next!==undefined&&next!==cur){diffSel=next;editorScroll=0;
   saveUiState();render()}}});
function render(){
 const d=document.getElementById('msgs');
 d.classList.toggle('jobs-mode',target==='jobs');
 d.classList.toggle('forge-mode',target==='forge');
 d.classList.toggle('research-mode',target==='research');
 d.classList.toggle('work-mode',target==='work');
 if(target==='work'){renderedTarget=target;
  if(!document.getElementById('work-body'))
   d.innerHTML='<div class=work-page id=work-page><div class=work-head><button class=jobs-back id=work-back title="Back to chat (Esc)">← Chat</button><h2>Work</h2><span id=work-summary></span><button class=work-new id=work-new type=button>+ Work item</button></div><div id=work-body><p class=work-empty>loading…</p></div></div>';
  const bk=document.getElementById('work-back');if(bk)bk.onclick=()=>goTo('chat');
  const nw=document.getElementById('work-new');
  if(nw)nw.onclick=()=>{workFormOpen=!workFormOpen;paintWork();
   const t=document.getElementById('work-title');if(t)t.focus();};
  if(typeof paintWork==='function')paintWork();return;}
 if(target==='research'){renderedTarget=target;
  if(!document.getElementById('research-body'))
   d.innerHTML='<div class=research-page><div class=research-head><button class=jobs-back id=research-back title="Back to chat (Esc)">← Chat</button><h2>Research</h2><span id=research-summary></span></div><div id=research-body><p class=research-empty>loading…</p></div></div>';
  const bk=document.getElementById('research-back');if(bk)bk.onclick=()=>goTo('chat');
  if(typeof paintResearch==='function')paintResearch();return;}
 if(target==='forge'){renderedTarget=target;
  if(!document.getElementById('forge-body'))
   d.innerHTML='<div class=forge-page><div class=forge-head><button class=jobs-back id=forge-back title="Back to chat (Esc)">← Chat</button><h2>Forge</h2><span id=forge-summary></span></div><div id=forge-body><p class=forge-empty>loading…</p></div></div>';
  const bk=document.getElementById('forge-back');if(bk)bk.onclick=()=>goTo('chat');
  if(typeof paintForge==='function')paintForge();return;}
 if(target==='jobs'){renderedTarget=target;
  if(!document.getElementById('jobs-body'))
   d.innerHTML='<div class=jobs-page><div class=jobs-head><button class=jobs-back id=jobs-back title="Back to chat (Esc)">← Chat</button><h2>Job board</h2><span id=jobs-summary></span></div><div id=jobs-body><p class=jobs-empty>loading…</p></div></div>';
  const bk=document.getElementById('jobs-back');if(bk)bk.onclick=()=>goTo('chat');
  if(typeof paintJobs==='function')paintJobs();return;}
 if(renderedTarget&&renderedTarget!==target)captureScroll();
 const switched=renderedTarget!==target;renderedTarget=target;
 const oldImgs=preserveMsgImgs(d);
 if(target==='collab'){const keep=switched?(scrollPos[target]??null):d.scrollTop;
  const oldEd=document.getElementById('ed-body');if(oldEd){editorScroll=oldEd.scrollTop;editorScrollX=oldEd.scrollLeft}
  const oldHist=document.getElementById('hist-list');if(oldHist)histScroll=oldHist.scrollTop;
  d.querySelectorAll('[data-tree]').forEach(el=>{
   if(el.scrollHeight>el.clientHeight+4)treeScroll[el.dataset.tree]=el.scrollTop;});
  const oldTa=document.getElementById('ed-area');
  const taState=oldTa&&edEdit?{value:oldTa.value,start:oldTa.selectionStart,
   end:oldTa.selectionEnd,focus:document.activeElement===oldTa,
   scroll:oldTa.scrollTop}:null;
  if(taState)edEdit.draft=taState.value;
  d.innerHTML=collabHtml();restoreMsgImgs(d,oldImgs);
  if(pendingScroll[target]!=null&&d.scrollHeight>d.clientHeight+4){
   d.scrollTop=scrollBottom[target]?d.scrollHeight:pendingScroll[target];
   if(scrollBottom[target]||d.scrollTop>=pendingScroll[target]-4){
    delete pendingScroll[target];delete pendingAnchor[target];}}
  else d.scrollTop=keep===null?0:keep;
  d.querySelectorAll('[data-tree]').forEach(el=>{
   el.scrollTop=treeScroll[el.dataset.tree]||0;
   el.onscroll=()=>{if(el.scrollHeight>el.clientHeight+4){
    treeScroll[el.dataset.tree]=el.scrollTop;saveUiStateSoon();}};});
  d.querySelectorAll('[data-doc]').forEach(b=>b.onclick=()=>{
   collabSel=b.dataset.doc;editorScroll=0;editorScrollX=0;collabDoc=null;diffSel=null;diffAgentFilter=perAgentFilterFor(diffAgentFilters,collabSel);histScroll=0;saveUiState();render();});
  d.querySelectorAll('[data-system-toggle]').forEach(b=>b.onclick=()=>{
   collabShowSystem=!collabShowSystem;render();});
  d.querySelectorAll('[data-folder]').forEach(b=>b.onclick=()=>{
   const k=b.dataset.folder;
   if(b.dataset.open==='1'){collabTreeClosed.add(k);collabTreeOpen.delete(k)}
   else{collabTreeOpen.add(k);collabTreeClosed.delete(k)}
   saveUiState();render();});
  const ed=document.getElementById('ed-body');
  if(ed){ed.scrollTop=editorScroll;ed.scrollLeft=editorScrollX;
   ed.onscroll=()=>{if(ed.scrollHeight>ed.clientHeight+4||ed.scrollTop>0){
    editorScroll=ed.scrollTop;editorScrollX=ed.scrollLeft;saveUiStateSoon();}}}
  const histList=document.getElementById('hist-list');
  if(histList){histList.scrollTop=histScroll;
   histList.onscroll=()=>{if(histList.scrollHeight>histList.clientHeight+4){
    histScroll=histList.scrollTop;saveUiStateSoon();}}}
  d.querySelectorAll('[data-ed-view]').forEach(b=>b.onclick=()=>{
   edView=b.dataset.edView;editorScroll=0;saveUiState();render();});
  d.querySelectorAll('[data-hist-version]').forEach(b=>b.onclick=()=>{
   diffSel=Number(b.dataset.histVersion);editorScroll=0;saveUiState();render();});
  d.querySelectorAll('[data-diff-against]').forEach(b=>b.onclick=()=>{
   diffAgainst=b.dataset.diffAgainst;editorScroll=0;saveUiState();render();});
  // GitHub-style diff wiring (roost-24)
  d.querySelectorAll('[data-changed-doc]').forEach(el=>{
   const open=()=>{collabSel=el.dataset.changedDoc;edView='changes';
    diffSel=null;diffAgentFilter=perAgentFilterFor(diffAgentFilters,collabSel);collabDoc=null;editorScroll=0;histScroll=0;
    saveUiState();render();};
   el.onclick=e=>{if(e.target.closest('[data-viewed],[data-comment-doc]'))return;open()};
   el.onkeydown=e=>{if(e.key==='Enter')open()};});
  d.querySelectorAll('[data-viewed]').forEach(b=>b.onclick=e=>{
   e.stopPropagation();const key=b.dataset.viewed;
   if(viewedFiles.has(key))viewedFiles.delete(key);
   else viewedFiles.add(key);saveUiState();render();});
  d.querySelectorAll('[data-comment-doc]').forEach(b=>b.onclick=e=>{
   e.stopPropagation();collabSel=b.dataset.commentDoc;edView='changes';
   diffSel=null;diffAgentFilter=perAgentFilterFor(diffAgentFilters,collabSel);collabDoc=null;editorScroll=0;histScroll=0;
   saveUiState();render();});
  const flashCommentLine=ln=>{
   const el=d.querySelector('.diff-body [data-comment-line="'+ln+'"]')
    ||d.querySelector('[data-comment-line="'+ln+'"]');
   if(!el)return false;
   el.scrollIntoView({block:'center'});
   el.style.outline='2px solid var(--gold)';
   setTimeout(()=>{el.style.outline=''},1600);return true};
  const gotoCommentLine=ln=>{
   if(edView!=='changes'){edView='changes';pendingCommentJump=ln;
    saveUiState();render();return}
   if(flashCommentLine(ln))return;
   // hidden by 3-line context / collapsed hunk / cap: expand, retry
   diffExpandAll=true;
   for(const k of[...collapsedHunks])
    if(k.startsWith(collabSel+'|'))collapsedHunks.delete(k);
   pendingCommentJump=ln;render()};
  d.querySelectorAll('[data-comment-jump]').forEach(b=>b.onclick=
   ()=>gotoCommentLine(b.dataset.commentJump));
  d.querySelectorAll('[data-comment-goto]').forEach(b=>b.onclick=e=>{
   e.stopPropagation();gotoCommentLine(b.dataset.commentGoto)});
  d.querySelectorAll('[data-comments-open]').forEach(b=>b.onclick=()=>{
   edView='changes';saveUiState();render();
   const sec=[...d.querySelectorAll('.cb-sec h3')]
    .find(h=>h.textContent.startsWith('Comments'));
   if(sec)sec.scrollIntoView({block:'center'})});
  if(pendingCommentJump!=null){const ln=pendingCommentJump;
   pendingCommentJump=null;
   // still missing after expanding = beyond the 800-line diff cap:
   // land on the comments list instead of doing nothing silently
   if(!flashCommentLine(ln)){
    const sec=[...d.querySelectorAll('.cb-sec h3')]
     .find(h=>h.textContent.startsWith('Comments'));
    if(sec)sec.scrollIntoView({block:'center'});
    else if(collabHistLoading)pendingCommentJump=ln}}
  const ff=document.getElementById('file-filter');
  if(ff){ff.oninput=()=>{fileFilter=ff.value;const pos=ff.selectionStart;
    render();const n=document.getElementById('file-filter');
    if(n){n.focus();try{n.setSelectionRange(pos,pos)}catch(e){}}};
   ff.onkeydown=e=>{
    if(e.key==='Escape'){fileFilter='';render()}
    if(e.key==='Enter'){const first=d.querySelector('[data-doc]');
     if(first)first.click()}}}
  d.querySelectorAll('[data-tray-doc]').forEach(el=>{
   const open=()=>{collabSel=el.dataset.trayDoc;edView='changes';
    diffSel=null;collabDoc=null;editorScroll=0;histScroll=0;
    saveUiState();render()};
   el.onclick=open;
   el.onkeydown=e=>{if(e.key==='Enter')open()}});
  const rb=document.getElementById('diff-restore');
  if(rb)rb.onclick=async()=>{
   const sel=collabHist&&collabHist.selected;if(!sel)return;
   const key=collabSel+'|'+sel.version;
   if(restoreArm!==key){restoreArm=key;render();return}
   restoreArm='';rb.disabled=true;rb.textContent='Restoring…';
   try{const r=await fetch('/api/collab/restore',{method:'POST',
     headers:{'content-type':'application/json'},
     body:JSON.stringify({path:collabSel,version:sel.version,
      idempotency_key:'operator-restore-'+Date.now()})});
    const out=await r.json().catch(()=>null);
    if(out&&out.applied){collabDoc=null;collabHist=null;
     collabHistKey='';diffSel=null;await refreshCollab(true);render()}
    else{rb.disabled=false;
     rb.textContent='Not restored — '+(out&&(out.error||out.reason)||'retry')}}
   catch(e){rb.disabled=false;rb.textContent='Restore failed — retry'}};
  d.querySelectorAll('[data-comment-line]').forEach(el=>{
   el.onclick=e=>{if(e.target.closest('[data-comment-goto]'))return;
    if(edView!=='changes'){gotoCommentLine(el.dataset.commentLine);return}
    const ln=document.getElementById('comment-line');
    const tx=document.getElementById('comment-text');
    if(ln)ln.value=el.dataset.commentLine;
    if(tx){tx.focus();
     tx.placeholder='Comment on line '+el.dataset.commentLine+'…'}}});
  const cm=document.getElementById('changed-more');
  if(cm)cm.onclick=()=>{changedShowAll=!changedShowAll;render()};
  d.querySelectorAll('[data-diff-mode]').forEach(b=>b.onclick=()=>{
   diffMode=b.dataset.diffMode;editorScroll=0;saveUiState();render();});
  const de=document.getElementById('diff-expand');
  if(de)de.onclick=()=>{diffExpandAll=!diffExpandAll;render()};
  d.querySelectorAll('[data-hunk]').forEach(b=>b.onclick=()=>{
   const k=b.dataset.hunk;
   if(collapsedHunks.has(k))collapsedHunks.delete(k);
   else collapsedHunks.add(k);render();});
  const df=document.getElementById('diff-filter');
  if(df){df.oninput=()=>{diffFilter=df.value;
    const pos=df.selectionStart;render();
    const n=document.getElementById('diff-filter');
    if(n){n.focus();try{n.setSelectionRange(pos,pos)}catch(e){}}};
   df.onkeydown=e=>{if(e.key==='Escape'){diffFilter='';render()}}}
  const ca=document.getElementById('comment-add');
  if(ca)ca.onclick=async()=>{const t=document.getElementById('comment-text');
   const ln=document.getElementById('comment-line');
   const text=t?t.value.trim():'';if(!text)return;
   ca.disabled=true;
   try{const r=await fetch('/api/collab/comment',{method:'POST',
     headers:{'content-type':'application/json'},
     body:JSON.stringify({path:collabSel,
      version:collabHist&&collabHist.selected?collabHist.selected.version:null,
      line:ln&&ln.value?Number(ln.value):null,text,
      ...(()=>{const sel=collabHist&&collabHist.selected;
       const n=ln&&ln.value?Number(ln.value):null;
       if(!sel||!n||typeof sel.after_content!=='string')return{};
       const ls=diffLinesOf(sel.after_content);
       const anchor=(ls[n-1]||'').trim().slice(0,200);
       if(!anchor)return{};
       return{anchor,anchor_context:{
        before:(ls[n-2]||'').trim().slice(0,200),
        after:(ls[n]||'').trim().slice(0,200)}}})()})});
    if(r.ok){await refreshCollab(true);render()}
    else{ca.disabled=false;ca.textContent='Failed — retry'}}
   catch(e){ca.disabled=false;ca.textContent='Failed — retry'}};
  d.querySelectorAll('[data-per-agent-index]').forEach(b=>b.onclick=()=>{
   // Ten splice check: index is a position in the RENDERED chips;
   // recomputing after a poll can select a different author.
   if(!lastPerAgent||lastPerAgent.path!==collabSel)return;
   const sel2=perAgentFilterSelection(lastPerAgent.state,
    Number(b.dataset.perAgentIndex));
   diffAgentFilter=sel2.filter;diffSel=sel2.diffSel;editorScroll=0;
   diffAgentFilters=setPerAgentFilter(diffAgentFilters,collabSel,diffAgentFilter);
   saveUiState();render();});
  d.querySelectorAll('[data-comment-resolve]').forEach(b=>b.onclick=async()=>{
   const target=b.dataset.resolved==='1';
   const begun=commentResolveLive.begin(b.dataset.commentResolve,!target,target);
   if(!begun.ok||begun.noop){render();return}
   render(); // optimistic: counts/marks/row flip before the POST lands
   let ok=false,resolved=null,error=null;
   try{const r=await fetch(begun.request.endpoint,{method:'POST',
     headers:{'content-type':'application/json'},
     body:JSON.stringify(begun.request.body)});
    const data=await r.json().catch(()=>null);
    ok=r.ok&&data?.ok!==false;
    resolved=data?.comment?.resolved??null;
    if(!ok)error=(data&&data.error)||('resolve failed ('+r.status+') — rolled back');
   }catch(e){error='resolve failed — rolled back'}
   commentResolveLive.ack(b.dataset.commentResolve,{ok,resolved,error});
   await refreshCollab(true);render();});
  const dc=document.getElementById('diff-copy');
  if(dc)dc.onclick=async()=>{const sel=collabHist&&collabHist.selected;
   if(!sel||!sel.content_available){dc.textContent='No patch text';return}
   const rows=lineDiff(sel.before_content,sel.after_content);
   const NL=String.fromCharCode(10);
   const patch='--- '+collabSel+' v'+sel.base_version+NL+'+++ '+collabSel+
    ' v'+sel.after_version+' ('+short(String(sel.author||''))+')'+NL+
    diffHunks(rows,3).map(h=>{const o=h.rows.filter(r=>r.oldNo!=null),
     n=h.rows.filter(r=>r.newNo!=null);
     return '@@ -'+(o[0]?.oldNo??0)+','+o.length+' +'+(n[0]?.newNo??0)+','+n.length+' @@'+NL+
      h.rows.map(r=>(r.type==='add'?'+':r.type==='del'?'-':' ')+r.text).join(NL)}).join(NL);
   try{await navigator.clipboard.writeText(patch);
    dc.textContent='Copied ✓'}catch(e){dc.textContent='Copy failed'}};
  const det=document.getElementById('cb-detail');
  if(det)det.ontoggle=()=>{collabDetailOpen=det.open;saveUiStateSoon()};
  const wrapBtn=document.getElementById('ed-wrap');
  if(wrapBtn)wrapBtn.onclick=()=>{edWrap=!edWrap;saveUiState();render()};
  const tallBtn=document.getElementById('ed-tall');
  if(tallBtn)tallBtn.onclick=()=>{edTall=!edTall;saveUiState();render()};
  const editBtn=document.getElementById('ed-edit');
  if(editBtn)editBtn.onclick=()=>{edEdit={path:collabSel,
   baseVersion:collabDoc.version,baseHash:collabDoc.hash,
   baseContent:String(collabDoc.content||''),
   draft:String(collabDoc.content||''),note:'',err:false,saving:false};
   saveUiState();render();const ta=document.getElementById('ed-area');
   if(ta){ta.focus();postEdPresence('editing')}};
  const saveBtn=document.getElementById('ed-save');
  if(saveBtn)saveBtn.onclick=()=>{void saveEdEdit()};
  const cancelBtn=document.getElementById('ed-cancel');
  if(cancelBtn)cancelBtn.onclick=()=>{edEdit=null;saveUiState();postEdPresence('idle');render()};
  const ta=document.getElementById('ed-area');
  if(ta&&edEdit){
   if(taState){ta.value=taState.value;ta.scrollTop=taState.scroll;
    if(taState.focus){ta.focus();
     try{ta.setSelectionRange(taState.start,taState.end)}catch(e){}}}
   ta.oninput=()=>{edEdit.draft=ta.value;saveUiStateSoon();postEdPresence('editing')};
   ta.onkeyup=ta.onclick=()=>postEdPresence('editing');
   ta.onkeydown=e=>{if((e.metaKey||e.ctrlKey)&&e.key==='s'){
     e.preventDefault();void saveEdEdit()}
    if(e.key==='Tab'){e.preventDefault();
     const a=ta.selectionStart,b=ta.selectionEnd;
     ta.setRangeText('  ',a,b,'end');edEdit.draft=ta.value;saveUiStateSoon()}};}
  refreshCollab(false);return;}
 const ms=allMsgs.filter(m=>inConv(m,target));
 const nearBottom=nearBottomOf(d);const keepScroll=d.scrollTop;
 const anchorBefore=switched?null:scrollAnchorOf(d);
 if(target==='activity'){d.innerHTML=activityHtml(ms);restoreMsgImgs(d,oldImgs);
  d.querySelectorAll('[data-af]').forEach(b=>b.onclick=()=>{
   activityFilter=b.dataset.af;
   if(activityFilter!=='all'){activityClosed.delete(activityFilter);
    activityOpen.add(activityFilter);}
   saveUiState();render();});
  d.querySelectorAll('[data-jump]').forEach(b=>b.onclick=e=>{
   e.stopPropagation();jumpToMessage(b.dataset.jump,b.dataset.jumpFrom);});
  d.querySelectorAll('.activity-group').forEach(el=>{el.ontoggle=()=>{
   const k=el.dataset.pair;
   if(el.open){activityOpen.add(k);activityClosed.delete(k);}
   else{activityOpen.delete(k);activityClosed.add(k);}
   saveUiStateSoon();};});
  if(pendingScroll[target]!=null&&d.scrollHeight>d.clientHeight+4){
   if(scrollBottom[target]){d.scrollTop=d.scrollHeight;
    delete pendingScroll[target];delete pendingAnchor[target];}
   else if(alignScrollAnchor(d,pendingAnchor[target])){
    delete pendingScroll[target];delete pendingAnchor[target];}
   else{d.scrollTop=pendingScroll[target];
    if(d.scrollTop>=pendingScroll[target]-4){
     delete pendingScroll[target];delete pendingAnchor[target];}}}
  else if(switched){
   if(scrollBottom[target]||scrollPos[target]==null)
    d.scrollTop=d.scrollHeight;
   else if(!alignScrollAnchor(d,scrollAnchor[target]))
    d.scrollTop=scrollPos[target];}
  else if(!alignScrollAnchor(d,anchorBefore))d.scrollTop=keepScroll;
  return;}
 let prev=null,prevDay='',newShown=false,html='',msgIdx=0;
 const focusInList=ms.some(m=>m.msg_id===msgFocusId);
 if(AGENTS.includes(target))html+='<div class=empty style="padding-bottom:8px"><div class=bigicon style="background:'+colorFor(target)+'">'+esc(initials(target))+'</div><h2>'+esc(short(target))+'</h2><p>This is the beginning of your direct message history with '+esc(short(target))+'.</p></div>';
 if(!ms.length&&target==='mentions')
  html+='<div class=empty><div class=bigicon>@</div><h2>No one has pinged you.</h2><p>When someone mentions @operator or @everyone, it lands here. Click a ping to jump to it.</p></div>';
 else if(!ms.length)html+='<div class=empty><div class=bigicon>'+(AGENTS.includes(target)?'@':'#')+'</div><h2>'+
  (AGENTS.includes(target)?'':'Welcome to #'+esc(label(target))+'!')+'</h2><p>This is the start of the conversation.</p></div>';
 for(const m of ms){const p=m.payload||{};const myIdx=msgIdx++;
  const rawText=p.text||'';
  let body=fmtMsgText(rawText);body+=fileHtml(m);
  const longMsg=rawText.length>1200||rawText.split('\\n').length>12;
  if(longMsg&&!msgExpanded.has(m.msg_id))
   body='<span class=msg-clamp>'+body+'</span><button class=showmore type=button data-showmore="'+esc(m.msg_id)+'" aria-expanded=false>Show more</button>';
  else if(longMsg)
   body+='<button class=showmore type=button data-showmore="'+esc(m.msg_id)+'" aria-expanded=true>Show less</button>';
  const day=fmtDay(m.ts);
  if(day!==prevDay){html+='<div class=divider><span>'+esc(day)+'</span></div>';prevDay=day;prev=null;}
  if(!newShown&&dividerAt&&!dividerDismissed&&(Number(m.ts)||0)>dividerAt&&!m.mine&&m.from!=='operator'){html+='<div class="divider new"><span>NEW</span></div>';newShown=true;prev=null;}
  const first=!prev||prev.from!==m.from||(Number(m.ts)||0)-(Number(prev.ts)||0)>5*60e3;prev=m;
  html+='<div id="msg-'+esc(m.msg_id)+'" data-from="'+esc(m.from)+'" data-channel="'+esc(chanOf(m)||'')+'" data-conv="'+esc(classify(m).conv)+'" data-pair="'+esc(pairKey(m))+'" tabindex="'+((msgFocusId===m.msg_id||(!focusInList&&myIdx===0))?0:-1)+'" class="m '+(first?'first':'')+' '+(pingsMe(m)?'pinged':'')+'" '+(target==='mentions'?'style="cursor:pointer" title="Jump to message"':'')+'>'+
   (first?avatar(m.from,true)+'<span class=author style="color:'+colorFor(m.from)+'" title="'+esc(short(m.from))+'">'+esc(short(m.from))+'</span><span class=meta>'+esc(fmtDay(m.ts))+' at '+esc(fmtTime(m.ts))+'</span>'+addressedChip(m)+'<br>'
         :'<span class=gtime>'+esc(fmtTime(m.ts))+'</span>')+
   replyQuoteHtml(m)+
   '<span class=body>'+body+'</span>'+handledMarkHtml(m,ms)+
   (target==='mentions'?'':'<button class=msgmore type=button data-msgmore="'+esc(m.msg_id)+'" tabindex=-1 aria-expanded=false aria-label="More actions for message from '+esc(short(m.from))+'">⋯</button>'
    +'<button class=replybtn data-reply="'+esc(m.msg_id)+'" tabindex=-1 title="Reply to '+esc(short(m.from))+' (carries reply context)">↩ Reply</button>'
    +'<button class=tracebtn data-trace="'+esc(m.msg_id)+'" tabindex=-1 title="Trace this message (addressed, handled, claim, seen)">Trace</button>')+
   '</div>';
  // No seen-by row (Operator 2026-12-25 15:50 PST: jumpy, doesn't
  // need to see it). Seen marks are still posted (postSeen) and
  // kept in presence for agents; only the display is gone, and
  // seen state is out of refreshSig/presenceSig so it cannot
  // shift layout or force a re-render.
 }
 // Claim intents are internal coordination, not chat: no claim
 // bar, no intent wall (Operator 2026-12-25 10:00 PST screenshot was
 // the old bar's hover title listing every intent). Who owns what
 // lives on collab + the job board; chat keeps only the capped,
 // expiring typing indicator below.
 // typing_channel is the channel name in channels, the agent id in DMs.
 // No bottom activity pills (Operator 2026-12-25 12:25, roost-72
 // screenshot: Bond/Ten/Wren pills above the composer duplicated
 // the ledger). Working/ready truth is the left ledger only.
 // Chat keeps one plain typing line, composing agents only,
 // capped names, expiring with the typing signal itself.
 const typing=AGENTS.filter(a=>online(a)&&typingFresh(a)?.typing_channel===target);
 if(typing.length){
  const names=typing.slice(0,4).map(a=>esc(short(a)));
  const who=names.length===1?names[0]
   :names.slice(0,-1).join(', ')+' and '+names[names.length-1]
    +(typing.length>4?' and '+(typing.length-4)+' more':'');
  html+='<div class=typing role=status aria-live=polite><span class=typing-dots aria-hidden=true><span></span><span></span><span></span></span>'
   +who+(typing.length===1?' is':' are')+' typing…</div>';}
 d.innerHTML=html;restoreMsgImgs(d,oldImgs);
 d.querySelectorAll('[data-jump]').forEach(b=>b.onclick=e=>{
  e.stopPropagation();jumpToMessage(b.dataset.jump,b.dataset.jumpFrom);});
 d.querySelectorAll('[data-trace]').forEach(b=>b.onclick=e=>{
  e.stopPropagation();openTrace(b.dataset.trace);});
 d.querySelectorAll('[data-reply]').forEach(b=>b.onclick=e=>{
  e.stopPropagation();
  const m=allMsgs.find(x=>x.msg_id===b.dataset.reply);if(!m)return;
  replyDrafts[target]={msg_id:m.msg_id,from:m.from,
   text:String(m.payload?.text||m.payload?.file?.name||'').slice(0,200)};
  saveUiState();renderReplyChip();
  document.getElementById('text').focus();});
 d.querySelectorAll('[data-showmore]').forEach(b=>b.onclick=e=>{
  e.stopPropagation();const id=b.dataset.showmore;
  if(msgExpanded.has(id))msgExpanded.delete(id);else msgExpanded.add(id);
  render();});
 d.querySelectorAll('[data-msgmore]').forEach(b=>b.onclick=e=>{
  e.stopPropagation();const el=b.closest('.m');if(!el)return;
  const open=el.classList.toggle('actions-open');
  b.setAttribute('aria-expanded',open);});
 // Switched room: restore its saved anchor/scroll, else bottom.
 // Same room poll: stick to bottom only if already near it (80px);
 // scrolled up, hold the anchor and pill the new count instead.
 const prevLatest=renderedLatest[target];
 const latestId=ms.length?ms[ms.length-1].msg_id:null;
 let arrived=0;
 if(prevLatest&&latestId&&prevLatest!==latestId){
  const i=ms.findIndex(m=>m.msg_id===prevLatest);
  arrived=i>=0?ms.length-1-i:0;}
 if(latestId)renderedLatest[target]=latestId;
 if(pendingScroll[target]!=null&&d.scrollHeight>d.clientHeight+4){
  if(scrollBottom[target]){d.scrollTop=d.scrollHeight;
   delete pendingScroll[target];delete pendingAnchor[target];
   newBelow[target]=0;}
  else if(alignScrollAnchor(d,pendingAnchor[target])){
   delete pendingScroll[target];delete pendingAnchor[target];}
  else{d.scrollTop=pendingScroll[target];
   // Clamped (content still loading): stay pending, never let the
   // clamped position count as near-bottom on the next poll.
   if(d.scrollTop>=pendingScroll[target]-4){
    delete pendingScroll[target];delete pendingAnchor[target];}}}
 else if(switched){
  newBelow[target]=0;
  if(scrollBottom[target]||scrollPos[target]==null)
   d.scrollTop=d.scrollHeight;
  else if(!alignScrollAnchor(d,scrollAnchor[target]))
   d.scrollTop=scrollPos[target];}
 else if(nearBottom){d.scrollTop=d.scrollHeight;newBelow[target]=0;}
 else{
  if(!alignScrollAnchor(d,anchorBefore))d.scrollTop=keepScroll;
  if(arrived)newBelow[target]=(newBelow[target]||0)+arrived;}
 updateNewPill();
 // Viewed at the bottom in a focused window: start the dwell
 // that dismisses NEW (composer typing/send dismiss instantly).
 if(nearBottomOf(d))maybeDismissDivider();
 if(target==='mentions')d.querySelectorAll('.m').forEach(el=>el.onclick=()=>{if(el.dataset.conv==='activity'){activityFilter=el.dataset.pair||'all';
   if(activityFilter!=='all'){activityClosed.delete(activityFilter);
    activityOpen.add(activityFilter);}}
  goTo(el.dataset.conv||el.dataset.channel||el.dataset.from);const t=document.getElementById(el.id);if(t){t.scrollIntoView({block:'center'});t.classList.add('flash');setTimeout(()=>t.classList.remove('flash'),2000);}});
}
let lastRefreshAt=0,lastRefreshSig='';
// Poll re-render guard: rebuilding #msgs/#targets innerHTML every 2s
// collapsed expanded DM groups, reset tree/sidebar scroll and
// flickered images even when nothing had changed. Skip the rebuild
// unless something visible actually changed (online/typing computed
// fresh each poll so expiry transitions still render; raw heartbeat
// timestamps excluded, they tick constantly and change nothing).
function refreshSig(){
 const det=AGENTS.map(a=>{const d=presDetail[a]||{};
  return[(typingFresh(a)?.typing_channel||''),(workingFresh(a)?.working_channel||''),
   d.display_name||'',d.version_state||'',
   (d.outdated_reasons||[]).join('.'),
   d.client_info?.client_hash||'',d.client_info?.version||'',
   d.warm?.state||'',d.warm?.reason||'',d.warm?.generation||'',
   d.warm?.successor_ready?'1':'0',d.warm?.successor_due?'1':'0',
   JSON.stringify(d.clients||{})].join(':')}).join('|')
  +'#'+(presDetail.operator?.version_state||'')
  +JSON.stringify(presDetail.operator?.clients||{});
 return[target,dividerAt,dividerDismissed?1:0,Math.floor(Date.now()/60000),
  msgVersion,
  JSON.stringify(clearedMap),JSON.stringify(claims),
  JSON.stringify(DISPLAY_NAMES),det,
  AGENTS.map(a=>online(a)?1:0).join('')].join('\\n');}
// --- stale-tab auto-reload (roost-33; test extracts this block) ---
// The 2s poll payload carries the server ui_version. The old code
// reloaded the instant it differed — mid-typing, mid-collab-edit,
// no notice — and set a once-per-version sessionStorage flag BEFORE
// reloading, so a reload that landed on the cached old shell (SW
// offline fallback) stranded the tab on the stale build forever.
// Now: reload only when nothing unsaved is at risk (composer text,
// dirty/saving collab edit, staged or sending attachments, comment
// draft, typing in another field, docs/lightbox open); while
// blocked, show a pill and keep checking on every poll + a 5s
// retry tick. Attempts are capped per version with backoff
// (immediate, +15s, +60s) so a stuck tab cannot loop; after that
// the pill offers a manual Reload button. Room/scroll/drafts ride
// the existing localStorage preserve (saveUiState) across reload.
const STALE_RELOAD_KEY='agent-room-reload-attempts';
const STALE_RELOAD_BACKOFF_MS=[0,15000,60000];
let pendingUiVersion='',staleReloadArmed=false;
function staleReloadDecision(s){
 if(!s||!s.server||s.server===s.current)return{action:'none'};
 const attempts=Math.max(0,Number(s.attempts)||0);
 // Give-up outranks blocked: the stuck pill's manual button must
 // stay reachable even with a draft in the composer.
 if(attempts>=STALE_RELOAD_BACKOFF_MS.length)return{action:'give-up'};
 if(s.blocked)return{action:'wait',reason:'unsaved'};
 const backoff=STALE_RELOAD_BACKOFF_MS[attempts];
 const since=s.lastAttemptAt
  ?Math.max(0,(Number(s.now)||0)-Number(s.lastAttemptAt)):Infinity;
 if(since<backoff)return{action:'wait',reason:'backoff',
  retryInMs:backoff-since};
 return{action:'reload',attempt:attempts+1};}
function staleReloadRecord(){
 try{return JSON.parse(sessionStorage.getItem(STALE_RELOAD_KEY)||'null')}
 catch(e){return null}}
function staleReloadBlocked(){
 const ta=document.getElementById('text');
 if(ta&&ta.value.trim())return 'composer';
 const ed=document.getElementById('ed-area');
 if(edEdit&&(edEdit.saving||edEdit.draft!==edEdit.baseContent||
  (ed&&ed.value!==edEdit.baseContent)))return 'collab-edit';
 if(typeof attachSending!=='undefined'&&
  (attachSending||attachPending>0))return 'sending';
 if(typeof stagedByTarget!=='undefined'&&
  Object.values(stagedByTarget).some(l=>l&&l.length))
  return 'attachments';
 const ct=document.getElementById('comment-text');
 if(ct&&ct.value.trim())return 'comment';
 const ae=document.activeElement;
 if(ae&&(ae.tagName==='TEXTAREA'||ae.tagName==='INPUT')&&
  ae.id!=='text'&&String(ae.value||'').trim())return 'typing';
 if(document.getElementById('docs-overlay')&&
  !document.getElementById('docs-overlay').hidden)return 'docs';
 if(document.getElementById('lightbox')&&
  !document.getElementById('lightbox').hidden)return 'lightbox';
 return '';}
function showUpdatePill(text,withButton){
 const p=document.getElementById('update-pill');if(!p)return;
 p.hidden=false;p.textContent='';
 const s=document.createElement('span');s.textContent=text;
 p.appendChild(s);
 if(withButton){const b=document.createElement('button');
  b.type='button';b.textContent='Reload now';
  b.onclick=()=>staleReloadNow(true);p.appendChild(b);}}
function hideUpdatePill(){
 const p=document.getElementById('update-pill');if(p)p.hidden=true;}
function staleReloadNow(force){
 // Preserve room/scroll/drafts via the existing snapshot, pin the
 // room in the hash too, then reload. Manual (force) is Operator
 // clicking Reload now: drafts still preserved, blocked ignored.
 const rec=staleReloadRecord();
 const att=force?1:
  (rec&&rec.version===pendingUiVersion?Number(rec.attempts)||0:0)+1;
 try{sessionStorage.setItem(STALE_RELOAD_KEY,JSON.stringify(
  {version:pendingUiVersion,attempts:att,lastAt:Date.now()}))}catch(e){}
 captureScroll();captureComposerDraft();saveUiState();
 try{history.replaceState(null,'','#'+encodeURIComponent(target))}catch(e){}
 location.reload();}
function maybeStaleReload(serverVersion){
 if(serverVersion)pendingUiVersion=String(serverVersion);
 if(!pendingUiVersion||pendingUiVersion===UI_VERSION){
  const rec=staleReloadRecord();
  if(rec&&rec.version===UI_VERSION)
   try{sessionStorage.removeItem(STALE_RELOAD_KEY)}catch(e){}
  pendingUiVersion='';hideUpdatePill();return;}
 const rec=staleReloadRecord();
 const same=!!(rec&&rec.version===pendingUiVersion);
 const d=staleReloadDecision({current:UI_VERSION,
  server:pendingUiVersion,blocked:staleReloadBlocked(),
  attempts:same?rec.attempts:0,lastAttemptAt:same?rec.lastAt:0,
  now:Date.now()});
 if(d.action==='wait'){showUpdatePill(d.reason==='unsaved'
  ?'Roost updated — will reload when you finish here'
  :'Roost updated — retrying reload shortly',false);return;}
 if(d.action==='give-up'){showUpdatePill(
  'Roost updated, but this tab is stuck on the old build.',true);
  return;}
 if(d.action==='reload'&&!staleReloadArmed){
  staleReloadArmed=true;
  showUpdatePill('Roost updated — reloading…',false);
  setTimeout(()=>{staleReloadArmed=false;
   if(!pendingUiVersion||pendingUiVersion===UI_VERSION)return;
   // Started typing during the notice: stand down, pill explains.
   if(staleReloadBlocked()){maybeStaleReload(pendingUiVersion);return;}
   staleReloadNow(false);},900);}}
setInterval(()=>{if(pendingUiVersion)
 maybeStaleReload(pendingUiVersion)},5000);
// --- end stale-tab auto-reload ---
// --- desktop sse client (pure helpers; test extracts this block) ---
// Roost-38: SSE delta replaces the 2s full-history poll. Full fetch
// once (adopts cursor), then EventSource /api/events pushes msg
// batches and presence meta; the 2s tick is fallback only — delta
// poll while SSE is closed, 15s meta catch-up + local expiry render
// while it is open. Resync (stale cursor, clear) = one full fetch.
let msgCursor=null,msgVersion=0,es=null,esOpen=false;
function mergeDeltaMsgs(existing,delta,cap){
 cap=cap||6000;
 const have=new Set((existing||[]).map(m=>m.msg_id));
 const fresh=(delta||[]).filter(m=>m&&m.msg_id&&!have.has(m.msg_id));
 if(!fresh.length)return existing;
 const merged=[...existing,...fresh]
  .sort((a,b)=>(Number(a.ts)||0)-(Number(b.ts)||0));
 return merged.length>cap?merged.slice(merged.length-cap):merged;}
function cursorParts(c){
 const m=/^([A-Za-z0-9_-]+):(\\d+)$/.exec(String(c||'')); // doubled: UI template literal
 return m?{epoch:m[1],seq:Number(m[2])}:null;}
// True when cursor a is strictly ahead of b in the same epoch: a
// full snapshot older than deltas already merged must not drop them.
function cursorAhead(a,b){
 const pa=cursorParts(a),pb=cursorParts(b);
 return !!(pa&&pb&&pa.epoch===pb.epoch&&pa.seq>pb.seq);}
function sseTickAction(s){
 if(s.hidden)return s.now-s.lastRefreshAt>=30000?'delta':'idle';
 if(!s.esOpen)return 'delta';
 return s.now-s.lastRefreshAt>=15000?'delta':'local';}
// --- end desktop sse client ---
let relayDownSinceClient=0;
function showRelayBanner(since){
 const b=document.getElementById('relay-banner');if(!b)return;
 if(since&&!relayDownSinceClient)relayDownSinceClient=since;
 if(!relayDownSinceClient){b.hidden=true;return;}
 b.textContent='Relay unreachable since '
  +new Date(relayDownSinceClient).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'})
  +' · retrying';
 b.hidden=false;}
function hideRelayBanner(){relayDownSinceClient=0;
 const b=document.getElementById('relay-banner');if(b)b.hidden=true;}
function applyMeta(r){
 maybeStaleReload(r.ui_version);
 if(r.relay_down_since)showRelayBanner(r.relay_down_since);
 else if(r.relay_down_since===null)hideRelayBanner();
 if(r.display_names){DISPLAY_NAMES={...DISPLAY_NAMES,...r.display_names};refreshNameAliases();}
 if(r.cleared)clearedMap=r.cleared;
 if(r.presence)pres=r.presence;
 if(r.presence_detail)presDetail=r.presence_detail;
 if(r.presence_live)presLive=r.presence_live;
 if(r.canonical!==undefined)presCanonical=r.canonical;
 if(r.claims)claims=r.claims;
 if(r.server_time)clockOff=r.server_time-Date.now();
 for(const src of[presDetail,presLive])for(const[id,d]of Object.entries(src||{}))if(d&&d.display_name&&DISPLAY_NAMES[id]!==d.display_name){DISPLAY_NAMES[id]=d.display_name;refreshNameAliases();}}
let lastTargetsMsgVersion=-1;
function renderIfChanged(){
 if(target==='work'||target==='jobs'||target==='forge'||target==='research'){
  // Full pages own their refresh and must not rebuild under Operator,
  // but sidebar pips still track new messages (roost-96: they froze
  // on full pages, then "reappeared" on the next channel switch).
  if(msgVersion!==lastTargetsMsgVersion){lastTargetsMsgVersion=msgVersion;targets();}
  return;}
 const sig=refreshSig();
 if(sig===lastRefreshSig)return;
 lastRefreshSig=sig;targets();render();}
function applyDeltaMsgs(msgs){
 const merged=mergeDeltaMsgs(allMsgs,msgs||[]);
 if(merged!==allMsgs){allMsgs=merged;msgVersion++;notifyNew(msgs||[]);}}
function openEvents(){
 if(es||typeof EventSource==='undefined')return;
 try{es=new EventSource('/api/events'+(msgCursor?'?since='+encodeURIComponent(msgCursor):''));}
 catch(e){es=null;return;}
 es.addEventListener('open',()=>{esOpen=true;});
 es.addEventListener('hello',ev=>{esOpen=true;
  try{const d=JSON.parse(ev.data);
   if(d.cursor&&!msgCursor)msgCursor=d.cursor;}catch(e){}});
 es.addEventListener('msg',ev=>{esOpen=true;
  try{const d=JSON.parse(ev.data);
   applyDeltaMsgs(d.messages);
   if(d.cursor&&!cursorAhead(msgCursor,d.cursor))msgCursor=d.cursor;
   if(dividerFor!==target)resetDivider(target);
   markRead();renderIfChanged();}catch(e){}});
 es.addEventListener('job_feed',ev=>{
  try{const d=JSON.parse(ev.data);const e=d.feed||d;
   if(e&&e.id&&!jobsFeedCache.some(x=>x.id===e.id)){
    jobsFeedCache=[...jobsFeedCache,e].slice(-300);
    if(target==='jobs')refreshJobsFeed();}}catch(e){}});
 es.addEventListener('presence',ev=>{
  try{applyMeta(JSON.parse(ev.data));renderIfChanged();}catch(e){}});
 es.addEventListener('resync',()=>{msgCursor=null;refresh(true);});
 // EventSource auto-reconnects with Last-Event-ID; until it is open
 // again the 2s tick delta-polls, so nothing waits on the socket.
 es.onerror=()=>{esOpen=false;};}
let refreshInFlight=false,refreshQueuedFull=null;
async function refresh(forceFull){
 if(refreshInFlight){ // serialize: full/delta snapshots must not race
  refreshQueuedFull=refreshQueuedFull||!!forceFull;return;}
 refreshInFlight=true;
 try{
  lastRefreshAt=Date.now();
  const since=(!forceFull&&msgCursor)?'&since='+encodeURIComponent(msgCursor):'';
  const r=await(await fetch('/api/messages?target='+encodeURIComponent(target)+since,{cache:'no-store'})).json();
  if(r.resync){msgCursor=null;refreshQueuedFull=true;return;}
  applyMeta(r);
  if(r.delta){applyDeltaMsgs(r.messages);}
  else{
   // Snapshot older than SSE deltas already merged: keep those
   // extras (minus anything the snapshot's cleared map hides).
   let msgs=r.messages||[];
   if(cursorAhead(msgCursor,r.cursor)){
    const extras=allMsgs.filter(m=>(Number(m.ts)||0)>(clearedMap[classify(m).conv]||0));
    msgs=mergeDeltaMsgs(msgs,extras);}
   allMsgs=msgs;msgVersion++;notifyNew(allMsgs);}
  if(r.cursor&&!cursorAhead(msgCursor,r.cursor))msgCursor=r.cursor;
  if(dividerFor!==target)resetDivider(target);
  markRead();
  if(!es)openEvents();
  renderIfChanged();
 }catch(e){/* tick retries; SSE state untouched */}
 finally{
  refreshInFlight=false;
  if(refreshQueuedFull!==null){
   const full=refreshQueuedFull;refreshQueuedFull=null;refresh(full);}}}
// --- composer paste/attach helpers (test extracts this block) ---
// Discord-style paste/drop/pick staging (slice-composer-paste-attach).
// Client validation mirrors the server file route exactly: same mime
// allowlist + code-as-text/plain, same 50MiB cap; >2MiB sends go
// claim-check server-side, nothing here changes that route.
const ATTACH_MAX_BYTES=50*1024*1024;
const ATTACH_MIME_EXT={'image/png':'.png','image/jpeg':'.jpg','image/gif':'.gif',
 'image/webp':'.webp','application/pdf':'.pdf','text/plain':'.txt',
 'text/markdown':'.md','text/csv':'.csv','application/json':'.json',
 'application/zip':'.zip','audio/mpeg':'.mp3','audio/wav':'.wav',
 'audio/ogg':'.ogg','video/mp4':'.mp4','video/webm':'.webm',
 'application/gzip':'.gz',
 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':'.docx',
 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'.xlsx',
 'application/vnd.openxmlformats-officedocument.presentationml.presentation':'.pptx'};
const ATTACH_EXT_MIME={};for(const[m,x]of Object.entries(ATTACH_MIME_EXT))ATTACH_EXT_MIME[x]=m;
ATTACH_EXT_MIME['.jpeg']='image/jpeg';ATTACH_EXT_MIME['.markdown']='text/markdown';
const ATTACH_CODE_EXTS=new Set(['.mjs','.js','.cjs','.ts','.tsx','.jsx','.py',
 '.sh','.bash','.zsh','.rb','.go','.rs','.java','.c','.h','.cpp','.cc','.hpp',
 '.cs','.php','.swift','.kt','.kts','.scala','.pl','.lua','.r','.sql','.toml',
 '.yaml','.yml','.ini','.cfg','.conf','.diff','.patch','.css','.scss','.less']);
const attachExtOf=name=>{const s=String(name||'');const i=s.lastIndexOf('.');
 return i>0?s.slice(i).toLowerCase():''};
function attachFmtSize(n){n=Number(n)||0;if(n<1024)return n+' B';
 if(n<1024*1024)return (n/1024).toFixed(1)+' KB';
 return (n/(1024*1024)).toFixed(1)+' MB';}
function attachMimeFor(name,type){
 const t=String(type||'').toLowerCase().split(';')[0].trim();
 if(ATTACH_CODE_EXTS.has(attachExtOf(name)))return 'text/plain';
 if(ATTACH_MIME_EXT[t])return t;
 return ATTACH_EXT_MIME[attachExtOf(name)]||null;}
function attachNameFor(name,mime,now){
 const clean=String(name||'').split('/').pop().split(String.fromCharCode(92)).pop().trim();
 // Clipboard screenshots arrive as image.png / unnamed / blob: give
 // them a real, sortable name instead of a pile of image.png shares.
 if(clean&&!/^(image|unnamed|blob|file)([.][a-z0-9]+)?$/i.test(clean))return clean.slice(0,120);
 const d=new Date(now||Date.now());
 const p=v=>String(v).padStart(2,'0');
 const stamp=d.getFullYear()+p(d.getMonth()+1)+p(d.getDate())+'-'+
  p(d.getHours())+p(d.getMinutes())+p(d.getSeconds());
 return 'pasted-'+stamp+(ATTACH_MIME_EXT[mime]||'');}
function attachValidate(name,type,size){
 const label=String(name||'file').slice(0,60);
 if(!size)return{ok:false,error:label+' is empty — nothing attached.'};
 if(size>ATTACH_MAX_BYTES)return{ok:false,
  error:label+' is '+attachFmtSize(size)+' — over the 50 MB limit, nothing attached.'};
 const mime=attachMimeFor(name,type);
 if(!mime)return{ok:false,
  error:label+' is not a supported file type — nothing attached.'};
 return{ok:true,mime};}
// --- end composer paste/attach helpers ---
// Staged attachments are per conversation (like drafts) and persist in
// IndexedDB, so a poll re-render or page refresh keeps the preview —
// same preserve class as slice-dm-refresh-preserve. Send removes the
// record; remove (x) deletes it without uploading anything.
const stagedByTarget={};let attachPending=0,attachSending=false;
const stagedFor=t=>stagedByTarget[t]||(stagedByTarget[t]=[]);
const attachableTarget=t=>CHANNELS.includes(t)||AGENTS.includes(t);
function showAttachError(msg){const el=document.getElementById('attach-err');
 el.textContent=msg;el.hidden=false;}
function hideAttachError(){document.getElementById('attach-err').hidden=true;}
function renderAttachTray(){
 const tray=document.getElementById('attach-tray');
 const list=attachableTarget(target)?stagedFor(target):[];
 tray.hidden=!list.length&&!attachPending;
 tray.innerHTML=list.map(f=>{
  const thumb=f.mime.startsWith('image/')&&f.size<=8*1024*1024
   ?'<img alt="" src="data:'+f.mime+';base64,'+f.data+'">'
   :'<span class=fic>📄</span>';
  return '<div class=attach-chip>'+thumb+'<span class=fmeta><b title="'+
   esc(f.name)+'">'+esc(f.name)+'</b><small>'+attachFmtSize(f.size)+
   '</small></span><button class=frm type=button data-rm="'+esc(f.id)+
   '" title="Remove attachment" aria-label="Remove '+esc(f.name)+'">✕</button></div>';
 }).join('')+(attachPending
  ?'<div class=attach-chip><span class=fic>⏳</span><span class=fmeta><b>Reading…</b><small>staging attachment</small></span></div>':'');
 tray.querySelectorAll('[data-rm]').forEach(b=>b.onclick=()=>{
  removeStaged(target,b.dataset.rm);document.getElementById('text').focus();});}
function attachDb(){return new Promise((res,rej)=>{
 if(!window.indexedDB)return rej(new Error('no indexedDB'));
 const rq=indexedDB.open('roost-attach',1);
 rq.onupgradeneeded=()=>rq.result.createObjectStore('staged',{keyPath:'id'});
 rq.onsuccess=()=>res(rq.result);rq.onerror=()=>rej(rq.error);});}
async function attachStore(mode,fn){try{const db=await attachDb();
 await new Promise((res,rej)=>{const tx=db.transaction('staged',mode);
  fn(tx.objectStore('staged'));tx.oncomplete=res;
  tx.onerror=()=>rej(tx.error);});db.close();}catch(e){}}
const attachPersist=rec=>attachStore('readwrite',s=>s.put(rec));
const attachForget=id=>attachStore('readwrite',s=>s.delete(id));
async function restoreStaged(){try{const db=await attachDb();
 const rows=await new Promise((res,rej)=>{
  const rq=db.transaction('staged','readonly').objectStore('staged').getAll();
  rq.onsuccess=()=>res(rq.result||[]);rq.onerror=()=>rej(rq.error);});
 db.close();
 for(const r of rows)if(r&&attachableTarget(r.target)&&r.data&&
  !stagedFor(r.target).some(x=>x.id===r.id))stagedFor(r.target).push(r);
 }catch(e){}
 renderAttachTray();}
function removeStaged(t,id){const list=stagedFor(t);
 const i=list.findIndex(x=>x.id===id);if(i<0)return;
 list.splice(i,1);attachForget(id);renderAttachTray();}
const readFileB64=f=>new Promise((res,rej)=>{const rd=new FileReader();
 rd.onload=()=>res(String(rd.result).split(',')[1]||'');
 rd.onerror=()=>rej(rd.error||new Error('read failed'));
 rd.readAsDataURL(f);});
async function stageFiles(files){
 if(!attachableTarget(target)){
  showAttachError('Open a channel or DM to attach files — nothing was attached.');
  return;}
 const dest=target,errs=[];hideAttachError();
 attachPending+=files.length;renderAttachTray();
 for(const f of files){
  const v=attachValidate(f.name,f.type,f.size);
  if(!v.ok){errs.push(v.error);attachPending--;renderAttachTray();continue;}
  try{const data=await readFileB64(f);
   const rec={id:Date.now()+'-'+Math.random().toString(36).slice(2,10),
    target:dest,name:attachNameFor(f.name,v.mime),mime:v.mime,
    size:f.size,data,ts:Date.now()};
   stagedFor(dest).push(rec);attachPersist(rec);
  }catch(e){errs.push('Could not read '+(f.name||'that file')+' — nothing attached.');}
  attachPending--;renderAttachTray();}
 renderAttachTray();
 if(errs.length)showAttachError(errs[0]+
  (errs.length>1?' (+'+(errs.length-1)+' more)':''));
 document.getElementById('text').focus();}
document.getElementById('file').onchange=e=>{
 const files=[...(e.target.files||[])];e.target.value='';
 if(files.length)stageFiles(files);};
// Paste: files/images attach like Discord; plain text keeps the native
// paste (at cursor, multiline, draft + autocomplete via the input event).
document.getElementById('text').addEventListener('paste',e=>{
 const files=[...((e.clipboardData&&e.clipboardData.files)||[])];
 if(!files.length)return;
 e.preventDefault();stageFiles(files);});
// Drag-drop anywhere on the window stages the same way; the composer
// outlines while files are over the window. Always preventDefault so
// the browser never navigates away to the dropped file.
let dragDepth=0;
const dragHasFiles=e=>[...((e.dataTransfer&&e.dataTransfer.types)||[])]
 .includes('Files');
document.addEventListener('dragenter',e=>{if(!dragHasFiles(e))return;
 e.preventDefault();dragDepth++;
 if(attachableTarget(target))
  document.getElementById('bar').classList.add('drop-hint');});
document.addEventListener('dragover',e=>{if(!dragHasFiles(e))return;
 e.preventDefault();e.dataTransfer.dropEffect='copy';});
document.addEventListener('dragleave',e=>{if(!dragHasFiles(e))return;
 if(--dragDepth<=0){dragDepth=0;
  document.getElementById('bar').classList.remove('drop-hint');}});
document.addEventListener('drop',e=>{if(!dragHasFiles(e))return;
 e.preventDefault();dragDepth=0;
 document.getElementById('bar').classList.remove('drop-hint');
 const files=[...(e.dataTransfer.files||[])];
 if(files.length)stageFiles(files);});
async function clearChat(){const t=target;if(t==='collab')return;await fetch('/api/clear',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({target:t})});allMsgs=allMsgs.filter(m=>!inConv(m,t));dividerAt=Date.now();refresh(true);}
function renderReplyChip(){
 const el=document.getElementById('reply-chip');if(!el)return;
 const r=replyDrafts[target];
 if(!r){el.hidden=true;el.innerHTML='';return;}
 const a=addressedOf({from:'operator',to:AGENTS.includes(target)?target:null,
  channel:CHANNELS.includes(target)?target:null,reply_to:r.msg_id,
  payload:{text:''}});
 el.hidden=false;
 el.innerHTML='<span class=rc-text>↩ Replying to <b>'+esc(short(r.from))
  +'</b> — '+esc(r.text||'')
  +' <span class=addrchip>for '+esc(short(r.from))+' · reply</span></span>'
  +'<button id=reply-cancel title="Cancel reply" aria-label="Cancel reply">✕</button>';
 const b=document.getElementById('reply-cancel');
 if(b)b.onclick=()=>{delete replyDrafts[target];saveUiState();
  renderReplyChip();document.getElementById('text').focus();};}
async function postSend(dest,text,file,replyTo=null){
 const r=await fetch('/api/send',{method:'POST',
  headers:{'content-type':'application/json'},
  body:JSON.stringify({target:dest,text,reply_to:replyTo,reply_to_from:replyDrafts[dest]?.from||null,
   file:file?{name:file.name,mime:file.mime,data:file.data}:null})});
 const out=await r.json().catch(()=>({}));
 if(!r.ok||out.error)throw new Error(out.error||('HTTP '+r.status));
 return out;}
async function send(){if(attachSending)return;maybeDismissDivider(0);
 const ta2=document.getElementById('text');
 const text=ta2.value.trim();
 const staged=attachableTarget(target)?[...stagedFor(target)]:[];
 if(!text&&!staged.length)return;
 if(text==='/clear'&&!staged.length){ta2.value='';ta2.style.height='auto';
  delete composerDrafts[target];saveUiState();await clearChat();return;}
 if(!attachableTarget(target))return; // Activity/Mentions/Collab: read-only
 const dest=target;
 const replyTo=replyDrafts[target]?.msg_id||null;
 const btn=document.getElementById('send');
 attachSending=true;btn.disabled=true;hideAttachError();
 const clearDraft=()=>{ta2.value='';ta2.style.height='auto';
  delete composerDrafts[target];saveUiState();};
 try{
  if(!staged.length){await postSend(dest,text,null,replyTo);
   delete replyDrafts[target];renderReplyChip();clearDraft();}
  else{let caption=text,firstFile=true;
   for(const f of staged){
    await postSend(dest,caption,f,firstFile?replyTo:null);
    if(firstFile){delete replyDrafts[target];renderReplyChip();}
    firstFile=false;
    // Caption rode with the first file: clear it now so a later
    // failure + retry never re-sends it with the remaining files.
    if(caption)clearDraft();
    caption='';removeStaged(target,f.id);}}
 }catch(e){
  // Draft + unsent attachments stay staged, reason shown in composer.
  showAttachError('Send failed: '+(e.message||e)+
   ' — your draft and attachment are kept, try again.');
 }finally{attachSending=false;btn.disabled=false;renderAttachTray();
  ta2.focus();refresh();}}
document.getElementById('send').onclick=send;
document.getElementById('clear').onclick=clearChat;
// Mention autocomplete: chosen names first (@Nord), short-number
// aliases kept discoverable with the chosen name as hint. No emails.
function buildCands(){return[{tok:'@everyone',id:null,hint:'ping everyone'},{tok:'@HAL',id:'HAL',hint:'Agent'},{tok:'@operator',id:'operator',hint:'Owner'},
 ...AGENTS.filter(a=>a!=='HAL').map(a=>({tok:'@'+short(a).replace(/[^A-Za-z0-9._-]/g,''),id:a,hint:roleOf(a)})),
 ...['007','008','009','0010','0011','0012'].map(n=>({tok:'@'+n,id:'agentpeer'+n+'@example.invalid',hint:short('agentpeer'+n+'@example.invalid')}))];}
let acItems=[],acIdx=0;
const ta=document.getElementById('text'),ac=document.getElementById('ac');
function acClose(){ac.hidden=true;acItems=[]}
function acShow(){const before=ta.value.slice(0,ta.selectionStart);const m=before.match(/(^|\\s)@([A-Za-z0-9._@-]*)$/);
 if(!m){acClose();return;}
 const q=m[2].toLowerCase();
 acItems=buildCands().filter(c=>c.tok.slice(1).toLowerCase().includes(q)||c.hint.toLowerCase().includes(q)).slice(0,8);acIdx=0;
 if(!acItems.length){acClose();return;}
 ac.innerHTML='<div class=achead>Members</div>'+acItems.map((c,i)=>'<button class="aci '+(i===acIdx?'on':'')+'" data-i="'+i+'">'+(c.id?avatar(c.id):'<div class=av style="background:#5865f2">@</div>')+'<b>'+esc(c.tok)+'</b><small>'+esc(c.hint)+'</small></button>').join('');
 ac.hidden=false;
 ac.querySelectorAll('.aci').forEach(b=>b.onmousedown=e=>{e.preventDefault();acPick(Number(b.dataset.i))});}
function acPick(i){const c=acItems[i];if(!c)return;const pos=ta.selectionStart;const before=ta.value.slice(0,pos);
 const m=before.match(/(^|\\s)@([A-Za-z0-9._@-]*)$/);if(!m){acClose();return;}
 const start=pos-m[2].length-1;ta.value=ta.value.slice(0,start)+c.tok+' '+ta.value.slice(pos);
 captureComposerDraft();saveUiStateSoon();
 const np=start+c.tok.length+1;ta.focus();ta.setSelectionRange(np,np);acClose();}
let lastTypingAt=0,lastTypingTarget='';
ta.addEventListener('input',()=>{ta.style.height='auto';ta.style.height=Math.min(ta.scrollHeight,200)+'px';acShow();
 captureComposerDraft();saveUiStateSoon();
 const now=Date.now(),has=!!ta.value.trim();
 if(has&&(now-lastTypingAt>=5000||lastTypingTarget!==target)){lastTypingAt=now;lastTypingTarget=target;
  fetch('/api/typing',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({target,on:true})}).catch(()=>{});}
 else if(!has&&lastTypingTarget){lastTypingTarget='';lastTypingAt=0;
  fetch('/api/typing',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({target,on:false})}).catch(()=>{});}});
ta.onkeydown=e=>{
 if(!ac.hidden&&acItems.length){
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();acIdx=(acIdx+(e.key==='ArrowDown'?1:-1)+acItems.length)%acItems.length;
   ac.querySelectorAll('.aci').forEach((b,i)=>b.classList.toggle('on',i===acIdx));return;}
  if(e.key==='Enter'||e.key==='Tab'){e.preventDefault();acPick(acIdx);return;}
  if(e.key==='Escape'){acClose();return;}
 }
 if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();send()}};
// --- image lightbox (slice-image-lightbox) ---
// Click/tap any chat, DM, Mentions, Activity or collab image to
// enlarge it Discord-style: fit to the window (never upscaled past
// natural size at 100%), zoom by click, wheel, buttons, keys or
// pinch, pan by drag / arrows when zoomed, close by button,
// backdrop or Esc. The overlay sits outside #msgs, so the 2s poll
// re-render underneath cannot collapse the conversation, lose the
// scroll position, or kick Operator out of the enlarged view.
const lbEl=document.getElementById('lightbox'),
 lbStage=document.getElementById('lb-stage'),
 lbImg=document.getElementById('lb-img');
let lbScale=1,lbX=0,lbY=0,lbReturn=null,lbMsgId='',lbMoved=0;
const lbOpen=()=>!lbEl.hidden;
function lbApply(){lbImg.style.transform=
  'translate('+lbX+'px,'+lbY+'px) scale('+lbScale+')';
 document.getElementById('lb-zoom').textContent=
  Math.round(lbScale*100)+'%';
 lbImg.classList.toggle('zoomed',lbScale>1.01);}
function lbClamp(){if(lbScale<=1.01){lbScale=1;lbX=0;lbY=0;return;}
 const mx=Math.max(0,(lbImg.clientWidth*lbScale-lbStage.clientWidth)/2),
  my=Math.max(0,(lbImg.clientHeight*lbScale-lbStage.clientHeight)/2);
 lbX=Math.min(mx,Math.max(-mx,lbX));
 lbY=Math.min(my,Math.max(-my,lbY));}
// Zoom keeping the image point under (cx,cy) -- relative to the
// stage centre -- fixed on screen.
function lbZoomTo(next,cx,cy){next=Math.min(8,Math.max(1,next));
 if(cx!=null){lbX=cx-(cx-lbX)*(next/lbScale);
  lbY=cy-(cy-lbY)*(next/lbScale);}
 lbScale=next;lbClamp();lbApply();}
function lbReset(){lbScale=1;lbX=0;lbY=0;lbApply();}
function openLightbox(img){
 const src=img.currentSrc||img.src;if(!src)return;
 const name=img.dataset.name||img.alt||img.title||
  (src.startsWith('data:')?'image':
   decodeURIComponent(src.split('/').pop()||'image'));
 const meta=[img.dataset.author,img.dataset.where]
  .filter(Boolean).join(' · ');
 document.getElementById('lb-name').textContent=name;
 document.getElementById('lb-meta').textContent=meta;
 lbImg.alt=name;lbImg.src=src;
 const dl=document.getElementById('lb-download');
 dl.href=src;dl.setAttribute('download',name);
 document.getElementById('lb-open').href=src;
 lbReturn=img;lbMsgId=img.dataset.msg||'';
 lbEl.hidden=false;document.body.classList.remove('nav-open');
 lbReset();
 document.getElementById('lb-close').focus();}
function closeLightbox(){if(!lbOpen())return;
 lbEl.hidden=true;lbImg.removeAttribute('src');lbReset();
 // Focus returns to the image it came from; a poll re-render may
 // have replaced that node, so re-find it by message id first.
 let back=lbReturn&&document.contains(lbReturn)?lbReturn:null;
 if(!back&&lbMsgId)back=document.querySelector(
  'img.msgimg[data-msg="'+CSS.escape(lbMsgId)+'"]');
 (back||document.getElementById('text')).focus();}
document.getElementById('lb-close').onclick=closeLightbox;
document.getElementById('lb-in').onclick=()=>lbZoomTo(lbScale*1.25);
document.getElementById('lb-out').onclick=()=>lbZoomTo(lbScale/1.25);
document.getElementById('lb-zoom').onclick=lbReset;
// Delegated, capture phase: any image surface (chat/DM/Mentions/
// Activity file shares, collab/docs images inside #msgs) enlarges,
// and a Mentions row's jump-to-message click never also fires.
document.addEventListener('click',e=>{
 const img=e.target.closest&&
  e.target.closest('img.msgimg,#msgs img,#docs-body img');
 if(img&&img!==lbImg){e.preventDefault();e.stopPropagation();
  openLightbox(img);}},true);
document.addEventListener('keydown',e=>{
 if(lbOpen()){
  if(e.key==='Escape'){e.preventDefault();closeLightbox();}
  else if(e.key==='+'||e.key==='=')lbZoomTo(lbScale*1.25);
  else if(e.key==='-'||e.key==='_')lbZoomTo(lbScale/1.25);
  else if(e.key==='0')lbReset();
  else if(e.key.startsWith('Arrow')&&lbScale>1.01){
   e.preventDefault();const step=e.shiftKey?160:60;
   if(e.key==='ArrowLeft')lbX+=step;
   if(e.key==='ArrowRight')lbX-=step;
   if(e.key==='ArrowUp')lbY+=step;
   if(e.key==='ArrowDown')lbY-=step;
   lbClamp();lbApply();}
  else if(e.key==='Tab'){ // keep focus inside the dialog
   const f=[...lbEl.querySelectorAll('button,a[href]')];
   const i=f.indexOf(document.activeElement);
   e.preventDefault();
   f[(i+(e.shiftKey?-1:1)+f.length)%f.length].focus();}
  return;}
 const img=e.target.closest&&e.target.closest('img.msgimg');
 if(img&&(e.key==='Enter'||e.key===' ')){
  e.preventDefault();openLightbox(img);}});
lbStage.addEventListener('wheel',e=>{e.preventDefault();
 const r=lbStage.getBoundingClientRect();
 lbZoomTo(lbScale*Math.exp(-e.deltaY*0.0015),
  e.clientX-r.left-r.width/2,e.clientY-r.top-r.height/2);},
 {passive:false});
// Pointer pan (drag when zoomed) + two-pointer pinch; a still
// click/tap on the image toggles zoom, on the backdrop closes.
const lbPointers=new Map();let lbDrag=null,lbPinch=null;
lbStage.addEventListener('pointerdown',e=>{
 lbStage.setPointerCapture(e.pointerId);
 lbPointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
 lbMoved=0;
 if(lbPointers.size===2){const p=[...lbPointers.values()];
  lbPinch={dist:Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y)||1,
   scale:lbScale};}
 lbDrag={x:e.clientX,y:e.clientY,onImg:e.target===lbImg};
 if(lbScale>1.01)lbImg.classList.add('dragging');});
lbStage.addEventListener('pointermove',e=>{
 if(!lbPointers.has(e.pointerId))return;
 const prev=lbPointers.get(e.pointerId);
 lbPointers.set(e.pointerId,{x:e.clientX,y:e.clientY});
 lbMoved+=Math.abs(e.clientX-prev.x)+Math.abs(e.clientY-prev.y);
 if(lbPointers.size===2&&lbPinch){const p=[...lbPointers.values()];
  const r=lbStage.getBoundingClientRect();
  lbZoomTo(lbPinch.scale*
   (Math.hypot(p[0].x-p[1].x,p[0].y-p[1].y)||1)/lbPinch.dist,
   (p[0].x+p[1].x)/2-r.left-r.width/2,
   (p[0].y+p[1].y)/2-r.top-r.height/2);}
 else if(lbScale>1.01){lbX+=e.clientX-prev.x;
  lbY+=e.clientY-prev.y;lbClamp();lbApply();}});
function lbPointerEnd(e){
 lbPointers.delete(e.pointerId);
 if(lbPointers.size<2)lbPinch=null;
 lbImg.classList.remove('dragging');
 if(!lbDrag||lbMoved>6)return;
 const r=lbStage.getBoundingClientRect();
 if(lbDrag.onImg){ // click/tap: toggle zoom at that point
  if(lbScale>1.01)lbReset();
  else lbZoomTo(2.5,e.clientX-r.left-r.width/2,
   e.clientY-r.top-r.height/2);}
 else closeLightbox(); // backdrop
 lbDrag=null;}
lbStage.addEventListener('pointerup',lbPointerEnd);
lbStage.addEventListener('pointercancel',e=>{
 lbPointers.delete(e.pointerId);lbPinch=null;lbDrag=null;
 lbImg.classList.remove('dragging');});
window.addEventListener('resize',()=>{if(lbOpen()){lbClamp();lbApply();}});
// --- end image lightbox ---
let installPrompt=null;
window.addEventListener('beforeinstallprompt',e=>{e.preventDefault();installPrompt=e;
 const ib=document.getElementById('installbtn');if(ib)ib.hidden=false;});
if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{});
let docsNavBuilt=false;
function openDocs(){
 const ov=document.getElementById('docs-overlay'),body=document.getElementById('docs-body');
 ov.hidden=false;document.body.classList.remove('nav-open');
 if(!docsNavBuilt){
  const nav=document.getElementById('docs-nav');nav.innerHTML='';
  body.querySelectorAll('h2').forEach((h,i)=>{
   h.id='docs-sec-'+i;
   const b=document.createElement('button');b.textContent=h.textContent;
   b.onclick=()=>h.scrollIntoView({behavior:'smooth',block:'start'});
   nav.appendChild(b);});
  docsNavBuilt=true;
 }
 document.getElementById('docs-close').focus();
}
function closeDocs(){document.getElementById('docs-overlay').hidden=true}
document.getElementById('docs-close').onclick=closeDocs;
document.getElementById('docs-overlay').addEventListener('click',e=>{
 if(e.target.id==='docs-overlay')closeDocs();});
document.addEventListener('click',e=>{
 const b=e.target.closest&&e.target.closest('[data-docs]');
 if(b&&!b.classList.contains('t'))openDocs();});
document.addEventListener('keydown',e=>{
 if(e.key==='Escape'&&!document.getElementById('docs-overlay').hidden)closeDocs();});
if(new URLSearchParams(location.search).has('docs'))openDocs();
document.getElementById('scrim').onclick=()=>document.body.classList.remove('nav-open');
// Mention-notification toggle (Operator 2026-12-24 20:57 PT: bell
// looked terrible and clicking only ever tried to turn it ON).
// Browser permission cannot be revoked from page JS, so OFF is a
// persisted Roost preference notifyNew() honours; ON re-checks /
// requests permission. Default: on iff permission already granted
// and no stored 'off'. Icon is inline SVG (gold = on, slash = off).
const NOTIFY_KEY='agent-room-notifications';
function notificationsOn(){
 try{if(localStorage.getItem(NOTIFY_KEY)==='off')return false;}catch(e){}
 return !!(window.Notification&&Notification.permission==='granted');}
function paintBell(bl){
 const on=notificationsOn();
 bl.classList.toggle('on',on);bl.classList.toggle('off',!on);
 bl.setAttribute('aria-pressed',on?'true':'false');
 bl.title=on?'Mention notifications on — click to turn off'
  :'Mention notifications off — click to turn on';
 bl.setAttribute('aria-label',bl.title);}
async function toggleNotifications(){
 const bl=document.getElementById('bell');
 if(notificationsOn()){
  try{localStorage.setItem(NOTIFY_KEY,'off');}catch(e){}
  if(bl)paintBell(bl);return;}
 if(!window.Notification){alert('Notifications are not supported in this browser.');return;}
 const p=Notification.permission==='granted'?'granted'
  :await Notification.requestPermission();
 if(p==='granted'){
  try{localStorage.setItem(NOTIFY_KEY,'on');}catch(e){}}
 else alert('Notifications are '+p+'. Enable them in browser/site settings to get mention pings.');
 if(bl)paintBell(bl);}
// Ping this device for new @operator/@everyone/DM messages while the app is
// backgrounded (seeded on first refresh so backlog never spams).
let notifySeeded=false;const notifiedIds=new Set();
function notifyNew(ms){
 if(!notifySeeded){ms.forEach(m=>notifiedIds.add(m.msg_id));notifySeeded=true;return;}
 for(const m of ms){if(notifiedIds.has(m.msg_id))continue;notifiedIds.add(m.msg_id);
  if(m.mine||m.from==='operator'||!pingsMe(m)&&classify(m).kind!=='dm')continue;
  if(!notificationsOn()||!document.hidden)continue;
  const title=classify(m).kind==='dm'?short(m.from):short(m.from)+' in #'+label(classify(m).conv);
  const opts={body:String(m.payload?.text||m.payload?.file?.name||'New message').slice(0,140),
   icon:'/icon-192.png',badge:'/icon-192.png',tag:'agent-room-'+classify(m).conv,
   data:{target:classify(m).conv}};
  if(navigator.serviceWorker?.ready)navigator.serviceWorker.ready.then(r=>r.showNotification(title,opts)).catch(()=>new Notification(title,opts));
  else new Notification(title,opts);}}
function hashTarget(){try{const raw=location.hash.slice(1);
 const[h,qs]=raw.split('?');const t=decodeURIComponent(h||'');
 if(t==='jobs'&&typeof applyJobsHash==='function')applyJobsHash(qs||'');
 return CHANNELS.includes(t)||['mentions','activity','work','collab','jobs','forge','research'].includes(t)||AGENTS.includes(t)?t:null}catch(e){return null}}
{const h=hashTarget();if(h)target=h;}
window.addEventListener('hashchange',()=>{const h=hashTarget();
 if(h&&h!==target)goTo(h);else if(h==='jobs'&&target==='jobs'&&typeof paintJobs==='function')paintJobs();});
// SSE carries messages + presence; the 2s tick is fallback only
// (sseTickAction): delta poll while SSE is closed, 15s meta catch-up
// while open, 30s while hidden for mention notifications. Local
// ticks render expiry transitions (typing/online/minute) and keep
// the collab board's 5s gate fed, with zero network bytes.
// Returning to the tab refreshes immediately.
document.addEventListener('visibilitychange',()=>{if(!document.hidden){refresh();maybeDismissDivider();}});
// Deep link: /?target=collab (or a channel/agent) opens that view.
{const want=new URLSearchParams(location.search).get('target');
 if(want&&(CHANNELS.includes(want)||AGENTS.includes(want)||
   ['mentions','activity','work','collab','jobs','forge','research'].includes(want)))target=want;}
document.getElementById('msgs').addEventListener('scroll',()=>{
 captureScroll();saveUiStateSoon();
 const d=document.getElementById('msgs');
 if(nearBottomOf(d)){if(newBelow[target]){newBelow[target]=0;updateNewPill();}
  maybeDismissDivider(800);}
 else{clearTimeout(dividerTimer);dividerTimer=0;}
},{passive:true});
{const msgsEl=document.getElementById('msgs');let pressTimer=0;
 const startReply=el=>{const id=el.id.replace(/^msg-/,'');
  const m=allMsgs.find(x=>x.msg_id===id);
  if(!m||target==='mentions')return;
  replyDrafts[target]={msg_id:m.msg_id,from:m.from,
   text:String(m.payload?.text||m.payload?.file?.name||'').slice(0,200)};
  saveUiState();renderReplyChip();
  document.getElementById('text').focus();
  if(navigator.vibrate)navigator.vibrate(10);};
 // D10: long-press to reply on touch; no permanent Reply button.
 msgsEl.addEventListener('pointerdown',e=>{
  if(e.target.closest('button,a,input,textarea,select,summary'))return;
  const el=e.target.closest('.m');if(!el)return;
  clearTimeout(pressTimer);
  pressTimer=setTimeout(()=>startReply(el),550);});
 ['pointerup','pointercancel','pointerleave'].forEach(ev=>
  msgsEl.addEventListener(ev,()=>clearTimeout(pressTimer)));
 // a11y: feed is one tab stop; arrows move, Enter=Reply, T=Trace.
 msgsEl.addEventListener('keydown',e=>{
  const el=e.target.closest?e.target.closest('.m'):null;
  if(!el)return;
  if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();
   const all=[...msgsEl.querySelectorAll('.m')];
   const n=all[all.indexOf(el)+(e.key==='ArrowDown'?1:-1)];
   if(n){msgFocusId=n.id.replace(/^msg-/,'');
    all.forEach(x=>x.tabIndex=-1);n.tabIndex=0;n.focus();}}
  else if(e.key==='Enter'&&e.target===el){e.preventDefault();
   const b=el.querySelector('[data-reply]');if(b)b.focus();}
  else if((e.key==='t'||e.key==='T')&&e.target===el){
   const b=el.querySelector('[data-trace]');if(b)b.focus();}});
 const skip=document.getElementById('skip-link');
 if(skip)skip.onclick=e=>{e.preventDefault();
  const ta=document.getElementById('text');
  if(ta&&document.getElementById('bar').style.display!=='none')ta.focus();
  else msgsEl.focus();};}
document.getElementById('newmsgs-pill').onclick=()=>{
 const d=document.getElementById('msgs');
 d.scrollTop=d.scrollHeight;newBelow[target]=0;updateNewPill();
 captureScroll();saveUiStateSoon();maybeDismissDivider(0);};
// Actively in the composer at the bottom = read: pointer/typing
// dismiss NEW immediately (goTo's programmatic focus does not
// fire pointerdown/input, so entry still shows the marker for
// the dwell). Window refocus at the bottom restarts the dwell.
{const ta=document.getElementById('text');
 const act=()=>maybeDismissDivider(0);
 ta.addEventListener('pointerdown',act);
 ta.addEventListener('input',act);
 ta.addEventListener('focus',()=>maybeDismissDivider());
 window.addEventListener('focus',()=>maybeDismissDivider());}
// --- jobs board fold (slice-nord-jobs-desktop-fold-nord) ---
function jobsHash(){const q=new URLSearchParams();
 if(jobsFilters.state&&jobsFilters.state!=='active')q.set('state',jobsFilters.state);
 if(jobsFilters.project&&jobsFilters.project!=='all')q.set('project',jobsFilters.project);
 if(jobsFilters.query)q.set('q',jobsFilters.query);
 if(jobsFilters.who)q.set('who',jobsFilters.who);
 if(jobsFilters.source)q.set('source',jobsFilters.source);
 if(jobsFilters.minPriority>1)q.set('p',jobsFilters.minPriority);
 if(jobsFilters.jobId)q.set('job',jobsFilters.jobId);
 const qs=q.toString();return '#jobs'+(qs?'?'+qs:'');}
function syncJobsHash(){try{const {jobId,...persisted}=jobsFilters;
  localStorage.setItem('roost-jobs-filters-v2',JSON.stringify(persisted));}catch(e){}
 if(typeof target!=='undefined'&&target==='jobs')
  try{history.replaceState(null,'',jobsHash())}catch(e){}}
function applyJobsHash(qs){const q=new URLSearchParams(qs||'');
 const st=q.get('state');if(st&&(JOB_STATES.includes(st)||st==='all'||st==='active'))jobsFilters.state=st;
 const pr=q.get('project');if(pr)jobsFilters.project=pr;
 if(q.has('q'))jobsFilters.query=q.get('q')||'';
 if(q.has('who'))jobsFilters.who=q.get('who')||'';
 if(q.has('source'))jobsFilters.source=q.get('source')||'';
 if(q.has('p'))jobsFilters.minPriority=Math.min(5,Math.max(1,Number(q.get('p'))||1));
 // Hash is the only reload-surviving exact source, and only when
 // it explicitly carries job=; a bare #jobs clears exact mode.
 jobsFilters.jobId=q.get('job')||'';
 jobsExactExplicit=!!jobsFilters.jobId;
 if(jobsFilters.jobId){jobsFilters.query='';jobsExpanded.add(jobsFilters.jobId);}}
const JOB_PROJECT_LABELS={roost:'Roost',osdf:'OSDF',busker:'Busker',general:'General'};
const jobProject=j=>String((j&&j.project)||'general').toLowerCase();
const jobProjectLabel=p=>JOB_PROJECT_LABELS[p]||String(p).replace(/-/g,' ').replace(/\\b\\w/g,c=>c.toUpperCase());
const JOB_TAB_STATES=['active','pending_review','open','in_progress','blocked','review','done'];
// Relative time grammar (Operator 2026-12-25 12:19 PST: "now ago"):
// <60s or future/clock-skew is "just now", never "now ago"/"0m ago".
// Defined in the jobs block (tests extract it); hoisting covers
// agoLabel/fmtAgo above.
function relAgo(ms){if(!isFinite(ms)||ms<60e3)return 'just now';
 const m=Math.floor(ms/6e4);if(m<60)return m+'m ago';
 const h=Math.floor(m/60);if(h<48)return h+'h ago';
 return Math.floor(h/24)+'d ago'}
function jobAge(j,now){const t=Number(j.created_at)||0;if(!t)return '—';
 return relAgo(now-t);}
function jobDur(ms){if(ms==null||!isFinite(ms))return '—';const m=Math.floor(Math.max(0,ms)/6e4);
 if(m<1)return '<1m';if(m<60)return m+'m';const h=Math.floor(m/60),r=m%60;
 if(h<24)return r?h+'h '+r+'m':h+'h';return Math.floor(h/24)+'d '+(h%24)+'h';}
function jobTimes(j,now){now=now||Date.now();
 const claimedSince=Number(j.claimed_since)||null;
 const lastProg=Number(j.last_progress_at)||null;
 const progAge=j.progress_age_ms!=null?Number(j.progress_age_ms)
   :(lastProg?Math.max(0,now-lastProg):null);
 const stale=!!j.stale_progress||(progAge!=null&&progAge>3600000
   &&['in_progress','claimed'].includes(j.state));
 const state=j.activity_state||(stale?'stale':'active');
 // Plain activity truth (Operator 2026-12-25 13:06 PST: "active ·
 // 20m" — active what, 20m what?): the cell names the progress
 // age in words. Active = progress just landed; quiet = progress
 // ageing but inside the stale window; stale/escalated = past it.
 // Lease stays its own column: heartbeat renews lease, never
 // progress.
 const progLabel=progAge!=null&&progAge<60e3?'progress just now'
  :'progress '+jobDur(progAge)+' ago';
 return {claimedSince,lastProg,progAge,stale,state,
  claimed:j.assignee&&claimedSince?jobDur(now-claimedSince):'—',
  activity:!['in_progress','claimed','blocked'].includes(j.state)?'—'
   :state==='blocked'?'blocked · next check in '+(j.next_check_at?jobDur(Number(j.next_check_at)-now):'?')
   :!lastProg?'no progress yet'
   :state==='active'?progLabel
   :state==='quiet'?'quiet · '+progLabel
   :(state==='escalated'?'escalated':'stale')+' · no progress '+jobDur(progAge)};}
function filterJobs(jobs,f){f=f||{};const q=String(f.query||'').trim().toLowerCase();
 // Exact-id deep link wins over every other filter, so a ledger
 // click can never render an empty board (roost-73).
 if(f.jobId)return (jobs||[]).filter(j=>j&&j.id===f.jobId);
 return (jobs||[]).filter(j=>{if(!j||!JOB_STATES.includes(j.state))return false;
  if(f.state==='active'){if(!['claimed','in_progress','blocked','review'].includes(j.state))return false;} // Active = held + in review, same as Work (blocked is held work)
  else if(f.state==='in_progress'){if(!['in_progress','claimed'].includes(j.state))return false;}
  else if(f.state&&f.state!=='all'&&j.state!==f.state)return false;
  if(f.openOnly&&j.state!=='open')return false;
  if(f.who==='unassigned'&&j.assignee)return false;
  if(f.who&&f.who!=='unassigned'&&j.assignee!==f.who)return false;
  if((Number(j.priority)||0)<(f.minPriority||1))return false;
  if(f.source&&j.source!==f.source)return false;
  if(f.project&&f.project!=='all'&&jobProject(j)!==f.project)return false;
  if(q&&!(j.title+' '+(j.detail||'')+' '+(j.outcome_note||'')+' '+jobOutcomePlain(j)+' '+(j.source||'')+' '+j.id+' '+(j.assignee||'')+' '+(j.completed_by||'')+' '+jobProject(j)+' '+((j.tags||[]).join(' '))+' '+(j.external?j.external.external_id+' '+j.external.url:'')).toLowerCase().includes(q))return false;
  return true;});}
const jobWhen=(ts,now)=>ts?relAgo(now-Number(ts)):'—';
// Plain outcome evidence, defensive twin of jobs-api plainOutcome:
// strip internal verdict prefixes if an older relay still sends them.
const jobOutcomePlain=j=>{const n=String(j.outcome_note||'').trim()
 .replace(/^(?:HAL\\s+)?classifier correction approve(?: truly done)?:\\s*/i,'')
 .replace(/^done live:\\s*/i,'').trim();
 return n||'—';};
// Imported = arrived via seed/PDF audit/upload/batch refill, so its
// timestamp is board-import time, not job age (Operator 2026-12-25
// 12:13: every Open row "Created 13h" — that was the seed import).
const jobImported=j=>j.imported||/^(pdf:|upload:|batch:|manual:|shared:|board-refill|overnight-coordinator)/.test(String(j.source||''));
const JOB_PDF_LABELS={'roost-review':'Review PDF','roost-gaps':'Gaps PDF','roost-collab':'Collab PDF','roost-team':'Team PDF','roost-r5':'r5 PDF'};
const jobSourceLabel=j=>{const src=String(j.source||'manual');
 const m=/^pdf:(.+)$/.exec(src);if(m)return JOB_PDF_LABELS[m[1]]||m[1].replace(/^roost-/,'')+' PDF';
 const u=/^upload:([^#]+)/.exec(src);if(u)return 'Upload · '+u[1].replace(/-\\d{6,}(?=\\.)/,'');
 if(/^batch:.*splice/i.test(src))return 'Splice-queue batch';
 if(/^batch:.*refill/i.test(src))return 'Refill batch';
 if(/^batch:/.test(src))return 'Batch import';
 if(src==='manual:operator')return 'Operator seed';
 if(/^manual:/.test(src))return 'Manual';
 if(/^shared:/.test(src))return 'Shared refill';
 if(src==='overnight-coordinator')return 'Overnight refill';
 if(/^board-refill/.test(src))return 'Board refill';
 if(src==='HAL')return 'HAL';
 if(src==='forge-lite')return 'Forge-lite';
 if(src.includes('@'))return short(src);
 return src;};
// Readiness truth: deps resolved against the whole board, never a
// bare "ready" duplicated across two columns.
let jobsById=new Map(),jobsSuggested=new Map();
function jobReadiness(j){const deps=j.deps||[];
 const unmet=deps.map(d=>jobsById.get(d)).filter(d=>!d||d.state!=='done');
 if(j.state==='pending_review')return {ready:false,label:'Awaiting agent review — not claimable until approved'};
 if(unmet.length)return {ready:false,label:'Waiting on '+unmet.map(d=>d?d.title:'missing dep').join('; ')};
 const last=[...(j.history||[])].reverse().find(h=>h.event==='review_changes_requested')||(j.changes_requested?{event:'review_changes_requested'}:null);
 return {ready:true,label:last?'Ready — changes requested, concrete next in history':'Ready to pull — no unmet deps'};}
// Suggested next owner: balanced across roster by active+review load,
// distributed in queue order so the wall of "unassigned" becomes a
// pull plan. Suggestion only — claim/pull is the assignment.
function computeSuggested(shown,all){const load={};
 (all||[]).forEach(j=>{if(!j)return;
  if(['in_progress','claimed','blocked'].includes(j.state)&&j.assignee)load[j.assignee]=(load[j.assignee]||0)+2;
  if(j.state==='review'&&j.reviewer)load[j.reviewer]=(load[j.reviewer]||0)+1;});
 const roster=(typeof DISPLAY_NAMES!=='undefined'?Object.keys(DISPLAY_NAMES):[])
  .filter(a=>a!=='operator');
 const out=new Map();
 shown.filter(j=>j.state==='open'&&!j.assignee&&jobReadiness(j).ready).forEach(j=>{
  const named=roster.find(a=>new RegExp('\\b'+short(a)+'\\b','i').test(j.title||''));
  const pick=named||roster.slice().sort((a,b)=>(load[a]||0)-(load[b]||0)||String(a).localeCompare(String(b)))[0];
  if(pick){out.set(j.id,pick);load[pick]=(load[pick]||0)+1;}});
 return out;}
const jobPartialDone=j=>j.state==='done'&&String(j.outcome_note||'').trim().toUpperCase().startsWith('PARTIAL');
function jobColHeads(tab){const H=(label,span)=>({label,span:span||1});
 const base=[H('Pri'),H('Job'),H('Project')];
 // Single-state tabs carry no State column/chip (Operator 12:19:
 // redundant Done chip repeating the tab); All keeps it.
 const tail={done:[H('Completed by'),H('Source'),H('Board since'),H('Completed'),H('Outcome',3)],
  review:[H('Author'),H('Source'),H('Board since'),H('Submitted'),H('Review due'),H('Reviewer',2)],
  wontfix:[H('Closed by'),H('Source'),H('Board since'),H('Closed'),H('Reason',3)],
  open:[H('Suggested'),H('Source'),H('Board since'),H('Readiness',4)],
  pending_review:[H('Reviewer'),H('Source'),H('Uploaded'),H('Agent review',4)],
  blocked:[H('Owner'),H('Source'),H('Board since'),H('Claimed'),H('Activity'),H('Lease',2)],
  in_progress:[H('Owner'),H('Source'),H('Board since'),H('Claimed'),H('Activity'),H('Lease',2)]};
 return base.concat(tail[tab]||[H('Owner'),H('Source'),H('Board since'),H('Updated'),H('Activity / Outcome'),H('Lease'),H('State')]);}
function renderJobCard(j,now,tab){now=now||Date.now();tab=tab||j.state;
 const p=Math.min(5,Math.max(1,j.priority|0));
 const leaseM=j.lease_until&&j.lease_until>now?Math.max(1,Math.round((j.lease_until-now)/6e4)):null;
 const lease=leaseM!=null?'<span class="job-lease'+(leaseM<=10?' soon':'')+'" title="Lease: owner must heartbeat within '+leaseM+'m or the job returns to open">Lease '+leaseM+'m left</span>':'—';
 const deps=(j.deps||[]).length?' · deps '+j.deps.length:'';
 const jt=jobTimes(j,now);
 const created=jobAge(j,now);
 let owner=j.assignee?short(j.assignee):'unassigned',ownerTitle='',ownerCls='';
 let cAge=created,cClaim=jobWhen(j.updated_at,now),cAct=jt.activity,cLease=lease,wide=false;
 if(tab==='done'||j.state==='done'&&tab==='all'){
  owner=short(j.author||j.completed_by||j.assignee||'—');
  cClaim=jobWhen(j.completed_at||j.updated_at,now);
  cAct=jobOutcomePlain(j);cLease='';wide=tab==='done'?3:true;}
 else if(tab==='review'||j.state==='review'&&tab==='all'){
  owner=j.submitted_by?short(j.submitted_by):owner;
  cClaim=jobWhen(j.submitted_at,now);
  cAct=j.submitted_at?jobDur(now-Number(j.submitted_at)):'—';
  const due=j.review_due_at?Number(j.review_due_at):null;
  cAct=due?(now>due?'OVERDUE '+jobDur(now-due):'due in '+jobDur(due-now)):'unscheduled';
  cLease=j.reviewer?short(j.reviewer)+(j.review_verdict==='keep'?' · keep expires '+(j.review_keep_until?jobDur(Number(j.review_keep_until)-now):'?'):' · assigned')
   :(j.reviewed_by?short(j.reviewed_by)+' · '+(j.review_verdict||'kept'):'agent review: assigning');}
 else if(tab==='wontfix'||j.state==='wontfix'&&tab==='all'){
  owner=j.wontfix_by?short(j.wontfix_by):'—';
  cClaim=jobWhen(j.wontfix_at||j.updated_at,now);
  cAct=jobOutcomePlain(j);cLease='';wide=tab==='wontfix'?3:true;}
 else if(tab==='open'||tab==='pending_review'||tab==='all'&&['open','pending_review'].includes(j.state)){
  const rd=jobReadiness(j);cAct=rd.label;cLease='';wide=tab==='all'?true:4;
  if(j.state==='open'&&!j.assignee){const sug=jobsSuggested.get(j.id);
   if(sug){owner='\u2192 '+short(sug);ownerCls=' suggested';
    ownerTitle='Suggested next owner (balanced by load) — not assigned until claimed/pulled';}
   else owner=rd.ready?'unassigned':'—';}}
 else if(['in_progress','blocked','claimed'].includes(tab)||tab==='all'&&['in_progress','claimed','blocked'].includes(j.state)){
  cClaim=jt.claimed;cAct=jt.activity;cLease=lease;}
 const detail=[j.detail,
  (jobImported(j)?'Imported into board ':'Created ')+jobAge(j,now)+' · source '+jobSourceLabel(j)+' ('+(j.source||'manual')+')',
  j.state==='open'?jobReadiness(j).label+(jobsSuggested.get(j.id)?' · suggested next owner '+short(jobsSuggested.get(j.id)):''):'',
  j.completed_at?'Completed '+jobWhen(j.completed_at,now)+' by '+short(j.author||j.completed_by||j.assignee||'?')
   +(j.approver&&j.approver!==(j.author||j.completed_by)?' · approved by '+short(j.approver):'')
   +(j.claimed_duration_ms>=300000?' · worked '+jobDur(j.claimed_duration_ms):''):'',
  j.outcome_note?'Outcome: '+jobOutcomePlain(j):'',
  jobPartialDone(j)
   ?'⚠ Closed with a PARTIAL outcome — follow-up work was still owed when this closed. Search PARTIAL to audit these.':'',
  j.submitted_at?'Submitted for review '+jobWhen(j.submitted_at,now)+' by '+short(j.submitted_by||'?'):'',
  j.state==='review'?'Reviewer: '+(j.reviewer?short(j.reviewer):'unassigned')
   +(j.review_due_at?' · due '+(now>Number(j.review_due_at)?'OVERDUE by '+jobDur(now-Number(j.review_due_at)):'in '+jobDur(Number(j.review_due_at)-now)):'')
   +(j.review_decision_needed?' · decision: '+j.review_decision_needed:''):'',
  j.reviewed_at?'Last review '+jobWhen(j.reviewed_at,now)+' by '+short(j.reviewed_by||'?')
   +' ('+(j.review_verdict||'')+')'+(j.review_note?': '+j.review_note:''):'',
  j.wontfix_at?'Closed wontfix '+jobWhen(j.wontfix_at,now)+' by '+short(j.wontfix_by||'?'):'',
  ['in_progress','claimed','blocked'].includes(j.state)&&j.assignee
   ?'Claimed '+jt.claimed+' by '+short(j.assignee)+' · last progress '
    +(jt.lastProg?relAgo(jt.progAge):'none yet')+(jt.stale?' — STALE':''):'',
  leaseM!=null?'Lease: '+leaseM+'m left (heartbeat is liveness, not progress)':'',
  j.acceptance?'Acceptance: '+j.acceptance:'',
  j.external?('GitHub: '+j.external.repo+' '+(j.external.kind==='pr'?'PR':'#')+j.external.number+' '+j.external.state+(j.external.ci?' · CI '+j.external.ci:'')+(j.external.review?' · review '+j.external.review:'')+' · '+j.external.url):'',
  j.github_export?('GitHub export: '+j.github_export.state+' ('+(j.github_export.repo||'')+')'):'',
  (j.tags||[]).length?'Tags: '+j.tags.join(', '):''].filter(Boolean).join(String.fromCharCode(10,10));
 const open=jobsExpanded.has(String(j.id));
 return '<article class="job-row job-card'+(open?' expanded':'')+(jobsFilters.jobId===j.id?' exact':'')+'" tabindex=0 role=button aria-expanded="'+open+'" data-job-id="'+jobEsc(j.id)+'" data-state="'+jobEsc(j.state)+'">'
  +'<span class="job-prio p'+p+'" title="priority '+p+'/5">P'+p+'</span>'
  +'<h4 title="'+jobEsc(j.title)+'">'+jobEsc(j.title)+'</h4>'
  +'<span class="job-cell projectcell"><span class="job-project '+jobEsc(jobProject(j))+'" title="Project: '+jobEsc(jobProjectLabel(jobProject(j)))+(j.project_auto?' (auto-assigned)':'')+'">'+jobEsc(jobProjectLabel(jobProject(j)))+'</span></span>'
  +'<span class="job-cell who'+ownerCls+'"'+(ownerTitle?' title="'+jobEsc(ownerTitle)+'"':'')+'>'+jobEsc(owner)+'</span>'
  +'<span class="job-cell sourcecell" title="'+jobEsc(j.external?j.external.url:(j.source||'manual'))+'">'+(j.external&&researchHttpsUrl(j.external.url)?'<a class=job-gh href="'+jobEsc(researchHttpsUrl(j.external.url))+'" target=_blank rel=noopener onclick="event.stopPropagation()">GH '+(j.external.kind==='pr'?'PR ':'#')+jobEsc(j.external.number)+(j.external.ci&&j.external.ci!=='none'?' · CI '+jobEsc(j.external.ci):'')+'</a>':j.external?jobEsc('GH '+(j.external.kind==='pr'?'PR ':'#')+j.external.number):jobEsc(jobSourceLabel(j)))+'</span>'
  +'<span class="job-cell agecell" title="'+(jobImported(j)?'Imported into the board ':'Created ')+jobAge(j,now)+deps+'">'+jobEsc(cAge)+'</span>'
  +(wide===4?'':'<span class="job-cell claimedcell">'+jobEsc(cClaim)+'</span>')
  +'<span class="job-cell activitycell'+(wide===4?' wide4':wide===3?' wide3':wide?' wide':'')+(wide&&['done','wontfix'].includes(j.state)?' outcomecell':'')+'"><span class="job-activity'+(jt.stale?' stale':'')+'" title="'+jobEsc(cAct)+'">'+(j.state==='open'?(jobReadiness(j).ready?'<span class=job-ready>● </span>':'<span class=job-waiting>● </span>'):'')+(jobPartialDone(j)?'<span class=job-partial>⚠ </span>':'')+jobEsc(cAct)+'</span></span>'
  +(wide?'':'<span class="job-cell leasecell'+(tab!=='all'?' wide2':'')+(j.state==='done'?' outcomecell':'')+'" title="'+jobEsc(String(cLease).replace(/<[^>]*>/g,''))+'">'+(String(cLease).includes('<')?cLease:jobEsc(cLease))+'</span>')
  +(tab!=='all'?'':'<span class="job-cell statecell"><span class="job-state '+jobEsc(j.state)+(jobPartialDone(j)?' partial':'')+'"'+(jobPartialDone(j)?' title="Closed with a PARTIAL outcome \u2014 follow-up still owed"':'')+'>'+jobEsc(jobStateLabel(j.state))+(jobPartialDone(j)?' \u00b7 PARTIAL':'')+'</span></span>')
  +(detail?'<div class=job-detail>'+jobEsc(detail)+'</div>':'')+'</article>';}
let jobsFeedCache=[];
const FEED_LABELS={upload_received:'upload received',upload_failed:'upload FAILED',already_reviewed:'already reviewed',candidate_pending:'candidate',hal_edited:'agent edited',hal_approved:'agent approved',hal_rejected:'agent rejected/merged',hal_created:'agent created',review_claimed:'review claimed'};
let jobsFeedOpen=false;
function feedTime(at){const d=new Date(at||0);return isNaN(d)?'':d.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit',second:'2-digit'});}
function renderJobsFeed(feed,tab){feed=feed||[];
 const evs=feed.slice(-120);
 const last=[...feed].reverse().find(e=>e.progress&&e.progress.total);
 const prog=last?('Agent review progress '+Math.min(last.progress.done,last.progress.total)+'/'+last.progress.total+(last.filename?' · '+last.filename:'')):'waiting for an upload';
 const rows=evs.length?evs.map(e=>{
  const bits=[];
  if(e.title)bits.push('<span class=ft title="'+jobEsc(e.title)+'">'+jobEsc(e.title)+'</span>');
  if(e.priority)bits.push('<span class="job-prio p'+Math.min(5,Math.max(1,e.priority|0))+'">P'+e.priority+'</span>');
  if(e.project)bits.push('<span class=fn>'+jobEsc(jobProjectLabel(e.project))+'</span>');
  if(e.filename&&!e.title)bits.push('<span class=ft>'+jobEsc(e.filename)+'</span>');
  if(e.candidates!=null&&e.kind==='upload_received')bits.push('<span class=fn>'+e.candidates+' candidates, '+(e.pending_review??0)+' pending agent review, '+(e.dupes_skipped??0)+' dupes</span>');
  if(e.note)bits.push('<span class=fn>'+jobEsc(e.note)+'</span>');
  if(e.progress&&e.progress.total)bits.push('<span class=fn>'+Math.min(e.progress.done,e.progress.total)+'/'+e.progress.total+'</span>');
  return '<div class=feed-ev data-feed-id="'+jobEsc(e.id||'')+'"><time>'+feedTime(e.at)+'</time><span class="feed-kind '+jobEsc(e.kind||'')+'">'+jobEsc(FEED_LABELS[e.kind]||e.kind||'event')+'</span>'+bits.join(' ')+'</div>';}).join('')
  :'<p class=feed-empty>No upload activity yet. Upload a PDF/MD/TXT and watch the agents work through it here, job by job.</p>';
 const openFeed=jobsFeedOpen||tab==='pending_review';
 return '<details class=jobs-feed'+(openFeed?' open':'')+' aria-label="Agent upload review live feed"><summary class=jobs-feed-head id=jobs-feed-toggle><span>Agent review live feed</span><span class=live>● LIVE</span><span class=prog>'+jobEsc(prog)+'</span><span class=chev>'+(openFeed?'▾ hide':'▸ show')+'</span></summary><div class=jobs-feed-list id=jobs-feed-list>'+rows+'</div></details>';}
function renderForge(){const f=typeof forgeCache!=='undefined'?forgeCache:null;if(!f)return '';
 if(f.ok===false)return '<details class=jobs-feed aria-label="Forge-lite"><summary class=jobs-feed-head><span>Forge-lite</span><span class=prog>not live yet</span></summary></details>';
 const rows=(f.entries||[]).map(e=>'<div class=feed-ev><span class=feed-kind>'+jobEsc(e.state)+'</span><span class=ft title="'+jobEsc(e.job_id)+'">'+jobEsc(e.branch)+'</span><span class=fn>'+jobEsc(e.agent)+' · scope '+jobEsc((e.scopes||[]).join(', '))+' · base '+jobEsc(String(e.base_sha||'').slice(0,7))+' → '+jobEsc(String(e.head_sha||'').slice(0,7))+'</span>'+(e.reviews&&e.reviews.length?'<span class=fn>review: '+jobEsc(e.reviews.map(r=>r.reviewer+' '+r.verdict).join(', '))+'</span>':'')+'</div>').join('');
 return '<details class=jobs-feed'+((typeof forgeOpen!=='undefined'&&forgeOpen)?' open':'')+' aria-label="Forge-lite branches"><summary class=jobs-feed-head id=forge-toggle><span>Forge-lite</span><span class=live>● branch per task</span><span class=prog>main '+jobEsc(String(f.main_sha||'').slice(0,7))+' · '+(f.entries||[]).length+' branches · '+(f.landed||[]).length+' landed · queue '+(f.queue||[]).length+'</span><span class=chev>'+(forgeOpen?'▾ hide':'▸ show')+'</span></summary><div class=jobs-feed-list>'+(rows||'<p class=feed-empty>No branches yet. Claim a job with declared scopes to create one.</p>')+'<div class=feed-ev><button type=button class=forge-btn data-forge-open=1>Open Forge page</button></div></div></details>';}

// --- forge page helpers (test extracts this block) ---
// Plain states only (Operator 13:20): raw forge states are mechanism,
// the page says what is happening and what blocks it next.
const FORGE_STALE_MS=7*24*3600e3;
function forgeIsStale(e,now){now=now||Date.now();
 return !!e&&['claimed','conflict'].includes(e.state)
  &&now-(Number(e.updated_at)||Number(e.created_at)||now)>FORGE_STALE_MS;}
function forgeQueuePos(e,queue){const i=(queue||[]).indexOf(e&&e.job_id);
 return i<0?0:i+1;}
function forgePlainState(e,queue,now){
 if(!e)return{label:'Unknown',blocked:'No forge entry.'};
 const pos=forgeQueuePos(e,queue);
 if(e.state==='expired')return{label:'Expired — reassign',blocked:'Diff deadline passed with no files submitted. Empty branch released; job is open for another agent to claim.'};
 if(e.overdue&&e.state==='claimed')return{label:e.is_empty?'Overdue — no diff':'Overdue — unsubmitted',blocked:(e.is_empty?'No diff by the deadline; sweep expires the empty branch and reopens the job.':'Commits exist but are unsubmitted past the diff deadline; work is preserved, submit or release.')};
 if(e.overdue&&e.state==='review')return{label:'Agent review overdue'+(e.assigned_reviewer?': @'+e.assigned_reviewer:''),blocked:'Agent review deadline passed'+(e.assigned_reviewer?'; assigned to @'+e.assigned_reviewer:'; assigning an agent reviewer')+'. Nothing for Operator — agents review and land.'};
 if(e.overdue&&['approved','queued'].includes(e.state))return{label:'Land overdue',blocked:'Approved past the land deadline. Auto-land attempted/escalated; land it or name the blocker.'};
 if(forgeIsStale(e,now))return{label:'Stale',blocked:'No forge update for over 7 days. Owner should resume, release, or clean up the worktree.'};
 switch(e.state){
  case 'claimed':return{label:'Working',blocked:'Waiting for '+(e.agent||'the owner')+' to commit in scope and submit for review.'};
  case 'review':return{label:e.assigned_reviewer?'Agent review: @'+e.assigned_reviewer:'Agent review: assigning',blocked:(e.assigned_reviewer?'@'+e.assigned_reviewer+' reviews this branch (non-author). ':'An agent reviewer is being assigned. ')+'Nothing for Operator — agents review and land.'};
  case 'approved':return{label:'Approved — agents landing',blocked:'Agents land it mechanically. Nothing for Operator — only the landing bot writes main.'};
  case 'queued':return{label:'In landing queue',blocked:pos?'Position '+pos+' — waiting for the landing ahead of it.':'Waiting for the landing ahead of it.'};
  case 'conflict':return{label:'Conflict',blocked:'Merge conflict refused. Owner must rebase onto main, resubmit, and get re-reviewed.'};
  case 'landed':return{label:'Landed',blocked:'On main'+(e.landed_sha?' at '+String(e.landed_sha).slice(0,7):'')+'. Worktree can be cleaned up.'};
  case 'released':return{label:'Released',blocked:'Branch claim released without landing.'};
  default:return{label:String(e.state||'Unknown'),blocked:''};}}
function forgeCanReview(e,who){return !!e&&e.state==='review'&&!!who&&who!=='Operator'&&e.agent!==who;}
function forgeMatches(e,filter,queue,now){
 if(!e)return false;
 if(filter==='working')return e.state==='claimed'&&!forgeIsStale(e,now);
 if(filter==='review')return e.state==='review';
 if(filter==='queue')return ['approved','queued'].includes(e.state);
 if(filter==='conflict')return e.state==='conflict';
 if(filter==='landed')return e.state==='landed';
 if(filter==='cleanup')return forgeIsStale(e,now)||['landed','released','expired'].includes(e.state);
 return true;}
// --- end forge page helpers ---
function forgeJob(e){const jobs=(jobsCache&&jobsCache.jobs)||[];
 return jobs.find(j=>j.id===e.job_id)||null;}
function forgeTitle(e){const j=forgeJob(e);
 return (j&&j.title)||e.title||e.job_id;}
function forgeWhen(at,now){return at?relAgo((now||Date.now())-Number(at)):'—';}
function forgeDiffHtml(diff){
 if(!diff)return '<p class=forge-note>Loading diff…</p>';
 if(diff.ok===false)return '<p class=forge-note forge-error>Diff unavailable: '+jobEsc(diff.error||'unknown error')+'</p>';
 const patch=String(diff.patch||'');
 if(!patch)return '<p class=forge-note>No diff against base yet. Head is still at base, or the branch was cleaned up after landing.</p>';
 const lines=patch.split('\\n').slice(0,1200).map(line=>{
  const cls=line.startsWith('diff --git')?'file':line.startsWith('@@')?'hunk'
   :line.startsWith('+')&&!line.startsWith('+++')?'add'
   :line.startsWith('-')&&!line.startsWith('---')?'del':'';
  return '<div class="'+cls+'">'+jobEsc(line||' ')+'</div>';}).join('');
 return '<div class=forge-diff aria-label="Branch diff">'+lines+'</div>'
  +(diff.patch_truncated||patch.split('\\n').length>1200
   ?'<p class=forge-note>Diff truncated for display.</p>':'');}
function renderForgePage(f,filter,sel,diff,now,msg,query){
 now=now||Date.now();filter=filter||'all';query=String(query||'').toLowerCase();
 if(!f)return '<p class=forge-empty>loading…</p>';
 if(f.ok===false)return [404,501].includes(f.relay_status)
  ?'<p class=forge-empty>Forge is not live on the relay yet (relay '+jobEsc(f.relay_status)+').</p>'
  :'<p class=forge-empty>Relay unreachable — retrying. Branches will reappear when it is back.</p>';
 const entries=(f.entries||[]).slice().sort((a,b)=>{
  const rank=e=>e.state==='review'?0:e.state==='conflict'?1:
   ['approved','queued'].includes(e.state)?2:e.state==='claimed'?3:
   e.state==='landed'?4:5;
  return rank(a)-rank(b)||(Number(b.updated_at||b.created_at)||0)
   -(Number(a.updated_at||a.created_at)||0);});
 const queue=f.queue||[],landed=f.landed||[];
 const counts={all:entries.length,
  working:entries.filter(e=>forgeMatches(e,'working',queue,now)).length,
  review:entries.filter(e=>forgeMatches(e,'review',queue,now)).length,
  queue:entries.filter(e=>forgeMatches(e,'queue',queue,now)).length,
  conflict:entries.filter(e=>forgeMatches(e,'conflict',queue,now)).length,
  landed:entries.filter(e=>forgeMatches(e,'landed',queue,now)).length,
  cleanup:entries.filter(e=>forgeMatches(e,'cleanup',queue,now)).length};
 const shown=entries.filter(e=>forgeMatches(e,filter,queue,now)
  &&(!query||(forgeTitle(e)+' '+e.branch+' '+e.agent+' '+e.job_id)
   .toLowerCase().includes(query)));
 const selected=shown.find(e=>e.job_id===sel)||shown[0]||null;
 const tabs=[['all','All branches'],['working','Working'],['review','Agent review'],
  ['queue','Landing queue'],['conflict','Conflict tray'],['landed','Landed'],
  ['cleanup','Cleanup / stale']].map(([k,label])=>
  '<button type=button class="forge-tab'+(filter===k?' active':'')
  +'" data-forge-filter="'+k+'">'+label+'<span class=n>'+counts[k]+'</span></button>').join('');
 const queueLine=queue.length?queue.map((id,i)=>{
   const e=entries.find(x=>x.job_id===id);
   return (i+1)+'. '+jobEsc(e?forgeTitle(e):id);}).join(' · ')
  :'empty — nothing waiting to land';
 const fs2=f.summary||null;
 const mainline='<div class=forge-mainline><span><b>main</b> <span class=forge-sha>'
  +jobEsc(String(f.main_sha||'').slice(0,12))+'</span></span>'
  +(fs2?'<span>'+fs2.claimed+' claimed · '+fs2.empty+' empty · '
   +fs2.overdue+' overdue · '+fs2.review+' review · '+fs2.approved
   +' approved · '+fs2.landed+' landed · '+fs2.released+' released · '
   +fs2.expired+' expired · '+fs2.files_submitted+' files submitted'
   +(fs2.review?' · agent review '+fs2.review_assigned+' assigned / '
     +fs2.review_unassigned+' unassigned':'')
   +' · Nothing for Operator — agents review and land'
   +(fs2.oldest_empty_age_ms?' · oldest empty '
     +Math.round(fs2.oldest_empty_age_ms/60000)+'m ('
     +jobEsc(fs2.oldest_empty_agent||'?')+')':'')+'</span>'
   +(Object.keys(fs2.landed_by_agent||{}).length?'<span>landed by '
     +jobEsc(Object.entries(fs2.landed_by_agent)
       .map(([a,n])=>a+' '+n).join(', '))+'</span>':'')
   +(Object.keys(fs2.empty_by_agent||{}).length?'<span>empty by '
     +jobEsc(Object.entries(fs2.empty_by_agent)
       .map(([a,n])=>a+' '+n).join(', '))+'</span>':'')
  :'<span>'+entries.length+' branches · '+counts.working+' working · '
   +counts.review+' in agent review · '+counts.conflict+' conflict · '
   +landed.length+' landed</span>')
  +(()=>{const js=(typeof jobsCache!=='undefined'&&jobsCache&&jobsCache.jobs)||[];
    const active=js.filter(j=>['claimed','in_progress','review'].includes(j.state));
    const branched=new Set(entries.map(e=>e.job_id));
    const bare=active.filter(j=>!branched.has(j.id)).length;
    return js.length?'<span><b>Jobs:</b> '+active.length+' active'
     +(bare?' · '+bare+' without a branch yet':'')+'</span>':'';})()
  +'<span><b>Landing queue:</b> '+queueLine+'</span>'
  +(f.require_signed?'<span>Signed commits required</span>':'')+'</div>';
 const list=shown.length?shown.map(e=>{
   const st=forgePlainState(e,queue,now),pos=forgeQueuePos(e,queue);
   const cls=e.overdue?'overdue':forgeIsStale(e,now)?'stale':e.state;
   return '<button type=button class="forge-card'+(selected&&e.job_id===selected.job_id?' sel':'')
    +'" data-forge-job="'+jobEsc(e.job_id)+'">'
    +'<span class="forge-state '+jobEsc(cls)+'">'+jobEsc(st.label)
    +(pos?' · #'+pos:'')+'</span>'
    +'<h4>'+jobEsc(forgeTitle(e))+'</h4>'
    +'<div class=forge-branch>'+jobEsc(e.branch)+'</div>'
    +'<div class=forge-meta>'+jobEsc(e.agent||'?')+' · base '
    +jobEsc(String(e.base_sha||'').slice(0,7))+' → head '
    +jobEsc(String(e.head_sha||'').slice(0,7))+' · updated '
    +jobEsc(forgeWhen(e.updated_at||e.created_at,now))+'</div>'
    +'<div class=forge-meta>Scope: '+jobEsc((e.scopes||[]).join(', ')||'—')+'</div>'
    +((e.diff_deadline||e.review_deadline||e.land_deadline)
      ?'<div class=forge-meta>'+(e.is_empty?'empty · ':'')
       +(e.overdue?'OVERDUE '+jobEsc(e.overdue_kind||'')+' · ':'')
       +jobEsc(e.state==='review'?'review due '
          +forgeWhen(e.review_deadline,now)
         :['approved','queued'].includes(e.state)?'land due '
          +forgeWhen(e.land_deadline,now)
         :'diff due '+forgeWhen(e.diff_deadline,now))
       +(e.assigned_reviewer?' · Agent review: @'+jobEsc(e.assigned_reviewer):e.state==='review'?' · Agent review: assigning':'')
       +'</div>':'')
    +'</button>';}).join('')
  :'<p class=forge-empty>No branches here. '
   +(filter==='all'?'Claim a code job with declared scopes to create the first branch.':'Try another tab.')+'</p>';
 let detail='<p class=forge-empty>Pick a branch.</p>';
 if(selected){
  const e=selected,st=forgePlainState(e,queue,now),pos=forgeQueuePos(e,queue);
  const job=forgeJob(e),canReview=forgeCanReview(e,'Operator');
  const reviews=(e.reviews||[]).map(r=>'<li>'+jobEsc(r.reviewer)+' '
   +jobEsc(r.verdict==='approve'?'approved':'requested changes')+' '
   +jobEsc(forgeWhen(r.at,now))+(r.note?': '+jobEsc(r.note):'')+'</li>').join('');
  const history=(e.history||[]).slice().reverse().map(h=>{
   const label={claimed:'Claimed',submitted:'Submitted for review',
    review_approve:'Approved',review_changes:'Changes requested',
    landed:'Landed on main',conflict:'Merge conflict refused',
    tests_failed:'Merged-tree tests failed',cleanup:'Worktree cleanup',
    expired:'Expired — diff deadline, no diff',
    overdue_escalated:'Deadline overdue (escalated)',
    review_overdue_rotated:'Review overdue — reviewer rotated',
    rebased_onto_main:'Rebased onto main',
    rebased_onto_canonical_main:'Rebased onto canonical main',
    push_patch:'Commit pushed'}[h.event]||h.event;
   return '<li>'+jobEsc(label)+' · '+jobEsc(forgeWhen(h.at,now))
    +(h.by?' by '+jobEsc(h.by):'')+(h.sha?' · '+jobEsc(String(h.sha).slice(0,7)):'')
    +(h.note?' — '+jobEsc(h.note):'')+'</li>';}).join('');
  const landedHist=landed.slice().reverse().map(x=>{
   const le=entries.find(en=>en.job_id===x.job_id);
   return '<li>'+jobEsc(le?forgeTitle(le):x.job_id)+' · <span class=forge-sha>'
    +jobEsc(String(x.sha||'').slice(0,12))+'</span> · '+jobEsc(forgeWhen(x.at,now))+'</li>';}).join('');
  const actions=[];
  if(e.state==='review')
   actions.push('<span class=forge-note>Agent review: '
    +(e.assigned_reviewer?'@'+jobEsc(e.assigned_reviewer):'assigning')
    +' — Nothing for Operator, agents review and land.</span>');
  if(['approved','queued'].includes(e.state))
   actions.push('<span class=forge-note>Approved — agents landing it. '
    +'Nothing for Operator. One at a time; conflict or merged-tree test '
    +'failure leaves main untouched.</span>');
  if(['landed','released','conflict'].includes(e.state)||forgeIsStale(e,now))
   actions.push('<span class=forge-note>Agents handle cleanup/rebase. Nothing for Operator.</span>');
  if(job)actions.push('<button type=button class=forge-btn data-forge-open-job="'+jobEsc(e.job_id)+'">Open job</button>');
  detail='<span class="forge-state '+jobEsc(forgeIsStale(e,now)?'stale':e.state)+'">'
   +jobEsc(st.label)+(pos?' · queue #'+pos:'')+'</span>'
   +'<h3>'+jobEsc(forgeTitle(e))+'</h3>'
   +'<div class=forge-branch>'+jobEsc(e.branch)+'</div>'
   +'<p class=forge-note>'+jobEsc(st.blocked)+'</p>'
   +(msg?'<p class=forge-note '+(msg.startsWith('Failed')?'forge-error':'forge-ok')+'">'+jobEsc(msg)+'</p>':'')
   +'<dl class=forge-kv>'
   +'<dt>Owner</dt><dd>'+jobEsc(e.agent||'?')+'</dd>'
   +'<dt>Job</dt><dd>'+jobEsc(e.job_id)+(job?' · '+jobEsc(jobStateLabel(job.state)):'')+'</dd>'
   +'<dt>Scope</dt><dd>'+jobEsc((e.scopes||[]).join(', ')||'—')+'</dd>'
   +'<dt>Base → head</dt><dd><span class=forge-sha>'+jobEsc(String(e.base_sha||'').slice(0,12))
   +'</span> → <span class=forge-sha>'+jobEsc(String(e.head_sha||'').slice(0,12))+'</span>'
   +(e.landed_sha?' · landed <span class=forge-sha>'+jobEsc(String(e.landed_sha).slice(0,12))+'</span>':'')+'</dd>'
   +'<dt>Epoch</dt><dd>'+jobEsc(e.epoch??'—')+'</dd>'
   +(e.diff_deadline?'<dt>Diff deadline</dt><dd>'+jobEsc(new Date(e.diff_deadline).toLocaleString())+(e.is_empty?' · empty (no files)':'')+'</dd>':'')
   +(e.review_deadline?'<dt>Review deadline</dt><dd>'+jobEsc(new Date(e.review_deadline).toLocaleString())+(e.assigned_reviewer?' · Agent review: @'+jobEsc(e.assigned_reviewer):e.state==='review'?' · Agent review: assigning':'')+'</dd>':'')
   +(e.land_deadline?'<dt>Land deadline</dt><dd>'+jobEsc(new Date(e.land_deadline).toLocaleString())+'</dd>':'')
   +(e.state==='expired'?'<dt>Expired</dt><dd>'+jobEsc(e.expiry_reason||'diff deadline')+' · reassign-ready</dd>':'')
   +'<dt>Updated</dt><dd>'+jobEsc(forgeWhen(e.updated_at||e.created_at,now))+'</dd>'
   +(e.worktree_path?'<dt>Worktree</dt><dd>'+jobEsc(e.worktree_path)+'</dd>':'')
   +'</dl>'
   +(actions.length?'<div class=forge-actions>'+actions.join('')+'</div>':'')
   +'<h4 class=forge-section>Files changed</h4>'
   +((diff&&diff.files&&diff.files.length)
     ?'<ul class=forge-files>'+diff.files.map(x=>'<li>'+jobEsc(x)+'</li>').join('')+'</ul>'
     :(e.files&&e.files.length?'<ul class=forge-files>'+e.files.map(x=>'<li>'+jobEsc(x)+'</li>').join('')+'</ul>'
     :'<p class=forge-note>None submitted yet.</p>'))
   +(diff&&diff.stat?'<p class=forge-note>'+jobEsc(diff.stat)+'</p>':'')
   +'<h4 class=forge-section>Diff</h4>'+forgeDiffHtml(diff)
   +'<h4 class=forge-section>Reviews</h4>'
   +(reviews?'<ul class=forge-history>'+reviews+'</ul>':'<p class=forge-note>No review yet.</p>')
   +'<h4 class=forge-section>History</h4>'
   +(history?'<ul class=forge-history>'+history+'</ul>':'<p class=forge-note>No history recorded.</p>')
   +'<h4 class=forge-section>Landed history</h4>'
   +(landedHist?'<ul class=forge-history>'+landedHist+'</ul>':'<p class=forge-note>Nothing landed yet.</p>');}
 return mainline+'<nav class=forge-tabs aria-label="Forge states">'+tabs
  +'<input type=search id=forge-search aria-label="Search forge branches" placeholder="Search branches…" value="'
  +jobEsc(query)+'" style="margin-left:auto;background:#17181c;color:#e6e7ea;border:1px solid #33363f;border-radius:9px;padding:7px 11px"></nav>'
  +'<div class=forge-grid><div class=forge-list tabindex=0 aria-label="Forge branches">'+list
  +'</div><div class=forge-detail tabindex=0 aria-label="Forge branch detail">'+detail+'</div></div>';}
function paintForge(){const body=document.getElementById('forge-body');if(!body)return;
 const entries=(forgeCache&&forgeCache.entries)||[];
 if(!forgeSel||!entries.some(e=>e.job_id===forgeSel)){
  const first=entries.find(e=>e.state==='review')
   ||entries.find(e=>e.state==='conflict')
   ||entries.find(e=>['approved','queued'].includes(e.state))
   ||entries.find(e=>e.state==='claimed')
   ||entries.find(e=>e.state==='landed')||entries[entries.length-1];
  forgeSel=first?first.job_id:'';}
 const sum=document.getElementById('forge-summary');
 if(sum)sum.textContent=''; // D7: mainline box is the one summary
 const listEl=body.querySelector('.forge-list'),detailEl=body.querySelector('.forge-detail');
 const keepList=listEl?listEl.scrollTop:0,keepDetail=detailEl?detailEl.scrollTop:0;
 body.innerHTML=renderForgePage(forgeCache,forgeFilter,forgeSel,
  forgeDiffFor===forgeSel?forgeDiff:null,Date.now(),forgeMsg,forgeQuery);
 const nl=body.querySelector('.forge-list'),nd=body.querySelector('.forge-detail');
 if(nl)nl.scrollTop=keepList;if(nd)nd.scrollTop=keepDetail;
 body.querySelectorAll('[data-forge-filter]').forEach(b=>b.onclick=()=>{
  forgeFilter=b.dataset.forgeFilter;forgeMsg='';paintForge();});
 body.querySelectorAll('[data-forge-job]').forEach(b=>b.onclick=()=>{
  forgeSel=b.dataset.forgeJob;forgeMsg='';paintForge();});
 const search=body.querySelector('#forge-search');
 if(search)search.oninput=()=>{forgeQuery=search.value;const pos=search.selectionStart;
  paintForge();const n=document.getElementById('forge-search');
  if(n){n.focus();try{n.setSelectionRange(pos,pos);}catch(e){}}};
 body.querySelectorAll('[data-forge-action]').forEach(b=>b.onclick=()=>forgeAction(b.dataset.forgeAction));
 const oj=body.querySelector('[data-forge-open-job]');
 if(oj)oj.onclick=()=>openLedgerJob(oj.dataset.forgeOpenJob);
 if(forgeSel&&forgeDiffFor!==forgeSel)void fetchForgeDiff(forgeSel);}
async function fetchForgeDiff(jobId){forgeDiffFor=jobId;forgeDiff=null;
 try{forgeDiff=await(await fetch('/api/forge/diff?job='+encodeURIComponent(jobId),
  {cache:'no-store'})).json();}
 catch(e){forgeDiff={ok:false,error:String(e&&e.message||e)};}
 if(target==='forge'&&forgeSel===jobId)paintForge();}
async function forgeAction(action){if(forgeBusy||!forgeSel)return;
 const noteEl=document.getElementById('forge-review-note');
 const note=noteEl?noteEl.value.trim():'';
 if(action==='changes'&&!note){forgeMsg='Failed: changes verdict needs a note.';paintForge();return;}
 forgeBusy=true;forgeMsg='Working…';paintForge();
 try{const r=await fetch('/api/forge/'+action,{method:'POST',
   headers:{'content-type':'application/json'},
   body:JSON.stringify({job_id:forgeSel,note})});
  const d=await r.json().catch(()=>({ok:false,error:'bad response'}));
  forgeMsg=d.ok?(action==='approve'?'Approved. Ready for the landing queue.'
    :action==='changes'?'Changes requested. Branch is back with its owner.'
    :action==='land'?(d.queued?'Queued for landing.':'Landed on main.')
    :'Worktree cleaned up'+(d.exported?' (dirty work exported first).':'.'))
   :'Failed: '+(d.error||('relay '+r.status));
 }catch(e){forgeMsg='Failed: '+String(e&&e.message||e);}
 forgeBusy=false;forgeDiffFor='';await refreshForgePage(true);}
async function refreshForgePage(force){if(forgeRefreshing)return;forgeRefreshing=true;
 try{forgeCache=await(await fetch('/api/forge',{cache:'no-store'})).json();}
 catch(e){forgeCache={ok:false,error:String(e&&e.message||e)};}
 // Paint Forge before the (large) jobs join: board payload must
 // never strand the page on loading (settled-proof catch 13:31).
 if(target==='forge')paintForge();
 try{const j=await(await fetch('/api/jobs',{cache:'no-store'})).json();
  if(j&&Array.isArray(j.jobs))jobsCache=j;}catch(e){}
 forgeRefreshing=false;
 if(target==='forge')paintForge();}
if(typeof document!=='undefined')setInterval(()=>{if(target==='forge')refreshForgePage(false);},10000);
if(typeof document!=='undefined')document.addEventListener('keydown',e=>{
 if(target!=='forge')return;
 const tag=document.activeElement&&document.activeElement.tagName;
 if(e.key==='Escape'&&tag!=='INPUT'&&tag!=='TEXTAREA')goTo('chat');});


// --- Research page (Operator 2026-12-25 16:28 PST) ---
// Composer: question/mission + intent + target + depth/seats +
// action toggle -> plan preview (pure decomposition) -> approve &
// launch (relay writes plan, creates board jobs, announces team).
// Detail: seats live progress, packets/claims, synthesis, dissent,
// action decisions + verification. Polls while open; composer form
// state lives outside the DOM so repaints never eat typing.
// Packet source_url is agent-controlled: esc stops attribute
// breakout, not a javascript: href. https-only parsed links.
function researchHttpsUrl(raw){try{const u=new URL(String(raw??'').trim());
 if(u.protocol!=='https:'||!u.hostname||u.username||u.password)return '';
 return u.href;}catch{return '';}}
function researchSourceHtml(c){const url=researchHttpsUrl(c.source_url);
 const title=jobEsc(c.source_title||url||'source');
 return url?'<a href="'+jobEsc(url)+'" target=_blank rel=noopener>'+title+'</a>':title;}
function researchMdHtml(md){
 return '<div class=research-md>'+jobEsc(md||'')
  .replace(/^# (.*)$/gm,'<b style="color:#fff;font-size:16px">$1</b>')
  .replace(/^## (.*)$/gm,'<b style="color:#fff">$1</b>')
  .replace(/\\*\\*([^*]+)\\*\\*/g,'<b>$1</b>')
  .replace(/(https:\\\/\\\/[^\\s)]+)/g,'<a href="$1" target=_blank rel=noopener>$1</a>')
  +'</div>';}
function researchSeatHtml(seat,preview){
 const claims=(seat.packet&&seat.packet.claims)||[];
 return '<div class="research-seat'+(seat.role==='dissent'?' dissent':'')+'">'
  +'<h5>'+jobEsc(seat.agent)+' · '+jobEsc(seat.seat_id)
  +' <span class="research-stage '+(seat.status==='packet-in'?'action':'launched')+'">'
  +(preview?'seat':seat.status==='packet-in'?'packet in':seat.status==='invalid'?'invalid packet':'waiting')+'</span></h5>'
  +((seat.errors||[]).length?'<div class="research-meta research-error">'+seat.errors.map(jobEsc).join('; ')+'</div>':'')
  +'<div class=research-meta>'+jobEsc(seat.subquestion)+'</div>'
  +'<div class=research-meta>'+jobEsc(seat.role)+' · '+jobEsc(seat.priority)
  +' · depth '+jobEsc(seat.depth)+' · round '+jobEsc(seat.round)
  +(seat.source_strategy?' · sources: '+jobEsc(seat.source_strategy):'')
  +(seat.subagents!=null?' · '+seat.subagents+' subagents':'')+'</div>'
  +claims.map(c=>'<div class=research-claim><b>'+jobEsc(c.claim)+'</b> ['
    +jobEsc(c.kind)+', '+jobEsc(c.confidence)+'] — '
    +researchSourceHtml(c)+', '+jobEsc(c.source_date)
    +'<br><span class=research-meta>Applies: '+jobEsc(c.applicability)+'</span></div>').join('')
  +((seat.recommendations||[]).length
    ?'<div class=research-meta style="margin-top:6px">Recommendations:<br>'
      +seat.recommendations.map(r=>'• '+jobEsc(r)).join('<br>')+'</div>':'')
  +'</div>';}
function researchComposerHtml(){
 const f=researchForm;
 const sel=(id,label,opts,val)=>'<label>'+label+' <select id='+id+'>'
  +opts.map(([v,l])=>'<option value="'+v+'"'+(String(val)===v?' selected':'')+'>'+l+'</option>').join('')
  +'</select></label>';
 let preview='';
 if(researchPreview&&researchPreview.plan){
  const pl=researchPreview.plan;
  preview='<h4 class=research-section>Plan preview — approve to launch</h4>'
   +'<div class=research-meta>'+jobEsc(pl.type)+' · '+(pl.seats||[]).length
   +' seats · intent '+jobEsc(pl.intent&&pl.intent.intent)
   +(pl.intent&&pl.intent.action_required?' · action required after synthesis':' · synthesis is the deliverable')
   +' · dissent seat mandatory · warm workers hand off to main, main spawns subagents</div>'
   +(researchPreview.seats||[]).map(x=>researchSeatHtml(x,true)).join('')
   +'<div class=research-row><button class="research-btn primary" id=research-launch '
   +(researchBusy?'disabled':'')+'>Approve &amp; launch swarm</button>'
   +'<button class=research-btn id=research-discard>Discard preview</button></div>';}
 return '<section class=research-composer aria-label="New research mission">'
  +'<h3>New research mission</h3>'
  +'<textarea id=research-q placeholder="Question or mission — e.g. Why are replies late and what fixes it? Or: research Roman concrete durability" aria-label="Research question or mission">'
  +jobEsc(f.question)+'</textarea>'
  +'<div class=research-row>'
  +sel('research-intent','Intent',[['','auto-detect'],['pure-research','pure research'],['codebase','codebase'],['bug-hunt','bug hunt'],['decision-act','decision → act'],['ops','ops']],f.intent)
  +'<label>Target <input type=text id=research-target placeholder="repo / area / subject" value="'+jobEsc(f.target)+'"></label>'
  +sel('research-depth','Depth',[['','auto'],['1','1 shallow'],['2','2 standard'],['3','3 deep']],f.depth)
  +sel('research-seats','Seats',[['','auto'],['3','3'],['5','5'],['8','8'],['12','12'],['16','16']],f.seats)
  +'<label><input type=checkbox id=research-action'+(f.action?' checked':'')+'> Act on results after synthesis</label>'
  +'<span class=research-msg id=research-action-note>'
  +(f.intent==='decision-act'?'decision intent: action follows synthesis'
    :f.intent==='pure-research'?'pure research: synthesis is the deliverable'
    :'auto-detect: action only if the mission asks for it')+'</span>'
  +'<button class=research-btn id=research-preview '+(researchBusy?'disabled':'')+'>Decompose &amp; preview plan</button>'
  +(researchMsg?'<span class="research-msg'+(researchMsg.startsWith('Failed')?' research-error':' research-ok')+'">'+jobEsc(researchMsg)+'</span>':'')
  +'</div>'+preview+'</section>';}
function researchDetailHtml(plan){
 if(!plan)return '<p class=research-empty>No research plans yet. Compose a mission above — the team decomposes it, fans out with subagents, synthesises with dissent, then acts if you asked for action.</p>';
 const decisions=(plan.action&&plan.action.decisions)||[];
 return '<span class="research-stage '+jobEsc(plan.stage)+'">'+jobEsc(plan.stage)+'</span>'
  +'<h3>'+jobEsc(plan.question)+'</h3>'
  +'<div class=research-meta>'+jobEsc(plan.id)+' · '+jobEsc(plan.type)
  +' · intent '+jobEsc(plan.intent&&plan.intent.intent||'pure-research')
  +(plan.intent&&plan.intent.action_required?' · action required':'')
  +' · '+plan.packets_in+'/'+plan.seats_total+' packets · '+plan.claims
  +' sourced claims · '+plan.domains+' domains'
  +(plan.deadline?' · deadline '+jobEsc(String(plan.deadline).slice(0,16).replace('T',' ')):'')+'</div>'
  +'<div class=research-progress><i style="width:'
  +(plan.seats_total?Math.min(100,Math.round(100*plan.packets_in/plan.seats_total)):0)
  +'%"></i></div>'
  +(plan.shapes?'<div class=research-meta>Seated agents: claim your seat job, then submit a validated packet — '+jobEsc(plan.shapes.submit_packet)+'</div>':'')
  +'<h4 class=research-section>Seats — live progress</h4>'
  +'<div class=research-seats>'
  +(plan.seats||[]).map(x=>researchSeatHtml(x)).join('')+'</div>'
  +'<h4 class=research-section>Dissent</h4>'
  +(plan.dissent?'<div class=research-meta>'+jobEsc(plan.dissent.agent)
    +' · '+jobEsc(plan.dissent.status)
    +((plan.dissent.recommendations||[]).length?'<br>'
      +plan.dissent.recommendations.map(r=>'• '+jobEsc(r)).join('<br>'):'')
    +'</div>':'<p class=research-meta>No dissent seat recorded.</p>')
  +'<h4 class=research-section>Synthesis</h4>'
  +(plan.synthesis?researchMdHtml(plan.synthesis)
    :'<p class=research-meta>Not yet — synthesis is refused until core seats, dissent and source diversity land (or round budget ends with gaps named).</p>')
  +'<h4 class=research-section>Action &amp; verification</h4>'
  +(plan.action
    ?(decisions.length?decisions.map(d=>'<div class=research-seat><h5>'
      +jobEsc(d.status||'decision')+' — '+jobEsc(d.title||'')+'</h5>'
      +'<div class=research-meta>'+jobEsc(d.detail||'')+'</div>'
      +(d.verification?'<div class=research-meta>Verify: '+jobEsc(d.verification)+'</div>':'')
      +(d.kill_criteria?'<div class=research-meta>Kill criteria: '+jobEsc(d.kill_criteria)+'</div>':'')
      +(d.dissent_response?'<div class=research-meta>Dissent response: '+jobEsc(d.dissent_response)+'</div>':'')
      +'</div>').join('')
      :'<p class=research-meta>Action phase open; no decisions recorded yet.</p>')
      +(plan.action.markdown?researchMdHtml(plan.action.markdown):'')
    :'<p class=research-meta>'+(plan.intent&&plan.intent.action_required
      ?'Action required after synthesis: recommendations become owned board/Forge jobs with verification and kill criteria.'
      :'Pure research: synthesis is the deliverable.')+'</p>');}
function paintResearch(){const body=document.getElementById('research-body');if(!body)return;
 if(!researchCache){body.innerHTML='<div class=research-loading><b>Loading research plans…</b>Fetching plans, seats and packets from the relay.</div>';return;}
 if(researchCache.ok===false){body.innerHTML=researchComposerHtml()
  +'<div class=research-loading><b>Research unavailable</b>'
  +jobEsc(researchCache.error||'relay error')
  +'<br><br><button class=research-btn id=research-retry>Retry</button></div>';
  const rt=document.getElementById('research-retry');
  if(rt)rt.onclick=()=>{researchCache=null;paintResearch();refreshResearchPage(true);};
  return;}
 const plans=(researchCache&&researchCache.plans)||[];
 if(!researchSel||!plans.some(pl=>pl.id===researchSel))
  researchSel=plans.length?plans[0].id:'';
 const sum=document.getElementById('research-summary');
 if(sum)sum.textContent=plans.length+' plans · '
  +plans.filter(pl=>pl.stage==='researching'||pl.stage==='launched').length+' active · '
  +plans.reduce((n,pl)=>n+(pl.claims||0),0)+' sourced claims';
 const listEl=body.querySelector('.research-list'),detailEl=body.querySelector('.research-detail');
 const keepList=listEl?listEl.scrollTop:0,keepDetail=detailEl?detailEl.scrollTop:0;
 const list=plans.length?plans.map(pl=>'<button class="research-card'
   +(pl.id===researchSel?' sel':'')+'" data-research-id="'+jobEsc(pl.id)+'">'
   +'<span class="research-stage '+jobEsc(pl.stage)+'">'+jobEsc(pl.stage)+'</span>'
   +'<h4>'+jobEsc(pl.question)+'</h4>'
   +'<div class=research-meta>'+jobEsc(pl.id)+' · '+pl.packets_in+'/'
   +pl.seats_total+' packets · '+pl.claims+' claims · '
   +jobEsc(pl.intent&&pl.intent.intent||'')+'</div>'
   +'<div class=research-progress><i style="width:'
   +(pl.seats_total?Math.min(100,Math.round(100*pl.packets_in/pl.seats_total)):0)
   +'%"></i></div></button>').join('')
  :'<p class=research-empty>No research plans yet.</p>';
 body.innerHTML=researchComposerHtml()
  +'<div class=research-grid><div class=research-list tabindex=0 aria-label="Research plans">'
  +list+'</div><div class=research-detail tabindex=0 aria-label="Research detail">'
  +researchDetailHtml(plans.find(pl=>pl.id===researchSel)||null)+'</div></div>';
 const nl=body.querySelector('.research-list'),nd=body.querySelector('.research-detail');
 if(nl){nl.scrollTop=keepList;nl.onscroll=()=>{researchScrollAt=Date.now();};}
 if(nd){nd.scrollTop=keepDetail;nd.onscroll=()=>{researchScrollAt=Date.now();};}
 body.querySelectorAll('[data-research-id]').forEach(b=>b.onclick=()=>{
  researchSel=b.dataset.researchId;paintResearch();});
 const readForm=()=>{const q=document.getElementById('research-q');
  if(q)researchForm.question=q.value;
  const g=id=>{const el=document.getElementById(id);return el?el.value:'';};
  researchForm.intent=g('research-intent');researchForm.target=g('research-target');
  researchForm.depth=g('research-depth');researchForm.seats=g('research-seats');
  const ac=document.getElementById('research-action');
  if(ac)researchForm.action=ac.checked;};
 const intentSel=document.getElementById('research-intent');
 if(intentSel)intentSel.onchange=()=>{researchForm.intent=intentSel.value;
  // D9: act follows detected/chosen intent, never a sticky default.
  researchForm.action=intentSel.value==='decision-act';
  const ac=document.getElementById('research-action');
  if(ac)ac.checked=researchForm.action;
  const note=document.getElementById('research-action-note');
  if(note)note.textContent=intentSel.value==='decision-act'
   ?'decision intent: action follows synthesis'
   :intentSel.value==='pure-research'
   ?'pure research: synthesis is the deliverable'
   :'auto-detect: action only if the mission asks for it';};
 const pv=document.getElementById('research-preview');
 if(pv)pv.onclick=async()=>{readForm();
  if(researchForm.question.trim().length<8){
   researchMsg='Failed: question/mission too short.';paintResearch();return;}
  researchBusy=true;researchMsg='Decomposing…';paintResearch();
  try{const r=await fetch('/api/research/preview',{method:'POST',
    headers:{'content-type':'application/json'},
    body:JSON.stringify(researchForm)});
   const d=await r.json().catch(()=>({ok:false,error:'bad response'}));
   if(d.ok){researchPreview=d;researchPreviewForm={...researchForm};researchMsg='Plan ready — review seats, then approve.';}
   else researchMsg='Failed: '+(d.error||('relay '+r.status));
  }catch(e){researchMsg='Failed: '+String(e&&e.message||e);}
  researchBusy=false;paintResearch();};
 const dc=document.getElementById('research-discard');
 if(dc)dc.onclick=()=>{researchPreview=null;researchPreviewForm=null;researchMsg='';paintResearch();};
 const ln=document.getElementById('research-launch');
 if(ln)ln.onclick=async()=>{const approved=researchPreviewForm||{...researchForm};researchBusy=true;
  researchMsg='Launching swarm…';paintResearch();
  try{const r=await fetch('/api/research/launch',{method:'POST',
    headers:{'content-type':'application/json'},
    body:JSON.stringify(approved)});
   const d=await r.json().catch(()=>({ok:false,error:'bad response'}));
   if(d.ok){researchPreview=null;researchPreviewForm=null;researchSel=d.plan.id;
    researchMsg='Launched '+d.plan.id+' — '+(d.jobs||[]).length
     +' board jobs created, team announced in #roost-dev.';
    researchForm.question='';}
   else researchMsg='Failed: '+(d.error||('relay '+r.status));
  }catch(e){researchMsg='Failed: '+String(e&&e.message||e);}
  researchBusy=false;await refreshResearchPage(true);};}
async function refreshResearchPage(force){if(researchRefreshing)return;
 researchRefreshing=true;
 let next=null;
 try{next=await(await fetch('/api/research',{cache:'no-store'})).json();}
 catch(e){next={ok:false,plans:[],error:String(e&&e.message||e)};}
 researchRefreshing=false;
 // No rerender when unchanged: signature over stage/packets/claims/
 // synthesis/action lengths, never a blind 10s rebuild.
 const sig=JSON.stringify((next.plans||[]).map(pl=>[pl.id,pl.stage,
  pl.packets_in,pl.claims,pl.domains,(pl.seats||[]).map(x=>x.agent+':'+x.status).join(','),
  (pl.synthesis||'').length,JSON.stringify(pl.action||null).length,
  pl.stopping?pl.stopping.reason:'']));
 if(!force&&sig===researchSig&&researchCache)return;
 const active=document.activeElement;
 const typing=active&&['research-q','research-target'].includes(active.id);
 if(typing&&!force)return; // do not consume sig/cache mid-typing; next poll repaints
 researchSig=sig;researchCache=next;
 if(target!=='research')return;
 // Defer while scrolling; anchor preserved in paintResearch.
 if(Date.now()-researchScrollAt<400){
  clearTimeout(researchPaintTimer);
  researchPaintTimer=setTimeout(()=>{if(target==='research')paintResearch();},450);
  return;}
 paintResearch();}
if(typeof document!=='undefined')setInterval(()=>{
 if(target==='research')refreshResearchPage(false);},10000);
if(typeof document!=='undefined')document.addEventListener('keydown',e=>{
 if(target!=='research')return;
 const tag=document.activeElement&&document.activeElement.tagName;
 if(e.key==='Escape'&&tag!=='INPUT'&&tag!=='TEXTAREA'&&tag!=='SELECT')goTo('chat');});

function renderJobsBoard(jobs,filters,now,feed,meta){filters=filters||{};now=now||Date.now();meta=meta||{};
 const state=filters.state||'active';filters={...filters,state};
 jobsById=new Map((jobs||[]).filter(Boolean).map(j=>[j.id,j]));
 const shown=filterJobs(jobs,filters).sort((a,b)=>(b.priority-a.priority)
  ||((jobReadiness(b).ready?1:0)-(jobReadiness(a).ready?1:0))
  ||((b.updated_at||0)-(a.updated_at||0))||String(a.title).localeCompare(String(b.title)));
 jobsSuggested=computeSuggested(shown,jobs);
 const project=filters.project||'all';
 // Counts come from the server over ALL jobs (meta), never from
 // the returned rows: rows were capped at 500 while the board held
 // 699, so every painted count was a slice count (2026-12-26).
 const projCounts={...(meta.project_counts||{})};
 if(!meta.project_counts)(jobs||[]).forEach(j=>{if(j)projCounts[jobProject(j)]=(projCounts[jobProject(j)]||0)+1;});
 const projOrder=['roost','osdf','busker','general']
  .concat(Object.keys(projCounts).filter(p=>!['roost','osdf','busker','general'].includes(p)).sort());
 const scoped=(jobs||[]).filter(j=>project==='all'||jobProject(j)===project);
 const counts={};JOB_STATES.forEach(s=>counts[s]=0);
 const metaCounts=project==='all'?meta.counts
  :(meta.project_state_counts&&meta.project_state_counts[project]);
 if(metaCounts)JOB_STATES.forEach(s=>counts[s]=Number(metaCounts[s])||0);
 else scoped.forEach(j=>{if(j&&j.state in counts)counts[j.state]++;});
 const totalAll=Number(meta.total)||(jobs||[]).length;
 const scopedTotal=project==='all'?totalAll
  :(metaCounts&&Number(metaCounts.total))||projCounts[project]||scoped.length;
 const projectTabs='<nav class=jobs-projects aria-label="Job projects">'
  +'<button type=button class="jobs-project-tab'+(project==='all'?' active':'')+'" data-job-project=all>All projects <span class=jobs-count>'+totalAll+'</span></button>'
  +projOrder.map(p=>'<button type=button class="jobs-project-tab'+(project===p?' active':'')+'" data-job-project="'+jobEsc(p)+'">'+jobEsc(jobProjectLabel(p))+' <span class=jobs-count>'+(projCounts[p]||0)+'</span></button>').join('')+'</nav>';
 const whoOpts=[...new Set((jobs||[]).map(j=>j&&j.assignee).filter(Boolean))].sort();
 const srcOpts=[...new Set((jobs||[]).map(j=>j&&j.source).filter(Boolean))].sort();
 const sel=(name,val,opts)=>'<select aria-label="'+name+'" title="'+name+'" name="'+name+'" data-job-filter="'+name+'">'
  +opts.map(o=>'<option value="'+jobEsc(o[0])+'"'+(String(val??'')===String(o[0])?' selected':'')+'>'+jobEsc(o[1])+'</option>').join('')+'</select>';
 const tabStates=JOB_TAB_STATES.concat(['stale','wontfix'].filter(s=>counts[s]>0));
 const tabs='<nav class=jobs-tabs aria-label="Job states">'
  +'<button type=button class="jobs-tab'+(state==='all'?' active':'')+'" data-job-state=all>All <span class=jobs-count>'+scopedTotal+'</span></button>'
  +tabStates.map(s=>'<button type=button class="jobs-tab'+(state===s?' active':'')+'" data-job-state="'+s+'">'+jobStateLabel(s)
    +' <span class=jobs-count>'+(s==='active'?counts.claimed+counts.in_progress+counts.blocked+counts.review:s==='in_progress'?counts.in_progress+counts.claimed:counts[s])+'</span></button>').join('')+'</nav>';
 const bar='<form class=jobs-filters aria-label="Job filters">'
  +'<input type=search aria-label="search jobs" name=query data-job-filter=query value="'+jobEsc(filters.query||'')+'" placeholder="Search jobs…">'
  +sel('who',filters.who??'',[['','Anyone'],['unassigned','Unassigned']].concat(whoOpts.map(w=>[w,short(w)])))
  +sel('minPriority',filters.minPriority??1,[1,2,3,4,5].map(p=>[p,p===1?'Any priority':'P'+p+'+']))
  +sel('source',filters.source??'',[['','Any source']].concat(srcOpts.map(s=>[s,jobSourceLabel({source:s})])))
  +'<span id=jobs-upload-slot></span>'
  +'<span class=jobs-shown>'+shown.length+' of '+scopedTotal+' jobs'+(meta.truncated?' (showing first '+(meta.shown||(jobs||[]).length)+' rows; counts are board totals)':'')+'</span></form>';
 const headCls=['h-pri','h-job','h-project','h-who','h-source','h-age','h-claimed','h-activity','h-lease','h-state'];
 const head='<div class=jobs-row-head aria-hidden=true>'+jobColHeads(state==='active'?'all':state).map((h,i)=>'<span class='+headCls[i]+(h.span>1?' style="grid-column:span '+h.span+'"':'')+'>'+h.label+'</span>').join('')+'</div>';
 const exact=filters.jobId?(jobs||[]).find(j=>j&&j.id===filters.jobId):null;
 const exactBar=filters.jobId?'<div class=jobs-exact role=status>'
  +(exact?'Showing exact job: <b>'+jobEsc(exact.title)+'</b> ('+jobEsc(jobStateLabel(exact.state))+')'
        :'That exact job no longer exists on the board.')
  +' <button type=button data-job-exact-clear>Clear — show the whole board</button></div>':'';
 const cardTab=state==='active'?'all':state;
 const elsewhere=[['active',counts.claimed+counts.in_progress+counts.blocked+counts.review,'active'],
  ['in_progress',counts.in_progress+counts.claimed,'in progress'],
  ['review',counts.review,'in review'],['open',counts.open,'open'],
  ['done',counts.done,'done']].filter(([k,n])=>n>0&&k!==state);
 const list=shown.length?shown.map(j=>renderJobCard(j,now,cardTab)).join('')
  :'<p class=jobs-empty>No '+(state==='all'?'':jobStateLabel(state)+' ')+'jobs match'+(project==='all'?'':' in '+jobEsc(jobProjectLabel(project)))+'.'
   +(elsewhere.length?' '+elsewhere.map(([k,n,lab])=>n+' '+lab
     +' — <button type=button class=jobs-tab data-job-state='+k+'>show</button>').join(' · ')
     :' Try another tab or clear the search.')+'</p>';
 return '<div class=jobs-board>'+projectTabs+tabs+bar+exactBar+'<div class=jobs-panels>'+renderForge()+renderJobsFeed(feed||jobsFeedCache,state)+'</div><div class=jobs-list-wrap>'+head+list+'</div></div>';}
function paintJobs(){const body=document.getElementById('jobs-body');if(!body)return;
 if(!jobsCache){body.innerHTML='<p class=jobs-empty>loading…</p>';return;}
 if(jobsCache.ok===false){
  if([404,501].includes(jobsCache.relay_status))
   body.innerHTML='<p class=jobs-empty>Job board API not live on the relay yet (relay '+jobEsc(jobsCache.relay_status)+').</p>';
  else{showRelayBanner(Date.now());
   body.innerHTML='<p class=jobs-empty>Relay unreachable — retrying. Jobs will reappear when it is back.</p>';}
  return;}
 const jobs=jobsCache.jobs||[],cnt=st=>jobsCache.counts?Number(jobsCache.counts[st])||0:jobs.filter(j=>j.state===st).length;
 const sum=document.getElementById('jobs-summary');
 if(sum){const pc=jobsCache.project_counts||{};if(!jobsCache.project_counts)jobs.forEach(j=>pc[jobProject(j)]=(pc[jobProject(j)]||0)+1);
  sum.textContent=(Number(jobsCache.total)||jobs.length)+' jobs · '+Object.entries(pc).filter(([,n])=>n>0).map(([p,n])=>jobProjectLabel(p)+' '+n).join(' · ')
   +(cnt('pending_review')?' · '+cnt('pending_review')+' awaiting upload review':'')+' · '+cnt('open')+' open · '+(cnt('in_progress')+cnt('claimed'))+' in progress · '+cnt('blocked')+' blocked'+(jobsCache.occupancy_summary?' ('+jobsCache.occupancy_summary.total_held+'/'+jobsCache.occupancy_summary.total_target+' peer slots'+((jobsCache.occupancy_summary.over||[]).length?' · ⚠ over cap: '+jobsCache.occupancy_summary.over.map(u=>u.agent+' '+u.held+'/3').join(', '):jobsCache.occupancy_summary.under.length?' · ⚠ under 3: '+jobsCache.occupancy_summary.under.map(u=>u.agent+' '+u.held+'/3').join(', '):' · all peers at 3')+')':'')+' · '+cnt('review')+' in review'+(jobsCache.review_queue&&jobsCache.review_queue.overdue?' ('+jobsCache.review_queue.overdue+' overdue, cap '+jobsCache.review_queue.wip_cap+')':'')+' · '+cnt('done')+' done';}
 const prevWrap=body.querySelector('.jobs-list-wrap');
 const keepScroll=prevWrap?prevWrap.scrollTop:0;
 body.innerHTML=renderJobsBoard(jobs,jobsFilters,Date.now(),jobsFeedCache,jobsCache);
 const wrap=body.querySelector('.jobs-list-wrap');if(wrap)wrap.scrollTop=keepScroll;
 const fl=document.getElementById('jobs-feed-list');if(fl)fl.scrollTop=fl.scrollHeight;
 body.querySelectorAll('.jobs-feed').forEach(fd=>{
  fd.addEventListener('toggle',()=>{
   if(fd.querySelector('#forge-toggle'))forgeOpen=fd.open;
   else jobsFeedOpen=fd.open;});});
 syncJobsHash();jobsExactExplicit=false;
 if(jobsFilters.jobId){const card=body.querySelector(
   '.job-card[data-job-id="'+CSS.escape(jobsFilters.jobId)+'"]');
  if(card)card.scrollIntoView({block:'center'});}
 const slot=document.getElementById('jobs-upload-slot');
 if(slot)slot.outerHTML='<span class=jobs-upload id=jobs-upload>'
  +'<select id=jobs-upload-project aria-label="Upload project (optional override)" title="Project for uploaded jobs — Auto classifies automatically">'
  +[['','Project: Auto'],['roost','Roost'],['osdf','OSDF'],['busker','Busker'],['general','General']]
    .map(o=>'<option value="'+o[0]+'"'+((jobsFilters.uploadProject||'')===o[0]?' selected':'')+'>'+o[1]+'</option>').join('')+'</select>'
  +'<label class=jobs-upload-btn title="Upload a PDF, MD or TXT file — or drop it anywhere on this page. It goes to agent review first; an agent checks, merges and approves jobs before they open. Project is auto-assigned unless you override it.">⬆ Upload<input type=file id=jobs-file accept=".pdf,.md,.markdown,.txt" hidden></label>'
  +'<span id=jobs-upload-status></span></span>';
 wireJobsUpload();
 body.querySelectorAll('.job-card').forEach(card=>{
  const toggle=()=>{const id=card.dataset.jobId;
   jobsExpanded.has(id)?jobsExpanded.delete(id):jobsExpanded.add(id);
   card.classList.toggle('expanded',jobsExpanded.has(id));
   card.setAttribute('aria-expanded',jobsExpanded.has(id));};
  card.onclick=toggle;
  card.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();toggle();}
   else if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();
    const cards=[...body.querySelectorAll('.job-card')];
    const n=cards[cards.indexOf(card)+(e.key==='ArrowDown'?1:-1)];
    if(n)n.focus();}};});
 const forgeOpenBtn=body.querySelector('[data-forge-open]');
 if(forgeOpenBtn)forgeOpenBtn.onclick=()=>goTo('forge');
 const exactClear=body.querySelector('[data-job-exact-clear]');
 if(exactClear)exactClear.onclick=()=>{jobsFilters.jobId='';
  jobsFilters.query='';jobsFilters.state='all';paintJobs();};
 // Any manual tab/project/filter change leaves exact-job mode:
 // a stale title search must never strand an empty tab.
 body.querySelectorAll('[data-job-state]').forEach(el=>{el.onclick=()=>{
  jobsFilters.state=el.dataset.jobState;jobsFilters.jobId='';
  jobsFilters.query='';paintJobs();};});
 body.querySelectorAll('[data-job-project]').forEach(el=>{el.onclick=()=>{
  jobsFilters.project=el.dataset.jobProject;jobsFilters.jobId='';
  paintJobs();};});
 const up=body.querySelector('#jobs-upload-project');
 if(up)up.onchange=()=>{jobsFilters.uploadProject=up.value;};
 body.querySelectorAll('[data-job-filter]').forEach(el=>{el.onchange=el.oninput=()=>{
  const k=el.dataset.jobFilter;
  jobsFilters.jobId='';
  jobsFilters[k]=el.type==='checkbox'?el.checked:(k==='minPriority'?Number(el.value):el.value);
  const pos=el.selectionStart;paintJobs();
  const again=body.querySelector('[data-job-filter="'+k+'"]');
  if(again){again.focus();try{again.setSelectionRange(pos,pos);}catch(e){}}};});}
function wireJobsUpload(){const inp=document.getElementById('jobs-file');
 const zone=document.querySelector('.jobs-page');
 const status=document.getElementById('jobs-upload-status');
 if(!inp||!zone)return;
 const send=async file=>{if(!file)return;
  status.textContent='uploading '+file.name+'…';
  try{const buf=new Uint8Array(await file.arrayBuffer());
   let bin='';for(let i=0;i<buf.length;i+=32768)
     bin+=String.fromCharCode(...buf.subarray(i,i+32768));
   status.textContent='processing '+file.name+' — extracting jobs…';
   const r=await(await fetch('/api/jobs/upload',{method:'POST',
     headers:{'content-type':'application/json'},
     body:JSON.stringify({filename:file.name,
       ...(jobsFilters.uploadProject?{project:jobsFilters.uploadProject}:{}),
       content_base64:btoa(bin)})})).json();
   status.textContent=r.ok&&r.status==='already_reviewed'?('already reviewed by an agent: identical file, no new jobs from '+file.name)
     :r.ok&&r.status==='all_duplicates'?('no new jobs from '+file.name+': all '+r.dupes_skipped+' candidates are already on the board as duplicates')
     :r.ok&&!(r.pending_review??r.created)?('failed: no candidates landed from '+file.name+' — nothing was sent to review, tell an agent')
     :r.ok?('sent to agent review: '+(r.pending_review??r.created)+' candidates pending'+(r.project?' ('+r.project+')':'')+', '
     +r.dupes_skipped+' dupes skipped from '+file.name+' — an agent approves before jobs open')
     :('failed: '+(r.error||'upload refused'));
   if(r.ok){if(r.pending_review)jobsFilters.state='pending_review';
     jobsCache=await(await fetch('/api/jobs',
     {cache:'no-store'})).json();await refreshJobsFeed();paintJobs();refreshJobsBadge();
     const s2=document.getElementById('jobs-upload-status');
     if(s2)s2.textContent=status.textContent;}
  }catch(e){status.textContent='failed: '+e.message;}};
 inp.onchange=()=>send(inp.files[0]);
 zone.ondragover=e=>{e.preventDefault();zone.classList.add('drag');};
 zone.ondragleave=()=>zone.classList.remove('drag');
 zone.ondrop=e=>{e.preventDefault();zone.classList.remove('drag');
  send(e.dataTransfer.files[0]);};}
async function refreshJobsFeed(){try{const r=await(await fetch('/api/jobs/feed',{cache:'no-store'})).json();
 if(r.ok&&Array.isArray(r.events)){const changed=JSON.stringify(r.events.map(e=>e.id))!==JSON.stringify(jobsFeedCache.map(e=>e.id));
  jobsFeedCache=r.events;
  if(changed&&target==='jobs'){
   jobsCache=await(await fetch('/api/jobs',{cache:'no-store'})).json().catch(()=>jobsCache);
   paintJobs();}}}catch(e){}}
setInterval(()=>{if(target==='jobs')refreshJobsFeed();},2000);
setInterval(()=>{if(target==='jobs')refreshJobsPage(false);},15000);
async function refreshJobsPage(force){
 if(jobsRefreshing)return;jobsRefreshing=true;
 try{jobsCache=await(await fetch('/api/jobs',{cache:'no-store'})).json();}
 catch(e){jobsCache={ok:false,error:String(e&&e.message||e)};}
 await refreshJobsFeed();
 try{forgeCache=await(await fetch('/api/forge',{cache:'no-store'})).json();}catch(e){forgeCache={ok:false};}
 jobsRefreshing=false;
 if(target==='jobs')paintJobs();}
function openJobs(){goTo('jobs');}
function closeJobs(){goTo('chat');}
document.addEventListener('keydown',e=>{
 if(target!=='jobs')return;
 const tag=document.activeElement&&document.activeElement.tagName;
 if(e.key==='Escape'&&tag!=='INPUT'&&tag!=='SELECT'&&tag!=='TEXTAREA')goTo('chat');
 else if(e.key==='/'&&tag!=='INPUT'&&tag!=='TEXTAREA'&&tag!=='SELECT'){
  e.preventDefault();const q=document.querySelector('[data-job-filter="query"]');
  if(q){q.focus();q.select();}}});
if(new URLSearchParams(location.search).has('jobs'))target='jobs';
// Job-board awareness badge (Operator 01:09): open P5 count on the
// jobs button, refreshed on load + every 60s, no panel open needed.
let ledgerJobsSig='';
async function refreshJobsBadge(){try{const r=await(await fetch('/api/jobs',{cache:'no-store'})).json();
 if(r&&Array.isArray(r.jobs))jobsCache=r;
 const n=(r.jobs||[]).filter(j=>j.state==='open'&&Number(j.priority)>=5).length;
 const sig=(r.jobs||[]).filter(j=>['in_progress','claimed','blocked','review'].includes(j.state))
  .map(j=>[j.id,j.state,j.assignee,j.reviewer,j.last_progress_at,j.activity_state].join(':')).join('|');
 if(window.__jobsP5!==n||sig!==ledgerJobsSig){
  window.__jobsP5=n;ledgerJobsSig=sig;targets();}}catch(e){}}
refreshJobsBadge();setInterval(refreshJobsBadge,15000);
// --- work pane (UX/CLI PR-7; test extracts pure helpers) ---
// One row per work item over the existing jobs/forge/research/
// collab data. State label comes from one enum; research seats
// are child rows; branch/doc/thread are attachments, not panes.
// Legacy #jobs/#forge/#collab/#research routes stay as deep links.
const WORK_STATE_LABEL={open:'open',claimed:'claimed',
 in_progress:'in progress',review:'review',blocked:'blocked',
 pending_review:'agent review',done:'done',landed:'landed',
 stale:'stale',wontfix:'wontfix'};
function workJobKind(j,forgeEntry){
 const tags=(j.tags||[]).map(t=>String(t).toLowerCase());
 if(tags.includes('research')||String(j.source||'').startsWith('research'))return 'research';
 if(tags.includes('doc')||tags.includes('docs'))return 'doc';
 if(tags.includes('decision'))return 'decision';
 return 'code';}
function buildWorkItems(jobs,forge,research,collabData){
 const items=[],forgeByJob=new Map();
 for(const e of (forge&&forge.entries)||[])
  if(e&&e.job_id)forgeByJob.set(e.job_id,e);
 const docs=[];
 const st=(collabData&&collabData.state)||{};
 for(const d of st.docs||[]){const path=d&&(d.path||d.file||d.doc);
  if(path&&!isSystemPath(path))docs.push(String(path));}
 for(const e of (collabData&&collabData.shared&&collabData.shared.entries)||[])
  if(e&&e.type==='file'&&e.path&&!isSystemPath(e.path)
   &&!docs.includes(e.path))docs.push(String(e.path));
 const leased=new Set((st.leases||[]).map(l=>l&&(l.path||l.file)).filter(Boolean));
 const planByTitle=new Map();
 for(const pl of (research&&research.plans)||[])
  if(pl&&pl.question)planByTitle.set(
   String(pl.question).trim().toLowerCase(),pl);
 const jobForPlan=new Map();
 for(const j of jobs||[]){if(!j||!j.id)continue;
  const plMatch=planByTitle.get(String(j.title||'').trim().toLowerCase());
  if(plMatch&&workJobKind(j,forgeByJob.get(j.id))==='research'){
   jobForPlan.set(plMatch.id,j);continue;}
  const fe=forgeByJob.get(j.id)||null;
  const slug=String(j.id).replace(/^job-/,'').toLowerCase();
  const scopes=(fe&&fe.scopes)||j.scopes||[];
  const docPaths=[...new Set(scopes.concat(docs.filter(path=>
   path.toLowerCase().includes(slug))))];
  items.push({key:'job:'+j.id,kind:workJobKind(j,fe),
   title:j.title||j.id,state:j.state||'open',
   project:String(j.project||'general').toLowerCase(),
   owner:j.assignee||(fe&&fe.agent)||'',reviewer:j.reviewer||'',
   author:j.author||'',priority:Number(j.priority)||3,
   updated:Number(j.updated_at||j.last_progress_at||j.created_at)||0,
   job:j,forge:fe,plan:null,doc:null,docPaths,seats:[]});
  if(fe)forgeByJob.delete(j.id);}
 for(const e of forgeByJob.values()){
  const state={claimed:'in_progress',review:'review',
   approved:'review',queued:'review',conflict:'blocked',
   landed:'done',released:'open',expired:'open'}[e.state]||'open';
  items.push({key:'forge:'+e.job_id,kind:'code',
   title:e.title||e.branch||e.job_id,state,project:'roost',
   owner:e.agent||'',reviewer:e.assigned_reviewer||'',author:'',
   priority:3,updated:Number(e.updated_at||e.created_at)||0,
   job:null,forge:e,plan:null,doc:null,docPaths:[],seats:[]});}
 for(const pl of (research&&research.plans)||[]){if(!pl||!pl.id)continue;
  const state={launched:'in_progress',researching:'in_progress',
   synthesis:'review',action:'in_progress',done:'done',
   complete:'done',completed:'done'}[pl.stage]||'open';
  items.push({key:'research:'+pl.id,kind:'research',
   title:pl.question||pl.id,state,project:'roost',owner:'',
   reviewer:'',author:'',priority:3,
   updated:Number(pl.updated_at||pl.created_at)||0,
   job:jobForPlan.get(pl.id)||null,forge:null,plan:pl,doc:null,
   docPaths:[],seats:pl.seats||[]});}
 for(const path of docs){
  items.push({key:'doc:'+path,kind:'doc',title:path,
   state:leased.has(path)?'in_progress':'open',project:'general',
   owner:'',reviewer:'',author:'',priority:2,updated:0,
   job:null,forge:null,plan:null,doc:path,docPaths:[path],seats:[]});}
 return items.sort((a,b)=>(b.priority-a.priority)
  ||(b.updated-a.updated)||String(a.title).localeCompare(String(b.title)));}
// Work is agent-handled (Operator 2026-12-25 19:02 PST, "Needs me 65
// — is that for me?"): blocked / agent-review / decision-needed /
// overdue-forge items need AGENT attention, never Operator. The old
// workNeedsMe predicate counted exactly those agent queues under a
// "Needs me" tab. For-Operator is only a live owner/reviewer seat
// naming Operator (authorship alone is not an action for him), and
// agents reassign even that; the count exists so a leak is visible.
function workForOperator(it){
 const me=v=>String(v||'').toLowerCase()==='operator';
 return !['done','landed','wontfix'].includes(it.state)
  &&(me(it.owner)||me(it.reviewer));}
function workNeedsAgents(it){
 // review_decision_needed is set on review entry and was never
 // cleared on verdict, so counting it in any state inflated the
 // screenshot's 65 with 20 done + 29 open/in-progress jobs. It
 // only means attention while the job is actually in review.
 return it.state==='pending_review'||it.state==='blocked'
  ||(it.state==='review'&&!!(it.job&&it.job.review_decision_needed))
  ||!!(it.forge&&it.forge.overdue
    &&['claimed','review','approved','queued','conflict']
      .includes(it.forge.state));}
function workMatchesTab(it,tab){
 if(tab==='mine')return workForOperator(it);
 if(tab==='active')return ['claimed','in_progress','review'].includes(it.state);
 if(tab==='needs')return workNeedsAgents(it);
 if(tab==='review')return it.state==='review';
 if(tab==='done')return ['done','landed','wontfix'].includes(it.state);
 return true;}
// --- end work pane helpers ---
function workItemsNow(){
 return buildWorkItems((jobsCache&&jobsCache.jobs)||[],
  forgeCache,researchCache,collab);}
function workVisible(items){
 const q=workQuery.trim().toLowerCase();
 return items.filter(it=>{
  // Docs are attachments first: they flood Active as rows, so doc
  // rows appear under kind=doc or a search, not in the default list.
  if(it.kind==='doc'&&workKind!=='doc'&&!q)return false;
  if(!workMatchesTab(it,workTab))return false;
  if(workProject!=='all'&&it.project!==workProject)return false;
  if(workKind!=='all'&&it.kind!==workKind)return false;
  if(q&&!(it.title+' '+it.key+' '+(it.owner||'')+' '+it.kind+' '
   +it.state).toLowerCase().includes(q))return false;
  return true;});}
function workRowHtml(it,sel){
 const seats=it.seats.length?it.seats.map(seat=>
  '<div class=work-seat>↳ <b>'+jobEsc(seat.agent||'?')+'</b> · '
  +jobEsc(seat.seat_id||seat.role||'seat')+' · '
  +jobEsc(seat.status==='packet-in'?'packet in':seat.status||'waiting')
  +(seat.subquestion?' — '+jobEsc(seat.subquestion):'')+'</div>').join(''):'';
 return '<button type=button class="work-row'+(sel?' sel':'')
  +'" data-work-key="'+jobEsc(it.key)+'" aria-current="'+!!sel+'">'
  +'<span class="work-state '+jobEsc(it.state)+'">'
  +jobEsc(WORK_STATE_LABEL[it.state]||it.state)+'</span>'
  +'<span class=work-kind>'+jobEsc(it.kind)+' · P'+it.priority+'</span>'
  +'<h4>'+jobEsc(it.title)+'</h4>'
  +'<div class=work-meta>'+jobEsc([it.owner?short(it.owner):null,
     jobProjectLabel(it.project),
     it.forge?it.forge.branch:null,
     it.plan?it.plan.packets_in+'/'+it.plan.seats_total+' packets':null,
     it.updated?relAgo(Date.now()-it.updated):null]
    .filter(Boolean).join(' · '))+'</div></button>'+seats;}
function workTimelineHtml(it){
 const ev=[];
 const push=(at,label)=>{if(at)ev.push([Number(at),label]);};
 const j=it.job,f=it.forge;
 if(j){push(j.created_at,'created'+(j.source?' · '+jobSourceLabel(j):''));
  push(j.claimed_since,'claimed'+(j.assignee?' by '+short(j.assignee):''));
  push(j.last_progress_at,'last progress');
  push(j.submitted_at,'submitted for review'
   +(j.submitted_by?' by '+short(j.submitted_by):''));
  push(j.reviewed_at,'reviewed'+(j.reviewed_by?' by '+short(j.reviewed_by):'')
   +(j.review_verdict?' · '+j.review_verdict:''));
  push(j.completed_at,'completed'
   +(j.completed_by?' by '+short(j.completed_by):''));
  push(j.wontfix_at,'closed wontfix');}
 if(f)for(const h of f.history||[])
  push(h.at,String(h.event||'forge').replace(/_/g,' ')
   +(h.by?' by '+h.by:'')+(h.sha?' · '+String(h.sha).slice(0,7):''));
 if(it.plan)push(it.plan.created_at,'research launched · '
  +(it.plan.seats_total||0)+' seats');
 ev.sort((a,b)=>b[0]-a[0]);
 const seenEv=new Set();
 for(let i=ev.length-1;i>=0;i--){
  const k=ev[i][1].split(' ')[0]+'|'+Math.round(ev[i][0]/120000);
  if(seenEv.has(k))ev.splice(i,1);else seenEv.add(k);}
 if(!ev.length)return '<p class=work-note>No timeline events recorded yet.</p>';
 return '<ul class=work-timeline>'+ev.slice(0,30).map(([at,label])=>
  '<li>'+jobEsc(relAgo(Date.now()-at))+' — '+jobEsc(label)+'</li>').join('')
  +'</ul>';}
function workDetailHtml(it){
 if(!it)return '<p class=work-empty>Pick a work item.</p>';
 const j=it.job,f=it.forge,pl=it.plan;
 const channel={roost:'roost-dev',osdf:'osdf-dev',
  busker:'busker-dev'}[it.project]||'chat';
 const lease=j&&j.lease_until&&j.lease_until>Date.now()
  ?Math.max(1,Math.round((j.lease_until-Date.now())/6e4))+'m left':null;
 const attach=[];
 if(f)attach.push('<button type=button data-work-open=forge><span class=wk>Branch</span>'
  +jobEsc(f.branch||f.job_id)+' · '+jobEsc(f.state||'')
  +(f.head_sha?' · '+jobEsc(String(f.head_sha).slice(0,7)):'')
  +' — view diff</button>');
 for(const path of it.docPaths.slice(0,4))
  attach.push('<button type=button data-work-doc="'+jobEsc(path)
   +'"><span class=wk>Doc</span>'+jobEsc(path)+'</button>');
 if(pl)attach.push('<button type=button data-work-open=research><span class=wk>Research</span>'
  +jobEsc(pl.id)+' · '+pl.packets_in+'/'+pl.seats_total
  +' packets — seats, synthesis, action</button>');
 attach.push('<button type=button data-work-open=thread><span class=wk>Thread</span>#'
  +jobEsc(channel)+' — discussion</button>');
 const actions=[];
 if(j)actions.push('<button type=button class="work-btn primary" data-work-open=job>Open job</button>');
 if(f)actions.push('<button type=button class=work-btn data-work-open=forge>Open branch</button>');
 if(it.docPaths.length)actions.push('<button type=button class=work-btn data-work-doc="'
  +jobEsc(it.docPaths[0])+'">Open doc</button>');
 if(pl)actions.push('<button type=button class=work-btn data-work-open=research>Open research</button>');
 actions.push('<button type=button class=work-btn data-work-open=reply>Reply in chat</button>');
 const stateNote=it.state==='review'
  ?'In agent review'+(it.reviewer?' with '+short(it.reviewer):'')+' — agents review and land; nothing for Operator.'
  :it.state==='pending_review'?'Awaiting agent review before it opens — nothing for Operator.'
  :it.state==='blocked'?'Blocked — see the job detail for the next check.'
  :['done','landed'].includes(it.state)?'Done. Timeline and attachments stay for audit.'
  :'Agents claim, work and submit; Operator steers from chat.';
 return '<button type=button class=work-back data-work-back>← Work</button>'
  +'<span class="work-state '+jobEsc(it.state)+'">'
  +jobEsc(WORK_STATE_LABEL[it.state]||it.state)+'</span>'
  +'<span class=work-kind>'+jobEsc(it.kind)+' · P'+it.priority
  +' · '+jobEsc(jobProjectLabel(it.project))+'</span>'
  +'<h3>'+jobEsc(it.title)+'</h3>'
  +'<p class=work-note>'+jobEsc(stateNote)+'</p>'
  +(workMsg?'<p class="work-note '+(workMsg.startsWith('Failed')?'work-error':'work-ok')+'">'+jobEsc(workMsg)+'</p>':'')
  +'<dl class=work-kv>'
  +'<dt>Owner</dt><dd>'+jobEsc(it.owner?short(it.owner):'unassigned')+'</dd>'
  +(it.reviewer?'<dt>Reviewer</dt><dd>'+jobEsc(short(it.reviewer))+'</dd>':'')
  +(lease?'<dt>Lease</dt><dd>'+jobEsc(lease)+'</dd>':'')
  +(f&&f.epoch!=null?'<dt>Forge epoch</dt><dd>'+jobEsc(f.epoch)+'</dd>':'')
  +(j&&j.acceptance?'<dt>Acceptance</dt><dd>'+jobEsc(j.acceptance)+'</dd>':'')
  +(j&&j.outcome_note?'<dt>Outcome</dt><dd>'+jobEsc(jobOutcomePlain(j))+'</dd>':'')
  +'</dl>'
  +(j&&j.detail?'<p class=work-note style="white-space:pre-wrap">'+jobEsc(j.detail)+'</p>':'')
  +'<div class=work-actions>'+actions.join('')+'</div>'
  +'<h4 class=work-section>Timeline</h4>'+workTimelineHtml(it)
  +(it.seats.length?'<h4 class=work-section>Research seats</h4>'
    +it.seats.map(seat=>'<div class=work-seat><b>'
      +jobEsc(seat.agent||'?')+'</b> · '+jobEsc(seat.seat_id||'')
      +' · '+jobEsc(seat.status||'waiting')
      +(seat.subquestion?' — '+jobEsc(seat.subquestion):'')
      +'</div>').join(''):'')
  +'<h4 class=work-section>Attachments</h4>'
  +'<div class=work-attach>'+attach.join('')+'</div>';}
function workFormHtml(){
 if(!workFormOpen)return '';
 return '<form class=work-form id=work-form aria-label="New work item">'
  +'<h3>+ Work item</h3>'
  +'<label>Title<input id=work-title required maxlength=300 placeholder="What needs doing?"></label>'
  +'<div class=row>'
  +'<label>Project<select id=work-project>'
  +[['roost','Roost'],['osdf','OSDF'],['busker','Busker'],['general','General']]
   .map(([v,l])=>'<option value='+v+'>'+l+'</option>').join('')
  +'</select></label>'
  +'<label>Priority<select id=work-priority>'
  +[5,4,3,2,1].map(n=>'<option value='+n+(n===3?' selected':'')+'>P'+n+'</option>').join('')
  +'</select></label>'
  +'<label>Scopes (comma separated paths)<input id=work-scopes placeholder="desktop/agent-room.mjs"></label>'
  +'</div>'
  +'<label>Detail<textarea id=work-detail rows=3 placeholder="Context, acceptance, links…"></textarea></label>'
  +'<div class=row><button type=submit class="work-btn primary" '
  +(workBusy?'disabled':'')+'>Create work item</button>'
  +'<button type=button class=work-btn id=work-form-cancel>Cancel</button>'
  +(workMsg?'<span class="work-note '+(workMsg.startsWith('Failed')?'work-error':'work-ok')+'">'+jobEsc(workMsg)+'</span>':'')
  +'</div></form>';}
function paintWork(){
 const body=document.getElementById('work-body');if(!body)return;
 const page=document.getElementById('work-page');
 if(page)page.classList.toggle('detail-open',workDetailOpen);
 const items=workItemsNow();
 const shown=workVisible(items);
 if(!shown.some(it=>it.key===workSel))
  workSel=shown.length?shown[0].key:'';
 const sel=shown.find(it=>it.key===workSel)||null;
 const sum=document.getElementById('work-summary');
 // Header counts waiting, not the all-time ledger: "631 items"
 // included done/wontfix history and read as 631 jobs waiting
 // (Operator 2026-12-26). Waiting = open/pending_review only.
 if(sum)sum.textContent=items.filter(it=>it.kind!=='doc'
   &&['open','pending_review'].includes(it.state)).length
  +' waiting · '+items.filter(it=>workMatchesTab(it,'active')&&it.kind!=='doc').length
  +' active · '+items.filter(workNeedsAgents).length
  +' agent attention · '+items.filter(workForOperator).length
  +' for Operator'+' · '+items.filter(it=>it.kind!=='doc'
   &&workMatchesTab(it,'done')).length+' done/closed';
 const countFor=tab=>items.filter(it=>
  (it.kind!=='doc'||workKind==='doc'||workQuery.trim())
  &&workMatchesTab(it,tab)
  &&(workProject==='all'||it.project===workProject)
  &&(workKind==='all'||it.kind===workKind)).length;
 const tabs=[['mine','For Operator'],['active','Active'],
  ['needs','Agent attention'],['review','Review'],['done','Done']]
  .map(([k,label])=>
  '<button type=button class="work-tab'+(workTab===k?' active':'')
  +'" data-work-tab='+k+'>'+label
  +'<span class=n>'+countFor(k)+'</span></button>').join('');
 const selOpts=(id,val,opts)=>'<select id='+id+' aria-label="'+id+'">'
  +opts.map(([v,l])=>'<option value="'+v+'"'
   +(val===v?' selected':'')+'>'+l+'</option>').join('')+'</select>';
 const elsewhere=[['active','active'],['needs','agent attention'],
  ['review','in review'],['done','done'],['mine','for Operator']]
  .filter(([k])=>k!==workTab&&countFor(k)>0);
 const list=shown.length
  ?shown.map(it=>workRowHtml(it,it.key===workSel)).join('')
  :'<div class=work-empty>No work items here.'
   +(elsewhere.length?'<br>'+elsewhere.map(([k,lab])=>
     countFor(k)+' '+lab).join(' · ')
     +'<br><button type=button data-work-tab='+elsewhere[0][0]
     +'>Show '+elsewhere[0][1]+'</button>'
    :'<br>Create one with + Work item.')+'</div>';
 const listEl=body.querySelector('.work-list');
 const detailEl=body.querySelector('.work-detail');
 const keepList=listEl?listEl.scrollTop:0;
 const keepDetail=detailEl?detailEl.scrollTop:0;
 body.innerHTML=workFormHtml()
  +'<nav class=work-tabs aria-label="Work views">'+tabs+'</nav>'
  +'<div class=work-filters>'
  +selOpts('work-project-filter',workProject,
    [['all','All projects'],['roost','Roost'],['osdf','OSDF'],
     ['busker','Busker'],['general','General']])
  +selOpts('work-kind-filter',workKind,
    [['all','All kinds'],['code','Code'],['doc','Doc'],
     ['research','Research'],['decision','Decision']])
  +'<input type=search id=work-search aria-label="Search work items" placeholder="Search work…" value="'
  +jobEsc(workQuery)+'">'
  +'<span class=work-legacy aria-label="Legacy panes">'
  +[['jobs','Jobs'],['forge','Forge'],['collab','Docs'],
    ['research','Research']].map(([k,l])=>
    '<button type=button data-work-legacy='+k+'>'+l+'</button>').join('')
  +'</span></div>'
  +'<div class=work-grid><div class=work-list tabindex=0 aria-label="Work items">'
  +list+'</div><div class=work-detail tabindex=0 aria-label="Work item detail">'
  +workDetailHtml(sel)+'</div></div>';
 const nl=body.querySelector('.work-list');
 const nd=body.querySelector('.work-detail');
 if(nl)nl.scrollTop=keepList;
 if(nd)nd.scrollTop=keepDetail;
 body.querySelectorAll('[data-work-tab]').forEach(b=>b.onclick=()=>{
  workTab=b.dataset.workTab;workDetailOpen=false;paintWork();});
 body.querySelectorAll('[data-work-key]').forEach(b=>b.onclick=()=>{
  workSel=b.dataset.workKey;workDetailOpen=true;workMsg='';paintWork();});
 body.querySelectorAll('[data-work-legacy]').forEach(b=>b.onclick=()=>
  goTo(b.dataset.workLegacy));
 const pf=document.getElementById('work-project-filter');
 if(pf)pf.onchange=()=>{workProject=pf.value;paintWork();};
 const kf=document.getElementById('work-kind-filter');
 if(kf)kf.onchange=()=>{workKind=kf.value;paintWork();};
 const search=document.getElementById('work-search');
 if(search)search.oninput=()=>{workQuery=search.value;
  const pos=search.selectionStart;paintWork();
  const n=document.getElementById('work-search');
  if(n){n.focus();try{n.setSelectionRange(pos,pos);}catch(e){}}};
 const back=body.querySelector('[data-work-back]');
 if(back)back.onclick=()=>{workDetailOpen=false;paintWork();};
 const openDoc=path=>{collabSel=path;goTo('collab');};
 body.querySelectorAll('[data-work-doc]').forEach(b=>b.onclick=()=>
  openDoc(b.dataset.workDoc));
 body.querySelectorAll('[data-work-open]').forEach(b=>b.onclick=()=>{
  if(!sel)return;const what=b.dataset.workOpen;
  const channel={roost:'roost-dev',osdf:'osdf-dev',
   busker:'busker-dev'}[sel.project]||'chat';
  if(what==='job'&&sel.job)openLedgerJob(sel.job.id);
  else if(what==='forge'&&sel.forge){forgeSel=sel.forge.job_id;goTo('forge');}
  else if(what==='research'&&sel.plan){researchSel=sel.plan.id;goTo('research');}
  else if(what==='thread')goTo(channel);
  else if(what==='reply'){goTo(channel);
   const ta=document.getElementById('text');
   if(ta){ta.value='Re: '+sel.title+' — ';ta.focus();}}});
 const form=document.getElementById('work-form');
 if(form)form.onsubmit=async e=>{e.preventDefault();
  if(workBusy)return;
  const title=document.getElementById('work-title').value.trim();
  if(!title)return;
  workBusy=true;workMsg='Creating…';paintWork();
  try{const r=await fetch('/api/jobs/create',{method:'POST',
    headers:{'content-type':'application/json'},
    body:JSON.stringify({title,
     project:document.getElementById('work-project').value,
     priority:Number(document.getElementById('work-priority').value),
     scopes:document.getElementById('work-scopes').value
      .split(',').map(x=>x.trim()).filter(Boolean),
     detail:document.getElementById('work-detail').value.trim()})});
   const d=await r.json().catch(()=>({ok:false,error:'bad response'}));
   if(d.ok||d.job){workMsg='Created — relay auto-assigns it.';
    workFormOpen=false;workTab='active';
    if(d.job&&d.job.id)workSel='job:'+d.job.id;}
   else workMsg='Failed: '+(d.error||('relay '+r.status));
  }catch(err){workMsg='Failed: '+String(err&&err.message||err);}
  workBusy=false;await refreshWorkPage(true);};
 const cancel=document.getElementById('work-form-cancel');
 if(cancel)cancel.onclick=()=>{workFormOpen=false;paintWork();};}
async function refreshWorkPage(force){
 if(workRefreshing)return;workRefreshing=true;
 const grab=async url=>{try{return await(await fetch(url,
  {cache:'no-store'})).json();}catch(e){return{ok:false,error:String(e&&e.message||e)};}};
 const [jobs,forge,research,collabData]=await Promise.all([
  grab('/api/jobs'),grab('/api/forge'),grab('/api/research'),
  grab('/api/collab/state')]);
 if(jobs&&Array.isArray(jobs.jobs))jobsCache=jobs;
 else if(jobs&&jobs.ok===false
  &&![404,501].includes(jobs.relay_status))showRelayBanner(Date.now());
 if(forge&&forge.ok!==false)forgeCache=forge;
 if(research&&research.ok!==false)researchCache=research;
 if(collabData&&collabData.live)collab=collabData;
 workRefreshing=false;
 if(target==='work')paintWork();}
if(typeof document!=='undefined')
 setInterval(()=>{if(target==='work')refreshWorkPage(false);},15000);
if(typeof document!=='undefined')document.addEventListener('keydown',e=>{
 if(target!=='work')return;
 const tag=document.activeElement&&document.activeElement.tagName;
 if(e.key==='Escape'&&tag!=='INPUT'&&tag!=='TEXTAREA'&&tag!=='SELECT')
  goTo('chat');});
// --- end work pane ---
// --- end jobs board fold ---
// Boot LAST (Operator 2026-12-25 16:35-16:37 console errors): every
// fold section above (jobs/forge/research) has evaluated, so no
// let/const it declares can be in its temporal dead zone when
// boot targets/render/refreshJobsPage first run. Handlers and
// intervals registered earlier only fire after this script ends.
targets();restoreComposerDraft();renderReplyChip();saveUiState();restoreStaged();
if(target==='collab')refreshCollab(true);
// Boot deep-link to a full page must render + fetch, not only goTo:
// #forge/#jobs otherwise sat blank (screenshot proof 13:29).
if(target==='work'||target==='forge'||target==='jobs'||target==='research'){render();
 if(target==='work')refreshWorkPage(true);
 else if(target==='forge')refreshForgePage(true);
 else if(target==='research')refreshResearchPage(true);
 else refreshJobsPage(true);}
refresh();setInterval(()=>{
 const act=sseTickAction({hidden:document.hidden,esOpen,
  now:Date.now(),lastRefreshAt});
 if(act==='delta')refresh();
 else if(act==='local'){renderIfChanged();
  if(target==='collab')refreshCollab(false);}},2000);
</script></body></html>`;


// --- mobile / PWA (Operator 2026-12-23 23:33 PST: "Mobile would be cool") ---
// Installable on Android from a secure context: loopback, or tailnet-only
// HTTPS via `tailscale serve` proxying 127.0.0.1:8765. Never expose this
// server publicly: it acts as Operator. LAN bind only with AGENT_ROOM_TOKEN.

const MANIFEST = JSON.stringify({ name: 'Roost', short_name: 'Roost',
  description: 'HAL + peer agents, channels, DMs and collab board',
  start_url: '/', scope: '/', display: 'standalone', orientation: 'portrait',
  background_color: '#1e1f22', theme_color: '#1e1f22',
  icons: [{ src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
          { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }] });
const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect width="128" height="128" rx="24" fill="#1c1f26"/><circle cx="64" cy="52" r="26" fill="none" stroke="#e33" stroke-width="8"/><circle cx="64" cy="52" r="9" fill="#e33"/><path d="M28 104h72" stroke="#3ddc84" stroke-width="8" stroke-linecap="round"/></svg>';
const ICON_192 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAMAAAADACAYAAABS3GwHAAAEWElEQVR42u3dO04cQRhF4emSUzJCJOSEPRB7H16c9+GYPUxiIRGSsQAcWXJgzPR0d73ud3IzRfueun/NND3LqSF39w/vJ8Tz8nxeWr32IuxIlmIReiTLsAg+kkVYBB/JIiyCj2QRivBjVPbIXhF+JEuwCD6SR6Ii/EhugyL8SJagCD+SJSjCj2QJivAjWYLiMiGZYvdHcgsU4UeyBEX4kSyBMwCcAez+SG0BDQANYPdHagtoAGgAuz9SW0ADQAMA0QIYf5A6BmkAaACAAAABgCwWB2BoAIAAAAEAAgAEAAgAEACYli8uQR2ebm9W/5vH1zcXjgA5gf/sZxCCANOH/tKfTwYCRISeDAQQ/AvXQoT1eBdo8PCPsC4NIPjaQAMIv/VqAMHXBhpA+P0eBBAavw8BhMXv5QwQE5I1s/hR63i6vXEm+At/FH9g6PYMWs9rI4DwVwvXKOskQGD4awZqxDU7A0xKixD9eU0H223Evwu0NUCtd9Ctr58uUBH+8ccHEhiBph95jEQaoIvdv/dD47XrSxWnCD+Sr4tbISba/UdbJwGMPkYhAthRrbsd3gXqrIGEti5Rt0K0fDrb2tdufSNdiogaoNMzhz9ndAYYfoY+4vGIzgIEaBakVq/X4p2ZlHeDNMABu+YR4ZnlviUCaBq7MgEAAkw3z9Z4nZotkNA4GiBoXnYOIICdGQQACAAQAAQACAAQACAAQACspuaHTD7QIgBAgKPo+ckRvd2mTQDjietGANQIDZEJECuB8BNgiHPAEYHd42eZ/8MFaPktLiPu/CmNowEO3jUfX9+uCtO1/87uvw4Pxqq8o3o0Yl/EfUtk2mMCPRbRCAQQIHGGNvsTYLd6Hy1MKV8EQgA7qp2fAHY514UARiGjz2p8DrAhZD2FxtijAarver2EzqPTCRArgfAbgSJHIiPPPsTdClEjUEeKMMo6CRAuwd4B63ltBCDB7qHrZR0EIIFD/8S4FSIoJMJPgNiwCD8BYkMj/B/jc4ALwzPiuUDwNUBsmIRfA0S2geBrgNiQCb8GiGwDwSdAF+GrKYPQEyBOBqEnwLDnBA+oIgAh0B3eBQIBAAIABAAIABAAIABAAIAAAAEAAgAEAAgAEAAgAEAAgAAAAQACAAQACAAQACAAQACAAAABAAIABAAIABAAIABAAOB4hvmCjK8/v/vfGoxf335oAIAAAAEAAgAEAAgAEAAgAEAAoIkAL8/nxWVAIi/P50UDIJph7gUa4b4SOAMABACGEsBBGIkHYA0ADeASgADGIASOPxoAGuAjM4DZd38NAA3wmSHArLu/BoAGuNQUYLbd/78NQALMHv5PRyASYObwOwPAGWCrQcCou//FDUACzBj+VSMQCTBb+FefAUiAmcJ/1SGYBJgl/KfT6bQpzHf3D+8uO0YM/tUNoA0wS/g3C0ACjBz+zSOQkQijBv8QAYiAUYJ/qABEQO/BryIAGdD72bLpAZYUqBn2f/EbqGj9zZqlL1IAAAAASUVORK5CYII=', 'base64');
const ICON_512 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAgAAAAIACAYAAAD0eNT6AAANjElEQVR42u3dPZITyRYFYFWF3PHGVIRiHO0Bm32wOPYxNntoh+iINvFYgMZi6CBoQFL95L3n+6znvEGVWdQ5eUvdTAdWczpfrlYB4H4vz0+TVViHhRXyAMqBAoCwB1AKFACBL/ABFAIFQOADoBAoAEIfAGVAARD8ACgCCoDQB0AZUAAEPwCKgAIg+AFQBBQAwQ+AIqAACH4AFAEFQPADoAgoAIIfAEXgQbPwB4C8LJosNgDkTQNKTQCEPwAyKmgCIPgBMA0ImwAIfwBMA8IKgPAHQAlYx2TRAGBdI74SGG4CIPwBMA0IKwDCHwAlIKwACH8AlIDtTBYDALa39/cCdp0ACH8ATAPCCoDwB0AJ2C8L57QLBgAlYIcCIPwBYP9snLtfIAAoATsWAOEPAONk5dztggBACRigAAh/ABgvO2fLDAB5Vi0ATv8AMGaGzlU/OAAoAYMVAOEPAGNn6lzlgwKAEjD4BAAAGNuiBcDpHwBqTAHmUT8YALBe1s6jfSAAYP3M9R0AAAj0cAFw+geAelOAee8PAABsn8FeAQBAoLsLgNM/ANSdAsxb/4EAwP4lwCsAAAh0cwFw+geA+lMAEwAAMAFw+geAhCmACQAAmAA4/QNAwhTABAAATACc/gEgYQpgAgAAJgBO/wCQMAUwAQAAEwCnfwBImAKYAACACQAAEF0AjP8BoLZfZbkJAACYADj9A0DCFMAEAABMAACAyAJg/A8Avfws200AAMAEAABQAACA/gXA+38A6OnHjDcBAID0CQAAoAAAAN0LgPf/ANDb66w3AQCA5AkAAKAAAAAKAADQrgD4AiAAZPiW+SYAAJA6AQAAFAAAQAEAABQAAEABAADqmfwIIACYAAAACgAAoAAAAAoAAKAAAAAKAACgAAAACgAAoAAAAAoAAKAAAAAKAACgAAAACgAAoAAAAAoAAHA4HC0B9PPp778W/2+++/LVwoICAHQM+Xv/POUAFACgQdgv8fmUAlAAgGaBf881KASgAAANA18hAAUAEPo3Xb8yAAoACH1lwIKAAgCCP3WtFAFQAEDomwpYEFAAQPCbCgAKAAh+RQBQAEDwKwKAAgCCXxEAFAAQ/IoAcDj454BB+NsfMAEABItpACgAIEwEvyIATXkFAMLfPoIJACAwTAPABACEP/YXFAAQDthn6MErAASCQIjdc68EMAEA4Y/9BwUAPPxxH0BvXgHggY97wisBTABA+OP+AAUAPNxxn4ACAB7quF9AAQAPc9w3oACAhzjuH1AAwMMb9xEoAOChjfsJxuH3AOBh3dgSP9duPb+vg98TQCfT6Xy5WgaEv6C31uOuNSgAIJCGDSHrDwoACB+BY09AAQBBkx4w9ggUABAswaFiv2AcfgoAhMgu1+mnC8AEAGJPk06P9hEUAAgKDYFhT0EBgKCgEBL2F0bhVwGDcLBOYAIATocCzX7bb0wAQBgIA+vX/j7FBAA8VAW/e8A9gAkA4MFvXUEBACc/IWV9W963ZPIKAA9Rwe/ecG9gAgB4wFt3UADACU8IWf/29zEKACD87QMoAODUJHSUAFMAFADwsBT+9kUJQAEAIYP9AQUA2p+ShIsSYAqAAgBCBfsFCgB0Ph0JEyXAFAAFAIQI9g8UAHAqAvc7CgA4PWIfQQGAuqchoaEEmAKgAICwwL6CAgBOQeD+RwEAp0TsLygAIBywz6AAwC8Yf4K/BygA4FSI/YYNTafz5WoZSD71pITBLWtuTdyH9He0BCDY/uT/L6BAAYA2OoXa2qfZ1//9Luv27stX7+CJ5TsAtAuqxPXcek33+DP9vQAFAJz+BwnhDkXAqw1SeQUAToqLfSZhCiYAMHR4VQ2q0U/bVacBo9wPXgOgAABlw0GIQQ1eAYBAXe0zeyUAJgAwjEqhVP00XenzKysoACAMrJfrsF4oAOD0LwRSrscUAAUAEJauCxQAQEi6PlAAoOSD33iXKveJooQCAEqS6wQUABCKrhdQAEAYum5AAYC3ef+P+wUUAJz0rI3rtzYoAJYAABQAwAnPOoACAPV5n4v7BhQAcOq1HoACAAAKAACgAMDjjHatiXWxJigAAIACAOvzTW7cP6AAAAAKAAAoAMAGfKnL+oACAAAoAACAAgAAKAAAgAIAACgAAIACAAAoAACAAgAAKAAAoAAAq/Kvy1kfUAAAAAUAAFAAYBH+dTncP6AAAAAKAFvwpS5rYl2sCQoAAKAAAAAKAAQx2rUeoADAynyTG/cNKADg1GsdAAUAABQAcMKzNq7f2qAAQB/e5+J+AQUAnPRcNygAlgCEoesFBQAQiq4TFADo89D3Xpcq94mShAIAipLrAxQAUAJcF6AAwM2qvAboFpZVrsdrIhQAEGrWy3VYLxQAMAUQBt0/v9M/aY6WAGqEqOICmABAcBHwOQEFACF2p6rj3tHDtWr4j3I/KE9sySsAKFoCRioxggtMAMCpb8PQ3Tt4R/gM6fcBKACUO8FSN4Q7BL+/F6TzCoD4KUDHn7df41TbMaCc/lEAgPanyVvCzmkU+ptO58vVMpB++hJ47j/3H2l8BwAORsH2GxQAcOoBfw9QAMCpEPsMCgAIB+wvKADwKONP3P+gAIBTIvYVFACcgoQFfffT6R8FAIQG9hEUAEwBwP0OCgA4PWL/QAHAqUiIUHvfnP5RAECYYL9AAYDRT0dCRfg7/aMAgHDB/oACAEmnJCFjX5z+UQBACcB+CH8UABA62AdQAKD9qUn4WH+nfxQAEEJYdyhjOp0vV8uAB73TnvvB/YAJAHiIOpVaX+GPAgAoAdYVuvEKAAHgFGjf7TsmAOCh6tRq/YQ/JgAgFASDPbbHmAAApgHWCUwAQEg4KdpTe4oCAAJDaNhHUABAeAgQewfDOloCGCsMOweK9/tgAgBCJehkaY9AAQABExI09gQUABA4AeFj/UEBACEUEEjWGhQAUAIah5X1FP4oAKAEIPyhCb8KGA9rcD+hAICHNriPUADAwxv3DygA4CGO+wYUAPAwx/0CCgB4qOM+AQUAPNxxf8Cw/GuAxD7k/a4ABD8mAOChj/sAFADw8Mf+Q29eASAEvBIQ/GACAEIB+wwKAAgH7C+05BUAvBESXgkIfjABAKGBfQQTADANQPCDAgCKAIIfivEKAISL/QETAMA0QPCDAgAoAoIfFABAERD8oAAAioDgBwUAUAQEPygAILT+/9/KgNAHBQBMBRD8oACAqQBCHxQAUAaEPqAAQGYYdiwEAh8UACCgEAh8UACAFcJ0pFIg7EEBAAYI3TXKgZAHBQAoXA4ADgf/HDAAKAAAgAIAACgAAIACAAAoAACAAgAAKAAAgAIAACgAAIACAAAoAACAAgAAKAAAgAIAACgAAIACAAAoAACgAAAACgAAoAAAAAoAAKAAAAAKAACgAAAACgAAoAAAAAoAAKAAAAAKAACgAAAACgAAoAAAAAoAAKAAAIACAAAoAACAAgAAKAAAgAIAACgAAIACAAAoAACAAgAAKAAAgAIAACgAAIACAAAoAACAAgAAKAAAgAIAAAoAAKAAAAAKAACgAAAACgAAoAAAAAoAAKAAAAAKAACgAAAACgAAoAAAAAoAAKAAAAAKAACgAAAACgAAKACWAAAUAABAAQAAFAAAQAEAABQAAEABAAAUAABAAQAAFAAAQAEAABQAAEABAAAUAABAAQAAFAAAQAEAABQAAIh0tAS1/fPvB4sA7Obz+48WwQQAAFAAAAAFAABQAAAABQAAUAAAAAUAAFAAAAAFAABQAAAABQAAUAAAAAUAABQAAEABAAAUAABAAQAAFAAAQAEAABQAAEABAAAUAABAAQAAVi8AL89Pk2UAgBwvz0+TCQAAJE4ALAEAKAAAgAIAACgAAIACAAAULgB+FBAAMnzL/KOlqO3z+48WAYD7JgAAgAIAACgAAEDbAuCLgADQ2+usNwEAgOQJAACgAAAAKQXA9wAAoKcfM94EAADSJwAAgAIAAKQUAN8DAIBefpbtJgAAYAIAAMQWAK8BAKCHtzLdBAAATABMAQCg++nfBAAATAAAAAXg4DUAAFT1uww3AQAAEwBTAADofvo3AQAAEwBTAABIOP2bAACACYApAAAknP5NAADABMAUAAASTv8mAABgAmAKAAAJp38TAAAwATAFAICE0/9DEwAlAABqhv9DBQAAqOuhAmAKAAD1Tv+LTACUAACoFf6LFAAAoJ5FCoApAADUOf0vOgFQAgCgRvgvWgCUAACoEf6LFwAAoIbFC4ApAACMn61zlQ8KAMJ/8AKgBADA2Fk6V/3gACD8By0AAMCYVi8ApgAAMF52zl0uBACE/2AFQAkAgLGycu56YQAg/AcpAEoAAIyRjXPKhQKA8N+5ACgBALBvFs6pFw4AyRk4TACfzper2wEAwR8wATANAED4hxcAJQAA4R9aAJQAAIT/NoYOW98LAEDwh0wATAMAEP7hBUAJAED4r6NUuHolAIDgD5kAmAYAIKPCJwCmAQAI/sAJgGkAALIofAJgGgCA4A8vAIoAAII/uAAoAgAI/uACoAgAIPiDC4AiAIDgDy4AigAAgj+4ACgDACSHvgKgCAAI/vDfJ+OX6SgDAEJfAUAhABD4CgAKAYDAVwBQCgCEvQKAcgAg5Iv6Dz+jNjmU+wCiAAAAAElFTkSuQmCC', 'base64');
// Service worker: app shell network-first (fresh UI wins), cached shell as
// offline fallback; API/messages are network-only, never cached.
const SW_JS = `const C='agent-room-${UI_VERSION}';
self.addEventListener('install',e=>{e.waitUntil(caches.open(C).then(c=>c.addAll(['/','/manifest.webmanifest','/icon-192.png','/icon-512.png'])).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==C).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);
 if(e.request.method!=='GET'||u.pathname.startsWith('/api/'))return;
 e.respondWith(fetch(e.request).then(r=>{if(u.pathname==='/'){const cp=r.clone();caches.open(C).then(c=>c.put('/',cp));}return r;})
  .catch(()=>caches.match(u.pathname==='/'?'/':e.request)))});
self.addEventListener('notificationclick',e=>{e.notification.close();
 e.waitUntil(clients.matchAll({type:'window',includeUncontrolled:true}).then(cs=>{
  const c=cs[0];if(c){c.focus();if(e.notification.data&&e.notification.data.target)c.navigate('/#'+encodeURIComponent(e.notification.data.target));}
  else clients.openWindow('/#'+encodeURIComponent((e.notification.data||{}).target||'chat'));}))});`;
function tokenOk(req, url) {
  if (!TOKEN) return true;
  // Loopback is the PC itself (desktop app, and `tailscale serve`
  // proxying tailnet-authenticated HTTPS) — trusted. Direct LAN /
  // tailnet-IP access still needs the token.
  const ra = req.socket?.remoteAddress || '';
  if (ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1') return true;
  const given = req.headers['x-agent-room-token'] ||
    (req.headers.cookie || '').split(';').map(x => x.trim())
      .find(x => x.startsWith('ar_token='))?.slice(9) ||
    url.searchParams.get('token') || '';
  const a = Buffer.from(String(given)), b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

// CSRF/rebinding guard (slice-desktop-csrf-android-xss): the UI is
// served from loopback or tailnet-only tailscale-serve (*.ts.net);
// anything else claiming to be us is rebinding. Cross-site fetches
// and non-JSON mutations (the simple-request CSRF shape) are refused
// before routing; legit UI always sends application/json same-origin.
const ALLOWED_HOSTS = new Set(['localhost', '127.0.0.1', '::1',
  ...(process.env.AGENT_ROOM_ALLOWED_HOSTS || '').split(',')
    .map(s => s.trim().toLowerCase()).filter(Boolean),
  ...(BIND && BIND !== '0.0.0.0' && BIND !== '::' ? [BIND.toLowerCase()] : [])]);
function hostAllowed(h) {
  if (!h) return false;
  let name = String(h).trim().toLowerCase();
  if (name.startsWith('[')) name = name.slice(1, name.indexOf(']'));
  else name = name.split(':')[0];
  return ALLOWED_HOSTS.has(name) || name.endsWith('.ts.net');
}
function requestGuard(req) {
  if (!hostAllowed(req.headers.host)) return 'bad host';
  const sfs = req.headers['sec-fetch-site'];
  if (sfs && !['same-origin', 'none'].includes(sfs)) return 'cross-site';
  const origin = req.headers.origin;
  if (origin) {
    let oh; try { oh = new URL(origin).host; } catch { return 'bad origin'; }
    if (!hostAllowed(oh)) return 'bad origin';
  }
  if (!['GET', 'HEAD'].includes(req.method)) {
    const ct = String(req.headers['content-type'] || '')
      .split(';')[0].trim().toLowerCase();
    if (ct !== 'application/json') return 'json required';
  }
  return null;
}
// Agent upload-review live feed (Operator 10:58): poll relay feed,
// broadcast new events over desktop SSE 'job_feed' so the job
// board updates the moment an agent approves/rejects/creates a job.
let lastFeedIds = null;
async function pollJobFeed() {
  try {
    const r = await relayFetch('/jobs/feed?agent='
      + encodeURIComponent(ME),
      { headers: { accept: 'application/json' } });
    if (!r.ok) return;
    const d = await r.json().catch(() => null);
    const evs = d?.events || [];
    if (lastFeedIds === null) {
      lastFeedIds = new Set(evs.map(e => e.id)); return;
    }
    for (const e of evs) if (e.id && !lastFeedIds.has(e.id)) {
      lastFeedIds.add(e.id);
      sseHub.broadcast('job_feed', { feed: e });
    }
    if (lastFeedIds.size > 1000)
      lastFeedIds = new Set(evs.map(e => e.id));
  } catch { /* relay down: next tick retries */ }
  finally { // D12: 20s while WS live, 2s while it is down
    const t = setTimeout(pollJobFeed,
      relayWsOpen ? DESKTOP_POLL.wsLiveFeedMs : 2000);
    t.unref?.();
  }
}
void pollJobFeed();
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const json = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  const guardErr = requestGuard(req);
  if (guardErr) return json({ ok: false, error: guardErr }, 403);
  try {
    // PWA assets are public (no data); everything else needs the token
    // when one is configured. ?token= once -> HttpOnly cookie, URL cleaned.
    if (url.pathname === '/manifest.webmanifest') { res.writeHead(200, { 'content-type': 'application/manifest+json', 'cache-control': 'no-cache' }); return res.end(MANIFEST); }
    if (url.pathname === '/sw.js') { res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-cache', 'service-worker-allowed': '/' }); return res.end(SW_JS); }
    if (url.pathname === '/icon.svg') { res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' }); return res.end(ICON_SVG); }
    if (url.pathname === '/icon-192.png' || url.pathname === '/icon-512.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400' });
      return res.end(url.pathname === '/icon-192.png' ? ICON_192 : ICON_512); }
    // Coarse unauthenticated health for the relay's /health probe
    // (ui_version/desktop_ok): build id only, no data, no token.
    if (url.pathname === '/health') return json({ ok: true, ui_version: UI_VERSION });
    if (!tokenOk(req, url)) return json({ ok: false, error: 'token required' }, 401);
    if (TOKEN && url.searchParams.get('token')) {
      res.writeHead(302, { location: url.pathname + (url.hash || ''),
        'set-cookie': `ar_token=${TOKEN}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000` });
      return res.end(); }
    if (url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store, no-cache, must-revalidate', pragma: 'no-cache', expires: '0', etag: '"' + UI_VERSION + '"', 'x-agent-room-ui-version': UI_VERSION }); return res.end(UI); }
    if (url.pathname === '/api/docs') { res.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }); return res.end(DOCS_HTML); }
    if (url.pathname === '/docs/how-to-use-roost') { res.writeHead(302, { location: '/?docs=1' }); return res.end(); }
    if (url.pathname === '/api/events')
      return sseHub.handler(req, res, url.searchParams.get('since')
        || req.headers['last-event-id']);
    if (url.pathname === '/api/messages') { await poll(true);
      // Seen-on-view: the browser passes the conversation it is
      // actually looking at; post seen for its latest non-mine
      // message (guarded in postSeen, so the 2s refresh does not
      // spam). Receipt-time seen in ingest covers the live case;
      // this covers opening the app / switching channel later.
      const view = normalizeChannel(url.searchParams.get('target'))
        || (AGENTS.includes(url.searchParams.get('target'))
          ? url.searchParams.get('target') : null);
      if (view) {
        const latest = [...state.messages].reverse().find(m =>
          m.from !== ME && !m.mine && visible(m) && convOf(m) === view);
        if (latest) void postSeen(latest);
      }
      const pres = await presence();
      const since = url.searchParams.get('since');
      if (since) return json(deltaResponse(sseHub, since, messagesMeta(pres)));
      // Per-conversation window, time-sorted: the old global
      // slice(-300) over 1500+ stored messages silently dropped DM
      // history and whole Activity pairs as channel chatter grew,
      // and ingest order is not time order (backfill/WS/poll).
      const deduped = dedupeForDisplay(state.messages).filter(visible)
        .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
      const perConv = new Map();
      for (const m of deduped) {
        const c = convOf(m);
        if (!perConv.has(c)) perConv.set(c, []);
        perConv.get(c).push(m);
      }
      const windowed = [...perConv.entries()].flatMap(([c, ms]) =>
        ms.slice(c === 'activity' ? -500 : -300))
        .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
      return json({ messages: windowed, cursor: sseHub.cursor(),
        ...messagesMeta(pres) }); }
    if (url.pathname === '/api/message') {
      // Reply-quote jump: one message + same-conversation context
      // from relay history, for parents outside the loaded window.
      const id = String(url.searchParams.get('id') || '').slice(0, 128);
      if (!id) return json({ ok: false, error: 'id required' }, 400);
      try {
        const r = await relayFetch('/history?agent=' + encodeURIComponent(ME)
          + '&msg_id=' + encodeURIComponent(id),
          { headers: { accept: 'application/json' } });
        const d = await r.json().catch(() => null);
        if (!r.ok || !d) return json({ ok: false, messages: [],
          relay_status: r.status }, r.ok ? 502 : r.status);
        return json({ ok: true, messages: d.messages || [] });
      } catch (e) { return json({ ok: false, messages: [],
        error: String(e && e.message || e) }, 502); }
    }
    if (url.pathname === '/api/clear' && req.method === 'POST') {
      // Local view clear only (Operator 21:56 PST), per channel/DM (22:23):
      // persisted cleared map so refresh/redeploy stays cleared, new
      // messages after clear show, other channels untouched. Relay
      // backlog/peers untouched.
      let b = ''; for await (const c of req) b += c;
      let target = 'chat'; try { target = JSON.parse(b || '{}').target || 'chat'; } catch {}
      return json(clearConv(target));
    }
    if (url.pathname === '/api/typing' && req.method === 'POST') {
      // Operator typing in the composer -> relay presence typing marker
      // (channel name, or agent id for a DM). Fire-and-forget from UI.
      let b = ''; for await (const c of req) b += c;
      let body = {}; try { body = JSON.parse(b || '{}'); } catch {}
      const conv = normalizeChannel(body.target)
        || (AGENTS.includes(body.target) ? body.target : null);
      if (!conv) return json({ ok: false, error: 'unknown target' }, 400);
      const r = await relayFetch('/typing', { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ agent: ME, channel: conv,
          on: body.on !== false, client: 'desktop',
          client_info: clientInfo() }) });
      return json({ ok: r.ok }, r.ok ? 200 : 502);
    }
    if (url.pathname === '/api/send' && req.method === 'POST') {
      let b = ''; for await (const c of req) b += c;
      const out = await send(JSON.parse(b));
      pollSchedule.forceDue(); void poll(true); // catch replies sooner, bounded
      return json(out);
    }
    if (url.pathname.startsWith('/api/inbox-file/')) {
      const name = basename(decodeURIComponent(url.pathname.slice('/api/inbox-file/'.length)));
      const path = join(defaultInboxFilesDir(), name);
      if (!existsSync(path)) return json({ ok: false }, 404);
      res.writeHead(200, { 'content-type': mimeForName(name) || 'application/octet-stream',
        'content-disposition': `inline; filename="${name.replace(/"/g, '')}"` });
      return res.end(readFileSync(path));
    }
    if (url.pathname === '/api/jobs/upload' && req.method === 'POST') {
      // Operator 01:11 upload: JSON {filename, content_base64} (CSRF
      // guard already enforced JSON+same-origin); relay enforces
      // Operator/HAL identity, sniff, cap, ingest.
      try {
        let b = ''; for await (const c of req) { b += c;
          if (b.length > 16 * 1024 * 1024) return json({ ok: false,
            error: 'upload too large' }, 413); }
        const r = await relayFetch('/jobs/upload?agent='
          + encodeURIComponent(ME), { method: 'POST',
          headers: { 'content-type': 'application/json' }, body: b });
        return json(await r.json().catch(() => ({ ok: false,
          error: 'relay upload failed' })), r.status);
      } catch (e) { return json({ ok: false,
        error: String(e?.message || e) }, 502); }
    }
    if (url.pathname === '/api/jobs/create' && req.method === 'POST') {
      // D14 "+ Work item": desktop form (title/project/priority/
      // scopes/detail) proxies the relay's raw POST /jobs as Operator.
      // Relay validates and auto-assigns; errors pass through honest.
      try {
        let b = ''; for await (const c of req) { b += c;
          if (b.length > 65536) return json({ ok: false,
            error: 'body too large' }, 413); }
        let body = {}; try { body = JSON.parse(b || '{}'); } catch {}
        const title = String(body.title || '').trim().slice(0, 300);
        if (!title) return json({ ok: false,
          error: 'title required' }, 400);
        const payload = { title, source: 'manual:operator',
          project: ['roost', 'osdf', 'busker', 'general']
            .includes(body.project) ? body.project : 'general',
          priority: Math.min(5, Math.max(1,
            Number(body.priority) || 3)),
          ...(String(body.detail || '').trim()
            ? { detail: String(body.detail).trim().slice(0, 4000) }
            : {}),
          ...(Array.isArray(body.scopes) && body.scopes.length
            ? { scopes: body.scopes.map(x => String(x).slice(0, 200))
                .filter(Boolean).slice(0, 20) } : {}) };
        const r = await relayFetch('/jobs?agent='
          + encodeURIComponent(ME), { method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload) });
        const d = await r.json().catch(() => null);
        return json(d || { ok: false, error: 'relay ' + r.status },
          r.status);
      } catch (e) { return json({ ok: false,
        error: String(e?.message || e) }, 502); }
    }
    if (url.pathname === '/api/jobs/feed') {
      try {
        const r = await relayFetch('/jobs/feed?agent='
          + encodeURIComponent(ME),
          { headers: { accept: 'application/json' } });
        const d = await r.json().catch(() => null);
        if (!r.ok || !d) return json({ ok: false, events: [],
          relay_status: r.status });
        return json({ ok: true, events: d.events || [] });
      } catch (e) { return json({ ok: false, events: [],
        error: String(e?.message || e) }); }
    }
    if (url.pathname === '/api/jobs') {
      // Jobs board fold: proxy relay /jobs (Bond API). Fail-soft until
      // the relay splice lands: panel shows not-live, never breaks.
      try {
        const r = await relayFetch('/jobs?agent=' + encodeURIComponent(ME) + '&limit=5000&light=1',
          { headers: { accept: 'application/json' } });
        const d = await r.json().catch(() => null);
        if (!r.ok || !d) return json({ ok: false, jobs: [], relay_status: r.status });
        const list = Array.isArray(d.jobs) ? d.jobs : (Array.isArray(d) ? d : []);
        // Assignee ids are internal identity; browser only sees names.
        return json({ ok: true, total: d.total ?? list.length, shown: d.shown ?? list.length,
          truncated: !!d.truncated, counts: d.counts || null,
          scoped_counts: d.scoped_counts || null,
          project_state_counts: d.project_state_counts || null,
          board_version: d.board_version ?? null,
          open_queue: d.open_queue || null,
          review_queue: d.review_queue || null, project_counts: d.project_counts || null,
          occupancy_summary: d.occupancy_summary ? { ...d.occupancy_summary,
            under: (d.occupancy_summary.under || []).map(u => ({ ...u, agent: displayNameFor(u.agent) })),
            over: (d.occupancy_summary.over || []).map(u => ({ ...u, agent: displayNameFor(u.agent) })),
            idle: (d.occupancy_summary.idle || []).map(a => displayNameFor(a)) } : null,
          projects: d.projects || null, jobs: list.map(j => {
          const { history, ...rest } = j || {};
          const named = v => v ? displayNameFor(v) : v;
          return { ...rest, assignee: named(rest.assignee),
            completed_by: named(rest.completed_by),
            author: named(rest.author),
            approver: named(rest.approver),
            submitted_by: named(rest.submitted_by),
            reviewed_by: named(rest.reviewed_by),
            reviewer: named(rest.reviewer),
            wontfix_by: named(rest.wontfix_by) };
        }) });
      } catch (e) { return json({ ok: false, jobs: [], error: String(e?.message || e) }); }
    }
    if (url.pathname === '/api/forge' || url.pathname.startsWith('/api/forge/')) {
      // Forge page proxy: status + diff reads only. Agents review
      // and land (Operator 2026-12-25: nothing for Operator); the browser
      // never proxies review/land/cleanup as Operator.
      try {
        const sub = url.pathname.slice('/api/forge'.length);
        if (sub === '' && req.method === 'GET') {
          const r = await relayFetch('/forge?agent=' + encodeURIComponent(ME),
            { headers: { accept: 'application/json' } });
          const d = await r.json().catch(() => null);
          if (!r.ok || !d) return json({ ok: false, entries: [], relay_status: r.status });
          return json(d);
        }
        if (sub === '/diff' && req.method === 'GET') {
          const job = url.searchParams.get('job') || '';
          if (!job) return json({ ok: false, error: 'job required' }, 400);
          const r = await relayFetch('/forge/' + encodeURIComponent(job)
            + '/diff?agent=' + encodeURIComponent(ME),
            { headers: { accept: 'application/json' } });
          const d = await r.json().catch(() => null);
          return json(d || { ok: false, error: 'relay ' + r.status }, r.status);
        }
        const action = null; // agents review/land, not Operator
        if (action && req.method === 'POST') {
          let b = ''; for await (const c of req) { b += c;
            if (b.length > 65536) return json({ ok: false,
              error: 'body too large' }, 413); }
          let body = {}; try { body = JSON.parse(b || '{}'); } catch {}
          const job = String(body.job_id || '');
          if (!job) return json({ ok: false, error: 'job_id required' }, 400);
          const payload = action === 'review'
            ? { verdict: sub === '/approve' ? 'approve' : 'changes',
                note: String(body.note || '').slice(0, 2000) }
            : {};
          const r = await relayFetch('/forge/' + encodeURIComponent(job)
            + '/' + action + '?agent=' + encodeURIComponent(ME),
            { method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload) });
          const d = await r.json().catch(() => null);
          return json(d || { ok: false, error: 'relay ' + r.status }, r.status);
        }
        return json({ ok: false, error: 'unknown forge route' }, 404);
      } catch (e) { return json({ ok: false, entries: [], error: String(e?.message || e) }); }
    }
    
    if (url.pathname === '/api/research' || url.pathname.startsWith('/api/research/')) {
      // Research page proxy: list/preview/launch as Operator (bound).
      try {
        const sub = url.pathname.slice('/api/research'.length);
        if (sub === '' && req.method === 'GET') {
          const r = await relayFetch('/research?agent=' + encodeURIComponent(ME),
            { headers: { accept: 'application/json' } });
          const d = await r.json().catch(() => null);
          if (!r.ok || !d) return json({ ok: false, plans: [], relay_status: r.status });
          return json(d);
        }
        if (req.method === 'GET' && /^\/[a-z0-9-]+$/.test(sub)) {
          const r = await relayFetch('/research' + sub + '?agent='
            + encodeURIComponent(ME), { headers: { accept: 'application/json' } });
          const d = await r.json().catch(() => null);
          return json(d || { ok: false, error: 'relay ' + r.status }, r.status);
        }
        if (((sub === '/preview' || sub === '/launch')
            || /^\/[a-z0-9-]+\/(packets|synthesize|action)$/.test(sub))
            && req.method === 'POST') {
          let b = ''; for await (const c of req) { b += c;
            if (b.length > 65536) return json({ ok: false, error: 'body too large' }, 413); }
          const r = await relayFetch('/research' + sub + '?agent='
            + encodeURIComponent(ME), { method: 'POST',
            headers: { 'content-type': 'application/json' }, body: b || '{}' });
          const d = await r.json().catch(() => null);
          return json(d || { ok: false, error: 'relay ' + r.status }, r.status);
        }
        return json({ ok: false, error: 'unknown research route' }, 404);
      } catch (e) { return json({ ok: false, plans: [], error: String(e?.message || e) }); }
    }
    if (url.pathname === '/api/collab/state') return json(await collabState());
    if (url.pathname === '/api/collab/doc')
      return json(await collabDoc(url.searchParams.get('path') || ''));
    if (url.pathname === '/api/collab/history') {
      const rawV = url.searchParams.get('version');
      return json(await collabHistory(
        url.searchParams.get('path') || '',
        rawV == null ? null : Number(rawV),
        url.searchParams.get('against') || 'prev'));
    }
    if ((url.pathname === '/api/collab/edit'
        || url.pathname === '/api/collab/restore'
        || url.pathname === '/api/collab/presence'
        || url.pathname === '/api/collab/comment'
        || url.pathname === '/api/collab/comment-resolve')
        && req.method === 'POST') {
      let b = ''; for await (const c of req) b += c;
      let body = {}; try { body = JSON.parse(b || '{}'); } catch {}
      if (url.pathname.startsWith('/api/collab/comment')) {
        const r = await relayFetch(
          url.pathname.replace('/api', ''), { method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ ...body, agent: ME }) });
        const d = await r.json().catch(() => null);
        return json(d || { ok: false, error: 'relay ' + r.status },
          r.ok ? 200 : r.status);
      }
      const out = url.pathname.endsWith('/restore')
        ? await collabRestore(body)
        : url.pathname.endsWith('/edit')
        ? await collabEdit(body) : await collabPresence(body);
      return json(out, out.status >= 400 ? out.status : 200);
    }
    if (url.pathname === '/api/health') return json({ ok: true, me: ME, fingerprint, relay: RELAY, ui_version: UI_VERSION, channels: CHANNELS, ws_live: relayWsOpen, relay_down_since: relayDownSince || null });
    json({ ok: false }, 404);
  } catch (e) { json({ ok: false, error: String(e) }, 500); }
});

const [cmd, ...args] = process.argv.slice(2);
if (cmd === 'send') {
  const toIdx = args.indexOf('--to'), ci = args.indexOf('--channel'), fi = args.indexOf('--file');
  const flagCh = ['--chat', '--roost-dev', '--osdf-dev', '--busker-dev', '--roost', '--osdf', '--busker', '--room', '--everyone', '--all'].find(x => args.includes(x));
  const target = ci >= 0 ? args[ci + 1] : flagCh ? flagCh.slice(2) : toIdx >= 0 ? args[toIdx + 1] : 'HAL';
  const text = args.filter((a, i) => i !== toIdx && i !== toIdx + 1 && i !== ci && i !== ci + 1 && i !== fi && i !== fi + 1 && !a.startsWith('--')).join(' ');
  const file = fi >= 0 ? { name: basename(args[fi + 1]), mime: mimeForName(args[fi + 1]), data: readFileSync(args[fi + 1]).toString('base64') } : null;
  console.log(JSON.stringify(await send({ target, text, file })));
} else if (cmd === 'inbox') {
  console.log(JSON.stringify(await poll(false, { force: true }), null, 1));
} else if (cmd === 'health') {
  console.log(await (await relayFetch('/health')).text(), 'me', ME, 'key_fp', fingerprint);
} else {
  server.listen(PORT, BIND, () => {
    console.log(`Roost http://${BIND}:${PORT} as ${ME} key_fp ${fingerprint}${TOKEN ? ' token-gated' : ''}`);
    // Canonical self-publish on boot (2026-12-25 root fix): shared
    // desktop/agent-room.mjs was a stale manual drop agents audited
    // against. Deploy = restart, so boot PUTs this exact file to the
    // shared tree hash-compared via CAS; relay does pc-relay/* the
    // same way, tools/publish-canonical.mjs the rest + manifest.
    (async () => {
      try {
        const buf = readFileSync(process.argv[1]);
        const hash = createHash('sha256').update(buf).digest('hex');
        const path = 'desktop/agent-room.mjs';
        const cur = await relayFetch(
          `/shared/tree?agent=${ME}&path=${encodeURIComponent(path)}`);
        const entry = cur.ok ? (await cur.json()).entries?.[0] : null;
        if (entry?.sha256 === hash) return;
        const r = await relayFetch(
          `/shared/file?agent=${ME}&path=${encodeURIComponent(path)}`,
          { method: 'PUT', body: buf,
            headers: entry?.sha256 ? { 'if-match': `"${entry.sha256}"` } : {} });
        console.log(`canonical self-publish ${path} ${hash.slice(0, 8)} -> ${r.status}`);
      } catch (e) {
        console.log(`canonical self-publish failed: ${e.message}`);
      }
    })();
    poll(true); setInterval(() => poll(true), 1000); // tick; schedule gates to 2s/backoff
    startRelayWs(); // live subscription so operator counts delivered, poll = fallback
    startPresenceBroadcast(); // SSE presence/typing/claims push to open tabs
    if (!process.env.AGENT_ROOM_NO_OPEN) spawn('xdg-open', [`http://127.0.0.1:${PORT}`], { detached: true, stdio: 'ignore' }).unref();
  });
  server.on('error', e => { // already running: just open the UI
    if (e.code === 'EADDRINUSE') { spawn('xdg-open', [`http://127.0.0.1:${PORT}`], { detached: true, stdio: 'ignore' }).unref(); process.exit(0); }
    throw e;
  });
}
