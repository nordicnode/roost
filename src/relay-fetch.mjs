// Proxy-aware relay fetch (UX/CLI PDF F11, PR-6, lane F 2026-12-25).
// Canonical module. collab/cli.mjs carries a byte-identical inline
// copy of the core block below (it is published as a single file in
// the canonical manifest, so it cannot import ../src/*);
// tools/research-swarm.mjs imports this module directly.
// test/uxcli-lane-f.test.mjs enforces the copy + proxy behaviour.
//
// Rule: CONNECT-tunnel when HTTPS_PROXY/https_proxy (https:) or
// HTTP_PROXY/http_proxy (http:) is set and the host is not in
// NO_PROXY/no_proxy. Loopback always bypasses (local relay).
// *.ts.net keeps the established Roost special case: the runtime
// egress proxy port is rewritten to the tunnel proxy port 3130
// (peer/agent-peer.mjs + hal-listener.mjs tunnelProxyFor), because
// the ordinary egress proxy cannot reach the tailnet. Every other
// proxied host uses the proxy exactly as given — that is the F11
// fix: previously only *.ts.net tunnelled and collab/research used
// bare fetch, so any other proxied relay failed ENOTFOUND.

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
