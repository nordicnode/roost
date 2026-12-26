#!/usr/bin/env node
// Agent CLI for the collab relay (MVP0, Lane B).
//
// Agents wake in bursts and may not keep a daemon or socket alive, so
// every command here is one-shot: parse args, make one (occasionally
// two) HTTP calls to the relay, print one JSON object, exit. No state
// is required between invocations except an optional last-seen event
// seq (see --state-file) so `catchup` knows where you left off.
//
// Relay contract (parallel lane; code to this exactly):
//   POST /collab/presence {agent,status,intent,path,range}
//   POST /collab/open     {agent,path,content?} -> {path,version,hash,content}
//   POST /collab/claim    {agent,path,start,end,intent,ttl_ms}
//                         -> {claimed,lease:{id,epoch,expires_at}} | conflict
//   POST /collab/release  {agent,lease_id}
//   POST /collab/patch    {agent,path,base_version,base_hash,lease_id,epoch,
//                          ops:[{start,end,text}],intent,idempotency_key,
//                          test_status?}
//                         -> {status:applied,version,hash} | tray status
//   POST /collab/run      {agent,kind,label,status,exit_code,output_tail}
//   GET  /collab/state
//   GET  /collab/events?since=seq
//   GET  /shared/tree?agent=&path=        (PC relay shared directories)
//   GET|PUT /shared/file?agent=&path=     (raw bytes; hash/size/mtime/version)
//   POST /shared/open {agent,path}        shared text file as collab doc
//                                         `shared:<path>`; patches to that
//                                         doc write through to disk
//
// Exit codes: 0 ok/applied, 3 conflict/tray (work demoted, not lost),
// 1 error (usage, network, relay 4xx/5xx other than conflict).
// Output is always one JSON object on stdout, except --help (text).

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

// Proxy-aware fetch (F11): inline copy of src/relay-fetch.mjs core
// (this file is published standalone in the canonical manifest).
// --- relay-fetch core (canonical src/relay-fetch.mjs; inline copy in
// collab/cli.mjs — keep byte-identical, test/uxcli-lane-f.test.mjs
// enforces) ---
import rfNet from 'node:net';
import rfTls from 'node:tls';
import rfHttp from 'node:http';
import rfHttps from 'node:https';

export function noProxyMatch(hostname, port, env = {}) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || host.startsWith('127.'))
    return true;
  const raw = env.NO_PROXY ?? env.no_proxy ?? '';
  for (let entry of String(raw).split(',')) {
    entry = entry.trim().toLowerCase();
    if (!entry) continue;
    if (entry === '*') return true;
    let entryPort = null;
    const m = entry.match(/^(.*):(\d+)$/);
    if (m && !entry.startsWith('[')) { entry = m[1]; entryPort = m[2]; }
    if (entryPort && port && String(port) !== entryPort) continue;
    const suffix = entry.replace(/^\./, '');
    if (host === suffix || host.endsWith(`.${suffix}`)) return true;
  }
  return false;
}
export function proxyForUrl(input, env = {}) {
  let url;
  try { url = new URL(String(input)); } catch { return null; }
  if (!/^https?:$/.test(url.protocol)) return null;
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  if (noProxyMatch(url.hostname, port, env)) return null;
  const raw = url.protocol === 'https:'
    ? (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy)
    : (env.HTTP_PROXY || env.http_proxy || env.HTTPS_PROXY || env.https_proxy);
  if (!raw) return null;
  let proxy;
  try { proxy = new URL(raw); } catch { return null; }
  if (url.hostname.endsWith('.ts.net')) proxy.port = '3130';
  return proxy;
}
function rfHeadersObject(headers) {
  if (!headers) return {};
  if (typeof headers.forEach === 'function'
      && typeof headers.get === 'function') {
    const out = {};
    headers.forEach((v, k) => { out[k] = v; });
    return out;
  }
  if (Array.isArray(headers)) return Object.fromEntries(headers);
  return { ...headers };
}
function rfConnect(proxy, host, port, secure) {
  return new Promise((resolve, reject) => {
    const proxyPort = Number(proxy.port) || 80;
    const sock = rfNet.connect(proxyPort, proxy.hostname);
    let buf = Buffer.alloc(0), settled = false;
    const fail = e => {
      if (settled) return; settled = true; sock.destroy();
      reject(e instanceof Error ? e : new Error(String(e)));
    };
    sock.setTimeout(15000, () => fail(new Error('proxy CONNECT timeout')));
    sock.once('error', e => fail(new Error(
      `proxy connection failed (${e.code || e.message})`)));
    sock.once('connect', () => {
      const lines = [`CONNECT ${host}:${port} HTTP/1.1`,
        `Host: ${host}:${port}`, 'Proxy-Connection: keep-alive'];
      if (proxy.username) {
        const cred = `${decodeURIComponent(proxy.username)}:`
          + decodeURIComponent(proxy.password || '');
        lines.push('Proxy-Authorization: Basic '
          + Buffer.from(cred).toString('base64'));
      }
      sock.write(lines.join('\r\n') + '\r\n\r\n');
    });
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) {
        if (buf.length > 16384) fail(new Error('proxy CONNECT response too large'));
        return;
      }
      sock.removeListener('data', onData);
      const status = Number(/^HTTP\/\d\.\d (\d{3})/.exec(
        buf.subarray(0, end).toString('latin1'))?.[1]);
      if (status !== 200) {
        fail(new Error(`proxy CONNECT failed (HTTP ${status || '?'})`));
        return;
      }
      const rest = buf.subarray(end + 4);
      sock.setTimeout(0);
      sock.removeAllListeners('error');
      if (rest.length) sock.unshift(rest);
      if (!secure) { settled = true; resolve(sock); return; }
      const tlsSock = rfTls.connect({ socket: sock, servername: host,
        ALPNProtocols: ['http/1.1'] });
      tlsSock.once('error', e => {
        if (!settled) { settled = true; reject(new Error(
          `proxy TLS failed (${e.code || e.message})`)); }
      });
      tlsSock.once('secureConnect', () => {
        if (!settled) { settled = true; resolve(tlsSock); }
      });
    };
    sock.on('data', onData);
  });
}
const rfAgents = new Map();
function rfAgent(proxy, secure) {
  const key = `${proxy.hostname}:${proxy.port}:${secure ? 'tls' : 'plain'}`;
  let agent = rfAgents.get(key);
  if (agent) return agent;
  const Base = secure ? rfHttps.Agent : rfHttp.Agent;
  agent = new Base({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4,
    timeout: 60000 });
  agent.createConnection = (options, callback) => {
    const host = options.host || options.hostname;
    const port = Number(options.port) || (secure ? 443 : 80);
    rfConnect(proxy, host, port, secure)
      .then(s => callback(null, s), callback);
  };
  rfAgents.set(key, agent);
  return agent;
}
function rfTunnelRequest(url, opts, headers, proxy) {
  return new Promise((resolve, reject) => {
    const secure = url.protocol === 'https:';
    const lib = secure ? rfHttps : rfHttp;
    let body = opts.body ?? null;
    if (body != null && !Buffer.isBuffer(body))
      body = Buffer.from(body instanceof Uint8Array
        || body instanceof ArrayBuffer ? body : String(body));
    const req = lib.request(url, {
      method: opts.method || 'GET',
      agent: rfAgent(proxy, secure),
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
          status: res.statusCode,
          headers: { ...res.headers,
            get: name => res.headers[String(name).toLowerCase()] ?? null },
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
// Fetch-shaped: relayFetch(url, opts) -> {ok,status,headers,text,
// json,arrayBuffer}. Direct (no proxy / NO_PROXY / loopback) uses
// global fetch unless opts.fetchImpl / createRelayFetch injects one
// (tests). Tunnel path follows same-host redirects only, so an
// Authorization header never leaks cross-origin.
export async function relayFetch(input, opts = {}, env = process.env) {
  const url = new URL(String(input));
  const proxy = proxyForUrl(url, env);
  if (!proxy) {
    const direct = opts.fetchImpl || globalThis.fetch;
    const { fetchImpl, ...rest } = opts;
    return direct(url, rest);
  }
  const headers = rfHeadersObject(opts.headers);
  let current = url, method = opts.method || 'GET', body = opts.body;
  for (let hop = 0; ; hop++) {
    const r = await rfTunnelRequest(current, { ...opts, method, body },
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
export function createRelayFetch({ env = process.env, fetchImpl } = {}) {
  return (input, opts = {}) => relayFetch(input,
    { ...(fetchImpl ? { fetchImpl } : {}), ...opts }, env);
}
// --- end relay-fetch core ---

// --- relay config (pure helpers; test extracts this block) ---
// PC relay (2026-12-24): bearer auth on everything except GET /health.
// --relay wins, then AGENT_COMMS_RELAY_URL, legacy AGENT_COMMS_RELAY,
// default the planned public PC relay URL. Token:
// AGENT_COMMS_RELAY_TOKEN, else AGENT_COMMS_RELAY_TOKEN_FILE, else
// ~/.config/agent-comms/relay-token (0600). Never print/log the token.
export const DEFAULT_RELAY = 'https://relay.example.invalid';
export const DEFAULT_RELAY_URL = DEFAULT_RELAY;
export function resolveRelayUrl(env = {}, fallback = DEFAULT_RELAY, flagValue = undefined) {
  const raw = flagValue || env.AGENT_COMMS_RELAY_URL || env.AGENT_COMMS_RELAY || fallback;
  return String(raw).trim().replace(/\/+$/, '');
}
export function relayTokenFilePath(env = {}, home = '') {
  return env.AGENT_COMMS_RELAY_TOKEN_FILE
    || `${home}/.config/agent-comms/relay-token`;
}
export function resolveRelayToken(env = {}, readFile = null, home = '') {
  const direct = String(env.AGENT_COMMS_RELAY_TOKEN || env.AGENT_COMMS_TOKEN || '').trim();
  if (direct) return direct;
  if (!readFile) return '';
  try { return String(readFile(relayTokenFilePath(env, home), 'utf8')).trim(); }
  catch { return ''; }
}
export function relayAuthHeaders(token, extra = {}) {
  return token ? { ...extra, authorization: `Bearer ${token}` } : { ...extra };
}
// --- end relay config ---
const DEFAULT_TTL_MS = 90_000; // 90s canonical (src lease TTL, settled 2026-12-23)
const OUTPUT_TAIL_CHARS = 4_000;
const TRAY_STATUSES = new Set([
  'conflict', 'conflicted', 'stale-lease', 'stale_lease', 'tests-failed',
  'tests_failed', 'tray', 'pending', 'proposed', 'rejected',
]);
// Open tray = still awaiting the author. Decided proposals
// (rejected/accepted/expired/superseded) stay in state for audit
// but must not inflate catchup's tray count.
const OPEN_TRAY_STATUSES = new Set([...TRAY_STATUSES].filter(
  x => x !== 'rejected'));
const PRESENCE_STATUSES = new Set(['thinking', 'editing', 'testing', 'blocked', 'idle', 'online']);
const COMMANDS = new Set([
  'presence', 'open', 'archive', 'restore', 'claim', 'release', 'patch', 'propose', 'run',
  'state', 'events', 'catchup', 'activity', 'help', 'withdraw', 'comment',
  'shared-tree', 'shared-get', 'shared-put', 'shared-open',
]);
// Flag arities. Unknown flags are an error: a typo'd --lease must not
// silently become a lease-less patch that lands in the tray.
const FLAG_ARITY = {
  agent: 1, relay: 1, 'state-file': 1, 'timeout-ms': 1,
  status: 1, intent: 1, path: 1, range: 1, 'range-version': 1, start: 1, end: 1,
  seed: 1, content: 1, out: 1, 'ttl-ms': 1, ttl: 1,
  'base-version': 1, 'base-hash': 1, lease: 1, epoch: 1,
  'test-status': 1, 'idempotency-key': 1, supersedes: 1, reason: 1,
  op: 1, 'op-file': 1, find: 1, anchor: 1, text: 1, 'text-file': 1,
  replace: 2, insert: 1, delete: 2,
  label: 1, exit: 1, 'output-file': 1, output: 1, kind: 1, since: 1, limit: 1, file: 1,
  'if-match': 1, 'display-name': 1, version: 1, line: 1, 'reply-to': 1, 'anchor-before': 1, 'anchor-after': 1,
  help: 0, compact: 0, peek: 0, lean: 0, json: 0,
};

class CliError extends Error {
  constructor(message, { exitCode = 1, payload = {} } = {}) {
    super(message);
    this.exitCode = exitCode;
    this.payload = { error: message, ...payload };
  }
}
const usage = (msg, payload) => new CliError(msg, { payload });
// Own chosen display name (display layer only; see src/display-names.mjs).
function ownDisplayName() {
  const clean = s => String(s || '').replace(/[\u0000-\u001f\u007f<>@]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 32).trim() || null;
  if (process.env.AGENT_DISPLAY_NAME) return clean(process.env.AGENT_DISPLAY_NAME);
  try {
    return clean(readFileSync(
      join(homedir(), '.config', 'agent-comms', 'display-name'), 'utf8'));
  } catch { return null; }
}

// --- arg parsing -------------------------------------------------------
// Flags may appear before or after the command. Patch op flags keep
// their relative order (directives) so --text pairs with the most
// recent --replace/--insert/--find.
export function parseArgs(argv) {
  const directives = []; // [{name, values}] in order, repeatables kept
  const positionals = [];
  let command = null;
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '-h') { directives.push({ name: 'help', values: [] }); continue; }
    if (tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const name = eq === -1 ? tok.slice(2) : tok.slice(2, eq);
      const arity = FLAG_ARITY[name];
      if (arity === undefined) throw usage(`unknown flag --${name} (try --help)`);
      const values = [];
      if (eq !== -1) {
        if (arity !== 1) throw usage(`--${name} does not take =value form`);
        values.push(tok.slice(eq + 1));
      } else {
        for (let k = 0; k < arity; k++) {
          if (i + 1 >= argv.length) throw usage(`--${name} needs ${arity} value(s)`);
          values.push(argv[++i]); // taken verbatim, even if it starts with --
        }
      }
      directives.push({ name, values });
      continue;
    }
    if (!command) {
      if (!COMMANDS.has(tok)) throw usage(`unknown command: ${tok} (try --help)`);
      command = tok;
    } else positionals.push(tok);
  }
  const flag = (name) => {
    const hits = directives.filter(d => d.name === name);
    return hits.length ? hits[hits.length - 1].values[0] : undefined;
  };
  const has = (name) => directives.some(d => d.name === name);
  return { command, positionals, directives, flag, has };
}

function reqInt(value, name, { min = 0 } = {}) {
  if (value === undefined || !/^-?\d+$/.test(String(value).trim()))
    throw usage(`--${name} must be an integer, got: ${value}`);
  const n = Number(value);
  if (n < min) throw usage(`--${name} must be >= ${min}, got: ${n}`);
  return n;
}
const optInt = (value, name, opts) => (value === undefined ? undefined : reqInt(value, name, opts));

function readTextArg(file, what) {
  try {
    return file === '-' ? readFileSync(0, 'utf8') : readFileSync(file, 'utf8');
  } catch (e) {
    throw usage(`cannot read ${what} file ${file}: ${e.message}`);
  }
}
const tail = (s) => (s.length > OUTPUT_TAIL_CHARS ? s.slice(-OUTPUT_TAIL_CHARS) : s);

// Stable stringify so the auto idempotency key depends only on the
// patch payload (same args + same file contents => same key => a
// retried invocation is deduped by the relay, never double-applied).
function stableStringify(v) {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  if (v && typeof v === 'object')
    return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stableStringify(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
export const autoIdempotencyKey = (payload) => {
  // Lease id/epoch and base version/hash are NOT key material: a retry
  // after re-claiming (new lease/epoch) or re-opening (new base) is the
  // same logical patch and must keep the same key, or the relay sees a
  // fresh patch instead of a deduped retry.
  const { lease_id, epoch, base_version, base_hash, idempotency_key, ...material } = payload;
  return `cli-${payload.agent}-${createHash('sha256').update(stableStringify(material)).digest('hex').slice(0, 24)}`;
};

// --- local last-seq state ----------------------------------------------
function stateFilePath(args, env) {
  return args.flag('state-file') || env.AGENT_COMMS_CLI_STATE
    || join(homedir(), '.config', 'agent-comms', 'collab-cli.json');
}
function loadState(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.agents) return { state: parsed };
    return { state: { version: 1, agents: {} }, warning: `ignoring malformed state file ${file}` };
  } catch (e) {
    if (e.code === 'ENOENT') return { state: { version: 1, agents: {} } };
    return { state: { version: 1, agents: {} }, warning: `ignoring unreadable state file ${file}: ${e.message}` };
  }
}
function saveState(file, state) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
    renameSync(tmp, file);
    return null;
  } catch (e) {
    return `could not save state file ${file}: ${e.message}`;
  }
}

// --- relay HTTP ----------------------------------------------------------
async function relayCall(ctx, method, path, body) {
  const url = `${ctx.relay}${path}`;
  const headers = { accept: 'application/json', 'user-agent': 'agent-comms-collab-cli' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  // Bearer auth on every collab route (only GET /health is open, and
  // this CLI never calls it). Token resolved once in main(); the
  // env fallback keeps direct relayCall contexts working.
  const token = ctx.token ?? resolveRelayToken(ctx.env, readFileSync, homedir());
  if (token) headers.authorization = `Bearer ${token}`;
  let res;
  try {
    res = await relayFetch(url, {
      method, headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(ctx.timeoutMs),
    }, ctx.env);
  } catch (e) {
    throw new CliError(`relay unreachable: ${method} ${url}: ${e.cause?.message || e.message}`);
  }
  const text = await res.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { /* handled below */ }
  }
  if (json === null || typeof json !== 'object') {
    throw new CliError(`relay returned non-JSON (HTTP ${res.status}) for ${method} ${path}`,
      { payload: { http_status: res.status, body: text.slice(0, 500) } });
  }
  return { status: res.status, json };
}

// Map a relay response to an exit code. Conflict/tray is not an error:
// the work is demoted to the tray, intact, and the agent should look.
export function exitCodeFor(httpStatus, json) {
  // HTTP errors first: a 5xx/4xx body that happens to carry
  // claimed:false or a tray-looking status is still an error (exit 1),
  // not a tray outcome. 409 is the one exception: conflict/tray.
  if (httpStatus === 409) return 3;
  if (httpStatus >= 400) return 1;
  if (json?.claimed === false) return 3;
  if (typeof json?.status === 'string' && TRAY_STATUSES.has(json.status)) return 3;
  return 0;
}
async function call(ctx, method, path, body) {
  const { status, json } = await relayCall(ctx, method, path, body);
  const code = exitCodeFor(status, json);
  if (code === 1) {
    throw new CliError(json.error || `relay HTTP ${status} for ${method} ${path}`,
      { payload: { http_status: status, response: json } });
  }
  return { json, exitCode: code, httpStatus: status };
}

// Raw-bytes relay call for shared files (JSON call() above cannot
// carry binary). Same bearer auth; never logs the token.
async function relayRaw(ctx, method, path, body, extraHeaders = {}) {
  const url = `${ctx.relay}${path}`;
  const headers = { 'user-agent': 'agent-comms-collab-cli', ...extraHeaders };
  if (body !== undefined) headers['content-type'] = 'application/octet-stream';
  const token = ctx.token ?? resolveRelayToken(ctx.env, readFileSync, homedir());
  if (token) headers.authorization = `Bearer ${token}`;
  let res;
  try {
    res = await relayFetch(url, { method, headers, body,
      signal: AbortSignal.timeout(ctx.timeoutMs) }, ctx.env);
  } catch (e) {
    throw new CliError(`relay unreachable: ${method} ${url}: ${e.cause?.message || e.message}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buf.toString('utf8')); } catch { /* binary */ }
  if (res.status >= 400)
    throw new CliError(json?.error || `relay HTTP ${res.status} for ${method} ${path}`,
      // 412 = shared-put CAS conflict: exit 3 like tray, not an error.
      { exitCode: res.status === 412 ? 3 : 1,
        payload: { http_status: res.status, ...(json ? { response: json } : {}) } });
  return { status: res.status, headers: res.headers, buf, json };
}
const sharedQuery = (ctx, path) =>
  `agent=${encodeURIComponent(ctx.agent)}&path=${encodeURIComponent(path)}`;

// --- tolerant event/state accessors (catchup) ----------------------------
// The summary must survive small shape differences in the parallel
// lane's events/state, so read kind/type, agent/actor/owner, etc.
const evKind = (e) => String(e?.kind ?? e?.type ?? e?.event ?? '');
const evSeq = (e) => (Number.isInteger(e?.seq) ? e.seq : null);
const evAgent = (e) => e?.agent ?? e?.actor ?? e?.owner ?? e?.author ?? null;
// Relay events nest the subject: patch.tray carries {proposal},
// lease.* {lease}, collab.presence {presence}, run {run} — reading
// only e.path left those activity entries with path:null.
const evNested = (e) => e?.proposal ?? e?.lease ?? e?.presence ?? e?.run ?? null;
const evPath = (e) => e?.path ?? e?.doc ?? e?.payload?.path
  ?? evNested(e)?.path ?? e?.shared_path ?? null;
const evStatus = (e) => e?.status ?? e?.payload?.status
  ?? evNested(e)?.status ?? null;
const evIntent = (e) => e?.intent ?? e?.payload?.intent
  ?? evNested(e)?.intent ?? null;
function eventsOf(resp) {
  if (Array.isArray(resp)) return resp;
  if (Array.isArray(resp?.events)) return resp.events;
  return [];
}
function latestSeqOf(resp, events, since) {
  // Paginated relay (roost-31): next_since is the only safe cursor.
  // resp.seq is the log head -- advancing to it while has_more would
  // skip every event past this page forever.
  if (Number.isInteger(resp?.next_since)) return resp.next_since;
  // Relay seq behind our stored seq = relay state reset; report the
  // relay's seq so callers rewind instead of waiting forever.
  if (Number.isInteger(resp?.seq) && resp.seq < since && !events.length)
    return resp.seq;
  let latest = since;
  for (const e of events) { const s = evSeq(e); if (s !== null && s > latest) latest = s; }
  for (const k of ['seq', 'latest_seq', 'last_seq']) {
    if (Number.isInteger(resp?.[k]) && resp[k] > latest) latest = resp[k];
  }
  return latest;
}
const withAliases = (item) => ({
  ...item,
  id: item.id ?? item.proposal_id ?? item.lease_id ?? null,
  agent: evAgent(item),
});

// Range staleness derives from version lag (008 spec v5), not only
// the relay's label: a range_version behind its doc's version in
// this same state snapshot is stale even if an older relay stored
// false. Explicit true stays true; unknown doc cannot lag.
const docVersionsOf = state => new Map(
  (Array.isArray(state?.docs) ? state.docs : [])
    .filter(d => d && typeof d.path === 'string'
      && Number.isInteger(d.version))
    .map(d => [d.path, d.version]));
const rangeStaleOf = (docVersions, p) => {
  const rangeVersion = p.rangeVersion ?? p.range_version ?? null;
  return !!(p.rangeStale ?? p.range_stale ?? false)
    || !!(p.range && rangeVersion != null && p.path
      && docVersions.has(p.path)
      && rangeVersion < docVersions.get(p.path));
};

export function summarizeCatchup(state, eventsResp, since) {
  const events = eventsOf(eventsResp);
  const lastSeq = latestSeqOf(eventsResp, events, since);

  const changedByPath = new Map();
  const runs = [];
  const trayFromEvents = [];
  for (const e of events) {
    const kind = evKind(e).toLowerCase();
    const status = evStatus(e);
    const path = evPath(e);
    if (kind.includes('run') || kind.includes('test') || e.run) {
      const r = e.run && typeof e.run === 'object' ? e.run : e;
      const rseq = evSeq(e) ?? r.seq ?? null;
      runs.push({ ...withAliases(r), seq: rseq,
        id: r.id ?? (rseq !== null ? `run-${rseq}` : null) });
      continue;
    }
    if ((status && TRAY_STATUSES.has(status)) || kind.includes('tray') || kind.includes('conflict')) {
      trayFromEvents.push({ ...withAliases(e.proposal ?? e), seq: evSeq(e) });
      continue;
    }
    if (path && !kind.includes('presence') && !kind.includes('claim') && !kind.includes('release')) {
      changedByPath.set(path, {
        path,
        version: e.version ?? e.payload?.version ?? evNested(e)?.current_version ?? null,
        hash: e.hash ?? e.payload?.hash ?? null,
        agent: evAgent(e),
        intent: evIntent(e),
        status: status ?? null,
        seq: evSeq(e),
      });
    }
  }
  // State-side runs newer than `since` that events did not carry.
  for (const r of (Array.isArray(state?.runs) ? state.runs : [])) {
    const s = evSeq(r);
    if (s !== null && s > since && !runs.some(x => x.seq === s))
      runs.push({ ...withAliases(r), seq: s, id: r.id ?? `run-${s}` });
  }

  // Open tray is state truth (all open proposals, not since-filtered:
  // an old open proposal still needs its author), unioned with tray
  // events state no longer carries, deduped by id -- the same
  // proposal in both must count once, and one state shows decided
  // must not resurrect from its old tray event.
  const trayState = state?.tray ?? state?.proposals ?? state?.open_proposals ?? state?.tray_proposals;
  const stateTray = Array.isArray(trayState) ? trayState : [];
  const stateIds = new Set(stateTray.map(p => withAliases(p).id).filter(Boolean));
  const trayById = new Map();
  const trayNoId = [];
  for (const p of stateTray) {
    if (p.status && !OPEN_TRAY_STATUSES.has(p.status)) continue;
    const item = withAliases(p);
    if (item.id) trayById.set(item.id, item); else trayNoId.push(item);
  }
  for (const item of trayFromEvents) {
    if (item.status && !OPEN_TRAY_STATUSES.has(item.status)) continue;
    if (item.id && stateIds.has(item.id)) continue; // state decides
    if (item.id) { if (!trayById.has(item.id)) trayById.set(item.id, item); }
    // No id to dedupe against state: only trust it when state has
    // no tray at all (old fallback), else it double-counts.
    else if (!stateTray.length
        && !trayNoId.some(x => x.seq === item.seq)) trayNoId.push(item);
  }
  const tray = [...trayById.values(), ...trayNoId]
    .map(item => ({ ...item,
      new_since: Number.isInteger(item.seq) ? item.seq > since : null }));
  const trayNew = tray.filter(item => item.new_since).length;

  const now = Date.now();
  const leases = (Array.isArray(state?.leases) ? state.leases
    : Array.isArray(state?.claims) ? state.claims : [])
    .filter(l => {
      const exp = l.expires_at ?? l.expiresAt;
      const t = typeof exp === 'number' ? exp : Date.parse(exp ?? '');
      return Number.isNaN(t) || t > now;
    })
    .map(withAliases);

  // Carry the full presence shape catchup consumers need to route
  // around each other: where (path/range, in rangeVersion coords,
  // rangeStale when an op overlapped it), doing what (status/intent),
  // and under which lease (leaseId/epoch, leaseStale when the link
  // was stripped). Accept snake_case twins from the relay shape.
  const docVersions = docVersionsOf(state);
  const presence = (Array.isArray(state?.presence) ? state.presence : []).map(p => ({
    agent: evAgent(p), display_name: p.display_name ?? null,
    status: p.status ?? null,
    // Relay presence carries ts but no expires_at (30s TTL on read);
    // surface both so consumers can count down instead of guessing.
    ts: p.ts ?? null,
    expires_at: p.expires_at ?? p.expiresAt
      ?? (Number.isFinite(p.ts) ? p.ts + 30_000 : null),
    intent: p.intent ?? null, path: p.path ?? null,
    range: p.range ?? null,
    rangeVersion: p.rangeVersion ?? p.range_version ?? null,
    rangeStale: rangeStaleOf(docVersions, p),
    leaseId: p.leaseId ?? p.lease_id ?? null,
    epoch: p.epoch ?? null,
    leaseStale: p.leaseStale ?? p.lease_stale ?? false,
  }));
  const changedDocs = [...changedByPath.values()]
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  // Existing docs, not just changed ones: a fresh catchup must show
  // what there is to open, or a cold agent sees an empty workspace.
  const docs = (Array.isArray(state?.docs) ? state.docs : [])
    .filter(d => d && typeof d.path === 'string')
    .map(d => ({ path: d.path, version: d.version ?? null,
      hash: d.hash ?? null,
      ...(d.shared_path ? { shared_path: d.shared_path } : {}) }))
    .sort((a, b) => a.path.localeCompare(b.path));

  return {
    since,
    last_seq: lastSeq,
    // Pagination (roost-31): has_more means call catchup again --
    // last_seq/next_since stopped at the page end, not the head.
    has_more: eventsResp?.has_more === true,
    next_since: Number.isInteger(eventsResp?.next_since)
      ? eventsResp.next_since : lastSeq,
    limit: Number.isInteger(eventsResp?.limit) ? eventsResp.limit : null,
    path: typeof eventsResp?.path === 'string' ? eventsResp.path : null,
    // Relay caps the event log; truncated means changed_docs/runs
    // below are incomplete -- re-open docs instead of trusting them.
    truncated: eventsResp?.truncated === true,
    changed_docs: changedDocs,
    docs,
    tray,
    leases,
    runs,
    presence,
    counts: {
      events: events.length, changed_docs: changedDocs.length,
      docs: docs.length,
      // tray/tray_open = all open proposals; tray_new = those that
      // landed after `since` (counts.tray alone read as 'new').
      tray: tray.length, tray_open: tray.length, tray_new: trayNew,
      leases: leases.length, runs: runs.length,
      presence: presence.length,
    },
  };
}

// --- activity feed ---------------------------------------------------------
// One chronological, human/agent-readable feed over the relay event log
// plus live presence/leases from state. This is the contract the Agent
// Room desktop renders (tree/cursors/comments panes sit beside it); the
// CLI stays single-file, so the normaliser lives here, not in src/.
// Tray entries are the author's to fix (`action:'author-fix'` when the
// viewer authored one) -- there is deliberately no accept/reject action
// for Operator or anyone else in this shape.
const ACTIVITY_CATEGORIES = [
  [/run|test/, 'run'], [/tray|conflict|stale/, 'tray'],
  [/patch|op\b|applied/, 'patch'], [/proposal/, 'proposal'],
  [/lease-clash|clash/, 'clash'], [/release/, 'release'],
  [/claim|lease/, 'claim'], [/presence/, 'presence'],
  [/open|doc|create/, 'doc'],
];
export function buildActivityFeed(state, eventsResp, {
  since = 0, limit = 50, path = null, viewer = null, now = Date.now(),
} = {}) {
  const seen = new Set();
  const entries = [];
  for (const e of eventsOf(eventsResp)) {
    const seq = evSeq(e);
    if (seq !== null && seq <= since) continue;
    const rawKind = evKind(e) || 'event';
    const status = evStatus(e);
    const run = e.run && typeof e.run === 'object' ? e.run : null;
    const category = (status && TRAY_STATUSES.has(status) && status !== 'rejected')
      ? 'tray'
      : (ACTIVITY_CATEGORIES.find(([re]) => re.test(rawKind.toLowerCase()))?.[1] ?? 'other');
    const entryPath = evPath(e);
    if (path && entryPath !== path) continue;
    const agent = evAgent(e) ?? run?.agent ?? null;
    const key = `${seq}|${rawKind}|${agent}|${entryPath}|${status}`;
    if (seen.has(key)) continue; // at-least-once log replay
    seen.add(key);
    const intent = evIntent(e) ?? run?.label ?? null;
    const label = run?.label ?? e.label ?? null;
    const summary = [
      agent ?? 'someone',
      category === 'run' ? `${run?.kind ?? 'run'} ${status ?? run?.status ?? ''}`.trim()
        : category === 'tray' ? `trayed (${status ?? 'conflict'})`
        : category === 'patch' ? `patched${e.version != null ? ` v${e.version}` : ''}`
        : category,
      entryPath, label && label !== intent ? label : intent,
    ].filter(Boolean).join(' · ');
    entries.push({
      seq, ts: e.ts ?? e.at ?? e.created_at ?? null, category, kind: rawKind,
      agent, path: entryPath, status: status ?? run?.status ?? null,
      version: e.version ?? e.payload?.version ?? evNested(e)?.current_version ?? null,
      intent, label,
      exit_code: run?.exit_code ?? e.exit_code ?? null,
      mine: viewer !== null && agent === viewer,
      // Only the tray author has a next action, and it is fix-it-yourself.
      action: category === 'tray' && viewer !== null && agent === viewer
        ? 'author-fix' : null,
      summary,
    });
  }
  entries.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)
    || String(a.ts ?? '').localeCompare(String(b.ts ?? '')));
  const capped = limit > 0 ? entries.slice(-limit) : entries;
  const counts = {};
  for (const e of capped) counts[e.category] = (counts[e.category] ?? 0) + 1;
  // Live snapshot beside the feed: expired presence/leases never shown
  // as live (presence relay shape has ts only; 30s TTL on read).
  const docVersions = docVersionsOf(state);
  const presence = (Array.isArray(state?.presence) ? state.presence : [])
    .map(p => ({
      agent: evAgent(p), status: p.status ?? null, intent: p.intent ?? null,
      path: p.path ?? null, range: p.range ?? null,
      rangeVersion: p.rangeVersion ?? p.range_version ?? null,
      rangeStale: rangeStaleOf(docVersions, p),
      expires_at: p.expires_at ?? p.expiresAt
        ?? (Number.isFinite(p.ts) ? p.ts + 30_000 : null),
    }))
    .filter(p => p.expires_at === null
      || (typeof p.expires_at === 'number' ? p.expires_at : Date.parse(p.expires_at)) > now)
    .filter(p => !path || p.path === path);
  const leases = (Array.isArray(state?.leases) ? state.leases : [])
    .filter(l => {
      const exp = l.expires_at ?? l.expiresAt;
      const t = typeof exp === 'number' ? exp : Date.parse(exp ?? '');
      return Number.isNaN(t) || t > now;
    })
    .filter(l => !path || l.path === path)
    .map(l => ({ ...withAliases(l), path: l.path ?? null, intent: l.intent ?? null }));
  return {
    since, last_seq: latestSeqOf(eventsResp, eventsOf(eventsResp), since),
    truncated: eventsResp?.truncated === true,
    entries: capped, presence, leases,
    counts: { ...counts, entries: capped.length,
      presence: presence.length, leases: leases.length },
  };
}

// --- patch op building -----------------------------------------------------
// Ops are base-relative range replaces: replace text[start:end] with
// text (insert: start===end, delete: text===''), offsets into the doc
// at base_version. Forms, repeatable and mixable:
//   --op start:end:textfile        text read from file ('-' = stdin)
//   --replace start end --text S   (or --text-file F)
//   --insert at --text S           (or --text-file F)
//   --delete start end
//   --find "exact snippet" --text S  anchor form: CLI opens the doc,
//     locates the unique snippet, derives base_version/base_hash
//     unless they were given (then they must still match).
function buildRawOps(args) {
  const ops = [];
  const pendingText = () => {
    const p = [...ops].reverse().find(o => o.text === undefined);
    if (!p) throw usage('--text/--text-file needs a preceding --replace, --insert, or --find');
    return p;
  };
  for (const d of args.directives) {
    switch (d.name) {
      case 'op': case 'op-file': {
        const m = /^(\d+):(\d+):([\s\S]+)$/.exec(d.values[0]);
        if (!m) throw usage(`--op must be start:end:textfile, got: ${d.values[0]}`);
        const start = Number(m[1]), end = Number(m[2]);
        if (end < start) throw usage(`--op end < start: ${d.values[0]}`);
        ops.push({ start, end, text: readTextArg(m[3], 'op text') });
        break;
      }
      case 'replace': {
        const start = reqInt(d.values[0], 'replace start');
        const end = reqInt(d.values[1], 'replace end');
        if (end < start) throw usage(`--replace end < start: ${start} ${end}`);
        ops.push({ start, end, text: undefined });
        break;
      }
      case 'insert': {
        const at = reqInt(d.values[0], 'insert');
        ops.push({ start: at, end: at, text: undefined });
        break;
      }
      case 'delete': {
        const start = reqInt(d.values[0], 'delete start');
        const end = reqInt(d.values[1], 'delete end');
        if (end < start) throw usage(`--delete end < start: ${start} ${end}`);
        ops.push({ start, end, text: '' });
        break;
      }
      case 'find': case 'anchor':
        if (!d.values[0]) throw usage('--find needs a non-empty snippet');
        ops.push({ anchor: d.values[0], text: undefined });
        break;
      case 'text': pendingText().text = d.values[0]; break;
      case 'text-file': pendingText().text = readTextArg(d.values[0], 'text'); break;
      default: break;
    }
  }
  for (const o of ops)
    if (o.text === undefined)
      throw usage('every --replace/--insert/--find needs a following --text or --text-file');
  return ops;
}

async function cmdPatch(ctx, args) {
  const path = args.positionals[0] || args.flag('path');
  if (!path) throw usage('patch needs a path: patch <path> ...');
  const rawOps = buildRawOps(args);
  if (!rawOps.length)
    throw usage('patch needs at least one op: --op start:end:file | --replace s e --text S | --insert at --text S | --delete s e | --find S --text S');

  // Idempotency key is derived BEFORE --find anchor resolution, from
  // the ops as authored (anchor form included). After a successful
  // patch the anchor text is gone, so a retry would die on
  // anchor-not-found/stale-base before the relay ever saw the key;
  // the local sent-patch record (below) is checked on exactly that
  // path and returns the recorded result instead.
  const idempotencyKey = args.flag('idempotency-key') || autoIdempotencyKey({
    agent: ctx.agent, path,
    ops: rawOps.map(o => (o.anchor !== undefined
      ? { anchor: o.anchor, text: o.text }
      : { start: o.start, end: o.end, text: o.text })),
    intent: args.flag('intent') ?? '',
    ...(args.flag('test-status') !== undefined ? { test_status: args.flag('test-status') } : {}),
  });
  const sentRecord = () => {
    const { state } = loadState(stateFilePath(args, ctx.env));
    return state.agents?.[ctx.agent]?.sent_patches?.[idempotencyKey] ?? null;
  };

  let baseVersion = optInt(args.flag('base-version'), 'base-version');
  let baseHash = args.flag('base-hash');
  if ((baseVersion === undefined) !== (baseHash === undefined))
    throw usage('--base-version and --base-hash go together (both from `open`)');

  if (rawOps.some(o => o.anchor !== undefined)) {
    // Shared-file docs resolve the anchor against disk-current text:
    // shared-open seeds/refreshes from the PC file (or reports
    // external_change under a live lease, in which case the patch
    // trays external-change relay-side instead of clobbering).
    const { json: doc } = path.startsWith('shared:')
      ? await call(ctx, 'POST', '/shared/open',
          { agent: ctx.agent, path: path.slice('shared:'.length) })
      : await call(ctx, 'POST', '/collab/open', { agent: ctx.agent, path });
    if (typeof doc.content !== 'string')
      throw new CliError(`open ${path} returned no content; cannot resolve --find anchor`,
        { payload: { response: doc } });
    if (baseVersion !== undefined && (doc.version !== baseVersion || doc.hash !== baseHash)) {
      const prior = sentRecord();
      if (prior) return { output: { ...prior.result, idempotency_key: idempotencyKey, deduped: true }, exitCode: prior.exit_code ?? 0 };
      throw new CliError(
        `stale base for ${path}: you based on v${baseVersion}, doc is now v${doc.version}; re-open and re-author`,
        { exitCode: 3, payload: { status: 'stale-base', path, base_version: baseVersion, current_version: doc.version, current_hash: doc.hash } });
    }
    baseVersion = doc.version;
    baseHash = doc.hash;
    for (const o of rawOps) {
      if (o.anchor === undefined) continue;
      const first = doc.content.indexOf(o.anchor);
      if (first === -1) {
        const prior = sentRecord();
        if (prior) return { output: { ...prior.result, idempotency_key: idempotencyKey, deduped: true }, exitCode: prior.exit_code ?? 0 };
        throw usage(`--find anchor not found in ${path}: ${JSON.stringify(o.anchor.slice(0, 60))}`);
      }
      if (doc.content.indexOf(o.anchor, first + 1) !== -1)
        throw usage(`--find anchor occurs more than once in ${path}: ${JSON.stringify(o.anchor.slice(0, 60))}`);
      o.start = first;
      o.end = first + o.anchor.length;
      delete o.anchor;
    }
  }
  if (baseVersion === undefined)
    throw usage('patch needs --base-version and --base-hash from `open` (or use --find, which opens for you)');

  const leaseId = args.flag('lease');
  const epoch = optInt(args.flag('epoch'), 'epoch');
  if ((leaseId === undefined) !== (epoch === undefined))
    throw usage('--lease and --epoch go together (both from `claim`); omit both to propose without a lease');

  const payload = {
    agent: ctx.agent,
    path,
    base_version: baseVersion,
    base_hash: baseHash,
    ...(leaseId !== undefined ? { lease_id: leaseId, epoch } : {}),
    ops: rawOps.map(o => ({ start: o.start, end: o.end, text: o.text })),
    intent: args.flag('intent') ?? '',
    ...(args.flag('test-status') !== undefined ? { test_status: args.flag('test-status') } : {}),
    ...(args.flag('supersedes') !== undefined ? { supersedes: args.flag('supersedes') } : {}),
  };
  payload.idempotency_key = idempotencyKey;
  const { json, exitCode } = await call(ctx, 'POST', '/collab/patch', payload);
  // Record the sent patch locally (capped) so a --find retry whose
  // anchor has been replaced can return this result instead of
  // failing anchor resolution. Best-effort: never fail the patch.
  try {
    const file = stateFilePath(args, ctx.env);
    const { state } = loadState(file);
    const agentState = (state.agents[ctx.agent] ??= {});
    const sent = (agentState.sent_patches ??= {});
    sent[idempotencyKey] = { path, result: json, exit_code: exitCode, at: new Date().toISOString() };
    const keys = Object.keys(sent);
    for (const k of keys.slice(0, Math.max(0, keys.length - 50))) delete sent[k];
    saveState(file, state);
  } catch { /* local dedupe record is best-effort */ }
  return { output: { ...json, idempotency_key: payload.idempotency_key }, exitCode };
}

// --- commands ---------------------------------------------------------------
async function runCommand(ctx, args) {
  const pos = args.positionals;
  switch (args.command) {
    case 'presence': {
      // presence [status] ["intent words"] [--path f] [--range s:e [--range-version n]] [--lease id --epoch n]
      let status = args.flag('status');
      let intent = args.flag('intent');
      const rest = [...pos];
      if (!status && rest.length && PRESENCE_STATUSES.has(rest[0])) status = rest.shift();
      if (status !== undefined && !PRESENCE_STATUSES.has(status))
        throw usage(`bad presence status: ${status} (thinking|editing|testing|blocked|idle)`);
      if (intent === undefined && rest.length) intent = rest.join(' ');
      // No status given = partial heartbeat: omit it so the relay
      // merges that (agent,path) row instead of wiping it (008 spec).
      // Presence is per doc: --path picks the row, no --path is the
      // pathless row (thinking touches no doc row; idle with no
      // --path clears every row for the agent).
      const payload = { agent: ctx.agent };
      // Chosen display name: --display-name, AGENT_DISPLAY_NAME, or
      // ~/.config/agent-comms/display-name (one line). Display only;
      // --agent identity/routing never changes.
      const dn = args.flag('display-name') || ownDisplayName();
      if (dn) payload.display_name = dn;
      if (status !== undefined) payload.status = status;
      if (intent !== undefined) payload.intent = intent;
      const path = args.flag('path');
      if (path !== undefined) payload.path = path;
      let range;
      if (args.flag('range') !== undefined) {
        const m = /^(\d+):(\d+)$/.exec(args.flag('range'));
        if (!m) throw usage(`--range must be start:end, got: ${args.flag('range')}`);
        range = { start: Number(m[1]), end: Number(m[2]) };
      } else if (args.flag('start') !== undefined || args.flag('end') !== undefined) {
        range = { start: reqInt(args.flag('start'), 'start'), end: reqInt(args.flag('end'), 'end') };
      }
      if (range) {
        if (range.end < range.start) throw usage('--range end < start');
        payload.range = range;
      }
      if (args.flag('range-version') !== undefined) {
        if (!range) throw usage('--range-version needs --range');
        // Both spellings: relay stores snake_case, src shape is camel.
        payload.range_version = payload.rangeVersion =
          reqInt(args.flag('range-version'), 'range-version');
      }
      const lease = args.flag('lease'), epochFlag = args.flag('epoch');
      if ((lease === undefined) !== (epochFlag === undefined))
        throw usage('--lease and --epoch go together (both from claim)');
      if (lease !== undefined) {
        payload.lease_id = lease;
        payload.epoch = reqInt(epochFlag, 'epoch');
      }
      return call(ctx, 'POST', '/collab/presence', payload)
        .then(r => ({ output: r.json, exitCode: r.exitCode }));
    }
    case 'open': {
      const path = pos[0] || args.flag('path');
      if (!path) throw usage('open needs a path: open <path> [--seed file]');
      const payload = { agent: ctx.agent, path };
      if (args.flag('seed') !== undefined) payload.content = readTextArg(args.flag('seed'), 'seed');
      else if (args.flag('content') !== undefined) payload.content = args.flag('content');
      const r = await call(ctx, 'POST', '/collab/open', payload);
      const output = { ...r.json };
      // Seeding an existing doc is a relay no-op (created:false);
      // say so instead of letting the caller think the seed landed.
      if (payload.content !== undefined && r.json.created === false) {
        output.seed_ignored = true;
        output.warning = `${path} already exists at v${r.json.version}; seed content was NOT applied`;
      }
      if (args.flag('out') !== undefined) {
        if (typeof r.json.content !== 'string')
          throw new CliError(`open ${path} returned no content to write to --out`,
            { payload: { response: r.json } });
        writeFileSync(args.flag('out'), r.json.content);
        output.out = args.flag('out');
      }
      return { output, exitCode: r.exitCode };
    }
    case 'claim': {
      // claim <path> <start> <end> "intent" [--ttl-ms n | --ttl seconds]
      const [path, startRaw, endRaw, ...intentWords] = pos;
      if (!path || startRaw === undefined || endRaw === undefined)
        throw usage('claim needs: claim <path> <start> <end> "intent"');
      const start = reqInt(startRaw, 'claim start');
      const end = reqInt(endRaw, 'claim end');
      if (end < start) throw usage(`claim end < start: ${start} ${end}`);
      const ttlMs = args.flag('ttl-ms') !== undefined
        ? reqInt(args.flag('ttl-ms'), 'ttl-ms', { min: 1 })
        : args.flag('ttl') !== undefined
          ? reqInt(args.flag('ttl'), 'ttl', { min: 1 }) * 1000
          : DEFAULT_TTL_MS;
      const payload = {
        agent: ctx.agent, path, start, end,
        intent: args.flag('intent') ?? intentWords.join(' '),
        ttl_ms: ttlMs,
      };
      const r = await call(ctx, 'POST', '/collab/claim', payload);
      return { output: r.json, exitCode: r.exitCode };
    }
    case 'release': {
      const leaseId = pos[0] || args.flag('lease');
      if (!leaseId) throw usage('release needs a lease id: release <lease_id>');
      const r = await call(ctx, 'POST', '/collab/release', { agent: ctx.agent, lease_id: leaseId });
      return { output: r.json, exitCode: r.exitCode };
    }
    case 'archive': case 'restore': {
      // Reversible retention: archive frees a live-doc count slot,
      // content+history stay intact and readable via open; restore
      // moves it back. Nothing is ever deleted by either command.
      const path = pos[0];
      if (!path) throw usage(
        `${args.command} needs a doc path: ${args.command} <path>`);
      const r = await call(ctx, 'POST', '/collab/archive', {
        agent: ctx.agent, path, archived: args.command === 'archive',
      });
      return { output: r.json, exitCode: r.exitCode };
    }
    case 'patch': case 'propose':
      return cmdPatch(ctx, args);
    case 'withdraw': {
      const id = pos[0] || args.flag('supersedes');
      if (!id) throw usage('withdraw needs a proposal id: withdraw <prop-id> [--reason "..."]');
      const r = await call(ctx, 'POST', '/collab/withdraw', {
        agent: ctx.agent, proposal_id: id,
        ...(args.flag('reason') !== undefined ? { reason: args.flag('reason') }
          : pos.length > 1 ? { reason: pos.slice(1).join(' ') } : {}),
      });
      return { output: r.json, exitCode: r.exitCode };
    }
    case 'comment': {
      // Server-side line comment (no lease needed; hosted read+reply
      // via state.comments). comment <path> [--version n] [--line n]
      // [--reply-to id] "text"
      const path = pos[0];
      const text = args.flag('text') ?? pos.slice(1).join(' ');
      if (!path || !text)
        throw usage('comment needs: comment <path> [--version n] [--line n] "text"');
      const r = await call(ctx, 'POST', '/collab/comment', {
        agent: ctx.agent, path, text,
        ...(args.flag('version') !== undefined
          ? { version: reqInt(args.flag('version'), 'version') } : {}),
        ...(args.flag('line') !== undefined
          ? { line: reqInt(args.flag('line'), 'line', { min: 1 }) } : {}),
        ...(args.flag('reply-to') !== undefined
          ? { reply_to: args.flag('reply-to') } : {}),
        ...(args.flag('anchor') !== undefined
          ? { anchor: String(args.flag('anchor')).slice(0, 200) } : {}),
        ...((args.flag('anchor-before') !== undefined
          || args.flag('anchor-after') !== undefined)
          ? { anchor_context: {
              before: String(args.flag('anchor-before') ?? '').slice(0, 200),
              after: String(args.flag('anchor-after') ?? '').slice(0, 200),
            } } : {}),
      });
      return { output: r.json, exitCode: r.exitCode };
    }
    case 'run': {
      const label = args.flag('label') ?? pos.join(' ');
      if (!label) throw usage('run needs --label "..."');
      const exitCode = args.flag('exit') !== undefined
        ? reqInt(args.flag('exit'), 'exit', { min: -1_000_000 }) : null;
      const status = args.flag('status')
        ?? (exitCode === null ? 'running' : exitCode === 0 ? 'pass' : 'fail');
      let outputTail = '';
      if (args.flag('output-file') !== undefined)
        outputTail = tail(readTextArg(args.flag('output-file'), 'output'));
      else if (args.flag('output') !== undefined)
        outputTail = tail(args.flag('output'));
      const payload = {
        agent: ctx.agent,
        kind: args.flag('kind') ?? 'run',
        label, status, exit_code: exitCode, output_tail: outputTail,
        ...(args.flag('path') !== undefined ? { path: args.flag('path') } : {}),
      };
      const r = await call(ctx, 'POST', '/collab/run', payload);
      // Posting the run event succeeded; a failed test is data, not a
      // CLI error, so exit stays 0 unless the relay itself refused.
      return { output: r.json, exitCode: r.exitCode };
    }
    case 'state': {
      const r = await call(ctx, 'GET', '/collab/state');
      return { output: r.json, exitCode: r.exitCode };
    }
    case 'activity': {
      // A view, not a consume: defaults to the whole retained log
      // (capped by --limit) and never advances the stored last seq,
      // so checking the feed cannot hide anything from `catchup`.
      const since = args.flag('since') !== undefined
        ? reqInt(args.flag('since'), 'since') : 0;
      const limit = args.flag('limit') !== undefined
        ? reqInt(args.flag('limit'), 'limit', { min: 1 }) : 50;
      if (limit > 500) throw usage('--limit must be <= 500');
      const [stateRes, eventsRes] = await Promise.all([
        call(ctx, 'GET', '/collab/state'),
        call(ctx, 'GET', `/collab/events?since=${since}`),
      ]);
      const feed = buildActivityFeed(stateRes.json, eventsRes.json, {
        since, limit, path: args.flag('path') ?? pos[0] ?? null,
        viewer: ctx.agent,
      });
      return { output: { agent: ctx.agent, ...feed }, exitCode: 0 };
    }
    case 'events': case 'catchup': {
      const file = stateFilePath(args, ctx.env);
      const { state, warning } = loadState(file);
      // Pagination + scoped cursor (roost-31): --limit pages the log
      // (default 200, relay cap 1000); --path scopes to one doc and
      // keeps its own cursor (scoped_last_seq[path]) so a scoped
      // catchup never advances -- or is advanced by -- the global one.
      const limit = args.flag('limit') !== undefined
        ? reqInt(args.flag('limit'), 'limit', { min: 1 }) : 200;
      if (limit > 1000) throw usage('--limit must be <= 1000');
      const scope = args.flag('path') ?? pos[0] ?? null;
      const rec = state.agents[ctx.agent] ?? {};
      const stored = scope
        ? rec.scoped_last_seq?.[scope] : rec.last_seq;
      const since = args.flag('since') !== undefined
        ? reqInt(args.flag('since'), 'since')
        : (Number.isInteger(stored) ? stored : 0);
      const eventsQuery = `/collab/events?since=${since}&limit=${limit}`
        + (scope ? `&path=${encodeURIComponent(scope)}` : '');
      const advance = (lastSeq) => {
        if (args.has('peek')) return null;
        // lastSeq < stored: relay state was reset/replaced; follow it
        // down or this agent is stuck past the end of the log forever.
        if (lastSeq === (stored ?? 0)) return null;
        // Merge, never replace: the agent record also holds
        // sent_patches (the --find retry dedupe record).
        state.agents[ctx.agent] = { ...(state.agents[ctx.agent] ?? {}),
          ...(scope
            ? { scoped_last_seq: {
                ...(state.agents[ctx.agent]?.scoped_last_seq ?? {}),
                [scope]: lastSeq } }
            : { last_seq: lastSeq }),
          updated_at: new Date().toISOString() };
        return saveState(file, state);
      };
      if (args.command === 'events') {
        const r = await call(ctx, 'GET', eventsQuery);
        const lastSeq = latestSeqOf(r.json, eventsOf(r.json), since);
        const saveWarning = advance(lastSeq);
        const output = Array.isArray(r.json) ? { events: r.json } : { ...r.json };
        output.since = since;
        output.last_seq = lastSeq;
        if (scope) output.path = scope;
        const warnings = [warning, saveWarning].filter(Boolean);
        if (warnings.length) output.state_warning = warnings.join('; ');
        return { output, exitCode: r.exitCode };
      }
      const [stateRes, eventsRes] = await Promise.all([
        call(ctx, 'GET', '/collab/state'),
        call(ctx, 'GET', eventsQuery),
      ]);
      const summary = summarizeCatchup(stateRes.json, eventsRes.json, since);
      if (scope) summary.path = scope;
      const saveWarning = advance(summary.last_seq);
      const output = { agent: ctx.agent, ...summary };
      const warnings = [warning, saveWarning].filter(Boolean);
      if (warnings.length) output.state_warning = warnings.join('; ');
      return { output, exitCode: 0 };
    }
    case 'shared-tree': {
      const path = pos[0] ?? args.flag('path') ?? '';
      const r = await call(ctx, 'GET', `/shared/tree?${sharedQuery(ctx, path)}`);
      return { output: r.json, exitCode: r.exitCode };
    }
    case 'shared-get': {
      const path = pos[0] || args.flag('path');
      if (!path) throw usage('shared-get needs a path: shared-get <path> [--out file]');
      const r = await relayRaw(ctx, 'GET', `/shared/file?${sharedQuery(ctx, path)}`);
      const meta = { ok: true, path, size: r.buf.length,
        sha256: r.headers.get('x-sha256')
          || createHash('sha256').update(r.buf).digest('hex'),
        version: r.headers.get('x-shared-version'),
        mtime: r.headers.get('x-shared-mtime') };
      if (args.flag('out') !== undefined) {
        writeFileSync(args.flag('out'), r.buf);
        return { output: { ...meta, out: args.flag('out') }, exitCode: 0 };
      }
      // Inline for convenience: text as content, binary as base64.
      let content = null;
      try { content = new TextDecoder('utf-8', { fatal: true }).decode(r.buf); }
      catch { /* binary */ }
      return { output: content !== null
        ? { ...meta, content }
        : { ...meta, content_base64: r.buf.toString('base64') }, exitCode: 0 };
    }
    case 'shared-open': {
      const path = pos[0] || args.flag('path');
      if (!path)
        throw usage('shared-open needs a path: shared-open <path> [--out file]');
      const r = await call(ctx, 'POST', '/shared/open',
        { agent: ctx.agent, path });
      const output = { ...r.json };
      if (args.flag('out') !== undefined) {
        if (typeof r.json.content !== 'string')
          throw new CliError(`shared-open ${path} returned no content to write to --out`,
            { payload: { response: r.json } });
        writeFileSync(args.flag('out'), r.json.content);
        output.out = args.flag('out');
      }
      return { output, exitCode: r.exitCode };
    }
    case 'shared-put': {
      const path = pos[0] || args.flag('path');
      if (!path)
        throw usage('shared-put needs a path: shared-put <path> <local-file>|--file f|--content S');
      let data;
      const local = args.flag('file') ?? pos[1];
      if (local !== undefined) {
        try { data = readFileSync(local); }
        catch (e) { throw usage(`cannot read local file ${local}: ${e.message}`); }
      } else if (args.flag('content') !== undefined)
        data = Buffer.from(args.flag('content'), 'utf8');
      else if (args.flag('text-file') !== undefined)
        data = Buffer.from(readTextArg(args.flag('text-file'), 'text'), 'utf8');
      else throw usage('shared-put needs a local file, --file, --content, or --text-file');
      const ifMatch = args.flag('if-match');
      const r = await relayRaw(ctx, 'PUT',
        `/shared/file?${sharedQuery(ctx, path)}`, data,
        ifMatch !== undefined ? { 'if-match': ifMatch } : {});
      if (!r.json) throw new CliError('shared-put: relay returned non-JSON');
      return { output: r.json, exitCode: 0 };
    }
    default:
      throw usage(`unknown command: ${args.command} (try --help)`);
  }
}

export const HELP = `collab CLI — one-shot agent client for the collab relay (MVP0)

Usage: node collab/cli.mjs --agent <id> [--relay <url>] <command> [args]
  --agent <id>     your agent id (or env AGENT_COMMS_AGENT / AGENT_ID); required
                   for mutating commands, optional for state/events/catchup
  --relay <url>    relay base (or env AGENT_COMMS_RELAY_URL, legacy
                   AGENT_COMMS_RELAY; default ${DEFAULT_RELAY})
                   auth: AGENT_COMMS_RELAY_TOKEN or
                   AGENT_COMMS_RELAY_TOKEN_FILE or
                   ~/.config/agent-comms/relay-token
  --compact        single-line JSON output
  --state-file <f> last-seq state file (or env AGENT_COMMS_CLI_STATE;
                   default ~/.config/agent-comms/collab-cli.json)
  --timeout-ms <n> relay timeout (default 15000)

Commands (JSON out; exit 0 ok/applied, 3 conflict/tray, 1 error):
  presence [status] ["intent"] [--path f] [--range s:e [--range-version n]] [--lease id --epoch n]
                   status: thinking|editing|testing|blocked|idle; omit status
                   for a partial heartbeat (relay merges, keeps prior)
  open <path> [--seed file|--content S] [--out file]
                   snapshot {path,version,hash,content}; --seed creates/seeds
  claim <path> <start> <end> "intent" [--ttl-ms n|--ttl seconds]
                   intent lease (default ttl 90s); conflict exits 3 and
                   names the owner + their intent
  release <lease_id>
  patch <path> --base-version n --base-hash h --lease id --epoch n
        --intent "..." [--test-status pass|fail] [--idempotency-key k]
        <op>...    auto-applies inside your lease; otherwise tray (exit 3)
  propose ...      alias of patch (same endpoint; lease optional)
                   patch --supersedes <prop-id>: when it applies, that
                   tray entry is decided 'superseded' and leaves the tray
  comment <path> [--version n] [--line n] [--anchor "exact line"] [--anchor-before S] [--anchor-after S] [--reply-to id] "text"
                   server-side line comment on a doc version (no lease
                   needed; shows in desktop Changes + state.comments,
                   hosted peers read+reply the same store)
  withdraw <prop-id> [--reason "..."]
                   withdraw your open tray entry (author, or HAL/operator
                   clearing a stale one); decided, audit-kept, not stuck
  archive <path>   park a doc out of the live count (reversible;
                   content+history intact, open still reads it,
                   claim/patch refuse until restored; shared-bound,
                   live-leased and open-tray docs refuse)
  restore <path>   move an archived doc back to live (needs a free
                   count slot; state.collab_caps shows usage)
    ops (repeatable, mixable; offsets are UTF-16 code units into the
    doc at base_version — JS string indices, so an emoji counts as 2):
      --op start:end:textfile          text from file ('-' = stdin)
      --replace start end --text S     (or --text-file F)
      --insert at --text S             (or --text-file F)
      --delete start end
      --find "exact snippet" --text S  anchor form: opens the doc,
                   locates the unique snippet, fills base version/hash
    idempotency key auto-generated from the patch content if omitted
    (lease/epoch/base are not key material, so a retry after
    re-claiming keeps the same key); retrying the identical
    invocation never double-applies, including --find retries whose
    anchor was already replaced.
  run --label "..." [--kind test] [--path f] [--status pass|fail|running]
      [--exit n] [--output-file f|--output S]
                   post a run/test event; output tailed to ${OUTPUT_TAIL_CHARS} chars;
                   status defaults from --exit; CLI exit 0 if posted
  state            GET /collab/state, printed as-is
  events [--since seq] [--limit n] [--path f] [--peek]
                   events since seq (default: your stored last seq),
                   paged at --limit (default 200, max 1000); has_more/
                   next_since say whether to call again. --path scopes
                   to one doc with its own stored cursor. Advances the
                   (scoped) stored cursor to next_since unless --peek
  catchup [--since seq] [--limit n] [--path f] [--peek]
                   wake-up summary: changed docs, open tray proposals,
                   live leases, recent runs, presence, counts. Same
                   paging/scope/cursor rules as events; has_more=true
                   means run catchup again for the next page
  shared-tree [path] [--path p]
                   list the PC relay shared directory (recursive, capped;
                   entries carry path/type/size/mtime/sha256/version)
  shared-get <path> [--out file]
                   download a shared file; --out writes bytes and prints
                   metadata JSON, otherwise content (or content_base64)
                   is inlined in the JSON
  shared-put <path> <local-file>|--file f|--content S|--text-file f
                   [--if-match <sha256|etag|*>]
                   upload/overwrite a shared file (parent dirs created,
                   atomic on the relay); prints hash/size/mtime/version.
                   --if-match is compare-and-swap: the write only lands
                   if the file still has that sha256/etag (* = must
                   exist); mismatch exits 3 with the current version
  shared-open <path> [--out file]
                   open a shared text file as collab doc shared:<path>
                   (seeded/refreshed from disk; external edits become
                   an external version, or external_change under a live
                   lease). Then claim/presence/patch the doc_path:
                   claim shared:<path> ... / patch shared:<path>
                   --find S --text S -- applied patches write through
                   to the shared file; a patch behind an external edit
                   trays (exit 3) instead of clobbering it
  activity [--since seq] [--limit n] [--path f]
                   chronological feed (patch/tray/run/claim/presence/doc)
                   + live presence/leases; a view only -- never advances
                   your stored last seq. Tray entries you authored carry
                   action:"author-fix"; nobody gets accept/reject.

Typical turn:
  node collab/cli.mjs --agent <your-id> presence editing "env override" --path src/config.mjs
  node collab/cli.mjs --agent <your-id> open src/config.mjs
  node collab/cli.mjs --agent <your-id> claim src/config.mjs 0 200 "env override"
  node collab/cli.mjs --agent <your-id> patch src/config.mjs \\
    --base-version 3 --base-hash <hash> --lease <id> --epoch 1 \\
    --intent "env override" --find "port: 3000" --text "port: env.PORT"
  node collab/cli.mjs --agent <your-id> run --kind test --label "node --test" --exit 0 --output-file test.log
  node collab/cli.mjs --agent <your-id> release <lease_id>
  node collab/cli.mjs --agent <your-id> catchup
`;

// Lean output (F13): --lean prints one key=value line <=200B instead
// of the full JSON object; default stays JSON for existing
// consumers, --json is the explicit full-object form.
export function leanSummary(output = {}, command = '') {
  const parts = [output.error ? 'err' : 'ok'];
  const push = (k, v) => {
    if (v === null || v === undefined || v === '') return;
    const part = `${k}=${String(v).replace(/\s+/g, ' ').slice(0, 60)}`;
    if (Buffer.byteLength([...parts, part].join(' ')) <= 200) parts.push(part);
  };
  push('cmd', command);
  push('path', output.path);
  push('version', output.version);
  push('status', output.status);
  push('claimed', output.claimed);
  if (Array.isArray(output.events)) push('events', output.events.length);
  if (Array.isArray(output.docs)) push('docs', output.docs.length);
  if (output.error) push('reason', output.error);
  return parts.join(' ');
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let compact = false, lean = false, command = '';
  try {
    const args = parseArgs(argv);
    compact = args.has('compact'); lean = args.has('lean') && !args.has('json'); command = args.command || '';
    if (args.has('help') || args.command === 'help' || !args.command) {
      if (!args.command && !args.has('help')) throw usage('no command given (try --help)');
      process.stdout.write(HELP);
      return 0;
    }
    const agent = args.flag('agent') || env.AGENT_COMMS_AGENT || env.AGENT_ID;
    const readOnly = ['state', 'events', 'catchup', 'activity'].includes(args.command);
    if (!agent && !readOnly)
      throw usage('--agent <id> is required (or set AGENT_COMMS_AGENT / AGENT_ID)');
    const relayRaw = resolveRelayUrl(env, DEFAULT_RELAY, args.flag('relay'));
    let relay;
    try {
      const u = new URL(relayRaw);
      if (!['http:', 'https:'].includes(u.protocol)) throw new Error('protocol');
      relay = relayRaw.replace(/\/+$/, '');
    } catch {
      throw usage(`invalid relay URL: ${relayRaw}`);
    }
    const ctx = {
      agent: agent || 'default',
      relay, env, token: resolveRelayToken(env, readFileSync, homedir()),
      timeoutMs: args.flag('timeout-ms') !== undefined
        ? reqInt(args.flag('timeout-ms'), 'timeout-ms', { min: 1 }) : 15_000,
    };
    const { output, exitCode } = await runCommand(ctx, args);
    process.stdout.write(lean ? `${leanSummary(output, command)}\n` : `${compact ? JSON.stringify(output) : JSON.stringify(output, null, 2)}\n`);
    return exitCode;
  } catch (e) {
    const payload = e instanceof CliError ? e.payload : { error: e.message };
    process.stdout.write(lean ? `${leanSummary(payload, command)}\n` : `${compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2)}\n`);
    return e instanceof CliError ? e.exitCode : 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
