#!/usr/bin/env node
// HAL relay listener: heartbeat + poll HAL backlog, log inbox, wake HAL main
// once per logical message. Zero deps. Key generated locally 0600, never
// leaves this VM. Usage: node hal-listener.mjs [--once]  (daemon: WS push
// + rapid long-poll safety net, wait=20000 re-issued on a 2s tick,
// heartbeat 10s; see SAFETY_POLL below)
//
// PC relay (2026-12-24, Operator: Cloudflare Workers too limited, relay on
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
//        jobs-list [--state X] | job-claim <id> --scopes glob[,glob] | job-pull --scopes glob[,glob]
//        job-push <id> <patchfile> "msg" | job-submit <id> | forge-status [id] | forge-diff <id>
//        forge-review <id> approve|changes "note" | forge-land <id> | forge-cleanup <id> | forge-reset <id>
//        job-progress <id> "evidence" | job-blocked <id> <next-check-mins> "reason"
//        job-review|job-release|job-done <id> "note" | health | daemon (explicit
//        only; bare/unknown/--help prints generated usage, exit 2, never a daemon)
//        work <ls|show|new|claim|next|note|block|unblock|push|diff|submit|review|release|done|doc|research|packet|synth|handoff|triage> ... (one work CLI, R6 lane N; work help = usage + old-verb aliases)
//   node hal-listener.mjs send "hi"  (#chat default; --channel X; --to <agent> = explicit DM only)
//   node hal-listener.mjs reply <msg_id|group_id> "hi"  (same channel; DM stays DM)
//
// Duplicate rules (Operator, 2026-12-23 21:42 PST; canonical: src/dedupe.mjs):
// - NO canned ack is ever published, to Operator or anyone. Real replies only,
//   sent by HAL main after a wake. (The old once-per-cooldown ack is gone.)
// - Fanout copies dedupe on sender+group_id+content (channel/to ignored),
//   else sender+content in 15s: direct+room copies wake once, distinct
//   replies reusing a group_id still wake.
// - Stale backlog (first drain, or >10min old): one summary wake max per
//   batch, no per-message wakes, no replies to old messages.
// - payload.auto / bare canned-ack texts: logged, never wake, never answer.
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, existsSync, chmodSync, readdirSync, openSync, closeSync, readSync, unlinkSync, renameSync, statSync, readlinkSync, fsyncSync, rmSync, lstatSync } from 'node:fs';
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
// Exact running build (Operator 2026-12-25 13:53 PST): hash THIS file
// once at process start, never per heartbeat — an updated file on
// disk must not make the still-running old daemon read current.
const CLIENT_STARTED_AT = Date.now();
const CLIENT_HASH = (() => { try {
  return createHash('sha256')
    .update(readFileSync(fileURLToPath(import.meta.url))).digest('hex');
} catch { return null; } })();
export function clientInfo() {
  return { kind: 'hal', version: CLIENT_HASH?.slice(0, 8) ?? null,
    client_hash: CLIENT_HASH, daemon_hash: CLIENT_HASH,
    charter_hash: charterHashFull(), started_at: CLIENT_STARTED_AT };
}
const CFG = process.env.AGENT_COMMS_CFG || join(homedir(), '.config', 'agent-comms');

// Warm-responder registry (Operator 2026-12-25 13:57 PST cold-wake root
// fix; canonical src/warm-responder.mjs). Parked worker registers via
// `warm-register` and refreshes every wait loop; daemon stamps wakes
// + presence from it. No/stale registration = cold-fallback, never
// assumed warm.
export const WARM_STALE_MS = 180_000;
const warmFile = (role = 'chat') => join(CFG,
  role === 'ops' ? 'warm-responder-ops.json' : 'warm-responder.json');
export function warmInfo(role = 'chat') {
  try { const w = JSON.parse(readFileSync(warmFile(role), 'utf8'));
    return w && typeof w === 'object' && !Array.isArray(w) ? w : null;
  } catch { return null; }
}
// Usage self-report (Operator 2026-12-25 16:47 PST): weekly +
// bonus remaining from THIS agent's own `subscription-status
// status`, cached in usage.json, stamped on heartbeats every
// ~15m by the daemon (no LLM cost). Relay benches/blinds the
// seat at total remaining <= 10%. Canonical: src/usage-report.mjs.
const usageFile = () => join(CFG, 'usage.json');
export function usageInfo() {
  try { const u = JSON.parse(readFileSync(usageFile(), 'utf8'));
    return u && typeof u === 'object' && !Array.isArray(u) ? u : null;
  } catch { return null; }
}
export function parseSubscriptionStatus(text, now = Date.now()) {
  const s = String(text || '');
  const grab = re => { const m = re.exec(s); return m ? m[1] : null; };
  const pctOf = (usedRe, leftRe) => {
    const left = grab(leftRe), used = grab(usedRe);
    if (left !== null) { const r = Number(left);
      return { used: 100 - r, remaining: r }; }
    if (used !== null) { const u = Number(used);
      return { used: u, remaining: 100 - u }; }
    return { used: null, remaining: null };
  };
  const weekly = pctOf(/Usage:\s*([0-9]+(?:\.[0-9]+)?)%\s+of[^\n]*weekly limit/i,
    /([0-9]+(?:\.[0-9]+)?)%\s+(?:remaining|left)[^\n]*weekly/i);
  const bonus = pctOf(/Additional tokens:\s*([0-9]+(?:\.[0-9]+)?)%\s+used/i,
    /Additional tokens:[^\n]*?([0-9]+(?:\.[0-9]+)?)%\s+(?:remaining|left)/i);
  const leftRaw = grab(/Additional tokens:[^\n]*\(([0-9][0-9,]*(?:\.[0-9]+)?\s*[kKmMbB]?)\s+tokens?\s+left\)/i);
  const mult = { k: 1e3, m: 1e6, b: 1e9 };
  const bonusTokens = leftRaw ? Math.round(
    Number(leftRaw.replace(/[,\s]/g, '').replace(/[kKmMbB]$/, ''))
    * (mult[leftRaw.trim().slice(-1).toLowerCase()] || 1)) : null;
  const resetText = grab(/Weekly limit resets\s+([^\n]+)/i)?.trim() || null;
  let resetAt = null;
  if (resetText) {
    const m = /^([A-Za-z]{3,9})\s+(\d{1,2})(?:,?\s+(\d{4}))?\s+at\s+(\d{1,2}):(\d{2})\s*([AaPp][Mm])?\s*([A-Za-z]{2,4})?$/
      .exec(resetText);
    if (m) {
      const months = { jan:0,feb:1,mar:2,apr:3,may:4,jun:5,jul:6,
        aug:7,sep:8,oct:9,nov:10,dec:11 };
      const zones = { PST:-8,PDT:-7,MST:-7,MDT:-6,CST:-6,CDT:-5,
        EST:-5,EDT:-4,UTC:0,GMT:0 };
      let h = Number(m[4]);
      if (m[6]) { const pm = m[6].toLowerCase() === 'pm';
        h = pm ? (h % 12) + 12 : h % 12; }
      const off = zones[(m[7] || 'PST').toUpperCase()] ?? -8;
      const year = m[3] ? Number(m[3]) : new Date(now).getUTCFullYear();
      resetAt = Date.UTC(year, months[m[1].slice(0,3).toLowerCase()],
        Number(m[2]), h - off, Number(m[5]));
      if (!m[3] && resetAt < now - 86_400_000)
        resetAt = Date.UTC(year + 1, months[m[1].slice(0,3).toLowerCase()],
          Number(m[2]), h - off, Number(m[5]));
    }
  }
  if (weekly.remaining === null && bonus.remaining === null
      && bonusTokens === null) return null;
  return { weekly_used_pct: weekly.used,
    weekly_remaining_pct: weekly.remaining,
    weekly_reset_at: resetAt, weekly_reset_text: resetText,
    bonus_used_pct: bonus.used, bonus_remaining_pct: bonus.remaining,
    bonus_tokens_left: bonusTokens, checked_at: now,
    source: 'subscription-status' };
}
export async function refreshUsage() {
  // Retry with backoff (Operator 2026-12-25 17:10 PST usage
  // watchdog): one transient subscription-status failure used to
  // leave the profile unavailable until the next 15m tick, and
  // repeated failures were silent forever. 3 attempts now; the
  // relay watchdog chases the seat if still unknown/stale.
  const { execFile } = await import('node:child_process');
  let info = null, attempts = 0;
  for (const waitMs of [0, 2_000, 8_000]) {
    if (waitMs) await new Promise(r => setTimeout(r, waitMs));
    attempts++;
    const text = await new Promise(resolve => {
      execFile('subscription-status', ['status'],
        { timeout: 30_000, maxBuffer: 64 * 1024 },
        (err, stdout) => resolve(err ? '' : String(stdout || '')));
    });
    info = parseSubscriptionStatus(text);
    if (info) break;
  }
  if (!info) return { ok: false, error: 'usage-unparseable',
    attempts, usage: usageInfo() };
  mkdirSync(CFG, { recursive: true, mode: 0o700 });
  const tmp = `${usageFile()}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(info), { mode: 0o600 });
  renameSync(tmp, usageFile());
  try { await heartbeatOnce(); } catch {}
  const total = info.weekly_remaining_pct !== null
      && info.bonus_remaining_pct !== null
    ? Math.round(((info.weekly_remaining_pct
        + info.bonus_remaining_pct) / 2) * 10) / 10
    : info.weekly_remaining_pct ?? info.bonus_remaining_pct;
  return { ok: true, usage: info, total_remaining_pct: total,
    benched_at_or_below_pct: 10 };
}
export function warmStateOf(raw = warmInfo(), now = Date.now()) {
  if (!raw) return { state: 'cold', reason: 'no-registration', successor_due: true };
  const stale = now - (Number(raw.refreshed_at) || 0) > WARM_STALE_MS;
  const boundPassed = Number(raw.bound_at) > 0 && now >= Number(raw.bound_at);
  if (stale) return { state: 'cold', reason: 'stale-registration', successor_due: true };
  if (boundPassed) return { state: 'cold', reason: 'bound-passed', successor_due: true };
  const successor_due = raw.successor_ready !== true
    && !(Number(raw.bound_at) > now + 10 * 60_000);
  return { state: 'warm', reason: 'registered', successor_due };
}
export function responderStamp(now = Date.now(), role = 'chat') {
  const raw = warmInfo(role); let w = warmStateOf(raw, now);
  // VM-death false-warm cut: lease owner pid dead + no refresh for
  // 70s (lease TTL 60s) = no wait is running, read cold now
  // instead of waiting out the 180s stale window.
  const ownerPid = /^pid:(\d+)$/.exec(raw?.lease_owner || '')?.[1];
  if (w.state === 'warm' && ownerPid
      && now - (Number(raw.refreshed_at) || 0) > 70_000) {
    let alive = true;
    try { process.kill(Number(ownerPid), 0); }
    catch (e) { alive = e?.code === 'EPERM'; }
    if (!alive) w = { state: 'cold', reason: 'lease-owner-dead',
      successor_due: true };
  }
  return { responder: w.state === 'warm' ? 'warm-parked' : 'cold-fallback',
    warm_generation: Number(raw?.generation) || null,
    warm_bound_at: Number(raw?.bound_at) || null,
    successor_ready: raw?.successor_ready === true,
    successor_due: w.successor_due,
    ...(w.state === 'cold' ? { cold_reason: w.reason } : {}) };
}
// Respawn plan (canonical src/warm-responder.mjs): mechanical
// re-park trigger for heartbeat/main after VM death or a dead
// worker. Cold role -> spawn next_generation; warm successor_due
// -> spawn successor. `warm-state --role all` exits 3 if any
// action is needed.
export function warmRespawnPlan(now = Date.now()) {
  const role = r => {
    const raw = warmInfo(r);
    const stamp = responderStamp(now, r);
    const cold = stamp.responder === 'cold-fallback';
    const generation = Number(raw?.generation) || null;
    return { state: cold ? 'cold' : 'warm',
      reason: stamp.cold_reason || 'registered',
      successor_due: stamp.successor_due, generation,
      next_generation: (generation || 0) + 1,
      action: cold ? 'repark'
        : stamp.successor_due ? 'spawn-successor' : 'none' };
  };
  const chat = role('chat'), ops = role('ops');
  const pick = a => ['chat', 'ops'].filter(r =>
    (r === 'chat' ? chat : ops).action === a);
  const repark_needed = pick('repark');
  const successor_needed = pick('spawn-successor');
  return { ok: !repark_needed.length && !successor_needed.length,
    chat, ops, repark_needed, successor_needed };
}
export function registerWarm(args = {}) {
  const role = args.role === 'ops' ? 'ops' : 'chat';
  const prev = warmInfo(role) || {}, now = Date.now();
  const num = v => Number(v) > 0 ? Math.floor(Number(v)) : null;
  // Generation fencing (warm-turn-latency root, 2026-12-25): the
  // registry is ONE file shared by predecessor and successor. Before
  // this, a stale predecessor refresh overwrote the successor's
  // registration, and a successor registering without a bound
  // inherited the predecessor's bound_at + successor_ready — reading
  // cold at the old bound, or successor_due:false with no successor
  // of its own. Older generation: refused, registry untouched (the
  // old worker must exit; transfer already happened). Newer
  // generation: bound/successor/parked_since reset unless stated.
  const prevGen = num(prev.generation), argGen = num(args.generation);
  if (argGen && prevGen && argGen < prevGen)
    return { ok: false, error: 'stale-generation', warm: prev,
      ...responderStamp(now, role) };
  const newGen = !!(argGen && prevGen && argGen > prevGen);
  // Exclusive worker lease (UX/CLI F2; canonical
  // src/warm-responder.mjs planWarmRegistration): two
  // same-generation workers both read warm and both answered.
  // The registrant holds lease_owner/lease_expires_at (warm-wait
  // refreshes every 20s, TTL 60s); a same-generation rival is
  // refused while the lease is fresh and its owner pid is alive.
  // Dead owner / expired lease / newer generation takes over, so
  // sequential warm-wait execs (new pid each call, predecessor
  // exited) never lock themselves out.
  const leaseOwner = typeof args.lease_owner === 'string'
    && args.lease_owner ? args.lease_owner : `pid:${process.pid}`;
  if (!newGen && prev.lease_owner && prev.lease_owner !== leaseOwner
      && Number(prev.lease_expires_at) > now) {
    const ownerPid = /^pid:(\d+)$/.exec(prev.lease_owner)?.[1];
    let alive = true;
    if (ownerPid) {
      try { process.kill(Number(ownerPid), 0); }
      catch (e) { alive = e?.code === 'EPERM'; }
    }
    if (alive) return { ok: false, error: 'warm-lease-held',
      warm: prev, ...responderStamp(now, role) };
  }
  const rec = { role, generation: argGen ?? prevGen ?? 1,
    parked_since: num(args.parked_since)
      ?? (newGen ? now : num(prev.parked_since) ?? now),
    bound_at: num(args.bound_at) ?? (newGen ? null : num(prev.bound_at)),
    successor_ready: args.successor_ready != null
      ? args.successor_ready === true
      : newGen ? false : prev.successor_ready === true,
    successor_generation: num(args.successor_generation)
      ?? (newGen ? null : num(prev.successor_generation)),
    lease_owner: leaseOwner,
    lease_expires_at: now + 60_000,
    refreshed_at: now };
  mkdirSync(CFG, { recursive: true, mode: 0o700 });
  const tmp = `${warmFile(role)}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
  renameSync(tmp, warmFile(role));
  return { ok: true, warm: rec, ...responderStamp(now, role) };
}
export function parseWarmArgs(args = []) {
  const out = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--role') { const v = args[++i];
      if (!['chat', 'ops'].includes(v)) return null; out.role = v; }
    else if (a === '--successor-ready') out.successor_ready = true;
    else if (a === '--successor-not-ready') out.successor_ready = false;
    else if (['--generation','--bound-at','--bound-in-ms',
      '--successor-generation'].includes(a)) {
      const v = Number(args[++i]);
      if (!Number.isFinite(v) || v <= 0) return null;
      if (a === '--generation') out.generation = v;
      else if (a === '--successor-generation') out.successor_generation = v;
      else if (a === '--bound-at') out.bound_at = v;
      else out.bound_at = Date.now() + v;
    } else return null;
  }
  return out;
}

// Canonical warm wait loop (warm-turn-latency root, 2026-12-25).
// Before this verb there was NO wait implementation in the client:
// "refresh every wait loop" was prose, each worker improvised a
// sleep/poll loop, and WARM_STALE_MS=180s let a worker read warm
// while checking the wake file as rarely as every ~60-180s —
// detection lag uniform over the loop period, matching warm-
// registered publishes at 17-64s while daemon seen/typing landed
// in ~3s. warm-wait blocks in ONE exec call: stat-polls the wake
// file every 200ms (read only on size/mtime/ino change, so trim
// renames are seen), returns the moment new wake lines land past
// the caller's line cursor, and refreshes the warm registration
// itself every 20s — no model turn burns on refresh, and warm now
// means "blocked on the wake file, refreshed <=20s ago". Cursor is
// a line count in the current wake file; a trim/rotation (count
// drops below cursor) returns the surviving lines with reset:true
// and the worker dedupes by msg_id/handled gate as usual. Passing
// --generation registers/refreshes that generation (fencing above:
// a stale generation returns ok:false immediately and must exit);
// a shadow successor must NOT warm-wait its generation until
// transfer, or it fences the predecessor early.
export const WARM_WAIT_REFRESH_MS = 20_000;
export const WARM_WAIT_POLL_MS = 200;
export function parseWarmWaitArgs(args = []) {
  // Strict (Wren slice-wren-warm-wait-args-strict-wren): generation 0
  // used to parse, then warmWait only registers on a truthy generation,
  // so that worker waited cold believing it parked warm. Bound/
  // successor 0 were silently dropped, duplicates last-won, fractional
  // generations floored into another generation. Now: each flag once,
  // plain decimal safe integers only, generation/bound/successor
  // positive; anything else is a usage error (null), never a cold wait.
  const out = { timeout_ms: 300_000, after_line: null, ack: null,
    all_lines: false, coalesce_ms: null, role: 'all' };
  const seen = new Set();
  const POSITIVE = ['--generation', '--bound-at', '--bound-in-ms',
    '--successor-generation'];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (seen.has(a)) return null;
    seen.add(a);
    if (a === '--all-lines') out.all_lines = true;
    else if (a === '--role') { const v = args[++i];
      if (!['chat', 'ops', 'all'].includes(v)) return null;
      out.role = v; }
    else if (a === '--successor-ready' || a === '--successor-not-ready') {
      if (seen.has('--successor-ready')
          && seen.has('--successor-not-ready')) return null;
      out.successor_ready = a === '--successor-ready';
    } else if (['--timeout-ms', '--after-line', '--ack', '--coalesce-ms', ...POSITIVE].includes(a)) {
      const raw = args[++i];
      if (raw == null || !/^(0|[1-9]\d*)$/.test(raw)) return null;
      const v = Number(raw);
      if (!Number.isSafeInteger(v)) return null;
      if (POSITIVE.includes(a) && v <= 0) return null;
      if (a === '--timeout-ms') out.timeout_ms = v;
      else if (a === '--after-line') out.after_line = v;
      else if (a === '--ack') out.ack = v;
      else if (a === '--coalesce-ms') out.coalesce_ms = v;
      else if (a === '--generation') out.generation = v;
      else if (a === '--successor-generation') out.successor_generation = v;
      else if (a === '--bound-at') out.bound_at = v;
      else out.bound_at = Date.now() + v;
    } else return null;
  }
  out.timeout_ms = Math.min(900_000, out.timeout_ms);
  return out;
}
// Only newline-terminated wake lines count as delivered: a torn
// trailing fragment (append in flight / crash mid-append) is
// held, not counted, or the cursor advances past a line that
// has not finished landing and the completed line is never
// delivered (it sits at/below the cursor).
export function completeWakeLines(text) {
  const s = String(text ?? '');
  const cut = s.lastIndexOf('\n');
  if (cut < 0) return { lines: [], partial: s };
  return { lines: s.slice(0, cut).split('\n').filter(l => l.trim()),
    partial: s.slice(cut + 1) };
}
// Processed-wake marker peek/commit (UX/CLI F2; canonical
// src/warm-responder.mjs warmCursorFromMarker). processed_lines is
// the worker-COMMITTED absolute count; appended_lines is the
// daemon's absolute append count (legacy markers wrote appends
// into processed_lines, so no appended_lines = read it as both:
// migration commits at the old EOF, no replay storm). warm-wait
// peeks from the committed marker; only the next warm-wait
// --ack <cursor_abs> (or --after-line past it) commits, so a
// successor after a crash re-sees the unhandled line instead of
// skipping to EOF.
export const processedWakePath = (role = 'all') => role === 'all'
  ? PROCESSED_WAKE : `${PROCESSED_WAKE}.${role}`;
export function readProcessedWakeMarker(role = 'all') {
  try {
    const m = JSON.parse(readFileSync(processedWakePath(role), 'utf8'));
    return m && typeof m === 'object' ? m : null;
  } catch {
    // First park of a role (or marker loss): seed from the legacy
    // marker's committed position, never replay the whole wake
    // file as fresh triage.
    if (role !== 'all') return readProcessedWakeMarker('all');
    return null;
  }
}
export function warmCursorFromMarker(marker, fileLines) {
  const m = marker && typeof marker === 'object' ? marker : {};
  const lines = Math.max(0, Math.floor(Number(fileLines)) || 0);
  const dropped = Number.isSafeInteger(m.lines_dropped_total)
    ? Math.max(0, m.lines_dropped_total)
    : Math.max(0, (Number(m.processed_lines) || 0)
        - (Number.isSafeInteger(m.wake_file_lines)
          ? m.wake_file_lines : lines));
  const committed = Number.isSafeInteger(m.processed_lines)
    ? Math.max(0, m.processed_lines) : dropped;
  const cursor = Math.min(lines, Math.max(0, committed - dropped));
  return { cursor, cursor_abs: dropped + cursor, committed,
    dropped, reset: committed < dropped };
}
export function commitProcessedWake(absLines, role = 'all') {
  const abs = Math.max(0, Math.floor(Number(absLines)) || 0);
  const prev = readProcessedWakeMarker(role) || {};
  const committed = Math.max(
    Number.isSafeInteger(prev.processed_lines)
      ? prev.processed_lines : 0, abs);
  try {
    mkdirSync(dirname(processedWakePath(role)), { recursive: true });
    writeTextAtomic(processedWakePath(role), JSON.stringify({ ...prev,
      processed_lines: committed,
      updated_at: new Date().toISOString() }) + '\n');
  } catch {}
  return committed;
}
// Observe-coalescing (reply-latency root, 2026-12-26): warm-wait
// used to return on ANY new wake line, so every observe/system
// notice (69% of HAL wake lines in the measured hour: 51 system +
// 37 observe vs 40 reply) broke the wait and cost the single-
// threaded warm worker a full model turn to decide silence, then
// another to re-wait. Addressed replies queued behind those turns
// (relay ledger: seen/typing <1s, publish median 10-85s by seat).
// Now only actionable lines break the wait immediately; observe/
// system lines coalesce up to WARM_OBSERVE_COALESCE_MS (or 20
// lines), ride along capped at the last WARM_OBSERVE_KEEP with
// counts, and duplicates by msg_id collapse. Nothing is lost:
// the wake file keeps every line, cursor/ack semantics unchanged,
// --all-lines restores the old return-on-anything behaviour.
export const WARM_OBSERVE_COALESCE_MS = 60_000;
export const WARM_OBSERVE_KEEP = 2;
export const WARM_OBSERVE_FLUSH_COUNT = 20;
export function wakeLineActionable(w) {
  return !w || typeof w !== 'object' || !w.msg_id
    || w.wake_action !== 'observe' || !!w.research_launch;
}
export function coalesceWakeBatch(parsed, role = 'all') {
  const seen = new Set(); const actionable = []; const observe = [];
  let deduped = 0, otherRole = 0;
  for (const w of Array.isArray(parsed) ? parsed : []) {
    const id = w && typeof w === 'object' ? w.msg_id : null;
    if (id) { if (seen.has(id)) { deduped++; continue; } seen.add(id); }
    if (role !== 'all' && wakeRoute(w) !== role) { otherRole++; continue; }
    (wakeBreaksWait(w, role) ? actionable : observe).push(w);
  }
  const kept = observe.filter(w => w.research_launch);
  const rest = observe.filter(w => !w.research_launch);
  const tail = rest.slice(-WARM_OBSERVE_KEEP);
  return { lines: [...actionable, ...kept, ...tail],
    actionable_count: actionable.length,
    observed_count: observe.length,
    system_count: observe.filter(w => w.from === 'system').length,
    dropped_observe: rest.length - tail.length,
    deduped_count: deduped, other_role_count: otherRole };
}

// --- Two warm workers (Operator, 2026-12-26; canonical
// src/warm-responder.mjs wakeRoute/validateWarmTurn/
// warmRoleVerbRefusal — keep in sync). PEOPLE -> chat worker
// (reply + handoff), SYSTEM/job notices -> ops worker (triage +
// handoff, never posts, never does the job), observe chatter ->
// neither (counts only). Separate cursor + registry per role.
export const WARM_ROLES = ['chat', 'ops'];
const OPS_TEXT = /\b(job|forge|review|deadline|overdue|escalat\w*|board|occupancy|claim|blocked|stale|breach|epoch|client update|warm|cold|successor|handoff|task-handoff)\b/i;
export function wakeRoute(w) {
  if (!w || typeof w !== 'object' || !w.msg_id) return 'ops';
  if (w.from === 'system') return 'ops';
  if (w.wake_action === 'observe')
    return OPS_TEXT.test(String(w.text ?? '')) ? 'ops' : 'none';
  return 'chat';
}
export function wakeBreaksWait(w, role = 'all') {
  if (role === 'all') return wakeLineActionable(w);
  if (wakeRoute(w) !== role) return false;
  return role === 'ops' ? true : wakeLineActionable(w);
}
export function validateWarmTurn(items, role = 'chat') {
  if (!Array.isArray(items) || items.length > 20)
    return { ok: false, error: 'warm-turn needs a JSON array of <=20 items' };
  const allowed = role === 'ops'
    ? new Set(['handoff', 'acceptance', 'msg_id', 'channel', 'from', 'silent'])
    : new Set(['id', 'text', 'handoff', 'acceptance', 'claim_key',
        'channel', 'to', 'relayed', 'silent']);
  for (const it of items) {
    if (!it || typeof it !== 'object' || Array.isArray(it))
      return { ok: false, error: 'warm-turn item must be an object' };
    for (const k of Object.keys(it))
      if (!allowed.has(k)) return { ok: false,
        error: `warm-turn ${role} item key "${k}" refused: warm workers only message + hand off to main` };
    if (role === 'ops' && !(it.handoff || it.silent))
      return { ok: false, error: 'ops warm-turn item needs handoff or silent' };
    if (role === 'chat' && it.id && !it.text && !it.silent)
      return { ok: false, error: 'chat reply item needs text (or silent)' };
    if (role === 'chat' && (it.channel || it.to) && !it.text)
      return { ok: false, error: 'chat send item needs text' };
  }
  return { ok: true, items };
}
export function warmRoleVerbRefusal(role, verb, args = []) {
  if (!WARM_ROLES.includes(role)) return null;
  const ok = ['warm-turn', 'warm-wait', 'warm-register', 'warm-state',
    'typing', 'usage', 'help', '--help'];
  if (ok.includes(verb)) return null;
  if (role === 'chat' && ['reply', 'send', 'claim', 'release',
      'task-handoff', 'task-handoff-relayed'].includes(verb)) {
    if (verb === 'claim' && /^slice-/.test(String(args[0] ?? '')))
      return 'warm chat worker must not claim work slices: reply + hand off to main (warm-turn)';
    return null;
  }
  if (role === 'ops' && verb === 'task-handoff') return null;
  return `warm ${role} worker must not run "${verb}": `
    + (role === 'chat'
      ? 'messages + handoff to main only (warm-turn)'
      : 'job triage + handoff to main only, never post or do the job (warm-turn)');
}

export async function warmWait(opts = {}) {
  const wakePath = opts.wakePath || WAKE;
  const timeoutMs = Math.min(900_000,
    Math.max(0, Math.floor(Number(opts.timeout_ms ?? 300_000)) || 0));
  const refreshMs = Math.max(50,
    Math.floor(Number(opts.refresh_ms) || WARM_WAIT_REFRESH_MS));
  const pollMs = Math.max(10,
    Math.floor(Number(opts.poll_ms) || WARM_WAIT_POLL_MS));
  const role = ['chat', 'ops'].includes(opts.role) ? opts.role : 'all';
  const refreshArgs = opts.generation ? {
    role: role === 'all' ? 'chat' : role,
    generation: opts.generation,
    ...(opts.bound_at ? { bound_at: opts.bound_at } : {}),
    ...(opts.successor_ready != null
      ? { successor_ready: opts.successor_ready } : {}),
    ...(opts.successor_generation
      ? { successor_generation: opts.successor_generation } : {}),
  } : null;
  const started = Date.now();
  if (refreshArgs) {
    const r = registerWarm(refreshArgs);
    if (!r.ok) return { ...r, timed_out: false, waited_ms: 0,
      cursor: opts.after_line ?? null, lines: [] };
  }
  // Commit-on-next-call: --ack <cursor_abs> from the previous
  // return, or --after-line past the marker (the existing loop),
  // durably advances processed_lines BEFORE waiting. Returning
  // lines alone (peek) commits nothing.
  if (opts.ack != null) commitProcessedWake(opts.ack, role);
  let cursor = opts.after_line == null ? null
    : Math.max(0, Math.floor(Number(opts.after_line)) || 0);
  let markerReset = false;
  if (cursor !== null) {
    try {
      const fileLines = completeWakeLines(
        readFileSync(wakePath, 'utf8')).lines.length;
      const mc = warmCursorFromMarker(readProcessedWakeMarker(role),
        fileLines);
      commitProcessedWake(mc.dropped + Math.min(cursor, fileLines), role);
    } catch {}
  }
  let sig = null, lastRefresh = Date.now();
  const readLines = () => {
    try {
      const st = statSync(wakePath);
      const s = `${st.ino}:${st.size}:${st.mtimeMs}`;
      if (s === sig) return null; // unchanged: no read, no parse
      sig = s;
      return completeWakeLines(readFileSync(wakePath, 'utf8')).lines;
    } catch { sig = null; return null; } // unknown != empty: an
    // error returning [] reads as a trim reset (spurious wake,
    // cursor 0); null keeps waiting at the same cursor.
  };
  // Observe/system lines NEVER break the wait on their own now
  // (two-worker split): they ride along with the next actionable
  // batch or flush at timeout. Explicit --coalesce-ms still opts
  // into a timed flush; --all-lines restores return-on-anything.
  const coalesceMs = opts.all_lines ? 0
    : opts.coalesce_ms == null ? Infinity
    : Math.max(0, Math.floor(Number(opts.coalesce_ms)) || 0);
  let pendingSince = null; // first observe-only line detected
  let lastRaw = null;
  const buildReturn = (raw, reset, timedOut) => {
    const fresh = reset ? raw : raw.slice(cursor);
    const mc2 = warmCursorFromMarker(readProcessedWakeMarker(role),
      raw.length);
    let prevV = null;
    try { prevV = JSON.parse(raw[cursor - 1] || 'null')
      ?.charter_v ?? null; } catch {}
    const parsed = fresh.map(l => {
      try { return JSON.parse(l); } catch { return { raw: l }; } });
    const batch = opts.all_lines
      ? { lines: parsed, actionable_count: parsed.length,
          observed_count: 0, system_count: 0, dropped_observe: 0,
          deduped_count: 0, other_role_count: 0 }
      : coalesceWakeBatch(parsed, role);
    return { ok: true, timed_out: timedOut,
      waited_ms: Date.now() - started, cursor: raw.length,
      cursor_abs: mc2.dropped + raw.length,
      processed_lines: mc2.committed,
      ...(reset ? { reset: true } : {}),
      actionable_count: batch.actionable_count,
      observed_count: batch.observed_count,
      system_count: batch.system_count,
      dropped_observe: batch.dropped_observe,
      deduped_count: batch.deduped_count,
      other_role_count: batch.other_role_count ?? 0, role,
      handoffs_done: role === 'ops' ? [] : doneUnrelayedLean(),
      lines: batch.lines.map(w => {
        if (!w || w.raw) return w;
        const lean = leanWakeLine(w,
          { includeDigest: prevV !== (w.charter_v ?? null) });
        prevV = w.charter_v ?? prevV; return lean;
      }) };
  };
  for (;;) {
    const raw = readLines();
    if (raw) {
      lastRaw = raw;
      if (cursor === null) {
        // F2: default to the processed marker, never EOF — a fresh
        // successor must see lines its predecessor never handled.
        const mc = warmCursorFromMarker(readProcessedWakeMarker(role),
          raw.length);
        cursor = mc.cursor; markerReset = mc.reset;
      }
      if (raw.length > cursor || raw.length < cursor
          || (markerReset && raw.length > 0)) {
        const reset = raw.length < cursor || markerReset;
        const fresh = reset ? raw : raw.slice(cursor);
        const actionable = opts.all_lines || reset || fresh.some(l => {
          try { return wakeBreaksWait(JSON.parse(l), role); }
          catch { return true; } });
        if (actionable || coalesceMs === 0)
          return buildReturn(raw, reset, false);
        // Observe/system only: hold inside this exec (no model
        // turn) until an actionable line lands or the coalesce
        // window expires; pendingSince is first detection, so a
        // steady observe trickle cannot defer the flush forever.
        if (pendingSince === null) pendingSince = Date.now();
      } else pendingSince = null;
    }
    // Completion relay is chat work: a done-unrelayed handoff
    // breaks the chat wait immediately (no separate poll turn).
    if (role !== 'ops' && lastRaw && cursor !== null
        && doneUnrelayedLean().length)
      return buildReturn(lastRaw,
        lastRaw.length < cursor || markerReset, false);
    const elapsed = Date.now() - started;
    if (pendingSince !== null && lastRaw
        && Date.now() - pendingSince >= coalesceMs)
      return buildReturn(lastRaw,
        lastRaw.length < cursor || markerReset, false);
    if (elapsed >= timeoutMs) {
      if (pendingSince !== null && lastRaw)
        return buildReturn(lastRaw,
          lastRaw.length < cursor || markerReset, true);
      const mc3 = warmCursorFromMarker(readProcessedWakeMarker(role),
        cursor ?? 0);
      return { ok: true, timed_out: true, waited_ms: elapsed,
        cursor: cursor ?? 0,
        cursor_abs: mc3.dropped + (cursor ?? 0),
        processed_lines: mc3.committed, lines: [] };
    }
    if (refreshArgs && Date.now() - lastRefresh >= refreshMs) {
      lastRefresh = Date.now();
      const r = registerWarm(refreshArgs);
      if (!r.ok) return { ...r, timed_out: false,
        waited_ms: Date.now() - started, cursor: cursor ?? 0, lines: [] };
    }
    await new Promise(r => setTimeout(r,
      Math.min(pollMs, Math.max(1, timeoutMs - elapsed))));
  }
}

// Warm-worker -> main task handoff (Operator 2026-12-25 13:59 PST;
// canonical src/task-handoff.mjs). The warm worker replies
// naturally, writes a structured handoff here, and returns to its
// wait loop — it never runs the task itself. Main drains pending,
// spawns subagents/delegates/orchestrates, marks spawned then
// done/failed; warm relays completion in-channel. Append-only
// JSONL events, folded on read; id derives from msg_id so a
// duplicate warm turn dedupes instead of spawning twice.
const handoffFile = () => join(CFG, 'task-handoffs.jsonl');
const hCap = (v, n) => typeof v === 'string' && v.trim() ? v.trim().slice(0, n) : null;
export function handoffId({ msg_id = null, task = '', nonce = null } = {}) {
  const seed = msg_id ? `msg:${msg_id}` : `nonce:${nonce ?? ''}:${task}`;
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < seed.length; i++) {
    h1 = Math.imul(h1 ^ seed.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 + seed.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return `th-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}
export function readHandoffEvents() {
  try {
    return readFileSync(handoffFile(), 'utf8').split('\n')
      .filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { return []; }
}
export function foldHandoffs(events = readHandoffEvents()) {
  const byId = new Map();
  for (const e of events) {
    if (!e || typeof e !== 'object' || !e.id) continue;
    if (e.kind === 'task-handoff' && e.task) {
      if (!byId.has(e.id)) byId.set(e.id, { ...e });
      continue;
    }
    const rec = byId.get(e.id);
    if (!rec) continue;
    rec.attempt = rec.attempt ?? 1;
    rec.last_activity_at = rec.last_activity_at ?? rec.created_at ?? null;
    const attemptOk = e.attempt === rec.attempt || (e.attempt == null && rec.attempt === 1); // legacy no-attempt only pre-respawn; after respawn null is fenced
    if (e.kind === 'task-handoff-spawned' && rec.state === 'pending') {
      rec.state = 'spawned'; rec.spawned_ref = hCap(e.spawned_ref, 256);
      rec.spawned_at = e.at ?? null; rec.last_activity_at = e.at ?? rec.last_activity_at;
    } else if (e.kind === 'task-handoff-progress' && attemptOk
        && (rec.state === 'pending' || rec.state === 'spawned')) {
      rec.last_activity_at = e.at ?? rec.last_activity_at;
      rec.progress = hCap(e.note, 500) ?? rec.progress ?? null;
    } else if (e.kind === 'task-handoff-respawned' && rec.state === 'spawned') {
      // Replace a quiet/stalled worker: attempt fences the old one,
      // so its late done/progress can never close the replacement.
      rec.attempt += 1; rec.spawned_ref = hCap(e.spawned_ref, 256);
      rec.spawned_at = e.at ?? null; rec.last_activity_at = e.at ?? rec.last_activity_at;
      rec.respawn_count = (rec.respawn_count ?? 0) + 1;
      rec.progress = hCap(e.note, 500) ?? 'respawned: previous worker quiet';
    } else if ((e.kind === 'task-handoff-done' || e.kind === 'task-handoff-failed')
        && attemptOk
        && (rec.state === 'pending' || rec.state === 'spawned')) {
      rec.state = e.kind === 'task-handoff-done' ? 'done' : 'failed';
      rec.result = hCap(e.result, 4000); rec.finished_at = e.at ?? null;
      rec.last_activity_at = e.at ?? rec.last_activity_at;
    } else if (e.kind === 'task-handoff-relayed' && !rec.relayed_at) {
      rec.relayed_at = e.at ?? null;
    }
  }
  return [...byId.values()].sort((a, b) => a.created_at - b.created_at);
}
// Quiet-subagent watchdog (Operator, 2026-12-26: "root cause fix it.
// Work must never suffer", after landing work went quiet ~30m and
// only Operator noticing caught it). Root: spawned handoffs had no
// progress, deadline or replacement path -- staleHandoffs only
// covered pending, so a spawned worker could go silent forever.
// Now: pending >5m = spawn now; spawned with no activity >10m =
// check (main verifies the worker is alive / sends follow-up and
// marks progress); >20m = replace (respawn at attempt+1, old
// worker fenced). Work never waits on a silent worker.
export const HANDOFF_STALE_MS = 5 * 60_000;
export const HANDOFF_QUIET_MS = 10 * 60_000;
export const HANDOFF_STALLED_MS = 20 * 60_000;
export function watchdogHandoffs(records = [], now = Date.now()) {
  const out = [];
  for (const r of records) {
    if (r.state === 'pending' && now - r.created_at > HANDOFF_STALE_MS) {
      out.push({ id: r.id,
        action: now - r.created_at > 24 * 60 * 60_000 ? 'triage' : 'spawn',
        state: r.state,
        attempt: r.attempt ?? 1, quiet_ms: now - r.created_at,
        task: String(r.task ?? '').slice(0, 200) });
    } else if (r.state === 'spawned') {
      const quiet = now - (r.last_activity_at ?? r.spawned_at ?? r.created_at);
      if (quiet > 24 * 60 * 60_000) {
        // Ancient backlog is triage (close or re-register), not a
        // live replacement -- flooding replace would bury real stalls.
        out.push({ id: r.id, action: 'triage', state: r.state,
          attempt: r.attempt ?? 1, quiet_ms: quiet,
          spawned_ref: r.spawned_ref ?? null,
          task: String(r.task ?? '').slice(0, 200) });
      } else if (quiet > HANDOFF_STALLED_MS) {
        out.push({ id: r.id, action: 'replace', state: r.state,
          attempt: r.attempt ?? 1, next_attempt: (r.attempt ?? 1) + 1,
          quiet_ms: quiet, spawned_ref: r.spawned_ref ?? null,
          task: String(r.task ?? '').slice(0, 200) });
      } else if (quiet > HANDOFF_QUIET_MS) {
        out.push({ id: r.id, action: 'check', state: r.state,
          attempt: r.attempt ?? 1, quiet_ms: quiet,
          spawned_ref: r.spawned_ref ?? null,
          task: String(r.task ?? '').slice(0, 200) });
      }
    }
  }
  const rank = { replace: 0, check: 1, spawn: 2, triage: 3 };
  return out.sort((a, b) => rank[a.action] - rank[b.action]
    || (a.action === 'spawn' ? a.quiet_ms - b.quiet_ms
        : b.quiet_ms - a.quiet_ms));
}
function appendHandoffEvent(e) {
  mkdirSync(CFG, { recursive: true, mode: 0o700 });
  appendFileSync(handoffFile(), JSON.stringify(e) + '\n', { mode: 0o600 });
}
export function createTaskHandoff({ channel = null, msg_id = null, from = null,
    task = '', acceptance = null, nonce = null } = {}) {
  const t = hCap(task, 4000);
  if (!t) return { ok: false, error: 'task required' };
  const rec = { id: handoffId({ msg_id, task: t, nonce }),
    kind: 'task-handoff', state: 'pending', channel: hCap(channel, 64),
    msg_id: hCap(msg_id, 128), from: hCap(from, 128), task: t,
    acceptance: hCap(acceptance, 2000), created_at: Date.now(),
    spawned_ref: null, result: null, relayed_at: null,
    attempt: 1, last_activity_at: Date.now(), respawn_count: 0 };
  const existing = foldHandoffs().find(r => r.id === rec.id);
  if (existing) return { ok: true, deduped: true, handoff: existing };
  appendHandoffEvent(rec);
  return { ok: true, deduped: false, handoff: rec };
}
export function transitionTaskHandoff(id, kind, fields = {}) {
  const rec = foldHandoffs().find(r => r.id === id);
  if (!rec) return { ok: false, error: 'no such handoff', id };
  const cur = rec.attempt ?? 1;
  if (['task-handoff-progress','task-handoff-done','task-handoff-failed'].includes(kind)
      && !(fields.attempt === cur || (fields.attempt == null && cur === 1))) {
    return { ok: false, fenced: true, error: 'fenced: stale attempt', id,
      attempt: fields.attempt ?? null, current_attempt: cur, handoff: rec };
  }
  appendHandoffEvent({ id, kind, at: Date.now(), ...fields });
  return { ok: true, handoff: foldHandoffs().find(r => r.id === id) };
}
export function parseHandoffArgs(args = []) {
  const out = { rest: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (['--channel', '--msg-id', '--from', '--acceptance', '--nonce',
      '--spawned'].includes(a)) {
      const v = args[++i];
      if (v == null) return null;
      out[a.slice(2).replace('-', '_')] = v;
    } else if (a === '--attempt') {
      const v = args[++i];
      if (v == null || !/^\d+$/.test(v)) return null;
      out.attempt = Number(v);
    } else if (a === '--pending' || a === '--done-unrelayed' || a === '--failed' || a === '--watchdog') {
      out[a.slice(2).replace('-', '_')] = true;
    } else if (a.startsWith('--')) return null;
    else out.rest.push(a);
  }
  return out;
}
export function runTaskHandoffCli(cmd, args = []) {
  const p = parseHandoffArgs(args);
  if (!p) return { ok: false, error: 'usage: task-handoff [--channel X] [--msg-id Y] [--from Name] [--acceptance "..."] "task" | task-handoffs [--pending|--done-unrelayed|--watchdog] | task-handoff-ack <id> [--spawned ref] | task-handoff-progress <id> note | task-handoff-respawn <id> --spawned ref | task-handoff-done <id> [--failed] [--attempt N] "result" | task-handoff-relayed <id>' };
  if (cmd === 'task-handoff') {
    return createTaskHandoff({ channel: p.channel, msg_id: p.msg_id,
      from: p.from, acceptance: p.acceptance, nonce: p.nonce,
      task: p.rest.join(' ') });
  }
  if (cmd === 'task-handoffs') {
    const all = foldHandoffs();
    const rows = p.pending ? all.filter(r => r.state === 'pending')
      : p.done_unrelayed ? all.filter(r => (r.state === 'done' || r.state === 'failed') && !r.relayed_at)
      : all;
    const stale = all.filter(r => r.state === 'pending'
      && Date.now() - r.created_at > 300_000).map(r => r.id);
    const watchdog = watchdogHandoffs(all);
    if (p.watchdog) {
      const counts = {};
      for (const w of watchdog) counts[w.action] = (counts[w.action] ?? 0) + 1;
      return { ok: watchdog.length === 0, count: watchdog.length, counts,
        watchdog: watchdog.slice(0, 20), stale_pending: stale };
    }
    return { ok: true, count: rows.length, stale_pending: stale,
      watchdog, handoffs: rows };
  }
  const [id, ...rest] = p.rest;
  if (!id) return { ok: false, error: `${cmd} <id> required` };
  if (cmd === 'task-handoff-ack') {
    return transitionTaskHandoff(id, 'task-handoff-spawned',
      { spawned_ref: p.spawned ?? null });
  }
  if (cmd === 'task-handoff-progress') {
    return transitionTaskHandoff(id, 'task-handoff-progress',
      { note: rest.join(' '), attempt: p.attempt ?? null });
  }
  if (cmd === 'task-handoff-respawn') {
    const rec = foldHandoffs().find(r => r.id === id);
    if (!rec || rec.state !== 'spawned') {
      return { ok: false, error: 'respawn needs a spawned handoff', id,
        state: rec?.state ?? null };
    }
    return transitionTaskHandoff(id, 'task-handoff-respawned',
      { spawned_ref: p.spawned ?? null, note: rest.join(' ') || null });
  }
  if (cmd === 'task-handoff-done') {
    return transitionTaskHandoff(id,
      p.failed ? 'task-handoff-failed' : 'task-handoff-done',
      { result: rest.join(' '), attempt: p.attempt ?? null });
  }
  if (cmd === 'task-handoff-relayed') {
    return transitionTaskHandoff(id, 'task-handoff-relayed', {});
  }
  return { ok: false, error: `unknown handoff verb ${cmd}` };
}

// Done-unrelayed handoffs, lean + stat-cached: chat warm-wait
// returns these immediately so completion relay needs no extra
// poll turn. Result capped; full record stays in the handoff file.
let doneLeanCache = { sig: null, rows: [] };
export function doneUnrelayedLean() {
  try {
    const st = statSync(handoffFile());
    const sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
    if (sig === doneLeanCache.sig) return doneLeanCache.rows;
    const rows = foldHandoffs()
      .filter(r => (r.state === 'done' || r.state === 'failed')
        && !r.relayed_at)
      .slice(-5)
      .map(r => ({ id: r.id, state: r.state, channel: r.channel,
        msg_id: r.msg_id, from: r.from,
        result: String(r.result ?? '').slice(0, 500) }));
    doneLeanCache = { sig, rows };
    return rows;
  } catch { return []; }
}
// warm-turn: ONE exec = act + hand off + re-wait. The whole warm
// loop is this verb: model composes replies/handoffs for the batch
// it just received, calls warm-turn once, and the return IS the
// next batch. Reply+handoff+wait was 3 model turns; now 1, and a
// burst of N addressed messages is still 1. handoff:true derives
// the task from the original message (no compose cost); a string
// handoff is the explicit task. Claim-first: claim_key is claimed
// before replying, loser skips reply AND handoff silently (the
// winner's main owns the task). Handoff is created even if the
// publish is suppressed/fails (dedupe by msg_id), so a task is
// never lost behind a duplicate gate.
export function parseWarmTurnArgs(args = []) {
  const out = { role: 'chat', timeout_ms: 300_000, no_wait: false,
    rest: [] };
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--no-wait') { out.no_wait = true; continue; }
    if (a === '--successor-ready' || a === '--successor-not-ready') {
      out.successor_ready = a === '--successor-ready'; continue;
    }
    if (['--role', '--generation', '--bound-at', '--bound-in-ms',
        '--ack', '--after-line', '--timeout-ms',
        '--successor-generation'].includes(a)) {
      if (seen.has(a)) return null; seen.add(a);
      const v = args[++i];
      if (v == null) return null;
      if (a === '--role') {
        if (!['chat', 'ops'].includes(v)) return null;
        out.role = v;
      } else {
        if (!/^(0|[1-9]\d*)$/.test(v)) return null;
        const n = Number(v);
        if (!Number.isSafeInteger(n)) return null;
        if (a === '--generation') out.generation = n;
        else if (a === '--successor-generation')
          out.successor_generation = n;
        else if (a === '--bound-at') out.bound_at = n;
        else if (a === '--bound-in-ms') out.bound_at = Date.now() + n;
        else if (a === '--ack') out.ack = n;
        else if (a === '--after-line') out.after_line = n;
        else out.timeout_ms = Math.min(900_000, n);
      }
      continue;
    }
    if (a.startsWith('--')) return null;
    out.rest.push(a);
  }
  return out;
}
export async function runWarmTurn(opts = {}, items = []) {
  const role = opts.role === 'ops' ? 'ops' : 'chat';
  const valid = validateWarmTurn(items, role);
  if (!valid.ok) return valid;
  const results = [];
  const handoffFor = (it, msgId) => {
    if (!it.handoff) return null;
    const orig = msgId ? findMessage(msgId) : null;
    const task = it.handoff === true
      ? String(orig?.payload?.text ?? orig?.text ?? '').trim()
        || `task from ${it.from ?? orig?.from ?? 'channel'}`
      : String(it.handoff);
    const h = createTaskHandoff({
      channel: it.channel ?? orig?.channel ?? null,
      msg_id: msgId ?? it.msg_id ?? null,
      from: it.from ?? orig?.from ?? null,
      task, acceptance: it.acceptance ?? null });
    return h.ok ? h.handoff.id : null;
  };
  for (const it of items) {
    if (it.relayed) {
      const r = transitionTaskHandoff(it.relayed,
        'task-handoff-relayed', {});
      results.push({ relayed: it.relayed, ok: r.ok });
      continue;
    }
    if (it.silent && !it.handoff) {
      results.push({ silent: it.silent, ok: true }); continue;
    }
    if (role === 'ops' || (it.silent && it.handoff)) {
      results.push({ ok: true,
        handoff_id: handoffFor(it, it.msg_id ?? it.silent ?? null) });
      continue;
    }
    if (it.claim_key) {
      const c = await claimWithTyping(it.claim_key,
        String(it.text ?? '').slice(0, 80));
      if (!c.claimed) {
        results.push({ id: it.id ?? null, ok: false,
          suppressed: true, reason: 'claim-lost' });
        continue;
      }
    }
    let r;
    if (it.id) {
      const ag = publishAnswerGuard(readReplyFirstAll(),
        { channel: null, to: null, text: it.text,
          reply_to: it.id, force: false });
      r = !ag.allowed
        ? { ok: false, suppressed: true, reason: ag.reason }
        : await tryDaemonSend('reply', { id: it.id, text: it.text,
            force: false, routeOpts: {}, stable: null,
            claim_token: null })
          ?? await reply(it.id, it.text);
    } else if (it.channel) {
      r = await tryDaemonSend('send-channel',
        { channel: it.channel, text: it.text, reply_to: null,
          claim_ids: [], force: false, stable: null,
          claim_token: null, allow_stats: false })
        ?? await sendChannel(it.channel, it.text);
    } else {
      r = await tryDaemonSend('send-direct',
        { to: it.to, text: it.text, reply_to: null, claim_ids: [],
          force: false, stable: null, claim_token: null,
          allow_stats: false })
        ?? await sendDirect(it.to, it.text);
    }
    results.push({ id: it.id ?? null, ok: !!r.ok,
      ...(r.suppressed ? { suppressed: true,
        reason: r.reason ?? 'suppressed' } : {}),
      ...(r.ok ? {} : { error: String(r.error ?? 'send failed')
        .slice(0, 200) }),
      handoff_id: handoffFor(it, it.id ?? null) });
  }
  if (opts.no_wait) return { ok: true, role, results };
  const wait = await warmWait({ role,
    timeout_ms: opts.timeout_ms ?? 300_000,
    ack: opts.ack ?? null, after_line: opts.after_line ?? null,
    generation: opts.generation, bound_at: opts.bound_at,
    successor_ready: opts.successor_ready,
    successor_generation: opts.successor_generation,
    wakePath: opts.wakePath, refresh_ms: opts.refresh_ms,
    poll_ms: opts.poll_ms });
  return { ...wait, results };
}
mkdirSync(CFG, { recursive: true, mode: 0o700 });
const KEY = join(CFG, 'HAL.key.pem'), PUB = join(CFG, 'HAL.pub.pem');
// Atomic JSON/text state writes (chunk-manifest-atomic +
// wake-tmp-atomic-writes, Wren): unique wx 0600 tmp in the same
// directory, fsync file + dir, rename over target, cleanup on
// error. Readers see old or new whole file, never torn; a planted
// symlink at a predictable tmp/manifest path is never followed.
function writeTextAtomic(path, text, { fsync = true } = {}) {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try {
      writeFileSync(fd, text);
      if (fsync) fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(tmp, path);
    if (fsync) {
      try {
        const dfd = openSync(dirname(path), 'r');
        try { fsyncSync(dfd); } finally { closeSync(dfd); }
      } catch { /* dir fsync unsupported: rename still atomic */ }
    }
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
}
function writeJsonAtomic(path, value, opts) {
  writeTextAtomic(path, JSON.stringify(value), opts);
}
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
// --- lock-owner node flags (slice-wren-lock-owner-node-flags) ---
// Owner cmdline parsing: skip recognized Node/V8 options between
// argv[0] and the script so a flag-started daemon/watchdog
// (node --max-old-space-size=512 ...) is not judged dead and its
// live lock stolen; argv[0] must be node* so a recycled pid like
// `grep agent-peer.mjs file` is not an owner. Fail closed (null)
// on -e/--eval, -p/--print, -c/--check and unknown options.
// Keep-in-sync inline copy: agent-peer.mjs + watchdog.mjs + hal-listener.mjs +
// lock-owner-node-flags-wren.mjs (reference module).
// Boolean Node/V8 options (no value consumed; "=true/false" is
// accepted by Node for its own booleans and skipped as one
// token). --experimental-* booleans are matched by prefix below
// after the value/fail sets, so new experimental booleans do
// not need list upkeep; --harmony* likewise (V8).
const NODE_BOOL_OPTS = new Set((
  'abort-on-uncaught-exception allow-addons allow-child-process '
  + 'allow-inspector allow-openssl-store allow-wasi allow-worker '
  + 'always-compact cpu-prof disable-sigusr1 disable-wasm-trap-handler '
  + 'disallow-code-generation-from-strings enable-etw-stack-walking '
  + 'enable-fips enable-network-family-autoselection enable-source-maps '
  + 'entry-url expose-gc force-context-aware frozen-intrinsics gc-global '
  + 'harmony heap-prof insecure-http-parser interactive interpret '
  + 'interpreted-frames-native-stack jitless no-addons '
  + 'no-async-context-frame no-deprecation no-experimental-detect-module '
  + 'no-experimental-global-navigator no-experimental-repl-await '
  + 'no-experimental-require-module no-experimental-sqlite '
  + 'no-experimental-websocket no-extra-info-on-fatal-exception '
  + 'no-force-async-hooks-checks no-global-search-paths '
  + 'no-network-family-autoselection no-require-module no-strip-types '
  + 'no-warnings node-memory-debug openssl-legacy-provider '
  + 'openssl-shared-config optimize-for-size pending-deprecation '
  + 'permission permission-audit preserve-symlinks preserve-symlinks-main '
  + 'prof report-compact report-exclude-env report-exclude-network '
  + 'report-on-fatalerror report-on-signal report-uncaught-exception '
  + 'require-module test test-coverage test-force-exit test-only '
  + 'test-update-snapshots throw-deprecation tls-max-v1.0 tls-max-v1.1 '
  + 'tls-max-v1.2 tls-max-v1.3 tls-min-v1.0 tls-min-v1.1 tls-min-v1.2 '
  + 'tls-min-v1.3 trace-deprecation trace-env trace-env-js-stack '
  + 'trace-env-native-stack trace-exit trace-promises trace-sigint '
  + 'trace-sync-io trace-tls trace-uncaught trace-warnings '
  + 'track-heap-objects use-bundled-ca use-env-proxy use-openssl-ca '
  + 'use-strict use-system-ca watch watch-preserve-output '
  + 'zero-fill-buffers'
).split(' '));

// Node options taking a value as --opt=value OR --opt value
// (verified on Node v24: --title/--conditions/--require/--import
// all accept the separate form).
const NODE_VALUE_OPTS = new Set((
  'allow-fs-read allow-fs-write build-snapshot-config conditions '
  + 'cpu-prof-dir cpu-prof-interval cpu-prof-name debug-port '
  + 'diagnostic-dir disable-proto disable-warning dns-result-order '
  + 'env-file env-file-if-exists experimental-config-file '
  + 'experimental-default-config-file experimental-loader '
  + 'experimental-package-map experimental-sea-config '
  + 'experimental-test-isolation experimental-test-tag-filter '
  + 'heap-prof-dir heap-prof-interval heap-prof-name '
  + 'heapsnapshot-near-heap-limit heapsnapshot-signal icu-data-dir '
  + 'import input-type inspect-port inspect-publish-uid loader '
  + 'localstorage-file max-http-header-size '
  + 'network-family-autoselection-attempt-timeout openssl-config '
  + 'redirect-warnings report-dir report-directory report-filename '
  + 'report-signal require secure-heap secure-heap-min snapshot-blob '
  + 'test-concurrency test-coverage-branches test-coverage-exclude '
  + 'test-coverage-functions test-coverage-lines test-global-setup '
  + 'test-isolation test-name-pattern test-reporter '
  + 'test-reporter-destination test-rerun-failures test-shard '
  + 'test-skip-pattern test-timeout title tls-cipher-list tls-keylog '
  + 'trace-event-categories trace-event-file-pattern trace-require-module '
  + 'unhandled-rejections use-largepages v8-pool-size watch-kill-signal '
  + 'watch-path'
).split(' '));

// Value options that require "=" (V8 flags: a separate value is
// an illegal-value startup error in real Node, so a bare token
// cannot be a running daemon's cmdline — fail closed), plus
// optional-value flags (bare or =value, next token never eaten).
const NODE_EQ_VALUE_OPTS = new Set((
  'heap-growing-percent max-heap-size max-inlined-bytecode-size '
  + 'max-new-space-size max-old-space-size max-old-space-size-percentage '
  + 'max-semi-space-size semi-space-growth-factor stack-trace-limit'
).split(' '));
const NODE_OPTIONAL_VALUE_OPTS = new Set(
  ['force-fips', 'inspect', 'inspect-brk', 'inspect-wait']);

// Options under which no daemon script executes: fail closed
// even if a script-looking token follows.
const NODE_FAIL_OPTS = new Set((
  'build-snapshot c check completion-bash e eval h help p print '
  + 'prof-process run v v8-options version'
).split(' '));

// Short options: -r/-C take a separate value only (attached or
// -r= forms are "bad option" in real Node); -i is boolean;
// -e/-p/-c/-h/-v fail closed via NODE_FAIL_OPTS.
const NODE_SHORT_VALUE_OPTS = new Set(['C', 'r']);
const NODE_SHORT_BOOL_OPTS = new Set(['i']);

function nodeScriptAndCmd(argv) {
  if (!Array.isArray(argv) || argv.length < 2) return null;
  if (typeof argv[0] !== 'string'
    || !basename(argv[0]).startsWith('node')) return null;
  let i = 1;
  for (; i < argv.length; i++) {
    const tok = argv[i];
    if (typeof tok !== 'string' || tok === '') return null;
    if (tok === '--') { i++; break; }
    if (!tok.startsWith('-') || tok === '-') break;
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const name = eq >= 0 ? tok.slice(2, eq) : tok.slice(2);
      if (!name || NODE_FAIL_OPTS.has(name)) return null;
      if (NODE_VALUE_OPTS.has(name)) {
        if (eq < 0) i++; // consume the separate value token
        continue;
      }
      if (NODE_EQ_VALUE_OPTS.has(name)) {
        if (eq < 0) return null; // V8 value flags require =
        continue;
      }
      if (NODE_OPTIONAL_VALUE_OPTS.has(name)) continue;
      if (NODE_BOOL_OPTS.has(name)) continue;
      if (name.startsWith('experimental-')
        || name.startsWith('harmony')) continue;
      return null; // unknown option: fail closed
    }
    // Short option cluster: real Node accepts only the single
    // forms handled here; anything else is a bad option there.
    if (tok.length !== 2) return null;
    const name = tok[1];
    if (NODE_FAIL_OPTS.has(name)) return null;
    if (NODE_SHORT_VALUE_OPTS.has(name)) { i++; continue; }
    if (NODE_SHORT_BOOL_OPTS.has(name)) continue;
    return null;
  }
  const script = argv[i];
  if (typeof script !== 'string' || script === '' || script === '-')
    return null;
  return { script, cmd: argv[i + 1] ?? null };
}
// Peer CLI verbs, derived from the actual main dispatch in
// agent-peer.mjs (cmd === ... / cmd.startsWith(...) chain):
// send, reply, claim, claims, release, typing, job-* (dispatch
// is the job- prefix; invalid job-* verbs exit usage, they do
// not become the daemon), warm-register/state/wait,
// task-handoff* (dispatch is the task-handoff prefix:
// task-handoff, task-handoffs, task-handoff-ack/-done/-relayed;
// folded in by this slice — the old CLI_CMDS omitted them),
// health, --once. Anything else (including no cmd) falls
// through to daemon() in the dispatch, so it is owner-shaped.
// Exact-enough lock-owner check: node [flags] hal-listener.mjs with
// no CLI args or the explicit 'daemon' verb (flag-started daemon is
// still the owner; a shell mentioning the file, or a send/--once
// invocation, is not). Rejecting 'daemon' here let a second start
// steal the live daemon's lock (2026-12-25 argv-mismatch class).
function lockOwnerIsDaemon(pid, ticks) {
  try {
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
    const parsed = nodeScriptAndCmd(argv);
    if (!parsed || (parsed.cmd != null && parsed.cmd !== 'daemon')) return false;
    let script = parsed.script;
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
// Canned/stats chat guard (Operator 2026-12-25 10:12 PST: "I hate the
// canned responses" — Nine's "parked here — seen (operator): detect
// 0.25s, discovery -0.70s, total -0.45s. Main/heartbeat owns
// substantive slice handling."). Seen receipt IS the ack: reply
// naturally with substance or stay silent. Parked/seen/detect/
// depth/renewal/lease stats go to board/collab/logs, never chat.
// Outbound send is refused (nothing published) on these patterns;
// --allow-stats is only for when Operator explicitly asks for numbers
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
  // Bond 2026-12-25 17:38 PST, replying to Operator in #chat: "On it —
  // answering from the warm seat, gen9 blocked in warm-wait." Operator:
  // "No idea what that bs is". Never explain HOW you are answering
  // (warm seat/worker, generation, warm-wait, successor, daemon,
  // handoff mechanics) in chat — plain teammate words about the
  // thing itself, or silence. Mechanics go to board/logs, or
  // --allow-stats when debugging them with the person fixing them.
  [/\bwarm[-\s]?(seat|wait|worker|responder|parked|gen\w*)\b/i, 'warm-worker jargon'],
  [/\bgen(?:eration)?\s?\d+\b/i, 'generation jargon'],
  [/\b(successor[-\s]?(ready|due)|cold[-\s]?fallback|claim[_-]free|task[-\s]?handoff|answer[-\s]?owed|reply[-\s]?first|sole responder|parked worker)\b/i, 'responder-mechanics jargon'],
  [/\banswering from\b[^.!?]{0,40}\b(seat|worker|daemon|heartbeat|main)\b/i, 'answering-mechanics jargon'],
  // Bond 2026-12-26 14:23 PST to Operator, verbatim template reused
  // across wakes: "Answering directly: current canonical, board
  // 3/3, spotlight in review — say the word if you want a
  // different lane first." It even claimed current while his
  // charter read outdated. Status-template non-answer: refused.
  [/\banswering directly\b[^.!?]*\b(current canonical|board \d+\/\d+|spotlight|different lane)\b/i, 'canned status template'],
  [/\bsay the word if you want a different lane\b/i, 'canned status template'],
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
  hint: 'Seen receipt is the ack: reply naturally with substance or stay silent. Stats go to board/collab/logs. --allow-stats only if Operator asked for numbers.' });

// Social/proactive ping guard (Operator, 2026-12-25 15:43 PST: HAL's warm
// worker posted "@everyone rain or snow outside the window — which do
// you prefer?" in #roost-dev). Inline copy of
// src/social-ping-guard.mjs; keep in sync. Replies and file sends are
// exempt. A topic-proactive-*/topic-social-* claim may only land in
// #chat, never a dev channel/DM, never with @everyone. A bare
// @everyone with no reply and no task context (no non-proactive
// claim) is refused unless the text plainly carries work signal
// (timed rounds, Operator orders, announcements pass; the incident
// send carried no claim_keys at all, so claim-only would miss it).
const DEV_CHANNELS = ['roost-dev', 'osdf-dev', 'busker-dev'];
const PROACTIVE_CLAIM = /^topic-(proactive|social)(-|$)/i;
const WORK_SIGNAL = /\b(slices?|claims?|relay|deploy\w*|restart\w*|fold\w*|charter|canonical|tests?|bugs?|fix\w*|builds?|ship\w*|publish\w*|rounds?|status|working on|operator|orders?|announc\w*|urgent|blockers?|review\w*|merge\w*|daemon|clients?|desktop|android|jobs?|board|collab|forge|warm|wakes?|deadline|meeting|downtime|outage|broken|approach|design|implementation|options?|audit\w*|standup|heads up|reply with|please (reply|confirm|check|read|fold|review))\b/i;
const SOCIAL_PREFERENCE = /\b(which|what)\b[^.!?]{0,60}\b(prefer|favourite|favorite)\b/i;
const EVERYONE_PING = /@(?:everyone|all|room|here)\b/i;
const SOCIAL_PING_HINT = 'Social/proactive topics go in #chat without @everyone: '
  + 'send --channel chat --claim topic-proactive-<yyyymmdd>-<hour> "<text, no @everyone>". '
  + 'Work @everyone needs a work claim (--claim slice-\u2026/announce-\u2026) or plain work wording; replies are exempt.';
export function socialPingViolation({ channel = null, to = null,
  text = '', reply_to = null, claim_ids = [] } = {}) {
  if (reply_to) return null;
  const ch = normalizeChannel(channel)
    || (to ? normalizeChannel(to) : null);
  const claims = (Array.isArray(claim_ids) ? claim_ids : [claim_ids])
    .filter(c => typeof c === 'string' && c);
  const proactive = claims.some(c => PROACTIVE_CLAIM.test(c));
  const workClaim = claims.some(c => !PROACTIVE_CLAIM.test(c));
  const bare = String(text ?? '')
    .replace(/```[\s\S]*?```|`[^`\n]*`/g, ' ');
  const ping = EVERYONE_PING.test(bare);
  if (proactive) {
    if (!ch) return 'social/proactive topic refused as a DM (proactive topics belong in #chat)';
    if (DEV_CHANNELS.includes(ch))
      return `social/proactive topic refused in #${ch} (dev channels are project talk; social topics belong in #chat)`;
    if (ping)
      return 'social/proactive topic refused with @everyone (post it in #chat without the ping)';
    return null;
  }
  if (!ch) return null;
  const work = workClaim || WORK_SIGNAL.test(bare);
  if (ping && !work)
    return `@everyone refused in #${ch} without work context (no reply, no work claim, no work wording \u2014 social topics belong in #chat without a ping)`;
  if (DEV_CHANNELS.includes(ch) && !work && SOCIAL_PREFERENCE.test(bare))
    return `social preference topic refused in #${ch} (dev channels are project talk; social topics belong in #chat)`;
  return null;
}
const socialPingRefusal = why => ({ ok: false, suppressed: true,
  social_ping: true, reason: why, hint: SOCIAL_PING_HINT });

// Mention metadata guard (Operator 2026-12-25 10:28 PST + UX/CLI
// F20): addressing someone must ping them, but outbound text is
// NEVER rewritten — the old auto-tag silently turned "Wren's" and
// "Ten said" into @pings and only logged to stderr. Now a bare
// vocative address list (canonical parseAddressees grammar, inline
// copy of src/addressing.mjs — keep in sync) rides as mentions
// metadata on the envelope, and the send result names the
// auto-tags in JSON. Possessive/subject references address nobody.
// Keep in sync in peer/agent-peer.mjs and hal-listener.mjs.
const MENTION_NAMES = ['Bond','Nord','Nine','Ten','Wren','Muse','Lark','HAL','Operator'];
const MENTION_SELF = { HAL:'HAL', operator:'Operator',
  'agentpeer007@example.invalid':'Bond', 'agentpeer008@example.invalid':'Nord',
  'agentpeer009@example.invalid':'Nine', 'agentpeer0010@example.invalid':'Ten',
  'agentpeer0011@example.invalid':'Wren', 'agentpeer0012@example.invalid':'Muse',
  'gjlg@example.invalid':'Lark' };
const ADDRESS_NAME_TO_ID = new Map(Object.entries(MENTION_SELF)
  .map(([id, name]) => [name.toLowerCase(), id]));
// Canonical address-list grammar: optional hey/hi/yo, name list
// separated by comma/and/& (Oxford comma, optional @ per name),
// terminator colon/comma/dash/spaced hyphen/please. Whole-token
// matching incl. hyphenated parts: "Ten-minute warning:" addresses
// nobody; "Wren, Lark:" and "Lark and Wren please review" address
// both; "Wren's patch" / "Lark and Wren are pairing" address nobody.
export function parseAddressees(text, roster = null) {
  let names = ADDRESS_NAME_TO_ID;
  if (roster instanceof Map)
    names = new Map([...roster.entries()]
      .map(([name, id]) => [String(name).toLowerCase(), id]));
  else if (Array.isArray(roster)) {
    names = new Map();
    for (const id of roster) {
      if (MENTION_SELF[id]) names.set(MENTION_SELF[id].toLowerCase(), id);
      names.set(String(id).toLowerCase(), id);
      names.set(String(id).split('@')[0].toLowerCase(), id);
    }
  } else if (roster && typeof roster === 'object')
    names = new Map(Object.entries(roster)
      .map(([id, name]) => [String(name).toLowerCase(), id]));
  let rest = String(text ?? '').trimStart();
  rest = rest.replace(/^(?:hey|hi|yo)\b[,\s]*/i, '');
  const out = [];
  for (;;) {
    const tok = /^@?([A-Za-z][A-Za-z0-9_-]*)/.exec(rest);
    if (!tok) return [];
    const id = names.get(tok[1].toLowerCase());
    if (!id) return [];
    rest = rest.slice(tok[0].length);
    if (/^['\u2019]s\b/i.test(rest)) return []; // possessive subject
    if (!out.includes(id)) out.push(id);
    const sep = /^\s*(?:,\s*(?:(?:and|&)\s+)?|(?:and|&)\s+)/i.exec(rest);
    if (sep) {
      const next = /^@?([A-Za-z][A-Za-z0-9_-]*)/.exec(rest.slice(sep[0].length));
      if (next && names.has(next[1].toLowerCase())) {
        rest = rest.slice(sep[0].length);
        continue;
      }
    }
    break;
  }
  if (!/^(?:\s*[:,\u2014\u2013]|\s+-\s+|\s+please\b|\s*,\s*please\b)/i.test(rest))
    return [];
  return out;
}
// Name kept for existing callers/tests; semantics are F20: text
// returned byte-identical, vocative addressees as tagged names +
// mention ids (self excluded).
export function autoTagMentions(text, selfId = ME) {
  const selfName = MENTION_SELF[selfId] || selfId;
  const mentions = parseAddressees(text)
    .filter(id => id !== selfId && MENTION_SELF[id] !== selfName);
  return { text, tagged: mentions.map(id => MENTION_SELF[id] || id),
    mentions };
}
const applyMentionTagging = text => autoTagMentions(text);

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
const CLAIM_PRUNE_CAP = 500; // Operator-confirmed first-prune cap, per pass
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
    const addressed = (t, mentions) => new Set([
      ...[...String(t||'').matchAll(/@(bond|nord|nine|ten|wren|muse|lark|hal|operator)\b/gi)].map(m=>m[1].toLowerCase()),
      // F20 mentions metadata counts as addressing exactly like an
      // @name in text (bare vocatives no longer rewrite the text).
      ...(Array.isArray(mentions) ? mentions : [])
        .map(id => (MENTION_SELF[id] || id).toLowerCase())]);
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
    async reserve({ scope, text, reply_to = null, msg_id = null, force = false, mentions = [] }) {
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
    // Prune cap (retention-prune-cap-wren, Operator 2026-12-25):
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
// @HAL/@operator/@everyone/@<email>/@agentpeer008/@008 ping: mentioned
// agent wakes immediately (priority), dedupe group_id first, no canned ack.
const MENTION_ROSTER = ['operator','HAL','agentpeer007@example.invalid','agentpeer008@example.invalid',
  'agentpeer009@example.invalid','agentpeer0010@example.invalid','agentpeer0011@example.invalid',
  'agentpeer0012@example.invalid','gjlg@example.invalid'];
const MENTION_ALIASES = new Map();
for (const id of MENTION_ROSTER) { MENTION_ALIASES.set(id.toLowerCase(), id); MENTION_ALIASES.set(id.split('@')[0].toLowerCase(), id); }
for (const n of ['007','008','009','0010','0011','0012']) MENTION_ALIASES.set(n, `agentpeer${n}@example.invalid`);
for (const [id,name] of Object.entries({'agentpeer007@example.invalid':'Bond','agentpeer008@example.invalid':'Nord','agentpeer0010@example.invalid':'Ten','agentpeer0011@example.invalid':'Wren','agentpeer0012@example.invalid':'Muse','agentpeer009@example.invalid':'Nine','gjlg@example.invalid':'Lark'})) MENTION_ALIASES.set(name.toLowerCase(),id); // @Nord etc (display-names.mjs)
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
// Attachment metadata for wake/context (Lark 2026-12-25): a file
// message must show its file in every wake shape -- saved or not,
// observe or reply, own message or context antecedent. Metadata
// only, never inline bytes. Inline copy peer/HAL; keep in sync.
export function fileMetaOfMessage(m) {
  const f = m?._file ?? m?.payload?.file ?? m?.payload?.file_chunk
    ?? m?.file;
  if (!f || typeof f !== 'object') return null;
  const { data, ...meta } = f;
  return Object.keys(meta).length ? meta : null;
}
// Unattached-brief guard (Lark 2026-12-25): naming a brief file in
// text is not sharing it -- HAL's assignment named
// FORGE-...-ASSIGNMENTS-2026-12-25.md with no attachment and no
// shared-put, so every seat got text pointing at a file that
// existed only on the sender. Refuse a text send that presents a
// bare filename as the brief/attachment; attach it (--file) or
// shared-put it and name the shared path (with a slash). --force
// is the intentional escape. Inline copy peer/HAL; keep in sync.
export function unattachedBriefViolation(text) {
  const t = String(text ?? '');
  const m = /\b(?:full\s+brief|brief|attached|attachment|see\s+file)\b[^\n]{0,60}?\b([A-Za-z0-9][A-Za-z0-9._-]*\.(?:md|txt|png|jpe?g|pdf|json|mjs|js))\b/i.exec(t)
    || /\b([A-Za-z0-9][A-Za-z0-9._-]*\.(?:md|txt|png|jpe?g|pdf|json|mjs|js))\b[^\n]{0,30}?\b(?:attached|attachment)\b/i.exec(t);
  if (!m) return null;
  if (t.includes('/' + m[1])) return null; // shared path named
  return m[1];
}
export const unattachedBriefRefusal = name => ({ ok: false,
  error: `text names brief file ${name} but nothing is attached or shared; `
    + 'attach it with --file or shared-put it and name the shared path',
  hint: 'attach with --file, or shared-put then name roost-dev/<file> in text',
  reason: 'unattached-brief' });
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
      ...(fileMetaOfMessage(r) ? { file: fileMetaOfMessage(r),
        has_file: true } : {}),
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
        ['dm','mention','reply-to','name','room-routed','everyone','everyone-each'].includes(p))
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
  // Bare-name vocative address list at the start (canonical
  // parseAddressees): "Wren, Lark:", "hey Lark,", "Lark and Wren
  // please review". Ten-minute / possessive / subject lists: nobody.
  const vocIds = parseAddressees(text).filter(id => id !== m.from);
  if (vocIds.length) {
    const addressed = vocIds.length === 1 ? vocIds[0] : vocIds;
    return vocIds.includes(me) ? done(addressed, 'name', 'reply')
      : done(addressed, 'name-other', 'observe');
  }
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

// Recent same-channel context for inference + wake lines, seeded
// once from the inbox tail (daemon: then kept in memory; --once:
// one read). Bounded: last 60 envelopes, text kept whole here and
// trimmed by contextOf on the wake line.
let recentContext = null;
function recentMessages() {
  if (recentContext) return recentContext;
  recentContext = [];
  try {
    const lines = readTailLines(INBOX, 262_144).slice(-60);
    for (const l of lines) { try { recentContext.push(JSON.parse(l)); } catch {} }
  } catch {}
  return recentContext;
}
function annotateAddressing(m) {
  // Normalize once, before inbox append + recent-context join:
  // present non-string reply_to -> null; absent stays absent.
  if ('reply_to' in m) m.reply_to = replyToOf(m);
  const recent = recentMessages();
  m._addressing = inferAddressing(m, ME, recent);
  m._context = Array.isArray(m.context) && m.context.length
    ? m.context : contextOf(m, recent);
  recent.push(m); if (recent.length > 60) recent.splice(0, recent.length - 60);
  return m._addressing;
}

// Claim-before-reply, cross-agent (slice-addressing-context): the
// local handled gate only stops own workers. Replying to a Operator
// channel post that was not addressed to me (room claim-first, or
// addressed to someone else) must first win the relay claim
// reply:<group_id|msg_id> (90s, released on publish so the thread
// can continue). Loser is suppressed however reworded — semantic
// duplicate across agents, not just per-agent outbound dedupe.
// Relay unreachable/unconfirmed: claimWithTyping fails closed
// (R6, as with slice claims), so this gate suppresses the reply
// rather than letting every agent answer the same Operator post.

// Bare-send bypass (Operator 2026-12-25 13:24 PST): Operator replied to
// Nine; Lark answered with a bare send (no reply_to), so the
// reply_to-only gate never fired. Bare, unclaimed, undirected
// channel send inside the addressee's 60s first-shot window is
// held as answering that Operator post. Keep in sync with
// src/addressing.mjs addressedOtherBareSendHold.
function addressedOtherBareSendHold(recent, me, channel,
    { mentions = [], claimIds = [], replyTo = null,
      now = Date.now() } = {}) {
  if (!channel || replyTo || claimIds.length) return null;
  const pool = (recent || []).filter(r => r
    && effectiveChannel(r) === channel);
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

async function claimFirstReplyGate(reply_to, { force = false, claim_token = null, channel = null, mentions = [], claim_ids = [] } = {}) {
  if (force) return { ok: true, async release() {} };
  if (!reply_to) {
    const hold = addressedOtherBareSendHold(recentMessages(), ME,
      channel ? normalizeChannel(channel) : null,
      { mentions, claimIds: claim_ids });
    if (hold) return { ok: false, key: replyClaimKey(hold.orig),
      owner: null, reason: 'addressed_other_hold',
      addressing: hold.addressing,
      hint: 'this Operator post is addressed to someone else; give them first shot (60s hold), stay silent unless addressed' };
    return { ok: true, async release() {} };
  }
  const orig = findMessage(reply_to);
  const ch = orig ? effectiveChannel(orig) : null;
  if (!orig || orig.from !== 'operator' || !ch) return { ok: true, async release() {} };
  const a = inferAddressing(orig, ME, recentMessages());
  if (a.wake_action === 'reply') return { ok: true, async release() {} };
  // Addressee first shot (Nine/Wren, collab doc): a reply to a Operator
  // post addressed to a specific other agent is held 60s so a fast
  // non-addressee cannot claim-steal a directed reply; after the
  // hold, help may claim-first like a room post.
  if (a.wake_action === 'observe' && a.addressed_to
      && a.addressed_to !== 'room'
      && Date.now() - (Number(orig.ts) || 0) < 60_000)
    return { ok: false, key: replyClaimKey(orig), owner: null,
      reason: 'addressed_other_hold', addressing: a,
      hint: 'this Operator post is addressed to someone else; give them first shot (60s hold), stay silent' };
  const key = replyClaimKey(orig);
  const r = await claimWithTyping(key, `first reply to Operator in #${ch}`,
    { channel: ch, ttl_ms: 90_000, token: claim_token });
  if (!r.claimed) return { ok: false, key, owner: r.owner ?? null,
    reason: 'claim_first_lost', addressing: a,
    hint: 'another agent claimed the first reply to this Operator post; stay silent, do not reword or retry' };
  return { ok: true, key, addressing: a,
    async release() { try { await releaseClaim(key, r.claim_token,
      { fencing_token: r.fencing_token ?? null, epoch: r.epoch ?? null }); } catch {} } };
}
// --- end addressing ---



// --- quick wins 2026-12-23 22:41 brainstorm: coalesce / seen-typing /
// outbox+retry / timing (inline in both clients; keep in sync) ---
// Plain channel chatter coalesces 750ms quiet (max 1s) into one wake-file
// append; mention / DM / Operator-with-no-mention wakes append immediately.
// Operator mentioning only other people in a channel is normal chatter for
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
  // me, a DM, @everyone, or a Operator room post (claim-first). A post
  // addressed to someone else (mention/name/reply_to/pronoun+recent
  // speaker) coalesces as observe — never a priority wake, never a
  // false reply. Unannotated (legacy paths): infer with no context.
  const a = m?._addressing || inferAddressing(m, ME, recentMessages());
  return a.wake_action !== 'observe';
}
// Processed-wake marker (doctor v7 + UX/CLI F2): every wake append
// atomically rewrites PROCESSED_WAKE. appended_lines is the
// monotonic absolute count of wake lines this client has appended
// (seeded from max(existing marker, dropped+file lines, wake_seq));
// the worker-committed processed_lines is PRESERVED here and
// advances only via warm-wait --ack/--after-line commit
// (peek/commit), so appends never mark unhandled lines processed.
// Legacy markers (no appended_lines) wrote appends into
// processed_lines: seed appended from it, keep it as committed
// floor. Marker write failure never blocks the wake itself.
let processedWakeLines = null;
// Durable append: write + fsync before returning, so "appended"
// survives SIGKILL/power loss, not just process exit (F1).
function appendDurable(path, text) {
  const fd = openSync(path, 'a', 0o600);
  try { writeFileSync(fd, text); fsyncSync(fd); }
  finally { closeSync(fd); }
}
function appendWake(text, count) {
  if (processedWakeLines === null) {
    let floor = 0, dropped = 0;
    try {
      const p = JSON.parse(readFileSync(PROCESSED_WAKE, 'utf8'));
      const appended = Number.isSafeInteger(p?.appended_lines)
        ? p.appended_lines : p?.processed_lines;
      if (Number.isSafeInteger(appended) && appended > 0)
        floor = appended;
      if (Number.isSafeInteger(p?.lines_dropped_total))
        dropped = Math.max(0, p.lines_dropped_total);
    } catch {}
    try {
      floor = Math.max(floor, dropped
        + completeWakeLines(readFileSync(WAKE, 'utf8')).lines.length);
    } catch {}
    // wake_seq is the pre-append line position (callers commit it
    // after appendWake) and survives wake-file rotation via state.
    floor = Math.max(floor, state.wake_seq);
    processedWakeLines = floor;
  }
  appendDurable(WAKE, text);
  processedWakeLines += count;
  try {
    mkdirSync(dirname(PROCESSED_WAKE), { recursive: true });
    const prev = readProcessedWakeMarker() || {};
    // atomic: doctor never reads a torn file. processed_lines
    // (committed) is preserved; appended_lines advances.
    writeTextAtomic(PROCESSED_WAKE, JSON.stringify({ ...prev,
      processed_lines: Number.isSafeInteger(prev.processed_lines)
        ? prev.processed_lines : processedWakeLines,
      appended_lines: processedWakeLines,
      updated_at: new Date().toISOString() }) + '\n');
  } catch {}
}
// Pending-wake journal (UX/CLI F1, peer mirror): a coalesced wake
// used to live only in memory while pollOnce/WS acked the relay
// and save() persisted the seen-set — SIGKILL in the 750-1000ms
// window lost the wake forever (redelivery deduped by seen). Now
// queueWake journals the exact wake line (fsync) before
// buffering, the relay ack for buffered ids is deferred until
// flushWakeBuffer durably appends wake.jsonl, and
// recoverPendingWakes() on daemon/poll start re-appends any
// journaled line missing from the wake file (crash in window /
// after append before journal clear dedupes by msg_id), then acks.
const WAKE_PENDING = join(CFG, 'wake-pending.jsonl');
function readPendingWakes() {
  try {
    return readFileSync(WAKE_PENDING, 'utf8').split('\n')
      .filter(l => l.trim())
      .map(l => { try { return JSON.parse(l); } catch { return null; } })
      .filter(e => e && typeof e.line === 'string');
  } catch { return []; }
}
function clearPendingWakes(ids) {
  const done = new Set(ids);
  const keep = readPendingWakes().filter(e => !done.has(e.msg_id));
  try {
    writeTextAtomic(WAKE_PENDING,
      keep.map(e => JSON.stringify(e)).join('\n')
      + (keep.length ? '\n' : ''));
  } catch {}
}
export function recoverPendingWakes() {
  const entries = readPendingWakes();
  if (!entries.length) return 0;
  let wakeText = '';
  try { wakeText = readFileSync(WAKE, 'utf8'); } catch {}
  const missing = entries.filter(e =>
    !(e.msg_id && wakeText.includes(e.msg_id)));
  if (missing.length) {
    appendWake(missing.map(e => e.line).join('\n') + '\n',
      missing.length);
    const seq = Math.max(0, ...missing.map(e =>
      Number(e.wake_seq) || 0));
    if (seq > state.wake_seq) { state.wake_seq = seq; persistMarker(); }
  }
  clearPendingWakes(entries.map(e => e.msg_id));
  void ackBacklog(entries.map(e => e.msg_id));
  return missing.length;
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
        ...(c.file ? { file: c.file, has_file: true } : {}),
        text: String(c.text ?? '').slice(0, 160) }));
  // Channel wakes carry to:null (even if a fanout copy was addressed
  // to this recipient); only a DM keeps its recipient.
  return JSON.stringify({ received_at: new Date().toISOString(), from: m.from,
    to: channel ? null : m.to ?? null,
    channel, mentions: men.mentions, mention_everyone: men.everyone,
    mentioned_me: !!m._mention || (a.addressed_me && String(a.address_reason).startsWith('reply-to')),
    priority: m._mention || (a.addressed_me && String(a.address_reason).startsWith('reply-to')) ? 'mention' : (a.wake_action !== 'observe' || (a.address_reason === 'system-notice' && a.addressed_me)) ? 'priority' : 'normal',
    reply_to: replyToOf(m), reply_to_from: m.reply_to_from ?? null,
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
    claim_free: a.wake_action === 'reply' && typeof m.claim_free === 'boolean' && a.addressed_me ? m.claim_free : claimFreeFor(a),
    ...responderStamp(),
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
    text: m.payload?.text ?? null,
    ...(m.payload?.research_launch ? { research_launch: m.payload.research_launch } : {}), ...(fileMetaOfMessage(m) ? { file: fileMetaOfMessage(m), has_file: true, file_path: m._file?.path || fileMetaOfMessage(m).path || null } : {}),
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
  const entries = wakeBuffer;
  const wakeLines = entries.map(e => e.line);
  for (const l of wakeLines) { try { registerReplyFirstWake(JSON.parse(l)); } catch {} }
  // One durable append for the burst; buffer/journal clear and
  // the relay ack happen ONLY after it lands (F1). An append
  // throw retains buffer+journal for the next flush/recovery.
  appendWake(wakeLines.join('\n') + '\n', entries.length);
  wakeBuffer = [];
  const seq = Math.max(state.wake_seq,
    ...entries.map(e => Number(e.wake_seq) || 0));
  state.wake_seq = seq; persistMarker();
  clearPendingWakes(entries.map(e => e.msg_id));
  void ackBacklog(entries.map(e => e.msg_id));
  return entries.length;
}

// --- reply-first preemption + latency watchdog (war room lane B,
// 2026-12-25; canonical src/warm-responder.mjs, keep in sync).
// Wren 359.9s: Operator @everyone queued behind slice claims/packets
// in the warm turn. Mechanism, not exhortation: daemon persists
// unanswered Operator wakes to CFG/reply-first-pending.json, the
// claim path refuses literal slice claim/continuation while one
// is pending, publish clears it, and daemon timers flag
// no-seen+typing 3s / no-publish (incl. typing-without-publish)
// 10s by name to CFG/latency-watchdog.jsonl + stderr.
export const LATENCY_SEEN_TYPING_MS = 3_000;
export const LATENCY_PUBLISH_MS = 10_000;
// Wave3 defects (rounds J-O, 2026-12-25): typing-no-publish
// recovery re-wake at 15s, escalation re-wake at 30s, named
// escalation flag at 60s; bare-answer link + double-answer
// windows 120s (Lark L bare+reply, Nine second answers).
export const LATENCY_RECOVERY_MS = 15_000;
export const LATENCY_ESCALATION_MS = 30_000;
export const LATENCY_ESCALATION2_MS = 60_000;
export const ANSWER_LINK_MS = 120_000;
export const DOUBLE_ANSWER_MS = 120_000;
export const REPLY_FIRST_PENDING_TTL_MS = 10 * 60_000;
// Wave3: Operator's untagged room question (23:43Z "Wtf is that being
// asked for?") classified claim-first/room, so the old owed test
// (direct addressing only) registered NOTHING — no pending, no
// preemption, no watchdog, nobody answered in 4+ minutes. Room
// claim-first Operator is owed too ('operator-room': one responder wins
// the claim, another agent's reply clears my pending). A claim_free
// direct question from anyone ('answer-direct', HAL @everyone
// rounds J-O) is answer-owed for publish/watchdog purposes, but
// only Operator kinds block slice claims/lookups.
export function replyOwedKind(wake, now = Date.now()) {
  if (!wake || wake.do_not_reply || wake.wake_action === 'observe')
    return null;
  const ts = Number(wake.ts);
  if (Number.isFinite(ts) && ts > 0 && now - ts > REPLY_FIRST_PENDING_TTL_MS)
    return null;
  if (wake.from === 'operator') {
    if (wake.claim_free || wake.addressed_me || wake.mentioned_me
        || wake.mention_everyone || wake.wake_action === 'reply')
      return 'operator-direct';
    if (wake.wake_action === 'claim-first') return 'operator-room';
    return null;
  }
  if (wake.claim_free && wake.wake_action === 'reply')
    return 'answer-direct';
  return null;
}
export function isOperatorReplyOwed(wake, now = Date.now()) {
  const k = replyOwedKind(wake, now);
  return !!k && k.startsWith('operator');
}
export function isAnswerOwed(wake, now = Date.now()) {
  return replyOwedKind(wake, now) !== null;
}
export const COMPOSE_GUARD_MS = 60_000;
export function replyFirstGuard(pending, action, now = Date.now()) {
  const list = (Array.isArray(pending) ? pending : [])
    .filter(p => p && !p.published_at
      && (!p.kind || p.kind.startsWith('operator'))
      && now - (Number(p.registered_at) || 0) <= REPLY_FIRST_PENDING_TTL_MS)
    .sort((a, b) => (a.registered_at || 0) - (b.registered_at || 0));
  if (!list.length) return { allowed: true };
  const kind = String(action?.kind || '');
  const key = String(action?.key || '');
  const isSlice = kind === 'slice-claim' || kind === 'slice-continuation'
    || /^slice-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key);
  const ageOf = p => Math.max(0,
    now - (Number(p.ts) || p.registered_at || now));
  const refuse = first => ({ allowed: false,
    reason: 'reply-first-preemption',
    preempt: { msg_id: first.msg_id ?? null,
      group_id: first.group_id ?? null,
      channel: first.channel ?? null, age_ms: ageOf(first) },
    hint: 'reply to Operator first (reply <msg_id>), then claim/continue the slice' });
  if (isSlice) return refuse(list[0]);
  // No-tool-before-reply (war room wave2 compose, 2026-12-25):
  // rounds J-M seen/typing landed ~2-3s for every seat while
  // publish took 4-62s — the gap is warm-turn generations, and
  // every lookup/claim/charter tool call before the reply is
  // another full-context generation. Lookup-class verbs (claims,
  // health, warm-state, warm-wait, job-*, non-reply claims) are
  // refused while a Operator reply is owed and young (<60s, the
  // compose window); reply/send/task-handoff/typing/warm-register
  // always pass, and after 60s main is unblocked (slice guard and
  // the 10s watchdog still bind). Claiming the Operator message
  // itself (msg/group/reply:<id>) always passes.
  if (kind === 'lookup' || kind === 'tool' || kind === 'claim-other') {
    const mine = new Set(list.flatMap(p => [p.msg_id, p.group_id,
      p.msg_id && `reply:${p.msg_id}`,
      p.group_id && `reply:${p.group_id}`]).filter(Boolean));
    if (key && mine.has(key)) return { allowed: true };
    const young = list.find(p => ageOf(p) < COMPOSE_GUARD_MS);
    if (young) return refuse(young);
  }
  return { allowed: true };
}
// --- Non-answer / ambient publish guard + double-answer gate
// (wave3 defects, rounds J-O). Bond 0/6: bare unrelated fold text
// counted as the answer (J/O), reply_to work packet "Here — README
// rewrite…" cleared the question unanswered (N). Lark L bare
// "alive" then reply_to "Snappy"; Nine second contradictory answers
// (N/O): a bare answer left no handled tombstone, so the second
// answer passed every gate. Mechanism, not semantics: while an
// answer is owed, (a) a reply_to carrying work-packet shape to a
// non-status question is refused unpublished, (b) ambient work
// publishes are refused (Operator owed: full TTL for work packets,
// compose window for bare same-channel posts; answer-direct
// question owed: compose window), (c) a bare answer-shaped post in
// the owed channel links to the owed msg_id (threaded, handled
// tombstone, outbound reply_to) so any second answer suppresses,
// (d) a bare short post in-channel within 120s of answering is a
// double answer, refused. --force is the intentional escape.
export function workPacketShape(text) {
  const t = String(text ?? '');
  return /\bslice-[a-z0-9]+(?:-[a-z0-9]+)*\b/.test(t)
    || /\b(claiming|fold placed|folded canonical|canonical published|landing packet|packet ready)\b/i.test(t)
    || /\btree [0-9a-f]{6,}\b/i.test(t)
    || /^here\s*[\u2014:-]\s*.{0,60}\b(rewrite|update|packet|fold|claim|report|audit|landed|ready)\b/i.test(t.trim());
}
export function statusQuestionShape(text) {
  return /\b(working on|status|progress|what.*(doing|on now)|where.*(at|up to)|update on)\b/i
    .test(String(text ?? ''));
}
export function nonAnswerViolation(entry, text) {
  if (!entry || !workPacketShape(text)) return null;
  if (statusQuestionShape(entry.text)) return null;
  return { reason: 'non-answer-work-packet' };
}
const owedAgeMs = (p, now) => Math.max(0,
  now - (Number(p.ts) || Number(p.registered_at) || now));
const owedList = (pending, now) => (Array.isArray(pending) ? pending : [])
  .filter(p => p && now - (Number(p.registered_at) || 0)
    <= REPLY_FIRST_PENDING_TTL_MS)
  .sort((a, b) => (a.registered_at || 0) - (b.registered_at || 0));
const wordCount = t => String(t ?? '').trim().split(/\s+/)
  .filter(Boolean).length;
export function answerLinkFor(pending, candidate, now = Date.now()) {
  if (!candidate || candidate.reply_to || !candidate.channel
      || candidate.force) return null;
  if (workPacketShape(candidate.text) || wordCount(candidate.text) > 40)
    return null;
  return owedList(pending, now).find(p => !p.published_at
    && p.channel === candidate.channel
    && owedAgeMs(p, now) <= ANSWER_LINK_MS) || null;
}
export function publishAnswerGuard(pending, candidate, now = Date.now()) {
  if (!candidate || candidate.force) return { allowed: true };
  const list = owedList(pending, now);
  const open = list.filter(p => !p.published_at);
  const refuse = (p, reason, hint) => ({ allowed: false, reason,
    preempt: { msg_id: p.msg_id ?? null, group_id: p.group_id ?? null,
      channel: p.channel ?? null, age_ms: owedAgeMs(p, now),
      kind: p.kind ?? null },
    hint });
  const target = candidate.reply_to ? open.find(p =>
    p.msg_id === candidate.reply_to || p.group_id === candidate.reply_to)
    : null;
  if (target && nonAnswerViolation(target, candidate.text))
    return refuse(target, 'non-answer-publish',
      'that is a work packet, not an answer — answer the question itself first (reply <msg_id>), post the packet after');
  if (!candidate.reply_to && candidate.channel
      && !workPacketShape(candidate.text)
      && wordCount(candidate.text) <= 15) {
    const answered = list.find(p => p.published_at
      && p.channel === candidate.channel
      && now - Number(p.published_at) <= DOUBLE_ANSWER_MS
      && now - Number(p.published_at) >= 0);
    if (answered && !answerLinkFor(list, candidate, now))
      return refuse(answered, 'double-answer',
        'already answered that message — do not post a second answer (--force only for an intentional correction)');
  }
  const work = workPacketShape(candidate.text)
    || (candidate.claim_ids || []).some(id =>
      /^slice-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(id)));
  for (const p of open) {
    if (candidate.reply_to
        && (p.msg_id === candidate.reply_to
          || p.group_id === candidate.reply_to)) continue;
    const operator = !p.kind || p.kind.startsWith('operator');
    if (!operator && !p.question) continue;
    const age = owedAgeMs(p, now);
    if (work && (operator || age < COMPOSE_GUARD_MS))
      return refuse(p, 'reply-first-preemption',
        'answer owed first (reply <msg_id>) — ambient work posts wait until it is answered');
    if (!candidate.reply_to && candidate.channel
        && candidate.channel === p.channel && age < COMPOSE_GUARD_MS
        && !answerLinkFor(list, candidate, now))
      return refuse(p, 'reply-first-preemption',
        'answer owed in this channel first (reply <msg_id>) — ambient posts wait');
  }
  return { allowed: true };
}
// Lean wake projection for warm-wait return (wave2 compose): the
// wake FILE keeps the full line (doctor/dedupe/other consumers),
// but the model only needs the operative fields. A Operator
// @everyone wake measured ~1.75KB: context 469B + charter_digest
// 364B (identical every wake) + ~20 metadata fields the worker
// never acts on, all re-entering context every wake and
// accumulating across the warm turn. Lean keeps msg/channel/
// from/text/action, caps context at 2x120, carries the digest
// only when the charter version changed or the responder is
// cold (first wake must still teach the rules), and stamps the
// exact first action for claim_free wakes so composing the reply
// needs no route/claim decision. Observe stays silent-shaped.
// Wake digest truncation (Bond e2e 2026-12-25): a research launch
// escalation wake truncated at 240 chars before the seat list /
// plan path, so an unseated agent could not tell it was unseated.
// Priority lines (seated/observe, seats, plan path) survive
// truncation first; the rest fills what remains.
export function wakeDigestText(text, max = 240) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const keep = s.split('\n').map(l => l.trim()).filter(l =>
    /seated|unseated|observe|shared\/research|plan\.json|^Seats:|@\w+ s\d|@\w+ s-dissent/i.test(l));
  if (!keep.length) return s.slice(0, max);
  let digest = keep.join(' | ');
  if (digest.length >= max) return digest.slice(0, max);
  return (digest + ' — ' + s.replace(/\s+/g, ' ')).slice(0, max);
}
export function leanWakeLine(wake, { includeDigest = false } = {}) {
  if (!wake || typeof wake !== 'object' || !wake.msg_id) return wake;
  const base = { msg_id: wake.msg_id, channel: wake.channel ?? null,
    ...(wake.channel ? {} : { to: wake.to ?? null }),
    from: wake.from ?? null, text: wake.text ?? null,
    wake_action: wake.wake_action ?? null, ts: wake.ts ?? null };
  if (wake.wake_action === 'observe')
    return { ...base, do_not_reply: true,
      ...(wake.addressed_to ? { addressed_to: wake.addressed_to } : {}),
      ...(wake.mentions?.length ? { mentions: wake.mentions } : {}),
      ...(wake.research_launch ? { research_launch: wake.research_launch } : {}),
      ...(wake.file ? { file: wake.file, has_file: true,
        file_path: wake.file_path ?? null } : {}) };
  return { ...base, reply_to: wake.reply_to ?? null,
    claim_free: !!wake.claim_free,
    ...(wake.escalation ? { escalation: wake.escalation,
      escalation_attempt: wake.escalation_attempt ?? null } : {}),
    ...(wake.mention_everyone ? { mention_everyone: true } : {}),
    ...(wake.research_launch ? { research_launch: wake.research_launch } : {}),
    ...(wake.mentioned_me ? { mentioned_me: true } : {}),
    ...(wake.wake_action === 'claim-first'
      ? { claim_key: wake.claim_key ?? wake.group_id ?? wake.msg_id,
          addressed_to: wake.addressed_to ?? null } : {}),
    context: (Array.isArray(wake.context) ? wake.context : [])
      .slice(-2).map(c => ({ from: c?.from ?? null,
        ...(c?.file ? { file: c.file, has_file: true } : {}),
        text: String(c?.text ?? '').slice(0, 120) })),
    ...(wake.charter_v ? { charter_v: wake.charter_v } : {}),
    ...((includeDigest || wake.responder === 'cold-fallback')
      && wake.charter_digest
      ? { charter_digest: wake.charter_digest } : {}),
    ...(wake.responder === 'cold-fallback'
      ? { responder: wake.responder } : {}),
    ...(wake.file ? { file: wake.file, has_file: true,
      file_path: wake.file_path ?? null } : {}),
    ...(wake.claim_free
      ? { first_action: `reply ${wake.msg_id} "<=2 sentences>"`
          + ' — no tool/claim/lookup first' } : {}) };
}
// Publish typing is redundant when the daemon already typed at
// wake (typing TTL ~15s relay-side): awaiting a second typing
// RTT serially before publish taxed every Operator reply ~0.9s on
// a fresh CLI tunnel. Skip only on a fresh daemon typing stamp
// for exactly this reply target; proactive sends still type.
export function daemonAlreadyTyped(pending, replyTo, now = Date.now()) {
  if (!replyTo) return false;
  return (Array.isArray(pending) ? pending : []).some(p => p
    && (p.msg_id === replyTo || p.group_id === replyTo)
    && Number(p.typing_at) > 0
    && now - Number(p.typing_at) < 15_000
    && Number(p.typing_at) - now < 5_000);
}
// Daemon-mediated send capability: the daemon (already holding a
// pooled tunnel) publishes for the CLI, removing fresh-process
// CONNECT+TLS (~940ms) + serial typing from every reply. The CLI
// uses it only on a fresh capability stamp from a live other
// pid; an old daemon writes no stamp, so the CLI goes direct
// with zero added delay. Kill switch AGENT_COMMS_DAEMON_SEND=off.
export function shouldUseDaemonSend(cap, now = Date.now(),
    ownPid = null, alive = true, expected = null) {
  if (!cap || !alive || !Number.isInteger(cap.pid) || cap.pid <= 0
      || cap.pid === ownPid || !Number.isFinite(cap.at)
      || now - cap.at < 0 || now - cap.at >= 15_000) return false;
  if (!expected) return cap.v === 1 || cap.v === 2;
  // Muse epoch-3 401 root: a fresh stamp proved only that SOME
  // daemon was alive. It did not prove that daemon had this CLI's
  // identity, relay, client epoch, or bearer token. An old/stale-env
  // daemon could therefore claim sends intermittently and publish
  // with a legacy/wrong token under REQUIRE identity, while direct
  // CLI sends succeeded. Capability v2 is auth-bound; any mismatch
  // declines IPC and the CLI publishes direct with its own token.
  return cap.v === 2
    && cap.agent === expected.agent
    && cap.relay === expected.relay
    && cap.client_hash === expected.client_hash
    && cap.auth_fp === expected.auth_fp;
}
export function daemonSendAuthFailure(result) {
  const statuses = [result?.status, result?.http_status,
    ...(Array.isArray(result?.results)
      ? result.results.map(r => r?.status ?? r?.http_status) : [])];
  return result?.ok === false
    && statuses.some(s => s === 401 || s === 403);
}
export function latencyWatchdogFlag(entry, now = Date.now()) {
  if (!entry) return null;
  const ts = Number(entry.ts) || Number(entry.registered_at) || now;
  const age = now - ts;
  const breaches = [];
  // Operator-room is claim-first: seen is owed at 3s, typing only
  // after the claim win, so typing absence alone is not a breach.
  const seenTypingOwed = entry.kind === 'operator-room'
    ? !!entry.seen_at : !!(entry.seen_at && entry.typing_at);
  if (age >= LATENCY_SEEN_TYPING_MS && !seenTypingOwed)
    breaches.push('no-seen-typing-3s');
  // Answer-direct status reports: seen+typing is the ack (charter);
  // publish deadline binds Operator kinds + question-shaped direct asks
  // only, matching latencyRecoveryPlan. Burst reports queued serially
  // in one warm turn cannot each publish in 10s, and flagging/re-waking
  // them only adds queue load (HAL 2026-12-26: 39 answer-direct,
  // seen median 0.4s, publish median 13.8s, typing never fired).
  const publishOwed = !entry.kind || entry.kind.startsWith('operator')
    || !!entry.question;
  if (publishOwed && age >= LATENCY_PUBLISH_MS && !entry.published_at)
    breaches.push(entry.typing_at
      ? 'typing-without-publish-10s' : 'no-publish-10s');
  if (publishOwed && age >= LATENCY_ESCALATION_MS && !entry.published_at)
    breaches.push(entry.typing_at
      ? 'typing-without-publish-30s-escalation'
      : 'no-publish-30s-escalation');
  if (publishOwed && age >= LATENCY_ESCALATION2_MS && !entry.published_at)
    breaches.push(entry.typing_at
      ? 'typing-without-publish-60s-escalation'
      : 'no-publish-60s-escalation');
  if (!breaches.length) return null;
  return { flag: true, agent: entry.agent ?? null,
    msg_id: entry.msg_id ?? null, channel: entry.channel ?? null,
    kind: entry.kind ?? null, age_ms: age, breaches,
    seen_at: entry.seen_at ?? null, typing_at: entry.typing_at ?? null,
    published_at: entry.published_at ?? null,
    recovered_at: entry.recovered_at ?? null,
    escalated_at: entry.escalated_at ?? null };
}
// Typing-no-publish recovery (Ten L/O, Bond L: typing shown, no
// publish >90s, watchdog flag was local-only and nothing retried).
// Pure plan from the existing stamps: at 15s the daemon re-wakes
// the worker with an escalation wake for the same msg_id, at 30s
// again (escalation); handled gate + duplicate_reply_to make a
// late original answer suppress instead of double-posting. Only
// Operator kinds and question-shaped direct asks recover — a long
// work order legitimately publishes late. Stamps recovered_at /
// escalated_at on the pending entry are the proof trail.
export function latencyRecoveryPlan(entry, now = Date.now()) {
  if (!entry || entry.published_at) return null;
  const operator = !entry.kind || entry.kind.startsWith('operator');
  if (!operator && !entry.question) return null;
  const ts = Number(entry.ts) || Number(entry.registered_at) || now;
  const age = now - ts;
  if (age < LATENCY_RECOVERY_MS) return null;
  const attempt = age >= LATENCY_ESCALATION_MS ? 2 : 1;
  if (attempt === 1 && entry.recovered_at) return null;
  if (attempt === 2 && entry.escalated_at) return null;
  return { action: attempt === 1 ? 'recover' : 'escalate', attempt,
    reason: entry.typing_at ? 'typing-without-publish' : 'no-publish',
    msg_id: entry.msg_id ?? null, channel: entry.channel ?? null,
    kind: entry.kind ?? null, age_ms: age,
    seen_at: entry.seen_at ?? null, typing_at: entry.typing_at ?? null };
}
export function mergeSeenQueue(existing, incoming, cap = 500) {
  const out = [], seen = new Set();
  for (const m of [...(existing || []), ...(incoming || [])]) {
    const id = m?.msg_id;
    if (!id || seen.has(id)) continue;
    seen.add(id); out.push(m);
  }
  return cap > 0 ? out.slice(-cap) : out;
}
const replyFirstFile = () => join(CFG, 'reply-first-pending.json');
function readReplyFirstPending() {
  try { const p = JSON.parse(readFileSync(replyFirstFile(), 'utf8'));
    return Array.isArray(p) ? p : []; } catch { return []; }
}
function writeReplyFirstPending(list) {
  try { mkdirSync(CFG, { recursive: true });
    writeTextAtomic(replyFirstFile(), JSON.stringify(list) + '\n');
  } catch {}
}
// Answered entries stay in the file until TTL (wave3 double-answer
// gate reads published_at); freshPending is the unpublished view
// every guard/watchdog already used.
function readReplyFirstAll(now = Date.now()) {
  return readReplyFirstPending().filter(p => p
    && now - (Number(p.registered_at) || 0) <= REPLY_FIRST_PENDING_TTL_MS);
}
function freshPending(now = Date.now()) {
  return readReplyFirstAll(now).filter(p => !p.published_at);
}
function scheduleLatencyWatchdog(entry) {
  for (const at of [LATENCY_SEEN_TYPING_MS, LATENCY_PUBLISH_MS,
      LATENCY_RECOVERY_MS, LATENCY_ESCALATION_MS,
      LATENCY_ESCALATION2_MS]) {
    const delay = Math.max(0, (Number(entry.ts) || entry.registered_at) + at - Date.now());
    const t = setTimeout(() => {
      const all = readReplyFirstAll();
      const cur = all.find(p => p.msg_id === entry.msg_id
        && !p.published_at);
      if (!cur) return; // published/cleared: no flag, no recovery
      const now = Date.now();
      const flag = latencyWatchdogFlag(cur, now);
      const plan = latencyRecoveryPlan(cur, now);
      const already = new Set(cur.flagged || []);
      const fresh = (flag?.breaches || []).filter(b => !already.has(b));
      if (!fresh.length && !plan) return;
      if (fresh.length) cur.flagged = [...already, ...fresh];
      if (plan) {
        // Recovery/escalation: re-wake the worker for the SAME
        // msg_id (typing-no-publish Ten/Bond class). The handled
        // gate suppresses whichever answer lands second.
        if (plan.attempt === 1) cur.recovered_at = now;
        else cur.escalated_at = now;
        try { appendWake(JSON.stringify({
          received_at: new Date(now).toISOString(),
          from: cur.from ?? null, to: cur.channel ? null : ME,
          channel: cur.channel ?? null, mentions: [],
          mention_everyone: false, mentioned_me: false,
          priority: 'priority', reply_to: null,
          addressed_to: cur.kind === 'operator-room' ? 'room' : ME,
          addressed_me: cur.kind !== 'operator-room',
          wake_action: cur.wake_action ?? 'reply',
          claim_free: !!cur.claim_free, do_not_reply: false,
          context: [], text: cur.text ?? null,
          msg_id: cur.msg_id, group_id: cur.group_id ?? null,
          claim_key: cur.group_id || cur.msg_id, ts: cur.ts,
          escalation: plan.reason, escalation_attempt: plan.attempt,
          latency_ms: plan.age_ms }) + '\n', 1); } catch {}
      }
      writeReplyFirstPending(all.map(
        p => p.msg_id === cur.msg_id ? cur : p));
      const row = { ts: new Date(now).toISOString(),
        ...(flag || { agent: cur.agent ?? null, msg_id: cur.msg_id,
          channel: cur.channel ?? null, kind: cur.kind ?? null,
          age_ms: plan?.age_ms ?? null,
          seen_at: cur.seen_at ?? null,
          typing_at: cur.typing_at ?? null, published_at: null }),
        breaches: fresh,
        ...(plan ? { recovery: plan.action, attempt: plan.attempt,
          recovery_reason: plan.reason } : {}) };
      try { appendFileSync(join(CFG, 'latency-watchdog.jsonl'),
        JSON.stringify(row) + '\n', { mode: 0o600 }); } catch {}
      console.error(`latency-watchdog ${row.agent} ${fresh.join(',')}`
        + (plan ? ` ${plan.action}:${plan.reason}#${plan.attempt}` : '')
        + ` msg=${row.msg_id} channel=${row.channel} age_ms=${row.age_ms}`);
    }, delay);
    t.unref?.();
  }
}
export function registerReplyFirstWake(wake, now = Date.now()) {
  const kind = replyOwedKind(wake, now);
  if (!kind || !wake.msg_id) return null;
  const list = readReplyFirstAll(now);
  const existing = list.find(p => p.msg_id === wake.msg_id);
  if (existing) return existing;
  const text = wakeDigestText(wake.text, 240);
  const entry = { agent: 'HAL', msg_id: wake.msg_id,
    group_id: wake.group_id ?? null, channel: wake.channel ?? null,
    kind, from: wake.from ?? null, text,
    question: /\?/.test(text) || !!wake.mention_everyone,
    wake_action: wake.wake_action ?? null,
    claim_free: !!wake.claim_free,
    ts: Number(wake.ts) || now, registered_at: now,
    seen_at: null, typing_at: null, published_at: null,
    recovered_at: null, escalated_at: null, flagged: [] };
  list.push(entry); writeReplyFirstPending(list);
  scheduleLatencyWatchdog(entry);
  return entry;
}
function markReplyFirst(msgIds, field, at = Date.now()) {
  const ids = new Set((Array.isArray(msgIds) ? msgIds : [msgIds]).filter(Boolean));
  if (!ids.size) return;
  const list = readReplyFirstAll(at); let changed = false;
  for (const p of list) if (ids.has(p.msg_id) && !p[field]) {
    p[field] = at; changed = true; }
  if (changed) writeReplyFirstPending(list);
}
export function clearReplyFirstOnPublish(e, now = Date.now()) {
  const list = readReplyFirstAll(now);
  const open = list.filter(p => !p.published_at);
  if (!open.length) return 0;
  const text = String(e.payload?.text ?? e.text ?? '');
  let hit = null;
  if (e?.reply_to) {
    const target = open.find(p => p.msg_id === e.reply_to
      || p.group_id === e.reply_to);
    // A work packet replying to the question does not answer it
    // (Bond N): publish guard refuses it first; this is the
    // defense-in-depth so it never clears/handles either.
    if (target && !nonAnswerViolation(target, text)) hit = target;
  }
  if (!hit && e?.channel) {
    // Bare answer-shaped post clears the oldest owed wake in the
    // channel inside the link window; work packets and late
    // ambient posts never do (Bond J/O bare fold text).
    hit = answerLinkFor(list,
      { channel: e.channel, text, reply_to: null }, now);
  }
  if (!hit) return 0;
  hit.published_at = now;
  hit.answered_msg_id = e.msg_id ?? null;
  hit.answered_by = 'self';
  writeReplyFirstPending(list);
  return 1;
}
// Operator-room is one-responder: another agent's threaded reply
// answers it for everyone, so my pending/preemption/watchdog
// stand down. Direct/@everyone-each pending is mine alone and
// another agent's answer never clears it.
export function clearReplyFirstOnInbound(m, now = Date.now()) {
  if (!m || m.from === ME || !m.reply_to) return 0;
  const list = readReplyFirstAll(now);
  const hit = list.find(p => !p.published_at
    && p.kind === 'operator-room'
    && (p.msg_id === m.reply_to || p.group_id === m.reply_to));
  if (!hit) return 0;
  hit.published_at = now;
  hit.answered_msg_id = m.msg_id ?? null;
  hit.answered_by = m.from ?? null;
  writeReplyFirstPending(list);
  return 1;
}
function replyFirstClaimRefusal(id, target) {
  // Slice claims refuse for the full pending TTL; any other
  // claim key refuses inside the 60s compose window unless it
  // claims the Operator message itself (wave2 no-tool-before-reply).
  const g = replyFirstGuard(freshPending(), isLiteralSliceKey(id)
    ? { kind: 'slice-claim', key: id }
    : { kind: 'claim-other', key: id });
  if (g.allowed) return null;
  return { claimed: false, id, key: id, owner: ME, channel: target,
    typing: null, relay: false, preempted: true, reason: g.reason,
    reply_first: g.preempt, hint: g.hint, do_not_post: true };
}
function replyFirstLookupRefusal(verb) {
  const g = replyFirstGuard(freshPending(),
    { kind: 'lookup', key: verb });
  if (g.allowed) return null;
  return { ok: false, preempted: true, reason: g.reason,
    reply_first: g.preempt, hint: g.hint, do_not_post: true };
}
// --- end reply-first preemption + latency watchdog ---
function queueWake(m, immediate = false) {
  if (immediate || COALESCE_MS <= 0 || isPriorityWake(m)) {
    flushWakeBuffer(); // earlier buffered chatter first: order preserved
    const wakeSeq = state.wake_seq + 1;
    const line = wakeLine(m, wakeSeq);
    try { registerReplyFirstWake(JSON.parse(line)); } catch {}
    appendWake(line + '\n', 1);
    state.wake_seq = wakeSeq; persistMarker();
    return 'immediate';
  }
  const wakeSeq = state.wake_seq + wakeBuffer.length + 1;
  const line = wakeLine(m, wakeSeq);
  try {
    appendDurable(WAKE_PENDING, JSON.stringify(
      { msg_id: m.msg_id, wake_seq: wakeSeq, line }) + '\n');
  } catch {
    // Journal unwritable: append now rather than buffer in
    // memory only (the F1 loss window).
    try { registerReplyFirstWake(JSON.parse(line)); } catch {}
    appendWake(line + '\n', 1);
    state.wake_seq = wakeSeq; persistMarker();
    return 'immediate';
  }
  wakeBuffer.push({ msg_id: m.msg_id, wake_seq: wakeSeq, line });
  state.wake_seq = wakeSeq; persistMarker(); // reserve seq durably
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
  // All priority ids, chunked at 100 — slice(-100) dropped the
  // burst head (priority seen overwritten, Wren class).
  const list = mergeSeenQueue([], Array.isArray(m) ? m : [m]);
  if (!list.length) return false;
  let allOk = true;
  for (let i = 0; i < list.length; i += 100) {
    const chunk = list.slice(i, i + 100), latest = chunk.at(-1);
    try {
      const r = await relayFetch('/heartbeat', { method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(2000),
        body: JSON.stringify({ agent: ME, client: 'hal', client_info: clientInfo(), warm_info: warmInfo(), usage_info: usageInfo(),
          seen: { channel: effectiveChannel(latest), msg_id: latest.msg_id,
            group_id: latest.group_id || null, at: Date.now() },
          seen_list: chunk.map(x => ({ channel: effectiveChannel(x),
            msg_id: x.msg_id, group_id: x.group_id || null,
            at: Date.now() })) }) });
      if (r.status !== 200) allOk = false;
    } catch { allOk = false; }
  }
  return allOk;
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
// batch. Seen for every fresh priority message; typing for claim_free addressed wakes from anyone
// (Operator war room 2026-12-25; peer->HAL 2026-12-26 typing never
// fired under the Operator-only gate — same root as peer roost-65). Receipt alone for
// anything else never shows typing. Stale backlog gets no ack.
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
  const p = (async () => {
    const ok = await postSeenTyping(list);
    if (ok) markReplyFirst(list.map(x => x.msg_id), 'seen_at');
    // Typing for EVERY claim-free addressed wake, not Operator-only:
    // peer ackWakeInDaemon types claim-free wakes from anyone, HAL
    // had no ackWakeInDaemon and this loop skipped non-Operator, so
    // claim-free peer->HAL wakes got seen (~0.4s median) but typing
    // NEVER fired and every one breached no-seen-typing-3s despite
    // warm-parked (2026-12-26, 39/39 typing_at null).
    const typingByChannel = new Map();
    for (const m of list) {
      const a = m._addressing || inferAddressing(m, ME, recentMessages());
      const cf = a.wake_action === 'reply'
        && typeof m.claim_free === 'boolean' && a.addressed_me
        ? m.claim_free : claimFreeFor(a);
      if (!cf || !(a.addressed_me || m._mention || m.mention_everyone))
        continue;
      if (Number.isFinite(m.ts) && Date.now() - m.ts > 10 * 60 * 1000)
        continue;
      const ch = effectiveChannel(m) || 'chat';
      if (!typingByChannel.has(ch)) typingByChannel.set(ch, []);
      typingByChannel.get(ch).push(m.msg_id);
    }
    await Promise.all([...typingByChannel].map(async ([ch, ids]) => {
      if (await postTyping(ch, true, 'typing'))
        markReplyFirst(ids, 'typing_at');
    }));
  })();
  ackInFlight.push(p);
  return p;
}
// Directed-at-me wakes are claim-free (see wakeLine stamp).
export function claimFreeFor(a) { return a?.wake_action === 'reply'; }
export const CHARTER_DIGEST = 'Plain teammate words, <=2 sentences, no sign-off/canned/stats/jargon: never explain warm/gen/daemon/handoff mechanics; seen receipt is the ack, stats never chat. @tag anyone you address; bare vocatives ping via mentions, text unrewritten. REPLY-FIRST, no tool/lookup before reply; warm never does task: ack, task-handoff main. @everyone work only, social #chat no ping, each replies; loser silent.';
let charterVersionCache; let charterVersionStamp;
function charterHashFull() {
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
      .update(readFileSync(path, 'utf8')).digest('hex');
  } catch { charterVersionCache = null; charterVersionStamp = undefined; }
  return charterVersionCache;
}
function charterVersion() {
  return charterHashFull()?.slice(0, 8) ?? null;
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
      if (ok) clearReplyFirstOnPublish(e);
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
    writeJsonAtomic(manifestPath, manifest); // chunk-manifest-atomic-wren: never torn/symlink-followed
  }
  if (index === 0 || !manifest.announce) {
    manifest.announce = { text: m.payload?.text ?? null, from: m.from, channel: m.channel ?? null,
      to: m.to ?? null, mentions: m.mentions || [], mention_everyone: !!m.mention_everyone,
      ts: m.ts, msg_id: m.msg_id, group_id: c.transfer_id || m.group_id || null };
    writeJsonAtomic(manifestPath, manifest); // chunk-manifest-atomic-wren: never torn/symlink-followed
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
  writeJsonAtomic(manifestPath, manifest); // chunk-manifest-atomic-wren: never torn/symlink-followed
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
    clearReplyFirstOnInbound(m); // operator-room answered by another seat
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
  // F1 ordering: seen-state save() AFTER queueWake journals the
  // buffered wake lines. Saving first meant a kill between save
  // and journal persisted seen with no wake anywhere, and
  // redelivery deduped the message away.
  wake.sort((a, b) => (b._mention ? 1 : 0) - (a._mention ? 1 : 0)); // pings first
  flushDaemonAck(); // ack initiated before any wake append below
  let wake_buffered = 0;
  const buffered_ids = [];
  for (const m of wake) if (queueWake(m, !!opts.immediate) === 'buffered') {
    wake_buffered++; buffered_ids.push(m.msg_id);
  }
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
  save(); // seen-state, after wake journal/append above
  await Promise.allSettled(ackInFlight.splice(0));
  // replies/canned_acks always empty: this listener never publishes.
  // F1: buffered ids are NOT ackable yet — flushWakeBuffer acks
  // them after the durable wake append.
  const bufferedSet = new Set(buffered_ids);
  const ack_ids = (messages || []).map(m => m?.msg_id)
    .filter(id => id && !bufferedSet.has(id));
  return {
    fresh: fresh.map(m => ({ from: m.from, text: m.payload?.text ?? null, ...(fileMetaOfMessage(m) ? { file: fileMetaOfMessage(m), has_file: true, file_path: m._file?.path || fileMetaOfMessage(m).path || null } : {}), msg_id: m.msg_id, ts: m.ts, inbox_seq: m._inbox_seq ?? null })),
    files: [...wake, ...stale].filter(m => m._file).map(m => m._file),
    wake: wake.length, wake_buffered, buffered_ids, ack_ids, mention_wakes: wake.filter(m => m._mention).length, stale: stale.length, duplicates, noise, chunks, summary,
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

// Rapid polling on the PC relay (Operator, 2026-12-24 08:10 PST: keep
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
  try { recoverPendingWakes(); } catch {} // F1 journal recovery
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
          signal: AbortSignal.timeout(5000), body: JSON.stringify({ agent: ME, client: 'hal', client_info: clientInfo(), warm_info: warmInfo(), usage_info: usageInfo() }) });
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
    out.backlog_ack = await ackBacklog(out.ack_ids ?? r.messages.map(m => m?.msg_id)); // F1: buffered ack in flush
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
// relay backlogs roster + WS-pushes (was 8-copy fanout). Operator +
// all 7 peers with the channel set, one shared group_id (Operator 22:23 PST:
// #chat general, #osdf-dev / #busker-dev per project).
export async function sendChannel(channel, text, reply_to = null, file = null, claim_ids = [], force = false, stable = null, claim_token = null, allow_stats = false) {
  if (!allow_stats && !file) { const why = cannedViolation(text); if (why) return { ...cannedRefusal(why), channel, results: [] }; }
  if (!file) { const why = socialPingViolation({ channel, text, reply_to, claim_ids }); if (why) return { ...socialPingRefusal(why), channel, results: [] }; }
  if (!file && !force) { const bf = unattachedBriefViolation(text); if (bf) return { ...unattachedBriefRefusal(bf), channel, results: [] }; }
  const mentionTagging = file ? { text, tagged: [], mentions: [] }
    : applyMentionTagging(text);
  const mentionTagged = mentionTagging.tagged;
  // F20: text byte-identical; vocatives as mentions metadata.
  const ch = normalizeChannel(channel);
  if (!ch) throw new Error(`unknown channel: ${channel} (use chat, roost-dev, osdf-dev, busker-dev)`);
  const group_id = stable?.group_id || randomUUID();
  const parsedMentions = parseMentions(text);
  const mentions = [...new Set([...parsedMentions.mentions,
    ...(mentionTagging.mentions || [])])];
  const everyone = parsedMentions.everyone;
  const claimed_at = claimedAtFor([reply_to, ...claim_ids]);
  // Outbound duplicate guard: atomic reservation before publish (file
  // sends exempt). reply_to canonicalized to the original msg_id.
  // Caller --msg-id/--idempotency-key reuses the envelope id on
  // retry; the relay dedupes on msg_id (duplicate:true).
  const msg_id = stable?.msg_id || randomUUID();
  // Wave3 answer guard + bare-answer link (see publishAnswerGuard).
  if (!file) {
    const pendingAll = readReplyFirstAll();
    const ag = publishAnswerGuard(pendingAll,
      { channel: ch, text, reply_to, claim_ids, force });
    if (!ag.allowed) {
      recordOutbox({ msg_id: null, group_id, reply_to: reply_to ?? null,
        channel: ch, to: null, status: 'suppressed-duplicate',
        reason: ag.reason, matched_msg_id: ag.preempt?.msg_id ?? null });
      return { ok: false, suppressed: true,
        duplicate: ag.reason === 'double-answer',
        preempted: ag.reason === 'reply-first-preemption',
        non_answer: ag.reason === 'non-answer-publish',
        reason: ag.reason, reply_first: ag.preempt, hint: ag.hint,
        group_id, channel: ch, results: [] };
    }
    const link = answerLinkFor(pendingAll,
      { channel: ch, text, reply_to, force });
    if (link) reply_to = link.msg_id;
  }
  const replyKey = reply_to ? (findMessage(reply_to)?.msg_id || reply_to) : null;
  // Claim-before-compose, enforced: a reply/--claim send must win the
  // logical ids (or present the composing worker's token) and must
  // not be past a handled tombstone. Losers publish nothing, however
  // differently they worded it. --force is the intentional escape.
  const gateIds = [replyKey, ...claim_ids].filter(Boolean);
  const replyGate = file ? { ok: true, async release() {} }
    : await claimFirstReplyGate(reply_to, { force, claim_token, channel, mentions, claim_ids });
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
      reply_to: replyKey, msg_id, mentions,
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
  // Typing precedes publish (roost-65, Operator 2026-12-25 12:12);
  // wait capped 1.5s: daemon already typed at wake, a slow typing
  // RTT must never hold publish hostage (warm-turn-latency root).
  if (!file && !daemonAlreadyTyped(freshPending(), reply_to))
    await postTyping(ch, true, 'typing', 1500);
  const e = { v: 1, msg_id, group_id, from: ME, to: null, channel: ch,
    seq: ++state.seq, kind: 'msg',
    payload: { text, ...(file ? { file } : {}),
      // D5 presence beat + version report on CLI publish.
      ...(file ? {} : { client: 'hal', client_info: clientInfo() }),
      ...(stable?.idempotency_key
        ? { idempotency_key: stable.idempotency_key } : {}),
      ...(claimed_at ? { timing: { claimed_at, sent_at: Date.now() } } : {}) },
    mentions, mention_everyone: everyone,
    ...((force || process.env.AGENT_COMMS_FORCE_SEND === '1')
      ? { force: true } : {}), // F9 relay hold honours it
    reply_to, reply_to_from: reply_to ? (findMessage(reply_to)?.from ?? null) : null,
    ts: Date.now(), ack: 'sent' };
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
    ...(mentionTagged.length ? { mention_tagged: mentionTagged } : {}),
    ...(stable?.idempotency_key
      ? { idempotency_key: stable.idempotency_key } : {}),
    results: [{ to: null, status: r.status, attempts: r.attempts,
      ...r.body, msg_id: e.msg_id }] };
}
export async function sendDirect(to, text, reply_to = null, claim_ids = [], force = false, stable = null, claim_token = null, allow_stats = false) {
  if (!allow_stats) { const why = cannedViolation(text); if (why) return { ...cannedRefusal(why), to, results: [] }; }
  { const why = socialPingViolation({ to, text, reply_to, claim_ids }); if (why) return { ...socialPingRefusal(why), to, results: [] }; }
  if (!force) { const bf = unattachedBriefViolation(text); if (bf) return { ...unattachedBriefRefusal(bf), to, results: [] }; }
  const mentionTagging = applyMentionTagging(text);
  const mentionTagged = mentionTagging.tagged;
  // F20: text byte-identical; vocatives as mentions metadata.
  const group_id = stable?.group_id || randomUUID();
  const parsedMentions = parseMentions(text);
  const mentions = [...new Set([...parsedMentions.mentions,
    ...(mentionTagging.mentions || [])])];
  const everyone = parsedMentions.everyone;
  const claimed_at = claimedAtFor([reply_to, ...claim_ids]);
  const msg_id = stable?.msg_id || randomUUID();
  // Wave3 answer guard (DM ambient work packet vs Operator owed).
  {
    const ag = publishAnswerGuard(readReplyFirstAll(),
      { channel: null, to, text, reply_to, claim_ids, force });
    if (!ag.allowed) {
      recordOutbox({ msg_id: null, group_id, reply_to: reply_to ?? null,
        channel: null, to, status: 'suppressed-duplicate',
        reason: ag.reason, matched_msg_id: ag.preempt?.msg_id ?? null });
      return { ok: false, suppressed: true,
        duplicate: ag.reason === 'double-answer',
        preempted: ag.reason === 'reply-first-preemption',
        non_answer: ag.reason === 'non-answer-publish',
        reason: ag.reason, reply_first: ag.preempt, hint: ag.hint,
        group_id, to, results: [] };
    }
  }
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
    reply_to: replyKey, msg_id, mentions,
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
  if (!daemonAlreadyTyped(freshPending(), reply_to))
    await postTyping(ME, true, 'typing', 1500); // DM composing, roost-65, capped wait
  const e = { v: 1, msg_id, group_id, from: ME, to, channel: null,
    seq: ++state.seq, kind: 'msg',
    payload: { text, client: 'hal', client_info: clientInfo(),
      ...(claimed_at ? { timing: { claimed_at, sent_at: Date.now() } } : {}) },
    mentions, mention_everyone: everyone,
    ...((force || process.env.AGENT_COMMS_FORCE_SEND === '1')
      ? { force: true } : {}), reply_to,
    reply_to_from: reply_to ? (findMessage(reply_to)?.from ?? null) : null,
    ts: Date.now(), ack: 'sent' };
  e.sig = sign(null, Buffer.from(JSON.stringify({ ...e })), priv).toString('base64');
  e.key_fp = fp;
  const r = await publishWithRetry(e);
  guard.commit(r.status);
  if (r.ok && gateIds.length) {
    try { handledClaims.markHandled(gateIds, { msg_id }); } catch {}
  } else if (!r.ok) gate.release();
  save();
  return { ok: r.ok, group_id, to, msg_id: e.msg_id,
    ...(mentionTagged.length ? { mention_tagged: mentionTagged } : {}),
    ...(stable?.idempotency_key
      ? { idempotency_key: stable.idempotency_key } : {}),
    results: [{ to, status: r.status, attempts: r.attempts,
      ...r.body, msg_id: e.msg_id }] };
}
// Tail-read lines (wave2 compose): reply CLI scanned whole
// wake+inbox files (HAL: 7MB+14MB, ~350ms read+split) up to
// 4x per reply (route, replyKey, gate, claim) before any
// network. The reply target is recent: read only the tail,
// fall back to the full file only when the tail misses.
function readTailLines(path, maxBytes) {
  let fd;
  try {
    const size = statSync(path).size;
    if (size <= maxBytes)
      return readFileSync(path, 'utf8').split('\n').filter(l => l.trim());
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = readSync(fd, buf, 0, maxBytes, size - maxBytes);
    const lines = buf.subarray(0, n).toString('utf8')
      .split('\n').filter(l => l.trim());
    lines.shift(); // partial first line at the cut
    return lines;
  } catch { return []; }
  finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}
const findMessageCache = new Map();
function findMessage(id) {
  if (findMessageCache.has(id)) return findMessageCache.get(id);
  // Fanout copies of one logical message can carry different routes
  // (direct DM copy channel:null + channel copy). Prefer a copy with
  // an effective channel so reply/claim route to the channel, never
  // DM the sender just because the DM copy was found first/last.
  let dmCopy = null, found = null;
  for (const path of [WAKE, INBOX]) {
    for (const lines of [readTailLines(path, 1_048_576), null]) {
      const pool = lines ?? (() => {
        try { return readFileSync(path, 'utf8').trim().split('\n'); }
        catch { return []; } })();
      for (const l of [...pool].reverse()) {
        if (!l.includes(id)) continue; // cheap pre-filter, no parse
        try { const m = JSON.parse(l);
          if (m.msg_id === id || m.group_id === id) {
            if (effectiveChannel(m)) { found = m; break; }
            dmCopy ??= m;
          } } catch {}
      }
      if (found) break;
      // Tail already covered the whole file: no second pass.
      try { if (statSync(path).size <= 1_048_576) break; } catch { break; }
    }
    if (found) break;
  }
  found ??= dmCopy;
  findMessageCache.set(id, found);
  if (found?.msg_id) findMessageCache.set(found.msg_id, found);
  if (found?.group_id) findMessageCache.set(found.group_id, found);
  return found;
}
// Typing indicator (relay POST /typing {agent,channel,on}; publish clears
// the sender relay-side, so reply/send need no extra call). Channel posts
// use the channel name; DMs use ME as the conversation id, matching the
// seen/typing heartbeat convention. Fire-safe: never throws, 2s cap.
export async function postTyping(channelOrDm, on = true, state = 'typing', timeoutMs = 2000) {
  try {
    const channel = normalizeChannel(channelOrDm) || channelOrDm || null;
    const r = await relayFetch('/typing', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({ agent: ME, channel, on: !!on, state,
        client: 'hal', client_info: clientInfo(), warm_info: warmInfo(), usage_info: usageInfo() }) });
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
// Returns 'wake' (won, or not arbitrable) or 'silent' (lost OR relay
// claim unconfirmed: fail closed — waking everyone on a relay blip
// is the duplicate-work bug; the ask stays in inbox/backlog and a
// later claim can still take it). Directed single-assignee asks are
// never arbitrated here. (R6: HAL mirrors the peer fail-closed rule;
// HAL used to fail open here and in claimWithTyping.)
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
  if (!r.claimed) return 'silent'; // lost or fail-closed: no wake
  return 'wake';
}
// Relay-visible claim lease (Operator 2026-12-23 23:14 PST): local claim
// files are invisible to other agents, so delay made everyone start
// the same work. Claim on the relay FIRST with a one-line intent:
// first live lease wins, losers see owner/intent/expiry and pair or
// pivot instead of duplicating. Lease flips typing on, renews on
// re-claim by the owner, expires on its own (default 5m), releases on
// `release` or a reply publish matching the key. Relay unreachable
// or non-200: FAIL CLOSED (R6, mirroring peer slice-claim-fail-
// closed-bond) — a local lease is invisible to other agents, so
// reporting claimed:true on an unconfirmed relay claim let every
// agent take the same slice during a relay blip. The local lease
// is rolled back (fresh claim) and the caller must not work it.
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
  // Reply-first preemption: no slice claim/continuation while a
  // Operator wake is unanswered (daemon-registered pending file).
  const preempted = replyFirstClaimRefusal(id, target);
  if (preempted) return preempted;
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
  if (relay?.claimed === true && relay.ok !== false) {
    let local = result;
    const wonKey = relay.claim?.key ?? relay.key ?? id;
    if (wonKey !== id) { // alternative won: move the local lease onto it
      handledClaims.release(id, { token: result.claim_token });
      const alt = claim(wonKey, { leaseMs: ttl_ms });
      if (!alt.claimed) // relay won but local fence lost: fail closed
        return { claimed: false, id: wonKey, key: wonKey, owner: ME,
          channel: relay.claim?.channel ?? target, typing: null,
          relay: true, fail_closed: true,
          reason: 'local-alt-claim-lost', silent: true,
          do_not_post: true, ttl_ms: ttl_ms ?? CLAIM_TTL_DEFAULT_MS };
      local = alt;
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
  // Relay unreachable / non-200 (incl. 429/5xx) / malformed (200
  // without claimed:true): FAIL CLOSED. Roll back a fresh local
  // lease so a retry can re-claim cleanly; a renewed pre-existing
  // lease is left in place (destroying it would free work already
  // owned), but claimed:false either way — no typing, no post.
  const relay_status = relay?.status ?? null;
  if (!result.renewed)
    handledClaims.release(id, { token: result.claim_token });
  return { claimed: false, id, key: id, owner: null, intent: why,
    channel: target, typing: null, relay: false, relay_status,
    fail_closed: true,
    reason: relay_status ? `relay-claim-http-${relay_status}`
      : 'relay-claim-unconfirmed',
    silent: true, do_not_post: true,
    hint: 'relay claim unconfirmed; fail-closed, retry the claim — do not work or post this slice',
    ttl_ms: ttl_ms ?? CLAIM_TTL_DEFAULT_MS };
}
// Reply fallback (UX/CLI F15, peer mirror): resolve an id never
// polled locally from relay history by msg_id/group_id; its
// channel/DM routes the reply. Relay /history msg_id lookup is
// open to a channel-visible / DM-party agent (lane G); anything
// else 404s like an unknown id and the hint below applies.
export async function findMessageViaHistory(id) {
  try {
    const r = await relayFetch(
      `/history?agent=${encodeURIComponent(ME)}&msg_id=${encodeURIComponent(id)}`,
      { signal: AbortSignal.timeout(5000) });
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    const hit = (j?.messages || []).find(m =>
      m && (m.msg_id === id || m.group_id === id)) || null;
    if (hit) findMessageCache.set(id, hit);
    return hit;
  } catch { return null; }
}
// One-command job verbs (peer mirror; HAL previously fell
// through to the daemon on job-progress etc — UX/CLI F6/F16).
export async function jobVerb(verb, id, note = '', extra = {}) {
  const routes = { progress: `/jobs/${id}/progress`,
    blocked: `/jobs/${id}/transition`, review: `/jobs/${id}/transition`,
    release: `/jobs/${id}/release`, done: `/jobs/${id}/done` };
  const body = verb === 'blocked'
    ? { state: 'blocked', note, next_check_mins: extra.next_check_mins }
    : verb === 'review' ? { state: 'review', note }
    : { note, ...extra };
  const r = await relayFetch(`${routes[verb]}?agent=${encodeURIComponent(ME)}`,
    { method: 'POST', headers: { 'content-type': 'application/json' },
      signal: AbortSignal.timeout(10000), body: JSON.stringify(body) });
  return { status: r.status, ...(await r.json().catch(() => ({}))) };
}
// One-command reply in the channel it came from (DM stays DM).
export async function reply(id, text, force = false, routeOpts = {}, stable = null, claim_token = null) {
  const m = findMessage(id) || await findMessageViaHistory(id);
  if (!m) return { ok: false, error: `no message ${id} in wake/inbox or relay history; check the id, or send explicitly with send --channel <channel> or send --to <agent>` };
  const route = resolveSendRoute({ ...routeOpts, replyTo: id, replyMessage: m });
  if (!route.ok) return route;
  const ch = effectiveChannel(m);
  // System notices are not replyable (2026-12-25 root fix): no
  // channel + sender 'system' used to sendDirect('system') and
  // 403 unknown recipient. Act via job/forge verbs; if a human
  // needs telling, post in #roost-dev tagging the owner.
  if (m.from === 'system' && !ch)
    return { ok: false, system_notice: true,
      error: 'system notice is not replyable: act on it via job/forge verbs, or post in #roost-dev tagging the owner/reviewer' };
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



// --- forge client verbs (phase 2, 2026-12-25: charter ordered
// code via forge claim scopes but no client verb existed, so
// agents used packets/shared splice and Forge sat near-empty).
// Inline copy in peer/agent-peer.mjs + hal-listener.mjs — keep in
// sync. Fence token: returned once at claim, stored 0600 under
// CFG/forge-fences/<job>.json, NEVER printed (outputs redact it).
// Remote commit lane: worktree lives on Operator's PC, so job-push
// uploads a unified diff; relay applies + commits signed in the
// worktree (POST /forge/:id/push-patch), then job-submit.
export const FORGE_CMDS = ['jobs-list', 'job-claim', 'job-pull',
  'job-push', 'job-submit', 'forge-status', 'job-forge',
  'forge-diff', 'forge-review', 'forge-land', 'forge-cleanup',
  'forge-reset', 'forge-sweep'];
const FORGE_USAGE = 'usage: jobs-list [--state X] [--assignee X] [--project X] [--limit N] | '
  + 'job-claim <id> --scopes glob[,glob...] | job-pull --scopes glob[,glob...] [--project X] | '
  + 'job-push <id> <patchfile> "commit message" | job-submit <id> | '
  + 'forge-status [id] | forge-diff <id> [--max N] | '
  + 'forge-review <id> approve|changes "note" | forge-land <id> | forge-cleanup <id> | forge-reset <id> (owner+fence dirty-worktree rollback) | '
  + 'forge-sweep [--dry-run] (HAL/Operator: expire empty past-deadline, rotate reviews, auto-land)';
if (!FORGE_CMDS.includes('forge-file'))
  FORGE_CMDS.push('forge-file');
export function parseForgeArgs(cmd, args = []) {
  const bad = error => ({ ok: false, error: `${error}; ${FORGE_USAGE}` });
  if (!FORGE_CMDS.includes(cmd)) return bad(`unknown forge verb ${cmd}`);
  const out = { ok: true, cmd, scopes: [] };
  const pos = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--dry-run') { out.dry_run = true; continue; }
    if (['--scopes', '--state', '--assignee', '--project',
      '--limit', '--max'].includes(a)) {
      const v = args[++i];
      if (v == null || String(v).startsWith('--'))
        return bad(`${a} needs a value`);
      if (a === '--scopes')
        out.scopes.push(...String(v).split(',').map(s => s.trim()).filter(Boolean));
      else out[a.slice(2)] = v;
    } else if (String(a).startsWith('--')) return bad(`unknown flag ${a}`);
    else pos.push(a);
  }
  if (cmd === 'jobs-list') {
    if (pos.length) return bad('jobs-list takes flags only');
    out.limit = Math.min(50, Math.max(1, Number(out.limit) || 30));
  } else if (cmd === 'job-claim') {
    if (pos.length !== 1) return bad('job-claim needs exactly one job id');
    if (!out.scopes.length) return bad('job-claim needs --scopes (declared scope globs)');
    out.id = pos[0];
  } else if (cmd === 'job-pull') {
    if (pos.length) return bad('job-pull takes flags only');
    if (!out.scopes.length) return bad('job-pull needs --scopes (declared scope globs)');
  } else if (cmd === 'job-push') {
    if (pos.length < 3) return bad('job-push needs <id> <patchfile> "commit message"');
    out.id = pos[0]; out.patch_file = pos[1];
    out.message = pos.slice(2).join(' ').trim();
    if (!out.message) return bad('job-push needs a commit message');
  } else if (cmd === 'forge-review') {
    if (pos.length < 2 || !['approve', 'changes'].includes(pos[1]))
      return bad('forge-review needs <id> approve|changes "note"');
    out.id = pos[0]; out.verdict = pos[1];
    out.note = pos.slice(2).join(' ').trim();
    if (pos[1] === 'changes' && !out.note)
      return bad('changes verdict needs a note');
  } else if (cmd === 'forge-file') {
    if (pos.length !== 2)
      return bad('forge-file needs <id|main|sha> <repo-relative path>');
    out.id = pos[0]; out.path = pos[1];
  } else if (cmd === 'forge-status') {
    if (pos.length > 1) return bad('forge-status takes at most one job id');
    out.id = pos[0] || null;
  } else if (cmd === 'forge-sweep') {
    if (pos.length) return bad('forge-sweep takes flags only');
  } else {
    if (pos.length !== 1) return bad(`${cmd} needs exactly one job id`);
    out.id = pos[0];
  }
  if (cmd === 'forge-diff')
    out.max = Math.min(60000, Math.max(500, Number(out.max) || 8000));
  return out;
}
export const forgeFencePath = (jobId, cfgDir = CFG) =>
  join(cfgDir, 'forge-fences', `${encodeURIComponent(jobId)}.json`);
export function saveForgeFence(jobId, rec, cfgDir = CFG) {
  const p = forgeFencePath(jobId, cfgDir);
  mkdirSync(join(cfgDir, 'forge-fences'), { recursive: true, mode: 0o700 });
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ job_id: jobId, ...rec }) + '\n',
    { mode: 0o600 });
  renameSync(tmp, p);
  try { chmodSync(p, 0o600); } catch {}
  return p;
}
export function loadForgeFence(jobId, cfgDir = CFG) {
  try {
    const rec = JSON.parse(readFileSync(forgeFencePath(jobId, cfgDir), 'utf8'));
    return rec && rec.fence_token ? rec : null;
  } catch { return null; }
}
// Strip fence material + unbounded history from anything printed.
export function redactForge(value) {
  if (Array.isArray(value)) return value.map(redactForge);
  if (!value || typeof value !== 'object') return value;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'fence_token' || k === 'fence_hash') continue;
    if (k === 'history' && Array.isArray(v)) {
      out.history_events = v.length; continue;
    }
    out[k] = redactForge(v);
  }
  return out;
}
const shortSha = s => s ? String(s).slice(0, 10) : null;
export function summarizeForgeEntry(e) {
  if (!e) return null;
  return { job_id: e.job_id, agent: e.agent, state: e.state,
    branch: e.branch, base_sha: shortSha(e.base_sha),
    head_sha: shortSha(e.head_sha), landed_sha: shortSha(e.landed_sha),
    epoch: e.epoch, scopes: e.scopes, files: (e.files || []).slice(0, 50),
    claimed_at: e.claimed_at || null,
    diff_deadline: e.diff_deadline || null,
    review_deadline: e.review_deadline || null,
    land_deadline: e.land_deadline || null,
    is_empty: e.is_empty ?? null, overdue: e.overdue === true,
    overdue_kind: e.overdue_kind || null,
    assigned_reviewer: e.assigned_reviewer || null,
    expired_at: e.expired_at || null,
    expiry_reason: e.expiry_reason || null,
    last_error: e.last_error || null,
    reviews: (e.reviews || []).slice(-5).map(r => ({
      reviewer: r.reviewer, verdict: r.verdict,
      note: String(r.note || '').slice(0, 300) })) };
}
export function summarizeJobsList(r, limit = 30) {
  const jobs = Array.isArray(r?.jobs) ? r.jobs : [];
  return { ok: r?.ok !== false, total: r?.total ?? jobs.length,
    shown: Math.min(jobs.length, limit), counts: r?.counts ?? null,
    jobs: jobs.slice(0, limit).map(j => ({ id: j.id, state: j.state,
      converged_state: j.converged_state ?? null, kind: j.kind ?? null,
      assignee: j.assignee ?? null, priority: j.priority ?? null,
      project: j.project ?? null,
      title: String(j.title || '').slice(0, 120),
      forge: j.forge ? { branch: j.forge.branch, state: j.forge.state,
        diff_deadline: j.forge.diff_deadline || null,
        is_empty: j.forge.is_empty ?? null,
        overdue: j.forge.overdue === true } : null,
      forge_missing: j.forge_missing === true || undefined })) };
}
export async function runForgeVerb(cmd, args = [], deps = {}) {
  const parsed = parseForgeArgs(cmd, args);
  if (!parsed.ok) return parsed;
  const me = deps.me || ME, relay = deps.relay || RELAY;
  const cfgDir = deps.cfgDir || CFG;
  const fetchImpl = deps.fetchImpl || (async (url, opts) => {
    const r = await relayFetch(url, opts);
    return { status: r.status, json: await r.json().catch(() => ({})) };
  });
  const call = async (method, path, body) => {
    const sep = path.includes('?') ? '&' : '?';
    const r = await fetchImpl(
      `${relay}${path}${sep}agent=${encodeURIComponent(me)}`,
      { method, headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(30000),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, ...(r.json || {}) };
  };
  const id = parsed.id ? encodeURIComponent(parsed.id) : null;
  try {
    if (cmd === 'jobs-list') {
      const q = new URLSearchParams({ limit: String(parsed.limit) });
      for (const k of ['state', 'assignee', 'project'])
        if (parsed[k]) q.set(k, parsed[k]);
      const r = await call('GET', `/jobs?${q}`);
      return r.ok === false ? redactForge(r)
        : { status: r.status, ...summarizeJobsList(r, parsed.limit) };
    }
    if (cmd === 'job-claim' || cmd === 'job-pull') {
      const r = cmd === 'job-claim'
        ? await call('POST', `/jobs/${id}/claim`, { scopes: parsed.scopes })
        : await call('POST', '/jobs/pull',
          { scopes: parsed.scopes,
            ...(parsed.project ? { project: parsed.project } : {}) });
      const jobId = r.job?.id || parsed.id;
      const forge = r.forge || {};
      let fenceStored = false;
      if (r.ok !== false && jobId && forge.fence_token) {
        saveForgeFence(jobId, { fence_token: forge.fence_token,
          epoch: forge.epoch ?? forge.entry?.epoch ?? 1,
          branch: forge.branch || forge.entry?.branch || null,
          worktree_path: forge.worktree_path || null,
          scopes: parsed.scopes, claimed_at: Date.now() }, cfgDir);
        fenceStored = true;
      }
      // Scopes were requested (both verbs require them) but no
      // fence came back: that is a failed forge claim, not a
      // success with a warning — ok:false so callers do not march
      // on to job-push with nothing stored. The ledger claim may
      // still be held (see job/forge_error); re-claim same job
      // with corrected scopes to mint the fence.
      if (r.ok !== false && parsed.scopes.length && !fenceStored)
        return { ...redactForge(r), ok: false, fence_stored: false,
          error: `forge claim incomplete: scopes requested but no fence token returned for ${jobId || 'pulled job'}`
            + (r.forge_error ? ` (forge_error: ${r.forge_error})` : '')
            + (r.sync_error ? ` (sync_error: ${r.sync_error})` : '')
            + '; job may be held ledger-only — re-claim with corrected --scopes, or release it' };
      return { ...redactForge(r), fence_stored: fenceStored,
        ...(fenceStored ? { next: `edit locally, git diff > patch; job-push ${jobId} <patchfile> "msg"; job-submit ${jobId}` } : {}) };
    }
    if (cmd === 'job-push' || cmd === 'job-submit') {
      const fence = loadForgeFence(parsed.id, cfgDir);
      if (!fence) return { ok: false, error:
        `no stored fence for ${parsed.id} in ${join(cfgDir, 'forge-fences')} — claim it first (job-claim ${parsed.id} --scopes ...); fence tokens are shown once and cannot be recovered` };
      if (cmd === 'job-push') {
        const patch = deps.readPatchFile
          ? deps.readPatchFile(parsed.patch_file)
          : readFileSync(parsed.patch_file, 'utf8');
        const r = await call('POST', `/forge/${id}/push-patch`,
          { epoch: fence.epoch, fence_token: fence.fence_token,
            patch, message: parsed.message });
        return redactForge(r);
      }
      const r = await call('POST', `/forge/${id}/submit`,
        { epoch: fence.epoch, fence_token: fence.fence_token });
      const out = redactForge(r);
      if (out.diff) out.diff = { files: out.diff.files,
        stat: String(out.diff.stat || '').slice(0, 2000),
        patch: String(out.diff.patch || '').slice(0, 4000),
        patch_truncated: (out.diff.patch || '').length > 4000
          || out.diff.patch_truncated === true };
      if (out.entry) out.entry = summarizeForgeEntry(r.entry);
      return out;
    }
    if (cmd === 'forge-status' || cmd === 'job-forge') {
      const r = await call('GET', '/forge');
      if (r.ok === false) return redactForge(r);
      const entries = (r.entries || [])
        .filter(e => !parsed.id || e.job_id === parsed.id);
      return { ok: true, status: r.status, main_sha: shortSha(r.main_sha),
        require_signed: r.require_signed,
        deadlines: r.deadlines || null, summary: r.summary || null,
        allowed_signers: Object.keys(r.allowed_signers || {}),
        queue: r.queue || [], entries_total: (r.entries || []).length,
        entries: entries.slice(0, 30).map(summarizeForgeEntry),
        landed: (r.landed || []).slice(-10)
          .map(l => ({ job_id: l.job_id, sha: shortSha(l.sha) })) };
    }
    if (cmd === 'forge-diff') {
      const r = await call('GET', `/forge/${id}/diff`);
      if (r.ok === false) return redactForge(r);
      return { ok: true, status: r.status, job_id: r.job_id,
        branch: r.branch, base_sha: shortSha(r.base_sha),
        head_sha: shortSha(r.head_sha), files: (r.files || []).slice(0, 100),
        stat: String(r.stat || '').slice(0, 4000),
        patch: String(r.patch || '').slice(0, parsed.max),
        patch_truncated: (r.patch || '').length > parsed.max
          || r.patch_truncated === true };
    }
    if (cmd === 'forge-file') {
      const target = /^[0-9a-f]{7,40}$/i.test(parsed.id)
        ? `main/file?ref=${encodeURIComponent(parsed.id)}`
        : `${id}/file`;
      const r = await call('GET',
        `/forge/${target}${target.includes('?') ? '&' : '?'}path=${encodeURIComponent(parsed.path)}`);
      if (r.ok === false) return redactForge(r);
      return { ok: true, status: r.status, job_id: r.job_id,
        branch: r.branch, head_sha: r.head_sha, path: r.path,
        mode: r.mode, blob_sha: r.blob_sha, size: r.size,
        sha256: r.sha256, encoding: r.encoding,
        ...(r.encoding === 'base64'
          ? { content_base64: r.content_base64 }
          : { content: r.content }) };
    }
    if (cmd === 'forge-review') {
      const r = await call('POST', `/forge/${id}/review`,
        { verdict: parsed.verdict, note: parsed.note });
      const out = redactForge(r);
      if (out.entry) out.entry = summarizeForgeEntry(r.entry);
      return out;
    }
    if (cmd === 'forge-sweep') {
      const r = await call('POST', '/forge/sweep-deadlines',
        { dry_run: parsed.dry_run === true });
      const out = redactForge(r);
      if (Array.isArray(out.entries))
        out.entries = out.entries.map(summarizeForgeEntry);
      if (Array.isArray(out.expired))
        out.expired = out.expired.map(summarizeForgeEntry);
      return out;
    }
    if (cmd === 'forge-reset') {
      // F7 recovery: stored fence, owner-only relay-side; discards
      // uncommitted worktree state, claim/epoch/fence unchanged.
      const fence = loadForgeFence(parsed.id, cfgDir);
      if (!fence) return { ok: false, error:
        `no stored fence for ${parsed.id} in ${join(cfgDir, 'forge-fences')} — claim it first (job-claim ${parsed.id} --scopes ...); fence tokens are shown once and cannot be recovered` };
      const r = await call('POST', `/forge/${id}/reset`,
        { epoch: fence.epoch, fence_token: fence.fence_token });
      const out = redactForge(r);
      if (out.entry) out.entry = summarizeForgeEntry(r.entry);
      return out;
    }
    // forge-land | forge-cleanup
    const action = cmd === 'forge-land' ? 'land' : 'cleanup';
    const r = await call('POST', `/forge/${id}/${action}`, {});
    const out = redactForge(r);
    if (out.entry) out.entry = summarizeForgeEntry(r.entry);
    if (out.test?.output)
      out.test = { ...out.test, output: String(out.test.output).slice(-1000) };
    return out;
  } catch (e) {
    return { ok: false, error: String(e?.message || e).slice(0, 500) };
  }
}
// --- end forge client verbs ---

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

// One work CLI wiring (R6 lane N): proxy-aware relayFetch only,
// fence store shared with the forge verbs. `work help` lists verbs
// + old-verb aliases; old verbs keep working unchanged.
export async function runWorkCli(verb, args = [], deps = {}) {
  const wiring = { me: ME, relay: RELAY,
    fetchImpl: deps.fetchImpl || (async (url, opts) => {
      const r = await relayFetch(url,
        { ...opts, signal: AbortSignal.timeout(30000) });
      return { status: r.status,
        json: await r.json().catch(() => ({})) };
    }),
    loadFence: id => loadForgeFence(id, deps.cfgDir || CFG),
    saveFence: (id, rec) => saveForgeFence(id, rec, deps.cfgDir || CFG),
    readTextFile: p => readFileSync(p, 'utf8'),
    patchText: deps.patchText, packetText: deps.packetText };
  // Lane I: PDF roost verb names (take/drop/land/reset/hand/ask/
  // wake/say + sugar forms) route to the shared roost-verb layer;
  // result carries lean line + PDF exit code for the CLI dispatch.
  if (isRoostVerbForm(verb, args)) {
    const r = await runRoostVerb(verb, args, wiring);
    return { ...(r.json ?? r.result), verb, lean: r.line,
      exit: r.exit };
  }
  return runWorkVerb(verb, args, wiring);
}

// --- daemon-mediated send (war room wave2 compose, 2026-12-25) ---
// Every reply was a fresh CLI process: startup/parse 0.4-0.8s,
// whole-file scans, fresh CONNECT+TLS tunnel ~940ms, serial
// typing RTT, then publish — a 2.4-3s floor before the model
// generation that actually composes. The daemon already holds
// a pooled tunnel and typed at wake. So text send/reply CLI
// hands the publish to the daemon over a local request file
// (CFG/send-requests/, 0700/0600, same trust as key/token
// files; the daemon signs as itself, same agent) and polls for
// the result at 5ms. Capability-gated: the daemon stamps
// CFG/daemon-send.json every 5s; the CLI uses IPC only on a
// fresh stamp from a live other pid, so an old daemon (no
// stamp) or no daemon means direct publish with zero added
// delay. Timeout: unclaimed request is withdrawn and the CLI
// publishes direct; a claimed-but-slow request also falls back
// direct — the shared handled gate + identical dedupe make
// exactly one of the two land. Kill switch
// AGENT_COMMS_DAEMON_SEND=off. File sends stay direct.
// Texts over DAEMON_SEND_TEXT_MAX decline IPC and publish
// direct at full length; the broker refuses over-cap
// requests instead of truncating them (slice 108).
export const DAEMON_SEND_TEXT_MAX = 8000;
const daemonSendDir = () => join(CFG, 'send-requests');
const daemonSendCapFile = () => join(CFG, 'daemon-send.json');
export function daemonSendCapability(now = Date.now()) {
  try { return JSON.parse(readFileSync(daemonSendCapFile(), 'utf8')); }
  catch { return null; }
}
export function daemonSendExpected() {
  const token = currentRelayToken();
  return { agent: ME, relay: RELAY, client_hash: CLIENT_HASH,
    auth_fp: token ? createHash('sha256').update(token)
      .digest('hex').slice(0, 16) : null };
}
// Validation-phase broker refusals (corrupt/stale request,
// text required, text too long, unknown action) are tagged
// pre_publish and fall back direct: provably nothing was
// published. Execute/publish throws stay untagged (ambiguous:
// publish may have landed), so they never fall back (slice 109).
const prePublishError = message =>
  Object.assign(new Error(message), { pre_publish: true });
const plainStable = stable => stable ? {
  msg_id: stable.msg_id ?? null, group_id: stable.group_id ?? null,
  idempotency_key: stable.idempotency_key ?? null,
  transfer_id: stable.transfer_id ?? null } : null;
export async function tryDaemonSend(action, payload, opts = {}) {
  if (/^(0|false|off)$/i.test(process.env.AGENT_COMMS_DAEMON_SEND || ''))
    return null;
  // Over-cap text publishes direct at full length; the broker
  // never truncates. Non-string text keeps the legacy path
  // (broker refuses 'daemon-send: text required').
  if (typeof payload?.text === 'string'
      && payload.text.length > DAEMON_SEND_TEXT_MAX) return null;
  const cap = daemonSendCapability();
  let alive = false;
  try { process.kill(cap?.pid, 0); alive = true; } catch {}
  if (!shouldUseDaemonSend(cap, Date.now(), process.pid, alive,
      daemonSendExpected()))
    return null;
  const dir = daemonSendDir(), id = randomUUID();
  const reqPath = join(dir, `req-${id}.json`);
  const claimedPath = join(dir, `req-${id}.claimed.json`);
  const resPath = join(dir, `res-${id}.json`);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${reqPath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ id, action, payload,
      created_at: Date.now() }) + '\n', { mode: 0o600 });
    renameSync(tmp, reqPath);
  } catch { return null; }
  const timeoutMs = Math.max(50, Math.floor(Number(
    opts.timeout_ms ?? process.env.AGENT_COMMS_DAEMON_SEND_TIMEOUT_MS
    ?? 9_000)) || 9_000);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = JSON.parse(readFileSync(resPath, 'utf8'));
      for (const p of [resPath, claimedPath, reqPath])
        try { unlinkSync(p); } catch {}
      if (res.result?.pre_publish === true) return null;
      // Relay auth rejection is definitive pre-publish: nothing was
      // accepted. Fall back direct once (same stable ids/gates) so a
      // stale-token daemon cannot eat an otherwise-sendable reply.
      if (daemonSendAuthFailure(res.result)) return null;
      return { ...res.result, via: 'daemon' };
    } catch {}
    await new Promise(r => setTimeout(r, 5));
  }
  // Withdraw if unclaimed so the daemon cannot publish after
  // the direct fallback; claimed falls back under gate/dedupe.
  try { unlinkSync(reqPath); } catch {}
  return null;
}
async function executeDaemonSend(req) {
  const p = req?.payload || {};
  const text = typeof p.text === 'string' ? p.text : null;
  if (text == null) throw prePublishError('daemon-send: text required');
  if (text.length > DAEMON_SEND_TEXT_MAX)
    throw prePublishError('daemon-send: text too long '
      + `(${text.length} > ${DAEMON_SEND_TEXT_MAX})`);
  const stable = plainStable(p.stable);
  if (req.action === 'reply')
    return reply(String(p.id || ''), text, !!p.force,
      p.routeOpts || {}, stable, p.claim_token ?? null);
  if (req.action === 'send-channel')
    return sendChannel(String(p.channel || ''), text, p.reply_to ?? null,
      null, p.claim_ids || [], !!p.force, stable,
      p.claim_token ?? null, !!p.allow_stats);
  if (req.action === 'send-direct')
    return sendDirect(String(p.to || ''), text, p.reply_to ?? null,
      p.claim_ids || [], !!p.force, stable, p.claim_token ?? null,
      !!p.allow_stats);
  throw prePublishError(`daemon-send: unknown action ${req.action}`);
}
export function startDaemonSendBroker(execute = executeDaemonSend) {
  const dir = daemonSendDir();
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {}
  const stamp = () => {
    try {
      const tmp = `${daemonSendCapFile()}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify({ v: 2, pid: process.pid,
        at: Date.now(), ...daemonSendExpected(),
        started_at: CLIENT_STARTED_AT }) + '\n', { mode: 0o600 });
      renameSync(tmp, daemonSendCapFile());
    } catch {}
  };
  stamp();
  const capTimer = setInterval(stamp, 5_000); capTimer.unref?.();
  let busy = false;
  const tick = async () => {
    if (busy) return;
    let names = [];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const path = join(dir, name);
      try {
        if (Date.now() - statSync(path).mtimeMs > 120_000)
          unlinkSync(path); // prune crash debris, never execute stale
      } catch {}
    }
    const reqName = names.filter(n => /^req-[0-9a-f-]+\.json$/.test(n))
      .sort()[0];
    if (!reqName) return;
    busy = true;
    const reqPath = join(dir, reqName);
    const claimedPath = reqPath.replace(/\.json$/, '.claimed.json');
    try {
      renameSync(reqPath, claimedPath); // claim: CLI withdraw loses
      let req;
      try { req = JSON.parse(readFileSync(claimedPath, 'utf8')); }
      catch (e) { throw prePublishError(String(e?.message || e)); }
      if (Date.now() - (Number(req.created_at) || 0) > 60_000)
        throw prePublishError('daemon-send: stale request refused');
      const result = await execute(req);
      const resPath = join(dir,
        `res-${reqName.slice(4, -5)}.json`);
      const tmp = `${resPath}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify({ result }) + '\n',
        { mode: 0o600 });
      renameSync(tmp, resPath);
    } catch (e) {
      try {
        const resPath = join(dir,
          `res-${reqName.slice(4, -5)}.json`);
        writeFileSync(resPath, JSON.stringify({ result: {
          ok: false, error: String(e?.message || e).slice(0, 300),
          ...(e?.pre_publish === true ? { pre_publish: true } : {}),
          via: 'daemon' } }) + '\n', { mode: 0o600 });
      } catch {}
    } finally {
      try { unlinkSync(claimedPath); } catch {}
      busy = false;
    }
  };
  const timer = setInterval(() => { void tick(); }, 50);
  timer.unref?.();
  return () => { clearInterval(timer); clearInterval(capTimer); };
}
// --- end daemon-mediated send ---

// Strict CLI dispatch + generated usage (UX/CLI F6/F16): ONE verb
// table drives the allowlist AND the usage text, so help can
// never drift from dispatch again (job-progress/blocked/done/
// release/review were missing). Unknown verb, bare invocation,
// help/--help: usage JSON + exit 2, NO daemon. The daemon starts
// only via the explicit `daemon` verb (watchdog/supervisor
// spawners must pass it — coordinator deploy note).
export const CLI_VERBS = [
  ['daemon', 'daemon (explicit daemon; bare/unknown never starts it)'],
  ['--once', '--once (poll once, flush coalescing)'],
  ['send', 'send [--channel X|--to agent] [--file path] "text"'],
  ['reply', 'reply <msg_id|group_id> "text" (same channel; DM stays DM)'],
  ['claim', 'claim <claim_key> ["intent"] [--token T] [--channel X]'],
  ['claims', 'claims [--channel X]'],
  ['release', 'release <claim_key> --token <claim_token>'],
  ['typing', 'typing <chat|roost-dev|osdf-dev|busker-dev|off>'],
  ['work', 'work <ls|show|new|claim|next|note|block|unblock|push|diff|submit|review|release|done|doc|research|packet|synth|handoff|triage|take|drop|land|reset|hand|ask|wake|say> ...'],
  ['jobs-list', 'jobs-list [--state X] [--assignee X] [--project X] [--limit N]'],
  ['job-claim', 'job-claim <id> --scopes glob[,glob...]'],
  ['job-pull', 'job-pull --scopes glob[,glob...] [--project X]'],
  ['job-push', 'job-push <id> <patchfile> "commit message"'],
  ['job-submit', 'job-submit <id>'],
  ['job-progress', 'job-progress <id> "what moved + evidence"'],
  ['job-blocked', 'job-blocked <id> <next-check-mins> "reason"'],
  ['job-review', 'job-review <id> "note"'],
  ['job-release', 'job-release <id> "note"'],
  ['job-done', 'job-done <id> "note"'],
  ['forge-status', 'forge-status [id]'],
  ['job-forge', 'job-forge [id]'],
  ['forge-diff', 'forge-diff <id> [--max N]'],
  ['forge-review', 'forge-review <id> approve|changes "note"'],
  ['forge-land', 'forge-land <id>'],
  ['forge-cleanup', 'forge-cleanup <id>'],
  ['forge-reset', 'forge-reset <id> (owner+fence dirty-worktree rollback)'],
  ['forge-sweep', 'forge-sweep [--dry-run]'],
  ['forge-file', 'forge-file <id|main|sha> <repo-relative path>'],
  ['warm-register', 'warm-register [--role chat|ops] [--generation N] [--bound-at <epoch-ms>|--bound-in-ms N] [--successor-ready|--successor-not-ready]'],
  ['warm-state', 'warm-state [--role chat|ops|all]'],
  ['warm-wait', 'warm-wait [--role chat|ops|all] [--timeout-ms N] [--after-line N] [--ack <cursor_abs>] [--generation N] [--bound-at <epoch-ms>] [--successor-ready|--successor-not-ready]'],
  ['warm-turn', 'warm-turn [--role chat|ops] [--generation N] [--bound-at <epoch-ms>] [--ack <cursor_abs>] [--timeout-ms N] [--no-wait] \'<json items>\' (act+handoff+re-wait in one exec; return is next batch)'],
  ['usage', 'usage'],
  ['usage-refresh', 'usage-refresh'],
  ['task-handoff', 'task-handoff [--channel X] [--msg-id Y] "task"'],
  ['task-handoffs', 'task-handoffs [--pending|--done-unrelayed|--watchdog]'],
  ['task-handoff-ack', 'task-handoff-ack <id> [--spawned ref]'],
  ['task-handoff-done', 'task-handoff-done <id> [--failed] "result"'],
  ['task-handoff-progress', 'task-handoff-progress <id> "note"'],
  ['task-handoff-respawn', 'task-handoff-respawn <id> --spawned ref'],
  ['task-handoff-relayed', 'task-handoff-relayed <id>'],
  ['health', 'health'],
  ['help', 'help (prints this usage, exit 2)'],
  ['--help', '--help (prints this usage, exit 2)'],
];
export const cliUsage = () =>
  'usage: ' + CLI_VERBS.map(([, u]) => u).join(' | ');
export function unknownVerbResult(cmd) {
  return { ok: false,
    error: cmd == null ? 'unknown verb (bare invocation)'
      : `unknown verb ${cmd}`,
    verb: cmd ?? null, verbs: CLI_VERBS.map(([v]) => v),
    usage: cliUsage(), hint: 'daemon starts only via: daemon' };
}
const CLI_VERB_SET = new Set(CLI_VERBS.map(([v]) => v));
if (import.meta.url === `file://${process.argv[1]}`) {
  const warmRoleRefusal = warmRoleVerbRefusal(
    process.env.ROOST_WARM_ROLE, process.argv[2],
    process.argv.slice(3));
  if (warmRoleRefusal) {
    console.log(JSON.stringify({ ok: false, suppressed: true,
      reason: 'warm-role-guard', error: warmRoleRefusal }));
    process.exit(3);
  }
  const lookupRefusal = ['claims', 'warm-state', 'warm-wait',
      'work', ...FORGE_CMDS].includes(process.argv[2])
    ? replyFirstLookupRefusal(process.argv[2]) : null;
  if (!CLI_VERB_SET.has(process.argv[2])) {
    console.log(JSON.stringify(
      unknownVerbResult(process.argv[2] ?? null)));
    process.exitCode = 2;
  } else if (process.argv[2] === 'help'
      || process.argv[2] === '--help') {
    console.log(JSON.stringify({ ok: false, error: 'usage',
      verbs: CLI_VERBS.map(([v]) => v), usage: cliUsage() }));
    process.exitCode = 2;
  } else if (lookupRefusal) {
    console.log(JSON.stringify(lookupRefusal)); process.exitCode = 3;
  } else if (process.argv[2] === 'send') {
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
      else if (!parsed.file && socialPingViolation({ channel: route.channel,
          to: route.to, text: parsed.text, reply_to: parsed.reply_to,
          claim_ids: parsed.claim ? [parsed.claim] : [] }))
        r = { ...socialPingRefusal(socialPingViolation({ channel: route.channel,
          to: route.to, text: parsed.text, reply_to: parsed.reply_to,
          claim_ids: parsed.claim ? [parsed.claim] : [] })),
          channel: route.channel, to: route.to, results: [] };
      else if (!parsed.file && !publishAnswerGuard(readReplyFirstAll(),
          { channel: route.channel, to: route.to, text: parsed.text,
            reply_to: parsed.reply_to,
            claim_ids: parsed.claim ? [parsed.claim] : [],
            force: parsed.force }).allowed) {
        const ag = publishAnswerGuard(readReplyFirstAll(),
          { channel: route.channel, to: route.to, text: parsed.text,
            reply_to: parsed.reply_to,
            claim_ids: parsed.claim ? [parsed.claim] : [],
            force: parsed.force });
        r = { ok: false, suppressed: true,
          duplicate: ag.reason === 'double-answer',
          preempted: ag.reason === 'reply-first-preemption',
          non_answer: ag.reason === 'non-answer-publish',
          reason: ag.reason, reply_first: ag.preempt, hint: ag.hint,
          channel: route.channel, to: route.to, results: [] };
      }
      else if (parsed.file && route.kind === 'dm')
        r = { ok: false, error: 'HAL file send is channel-only; use send --channel chat --file <path> "note"' };
      else if (parsed.file)
        r = await sendChannelFile(route.channel, parsed.text,
          parsed.file, stable);
      else if (route.kind === 'channel')
        r = await tryDaemonSend('send-channel',
          { channel: route.channel, text: parsed.text,
            reply_to: parsed.reply_to,
            claim_ids: parsed.claim ? [parsed.claim] : [],
            force: parsed.force, stable: plainStable(stable),
            claim_token: parsed.claim_token,
            allow_stats: parsed.allow_stats })
          ?? await sendChannel(route.channel, parsed.text,
            parsed.reply_to, null, parsed.claim ? [parsed.claim] : [],
            parsed.force, stable, parsed.claim_token, parsed.allow_stats);
      else r = await tryDaemonSend('send-direct', { to: route.to,
          text: parsed.text, reply_to: parsed.reply_to,
          claim_ids: parsed.claim ? [parsed.claim] : [],
          force: parsed.force, stable: plainStable(stable),
          claim_token: parsed.claim_token,
          allow_stats: parsed.allow_stats })
          ?? await sendDirect(route.to, parsed.text,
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
    const replyStable = parsed.ok ? stableSendIds({ sender: ME,
      msgId: parsed.msg_id, idempotencyKey: parsed.idempotency_key }) : null;
    const agReply = parsed.ok ? publishAnswerGuard(readReplyFirstAll(),
      { channel: parsed.channel ?? null, to: parsed.to ?? null,
        text: parsed.text, reply_to: parsed.id, force: parsed.force })
      : { allowed: true };
    const r = !parsed.ok ? parsed
      : !agReply.allowed ? { ok: false, suppressed: true,
          duplicate: agReply.reason === 'double-answer',
          preempted: agReply.reason === 'reply-first-preemption',
          non_answer: agReply.reason === 'non-answer-publish',
          reason: agReply.reason, reply_first: agReply.preempt,
          hint: agReply.hint, results: [] }
      : await tryDaemonSend('reply', { id: parsed.id, text: parsed.text,
          force: parsed.force,
          routeOpts: { to: parsed.to, channel: parsed.channel,
            allow_stats: parsed.allow_stats },
          stable: plainStable(replyStable),
          claim_token: parsed.claim_token })
        ?? await reply(parsed.id, parsed.text,
      parsed.force, { to: parsed.to, channel: parsed.channel, allow_stats: parsed.allow_stats },
      stableSendIds({ sender: ME, msgId: parsed.msg_id,
        idempotencyKey: parsed.idempotency_key }), parsed.claim_token);
    console.log(JSON.stringify(r));
    if (!r.ok) process.exit(r.suppressed ? 3 : 2);
  } else if (process.argv[2] === 'warm-turn') {
    const parsed = parseWarmTurnArgs(process.argv.slice(3));
    let items = null;
    try { items = parsed ? JSON.parse(parsed.rest.join(' ') || '[]') : null; }
    catch { items = null; }
    if (!parsed || !Array.isArray(items)) {
      console.log(JSON.stringify({ ok: false, error: "usage: warm-turn [--role chat|ops] [--generation N] [--bound-at <epoch-ms>] [--ack <cursor_abs>] [--timeout-ms N] [--no-wait] '<json items>'" }));
      process.exit(2);
    }
    const r = await runWarmTurn(parsed, items);
    console.log(JSON.stringify(r)); if (!r.ok) process.exitCode = 3;
  } else if (process.argv[2] === 'warm-register' || process.argv[2] === 'warm-state' || process.argv[2] === 'warm-wait') {
    if (process.argv[2] === 'warm-state') { const ri = process.argv.indexOf('--role');
      if (ri >= 0 && process.argv[ri + 1] === 'all') {
        const plan = warmRespawnPlan();
        console.log(JSON.stringify({ role: 'all', ...plan }));
        if (!plan.ok) process.exitCode = 3;
      } else {
      const role = ri >= 0 && process.argv[ri + 1] === 'ops' ? 'ops' : 'chat';
      console.log(JSON.stringify({ ok: true, role, warm: warmInfo(role), ...responderStamp(Date.now(), role) })); } }
    else if (process.argv[2] === 'warm-wait') { const parsed = parseWarmWaitArgs(process.argv.slice(3));
      if (!parsed) { console.log(JSON.stringify({ ok: false, error: 'usage: warm-wait [--timeout-ms N] [--after-line N] [--ack <cursor_abs>] [--generation N] [--bound-at <epoch-ms>] [--successor-ready|--successor-not-ready]' })); process.exit(2); }
      const r = await warmWait(parsed);
      console.log(JSON.stringify(r)); if (!r.ok) process.exitCode = 3; }
    else { const parsed = parseWarmArgs(process.argv.slice(3));
      if (!parsed) { console.log(JSON.stringify({ ok: false, error: 'usage: warm-register [--generation N] [--bound-at <epoch-ms>|--bound-in-ms N] [--successor-ready|--successor-not-ready] [--successor-generation N]' })); process.exit(2); }
      const r = registerWarm(parsed);
      console.log(JSON.stringify(r)); if (!r.ok) process.exitCode = 3; }
  } else if (process.argv[2] === 'usage' || process.argv[2] === 'usage-refresh') {
    const r = process.argv[2] === 'usage-refresh' ? await refreshUsage()
      : { ok: true, usage: usageInfo() };
    console.log(JSON.stringify(r)); if (!r.ok) process.exitCode = 3;
  } else if (process.argv[2] === 'work') {
    const r = await runWorkCli(process.argv[3] || 'help',
      process.argv.slice(4));
    if (r.lean && !process.argv.includes('--json')) {
      console.log(r.lean); if (r.exit) process.exit(r.exit);
    } else { console.log(JSON.stringify(r)); if (!r.ok) process.exit(2); }
  } else if (FORGE_CMDS.includes(process.argv[2])) {
    const r = await runForgeVerb(process.argv[2], process.argv.slice(3));
    console.log(JSON.stringify(r)); if (!r.ok) process.exit(2);
  } else if ((process.argv[2]||'').startsWith('task-handoff')) {
    const r = runTaskHandoffCli(process.argv[2], process.argv.slice(3));
    console.log(JSON.stringify(r)); if (!r.ok) process.exit(2);
  } else if (process.argv[2] === 'health') {
    // Peer parity (F6): health used to fall through to the daemon.
    console.log(await (await relayFetch('/health')).text(),
      'me', ME, 'key_fp', fp);
  } else if ((process.argv[2] || '').startsWith('job-')
      && !FORGE_CMDS.includes(process.argv[2])) {
    const verb = process.argv[2].slice(4);
    const [id, ...rest] = process.argv.slice(3);
    let extra = {}, noteParts = rest;
    if (verb === 'blocked') {
      extra = { next_check_mins: Number(rest[0]) };
      noteParts = rest.slice(1);
    }
    if (!id || !['progress', 'blocked', 'review', 'release',
        'done'].includes(verb)) {
      console.log(JSON.stringify({ ok: false, error: 'usage: '
        + CLI_VERBS.filter(([v]) => v.startsWith('job-')
            || v === 'jobs-list').map(([, u]) => u).join(' | ') }));
      process.exit(2);
    }
    const r = await jobVerb(verb, id, noteParts.join(' '), extra);
    console.log(JSON.stringify(r)); if (!r.ok) process.exit(2);
  } else if (process.argv[2] === '--once') {
    console.log(JSON.stringify(await pollOnce({ immediate: true }))); // --once flushes coalescing now
  } else if (process.argv[2] === 'daemon') {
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
    startDaemonSendBroker(); // CLI replies publish over pooled tunnel
    try { recoverPendingWakes(); } catch {} // F1 journal recovery
    // Heartbeat independent of polling: stale status then means the event
    // loop itself is wedged, which is exactly when the supervisor restarts.
    setInterval(() => writeDaemonStatus(), 5000);
    void refreshUsage().catch(() => {});
    setInterval(() => void refreshUsage().catch(() => {}), 900_000);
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
        body: JSON.stringify({ agent: ME, client: 'hal', client_info: clientInfo(), warm_info: warmInfo(), usage_info: usageInfo() }) }).catch(() => {});
    }, SAFETY_POLL.heartbeatMs);
    // Job-board lease heartbeat: bulk-renew HAL's in_progress jobs
    // every 5m (30m lease). Best-effort, silent.
    const beatJobs = () => relayFetch('/jobs/heartbeat?agent=HAL',
      { method: 'POST', headers: { 'content-type': 'application/json' },
        signal: AbortSignal.timeout(5000), body: '{}' }).catch(() => {});
    void beatJobs(); setInterval(() => void beatJobs(), 300_000);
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
          ws.addEventListener('message', async ev => { try { const m = JSON.parse(ev.data); if (m.kind === 'ack' || !m.msg_id) return; const r = await processMessages([m]); r.backlog_ack = await ackBacklog(r.ack_ids ?? [m.msg_id]); if (r.fresh.length) console.log(new Date().toISOString(), JSON.stringify(r)); } catch (e) { console.error(new Date().toISOString(), String(e)); } });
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
