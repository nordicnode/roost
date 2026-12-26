// R6 lane C: research source_url javascript: XSS.
// Packet claims are agent-controlled and were rendered as
// <a href="esc(source_url)"> on Android + desktop: esc stops
// attribute breakout, not a javascript: href, which would run
// in the app page (Android: native bridge + token proxy).
// Fix layers: https-only link render (both clients), non-https
// dropped/refused in pc-relay/research-api, native relayFetch
// route allowlist, https-only external navigation.
// CSP script-src stays 'unsafe-inline' (PARTIAL): the app is
// one inline <script> in the canonical-synced index.html;
// 'self' was verified to match file:// subresources, but
// extracting app.js breaks canonical sync (SURFACES carries
// only index.html) and concurrent Android lanes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync }
  from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { httpsSourceUrl, sanitizePacketUrls, packetUrlErrors,
  planView, launchResearch, submitPacketShared, agentId }
  from '../pc-relay/research-api.mjs';
import * as swarm from '../src/research-swarm.mjs';
import { androidVersion, androidBuildVersion, sanitized } from './helpers/hygiene.mjs';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const android = read('../android/assets/index.html');
const desktop = read('../desktop/agent-room.mjs');
const proxy = read('../android/src/app/roost/RelayProxy.java');
const clients = read('../android/src/app/roost/RoostClients.java');
const build = read('../android/build.sh');

const HOSTILE = [
  'javascript:alert(1)', 'JaVaScRiPt:alert(1)',
  '  javascript:alert(1)', '\tjavascript:alert(1)',
  'data:text/html,<script>alert(1)</script>',
  'http://example.org/x', '//example.org/x',
  'https://user:pass@example.org/x', 'not-a-url', '', null,
  'vbscript:msgbox', 'file:///etc/passwd',
];

function extract(src, start, end, prelude) {
  const a = src.indexOf(start), b = src.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `extract ${start}`);
  return new Function(prelude + src.slice(a, b) +
    '; return { safeHttpsUrl: typeof safeHttpsUrl!=="undefined"?safeHttpsUrl:undefined,' +
    ' researchHttpsUrl: typeof researchHttpsUrl!=="undefined"?researchHttpsUrl:undefined,' +
    ' researchSourceHtmlA: typeof researchSourceHtmlA!=="undefined"?researchSourceHtmlA:undefined,' +
    ' researchSourceHtml: typeof researchSourceHtml!=="undefined"?researchSourceHtml:undefined };')();
}
const escFn = `const esc=s=>String(s??'').replace(/[&<>"']/g,` +
  `c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));` +
  `const jobEsc=esc;`;

test('android: hostile source_url never becomes a link', () => {
  const f = extract(android, 'function safeHttpsUrl',
    'function researchSeatHtmlA', escFn);
  for (const u of HOSTILE) assert.equal(f.safeHttpsUrl(u), '', String(u));
  assert.equal(f.safeHttpsUrl('https://example.org/a?b=1'),
    'https://example.org/a?b=1');
  const bad = f.researchSourceHtmlA(
    { source_url: 'javascript:alert(1)', source_title: 'Click <b>me</b>' });
  assert.ok(!bad.includes('<a '), bad);
  assert.ok(!bad.toLowerCase().includes('javascript:'), bad);
  assert.ok(bad.includes('Click &lt;b&gt;me&lt;/b&gt;'), bad);
  const good = f.researchSourceHtmlA(
    { source_url: 'https://example.org/x', source_title: 'Paper' });
  assert.equal(good, '<a class="research-source" href="https://example.org/x">Paper</a>');
  // No raw source_url href sink left anywhere in the asset.
  assert.ok(!android.includes("esc(c.source_url)"));
});

test('desktop: hostile source_url / GH url never becomes a link', () => {
  const f = extract(desktop, 'function researchHttpsUrl',
    'function researchMdHtml', escFn);
  for (const u of HOSTILE) assert.equal(f.researchHttpsUrl(u), '', String(u));
  const bad = f.researchSourceHtml(
    { source_url: 'javascript:alert(1)', source_title: 'T' });
  assert.ok(!bad.includes('<a '), bad);
  assert.ok(!desktop.includes('jobEsc(c.source_url)'));
  assert.ok(!desktop.includes('jobEsc(j.external.url)+\'"'));
  assert.ok(desktop.includes('researchHttpsUrl(j.external.url)'));
  // Synthesis markdown linkify is https-only too.
  assert.ok(!desktop.includes('(https?:'));
});

test('research-api: non-https dropped on view, refused on submit', () => {
  for (const u of HOSTILE) assert.equal(httpsSourceUrl(u), '', String(u));
  assert.equal(httpsSourceUrl('https://example.org/x'),
    'https://example.org/x');
  const dirty = { claims: [
    { claim: 'a', source_url: 'javascript:alert(1)' },
    { claim: 'b', source_url: 'http://example.org/x' },
    { claim: 'c', source_url: 'https://example.org/y' }] };
  const clean = sanitizePacketUrls(dirty);
  assert.deepEqual(clean.claims.map(c => c.source_url),
    ['', '', 'https://example.org/y']);
  assert.equal(dirty.claims[0].source_url, 'javascript:alert(1)',
    'input not mutated');
  assert.equal(packetUrlErrors(dirty).length, 2);
  assert.equal(packetUrlErrors(clean).length, 2); // '' still not https

  const dir = mkdtempSync(join(tmpdir(), 'roost-xss-'));
  const { plan } = launchResearch(dir, swarm, {
    question: 'How does Roman concrete stay durable in seawater?',
    intent: 'pure-research', seats: 3 });
  const seat = plan.seats[0];
  const mk = url => ({ seat_id: seat.seat_id, agent: seat.agent,
    question_id: plan.id, subagents: 2,
    claims: [0, 1].map(j => ({ claim: `c${j}`, source_title: 'S',
      source_url: j ? 'https://b.example.org/x' : url,
      source_date: '2025', kind: j ? 'measured' : 'spec',
      applicability: 'applies', confidence: 'high' })),
    recommendations: ['do it'], open_questions: [] });
  for (const url of ['javascript:alert(1)', 'http://a.example.org/x']) {
    const r = submitPacketShared(dir, swarm, plan.id, mk(url),
      agentId(seat.agent));
    assert.equal(r.ok, false, url);
    assert.ok(r.errors.some(e => e.includes('https')), r.errors);
    assert.ok(!existsSync(join(dir, 'research', plan.id, 'packets',
      seat.seat_id + '.json')), 'refused packet writes nothing');
  }
  // Legacy packet already on disk: view drops the URL even
  // though swarm validation accepts http.
  const pdir = join(dir, 'research', plan.id, 'packets');
  mkdirSync(pdir, { recursive: true });
  writeFileSync(join(pdir, seat.seat_id + '.json'),
    JSON.stringify(mk('http://a.example.org/x')));
  const view = planView(dir, plan.id, swarm);
  const shown = view.seats.find(s => s.seat_id === seat.seat_id);
  assert.equal(shown.packet.claims[0].source_url, '');
  assert.equal(shown.packet.claims[1].source_url,
    'https://b.example.org/x');
  assert.equal(view.domains, 1, 'http domain not counted');
});

test('native relayFetch: route allowlist covers app, nothing else', () => {
  const routes = new Set([...proxy.matchAll(/"((?:GET|POST) [^"]+)"/g)]
    .map(m => m[1]));
  assert.ok(routes.size >= 20, [...routes].join(','));
  for (const r of ['GET /backlog', 'POST /backlog', 'POST /history',
    'GET /publish', 'POST /jobs/approve', 'POST /research/submit',
    'POST /research/synthesize', 'GET /admin', 'POST /collab/delete'])
    assert.ok(!routes.has(r), r);
  assert.ok(proxy.includes('!routeOk(method, path)'));
  // Every route literal the Android JS calls must be allowlisted
  // (method from the call options, default GET), or this fix
  // would break the app it protects.
  const calls = [...android.matchAll(
    /(?:apiJson|api|collabPost)\(\s*'(\/[^'?]+)[^']*'(?:\s*,\s*\{[^}]*?method:\s*'POST')?/g)];
  assert.ok(calls.length >= 20, `calls ${calls.length}`);
  for (const [, path] of calls) {
    const post = routes.has('POST ' + path), get = routes.has('GET ' + path);
    assert.ok(post || get, `route not allowlisted: ${path}`);
  }
  // External navigation https-only; no http hand-off remains.
  assert.ok(clients.includes('url.startsWith("https://")'));
  assert.ok(!clients.includes('url.startsWith("http://")'));
});

test('android CSP + version stay pinned (script-src PARTIAL)', () => {
  assert.ok(android.includes("default-src 'none'"));
  assert.ok(sanitized(android).includes(
    'connect-src https://relay.example.invalid;')); // sanitizer map
  assert.ok(!/script-src[^;"]*(https?:|\*)/.test(android),
    'no remote/wildcard script source');
  assert.ok(build.includes(`--version-name ${androidBuildVersion()}`));
  assert.ok(android.includes(`ANDROID_VERSION = '${androidVersion()}'`));
  assert.ok(android.includes(`id=\"app-ver\">${androidVersion()}<`));
});
