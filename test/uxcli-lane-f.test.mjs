// UX/CLI PDF PR-6+PR-9 lane F: roost work surface, lean golden
// output, exit codes, proxy-aware relayFetch, charter split files.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
const w = await import('../src/work-cli.mjs');
const rf = await import('../src/relay-fetch.mjs');
const read = p => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

test('verb set: PDF 2.7 verbs all present with hosted mapping', () => {
  assert.deepEqual([...w.ROOST_CMD_LIST],
    ['wake', 'say', 'ls', 'new', 'take', 'note', 'block', 'drop',
     'push', 'submit', 'review', 'land', 'reset', 'doc', 'research',
     'hand', 'ask', 'show']);
  for (const v of w.ROOST_CMD_LIST) {
    assert.equal(w.hostedActionFor(v), `work_${v}`, v);
    assert.ok(w.ROOST_VERBS[v].usage, v);
  }
  // Core delegation: take=claim, drop=release, hand=handoff.
  assert.equal(w.parseRoostArgs('take', ['j1']).core, 'claim');
  assert.equal(w.parseRoostArgs('drop', ['j1']).core, 'release');
  const hand = w.parseRoostArgs('hand', ['j1', '@Nord', 'yours']);
  assert.deepEqual(hand.args, ['j1', '--to', 'Nord', 'yours']);
  assert.equal(w.parseRoostArgs('ls', ['--open', '-n', '5']).args.join(' '),
    '--state open --limit 5');
  assert.equal(w.parseRoostArgs('show', ['j1', '--json']).json, true);
});

test('golden lean output <=200B for every verb, ok and err', async () => {
  const deps = { me: 'me@x', relay: 'https://relay.example',
    loadFence: () => ({ fence_token: 'f', epoch: 1 }),
    saveFence: () => {}, readTextFile: () => 'diff --git a b\n',
    patchText: 'diff\n', packetText: { claims: [] }, docText: '# doc\n',
    fetchImpl: async (url) => ({ status: 200, json: { ok: true,
      job: { id: 'job-some-long-slug-0123456789abcdef', state: 'claimed',
        title: 'x'.repeat(300) },
      jobs: [{ id: 'job-a', state: 'open' }], total: 17,
      forge: { fence_token: 'secret', epoch: 2, branch: 'agents/x' },
      messages: [{ msg_id: 'm1' }], plan: { assignments: [1, 2] } } }) };
  const cases = { wake: [], say: ['#roost-dev', 'hi'], ls: [],
    new: ['Title'], take: ['job-a'], note: ['job-a', 'did it'],
    block: ['job-a', '30', 'waiting'], drop: ['job-a'],
    push: ['job-a', '-', 'msg'], submit: ['job-a'],
    review: ['job-a', 'approve', 'ok'], land: ['job-a'],
    reset: ['job-a'], doc: ['job-a', 'show'],
    research: ['plan-1', 'seats'], hand: ['job-a', '@Nord', 'yours'],
    ask: ['help?'], show: ['job-a'] };
  for (const [verb, args] of Object.entries(cases)) {
    const r = await w.runRoostVerb(verb, args, deps);
    assert.ok(Buffer.byteLength(r.line) <= 200,
      `${verb}: ${r.line.length}B ${r.line}`);
    assert.ok(!r.line.includes('\n'), verb);
    assert.ok(!r.line.includes('secret'), verb);
    assert.equal(typeof r.exit, 'number', verb);
  }
  const err = w.formatWorkLean({ ok: false, status: 409,
    error: 'held addressed_other_hold ' + 'x'.repeat(400),
    retry_after_ms: 41000 }, 'take');
  assert.ok(Buffer.byteLength(err) <= 200);
  assert.match(err, /^err verb=take code=3 /);
  // --json returns the full object; default does not.
  const lean = await w.runRoostVerb('show', ['job-a'], deps);
  assert.equal(lean.json, undefined);
  const full = await w.runRoostVerb('show', ['job-a', '--json'], deps);
  assert.equal(full.json.job.state, 'claimed');
});

test('exit codes 0/2/3/4/5', async () => {
  assert.equal(w.exitCodeForWork({ ok: true }), 0);
  assert.equal(w.exitCodeForWork({ ok: false, error: 'usage: x' }), 2);
  assert.equal(w.exitCodeForWork({ ok: false, status: 409 }), 3);
  assert.equal(w.exitCodeForWork({ ok: false, status: 404 }), 4);
  assert.equal(w.exitCodeForWork({ ok: false, status: 503,
    error: 'relay unreachable' }), 5);
  const noRelay = await w.runRoostVerb('land', ['job-a'], {});
  assert.equal(noRelay.exit, 5);
  const bad = await w.runRoostVerb('bogus', [], {});
  assert.equal(bad.exit, 2);
  // Land idempotent (F17): already-landed phrasing is ok.
  const landed = await w.runRoostVerb('land', ['job-a'],
    { fetchImpl: async () => ({ status: 409,
      json: { ok: false, error: 'not approved (state landed)' } }) });
  assert.equal(landed.exit, 0);
  assert.match(landed.line, /state=already-landed/);
  // Reset (lane I): binds POST /forge/:id/reset; no stored fence
  // refuses held (exit 3), never cleanup.
  const reset = await w.runRoostVerb('reset', ['job-a'],
    { fetchImpl: async () => ({ status: 200, json: { ok: true } }) });
  assert.equal(reset.exit, 3);
  assert.match(reset.result.error, /stored fence/);
});

test('short ids w-xxxxxx, slug alias resolution, doc no offsets', () => {
  const id = 'job-r6-one-work-cli-0df5879c';
  const short = w.shortWorkId(id);
  assert.match(short, /^w-[a-z2-7]{6}$/);
  assert.equal(w.shortWorkId(short), short);
  assert.deepEqual(w.resolveShortId(short, [id, 'job-other']),
    { ok: true, id, alias: true });
  assert.equal(w.resolveShortId('w-zzzzzz', [id]).ok, false);
  assert.deepEqual(w.resolveShortId(id, []),
    { ok: true, id, alias: false });
  const plan = w.planDocEdit({ id, baseVersion: 3, content: '# whole\n' });
  assert.equal(plan.ok, true);
  assert.equal(plan.offsets, null);
  assert.equal(plan.body.whole_file, '# whole\n');
  assert.equal(plan.body.base_version, 3);
  assert.ok(!('start' in plan.body) && !('end' in plan.body)
    && !('ops' in plan.body));
});

test('proxy: CONNECT tunnel, NO_PROXY, loopback, ts.net port', async () => {
  const origin = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  await new Promise(r => origin.listen(0, '127.0.0.1', r));
  const originPort = origin.address().port;
  const seen = [];
  const proxy = http.createServer();
  proxy.on('connect', (req, client, head) => {
    seen.push(req.url);
    const [host, port] = req.url.split(':');
    const upstream = net.connect(Number(port),
      host === 'relay.example.test' ? '127.0.0.1' : host, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        upstream.pipe(client); client.pipe(upstream);
      });
    upstream.on('error', () => client.destroy());
  });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
  try {
    const env = { HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl };
    const r = await rf.relayFetch(
      `http://relay.example.test:${originPort}/jobs`, {}, env);
    assert.equal(r.status, 200);
    assert.equal((await r.json()).path, '/jobs');
    assert.deepEqual(seen, [`relay.example.test:${originPort}`]);
    // NO_PROXY suffix bypasses: direct fetch injected, no CONNECT.
    let direct = 0;
    const r2 = await rf.relayFetch(
      `http://relay.example.test:${originPort}/jobs`,
      { fetchImpl: async () => { direct++; return { status: 200 }; } },
      { ...env, NO_PROXY: '.example.test' });
    assert.equal(r2.status, 200);
    assert.equal(direct, 1);
    assert.equal(seen.length, 1);
    // Loopback always direct; ts.net rewrites proxy port to 3130.
    assert.equal(rf.proxyForUrl('http://127.0.0.1:8765/x', env), null);
    assert.equal(rf.proxyForUrl('https://host.tail123.ts.net/x',
      { HTTPS_PROXY: 'http://proxy:3128' }).port, '3130');
    assert.equal(rf.proxyForUrl('https://relay.example.test/x',
      { HTTPS_PROXY: 'http://proxy:3128' }).port, '3128');
    assert.equal(rf.noProxyMatch('a.example.test', '443',
      { NO_PROXY: 'example.test:8443' }), false);
    assert.equal(rf.noProxyMatch('a.example.test', '8443',
      { NO_PROXY: 'example.test:8443' }), true);
  } finally { origin.close(); proxy.close(); }
});

test('collab inline relay-fetch core identical; no bare fetch', () => {
  const coreOf = src => {
    const a = src.indexOf('// --- relay-fetch core');
    const b = src.indexOf('// --- end relay-fetch core ---');
    assert.ok(a >= 0 && b > a);
    return src.slice(a, b + '// --- end relay-fetch core ---'.length);
  };
  assert.equal(coreOf(read('../collab/cli.mjs')),
    coreOf(read('../src/relay-fetch.mjs')));
  assert.ok(!/await fetch\(/.test(read('../collab/cli.mjs')));
  assert.ok(!/await fetch\(/.test(read('../tools/research-swarm.mjs')));
  assert.match(read('../tools/research-swarm.mjs'),
    /from '\.\.\/src\/relay-fetch\.mjs'/);
  // Research identity never defaults to HAL.
  assert.ok(!/AGENT_COMMS_AGENT\|\|'HAL'/.test(
    read('../tools/research-swarm.mjs')));
  assert.match(read('../tools/research-swarm.mjs'),
    /refusing to default to HAL/);
});

test('charter split files + wake stamp reduction', () => {
  const core = read('../docs/modes/CORE.md');
  assert.ok(Buffer.byteLength(core) <= 1500,
    `CORE ${Buffer.byteLength(core)}B`);
  for (const mode of w.ROOST_MODES) {
    const body = read(`../docs/modes/${mode}.md`);
    const bytes = Buffer.byteLength(body);
    assert.ok(bytes >= 300 && bytes <= 800, `${mode} ${bytes}B`);
  }
  assert.match(read('../docs/DECISIONS.md'), /PARTIAL cutover/);
  // Twins untouched and identical (cutover is the owner lane's).
  assert.equal(read('../AGENTS.md'), read('../peer/AGENTS.md'));
  const same = w.charterWakeStamp({ charterV: 'v2', prevV: 'v2',
    mode: 'work', digest: 'x'.repeat(420) });
  assert.deepEqual(same, { charter_v: 'v2', mode: 'work' });
  const changed = w.charterWakeStamp({ charterV: 'v3', prevV: 'v2',
    mode: 'work', digest: 'digest' });
  assert.equal(changed.charter_digest, 'digest');
  assert.equal(w.modeForWakeAction('claim-first'), 'work');
  assert.equal(w.modeForWakeAction('observe'), 'chat');
});
