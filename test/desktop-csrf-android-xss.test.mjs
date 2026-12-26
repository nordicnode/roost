// CSRF/XSS fold (roost-41, Ten slice-desktop-csrf-android-xss,
// generator shared roost-dev/security-csrf-xss-ten.mjs, 19/19 proof).
// Desktop: Host/Origin/Sec-Fetch-Site guard + JSON-only mutations
// (simple-request CSRF as Operator + DNS rebinding), fileHtml mime/data
// validation. Android: msgHtml validation + CSP + native relay pin +
// scheme filter/bridge strip. Boots the real desktop on a scratch
// port/HOME with a dead relay; no live relay/PC touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sanitized } from './helpers/hygiene.mjs';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const desktop = read('../desktop/agent-room.mjs');
const index = read('../android/assets/index.html');
const bridge = read('../android/src/app/roost/RoostBridge.java');
const clients = read('../android/src/app/roost/RoostClients.java');

test('android: CSP + img validation + native pins present', () => {
  assert.ok(index.includes("default-src 'none'"));
  assert.ok(sanitized(index).includes(
    'connect-src https://relay.example.invalid;')); // sanitizer map
  assert.ok(index.includes('f.data && dataOk'));
  assert.ok(!index.includes(';base64,${f.data}"'), 'raw f.data sink gone');
  assert.ok(bridge.includes('return; // token only ever goes to the funnel'));
  assert.ok(clients.includes('removeJavascriptInterface("RoostNative")'));
  assert.ok(clients.includes('url.startsWith("https://")'));
});

test('desktop: guard + fileHtml validation present, regex intact', () => {
  assert.ok(desktop.includes('function requestGuard(req)'));
  assert.ok(desktop.includes('AGENT_ROOM_ALLOWED_HOSTS'));
  // $& in the mime regex must survive splicing literally (a plain
  // string-replace generator expands it into the matched text).
  assert.ok(desktop.includes('mimeOk=/^[a-z0-9!#$&^_.+-]+'));
  assert.ok(desktop.includes('src="\'+esc(href)+\'"'));
});

test('desktop server refuses CSRF/rebinding, allows same-origin', async () => {
  const home = mkdtempSync(join(tmpdir(), 'roost-csrf-'));
  const PORT = 18766;
  const child = spawn('node',
    [new URL('../desktop/agent-room.mjs', import.meta.url).pathname], {
      env: { ...process.env, HOME: home,
        AGENT_ROOM_PORT: String(PORT), AGENT_ROOM_NO_OPEN: '1',
        AGENT_COMMS_RELAY_URL: 'http://127.0.0.1:9',
        AGENT_COMMS_RELAY_TOKEN: 'test-only' },
      stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', d => log += d);
  child.stderr.on('data', d => log += d);
  const req = (method, path, headers = {}, body) => new Promise(
    (resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: PORT, path,
        method, headers }, res => { res.resume();
          res.on('end', () => resolve(res.statusCode)); });
      r.on('error', reject);
      if (body) r.write(body);
      r.end();
    });
  try {
    for (let i = 0; i < 50 && !log.includes('Roost http'); i++)
      await new Promise(r => setTimeout(r, 100));
    assert.ok(log.includes('Roost http'), 'boots: ' + log);
    assert.equal(await req('GET', '/', { host: 'evil.example' }), 403);
    assert.equal(await req('GET', '/api/messages',
      { host: 'evil.example' }), 403);
    assert.equal(await req('GET', '/', { host: `127.0.0.1:${PORT}` }), 200);
    const funnelHost = index.match(/FUNNEL_HOST = '([^']+)'/)[1];
    assert.equal(await req('GET', '/', { host: funnelHost }), 200);
    assert.equal(await req('POST', '/api/send',
      { 'content-type': 'text/plain' },
      JSON.stringify({ target: 'chat', text: 'pwned' })), 403);
    assert.equal(await req('POST', '/api/send',
      { 'content-type': 'application/json',
        origin: 'https://evil.example' },
      JSON.stringify({ target: 'chat', text: 'pwned' })), 403);
    assert.equal(await req('POST', '/api/clear',
      { 'content-type': 'application/json',
        'sec-fetch-site': 'cross-site' }, '{}'), 403);
    assert.equal(await req('POST', '/api/clear',
      { 'content-type': 'application/json',
        origin: `http://127.0.0.1:${PORT}`,
        'sec-fetch-site': 'same-origin' },
      JSON.stringify({ target: 'chat' })), 200);
  } finally { child.kill('SIGKILL'); }
});
