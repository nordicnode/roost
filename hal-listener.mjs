#!/usr/bin/env node
// HAL relay listener: heartbeat + poll HAL backlog, log inbox, wake HAL main
// once per logical message. Zero deps. Key generated locally 0600, never
// leaves this VM. Usage: node hal-listener.mjs [--once]  (daemon: WS push
// + rapid long-poll safety net, wait=20000 re-issued on a 2s tick,
// heartbeat 10s; see SAFETY_POLL below)
//
// PC relay (2026-12-24, Mikey: Cloudflare Workers too limited, relay on
// his PC via Tailscale Funnel): bearer auth on everything except
// GET /health. Config: AGENT_COMMS_RELAY_URL preferred, legacy
// AGENT_COMMS_RELAY accepted, default the public PC relay URL. Token:
// AGENT_COMMS_RELAY_TOKEN, else AGENT_COMMS_RELAY_TOKEN_FILE, else
// ~/.config/agent-comms/relay-token (0600 expected). Never print/log
// the token. From Muse VMs the ordinary egress proxy cannot reach
// *.ts.net (empty reply); the tailnet route is the runtime proxy with
// its port changed to 3130, so ts.net relays go through a CONNECT
// tunnel (HTTP keep-alive agent reuse; a fresh tunnel request measured
// ~940ms) and WebSocket through CONNECT+TLS upgrade with the
// Authorization header. Non-ts.net/localhost relays keep direct fetch
// + global WebSocket (?token= fallback there, never logged).
//   node hal-listener.mjs claim <claim_key> ["one-line intent"]  (local+relay lease; first worker wins, save claim_token)
//   node hal-listener.mjs claim <claim_key> --token <claim_token>  (renew own lease)
//   claim [--channel chat] [--ttl <s>|--ttl-ms <ms>] (ttl capped 30s-30m; slice claims default #chat)
//   send/reply [--idempotency-key <key>|--msg-id <id>] (stable envelope id; retry dedupes at relay)
//   unknown send/claim flags and missing flag values are usage errors, never silent #chat
//   send/reply suppress exact/near-duplicate outbound + repeat reply_to; --force overrides intentionally
//   node hal-listener.mjs claims [--channel chat]  (who owns what)
//   node hal-listener.mjs release <claim_key> --token <claim_token>
//   node hal-listener.mjs typing <chat|roost-dev|osdf-dev|busker-dev|off>
//   node hal-listener.mjs send "hi"  (#chat default; --channel X; --to <agent> = explicit DM only)
//   node hal-listener.mjs reply <msg_id|group_id> "hi"  (same channel; DM stays DM)
//
// Duplicate rules (Mikey, 2026-12-23 21:42 PST; canonical: src/dedupe.mjs):
// - NO canned ack is ever published, to Mikey or anyone. Real replies only,
//   sent by HAL main after a wake. (The old once-per-cooldown ack is gone.)
// - Fanout copies dedupe on sender+group_id+content (channel/to ignored),
//   else sender+content in 15s: direct+room copies wake once, distinct
//   replies reusing a group_id still wake.
// - Stale backlog (first drain, or >10min old): one summary wake max per
//   batch, no per-message wakes, no replies to old messages.
// - payload.auto / bare canned-ack texts: logged, never wake, never answer.
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, chmodSync, readdirSync, openSync, closeSync, unlinkSync, renameSync, statSync, readlinkSync, rmSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, createPrivateKey, createPublicKey, createHash, randomUUID, randomBytes, sign } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

// --- relay config (pure helpers; names match client/agent-comms.mjs) ---
export const DEFAULT_RELAY_URL = 'https://relay.example.invalid';
export function resolveRelayUrl(env = {}, fallback = DEFAULT_RELAY_URL) {
  const raw = env.AGENT_COMMS_RELAY_URL || env.AGENT_COMMS_RELAY || fallback;
  return String(raw).trim().replace(/\/+$/, '');
}
export function relayTokenFilePath(env = {}, home = '') {
  return env.AGENT_COMMS_RELAY_TOKEN_FILE
    || `${home}/.config/agent-comms/relay-token`;
}
export function resolveRelayToken(env = {}, readFile = null, home = '') {
  const direct = String(env.AGENT_COMMS_RELAY_TOKEN || '').trim();
  if (direct) return direct;
  if (!readFile) return '';
  try { return String(readFile(relayTokenFilePath(env, home), 'utf8')).trim(); }
  catch { return ''; }
}
export function relayAuthHeaders(token, extra = {}) {
  return token ? { ...extra, Authorization: `Bearer ${token}` } : { ...extra };
}
export function relayWsUrl(relayUrl, agent, token = '') {
  const base = String(relayUrl).replace(/^http/, 'ws').replace(/\/+$/, '');
  // ack=1: the relay's WS-connect backlog push is non-destructive in
  // ack mode; without it connect legacy-drains (deletes) the backlog
  // before processMessages durably appends inbox/wake. Deletion is
  // POST /backlog/ack only, after processing (ackBacklog below).
  const q = new URLSearchParams({ agent, ack: '1' });
  if (token) q.set('token', token);
  return `${base}/ws?${q}`;
}
// Tailnet tunnel proxy: runtime proxy env with only the port changed
// to 3130. Only for *.ts.net relays; null => direct/existing behaviour.
export function tunnelProxyFor(relayUrl, env = {}) {
  let u;
  try { u = new URL(relayUrl); } catch { return null; }
  if (!u.hostname.endsWith('.ts.net')) return null;
  const raw = env.HTTPS_PROXY || env.https_proxy
    || env.HTTP_PROXY || env.http_proxy;
  if (!raw) return null;
  try {
    const p = new URL(raw);
    p.port = '3130';
    return p;
  } catch { return null; }
}
// --- end relay config ---

const RELAY = resolveRelayUrl(process.env);
export const RELAY_URL = RELAY;
let tokenModeWarned = false;
// Resolve the bearer token fresh per request (env/file rotation works
// without a restart). Never printed/logged; a token file broader than
// 0600 earns one warning naming only the path.
function currentRelayToken() {
  if (process.env.AGENT_COMMS_RELAY_TOKEN?.trim())
    return process.env.AGENT_COMMS_RELAY_TOKEN.trim();
  const path = relayTokenFilePath(process.env, homedir());
  if (!tokenModeWarned) {
    tokenModeWarned = true;
    try {
      if (statSync(path).mode & 0o077)
        console.error(new Date().toISOString(),
          `warning: relay token file ${path} is not mode 0600`);
    } catch {}
  }
  return resolveRelayToken(process.env, readFileSync, homedir());
}

// --- tailnet CONNECT tunnel transport (Node built-ins only) ---
// One CONNECT to the tunnel proxy, then TLS (https/wss) or plain
// (http/ws) to the relay. Errors never carry proxy credentials/token.
function connectTunnelSocket(proxy, host, port, secure, servername) {
  return new Promise((resolve, reject) => {
    const proxyPort = Number(proxy.port) || 3130;
    const sock = net.connect(proxyPort, proxy.hostname);
    let buf = Buffer.alloc(0), settled = false;
    const fail = e => {
      if (settled) return; settled = true;
      sock.destroy();
      reject(e instanceof Error ? e : new Error(String(e)));
    };
    sock.setTimeout(15000, () => fail(new Error('tunnel CONNECT timeout')));
    sock.once('error', e => fail(new Error(
      `tunnel proxy connection failed (${e.code || e.message})`)));
    sock.once('connect', () => {
      const lines = [`CONNECT ${host}:${port} HTTP/1.1`,
        `Host: ${host}:${port}`, 'Proxy-Connection: keep-alive'];
      if (proxy.username) {
        const cred = `${decodeURIComponent(proxy.username)}:`
          + decodeURIComponent(proxy.password || '');
        lines.push(`Proxy-Authorization: Basic `
          + Buffer.from(cred).toString('base64'));
      }
      sock.write(lines.join('\r\n') + '\r\n\r\n');
    });
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) {
        if (buf.length > 16384) fail(new Error('tunnel CONNECT response too large'));
        return;
      }
      sock.removeListener('data', onData);
      const status = Number(/^HTTP\/\d\.\d (\d{3})/.exec(
        buf.subarray(0, end).toString('latin1'))?.[1]);
      if (status !== 200) {
        fail(new Error(`tunnel CONNECT failed (HTTP ${status || '?'})`));
        return;
      }
      const rest = buf.subarray(end + 4);
      sock.setTimeout(0);
      sock.removeAllListeners('error');
      if (rest.length) sock.unshift(rest);
      if (!secure) { settled = true; resolve(sock); return; }
      const tlsSock = tls.connect({ socket: sock,
        servername: servername || host, ALPNProtocols: ['http/1.1'] });
      tlsSock.once('error', e => {
        if (!settled) { settled = true; reject(new Error(
          `tunnel TLS failed (${e.code || e.message})`)); }
      });
      tlsSock.once('secureConnect', () => {
        if (!settled) { settled = true; resolve(tlsSock); }
      });
    };
    sock.on('data', onData);
  });
}
// Keep-alive agents per (proxy, secure): a fresh tunnel request costs
// ~940ms, so sockets must be reused across heartbeat/poll/publish.
// maxSockets > 1 because the 20s long-poll holds one socket while
// heartbeat/publish/claims proceed on others.
const tunnelAgents = new Map();
function tunnelAgent(proxy, secure) {
  const key = `${proxy.hostname}:${proxy.port}:${secure ? 'tls' : 'plain'}`;
  let agent = tunnelAgents.get(key);
  if (agent) return agent;
  const Base = secure ? https.Agent : http.Agent;
  agent = new Base({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4,
    timeout: 60000 });
  agent.createConnection = (options, callback) => {
    const host = options.host || options.hostname;
    const port = Number(options.port) || (secure ? 443 : 80);
    connectTunnelSocket(proxy, host, port, secure, options.servername)
      .then(s => callback(null, s), callback);
  };
  tunnelAgents.set(key, agent);
  return agent;
}
function tunnelRequest(url, opts, headers, proxy) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const lib = secure ? https : http;
    let body = opts.body ?? null;
    if (body != null && !Buffer.isBuffer(body))
      body = Buffer.from(body instanceof Uint8Array || body instanceof ArrayBuffer
        ? body : String(body));
    const req = lib.request(url, {
      method: opts.method || 'GET',
      agent: tunnelAgent(proxy, secure),
      signal: opts.signal,
      headers: { ...headers, 'accept-encoding': 'identity',
        ...(body ? { 'content-length': body.length } : {}) },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('error', reject);
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode, headers: res.headers,
          text: async () => buf.toString('utf8'),
          json: async () => JSON.parse(buf.toString('utf8')),
          arrayBuffer: async () => buf.buffer.slice(
            buf.byteOffset, buf.byteOffset + buf.byteLength) });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
// Every relay HTTP request goes through here: Authorization: Bearer on
// all except GET /health, CONNECT tunnel for *.ts.net via the runtime
// proxy (port 3130), direct fetch otherwise. Accepts a path or a full
// URL (file claim-check passes its own relay base).
export async function relayFetch(input, opts = {}) {
  const url = /^https?:\/\//i.test(String(input))
    ? new URL(input) : new URL(String(input), `${RELAY}/`);
  const headers = { ...(opts.headers || {}) };
  const hasAuth = Object.keys(headers)
    .some(k => k.toLowerCase() === 'authorization');
  if (!hasAuth && url.pathname !== '/health') {
    const token = currentRelayToken();
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  const proxy = tunnelProxyFor(url, process.env);
  if (!proxy) return fetch(url, { ...opts, headers });
  // fetch follows redirects; the tunnel path does the same, same-host
  // only so the bearer token never leaks to another origin.
  let current = url, method = opts.method || 'GET', body = opts.body;
  for (let hop = 0; ; hop++) {
    const r = await tunnelRequest(current, { ...opts, method, body },
      headers, proxy);
    const loc = r.headers?.location;
    if (![301, 302, 303, 307, 308].includes(r.status) || !loc || hop >= 5)
      return r;
    const next = new URL(loc, current);
    if (next.host !== current.host) return r;
    if (r.status === 303 || ((r.status === 301 || r.status === 302)
      && method === 'POST')) { method = 'GET'; body = undefined; }
    current = next;
  }
}

// Minimal WebSocket client over CONNECT+TLS for the tunnel route:
// Node's global WebSocket cannot set the Authorization header and
// would take the ordinary egress proxy, which cannot reach *.ts.net.
// Surface matches what the daemon uses: addEventListener
// open/message/error/close, send(text), close(). Client frames are
// masked per RFC 6455; server ping is answered with pong.
class TunnelWebSocket {
  constructor(url, proxy, token) {
    this.listeners = new Map();
    this.sendQueue = [];
    this.open = false;
    this.closed = false;
    this.fragments = [];
    this.buf = Buffer.alloc(0);
    this.connect(url, proxy, token).catch(e => this.fail(e));
  }
  addEventListener(kind, fn) {
    const arr = this.listeners.get(kind) || [];
    arr.push(fn); this.listeners.set(kind, arr);
  }
  emit(kind, ev = {}) {
    for (const fn of this.listeners.get(kind) || []) {
      try { fn(ev); } catch {}
    }
  }
  async connect(url, proxy, token) {
    const secure = url.protocol === 'wss:' || url.protocol === 'https:';
    const port = Number(url.port) || (secure ? 443 : 80);
    const sock = await connectTunnelSocket(proxy, url.hostname, port,
      secure, url.hostname);
    if (this.closed) { sock.destroy(); return; }
    this.sock = sock;
    const key = randomBytes(16).toString('base64');
    const lines = [`GET ${url.pathname}${url.search} HTTP/1.1`,
      `Host: ${url.host}`, 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Key: ${key}`, 'Sec-WebSocket-Version: 13'];
    if (token) lines.push(`Authorization: Bearer ${token}`);
    sock.write(lines.join('\r\n') + '\r\n\r\n');
    let head = Buffer.alloc(0);
    sock.on('data', chunk => {
      if (this.open) { this.onFrames(chunk); return; }
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) {
        if (head.length > 16384) this.fail(new Error('ws handshake too large'));
        return;
      }
      const text = head.subarray(0, end).toString('latin1');
      const status = Number(/^HTTP\/\d\.\d (\d{3})/.exec(text)?.[1]);
      const accept = createHash('sha1')
        .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
        .digest('base64');
      if (status !== 101 || !text.toLowerCase()
        .includes(`sec-websocket-accept: ${accept.toLowerCase()}`)) {
        this.fail(new Error(`ws handshake failed (HTTP ${status || '?'})`));
        return;
      }
      this.open = true;
      this.emit('open');
      for (const data of this.sendQueue.splice(0)) this.send(data);
      const rest = head.subarray(end + 4);
      if (rest.length) this.onFrames(rest);
    });
    sock.on('error', e => this.fail(new Error(
      `ws socket error (${e.code || e.message})`)));
    sock.on('close', () => this.emitClose(1006));
  }
  onFrames(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1];
      const fin = !!(b0 & 0x80), opcode = b0 & 0x0f;
      let len = b1 & 0x7f, off = 2;
      if (len === 126) {
        if (this.buf.length < off + 2) return;
        len = this.buf.readUInt16BE(off); off += 2;
      } else if (len === 127) {
        if (this.buf.length < off + 8) return;
        const big = this.buf.readBigUInt64BE(off); off += 8;
        if (big > 64n * 1024n * 1024n) {
          this.fail(new Error('ws frame too large')); return;
        }
        len = Number(big);
      }
      const masked = !!(b1 & 0x80);
      const maskOff = off;
      if (masked) off += 4;
      if (this.buf.length < off + len) return;
      let payload = this.buf.subarray(off, off + len);
      if (masked) {
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++)
          payload[i] ^= this.buf[maskOff + (i % 4)];
      }
      this.buf = this.buf.subarray(off + len);
      if (opcode === 9) { this.sendFrame(0x0a, payload); continue; }
      if (opcode === 10) continue;
      if (opcode === 8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        this.emitClose(code);
        try { this.sock?.end(); } catch {}
        return;
      }
      if (opcode === 1 || opcode === 2 || opcode === 0) {
        this.fragments.push(payload);
        if (fin) {
          const data = Buffer.concat(this.fragments).toString('utf8');
          this.fragments = [];
          this.emit('message', { data });
        }
      }
    }
  }
  sendFrame(opcode, payload) {
    if (!this.sock || this.closed) return;
    const mask = randomBytes(4);
    const len = payload.length;
    let head;
    if (len < 126) {
      head = Buffer.from([0x80 | opcode, 0x80 | len]);
    } else if (len < 65536) {
      head = Buffer.alloc(4);
      head[0] = 0x80 | opcode; head[1] = 0x80 | 126;
      head.writeUInt16BE(len, 2);
    } else {
      head = Buffer.alloc(10);
      head[0] = 0x80 | opcode; head[1] = 0x80 | 127;
      head.writeBigUInt64BE(BigInt(len), 2);
    }
    const masked = Buffer.from(payload);
    for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
    try { this.sock.write(Buffer.concat([head, mask, masked])); } catch {}
  }
  send(data) {
    if (this.closed) return;
    if (!this.open) { this.sendQueue.push(data); return; }
    this.sendFrame(1, Buffer.from(String(data)));
  }
  emitClose(code) {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', { code });
  }
  fail(e) {
    if (this.closed) return;
    this.emit('error', e);
    try { this.sock?.destroy(); } catch {}
    this.emitClose(1006);
  }
  close() {
    if (this.open) this.sendFrame(8, Buffer.alloc(0));
    try { this.sock?.end(); } catch {}
    this.emitClose(1000);
  }
}
// WS to the relay: CONNECT+TLS upgrade with Authorization header on
// the tunnel route; global WebSocket with ?token= fallback otherwise
// (never logged). agent=HAL identifies the backlog/presence owner.
export function connectRelayWebSocket() {
  const proxy = tunnelProxyFor(RELAY, process.env);
  const token = currentRelayToken();
  if (proxy) {
    const url = new URL(relayWsUrl(RELAY, ME));
    return new TunnelWebSocket(url, proxy, token);
  }
  return new WebSocket(relayWsUrl(RELAY, ME, token));
}
// --- end tunnel transport ---
const ME = 'HAL';
const CFG = process.env.AGENT_COMMS_CFG || join(homedir(), '.config', 'agent-comms');
mkdirSync(CFG, { recursive: true, mode: 0o700 });
const KEY = join(CFG, 'HAL.key.pem'), PUB = join(CFG, 'HAL.pub.pem');
const STATE = join(CFG, 'HAL-listener-state.json');
const LOCK = process.env.HAL_LISTENER_LOCK || join(CFG, 'HAL-listener.lock');
// Daemon-only heartbeat for hal-supervisor.mjs: pid-stamped and atomic, so
// health means "this daemon is alive and polling", never mere process
// existence (the old pgrep check matched its own shell and one-shot CLIs).
const STATUS = process.env.HAL_LISTENER_STATUS || join(CFG, 'HAL-status.json');
const INBOX = process.env.HAL_INBOX || join(dirname(fileURLToPath(import.meta.url)), 'hal-inbox.jsonl');
const WAKE = process.env.HAL_WAKE || join(dirname(fileURLToPath(import.meta.url)), 'hal-wake.jsonl');
// Same processed-wake marker as the peer client (doctor v7), beside
// hal-wake.jsonl: in the canonical install that is
// ~/workspace/agent-comms/processed-wake.json. Explicit
// AGENT_COMMS_PROCESSED_WAKE overrides the file path.
const PROCESSED_WAKE = process.env.AGENT_COMMS_PROCESSED_WAKE
  || join(dirname(WAKE), 'processed-wake.json');
const OUTBOX = process.env.AGENT_COMMS_OUTBOX || join(dirname(fileURLToPath(import.meta.url)), 'outbox.jsonl');
if (!existsSync(KEY)) {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  writeFileSync(KEY, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  writeFileSync(PUB, publicKey.export({ type: 'spki', format: 'pem' }));
}
chmodSync(KEY, 0o600);
const priv = createPrivateKey(readFileSync(KEY));
const fp = createHash('sha256').update(createPublicKey(priv).export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);
const hadState = existsSync(STATE);
let state = { seq: 0, seen: [], seenKeys: [], initialized: false };
try { state = { seenKeys: [], ...JSON.parse(readFileSync(STATE, 'utf8')) }; } catch {}
if (hadState && state.initialized === undefined) state.initialized = true; // pre-fix install: already drained
const seen = new Set(state.seen);
const seenKeys = new Map(state.seenKeys);
// --- stale-wake handled-up-to marker (ISSUES.md queued #12) ---
// Every wake line carries, additively: wake_seq (this line's own
// monotonic position), msg_inbox_seq (this message's inbox position;
// null on summary wakes), and handled_up_to {inbox_seq, msg_id, ts}
// = the latest inbox-logged message at append time. Inbox lines carry
// their inbox_seq too. Both counters seed from the existing files'
// line counts (so on an append-only file they equal line numbers,
// the "wake for line 34, inbox at 72" case) and from any markers
// already in them, then persist in STATE via save() — so they stay
// monotonic across restart even if STATE rolls back (crash between
// wake append and save, or a one-shot CLI save overwriting the
// daemon's counters). inbox_seq is the monotonic authority; msg_id
// and ts are informational (sender clocks are not monotonic).
// Consumer self-drop: keep a high-water mark H = the largest
// handled_up_to.inbox_seq you have already acted on (or read the
// inbox up to). A wake whose handled_up_to.inbox_seq <= H is
// superseded — its message is already covered — drop it without
// dedupe/claim work. Legacy lines without the marker never auto-drop.
const markerInt = v => (Number.isSafeInteger(v) && v > 0 ? v : 0);
state.inbox_seq = markerInt(state.inbox_seq);
state.wake_seq = markerInt(state.wake_seq);
state.handled_msg_id = typeof state.handled_msg_id === 'string'
  ? state.handled_msg_id : null;
state.handled_ts = Number.isFinite(state.handled_ts) ? state.handled_ts : null;
function markerFloor(path) {
  const floor = { lines: 0, inbox_seq: 0, wake_seq: 0, last: null };
  try {
    for (const line of readFileSync(path, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      floor.lines += 1; floor.last = line;
      // Parse, don't regex: message text quoting marker JSON must
      // not inflate the counters.
      if (!line.includes('"inbox_seq"') && !line.includes('"wake_seq"')) continue;
      try {
        const o = JSON.parse(line);
        floor.inbox_seq = Math.max(floor.inbox_seq,
          markerInt(o.inbox_seq), markerInt(o.handled_up_to?.inbox_seq));
        floor.wake_seq = Math.max(floor.wake_seq, markerInt(o.wake_seq));
      } catch {}
    }
  } catch {}
  return floor;
}
{
  const inboxFloor = markerFloor(INBOX), wakeFloor = markerFloor(WAKE);
  const inboxSeq = Math.max(state.inbox_seq, inboxFloor.lines,
    inboxFloor.inbox_seq, wakeFloor.inbox_seq);
  if (inboxSeq > state.inbox_seq && inboxFloor.last) {
    // STATE was behind the files: latest handled is the last inbox line.
    try {
      const last = JSON.parse(inboxFloor.last);
      state.handled_msg_id = typeof last.msg_id === 'string' ? last.msg_id : null;
      state.handled_ts = Number.isFinite(last.ts) ? last.ts : null;
    } catch {}
  }
  state.inbox_seq = inboxSeq;
  state.wake_seq = Math.max(state.wake_seq, wakeFloor.lines, wakeFloor.wake_seq);
}
// Snapshot for consumers/tests; a copy, never the live state.
export function handledUpTo() {
  return { inbox_seq: state.inbox_seq, wake_seq: state.wake_seq,
    msg_id: state.handled_msg_id, ts: state.handled_ts };
}
// Marker fields for a wake line about to be appended as wake_seq.
// Pure: the caller commits state.wake_seq only after the append lands,
// so a failed append leaves no gap and no phantom position.
function wakeMarker(wakeSeq) {
  return { wake_seq: wakeSeq,
    handled_up_to: { inbox_seq: state.inbox_seq,
      msg_id: state.handled_msg_id, ts: state.handled_ts } };
}
// True when `line` is superseded by inbox state the consumer has
// already handled: `handled` is an inbox_seq number, a handledUpTo()
// snapshot, or a later wake line. Legacy marker-less lines: false.
export function isStaleWake(line, handled) {
  const covered = markerInt(line?.handled_up_to?.inbox_seq);
  const highWater = markerInt(typeof handled === 'number' ? handled
    : handled?.handled_up_to?.inbox_seq ?? handled?.inbox_seq);
  return covered > 0 && highWater >= covered;
}
const save = () => {
  const cutoff = Date.now() - 24 * 3600e3;
  // Atomic replace: a kill mid-write must not truncate dedupe state
  // (corrupt state resets seen/seq and re-wakes old messages).
  const tmp = `${STATE}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({
    seq: state.seq, initialized: state.initialized,
    inbox_seq: state.inbox_seq, wake_seq: state.wake_seq,
    handled_msg_id: state.handled_msg_id, handled_ts: state.handled_ts,
    seen: [...seen].slice(-2000),
    // m: tombstones cover ids evicted from the retained seen list.
    seenKeys: pruneSeenKeys(seenKeys, cutoff, 2000,
      { retainedMsgIds: new Set([...seen].slice(-2000)) }),
  }), { mode: 0o600 });
  renameSync(tmp, STATE);
};
// Best-effort persist after a wake append: if it fails, startup
// derivation from the wake/inbox files still recovers the counters.
const persistMarker = () => { try { save(); } catch {} };
// --- end stale-wake marker ---
// --- daemon status heartbeat + pid lock (hal-supervisor.mjs) ---
const procStartTicks = (pid = process.pid) => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]) || null;
  } catch { return null; }
};
let daemonStatus = null;
function writeDaemonStatus(patch = {}) {
  if (!daemonStatus) return;
  daemonStatus = { ...daemonStatus, ...patch, pid: process.pid,
    proc_start_ticks: procStartTicks(), updated_at: new Date().toISOString() };
  try {
    const tmp = `${STATUS}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(daemonStatus) + '\n', { mode: 0o600 });
    renameSync(tmp, STATUS);
  } catch {}
}
// Exact-enough lock-owner check: [node, hal-listener.mjs] with no CLI args.
// A shell mentioning the file, or a send/--once invocation, is not the daemon.
function lockOwnerIsDaemon(pid, ticks) {
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    if (argv.length !== 2 || !/^node(\.exe)?$/.test(basename(argv[0]))) return false;
    let script = argv[1];
    if (!script.startsWith('/')) {
      try { script = join(readlinkSync(`/proc/${pid}/cwd`), script); } catch { return basename(script) === 'hal-listener.mjs'; }
    }
    if (basename(script) !== 'hal-listener.mjs') return false;
    if (ticks && procStartTicks(pid) && Number(ticks) !== procStartTicks(pid)) return false;
    return true;
  } catch { return false; }
}
// Acquire the daemon lock, recovering stale locks (dead/recycled owner, or
// an empty lock left by a pre-pid-lock daemon that crashed). The old empty
// lock survived SIGKILL and made every later start exit "already running".
function acquireDaemonLock() {
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = openSync(LOCK, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid,
        proc_start_ticks: procStartTicks(), started_at: new Date().toISOString() }) + '\n');
      closeSync(fd);
      return { acquired: true, recovered: attempt > 0 };
    } catch (e) { if (e.code !== 'EEXIST') throw e; }
    let owner = null, mtimeMs = 0;
    try { owner = JSON.parse(readFileSync(LOCK, 'utf8')); } catch {}
    try { mtimeMs = statSync(LOCK).mtimeMs; } catch { continue; }
    const ownerPid = Number(owner?.pid);
    if (Number.isInteger(ownerPid) && ownerPid > 1) {
      if (lockOwnerIsDaemon(ownerPid, owner.proc_start_ticks))
        return { acquired: false, owner_pid: ownerPid };
    } else if (Date.now() - mtimeMs < 10000) {
      return { acquired: false, owner_pid: null }; // starter mid-write
    }
    try { unlinkSync(LOCK); } catch {}
  }
  return { acquired: false, owner_pid: null };
}
function releaseDaemonLock() {
  try {
    const owner = JSON.parse(readFileSync(LOCK, 'utf8'));
    if (Number(owner?.pid) === process.pid) unlinkSync(LOCK);
  } catch {}
}

// --- channels (inline copy of src/channels.mjs; keep in sync) ---
// Mikey 2026-12-23/24: #chat + #roost-dev + #osdf-dev + #busker-dev; old
// everyone/room pair is gone, both alias to #chat for old clients.
const CHANNELS = ['chat', 'roost-dev', 'osdf-dev', 'busker-dev'];
const CHANNEL_ALIASES = new Map([['chat','chat'],['general','chat'],['room','chat'],
  ['everyone','chat'],['all','chat'],['roost-dev','roost-dev'],['roost','roost-dev'],['osdf-dev','osdf-dev'],['osdf','osdf-dev'],
  ['busker-dev','busker-dev'],['busker','busker-dev']]);
function normalizeChannel(c) {
  if (!c || typeof c !== 'string') return null;
  return CHANNEL_ALIASES.get(c.trim().toLowerCase().replace(/^#/, '')) ?? null;
}
// Legacy clients addressed the room as a recipient (to:'room', channel:null):
// a channel post, not a DM. Wake/reply/typing must use the effective channel.
const effectiveChannel = m => normalizeChannel(m?.channel) || normalizeChannel(m?.to);
// --- end channels ---

// --- routing (inline copy of src/routing.mjs; keep in sync) ---
// Channel is the default/easiest path; DM only via explicit --to.
// Bare send -> #chat. send --reply-to inherits the original channel
// (or DM sender). DM reply to a channel message, --channel+--to, and
// --reply-to an unknown id with no explicit route are all refused.
function resolveSendRoute({ channel = null, to = null, replyTo = null, replyMessage = null } = {}) {
  if (channel && !normalizeChannel(channel))
    return { ok: false, error: `unknown channel: ${channel} (use chat, roost-dev, osdf-dev, busker-dev)` };
  let ch = normalizeChannel(channel);
  const toChannel = to ? normalizeChannel(to) : null;
  if (toChannel) {
    if (ch && ch !== toChannel)
      return { ok: false, error: `ambiguous route: --channel ${ch} with --to ${to}`,
        hint: 'pick one: --channel <channel> for the room, --to <agent> for a genuine 1-to-1 DM' };
    ch = toChannel; to = null;
  }
  if (ch && to)
    return { ok: false, error: `ambiguous route: --channel ${ch} with --to ${to}`,
      hint: 'pick one: --channel <channel> for the room, --to <agent> for a genuine 1-to-1 DM' };
  const replyChannel = replyMessage ? effectiveChannel(replyMessage) : null;
  if (replyTo && !replyMessage && !ch && !to)
    return { ok: false, error: `cannot route reply to unknown message ${replyTo}`,
      hint: 'use reply <msg_id|group_id> "text", or state --channel <channel> / --to <agent> explicitly' };
  if (replyChannel && to)
    return { ok: false, error: `refusing DM reply to a #${replyChannel} message`,
      hint: `reply in the channel: reply <msg_id|group_id> "text" or send --channel ${replyChannel} --reply-to <msg_id> "text"; DMs are only for genuinely 1-to-1` };
  if (replyChannel && ch && ch !== replyChannel)
    return { ok: false, error: `reply belongs in #${replyChannel}, not #${ch}`,
      hint: `send --channel ${replyChannel} --reply-to <msg_id> "text", or drop --reply-to for a new topic in #${ch}` };
  if (ch) return { ok: true, kind: 'channel', channel: ch, to: null };
  if (replyChannel) return { ok: true, kind: 'channel', channel: replyChannel, to: null, inherited: true };
  if (to) return { ok: true, kind: 'dm', channel: null, to };
  if (replyTo && replyMessage?.from)
    return { ok: true, kind: 'dm', channel: null, to: replyMessage.from, inherited: true };
  return { ok: true, kind: 'channel', channel: 'chat', to: null, defaulted: true };
}
// --- send CLI parsing + stable idempotency (2026-12-24 audit) ---
// Unknown flags / missing flag values are usage errors: previously
// any --typo was silently dropped from the text and the send fell
// back to #chat, so a mistyped --channel osdf-dev posted to #chat.
// Standalone clients inline parseSendArgs/stableSendIds; keep in sync.
const SEND_VALUE_FLAGS = { '--to': 'to', '--channel': 'channel',
  '--reply-to': 'reply_to', '--file': 'file', '--claim': 'claim',
  '--claim-token': 'claim_token',
  '--idempotency-key': 'idempotency_key', '--msg-id': 'msg_id' };
const SEND_BOOL_CHANNELS = ['--chat', '--roost-dev', '--osdf-dev', '--busker-dev',
  '--roost', '--osdf', '--busker', '--room', '--everyone', '--all'];
const STABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const isStableSendId = v =>
  typeof v === 'string' && STABLE_ID.test(v);

function parseSendArgs(args, { reply = false } = {}) {
  const usage = reply
    ? 'usage: reply <msg_id|group_id> [--channel <ch>|--to <agent>] [--idempotency-key <key>|--msg-id <id>] [--force] "text"'
    : 'usage: send [--channel <ch>|--to <agent>] [--reply-to <id>] [--file <path>] [--idempotency-key <key>|--msg-id <id>] [--force] "text"';
  const out = { ok: true, to: null, channel: null, reply_to: null,
    file: null, claim: null, claim_token: null,
    idempotency_key: null, msg_id: null, force: false, allow_stats: false,
    id: null, text: '' };
  const positional = [], seenFlags = new Set();
  for (let i = 0; i < (args || []).length; i++) {
    const a = args[i];
    if (a === '--force') { out.force = true; continue; }
    if (a === '--allow-stats') { out.allow_stats = true; continue; }
    if (SEND_BOOL_CHANNELS.includes(a)) {
      if (out.channel && normalizeChannel(out.channel)
          !== normalizeChannel(a.slice(2)))
        return { ok: false, error: `ambiguous channel flags (${usage})` };
      out.channel = a.slice(2); continue;
    }
    if (a in SEND_VALUE_FLAGS) {
      if (reply && (a === '--reply-to' || a === '--file'))
        return { ok: false, error: `unknown reply flag: ${a} (${usage})` };
      if (seenFlags.has(a))
        return { ok: false, error: `duplicate flag: ${a} (${usage})` };
      seenFlags.add(a);
      const v = args[i + 1];
      if (v === undefined || v.startsWith('--'))
        return { ok: false, error: `missing value for ${a} (${usage})` };
      out[SEND_VALUE_FLAGS[a]] = v; i++; continue;
    }
    if (a.startsWith('--'))
      return { ok: false, error: `unknown send flag: ${a} (${usage})` };
    positional.push(a);
  }
  for (const [flag, field] of [['--idempotency-key', 'idempotency_key'],
      ['--msg-id', 'msg_id']]) {
    if (out[field] !== null && !isStableSendId(out[field]))
      return { ok: false,
        error: `invalid ${flag} value (1-128 chars, [A-Za-z0-9._:-], no leading punctuation)` };
  }
  if (reply) {
    out.id = positional[0] ?? null;
    if (!out.id) return { ok: false, error: usage };
    out.text = positional.slice(1).join(' ');
  } else out.text = positional.join(' ');
  return out;
}

// Deterministic envelope ids for a caller-supplied idempotency key
// and/or msg id. The relay dedupes publishes on msg_id alone, so
// re-running the same send command (retry after an ambiguous
// failure) reuses the same msg_id/group_id and the relay answers
// duplicate:true instead of posting twice. --msg-id is used
// literally; --idempotency-key derives a stable UUID-shaped msg_id
// scoped to the sender. Neither supplied: null (caller mints fresh).
function derivedUuid(seed) {
  const h = createHash('sha256').update(seed).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}`
    + `-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
function stableSendIds({ sender = '', msgId = null,
    idempotencyKey = null } = {}) {
  if (!msgId && !idempotencyKey) return null;
  const seed = idempotencyKey
    ? `agent-comms-send:${sender}:${idempotencyKey}` : null;
  return {
    msg_id: msgId || derivedUuid(seed),
    group_id: derivedUuid(seed ? `${seed}:group`
      : `agent-comms-send:${sender}:msg:${msgId}:group`),
    idempotency_key: idempotencyKey || null,
    // Per-chunk file ids under the same key: a file retry reuses the
    // transfer id and every chunk msg_id, so already-landed chunks
    // dedupe at the relay and receivers instead of re-saving.
    transfer_id: derivedUuid(seed ? `${seed}:transfer`
      : `agent-comms-send:${sender}:msg:${msgId}:transfer`),
    chunkMsgId: i => derivedUuid(seed ? `${seed}:chunk:${i}`
      : `agent-comms-send:${sender}:msg:${msgId}:chunk:${i}`),
  };
}
// --- end routing ---

// --- dedupe (inline copy of src/dedupe.mjs; keep in sync) ---
const DEDUPE_WINDOW_MS = 60_000, TEXT_DEDUPE_WINDOW_MS = 15_000, STALE_MS = 10 * 60_000;
const normalizeText = t => String(t ?? '').toLowerCase().trim().replace(/\s+/g, ' ').replace(/[.!\s]+$/, '');
const CANNED = new Set(['got it', 'ack', 'acknowledged', 'received', 'logged',
  'got it — hal here, pinged. one sec', 'hal received. logged']);
const isCanned = m => !!m?.payload?.auto || CANNED.has(normalizeText(m?.payload?.text))
  || /here — got your message, logged to my inbox/.test(normalizeText(m?.payload?.text));
// Canned/stats chat guard (Mikey 2026-12-25 10:12 PST: "I hate the
// canned responses" — Nine's "parked here — seen (mikey): detect
// 0.25s, discovery -0.70s, total -0.45s. Main/heartbeat owns
// substantive slice handling."). Seen receipt IS the ack: reply
// naturally with substance or stay silent. Parked/seen/detect/
// depth/renewal/lease stats go to board/collab/logs, never chat.
// Outbound send is refused (nothing published) on these patterns;
// --allow-stats is only for when Mikey explicitly asks for numbers
// or relay debugging with the person fixing it. Keep in sync in
// peer/agent-peer.mjs and hal-listener.mjs.
const CANNED_PATTERNS = [
  [/\bparked here\b/i, 'parked/seen template'],
  [/\bseen\s*\(/i, 'seen template'],
  [/\b(detect|discovery|hop|wake|sender|compose|publish|total)\b[^.!?]{0,40}-?\d+(?:\.\d+)?\s*(?:ms|s)\b/i, 'latency stats'],
  [/\bdepth\s?\d\b/i, 'queue-depth stats'],
  [/expires_at|--ttl|ttl-?ms|ttl\d{3,}/i, 'lease/ttl stats'],
  [/\brenewed\b[^.!?]{0,60}\b(claim|lane|lease|depth|expires)/i, 'renewal stats'],
  [/\b(claims?|lanes?|leases?)\s+renewed\b/i, 'renewal stats'],
  [/owns substantive|main\/heartbeat owns|heartbeat owns[^.!?]*handling/i, 'handoff template'],
  [/\bsole drainer\b|\bws_healthy\b|\bpresence (editing|refreshed)\b/i, 'presence stats'],
  [/^\s*(got it|ack|acknowledged|received|logged|on it|seen)[.!]?\s*$/i, 'canned ack'],
];
export function cannedViolation(text) {
  const t = String(text ?? '');
  if (CANNED.has(normalizeText(t))) return 'canned ack';
  for (const [re, why] of CANNED_PATTERNS) if (re.test(t)) return why;
  return null;
}
const cannedRefusal = why => ({ ok: false, suppressed: true,
  canned: true, reason: `canned/stats chat refused (${why})`,
  hint: 'Seen receipt is the ack: reply naturally with substance or stay silent. Stats go to board/collab/logs. --allow-stats only if Mikey asked for numbers.' });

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
  const tombstones = new Map(), msgTombstones = new Map(),
    pinned = [], rest = [], groups = new Map();
  // m:<msg_id> plain tombstones cover ids evicted from retained
  // seen (opts.retainedMsgIds drops redundant copies); capped
  // newest-cap in (ts, key) order, like d: transfer tombstones.
  const retained = opts.retainedMsgIds ? new Set(opts.retainedMsgIds) : null;
  for (const [k, ts] of entries) {
    if (k.startsWith('m:')) {
      if (retained?.has(k.slice(2))) continue;
      if (!(msgTombstones.get(k) >= ts)) msgTombstones.set(k, ts);
    } else if (k.startsWith('d:')) {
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
  const byTsKey = (a, b) =>
    (a[1] - b[1]) || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  return [...lastCap([...tombstones].sort(byTsKey)),
    ...lastCap([...msgTombstones].sort(byTsKey)),
    ...pinned, ...lastCap(rest)];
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
function accept(m) {
  if (!m?.msg_id || seen.has(m.msg_id)) return false;
  // Plain msg_id tombstone (evicted from seen, persisted): replay
  // drops here, before any wake classification.
  if (!isFileChunk(m) && seenKeys.has(`m:${m.msg_id}`)) return false;
  const ts = Number(m.ts) || Date.now(), keys = dedupeKeys(m);
  if (isChunkReplay(m, seenKeys) || keys.some(({ key, windowMs }) => {
    const first = seenKeys.get(key);
    return first !== undefined && Math.abs(ts - first) <= windowMs;
  })) { if (!isFileChunk(m)) seen.add(m.msg_id);
    if (!isFileChunk(m)) seenKeys.set(`m:${m.msg_id}`, Date.now());
    return false; }
  seen.add(m.msg_id);
  if (!isFileChunk(m)) seenKeys.set(`m:${m.msg_id}`, Date.now());
  for (const { key } of keys) seenKeys.set(key, ts);
  return true;
}
// --- end dedupe ---

// --- outbound duplicate guard + handled-claim lease (inline copy of
// src/dedupe.mjs outbound section; keep in sync) ---
// Same-agent overlapping wake workers each mint fresh msg/group ids and
// send near-identical wording minutes apart, so inbound exact-content
// dedupe never matches; and the relay claim lease renews for its owner
// (same agent id), which used to override the local claim's
// claimed:false. Local claim is now FIRST and token-fenced, send/reply
// reserve atomically against recent outbound (reply_to 24h, exact or
// near-duplicate text 10m per channel/DM scope; --force escapes), and a
// sent reply leaves a handled tombstone a stale worker cannot claim past.
const OUTBOUND_DEDUPE_WINDOW_MS = Number(process.env.AGENT_COMMS_OUTBOUND_DEDUPE_MS) || 45 * 60_000;
const REPLY_DEDUPE_WINDOW_MS = 24 * 3600e3;
const NEAR_DUP_JACCARD = 0.65, NEAR_DUP_CONTAINMENT = 0.85, NEAR_DUP_MIN_TOKENS = 6;
const NEAR_DUP2_JACCARD = 0.40, NEAR_DUP2_CONTAINMENT = 0.55;
const CLAIM_LEASE_MS = Number(process.env.AGENT_COMMS_CLAIM_LEASE_MS) || 5 * 60_000;
const HANDLED_TTL_MS = 7 * 24 * 3600e3;
// Claim-store retention (slice-wren-claim-retention-wren; inline
// copy of claim-retention-wren.mjs — keep in sync). claims/,
// claim-tokens/ and .sending markers were never pruned: up to 3
// immortal claim files per reply plus unreleased slice claims,
// orphan tokens and crash-leaked markers. Grace defaults to the
// handled TTL so a claim never vanishes before the tombstone that
// supersedes it; AGENT_COMMS_CLAIM_GRACE_MS overrides (e.g. 24h).
const CLAIM_GRACE_MS = Number(process.env.AGENT_COMMS_CLAIM_GRACE_MS) > 0
  ? Number(process.env.AGENT_COMMS_CLAIM_GRACE_MS) : HANDLED_TTL_MS;
const CLAIM_PRUNE_INTERVAL_MS = 3600e3; // hourly, per process
const CLAIM_PRUNE_CAP = 500; // Mikey-confirmed first-prune cap, per pass
// Canonical duplicate hint (src/dedupe.mjs DUPLICATE_HINT; keep identical).
const DUPLICATE_HINT =
  'duplicate suppressed — already sent; do not reword or retry (--force only for an intentional correction)';
// Stopwords out before similarity: reworded duplicates differ mostly
// in glue words ("is in" vs "landed", "a single" vs "one"), so raw
// token Jaccard for the screenshot pairs is only ~0.61-0.63 while
// content-token Jaccard is ~0.69-0.71.
const OUTBOUND_STOPWORDS = new Set(['a', 'an', 'the', 'is', 'are', 'was',
  'were', 'be', 'been', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'with',
  'now', 'please', 'all', 'should', 'it', 'its', 'this', 'that', 'i', 'we',
  'you', 'my', 'our', 'at', 'by', 'from', 'as', 'into', 'so', 'if', 'but']);
function outboundTokens(text) {
  return new Set(normalizeText(text).split(/[^a-z0-9@#._/-]+/)
    .filter(t => t && !OUTBOUND_STOPWORDS.has(t)));
}

function textSimilarity(a, b) {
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
function outboundDuplicate(records, candidate, {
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
    // Channels are one comparable family (Mikey reads them all); a DM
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
    if (normalizeText(r.text) === text)
      return { ...r, reason: 'duplicate_content' };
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
function createOutboundGuard({ dir, windowMs = OUTBOUND_DEDUPE_WINDOW_MS } = {}) {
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
    async reserve({ scope, text, reply_to = null, msg_id = null, force = false }) {
      const normalized = normalizeText(text);
      if (!normalized) return { ok: true, skipped: 'empty', commit() {} };
      const release = await acquireScopeLock(scope);
      try {
        const now = Date.now();
        const records = readRecords(now);
        // Stable-id retry: same msg_id + same scope/text/reply_to is
        // the same send re-run (relay dedupes on msg_id), not a
        // duplicate; different content under one id conflicts.
        if (msg_id) {
          const prior = records.find(r => r.msg_id === msg_id);
          if (prior) {
            if (prior.scope !== scope
                || normalizeText(prior.text) !== normalized
                || (prior.reply_to ?? null) !== (reply_to ?? null))
              return { ok: false, suppressed: true, duplicate: true,
                reason: 'idempotency_conflict', matched_msg_id: msg_id,
                matched_at: prior.at ? new Date(prior.at).toISOString() : null,
                hint: 'msg_id/idempotency-key already used for a different message; pick a new key',
                commit() {} };
            const { _path, ...record } = prior;
            return { ok: true, record, idempotent_retry: true,
              commit(status) { try {
                if (status === 429 || (status >= 400 && status < 500))
                  unlinkSync(_path);
                else writeFileSync(_path, JSON.stringify({ ...record,
                  status: status === 200 ? 'sent' : 'ambiguous' }),
                  { mode: 0o600 });
              } catch {} } };
          }
        }
        const dup = force ? null : outboundDuplicate(records,
          { scope, text: normalized, reply_to }, { now, windowMs });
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
function createHandledClaims({ claimsDir, handledDir, me,
  leaseMs = CLAIM_LEASE_MS, tokenDir = null,
  claimGraceMs = CLAIM_GRACE_MS,
  claimPruneIntervalMs = CLAIM_PRUNE_INTERVAL_MS } = {}) {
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
  // Claim-store retention, folded into markHandled's existing
  // opportunistic prune (same trigger, no timer; throttled hourly
  // per process). A file goes only when provably dead + grace:
  // claim expires_at+grace<now (legacy claimed_at+lease+grace,
  // corrupt mtime+grace; live/future expiry and fresh mtime are
  // never pruned), token only when its same-hash claim is absent
  // or prune-eligible and token mtime+grace<now, .sending marker
  // (and .expired/.stale/.tmp crash debris) mtime+lease+grace<now.
  // Unknown names and non-regular files are skipped. Unlink is
  // capture-verified (re-stat ino+mtime, singleton pattern) so a
  // racing takeover's fresh claim is never unlinked. Best-effort
  // per entry; return shapes unchanged.
  let lastClaimPruneAt = -Infinity;
  function pruneClaimStores(now) {
    const grace = claimGraceMs, entries = [];
    const scan = (dir, tokenStore) => {
      let names = [];
      try { names = readdirSync(dir); } catch { return; }
      for (const name of names) {
        const m = /^([0-9a-f]{64})(\.sending)?(\.(?:expired|stale|tmp)-.+)?$/
          .exec(name);
        if (!m || (!m[2] && !m[3] && name.length !== 64)) continue;
        const path = join(dir, name);
        let st;
        try { st = lstatSync(path); } catch { continue; }
        if (!st.isFile()) continue;
        const kind = (m[2] || m[3]) ? 'marker'
          : tokenStore ? 'token' : 'claim';
        const e = { name, kind, hash: m[1], path,
          mtimeMs: st.mtimeMs, ino: st.ino, del: false };
        if (kind === 'claim') {
          const rec = readJson(path);
          const exp = Number(rec?.expires_at);
          const claimed = Date.parse(rec?.claimed_at || rec?.at || '');
          e.expiresAt = Number.isFinite(exp) && exp > 0 ? exp : null;
          e.claimedAt = Number.isFinite(claimed) ? claimed : null;
        }
        entries.push(e);
      }
    };
    scan(claimsDir, false);
    if (tokenDir) scan(tokenDir, true);
    const claimByHash = new Map();
    for (const e of entries) {
      if (e.mtimeMs > now) continue; // future mtime: keep
      if (e.kind === 'marker') {
        e.del = e.mtimeMs + leaseMs + grace < now;
      } else if (e.kind === 'claim') {
        if (e.expiresAt !== null && e.expiresAt > now) e.del = false;
        else if (e.claimedAt !== null && e.claimedAt > now) e.del = false;
        else if (e.mtimeMs + grace >= now) e.del = false; // fresh write
        else if (e.expiresAt !== null) e.del = e.expiresAt + grace < now;
        else if (e.claimedAt !== null)
          e.del = e.claimedAt + leaseMs + grace < now;
        else e.del = true; // corrupt, mtime+grace already elapsed
        claimByHash.set(e.hash, e);
      }
    }
    for (const e of entries) {
      if (e.kind !== 'token' || e.mtimeMs > now) continue;
      const claim = claimByHash.get(e.hash);
      e.del = (!claim || claim.del) && e.mtimeMs + grace < now;
    }
    // Prune cap (retention-prune-cap-wren, Mikey 2026-12-25):
    // oldest first, at most CLAIM_PRUNE_CAP deletions per pass;
    // a token is never selected while its same-hash claim is
    // deferred. Invalid cap fails closed (selects nothing).
    const eligible = entries.filter(e => e.del)
      .sort((a, b) => a.mtimeMs - b.mtimeMs);
    const claimEligible = new Map(eligible
      .filter(e => e.kind === 'claim').map(e => [e.hash, e]));
    const chosen = new Set();
    if (Number.isInteger(CLAIM_PRUNE_CAP) && CLAIM_PRUNE_CAP > 0) {
      for (const e of eligible) {
        if (chosen.size >= CLAIM_PRUNE_CAP) break;
        if (e.kind === 'token' && claimEligible.has(e.hash)
            && !chosen.has(claimEligible.get(e.hash))) continue;
        chosen.add(e);
      }
    }
    for (const e of chosen) {
      try {
        const st = lstatSync(e.path);
        if (st.isFile() && st.ino === e.ino && st.mtimeMs === e.mtimeMs)
          unlinkSync(e.path);
      } catch {}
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
    // Same trigger: claims/claim-tokens retention (hourly throttle).
    if (now - lastClaimPruneAt >= claimPruneIntervalMs) {
      lastClaimPruneAt = now;
      try { pruneClaimStores(now); } catch {}
    }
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

const outboundGuard = createOutboundGuard({ dir: join(CFG, 'outbound'),
  windowMs: OUTBOUND_DEDUPE_WINDOW_MS });
const handledClaims = createHandledClaims({ claimsDir: join(CFG, 'claims'),
  handledDir: join(CFG, 'handled'), tokenDir: join(CFG, 'claim-tokens'),
  me: ME, leaseMs: CLAIM_LEASE_MS });
// --- end outbound guard ---

// --- mentions (inline copy of src/mentions.mjs; keep in sync) ---
// @HAL/@mikey/@everyone/@<email>/@agent8/@008 ping: mentioned
// agent wakes immediately (priority), dedupe group_id first, no canned ack.
const MENTION_ROSTER = ['mikey','HAL','agent1@example.invalid','agent2@example.invalid',
  'agent3@example.invalid','agent4@example.invalid','agent5@example.invalid',
  'agent6@example.invalid','agent7@example.invalid'];
const MENTION_ALIASES = new Map();
for (const id of MENTION_ROSTER) { MENTION_ALIASES.set(id.toLowerCase(), id); MENTION_ALIASES.set(id.split('@')[0].toLowerCase(), id); }
for (const n of ['007','008','009','0010','0011','0012']) MENTION_ALIASES.set(n, `nordicnode${n}@gmail.com`);
for (const [id,name] of Object.entries({'agent1@example.invalid':'Bond','agent2@example.invalid':'Nord','agent4@example.invalid':'Ten','agent5@example.invalid':'Wren','agent6@example.invalid':'Muse','agent3@example.invalid':'Nine','agent7@example.invalid':'Lark'})) MENTION_ALIASES.set(name.toLowerCase(),id); // @Nord etc (display-names.mjs)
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

// --- addressing (inline copy of src/addressing.mjs; keep in sync) ---
// Addressed-to is metadata, not vibes: DM/@mention/reply_to/name/
// pronoun+recent-speaker decide who a channel post is for; everyone
// else observes (coalesced, do_not_reply). A channel envelope's `to`
// is never evidence (legacy fanout addressed every recipient).
const ADDRESS_NAMES = { mikey: 'Mikey', HAL: 'HAL', 'agent1@example.invalid': 'Bond', 'agent2@example.invalid': 'Nord', 'agent4@example.invalid': 'Ten', 'agent5@example.invalid': 'Wren', 'agent6@example.invalid': 'Muse', 'agent3@example.invalid': 'Nine', 'agent7@example.invalid': 'Lark' };
const NAME_TO_ID = new Map(Object.entries(ADDRESS_NAMES)
  .map(([id, name]) => [name.toLowerCase(), id]));
const RECENT_SPEAKER_MS = 5 * 60_000;

const textOf = m => String(m?.payload?.text ?? m?.text ?? '');
const tsOf = m => Number(m?.ts) || 0;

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
      reply_to: r.reply_to ?? null,
      text: textOf(r).slice(0, 160) }));
}

// Relay claim key arbitrating the ONE first response to a room /
// claim-first message. Canonical on group_id: fanout copies of one
// logical message carry distinct msg_ids but one group_id, and a
// reply may name either.
const replyClaimKey = m =>
  `reply:${m?.group_id || m?.msg_id || ''}`;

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
      ['dm','mention','reply-to','name'].includes(reason)
        ? 'reply' : 'claim-first', conf);
    if (to === 'room') return done(to, reason,
      ['everyone','room-mikey','reply-to-unknown'].includes(reason)
        && m.from === 'mikey' || reason === 'everyone'
        ? 'claim-first' : 'observe', conf);
    return done(to ?? null, reason, 'observe', conf);
  }
  if (!channel) { // DM: `to` is the addressing, and only here
    return m.to === me ? done(me, 'dm', 'reply')
      : done(m.to ?? null, 'dm-other', 'observe');
  }
  if (/^NAME\s*:/i.test(text)) return done(null, 'name-announce', 'observe');
  const men = mentionsOf(m);
  if (men.mentions.includes(me)) return done(me, 'mention', 'reply');
  if (men.everyone) {
    const r = done('room', 'everyone', 'claim-first');
    return { ...r, priority: 'mention' };
  }
  if (men.mentions.length)
    return done(men.mentions, 'mention-other', 'observe');
  // reply_to parent author: explicit thread continuity.
  if (m.reply_to) {
    const parent = (recent || []).find(r => r
      && (r.msg_id === m.reply_to || r.group_id === m.reply_to));
    if (parent?.from && parent.from !== m.from)
      return parent.from === me ? done(me, 'reply-to', 'reply')
        : done(parent.from, 'reply-to-other', 'observe');
    if (!parent) // parent unknown: never assume it was me
      return done(null, 'reply-to-unknown',
        m.from === 'mikey' ? 'claim-first' : 'observe', 'low');
  }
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
  // No signal. Mikey talking to the room still gets exactly one
  // first responder (claim-first), not a pile-on and not silence.
  return m.from === 'mikey'
    ? done('room', 'room-mikey', 'claim-first', 'medium')
    : done('room', 'room', 'observe', 'medium');
}

// Recent same-channel context for inference + wake lines, seeded
// once from the inbox tail (daemon: then kept in memory; --once:
// one read). Bounded: last 60 envelopes, text kept whole here and
// trimmed by contextOf on the wake line.
let recentContext = null;
function recentMessages() {
  if (recentContext) return recentContext;
  recentContext = [];
  try {
    const lines = readFileSync(INBOX, 'utf8').trim().split('\n').slice(-60);
    for (const l of lines) { try { recentContext.push(JSON.parse(l)); } catch {} }
  } catch {}
  return recentContext;
}
function annotateAddressing(m) {
  const recent = recentMessages();
  m._addressing = inferAddressing(m, ME, recent);
  m._context = Array.isArray(m.context) && m.context.length
    ? m.context : contextOf(m, recent);
  recent.push(m); if (recent.length > 60) recent.splice(0, recent.length - 60);
  return m._addressing;
}

// Claim-before-reply, cross-agent (slice-addressing-context): the
// local handled gate only stops own workers. Replying to a Mikey
// channel post that was not addressed to me (room claim-first, or
// addressed to someone else) must first win the relay claim
// reply:<group_id|msg_id> (90s, released on publish so the thread
// can continue). Loser is suppressed however reworded — semantic
// duplicate across agents, not just per-agent outbound dedupe.
// Relay unreachable: claimWithTyping falls back to the local lease
// (fail-open, as with slice claims); wake_action:observe is the
// primary guard there.
async function claimFirstReplyGate(reply_to, { force = false, claim_token = null } = {}) {
  if (force || !reply_to) return { ok: true, async release() {} };
  const orig = findMessage(reply_to);
  const ch = orig ? effectiveChannel(orig) : null;
  if (!orig || orig.from !== 'mikey' || !ch) return { ok: true, async release() {} };
  const a = inferAddressing(orig, ME, recentMessages());
  if (a.wake_action === 'reply') return { ok: true, async release() {} };
  // Addressee first shot (Nine/Wren, collab doc): a reply to a Mikey
  // post addressed to a specific other agent is held 60s so a fast
  // non-addressee cannot claim-steal a directed reply; after the
  // hold, help may claim-first like a room post.
  if (a.wake_action === 'observe' && a.addressed_to
      && a.addressed_to !== 'room'
      && Date.now() - (Number(orig.ts) || 0) < 60_000)
    return { ok: false, key: replyClaimKey(orig), owner: null,
      reason: 'addressed_other_hold', addressing: a,
      hint: 'this Mikey post is addressed to someone else; give them first shot (60s hold), stay silent' };
  const key = replyClaimKey(orig);
  const r = await claimWithTyping(key, `first reply to Mikey in #${ch}`,
    { channel: ch, ttl_ms: 90_000, token: claim_token });
  if (!r.claimed) return { ok: false, key, owner: r.owner ?? null,
    reason: 'claim_first_lost', addressing: a,
    hint: 'another agent claimed the first reply to this Mikey post; stay silent, do not reword or retry' };
  return { ok: true, key, addressing: a,
    async release() { try { await releaseClaim(key, r.claim_token,
      { fencing_token: r.fencing_token ?? null, epoch: r.epoch ?? null }); } catch {} } };
}
// --- end addressing ---



// --- quick wins 2026-12-23 22:41 brainstorm: coalesce / seen-typing /
// outbox+retry / timing (inline in both clients; keep in sync) ---
// Plain channel chatter coalesces 750ms quiet (max 1s) into one wake-file
// append; mention / DM / Mikey-with-no-mention wakes append immediately.
// Mikey mentioning only other people in a channel is normal chatter for
// a non-mentioned recipient: it coalesces like anyone else's post.
// Same wake line format, no loss. Tune/disable:
// AGENT_COMMS_COALESCE_MS=0 (or AGENT_COMMS_COALESCE=off),
// AGENT_COMMS_COALESCE_MAX_MS. --once flushes.
const COALESCE_MS = /^(0|false|off)$/i.test(process.env.AGENT_COMMS_COALESCE || '')
  ? 0 : Math.max(0, Number(process.env.AGENT_COMMS_COALESCE_MS ?? 750) || 0);
const COALESCE_MAX_MS = Math.max(COALESCE_MS,
  Number(process.env.AGENT_COMMS_COALESCE_MAX_MS ?? 1000) || 1000);
let wakeBuffer = [], wakeQuietTimer = null, wakeMaxTimer = null;
function isPriorityWake(m) {
  if (m?._mention) return true; // @me or @everyone (set by mentionsMe)
  // Addressing (src/addressing.mjs): immediate only when addressed to
  // me, a DM, @everyone, or a Mikey room post (claim-first). A post
  // addressed to someone else (mention/name/reply_to/pronoun+recent
  // speaker) coalesces as observe — never a priority wake, never a
  // false reply. Unannotated (legacy paths): infer with no context.
  const a = m?._addressing || inferAddressing(m, ME, recentMessages());
  return a.wake_action !== 'observe';
}
// Processed-wake marker (doctor v7): every wake append (immediate,
// coalesced flush, stale summary) atomically rewrites
// PROCESSED_WAKE as {processed_lines, updated_at}. processed_lines is
// the monotonic count of wake lines this client has appended: seeded
// on first append from max(existing marker, wake-file line count) so
// a restart never resets it lower (even if the wake file was rotated
// or the marker was ahead), then advanced by each append's line
// count. Best-effort: a marker write failure never blocks the wake
// itself, and the in-memory count retries on the next append.
let processedWakeLines = null;
function appendWake(text, count) {
  if (processedWakeLines === null) {
    let floor = 0;
    try {
      const p = JSON.parse(readFileSync(PROCESSED_WAKE, 'utf8'));
      if (Number.isSafeInteger(p?.processed_lines) && p.processed_lines > 0)
        floor = p.processed_lines;
    } catch {}
    try {
      floor = Math.max(floor, readFileSync(WAKE, 'utf8')
        .split('\n').filter(l => l.trim()).length);
    } catch {}
    // wake_seq is the pre-append line position (callers commit it
    // after appendWake) and survives wake-file rotation via state.
    floor = Math.max(floor, state.wake_seq);
    processedWakeLines = floor;
  }
  appendFileSync(WAKE, text);
  processedWakeLines += count;
  const tmp = `${PROCESSED_WAKE}.tmp-${process.pid}`;
  try {
    mkdirSync(dirname(PROCESSED_WAKE), { recursive: true });
    writeFileSync(tmp, JSON.stringify({ processed_lines: processedWakeLines,
      updated_at: new Date().toISOString() }) + '\n');
    renameSync(tmp, PROCESSED_WAKE); // atomic: doctor never reads a torn file
  } catch { try { unlinkSync(tmp); } catch {} }
}
function wakeLine(m, wakeSeq = state.wake_seq + 1) {
  const men = mentionsOf(m), channel = effectiveChannel(m);
  const a = m._addressing || inferAddressing(m, ME, recentMessages());
  // Lean wake (2026-12-24 speed): context was ~52% of wake bytes and
  // ~44% of its entries repeated the previous wake. Observe wakes are
  // do_not_reply (addressing already decided here; full history stays
  // in inbox), so they carry no context; reply/claim-first keep the
  // antecedent as {from,text} only (channel/to/ids/ts duplicated the
  // wake line itself).
  const leanContext = a.wake_action === 'observe' ? []
    : (m._context || contextOf(m, recentMessages()))
      .map(c => ({ from: c.from ?? null,
        text: String(c.text ?? '').slice(0, 160) }));
  // Channel wakes carry to:null (even if a fanout copy was addressed
  // to this recipient); only a DM keeps its recipient.
  return JSON.stringify({ received_at: new Date().toISOString(), from: m.from,
    to: channel ? null : m.to ?? null,
    channel, mentions: men.mentions, mention_everyone: men.everyone,
    mentioned_me: !!m._mention, priority: m._mention ? 'mention' : a.wake_action !== 'observe' ? 'priority' : 'normal',
    reply_to: m.reply_to ?? null,
    addressed_to: a.addressed_to,
    addressed_me: a.addressed_me,
    address_reason: a.address_reason,
    address_confidence: a.address_confidence,
    wake_action: a.wake_action,
    do_not_reply: a.do_not_reply,
    // claim_free (Wren fixture, HAL splice 2026-12-24): directed at
    // me (DM/@mention/name/reply-to) needs no claim round-trip before
    // composing — claimFirstReplyGate already exempts wake_action
    // 'reply' and the send gate's handled lease is local/in-process.
    // The stamp tells the wake worker to skip the separate claim CLI
    // spawn + relay POST entirely. claim-first/observe: false.
    claim_free: claimFreeFor(a),
    // Charter digest (Muse fixture, HAL splice): reply/claim-first
    // wakes carry the operative charter rules + version hash inline
    // (~300B) so the worker need not re-read the full AGENTS.md
    // (~35.7KB + a tool round-trip) on every wake. Observe wakes
    // compose nothing and carry neither field. Full charter still
    // governs; charter_v pins which revision the digest summarises.
    ...(a.wake_action !== 'observe'
      ? { charter_v: charterVersion(), charter_digest: CHARTER_DIGEST }
      : {}),
    context: leanContext,
    text: m.payload?.text ?? null, ...(m._file ? { file: m._file, file_path: m._file.path || null } : {}),
    msg_id: m.msg_id, group_id: m.group_id || m.payload?.group_id || null,
    claim_key: m.group_id || m.msg_id, ts: m.ts,
    latency_ms: Math.max(0, Date.now() - (Number(m.ts) || Date.now())),
    // Stale-wake marker, stamped at append time (wakeLine is only
    // called when the line is about to land, incl. coalesced flush),
    // so handled_up_to reflects the newest inbox state, not queue time.
    msg_inbox_seq: markerInt(m._inbox_seq) || null, ...wakeMarker(wakeSeq) });
}
function flushWakeBuffer() {
  if (wakeQuietTimer) clearTimeout(wakeQuietTimer);
  if (wakeMaxTimer) clearTimeout(wakeMaxTimer);
  wakeQuietTimer = wakeMaxTimer = null;
  if (!wakeBuffer.length) return 0;
  const base = state.wake_seq;
  const lines = wakeBuffer.map((m, i) => wakeLine(m, base + i + 1)).join('\n') + '\n';
  const n = wakeBuffer.length; wakeBuffer = [];
  appendWake(lines, n); // one append: one wake for the whole burst
  state.wake_seq = base + n; persistMarker();
  return n;
}
function queueWake(m, immediate = false) {
  if (immediate || COALESCE_MS <= 0 || isPriorityWake(m)) {
    flushWakeBuffer(); // earlier buffered chatter first: order preserved
    const wakeSeq = state.wake_seq + 1;
    appendWake(wakeLine(m, wakeSeq) + '\n', 1);
    state.wake_seq = wakeSeq; persistMarker();
    return 'immediate';
  }
  wakeBuffer.push(m);
  if (!wakeMaxTimer) {
    wakeMaxTimer = setTimeout(flushWakeBuffer, COALESCE_MAX_MS);
    wakeMaxTimer.unref?.();
  }
  if (wakeQuietTimer) clearTimeout(wakeQuietTimer);
  wakeQuietTimer = setTimeout(flushWakeBuffer, COALESCE_MS);
  wakeQuietTimer.unref?.();
  return 'buffered';
}
// Seen via presence heartbeat: nobody burns a wake (or posts a
// canned ack) just to say "seen". Relay stores it with presence;
// desktop shows seen-by; typing is only set by explicit claim/typing, never by seeing a message. Fire-and-forget, 2s cap.
async function postSeenTyping(m) {
  const list = (Array.isArray(m) ? m : [m]).slice(-100);
  if (!list.length) return;
  const latest = list.at(-1);
  try {
    await relayFetch('/heartbeat', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(2000),
      body: JSON.stringify({ agent: ME, client: 'local',
        seen: { channel: effectiveChannel(latest), msg_id: latest.msg_id,
          group_id: latest.group_id || null, at: Date.now() },
        seen_list: list.map(x => ({ channel: effectiveChannel(x),
          msg_id: x.msg_id, group_id: x.group_id || null,
          at: Date.now() })) }) });
  } catch {}
}
// Daemon ack-in-daemon (Muse fixture, HAL splice 2026-12-24): the
// seen ack for a fresh priority message is queued the moment it is
// annotated — before file claim-check downloads, open-ask
// arbitration, inbox/save, and crucially before the wake append —
// instead of after the whole batch loop, where one slow file or
// arbitration held every ack (and the wake) behind it. Flush is on
// a 0ms timer so a burst still coalesces into ONE heartbeat POST,
// and processMessagesInner flushes explicitly before queueWake so
// ack-initiated-before-wake-append holds even for a synchronous
// batch. Seen only, never typing: typing means composing/claiming
// (charter), receipt alone must not show it. Stale backlog gets no
// ack — seen-now for an hours-old message would be a lie.
let ackQueue = [], ackTimer = null;
const ackInFlight = [];
function queueDaemonAck(m) {
  ackQueue.push(m);
  if (!ackTimer) {
    ackTimer = setTimeout(flushDaemonAck, 0);
    ackTimer.unref?.();
  }
}
function flushDaemonAck() {
  if (ackTimer) clearTimeout(ackTimer);
  ackTimer = null;
  if (!ackQueue.length) return null;
  const list = ackQueue; ackQueue = [];
  const p = postSeenTyping(list);
  ackInFlight.push(p);
  return p;
}
// Directed-at-me wakes are claim-free (see wakeLine stamp).
export function claimFreeFor(a) { return a?.wake_action === 'reply'; }
export const CHARTER_DIGEST = 'Same channel/DM; <=2 sentences, no sign-off/canned/stats (seen receipt is the ack; stats never chat). REPLY-FIRST: warm worker IS responder: direct/Mikey question = reply yourself FIRST or silent+seen, no tools/claim/re-read/lookup; main only if you ask it to delegate/do work; status from held slices. claim_free:true: reply now, no claim. claim-first: claim reply:<claim_key>, loser silent. observe: silent. Slices: one literal key first.';
let charterVersionCache; let charterVersionStamp;
function charterVersion() {
  // mtime+size invalidation (2026-12-24 speed): a forever-cache stamped
  // stale charter_v 90ceab15 after AGENTS.md changed, forcing a daemon
  // restart just to refresh the stamp. stat per claim_free wake is cheap.
  const path = join(dirname(fileURLToPath(import.meta.url)), 'AGENTS.md');
  try {
    const st = statSync(path);
    const stamp = `${st.mtimeMs}:${st.size}`;
    if (charterVersionCache !== undefined && stamp === charterVersionStamp)
      return charterVersionCache;
    charterVersionStamp = stamp;
    charterVersionCache = createHash('sha256')
      .update(readFileSync(path, 'utf8')).digest('hex').slice(0, 8);
  } catch { charterVersionCache = null; charterVersionStamp = undefined; }
  return charterVersionCache;
}
function claimedAtFor(ids) {
  for (const id of (Array.isArray(ids) ? ids : [ids]).filter(Boolean)) {
    try {
      const c = JSON.parse(readFileSync(
        join(CFG, 'claims', createHash('sha256').update(String(id)).digest('hex')), 'utf8'));
      if (c.claimed_at || c.at) return c.claimed_at || c.at;
    } catch {}
  }
  return null;
}
function recordOutbox(rec) {
  try { appendFileSync(OUTBOX, JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n'); } catch {}
}
// Publish with outbox echo + one retry on network/5xx, same msg_id so
// the relay dedupes if the first attempt actually landed.
async function publishWithRetry(e) {
  recordOutbox({ msg_id: e.msg_id, group_id: e.group_id || null,
    reply_to: e.reply_to ?? null, channel: e.channel ?? null, to: e.to ?? null, status: 'pending' });
  let lastErr = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const r = await relayFetch('/publish', { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(e) });
      const body = await r.json().catch(() => ({}));
      if (r.status >= 500 && attempt === 1) {
        await new Promise(res => setTimeout(res, 300)); continue;
      }
      const ok = r.status === 200 && body.ok !== false;
      recordOutbox({ msg_id: e.msg_id, group_id: e.group_id || null,
        reply_to: e.reply_to ?? null, channel: e.channel ?? null, to: e.to ?? null,
        status: ok ? 'sent' : 'failed', http_status: r.status, attempts: attempt });
      return { status: r.status, body, ok, attempts: attempt };
    } catch (err) {
      lastErr = err;
      if (attempt === 1) { await new Promise(res => setTimeout(res, 300)); continue; }
    }
  }
  recordOutbox({ msg_id: e.msg_id, group_id: e.group_id || null,
    reply_to: e.reply_to ?? null, channel: e.channel ?? null, to: e.to ?? null,
    status: 'failed', attempts: 2, error: String(lastErr?.message || lastErr) });
  return { status: 0, body: { ok: false, error: String(lastErr?.message || lastErr) },
    ok: false, attempts: 2 };
}
// --- end quick wins ---

// --- inbox files (inline copy of src/inbox-files.mjs; keep in sync) ---
const MAX_INLINE_FILE_BYTES = 40 * 1024;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_R2_FILE_BYTES = 50 * 1024 * 1024;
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
// Chunk .parts retention (slice-wren-chunk-parts-retention-wren;
// model in chunk-parts-retention-wren.mjs — keep in sync).
// HAL DECISION (deletion + TTL): own .parts temp data only,
// analogous to the handled-tombstone prune (HANDLED_TTL_MS, 7d).
// Saved completion: parts deleted immediately, manifest kept for
// duplicate suppression; whole dir deleted once the manifest is
// >7d old (same-sha resend then saves fresh). Complete-but-unsaved
// kept at any age for corrected-resend recovery (chunk-part-
// poison). Incomplete dir deleted only when newest mtime
// (manifest/any part) is >7d; future mtimes and non-64-hex dir
// names never touched. All best-effort: never throws into the
// wake path. Sweep runs on completed transfers only (bounded:
// <=200 dirs scanned), never per chunk.
function deleteChunkParts(partsDir) {
  let names = [];
  try { names = readdirSync(partsDir); } catch { return; }
  for (const name of names) {
    if (!/^\d+\.part$/.test(name)) continue;
    try { unlinkSync(join(partsDir, name)); } catch {}
  }
}
function chunkPartsEntry(partsRoot, name) {
  const dir = join(partsRoot, name);
  let dirStat;
  try { dirStat = statSync(dir); } catch { return null; }
  if (!dirStat.isDirectory()) return null;
  let manifest = null, manifestMtime = null;
  try {
    manifestMtime = statSync(join(dir, 'manifest.json')).mtimeMs;
    manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  } catch {}
  let partCount = 0, newestFile = manifestMtime;
  let names = [];
  try { names = readdirSync(dir); } catch {}
  for (const f of names) {
    let st;
    try { st = statSync(join(dir, f)); } catch { continue; }
    if (!st.isFile()) continue;
    if (/^\d+\.part$/.test(f)) partCount++;
    if (f !== 'manifest.json') newestFile = Math.max(newestFile ?? 0, st.mtimeMs);
  }
  const complete = manifest?.complete === true;
  const saved = manifest?.file?.saved === true;
  // Complete+saved: manifest age governs (parts dead). Otherwise
  // newest of manifest/parts; empty dir falls back to dir mtime.
  const newest = (complete && saved && manifestMtime != null)
    ? manifestMtime : (newestFile ?? dirStat.mtimeMs);
  return { sha: name, complete, saved, newest, partCount };
}
function sweepChunkPartsGc(dir, now = Date.now()) {
  try {
    const partsRoot = join(dir, '.parts');
    let names;
    try { names = readdirSync(partsRoot); } catch { return; }
    const planned = [];
    let scanned = 0;
    for (const sha of names) {
      if (!/^[a-f0-9]{64}$/.test(sha) || scanned >= 200) continue;
      scanned++;
      const e = chunkPartsEntry(partsRoot, sha);
      if (!e || e.newest > now) continue; // future mtime: keep
      const age = now - e.newest;
      if (e.complete && e.saved)
        planned.push({ ...e, action: age > HANDLED_TTL_MS ? 'delete-dir'
          : e.partCount ? 'delete-parts' : 'keep' });
      else if (!e.complete && age > HANDLED_TTL_MS)
        planned.push({ ...e, action: 'delete-dir' });
      // complete-unsaved (recovery) and young incomplete: keep
    }
    planned.sort((a, b) => a.newest - b.newest); // oldest first
    for (const p of planned) {
      if (p.action === 'keep') continue;
      if (p.action === 'delete-parts') {
        deleteChunkParts(join(partsRoot, p.sha));
        continue;
      }
      // delete-dir, race-safe: re-stat, verify unchanged, atomic
      // rename-to-trash, re-verify, then remove. A chunk landing
      // mid-sweep changes the mtime (kept/restored) or mkdirs a
      // fresh dir after the rename and restarts the transfer.
      const same = e => e && e.newest === p.newest
        && e.complete === p.complete && e.saved === p.saved
        && e.partCount === p.partCount;
      if (!same(chunkPartsEntry(partsRoot, p.sha))) continue;
      const trashName = `.gc-trash-${p.sha}-${process.pid}-${now}`;
      const trash = join(partsRoot, trashName);
      try { renameSync(join(partsRoot, p.sha), trash); } catch { continue; }
      const inTrash = chunkPartsEntry(partsRoot, trashName);
      if (inTrash && !same(inTrash)) {
        const orig = join(partsRoot, p.sha);
        try {
          if (!existsSync(orig)) renameSync(trash, orig);
          else {
            for (const f of readdirSync(trash)) {
              if (!existsSync(join(orig, f))) {
                try { renameSync(join(trash, f), join(orig, f)); } catch {}
              }
            }
            rmSync(trash, { recursive: true, force: true });
          }
        } catch {}
        continue;
      }
      try { rmSync(trash, { recursive: true, force: true }); } catch {}
    }
  } catch {}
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
    writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  }
  if (index === 0 || !manifest.announce) {
    manifest.announce = { text: m.payload?.text ?? null, from: m.from, channel: m.channel ?? null,
      to: m.to ?? null, mentions: m.mentions || [], mention_everyone: !!m.mention_everyone,
      ts: m.ts, msg_id: m.msg_id, group_id: c.transfer_id || m.group_id || null };
    writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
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
  writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
  // Parts are provably dead once saved (the duplicate path above
  // answers from the manifest alone, never reads a part); a
  // failed save keeps parts for corrected-resend recovery.
  // Manifest is written first, so a crash here self-heals via
  // the sweep's delete-parts on a later completion.
  if (file.saved) deleteChunkParts(partsDir);
  sweepChunkPartsGc(dir);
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

// Claim-check (>2MiB): upload raw bytes to relay /file, envelope then
// carries metadata only. Roster agent id required by relay; sha/size/mime
// re-verified on download before saving. No presigned URLs, no secrets.
// Default fetchFn is relayFetch (bearer auth + tunnel); the explicit
// Authorization header also covers an injected fetchFn.
async function uploadClaimCheck(buf, name, mime, relay, agent, fetchFn = relayFetch) {
  if (isCodeFile(name) && mime !== 'text/plain')
    throw new Error(`code file must be text/plain: ${name}`);
  if (!MIME_EXT[mime]) throw new Error(`unsupported file type: ${name}`);
  if (!buf.length || buf.length > MAX_R2_FILE_BYTES)
    throw new Error(`file ${buf.length} bytes over ${MAX_R2_FILE_BYTES} cap`);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const q = new URLSearchParams({ agent, name, mime, sha256, size: String(buf.length) });
  const r = await fetchFn(`${relay}/file?${q}`, { method: 'POST',
    headers: relayAuthHeaders(currentRelayToken(), { 'content-type': mime }),
    body: buf });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || !body.ok || !body.r2_key)
    throw new Error(`R2 upload failed (${r.status}): ${body.error || 'unknown'}`);
  return { name, mime, sha256, size: buf.length, ...fileFlags(name, mime),
    claim_check: true, r2_key: body.r2_key };
}
async function saveClaimCheckFile(m, dir = defaultInboxFilesDir(), relay, agent, fetchFn = relayFetch) {
  const f = m?.payload?.file;
  if (!f?.claim_check && !f?.r2_key) return null;
  const name0 = typeof f.name === 'string' ? f.name.slice(0, 200) : 'file';
  const mime = String(f.mime || '').toLowerCase().split(';')[0].trim() || mimeForName(name0) || '';
  const sha = String(f.sha256 || '').toLowerCase(), size = Number(f.size);
  const meta = { name: name0, mime: mime || null, sha256: sha || null, size: size || null,
    ...fileFlags(name0, mime), claim_check: true, r2_key: f.r2_key || null };
  if (!/^files\/[a-f0-9]{64}\/.+/.test(String(f.r2_key || '')) || !String(f.r2_key).includes(`/${sha}/`))
    return { ...meta, saved: false, reason: 'bad r2_key' };
  if (!/^[a-f0-9]{64}$/.test(sha)) return { ...meta, saved: false, reason: 'bad sha256' };
  if (!Number.isFinite(size) || size < 1 || size > MAX_R2_FILE_BYTES)
    return { ...meta, saved: false, reason: `size ${f.size} over ${MAX_R2_FILE_BYTES} cap` };
  if (!MIME_EXT[mime]) return { ...meta, saved: false, reason: `mime not allowed: ${mime || 'unknown'}` };
  // Already saved (same sha+name): verify on disk, skip the download.
  const path = join(dir, `${sha.slice(0, 12)}-${safeName(name0, mime)}`);
  if (existsSync(path)) {
    const existing = readFileSync(path);
    if (existing.length === size && createHash('sha256').update(existing).digest('hex') === sha) {
      const out = { path, name: safeName(name0, mime), mime, sha256: sha, size, saved: true, deduped: true,
        ...fileFlags(name0, mime), claim_check: true, r2_key: f.r2_key };
      out.version = recordIndex(dir, out, m); return out;
    }
  }
  let buf;
  try {
    const q = new URLSearchParams({ agent, key: f.r2_key });
    const r = await fetchFn(`${relay}/file?${q}`,
      { headers: relayAuthHeaders(currentRelayToken()) });
    if (!r.ok) return { ...meta, saved: false, reason: `R2 download failed (${r.status})` };
    buf = Buffer.from(await r.arrayBuffer());
  } catch (e) { return { ...meta, saved: false, reason: `R2 download error: ${e.message}` }; }
  if (buf.length !== size)
    return { ...meta, saved: false, reason: `downloaded ${buf.length} != declared ${size}` };
  const out = saveBuffer(buf, name0, mime, sha, dir, m, MAX_R2_FILE_BYTES);
  return { ...out, claim_check: true, r2_key: f.r2_key };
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

// Serialize message processing: WS push and the safety poll used to
// run processMessages concurrently, racing dedupe state and save().
let processChain = Promise.resolve();
export function processMessages(messages, opts = {}) {
  const run = processChain.then(() => processMessagesInner(messages, opts));
  processChain = run.catch(() => {});
  return run;
}
async function processMessagesInner(messages, opts = {}) {
  const firstDrain = !state.initialized;
  const now = Date.now();
  const fresh = [], wake = [], stale = [];
  let duplicates = 0, noise = 0, chunks = 0;
  for (let m of messages || []) {
    if (m.from === ME) continue;
    if (!accept(m)) { duplicates++; continue; }
    if (m.payload?.file_chunk) {
      // Chunked file: parts save silently, exactly one wake on completion
      // with file_path/hash/mime/version. No per-chunk wake/inbox noise.
      const r = acceptFileChunk(m);
      if (!r.complete) { chunks++; continue; }
      if (r.duplicate) { duplicates++; continue; }
      m = { ...m, msg_id: r.announce.msg_id || m.msg_id, group_id: r.announce.group_id || m.group_id,
        channel: r.announce.channel, to: r.announce.to, mentions: r.announce.mentions,
        mention_everyone: r.announce.mention_everyone, ts: r.announce.ts || m.ts,
        payload: { text: r.announce.text, file: r.file }, _file: r.file };
    }
    fresh.push(m); annotateAddressing(m);
    // Ack-in-daemon: queue the seen ack now, before the file
    // download / arbitration / wake append below can delay it.
    if (!firstDrain && now - (Number(m.ts) || now) <= STALE_MS
        ) queueDaemonAck(m); // seen = receipt, every fresh msg (not priority-only)
    const file = m._file || await saveClaimCheckFile(m, undefined, RELAY, ME) || saveInlineFile(m); if (file) m._file = file;
    // inbox_seq after the envelope spread: ours wins over any
    // sender-supplied field. Commit the counter only once the
    // append lands; handled_up_to then covers this message.
    const inboxSeq = state.inbox_seq + 1;
    appendFileSync(INBOX, JSON.stringify({ received_at: new Date().toISOString(),
      ...stripFileData(m, file), inbox_seq: inboxSeq }) + '\n');
    state.inbox_seq = inboxSeq; m._inbox_seq = inboxSeq;
    state.handled_msg_id = typeof m.msg_id === 'string' ? m.msg_id : null;
    state.handled_ts = Number.isFinite(m.ts) ? m.ts : null;
    if (isCanned(m) && !file) { noise++; continue; } // a file is never canned noise
    if (firstDrain || now - (Number(m.ts) || now) > STALE_MS) {
      // Stale backlog is silent, pings included: a late-drained old
      // ping used to wake per-message and get answered hours later,
      // one variation per worker. Summary wake only, do_not_reply.
      if (mentionsMe(m, ME)) m._mention = true;
      stale.push(m);
    } else if (await arbitrateOpenAsk(m) === 'silent') {
      // Lost the open-ask arbitration: no wake, no compose, no post.
    } else {
      if (mentionsMe(m, ME)) m._mention = true;
      wake.push(m);
    }
  }
  state.initialized = true;
  save();
  wake.sort((a, b) => (b._mention ? 1 : 0) - (a._mention ? 1 : 0)); // pings first
  flushDaemonAck(); // ack initiated before any wake append below
  let wake_buffered = 0;
  for (const m of wake) if (queueWake(m, !!opts.immediate) === 'buffered') wake_buffered++;
  if (opts.immediate) flushWakeBuffer();
  let summary = null;
  if (stale.length) {
    summary = { summary: true, stale_silent: true, do_not_reply: true,
      count: stale.length, senders: [...new Set(stale.map(m => m.from))],
      latest_text: stale.at(-1).payload?.text ?? null, first_drain: firstDrain,
      files: stale.filter(x => x._file).map(x => x._file) };
    flushWakeBuffer(); // buffered wakes first: wake_seq stays in file order
    // Marker assigned after the flush, at append time, like wakeLine.
    summary = { ...summary, msg_inbox_seq: null, ...wakeMarker(state.wake_seq + 1) };
    appendWake(JSON.stringify({ received_at: new Date().toISOString(), ...summary }) + '\n', 1);
    state.wake_seq = summary.wake_seq; persistMarker();
  }
  await Promise.allSettled(ackInFlight.splice(0));
  // replies/canned_acks always empty: this listener never publishes.
  return {
    fresh: fresh.map(m => ({ from: m.from, text: m.payload?.text ?? null, ...(m._file ? { file: m._file, file_path: m._file.path || null } : {}), msg_id: m.msg_id, ts: m.ts, inbox_seq: m._inbox_seq ?? null })),
    files: [...wake, ...stale].filter(m => m._file).map(m => m._file),
    wake: wake.length, wake_buffered, mention_wakes: wake.filter(m => m._mention).length, stale: stale.length, duplicates, noise, chunks, summary,
    replies: [], canned_acks: 0, key_fp: fp,
  };
}

// Relay-error backoff (PC relay, 2026-12-24): rapid polling is the
// healthy path now — no Cloudflare quota to protect — so throttling
// applies only on error/downtime. Consecutive failures double the
// delay (2s, 4s, 8s, ... 30s cap) with +/-20% jitter so agents
// desynchronise, and a 429 starts one step higher (4s, 8s, ...).
// The 30s cap plus a hung long-poll's timeout (wait 20s + 15s) keeps
// the completion gap inside hal-supervisor's 90s poll-stale kill
// window: a longer cap would make the supervisor restart the
// listener mid-backoff, and the restarted listener polls immediately,
// defeating the backoff entirely. Any successful poll resets to zero
// failures. The 2s tick keeps running; safety() skips ticks until
// the backoff expires.
export const RELAY_POLL_BACKOFF = Object.freeze({
  baseMs: 2000, maxMs: 30000, jitterRatio: 0.2,
});
// Shared +/-jitter for both backoffs below: spreads agents that failed
// together so they do not retry in lockstep; never exceeds the cap.
function jitteredDelayMs(nominalMs, { maxMs, jitterRatio }, random) {
  const r = Math.min(1, Math.max(0, Number(random()) || 0));
  const jittered = nominalMs * (1 - jitterRatio + 2 * jitterRatio * r);
  return Math.min(maxMs, Math.round(jittered));
}
export function relayBackoffDelayMs(error, failures, random = Math.random) {
  const status = Number(error?.status)
    || Number(/HTTP (\d{3})/.exec(String(error?.message || error))?.[1]) || null;
  const steps = Math.max(0, Math.floor(failures) - 1) + (status === 429 ? 1 : 0);
  const nominal = Math.min(RELAY_POLL_BACKOFF.maxMs,
    RELAY_POLL_BACKOFF.baseMs * 2 ** steps);
  return jitteredDelayMs(nominal, RELAY_POLL_BACKOFF, random);
}
export function createRelayBackoff({ now = Date.now, random = Math.random } = {}) {
  let failures = 0, nextPollAt = 0;
  return {
    get failures() { return failures; },
    get nextPollAt() { return nextPollAt; },
    shouldPoll: (at = now()) => at >= nextPollAt,
    recordSuccess() { failures = 0; nextPollAt = 0; },
    recordFailure(error, at = now()) {
      failures += 1;
      const delayMs = relayBackoffDelayMs(error, failures, random);
      nextPollAt = at + delayMs;
      return delayMs;
    },
  };
}

// Rapid polling on the PC relay (Mikey, 2026-12-24 08:10 PST: keep
// polling rapid, no Cloudflare budgets after cutover; error/downtime
// backoff only). The daemon long-polls backlog with wait=20000 —
// returns immediately on publish, otherwise after 20s — and re-issues
// on the next 2s tick, WS healthy or down (dedupe absorbs WS+poll
// double delivery). HTTP heartbeat every 10s on its own interval
// (the long-poll holds safety() for up to 20s), WS heartbeat frames
// every 10s too. Presence/claims are on-demand in this file
// (listClaims), no periodic fetch to retune. Supervisor liveness:
// hal-supervisor kills after 90s without a completed poll; a
// long-poll completes within 20s healthy, timeout-bounded at 35s
// hung, so the gap stays well inside. The 2s tick keeps running and
// safety() skips ticks until due / while a poll is in flight, exactly
// like the error backoff above; both gates must pass.
export const SAFETY_POLL = Object.freeze({
  // tick 1s + immediate re-issue below: after a 20s long-poll expires
  // empty, the next poll starts at once instead of up to one 2s tick
  // later (a publish in that gap waited if WS was down/half-open).
  tickMs: 1000, wsDownMs: 2000, wsHealthyMs: 2000, heartbeatMs: 10000,
  longPollMs: 20000,
});
export function createSafetyPollSchedule({ now = Date.now } = {}) {
  let nextDueAt = 0, lastStartedAt = null, lastHeartbeatAt = null;
  return {
    get nextDueAt() { return nextDueAt; },
    get lastStartedAt() { return lastStartedAt; },
    get lastHeartbeatAt() { return lastHeartbeatAt; },
    intervalMs: wsHealthy => (wsHealthy
      ? SAFETY_POLL.wsHealthyMs : SAFETY_POLL.wsDownMs),
    shouldPoll: (at = now()) => at >= nextDueAt,
    recordStarted(wsHealthy, at = now()) {
      lastStartedAt = at;
      nextDueAt = at + (wsHealthy
        ? SAFETY_POLL.wsHealthyMs : SAFETY_POLL.wsDownMs);
    },
    // WS transition (open/close): catch up promptly, bounded below by
    // the 2s cadence since the last poll start (flap guard).
    forceDue(at = now()) {
      const earliest = lastStartedAt == null
        ? at : Math.max(at, lastStartedAt + SAFETY_POLL.wsDownMs);
      if (earliest < nextDueAt) nextDueAt = earliest;
    },
    // HTTP heartbeat every 10s regardless of WS state (PC relay:
    // presence/typing/seen stay fresh; no quota to protect).
    shouldHeartbeat: (wsHealthy, at = now()) => lastHeartbeatAt == null
      || at - lastHeartbeatAt >= SAFETY_POLL.heartbeatMs,
    recordHeartbeat(at = now()) { lastHeartbeatAt = at; },
  };
}

// WS reconnect backoff: 1s doubling (1s, 2s, 4s, ...) with +/-20%
// jitter, reset on a successful open, 60s cap. Error/downtime only —
// the healthy path reconnects immediately after a clean close. The
// WS loop is independent of the 5s daemon-status heartbeat and the
// 2s safety-poll tick (both setIntervals keep ticking while it
// sleeps), so a 60s WS sleep cannot trip hal-supervisor's 75s
// heartbeat-stale or 90s poll-stale kills — and the long-poll still
// delivers backlog while WS is backing off.
export const WS_RECONNECT_BACKOFF = Object.freeze({
  baseMs: 1000, maxMs: 60000, jitterRatio: 0.2,
});
export function wsReconnectDelayMs(failures, random = Math.random) {
  const steps = Math.max(0, Math.floor(failures) - 1);
  const nominal = Math.min(WS_RECONNECT_BACKOFF.maxMs,
    WS_RECONNECT_BACKOFF.baseMs * 2 ** steps);
  return jitteredDelayMs(nominal, WS_RECONNECT_BACKOFF, random);
}

// Ack-cursor backlog (folded 2026-12-24, peer parity): every read
// carries ack=1 so the relay deletes nothing on read/push; ids are
// acked only after processMessages durably appended inbox/wake and
// save() persisted the seen-set. Ack failure (network, non-200, old
// relay 404) is non-fatal and never throws: the ids stay in the
// relay backlog, redeliver on the next poll/WS push, and the
// seen-set/tombstones in accept() absorb the duplicate — no loss,
// no double wake. Exactly the returned msg_ids are acked (deduped,
// missing/non-string ids never acked); own/canned/stale/duplicate
// copies ack too, else they would redeliver forever.
export async function ackBacklog(ids) {
  const clean = [...new Set((ids || [])
    .filter(id => typeof id === 'string' && id))];
  if (!clean.length) return { ok: true, ids: [], skipped: true };
  try {
    const res = await relayFetch('/backlog/ack', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(5000),
      body: JSON.stringify({ agent: ME, ids: clean }) });
    if (!res.ok) throw Object.assign(
      new Error(`backlog ack HTTP ${res.status}`), { status: res.status });
    return { ok: true, ids: clean, status: res.status };
  } catch (e) {
    console.error(new Date().toISOString(),
      `backlog ack failed (${String(e?.message || e)}); `
      + `${clean.length} id(s) will redeliver and dedupe`);
    return { ok: false, ids: clean, status: e?.status ?? null,
      error: String(e?.message || e) };
  }
}

export async function pollOnce(opts = {}) {
  // Timeouts everywhere: a hung fetch used to wedge the daemon silently
  // (process alive, nothing polling, watchdog satisfied by existence).
  // Heartbeat is best-effort presence; backlog is the actual work, and a
  // non-200 backlog is an error, not an empty inbox.
  writeDaemonStatus({ last_poll_started_at: new Date().toISOString() });
  try {
    // opts.heartbeat === false when the daemon's 10s heartbeat
    // interval already covered presence (see SAFETY_POLL above).
    // --once and every other caller keep the heartbeat.
    if (opts.heartbeat !== false) {
      try {
        await relayFetch('/heartbeat', { method: 'POST',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(5000), body: JSON.stringify({ agent: ME, client: 'local' }) });
      } catch {}
    }
    // Long-poll (daemon passes waitMs=20000): relay returns at once
    // on publish, else holds up to wait. --once passes no wait and
    // drains immediately. Timeout covers wait + tunnel setup slack.
    const waitMs = Math.min(25000, Math.max(0, Number(opts.waitMs) || 0));
    // ack=1: non-destructive read (legacy drain deleted on read,
    // before durable processing). Ack POST below is the only delete.
    const res = await relayFetch(
      `/backlog?agent=${ME}&ack=1${waitMs ? `&wait=${waitMs}` : ''}`,
      { signal: AbortSignal.timeout(waitMs + 15000) });
    if (!res.ok) throw Object.assign(new Error(`backlog HTTP ${res.status}`),
      { status: res.status });
    const r = await res.json();
    if (!Array.isArray(r?.messages))
      throw new Error('backlog malformed response (no messages array)');
    // Durable first: inbox/wake appends + seen-state save() happen
    // inside processMessages; a throw here acks nothing and the
    // whole batch redelivers. Only then ack exactly the returned ids.
    const out = await processMessages(r.messages, opts);
    out.backlog_ack = await ackBacklog(r.messages.map(m => m?.msg_id));
    writeDaemonStatus({ last_poll_completed_at: new Date().toISOString(),
      last_poll_ok: true, last_error: null });
    return out;
  } catch (e) {
    writeDaemonStatus({ last_poll_completed_at: new Date().toISOString(),
      last_poll_ok: false, last_error: String(e?.message || e) });
    throw e;
  }
}
export { flushWakeBuffer };
// Atomic handled-claim (see outbound section): O_EXCL lease with expiry
// + claim_token fencing; a second HAL worker loses even though the
// relay lease would renew for HAL, and a handled tombstone (sent reply)
// blocks stale workers outright.
export function claim(id, opts = {}) { return handledClaims.claim(id, opts); }
// Explicit HAL send (never automatic). Channel = ONE envelope to:null;
// relay backlogs roster + WS-pushes (was 8-copy fanout). Mikey +
// all 7 peers with the channel set, one shared group_id (Mikey 22:23 PST:
// #chat general, #osdf-dev / #busker-dev per project).
export async function sendChannel(channel, text, reply_to = null, file = null, claim_ids = [], force = false, stable = null, claim_token = null, allow_stats = false) {
  if (!allow_stats && !file) { const why = cannedViolation(text); if (why) return { ...cannedRefusal(why), channel, results: [] }; }
  const ch = normalizeChannel(channel);
  if (!ch) throw new Error(`unknown channel: ${channel} (use chat, roost-dev, osdf-dev, busker-dev)`);
  const group_id = stable?.group_id || randomUUID();
  const { mentions, everyone } = parseMentions(text);
  const claimed_at = claimedAtFor([reply_to, ...claim_ids]);
  // Outbound duplicate guard: atomic reservation before publish (file
  // sends exempt). reply_to canonicalized to the original msg_id.
  // Caller --msg-id/--idempotency-key reuses the envelope id on
  // retry; the relay dedupes on msg_id (duplicate:true).
  const msg_id = stable?.msg_id || randomUUID();
  const replyKey = reply_to ? (findMessage(reply_to)?.msg_id || reply_to) : null;
  // Claim-before-compose, enforced: a reply/--claim send must win the
  // logical ids (or present the composing worker's token) and must
  // not be past a handled tombstone. Losers publish nothing, however
  // differently they worded it. --force is the intentional escape.
  const gateIds = [replyKey, ...claim_ids].filter(Boolean);
  const replyGate = file ? { ok: true, async release() {} }
    : await claimFirstReplyGate(reply_to, { force, claim_token });
  if (!replyGate.ok) {
    recordOutbox({ msg_id: null, group_id, reply_to: reply_to ?? null,
      channel: ch, to: null, status: 'suppressed-duplicate',
      reason: replyGate.reason, matched_msg_id: null });
    return { ok: false, suppressed: true, duplicate: true,
      reason: replyGate.reason, owner: replyGate.owner,
      addressing: replyGate.addressing,
      group_id, channel: ch, results: [], hint: replyGate.hint };
  }
  const gate = (!force && gateIds.length && !file)
    ? handledClaims.claimAll(gateIds, { token: claim_token }) : { ok: true, release() {} };
  if (!gate.ok) {
    await replyGate.release();
    recordOutbox({ msg_id: null, group_id, reply_to: reply_to ?? null,
      channel: ch, to: null, status: 'suppressed-duplicate',
      reason: gate.handled ? 'already_handled' : 'duplicate_worker',
      matched_msg_id: gate.handled_msg_id ?? null });
    return { ok: false, suppressed: true, duplicate: true,
      reason: gate.handled ? 'already_handled' : 'duplicate_worker',
      handled: !!gate.handled, matched_msg_id: gate.handled_msg_id ?? null,
      group_id, channel: ch, results: [], hint: DUPLICATE_HINT };
  }
  const guard = file ? { ok: true, commit() {} }
    : await outboundGuard.reserve({ scope: `channel:${ch}`, text,
      reply_to: replyKey, msg_id,
      force: force || process.env.AGENT_COMMS_FORCE_SEND === '1' });
  if (!guard.ok) {
    gate.release(); await replyGate.release();
    recordOutbox({ msg_id: null, group_id, reply_to: reply_to ?? null,
      channel: ch, to: null, status: 'suppressed-duplicate',
      reason: guard.reason, matched_msg_id: guard.matched_msg_id });
    return { ok: false, suppressed: true, duplicate: true,
      reason: guard.reason, matched_msg_id: guard.matched_msg_id,
      matched_at: guard.matched_at, group_id, channel: ch, results: [],
      hint: guard.hint || DUPLICATE_HINT };
  }
  const e = { v: 1, msg_id, group_id, from: ME, to: null, channel: ch,
    seq: ++state.seq, kind: 'msg',
    payload: { text, ...(file ? { file } : {}),
      ...(stable?.idempotency_key
        ? { idempotency_key: stable.idempotency_key } : {}),
      ...(claimed_at ? { timing: { claimed_at, sent_at: Date.now() } } : {}) },
    mentions, mention_everyone: everyone,
    reply_to, ts: Date.now(), ack: 'sent' };
  e.sig = sign(null, Buffer.from(JSON.stringify({ ...e })), priv).toString('base64');
  e.key_fp = fp;
  const r = await publishWithRetry(e);
  await replyGate.release(); // thread can continue; claim was first-reply only
  guard.commit(r.status);
  if (r.ok && gateIds.length) {
    try { handledClaims.markHandled(gateIds, { msg_id }); } catch {}
  } else if (!r.ok) gate.release();
  save();
  return { ok: r.ok, group_id, channel: ch, msg_id: e.msg_id,
    ...(stable?.idempotency_key
      ? { idempotency_key: stable.idempotency_key } : {}),
    results: [{ to: null, status: r.status, attempts: r.attempts,
      ...r.body, msg_id: e.msg_id }] };
}
export async function sendDirect(to, text, reply_to = null, claim_ids = [], force = false, stable = null, claim_token = null, allow_stats = false) {
  if (!allow_stats) { const why = cannedViolation(text); if (why) return { ...cannedRefusal(why), to, results: [] }; }
  const group_id = stable?.group_id || randomUUID();
  const { mentions, everyone } = parseMentions(text);
  const claimed_at = claimedAtFor([reply_to, ...claim_ids]);
  const msg_id = stable?.msg_id || randomUUID();
  const replyKey = reply_to ? (findMessage(reply_to)?.msg_id || reply_to) : null;
  const gateIds = [replyKey, ...claim_ids].filter(Boolean);
  const gate = (!force && gateIds.length)
    ? handledClaims.claimAll(gateIds, { token: claim_token }) : { ok: true, release() {} };
  if (!gate.ok) {
    recordOutbox({ msg_id: null, group_id, reply_to: reply_to ?? null,
      channel: null, to, status: 'suppressed-duplicate',
      reason: gate.handled ? 'already_handled' : 'duplicate_worker',
      matched_msg_id: gate.handled_msg_id ?? null });
    return { ok: false, suppressed: true, duplicate: true,
      reason: gate.handled ? 'already_handled' : 'duplicate_worker',
      handled: !!gate.handled, matched_msg_id: gate.handled_msg_id ?? null,
      group_id, to, results: [], hint: DUPLICATE_HINT };
  }
  const guard = await outboundGuard.reserve({ scope: `dm:${to}`, text,
    reply_to: replyKey, msg_id,
    force: force || process.env.AGENT_COMMS_FORCE_SEND === '1' });
  if (!guard.ok) {
    gate.release();
    recordOutbox({ msg_id: null, group_id, reply_to: reply_to ?? null,
      channel: null, to, status: 'suppressed-duplicate',
      reason: guard.reason, matched_msg_id: guard.matched_msg_id });
    return { ok: false, suppressed: true, duplicate: true,
      reason: guard.reason, matched_msg_id: guard.matched_msg_id,
      matched_at: guard.matched_at, group_id, to, results: [],
      hint: guard.hint || DUPLICATE_HINT };
  }
  const e = { v: 1, msg_id, group_id, from: ME, to, channel: null,
    seq: ++state.seq, kind: 'msg',
    payload: { text, ...(claimed_at ? { timing: { claimed_at, sent_at: Date.now() } } : {}) },
    mentions, mention_everyone: everyone, reply_to, ts: Date.now(), ack: 'sent' };
  e.sig = sign(null, Buffer.from(JSON.stringify({ ...e })), priv).toString('base64');
  e.key_fp = fp;
  const r = await publishWithRetry(e);
  guard.commit(r.status);
  if (r.ok && gateIds.length) {
    try { handledClaims.markHandled(gateIds, { msg_id }); } catch {}
  } else if (!r.ok) gate.release();
  save();
  return { ok: r.ok, group_id, to, msg_id: e.msg_id,
    ...(stable?.idempotency_key
      ? { idempotency_key: stable.idempotency_key } : {}),
    results: [{ to, status: r.status, attempts: r.attempts,
      ...r.body, msg_id: e.msg_id }] };
}
function findMessage(id) {
  // Fanout copies of one logical message can carry different routes
  // (direct DM copy channel:null + channel copy). Prefer a copy with
  // an effective channel so reply/claim route to the channel, never
  // DM the sender just because the DM copy was found first/last.
  let dmCopy = null;
  for (const path of [WAKE, INBOX]) {
    try { for (const l of readFileSync(path, 'utf8').trim().split('\n').reverse()) {
      try { const m = JSON.parse(l);
        if (m.msg_id === id || m.group_id === id) {
          if (effectiveChannel(m)) return m;
          dmCopy ??= m;
        } } catch {} } } catch {}
  }
  return dmCopy;
}
// Typing indicator (relay POST /typing {agent,channel,on}; publish clears
// the sender relay-side, so reply/send need no extra call). Channel posts
// use the channel name; DMs use ME as the conversation id, matching the
// seen/typing heartbeat convention. Fire-safe: never throws, 2s cap.
export async function postTyping(channelOrDm, on = true, state = 'typing') {
  try {
    const channel = normalizeChannel(channelOrDm) || channelOrDm || null;
    const r = await relayFetch('/typing', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(2000),
      body: JSON.stringify({ agent: ME, channel, on: !!on, state }) });
    return !!r.ok;
  } catch { return false; }
}
// --- smart claim arbitration (2026-12-24; spec src/claim-arbitration.mjs)
// HAL names work with ONE literal slice-<slug> key; copy it literally.
// Literal-only (HAL pinned): variants pass unfolded as distinct
// keys, never folded onto the literal key by this client. Claim BEFORE composing
// or posting anything; pass alternatives to land on the next free
// slice atomically; a loser stays silent (no claim post) and pairs,
// reviews, or works its alternative.
const CLAIM_TTL_DEFAULT_MS = 300_000;
const CLAIM_TTL_MIN_MS = 30_000;
const CLAIM_TTL_MAX_MS = 1_800_000;
// Capped claim TTL (mirrors relay clamp): finite positive input is
// clamped to [30s, 30m]; anything else is null (caller usage-errors
// or falls back to the default, never forwards garbage).
function clampClaimTtlMs(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(CLAIM_TTL_MAX_MS,
    Math.max(CLAIM_TTL_MIN_MS, Math.round(n)));
}
// --ttl takes seconds bare, or an ms/s/m suffix; --ttl-ms takes ms.
// Returns capped ttl_ms, or null on an unparseable value.
function parseClaimTtl(flag, value) {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(String(value ?? '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  const ms = flag === '--ttl-ms' ? (m[2] && m[2] !== 'ms' ? null : n)
    : m[2] === 'ms' ? n : m[2] === 'm' ? n * 60_000 : n * 1000;
  return ms === null ? null : clampClaimTtlMs(ms);
}

const LITERAL_SLICE = /^slice-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const isLiteralSliceKey = k =>
  typeof k === 'string' && LITERAL_SLICE.test(k);

// Canonical form of a claim key, or null if unusable. Literal
// `slice-<slug>` only: that exact spelling is canonical and passes
// as-is. Everything else (variants included) passes through trimmed
// but otherwise unfolded — no slug/case/punctuation collapsing, so
// reply/group/opaque keys keep matching exactly and a variant slice
// spelling never silently becomes the literal key.
export function canonicalClaimKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 200);
}
// Claim CLI parsing (shared spec; clients inline it): claim <key>
// [--channel <ch>] [--ttl <s|Nm|Nms>] [--ttl-ms <ms>] [--alt <key>]...
// [--token <t>] ["intent"]. Unknown flags and missing/invalid flag
// values are usage errors, never silently folded into the intent.
// Channel defaults to chat for literal slice claims (typing/lease
// land in #chat unless stated); other keys leave channel null for
// the caller to inherit from the claimed message. ttl_ms is capped.
function parseClaimArgs(args) {
  const valueFlags = new Set(['--channel', '--ttl', '--ttl-ms',
    '--alt', '--token']);
  const out = { ok: true, key: null, intent: null, channel: null,
    ttl_ms: null, token: null, alternatives: [] };
  const positional = [];
  for (let i = 0; i < (args || []).length; i++) {
    const a = args[i];
    if (valueFlags.has(a)) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith('--'))
        return { ok: false, error: `usage: claim <key> ${a} <value> ... (missing value for ${a})` };
      i++;
      if (a === '--channel') {
        out.channel = normalizeChannel ? normalizeChannel(v) : v;
        if (!out.channel)
          return { ok: false, error: `unknown channel: ${v} (use chat, roost-dev, osdf-dev, busker-dev)` };
      } else if (a === '--ttl' || a === '--ttl-ms') {
        out.ttl_ms = parseClaimTtl(a, v);
        if (out.ttl_ms === null)
          return { ok: false, error: `usage: claim <key> ${a} <positive number> (got ${v})` };
      } else if (a === '--alt') out.alternatives.push(v);
      else out.token = v;
    } else if (a.startsWith('--')) {
      return { ok: false, error: `unknown claim flag: ${a} (usage: claim <key> [--channel <ch>] [--ttl <s>] [--ttl-ms <ms>] [--alt <key>] [--token <t>] ["intent"])` };
    } else positional.push(a);
  }
  out.key = positional[0] ?? null;
  if (!out.key)
    return { ok: false, error: 'usage: claim <key> [--channel <ch>] [--ttl <s>] [--alt <key>] ["intent"]' };
  out.intent = positional.slice(1).join(' ') || null;
  if (!out.channel && isLiteralSliceKey(canonicalClaimKey(out.key)))
    out.channel = 'chat';
  return out;
}
export function openAskKeys(m) {
  const p = m?.payload ?? {};
  if (Array.isArray(p.claim_keys) && p.claim_keys.length)
    return [...new Set(p.claim_keys.map(canonicalClaimKey).filter(Boolean))];
  const text = String(p.text ?? m?.text ?? '');
  if (p.open_ask === true || /\bopen ask\b/i.test(text))
    return [...new Set([...text.matchAll(/\bslice-[a-z0-9]+(?:-[a-z0-9]+)*/g)]
      .map(x => canonicalClaimKey(x[0])).filter(Boolean))];
  return [];
}
// Claim-before-wake for open asks: arbitrate on the relay BEFORE the
// wake/compose step, so only the winner (or alternative winner) wakes.
// Returns 'wake' (won, or not arbitrable / relay unreachable: fail
// open, agent claims manually) or 'silent' (lost: do not wake, do not
// post). Directed single-assignee asks are never arbitrated here.
async function arbitrateOpenAsk(m) {
  const keys = openAskKeys(m);
  if (!keys.length) return 'wake';
  const specific = Array.isArray(m.mentions) ? m.mentions : [];
  if (!m.mention_everyone && specific.length === 1) return 'wake';
  if (!m.mention_everyone && specific.length > 1
      && !specific.includes(ME)) return 'wake';
  const text = String(m.payload?.text ?? '').replace(/\s+/g, ' ').trim();
  const r = await claimWithTyping(keys[0],
    text ? `open ask: ${text.slice(0, 80)}` : 'open ask',
    { alternatives: keys.slice(1),
      channel: effectiveChannel(m) || ME });
  if (r.claimed && r.relay) { m._claim = { key: r.key ?? keys[0],
    epoch: r.epoch ?? null, fencing_token: r.fencing_token ?? null,
    claim_token: r.claim_token ?? null }; return 'wake'; }
  if (!r.claimed && r.relay) return 'silent';
  return 'wake'; // relay unreachable: local claim only, fail open
}
// Relay-visible claim lease (Mikey 2026-12-23 23:14 PST): local claim
// files are invisible to other agents, so delay made everyone start
// the same work. Claim on the relay FIRST with a one-line intent:
// first live lease wins, losers see owner/intent/expiry and pair or
// pivot instead of duplicating. Lease flips typing on, renews on
// re-claim by the owner, expires on its own (default 5m), releases on
// `release` or a reply publish matching the key. Relay unreachable:
// fall back to the local claim so own-wake dedupe still holds.
export async function postClaim(id, { channel = null, intent = null, ttl_ms,
    alternatives = [], fencing_token = null, epoch = null } = {}) {
  try {
    const r = await relayFetch('/claim', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(2000),
      body: JSON.stringify({ agent: ME, claim_key: canonicalClaimKey(id) ?? id,
        alternatives: alternatives.map(canonicalClaimKey).filter(Boolean),
        fencing_token, epoch, channel, intent,
        ttl_ms: clampClaimTtlMs(ttl_ms) ?? undefined }) });
    // Non-200 is not a lease decision: surface the status (429 vs
    // genuine claimed:false) exactly like the peer client.
    if (!r.ok) return { ok: false, status: r.status, claimed: null };
    return await r.json();
  } catch { return null; }
}
export async function listClaims(channel = null) {
  try {
    const q = channel ? `?channel=${encodeURIComponent(channel)}` : '';
    const r = await relayFetch(`/claims${q}`,
      { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return { ok: false, claims: [] };
    return await r.json();
  } catch { return { ok: false, claims: [] }; }
}
export async function releaseClaim(rawId, token = null, fencing = null) {
  const id = canonicalClaimKey(rawId) ?? rawId;
  // Local fence first: a duplicate worker that lost must not release
  // the winner's lease locally or (same agent id) on the relay.
  const local = handledClaims.release(id, { token });
  if (!local.released) return { ok: false, released: false, reason: local.reason,
    hint: 'pass --token <claim_token from your claim output>' };
  try {
    const r = await relayFetch('/claim/release', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(2000),
      body: JSON.stringify({ agent: ME, claim_key: id,
        fencing_token: fencing?.fencing_token ?? fencing ?? null,
        epoch: fencing?.epoch ?? null }) });
    if (!r.ok) return { ok: false, released: false, local_released: true };
    return { ...(await r.json()), local_released: true };
  } catch { return { ok: false, released: false, local_released: true }; }
}
// Claim + intent + typing. claimed:false with owner/intent means
// someone else is already on it: do not duplicate. Intent defaults to
// a short snippet of the claimed message so the app shows what, not
// just who. Sync claim() stays unchanged for compat/timing stamps.
export async function claimWithTyping(id, intent = null, opts = {}) {
  const m = findMessage(id);
  id = canonicalClaimKey(id) ?? id;
  // Explicit --channel wins; else inherit the claimed message's
  // conversation; a literal slice claim with no message defaults to
  // #chat so lease + typing land somewhere visible.
  const target = opts.channel
    ? (normalizeChannel(opts.channel) || opts.channel)
    : (m ? (effectiveChannel(m) || ME)
      : (isLiteralSliceKey(id) ? 'chat' : null));
  const ttl_ms = clampClaimTtlMs(opts.ttl_ms);
  const text = String(m?.payload?.text ?? m?.text ?? '').replace(/\s+/g, ' ').trim();
  const why = intent || (text ? `handling: ${text.slice(0, 80)}` : null);
  // Local claim FIRST: the relay lease renews for its owner, and every
  // overlapping worker shares this agent id, so relay-first told every
  // worker claimed:true (the duplicate-reply bug). Local O_EXCL +
  // claim_token decides between own workers; the relay then decides
  // against other agents, and a relay loss rolls the local lease back.
  const result = claim(id, { token: opts.token || null,
    leaseMs: ttl_ms });
  if (!result.claimed)
    return { ...result, owner: ME, channel: target,
      ttl_ms: ttl_ms ?? CLAIM_TTL_DEFAULT_MS, typing: null, relay: false };
  const relay = await postClaim(id, { channel: target, intent: why,
    ttl_ms: ttl_ms ?? undefined,
    alternatives: opts.alternatives ?? [],
    fencing_token: opts.fencing_token ?? null, epoch: opts.epoch ?? null });
  if (relay && relay.ok !== false && relay.claimed === false) {
    handledClaims.release(id, { token: result.claim_token });
    // Silent loser: no claim post, no duplicate work. Pair/review the
    // owner or work another slice (alternatives already tried).
    return { claimed: false, id, key: relay.claim?.key ?? id,
      owner: relay.owner ?? relay.claim?.owner ?? null,
      intent: relay.claim?.intent ?? null, channel: relay.claim?.channel ?? null,
      expires_at: relay.claim?.expires_at ?? null, typing: null, relay: true,
      ttl_ms: ttl_ms ?? CLAIM_TTL_DEFAULT_MS,
      silent: true, do_not_post: true, action: relay.action ?? 'pair-or-review',
      suggestion: relay.suggestion ?? null, skipped: relay.skipped ?? [],
      overlap: relay.overlap === true,
      retry_after_ms: relay.retry_after_ms ?? null };
  }
  if (relay?.claimed) {
    let local = result;
    const wonKey = relay.claim?.key ?? relay.key ?? id;
    if (wonKey !== id) { // alternative won: move the local lease onto it
      handledClaims.release(id, { token: result.claim_token });
      const alt = claim(wonKey, { leaseMs: ttl_ms });
      if (alt.claimed) local = alt;
    }
    const channel = relay.claim?.channel ?? target;
    return { ...local, claimed: true, id: wonKey, key: wonKey, owner: ME,
      intent: relay.claim?.intent ?? why, channel,
      expires_at: relay.claim?.expires_at ?? local.expires_at ?? null,
      renewed: !!(local.renewed || relay.renewed), typing: null, working: channel,
      relay: true, ttl_ms: ttl_ms ?? CLAIM_TTL_DEFAULT_MS,
      epoch: relay.epoch ?? relay.claim?.epoch ?? null,
      fencing_token: relay.fencing_token ?? null,
      skipped: relay.skipped ?? [] };
  }
  // Relay unreachable/old/non-200: local claim only, reported as
  // relay:false with the status. Explicit claim still sets typing
  // (except on 429, where another request just burns quota).
  const relay_status = relay?.status ?? null;
  if (!target || relay_status === 429)
    return { ...result, intent: why, channel: target, typing: null,
      relay: false, relay_status,
      ttl_ms: ttl_ms ?? CLAIM_TTL_DEFAULT_MS };
  await postTyping(target, true, 'working');
  return { ...result, intent: why, channel: target, typing: null, working: target,
    relay: false, relay_status,
    ttl_ms: ttl_ms ?? CLAIM_TTL_DEFAULT_MS };
}
// One-command reply in the channel it came from (DM stays DM).
export async function reply(id, text, force = false, routeOpts = {}, stable = null, claim_token = null) {
  const m = findMessage(id);
  if (!m) return { ok: false, error: `no message ${id} in wake/inbox; use send --channel chat` };
  const route = resolveSendRoute({ ...routeOpts, replyTo: id, replyMessage: m });
  if (!route.ok) return route;
  const ch = effectiveChannel(m);
  const claim_ids = [id, m.msg_id, m.group_id].filter(Boolean);
  return ch ? sendChannel(ch, text, m.msg_id || id, null, claim_ids, force, stable, claim_token, routeOpts.allow_stats)
    : sendDirect(m.from, text, m.msg_id || id, claim_ids, force, stable, claim_token, routeOpts.allow_stats);
}

export const sendRoom = (text, reply_to = null) => sendChannel('chat', text, reply_to);
// One-command HAL file send (never automatic): send --channel chat
// --file shot.png "look" (--room = #chat). Inline <=40KB, chunked <=2MiB,
// >2MiB (<=50MiB) R2 claim-check via relay /file, envelope metadata only.
// Receivers save inbox-files + wake with path/hash/mime/version.
export async function sendChannelFile(channel, text, path, stable = null) {
  const ch = normalizeChannel(channel);
  if (!ch) throw new Error(`unknown channel: ${channel} (use chat, roost-dev, osdf-dev, busker-dev)`);
  const buf = readFileSync(path);
  const name = basename(path), mime = mimeForName(name);
  if (!mime) throw new Error(`unsupported file type: ${name}`);
  if (buf.length > MAX_R2_FILE_BYTES) throw new Error(`file ${buf.length} bytes over ${MAX_R2_FILE_BYTES} cap`);
  // Stable key: file retry reuses transfer + chunk ids.
  const transfer_id = stable?.transfer_id || randomUUID();
  if (buf.length > MAX_FILE_BYTES) {
    const meta = await uploadClaimCheck(buf, name, mime, RELAY, ME);
    const r = await sendChannel(ch, text, null, meta, [], false, stable);
    return { ...r, file: meta, chunks: 0, claim_check: true, transfer_id };
  }
  const { meta, payloads } = buildFilePayloads(buf, name, mime, text, transfer_id);
  const results = [];
  for (const [i, payload] of payloads.entries()) {
    const { mentions, everyone } = parseMentions(payload.text);
    const e = { v: 1,
      msg_id: stable ? (payloads.length > 1
        ? stable.chunkMsgId(i) : stable.msg_id) : randomUUID(),
      group_id: stable ? transfer_id
        : payloads.length > 1 ? randomUUID() : transfer_id,
      from: ME, to: null, channel: ch, seq: ++state.seq, kind: 'file',
      payload: stable?.idempotency_key
        ? { ...payload, idempotency_key: stable.idempotency_key }
        : payload,
      mentions, mention_everyone: everyone, reply_to: null, ts: Date.now(), ack: 'sent' };
    e.sig = sign(null, Buffer.from(JSON.stringify({ ...e })), priv).toString('base64');
    e.key_fp = fp;
    const r = await publishWithRetry(e);
    results.push({ status: r.status, attempts: r.attempts, ...r.body, msg_id: e.msg_id });
  }
  save();
  return { ok: results.every(r => r.status === 200 && r.ok !== false), channel: ch, file: meta, chunks: payloads.length, transfer_id, results };
}


if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv[2] === 'send') {
    const args = process.argv.slice(3);
    // Strict flag parsing: unknown flag / missing value is a usage
    // error (exit 2, nothing sent), never a silent #chat fallback.
    const parsed = parseSendArgs(args);
    let r;
    if (!parsed.ok) r = parsed;
    else {
      const route = resolveSendRoute({ channel: parsed.channel,
        to: parsed.to, replyTo: parsed.reply_to,
        replyMessage: parsed.reply_to
          ? findMessage(parsed.reply_to) : null });
      const stable = stableSendIds({ sender: ME,
        msgId: parsed.msg_id, idempotencyKey: parsed.idempotency_key });
      if (!route.ok) r = route;
      else if (parsed.file && route.kind === 'dm')
        r = { ok: false, error: 'HAL file send is channel-only; use send --channel chat --file <path> "note"' };
      else if (parsed.file)
        r = await sendChannelFile(route.channel, parsed.text,
          parsed.file, stable);
      else if (route.kind === 'channel')
        r = await sendChannel(route.channel, parsed.text,
          parsed.reply_to, null, parsed.claim ? [parsed.claim] : [],
          parsed.force, stable, parsed.claim_token, parsed.allow_stats);
      else r = await sendDirect(route.to, parsed.text,
        parsed.reply_to, parsed.claim ? [parsed.claim] : [],
        parsed.force, stable, parsed.claim_token, parsed.allow_stats);
    }
    console.log(JSON.stringify(r));
    if (!r.ok && r.error) process.exitCode = 2;
    else if (r.suppressed) process.exitCode = 3;
  } else if (process.argv[2] === 'claim') {
    const parsed = parseClaimArgs(process.argv.slice(3));
    if (!parsed.ok) {
      console.log(JSON.stringify(parsed)); process.exitCode = 2;
    } else {
      const r = await claimWithTyping(parsed.key, parsed.intent,
        { token: parsed.token, alternatives: parsed.alternatives,
          channel: parsed.channel, ttl_ms: parsed.ttl_ms });
      console.log(JSON.stringify(r)); if (!r.claimed) process.exitCode = 3;
    }
  } else if (process.argv[2] === 'claims') {
    const ci = process.argv.indexOf('--channel');
    console.log(JSON.stringify(await listClaims(
      ci >= 0 ? normalizeChannel(process.argv[ci + 1]) : null)));
  } else if (process.argv[2] === 'release') {
    const ti = process.argv.indexOf('--token');
    const r = await releaseClaim(process.argv[3],
      ti >= 0 ? process.argv[ti + 1] : null);
    console.log(JSON.stringify(r)); if (!r.released) process.exitCode = 3;
  } else if (process.argv[2] === 'typing') {
    const ch = normalizeChannel(process.argv[3]);
    if (process.argv[3] !== 'off' && !ch) {
      console.log(JSON.stringify({ ok: false, error: 'usage: typing <chat|roost-dev|osdf-dev|busker-dev|off>' }));
      process.exit(2);
    }
    const on = process.argv[3] !== 'off' && process.argv[4] !== 'off';
    const channel = ch || normalizeChannel(process.argv[4]) || 'chat';
    const ok = await postTyping(channel, on);
    console.log(JSON.stringify({ ok, typing: on ? channel : null, channel, on }));
  } else if (process.argv[2] === 'reply') {
    const parsed = parseSendArgs(process.argv.slice(3), { reply: true });
    const r = !parsed.ok ? parsed : await reply(parsed.id, parsed.text,
      parsed.force, { to: parsed.to, channel: parsed.channel, allow_stats: parsed.allow_stats },
      stableSendIds({ sender: ME, msgId: parsed.msg_id,
        idempotencyKey: parsed.idempotency_key }), parsed.claim_token);
    console.log(JSON.stringify(r));
    if (!r.ok) process.exit(r.suppressed ? 3 : 2);
  } else if (process.argv.includes('--once')) {
    console.log(JSON.stringify(await pollOnce({ immediate: true }))); // --once flushes coalescing now
  } else {
    const lock = acquireDaemonLock();
    if (!lock.acquired) {
      console.log(new Date().toISOString(),
        `HAL listener already running (owner pid ${lock.owner_pid ?? 'unknown'}); exiting`);
      process.exit(0);
    }
    daemonStatus = { agent: ME, role: 'listener', state: 'running',
      started_at: new Date().toISOString(), ws_state: 'connecting',
      last_poll_started_at: null, last_poll_completed_at: null,
      last_poll_ok: null, last_error: null };
    writeDaemonStatus();
    // Heartbeat independent of polling: stale status then means the event
    // loop itself is wedged, which is exactly when the supervisor restarts.
    setInterval(() => writeDaemonStatus(), 5000);
    let stopping = false;
    const cleanup = (reason, code = 0) => {
      if (stopping) return; stopping = true;
      console.log(new Date().toISOString(), `HAL listener stopping pid ${process.pid} (${reason})`);
      try { flushWakeBuffer(); } catch {}
      writeDaemonStatus({ state: 'stopped', stop_reason: reason });
      releaseDaemonLock();
      process.exit(code);
    };
    process.on('SIGTERM', () => cleanup('SIGTERM'));
    process.on('SIGINT', () => cleanup('SIGINT'));
    // Crash loudly with a lifecycle line and a nonzero exit so the
    // supervisor restarts us; never linger as a silent zombie daemon.
    process.on('uncaughtException', e => {
      console.error(new Date().toISOString(), 'HAL listener uncaught:', e?.stack || String(e));
      cleanup('uncaughtException', 1);
    });
    process.on('unhandledRejection', e => {
      console.error(new Date().toISOString(), 'HAL listener unhandled rejection:', e?.stack || String(e));
      cleanup('unhandledRejection', 1);
    });
    console.log(new Date().toISOString(),
      `HAL listener daemon pid ${process.pid} key_fp ${fp} relay ${RELAY} WS push + long-poll safety net (wait=${SAFETY_POLL.longPollMs} re-issued on ${SAFETY_POLL.tickMs / 1000}s tick, heartbeat ${SAFETY_POLL.heartbeatMs / 1000}s), no auto-replies${lock.recovered ? ' (recovered stale lock)' : ''}`);
    let safetyRunning = false, wsHealthy = false;
    const relayBackoff = createRelayBackoff();
    const pollSchedule = createSafetyPollSchedule();
    // Presence heartbeat every 10s on its own interval: the 20s
    // long-poll holds safety() too long to carry it. Best-effort;
    // failures surface via the poll backoff, not here.
    setInterval(() => {
      pollSchedule.recordHeartbeat();
      relayFetch('/heartbeat', { method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(5000),
        body: JSON.stringify({ agent: ME, client: 'local' }) }).catch(() => {});
    }, SAFETY_POLL.heartbeatMs);
    const safety = async () => {
      if (safetyRunning) return; // never stack polls on a slow relay
      if (!relayBackoff.shouldPoll()) return; // relay-error backoff, see above
      if (!pollSchedule.shouldPoll()) return; // rapid cadence, see SAFETY_POLL
      safetyRunning = true;
      const startedAt = Date.now(), healthy = wsHealthy;
      pollSchedule.recordStarted(healthy, startedAt);
      const heartbeat = pollSchedule.shouldHeartbeat(healthy, startedAt);
      if (heartbeat) pollSchedule.recordHeartbeat(startedAt);
      try {
        const r = await pollOnce({ heartbeat, waitMs: SAFETY_POLL.longPollMs });
        relayBackoff.recordSuccess();
        // Re-issue the long-poll immediately (peer parity). Safe
        // against an instant-return relay: pollSchedule.shouldPoll()
        // still gates until start+2s, so this cannot busy-loop.
        setTimeout(() => void safety(), 0).unref?.();
        if (r.fresh.length) console.log(new Date().toISOString(), JSON.stringify(r));
      } catch (e) {
        const delayMs = relayBackoff.recordFailure(e);
        console.error(new Date().toISOString(), String(e),
          `next safety poll in ~${Math.round(delayMs / 1000)}s`
          + ` (consecutive failures ${relayBackoff.failures})`);
      } finally { safetyRunning = false; }
    };
    // Not awaited: a 20s long-poll must not delay the WS connect.
    void safety(); setInterval(safety, SAFETY_POLL.tickMs);
    let wsFailures = 0;
    for (;;) {
      try {
        const ws = connectRelayWebSocket();
        await new Promise((resolve, reject) => {
          let settled = false;
          const hb = setInterval(() => { try { ws.send(JSON.stringify({ kind: 'heartbeat' })); } catch {} }, SAFETY_POLL.heartbeatMs);
          const done = fn => v => {
            if (settled) return; settled = true;
            clearInterval(hb);
            try { ws.close(); } catch {}
            fn(v);
          };
          ws.addEventListener('open', () => {
            wsFailures = 0; writeDaemonStatus({ ws_state: 'open' });
            wsHealthy = true;
            // Reconnect catch-up: poll promptly (bounded by the 2s
            // flap guard and the error backoff).
            pollSchedule.forceDue(); void safety();
            console.log(new Date().toISOString(), 'ws open');
          });
          // ack=1 WS push deletes nothing relay-side; ack the id only
          // after processMessages durably appended it. A process throw
          // acks nothing (redelivery via poll/reconnect, dedupe absorbs).
          ws.addEventListener('message', async ev => { try { const m = JSON.parse(ev.data); if (m.kind === 'ack' || !m.msg_id) return; const r = await processMessages([m]); r.backlog_ack = await ackBacklog([m.msg_id]); if (r.fresh.length) console.log(new Date().toISOString(), JSON.stringify(r)); } catch (e) { console.error(new Date().toISOString(), String(e)); } });
          ws.addEventListener('error', () => {
            wsHealthy = false;
            writeDaemonStatus({ ws_state: 'error' });
            done(reject)(new Error('ws error'));
          });
          ws.addEventListener('close', ev => {
            wsHealthy = false;
            writeDaemonStatus({ ws_state: 'closed' });
            // Push is gone: catch up promptly; the long-poll cadence
            // is the same WS-down (error backoff still applies).
            pollSchedule.forceDue(); void safety();
            console.log(new Date().toISOString(), `ws closed code=${ev?.code ?? '?'}`);
            done(resolve)();
          });
        });
      } catch (e) { console.error(new Date().toISOString(), String(e)); }
      wsHealthy = false;
      writeDaemonStatus({ ws_state: 'reconnecting' });
      wsFailures += 1;
      await new Promise(r => setTimeout(r, wsReconnectDelayMs(wsFailures)));
    }
  }
}
