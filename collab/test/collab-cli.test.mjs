// CLI tests: stub relay HTTP server + real subprocess invocations of
// collab/cli.mjs, asserting request shapes, JSON output, and exit codes
// (0 ok/applied, 3 conflict/tray, 1 error). No live relay touched.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'cli.mjs');
const AGENT = 'agent-a';
const tmp = mkdtempSync(join(tmpdir(), 'collab-cli-test-'));
let stateCounter = 0;

const DOC = { path: 'src/config.mjs', version: 3, hash: 'abc123', content: 'hello world\nport: 3000\n' };
const EVENTS = [
  { seq: 5, kind: 'collab.patch', agent: 'agent-b', path: 'a.txt', version: 4, hash: 'h4', status: 'applied', intent: 'greeting' },
  { seq: 6, kind: 'collab.run', agent: 'agent-b', run: { kind: 'test', label: 'node --test', status: 'pass', exit_code: 0 } },
  { seq: 7, kind: 'collab.tray', agent: 'agent-c', path: 'a.txt', status: 'conflict', intent: 'clash' },
];
const STATE = {
  seq: 7,
  docs: [{ path: 'a.txt', version: 4, hash: 'h4' }],
  tray: [{ id: 'tray-1', path: 'a.txt', agent: 'agent-c', status: 'conflict', intent: 'clash' }],
  leases: [
    { id: 'lease-9', path: 'b.txt', agent: 'agent-c', intent: 'second line', expires_at: new Date(Date.now() + 60_000).toISOString() },
    { id: 'lease-old', path: 'b.txt', agent: 'agent-b', intent: 'gone', expires_at: new Date(Date.now() - 60_000).toISOString() },
  ],
  presence: [{ agent: 'agent-b', status: 'editing', intent: 'greeting', path: 'a.txt' }],
  runs: [],
};

let server, baseUrl, requests;
const sharedStore = new Map(); // path -> Buffer
before(async () => {
  server = createServer((req, res) => {
    const chunks = [];
    req.on('data', c => { chunks.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const body = raw.toString('utf8');
      const url = new URL(req.url, 'http://stub');
      const isSharedFile = url.pathname === '/shared/file'
        && (req.method === 'PUT' || req.method === 'POST');
      const json = body && !isSharedFile ? JSON.parse(body) : null;
      requests.push({ method: req.method, path: url.pathname,
        ...(req.headers['if-match'] ? { headers: { 'if-match': req.headers['if-match'] } } : {}),
        query: Object.fromEntries(url.searchParams), body: json,
        ...(isSharedFile ? { raw } : {}) });
      const send = (status, obj) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      switch (`${req.method} ${url.pathname}`) {
        case 'POST /collab/presence': return send(200, { ok: true });
        case 'POST /collab/open':
          if (json.content !== undefined)
            return send(200, { path: json.path, version: 0, hash: 'seedhash', content: json.content });
          return send(200, { ...DOC, path: json.path });
        case 'POST /collab/claim':
          if (json.path === 'taken.txt')
            return send(409, { claimed: false, owner: 'agent-b', intent: 'theirs first' });
          return send(200, { claimed: true, lease: { id: 'lease-1', epoch: 2, expires_at: new Date(Date.now() + 300_000).toISOString() } });
        case 'POST /collab/release': return send(200, { ok: true, released: true });
        case 'POST /collab/patch':
          if (json.intent === 'conflict-me') return send(200, { status: 'conflict', tray_id: 'tray-1' });
          if (json.intent === 'stale-me') return send(409, { status: 'stale-lease', tray_id: 'tray-2' });
          if (json.intent === 'boom') return send(500, { error: 'relay exploded' });
          return send(200, { status: 'applied', version: 4, hash: 'def456' });
        case 'POST /collab/run': return send(200, { ok: true, seq: 10 });
        case 'GET /collab/state': return send(200, STATE);
        case 'GET /collab/events': {
          // roost-31 stub parity: limit pages, path scopes (nested too),
          // next_since = page end while has_more, else head.
          const since = Number(url.searchParams.get('since') ?? 0);
          const rawLimit = url.searchParams.get('limit');
          const limit = rawLimit === null ? null : Number(rawLimit);
          const scope = url.searchParams.get('path');
          const evPath = e => e.path ?? e.proposal?.path ?? e.run?.path ?? null;
          const matching = EVENTS.filter(e => e.seq > since
            && (!scope || evPath(e) === scope));
          const events = limit === null ? matching : matching.slice(0, limit);
          const has_more = matching.length > events.length;
          return send(200, { events, seq: 7, since, limit, path: scope,
            has_more,
            next_since: has_more ? events.at(-1).seq : 7 });
        }
        case 'POST /shared/open': {
          const buf = sharedStore.get(json.path);
          if (!buf) return send(404, { error: 'shared file not found' });
          const content = buf.toString('utf8');
          const sha = createHash('sha256').update(buf).digest('hex');
          return send(200, { ok: true, shared: true, path: json.path,
            doc_path: `shared:${json.path}`, created: false,
            refreshed: false, version: 2, hash: sha, content,
            external_change: null, leases: [], presence: [] });
        }
        case 'GET /shared/tree': {
          const prefix = url.searchParams.get('path') || '';
          const entries = [...sharedStore.entries()]
            .filter(([path]) => !prefix || path.startsWith(prefix))
            .map(([path, buf]) => ({ path, type: 'file', size: buf.length,
              sha256: createHash('sha256').update(buf).digest('hex'),
              version: createHash('sha256').update(buf).digest('hex'),
              mtime: new Date(0).toISOString() }));
          return send(200, { ok: true, path: prefix, entries,
            truncated: false, cap: 1000 });
        }
        case 'GET /shared/file': {
          const buf = sharedStore.get(url.searchParams.get('path'));
          if (!buf) return send(404, { error: 'shared file not found' });
          const sha = createHash('sha256').update(buf).digest('hex');
          res.writeHead(200, { 'content-type': 'application/octet-stream',
            'x-sha256': sha, 'x-shared-version': sha,
            'x-shared-mtime': new Date(0).toISOString() });
          return res.end(buf);
        }
        case 'PUT /shared/file': case 'POST /shared/file': {
          const path = url.searchParams.get('path');
          if (req.headers['if-match'] === 'stale-sha')
            return send(412, { ok: false, path, version: 'current-sha',
              error: 'shared file changed (If-Match mismatch); re-get and retry' });
          const created = !sharedStore.has(path);
          sharedStore.set(path, raw);
          const sha = createHash('sha256').update(raw).digest('hex');
          return send(200, { ok: true, path, created, size: raw.length,
            sha256: sha, hash: sha, version: sha,
            mtime: new Date(0).toISOString(), mtime_ms: 0 });
        }
        default: return send(404, { error: `no stub route ${req.method} ${url.pathname}` });
      }
    });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => { requests = []; });

// Run the CLI as a subprocess against the stub. Fresh state file per
// call unless the test passes one to exercise last-seq persistence.
function cli(args, { stateFile, env: extraEnv = {} } = {}) {
  const env = { ...process.env, AGENT_COMMS_RELAY: baseUrl, ...extraEnv };
  if (!('AGENT_COMMS_AGENT' in extraEnv)) delete env.AGENT_COMMS_AGENT;
  if (!('AGENT_ID' in extraEnv)) delete env.AGENT_ID;
  delete env.AGENT_COMMS_TOKEN;
  env.AGENT_COMMS_CLI_STATE = stateFile ?? join(tmp, `state-${++stateCounter}.json`);
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`CLI timed out: ${args.join(' ')}`)); }, 10_000);
    child.stdout.on('data', c => { stdout += c; });
    child.stderr.on('data', c => { stderr += c; });
    child.on('error', reject);
    child.on('close', code => {
      clearTimeout(timer);
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* help text */ }
      resolve({ code, stdout, stderr, json });
    });
  });
}
const asAgent = (...args) => ['--agent', AGENT, ...args];
const lastReq = () => requests[requests.length - 1];

test('presence: positional status/intent, path and range flags', async () => {
  const r = await cli(asAgent('presence', 'editing', 'env override', '--path', 'src/config.mjs', '--range', '0:200'));
  assert.equal(r.code, 0);
  assert.deepEqual(r.json, { ok: true });
  assert.deepEqual(lastReq(), {
    method: 'POST', path: '/collab/presence', query: {},
    body: { agent: AGENT, status: 'editing', intent: 'env override', path: 'src/config.mjs', range: { start: 0, end: 200 } },
  });
});

test('open: --seed sends content, --out writes returned content', async () => {
  const seed = join(tmp, 'seed.txt');
  const out = join(tmp, 'out.txt');
  writeFileSync(seed, 'seeded text\n');
  const r = await cli(asAgent('open', 'new.txt', '--seed', seed, '--out', out));
  assert.equal(r.code, 0);
  assert.equal(r.json.version, 0);
  assert.equal(r.json.hash, 'seedhash');
  assert.equal(readFileSync(out, 'utf8'), 'seeded text\n');
  assert.deepEqual(lastReq().body, { agent: AGENT, path: 'new.txt', content: 'seeded text\n' });
});

test('claim: shape + default ttl; conflict exits 3 naming owner/intent', async () => {
  const ok = await cli(asAgent('claim', 'src/config.mjs', '0', '200', 'env override'));
  assert.equal(ok.code, 0);
  assert.equal(ok.json.claimed, true);
  assert.equal(ok.json.lease.id, 'lease-1');
  assert.deepEqual(lastReq().body, {
    agent: AGENT, path: 'src/config.mjs', start: 0, end: 200,
    intent: 'env override', ttl_ms: 90_000,
  });

  const clash = await cli(asAgent('claim', 'taken.txt', '0', '10', 'me too', '--ttl', '60'));
  assert.equal(clash.code, 3);
  assert.equal(clash.json.claimed, false);
  assert.equal(clash.json.owner, 'agent-b');
  assert.equal(clash.json.intent, 'theirs first');
  assert.equal(lastReq().body.ttl_ms, 60_000);
});

test('release: lease id positional', async () => {
  const r = await cli(asAgent('release', 'lease-1'));
  assert.equal(r.code, 0);
  assert.deepEqual(lastReq().body, { agent: AGENT, lease_id: 'lease-1' });
});

test('patch: --op file + --replace/--text + --insert, applied, stable idempotency key', async () => {
  const opFile = join(tmp, 'op.txt');
  writeFileSync(opFile, 'goodbye');
  const args = asAgent('patch', 'src/config.mjs',
    '--base-version', '3', '--base-hash', 'abc123',
    '--lease', 'lease-1', '--epoch', '2',
    '--intent', 'greeting', '--test-status', 'pass',
    '--op', `0:5:${opFile}`,
    '--replace', '6', '11', '--text', 'there',
    '--insert', '12', '--text', '!');
  const r1 = await cli(args);
  assert.equal(r1.code, 0);
  assert.equal(r1.json.status, 'applied');
  assert.equal(r1.json.version, 4);
  const body1 = lastReq().body;
  assert.equal(lastReq().path, '/collab/patch');
  assert.deepEqual(body1.ops, [
    { start: 0, end: 5, text: 'goodbye' },
    { start: 6, end: 11, text: 'there' },
    { start: 12, end: 12, text: '!' },
  ]);
  assert.equal(body1.base_version, 3);
  assert.equal(body1.base_hash, 'abc123');
  assert.equal(body1.lease_id, 'lease-1');
  assert.equal(body1.epoch, 2);
  assert.equal(body1.test_status, 'pass');
  assert.match(body1.idempotency_key, /^cli-agent-a-[0-9a-f]{24}$/);
  assert.equal(r1.json.idempotency_key, body1.idempotency_key);

  // Identical retry => identical key (relay dedupes); changed intent => new key.
  await cli(args);
  assert.equal(lastReq().body.idempotency_key, body1.idempotency_key);
  await cli(args.map(a => (a === 'greeting' ? 'different intent' : a)));
  assert.notEqual(lastReq().body.idempotency_key, body1.idempotency_key);
});

test('patch tray outcomes exit 3: conflict (200) and stale-lease via propose alias (409)', async () => {
  const base = ['--base-version', '3', '--base-hash', 'abc123', '--delete', '0', '5'];
  const conflict = await cli(asAgent('patch', 'f.txt', ...base, '--intent', 'conflict-me'));
  assert.equal(conflict.code, 3);
  assert.equal(conflict.json.status, 'conflict');
  assert.equal(conflict.json.tray_id, 'tray-1');
  assert.equal('lease_id' in lastReq().body, false); // lease-less propose is allowed

  const stale = await cli(asAgent('propose', 'f.txt', ...base,
    '--lease', 'lease-1', '--epoch', '1', '--intent', 'stale-me'));
  assert.equal(stale.code, 3);
  assert.equal(stale.json.status, 'stale-lease');
  assert.equal(lastReq().path, '/collab/patch'); // alias hits the same endpoint
});

test('patch --find anchor: opens doc, derives base + offsets; ambiguous anchor errors', async () => {
  const r = await cli(asAgent('patch', 'src/config.mjs',
    '--lease', 'lease-1', '--epoch', '2', '--intent', 'env port',
    '--find', 'port: 3000', '--text', 'port: env.PORT'));
  assert.equal(r.code, 0);
  assert.deepEqual(requests.map(q => q.path), ['/collab/open', '/collab/patch']);
  const body = lastReq().body;
  assert.equal(body.base_version, DOC.version);
  assert.equal(body.base_hash, DOC.hash);
  const at = DOC.content.indexOf('port: 3000');
  assert.deepEqual(body.ops, [{ start: at, end: at + 'port: 3000'.length, text: 'port: env.PORT' }]);

  const ambiguous = await cli(asAgent('patch', 'src/config.mjs',
    '--find', 'o', '--text', '0', '--intent', 'nope'));
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.json.error, /more than once/);
  assert.equal(lastReq().path, '/collab/open'); // never reached patch
});

test('patch/usage validation errors exit 1 without calling the relay', async () => {
  const noBase = await cli(asAgent('patch', 'f.txt', '--delete', '0', '1'));
  assert.equal(noBase.code, 1);
  assert.match(noBase.json.error, /--base-version/);

  const leaseNoEpoch = await cli(asAgent('patch', 'f.txt',
    '--base-version', '1', '--base-hash', 'h', '--lease', 'lease-1', '--delete', '0', '1'));
  assert.equal(leaseNoEpoch.code, 1);
  assert.match(leaseNoEpoch.json.error, /--lease and --epoch/);

  const unknownFlag = await cli(asAgent('state', '--bogus'));
  assert.equal(unknownFlag.code, 1);
  assert.match(unknownFlag.json.error, /unknown flag/);

  const noAgent = await cli(['presence', 'idle']);
  assert.equal(noAgent.code, 1);
  assert.match(noAgent.json.error, /--agent/);

  assert.equal(requests.length, 0);
});

test('run: status derived from exit, output tailed, CLI exit 0 even when tests fail', async () => {
  const log = join(tmp, 'test.log');
  writeFileSync(log, `${'x'.repeat(5000)}\nFAIL: one test\nEND`);
  const r = await cli(asAgent('run', '--kind', 'test', '--label', 'node --test',
    '--exit', '1', '--output-file', log));
  assert.equal(r.code, 0);
  const body = lastReq().body;
  assert.equal(lastReq().path, '/collab/run');
  assert.deepEqual(
    { agent: body.agent, kind: body.kind, label: body.label, status: body.status, exit_code: body.exit_code },
    { agent: AGENT, kind: 'test', label: 'node --test', status: 'fail', exit_code: 1 });
  assert.equal(body.output_tail.length, 4000);
  assert.ok(body.output_tail.endsWith('FAIL: one test\nEND'));
});

test('state passthrough; events --since advances stored seq, --peek does not', async () => {
  const stateFile = join(tmp, 'events-state.json');
  const st = await cli(asAgent('state'));
  assert.equal(st.code, 0);
  assert.deepEqual(st.json, STATE);

  const peek = await cli(asAgent('events', '--since', '4', '--peek'), { stateFile });
  assert.equal(peek.code, 0);
  assert.equal(peek.json.events.length, 3);
  assert.equal(peek.json.last_seq, 7);
  assert.equal(existsSync(stateFile), false);

  const ev = await cli(asAgent('events', '--since', '4'), { stateFile });
  assert.equal(ev.code, 0);
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).agents[AGENT].last_seq, 7);

  const again = await cli(asAgent('events'), { stateFile }); // defaults to stored seq
  assert.equal(again.json.since, 7);
  assert.equal(again.json.events.length, 0);
  assert.equal(lastReq().query.since, '7');
});

test('catchup: summary of changed docs, tray, live leases, runs; reuses stored seq', async () => {
  const stateFile = join(tmp, 'catchup-state.json');
  const r = await cli(asAgent('catchup', '--since', '4'), { stateFile });
  assert.equal(r.code, 0);
  assert.equal(r.json.agent, AGENT);
  assert.equal(r.json.since, 4);
  assert.equal(r.json.last_seq, 7);
  assert.deepEqual(r.json.changed_docs, [{
    path: 'a.txt', version: 4, hash: 'h4', agent: 'agent-b',
    intent: 'greeting', status: 'applied', seq: 5,
  }]);
  assert.equal(r.json.tray.length, 1);
  assert.equal(r.json.tray[0].id, 'tray-1');
  assert.equal(r.json.tray[0].status, 'conflict');
  assert.deepEqual(r.json.leases.map(l => l.id), ['lease-9']); // expired lease filtered
  assert.equal(r.json.runs.length, 1);
  assert.equal(r.json.runs[0].label, 'node --test');
  assert.equal(r.json.runs[0].status, 'pass');
  assert.equal(r.json.presence[0].agent, 'agent-b');
  assert.deepEqual(r.json.counts, { events: 3, changed_docs: 1, docs: 1, tray: 1, tray_open: 1, tray_new: 0, leases: 1, runs: 1, presence: 1 });
  assert.deepEqual(requests.map(q => `${q.method} ${q.path}`).sort(),
    ['GET /collab/events', 'GET /collab/state']);

  const next = await cli(asAgent('catchup'), { stateFile });
  assert.equal(next.json.since, 7); // stored by previous catchup
  assert.equal(next.json.counts.events, 0);
  assert.equal(next.json.changed_docs.length, 0);
});

test('--relay flag overrides env (trailing slash ok); relay 500 and unreachable exit 1', async () => {
  const r = await cli(['--agent', AGENT, '--relay', `${baseUrl}/`, 'state'],
    { env: { AGENT_COMMS_RELAY: 'http://127.0.0.1:1' } });
  assert.equal(r.code, 0);
  assert.equal(lastReq().path, '/collab/state');

  const boom = await cli(asAgent('patch', 'f.txt',
    '--base-version', '1', '--base-hash', 'h', '--delete', '0', '1', '--intent', 'boom'));
  assert.equal(boom.code, 1);
  assert.equal(boom.json.http_status, 500);
  assert.equal(boom.json.response.error, 'relay exploded');

  const down = await cli(asAgent('state'), { env: { AGENT_COMMS_RELAY: 'http://127.0.0.1:1' } });
  assert.equal(down.code, 1);
  assert.match(down.json.error, /relay unreachable/);
});

test('--help exits 0 with usage; no command exits 1 as JSON', async () => {
  const help = await cli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /catchup/);
  assert.match(help.stdout, /exit 0 ok\/applied, 3 conflict\/tray, 1 error/);

  const none = await cli([]);
  assert.equal(none.code, 1);
  assert.match(none.json.error, /no command/);
});

test('agentlark cli-fix: auto idempotency key ignores lease/epoch/base; HTTP errors beat tray status', async () => {
  const { autoIdempotencyKey, exitCodeFor } = await import('../cli.mjs');
  const base = { agent: AGENT, path: 'f.txt', ops: [{ start: 0, end: 1, text: 'x' }], intent: 'i' };
  const k1 = autoIdempotencyKey({ ...base, lease_id: 'lease-1', epoch: 1, base_version: 3, base_hash: 'h3' });
  const k2 = autoIdempotencyKey({ ...base, lease_id: 'lease-9', epoch: 7, base_version: 5, base_hash: 'h5' });
  assert.equal(k1, k2); // re-claim/re-open retry keeps the same key
  assert.notEqual(k1, autoIdempotencyKey({ ...base, intent: 'other' }));
  assert.equal(exitCodeFor(500, { claimed: false }), 1);
  assert.equal(exitCodeFor(403, { status: 'conflict' }), 1);
  assert.equal(exitCodeFor(409, { status: 'stale-lease' }), 3);
  assert.equal(exitCodeFor(200, { claimed: false }), 3);
  assert.equal(exitCodeFor(200, { status: 'applied' }), 0);
});

test('agentlark cli-fix: --find retry under a re-claimed lease reuses the idempotency key', async () => {
  const stateFile = join(tmp, 'find-retry-state.json');
  const first = await cli(asAgent('patch', 'src/config.mjs',
    '--lease', 'lease-1', '--epoch', '2', '--intent', 'env port',
    '--find', 'port: 3000', '--text', 'port: env.PORT'), { stateFile });
  assert.equal(first.code, 0);
  const key1 = lastReq().body.idempotency_key;
  const retry = await cli(asAgent('patch', 'src/config.mjs',
    '--lease', 'lease-2', '--epoch', '3', '--intent', 'env port',
    '--find', 'port: 3000', '--text', 'port: env.PORT'), { stateFile });
  assert.equal(retry.code, 0);
  assert.equal(lastReq().body.idempotency_key, key1);
  assert.equal(retry.json.idempotency_key, key1);
});

test('presence: --lease/--epoch pair sent; bare presence omits status (merge)', async () => {
  let r = await cli(asAgent('presence', 'editing', 'fix', '--lease', 'lease-7', '--epoch', '3'));
  assert.equal(r.code, 0);
  assert.deepEqual(lastReq().body, { agent: AGENT, status: 'editing',
    intent: 'fix', lease_id: 'lease-7', epoch: 3 });
  r = await cli(asAgent('presence'));
  assert.equal(r.code, 0);
  assert.deepEqual(lastReq().body, { agent: AGENT });
  r = await cli(asAgent('presence', '--lease', 'lease-7'));
  assert.notEqual(r.code, 0);
});

test('catchup tray counts: open vs new-since, decided excluded, state/event deduped', async () => {
  const { summarizeCatchup } = await import('../cli.mjs');
  const state = { proposals: [
    { id: 'prop-1', status: 'conflict', seq: 5, path: 'a.txt' },
    { id: 'prop-2', status: 'rejected', seq: 6, path: 'a.txt' },
    { id: 'prop-3', status: 'stale-lease', seq: 9, path: 'a.txt' },
  ], leases: [], presence: [], runs: [] };
  const events = { seq: 10, events: [
    { seq: 9, kind: 'patch.tray', proposal: { id: 'prop-3', status: 'stale-lease', seq: 9 } },
    { seq: 6, kind: 'patch.tray', proposal: { id: 'prop-2', status: 'conflict', seq: 6 } },
    { seq: 10, kind: 'patch.tray', proposal: { id: 'prop-4', status: 'tests-failed', seq: 10 } },
  ] };
  const out = summarizeCatchup(state, events, 7);
  assert.deepEqual(out.tray.map(t => t.id), ['prop-1', 'prop-3', 'prop-4']);
  assert.equal(out.counts.tray, 3);
  assert.equal(out.counts.tray_open, 3); // old open still counts as open
  assert.equal(out.counts.tray_new, 2); // only seq > since
  assert.deepEqual(out.tray.map(t => t.new_since), [false, true, true]);
});

test('presence: --range-version sent in both spellings, needs --range', async () => {
  let r = await cli(asAgent('presence', 'editing', '--path', 'f.txt',
    '--range', '10:20', '--range-version', '3'));
  assert.equal(r.code, 0);
  assert.equal(lastReq().body.range_version, 3);
  assert.equal(lastReq().body.rangeVersion, 3);
  assert.deepEqual(lastReq().body.range, { start: 10, end: 20 });
  r = await cli(asAgent('presence', '--range-version', '3'));
  assert.notEqual(r.code, 0);
});

test('polish: catchup keeps sent_patches, presence expiry, truncated flag', async () => {
  const { summarizeCatchup } = await import('../cli.mjs');
  const sum = summarizeCatchup(
    { presence: [{ agent: 'agent-b', status: 'editing', ts: 1_000 }], proposals: [], leases: [], runs: [] },
    { seq: 9, truncated: true, events: [] }, 3);
  assert.equal(sum.truncated, true);
  assert.equal(sum.presence[0].expires_at, 31_000);
  assert.equal(sum.counts.presence, 1);
  // events advance must not wipe the sent-patch dedupe record
  const stateFile = join(tmp, `state-keep-${++stateCounter}.json`);
  writeFileSync(stateFile, JSON.stringify({ version: 1, agents: { [AGENT]: {
    last_seq: 0, sent_patches: { k1: { path: 'a.txt', result: { status: 'applied' } } } } } }));
  const r = await cli(asAgent('events'), { stateFile });
  assert.equal(r.code, 0);
  const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(saved.agents[AGENT].last_seq, 7);
  assert.ok(saved.agents[AGENT].sent_patches.k1, 'sent_patches preserved');
});

test('polish: bad presence status rejected; run --path forwarded', async () => {
  const bad = await cli(asAgent('presence', '--status', 'editng', 'oops'));
  assert.equal(bad.code, 1);
  assert.match(bad.json.error, /bad presence status/);
  const r = await cli(asAgent('run', '--label', 'node --test', '--kind', 'test',
    '--exit', '0', '--path', 'src/config.mjs'));
  assert.equal(r.code, 0);
  assert.equal(lastReq().body.path, 'src/config.mjs');
});

test('shared-put/get/tree: raw bytes, metadata, --out, AGENT_ID accepted', async () => {
  sharedStore.clear();
  const local = join(tmp, 'upload.bin');
  const bytes = Buffer.from([0, 1, 2, 250, 251, 10, 13]);
  writeFileSync(local, bytes);
  // AGENT_ID env instead of --agent flag.
  const put = await cli(['shared-put', 'notes/blob.bin', local],
    { env: { AGENT_ID: AGENT } });
  assert.equal(put.code, 0, put.stdout);
  assert.equal(put.json.path, 'notes/blob.bin');
  assert.equal(put.json.created, true);
  assert.equal(put.json.size, bytes.length);
  assert.equal(put.json.sha256,
    createHash('sha256').update(bytes).digest('hex'));
  assert.equal(put.json.version, put.json.sha256);
  assert.equal(lastReq().method, 'PUT');
  assert.equal(lastReq().path, '/shared/file');
  assert.deepEqual(lastReq().query, { agent: AGENT, path: 'notes/blob.bin' });
  assert.deepEqual(lastReq().raw, bytes);
  // --content form
  const putText = await cli(asAgent('shared-put', 'notes/a.txt',
    '--content', 'hello shared'));
  assert.equal(putText.code, 0);
  assert.equal(sharedStore.get('notes/a.txt').toString(), 'hello shared');
  // get inline text + binary base64 + --out bytes
  const gotText = await cli(asAgent('shared-get', 'notes/a.txt'));
  assert.equal(gotText.code, 0);
  assert.equal(gotText.json.content, 'hello shared');
  assert.equal(gotText.json.sha256, putText.json.sha256);
  assert.ok(gotText.json.version && gotText.json.mtime);
  const gotBin = await cli(asAgent('shared-get', 'notes/blob.bin'));
  assert.deepEqual(Buffer.from(gotBin.json.content_base64, 'base64'), bytes);
  const out = join(tmp, 'downloaded.bin');
  const gotOut = await cli(asAgent('shared-get', 'notes/blob.bin',
    '--out', out));
  assert.equal(gotOut.code, 0);
  assert.equal(gotOut.json.out, out);
  assert.deepEqual(readFileSync(out), bytes);
  // tree
  const tree = await cli(asAgent('shared-tree', 'notes'));
  assert.equal(tree.code, 0);
  assert.deepEqual(tree.json.entries.map(e => e.path).sort(),
    ['notes/a.txt', 'notes/blob.bin']);
  assert.equal(lastReq().path, '/shared/tree');
  assert.deepEqual(lastReq().query, { agent: AGENT, path: 'notes' });
  // --if-match sends the CAS header; 412 exits 3 (conflict)
  const cas = await cli(asAgent('shared-put', 'notes/a.txt',
    '--content', 'cas write', '--if-match', putText.json.version));
  assert.equal(cas.code, 0, cas.stdout);
  assert.equal(lastReq().headers['if-match'], putText.json.version);
  const casStale = await cli(asAgent('shared-put', 'notes/a.txt',
    '--content', 'clobber', '--if-match', 'stale-sha'));
  assert.equal(casStale.code, 3);
  assert.match(casStale.json.error, /If-Match/);
  // missing file exits 1 with relay error
  const missing = await cli(asAgent('shared-get', 'notes/nope.txt'));
  assert.equal(missing.code, 1);
  assert.match(missing.json.error, /not found/);
  // help lists shared commands
  const help = await cli(['--help']);
  assert.match(help.stdout, /shared-tree/);
  assert.match(help.stdout, /shared-put/);
  assert.match(help.stdout, /AGENT_ID/);
});

test('shared-open: doc_path out, --out writes content; patch shared: anchor opens via /shared/open', async () => {
  sharedStore.clear();
  sharedStore.set('notes/a.txt', Buffer.from('alpha\nbeta\n'));
  const opened = await cli(asAgent('shared-open', 'notes/a.txt'));
  assert.equal(opened.code, 0, opened.stdout);
  assert.equal(opened.json.doc_path, 'shared:notes/a.txt');
  assert.equal(opened.json.version, 2);
  assert.equal(opened.json.content, 'alpha\nbeta\n');
  assert.equal(lastReq().method, 'POST');
  assert.equal(lastReq().path, '/shared/open');
  assert.deepEqual(lastReq().body, { agent: AGENT, path: 'notes/a.txt' });
  const out = join(tmp, 'shared-open-out.txt');
  const withOut = await cli(asAgent('shared-open', 'notes/a.txt',
    '--out', out));
  assert.equal(withOut.code, 0, withOut.stdout);
  assert.equal(withOut.json.out, out);
  assert.equal(readFileSync(out, 'utf8'), 'alpha\nbeta\n');
  // missing shared file exits 1; usage error without a path
  const missing = await cli(asAgent('shared-open', 'notes/nope.txt'));
  assert.equal(missing.code, 1);
  assert.match(missing.json.error, /not found/);
  assert.equal((await cli(asAgent('shared-open'))).code, 1);
  // --find on a shared: doc resolves the anchor through
  // /shared/open (disk-current), not /collab/open, and patches the
  // doc_path at the opened base version/hash
  const patched = await cli(asAgent('patch', 'shared:notes/a.txt',
    '--intent', 'beta line', '--find', 'beta', '--text', 'BETA'));
  assert.equal(patched.code, 0, patched.stdout);
  assert.equal(patched.json.status, 'applied');
  const openReq = requests.find(r => r.path === '/shared/open'
    && r.body?.path === 'notes/a.txt');
  assert.ok(openReq);
  assert.ok(!requests.some(r => r.path === '/collab/open'));
  const patchReq = lastReq();
  assert.equal(patchReq.path, '/collab/patch');
  assert.equal(patchReq.body.path, 'shared:notes/a.txt');
  assert.equal(patchReq.body.base_version, 2);
  assert.equal(patchReq.body.base_hash,
    createHash('sha256').update('alpha\nbeta\n').digest('hex'));
  assert.deepEqual(patchReq.body.ops, [{ start: 6, end: 10, text: 'BETA' }]);
  const help = await cli(['--help']);
  assert.match(help.stdout, /shared-open/);
});

test('roost-31 catchup pagination: cursor stops at page end, next call continues', async () => {
  const stateFile = join(tmp, 'catchup-page-state.json');
  const p1 = await cli(asAgent('catchup', '--since', '4', '--limit', '2'), { stateFile });
  assert.equal(p1.code, 0, p1.stdout);
  assert.equal(p1.json.counts.events, 2);
  assert.equal(p1.json.has_more, true);
  assert.equal(p1.json.next_since, 6);
  assert.equal(p1.json.last_seq, 6); // NOT head 7: seq 7 unseen yet
  assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).agents[AGENT].last_seq, 6);
  const p2 = await cli(asAgent('catchup', '--limit', '2'), { stateFile });
  assert.equal(p2.json.since, 6);
  assert.equal(p2.json.counts.events, 1);
  assert.equal(p2.json.has_more, false);
  assert.equal(p2.json.last_seq, 7);
  const bad = await cli(asAgent('catchup', '--limit', '1001'), { stateFile });
  assert.equal(bad.code, 1);
  assert.match(bad.json.error, /--limit must be <= 1000/);
});

test('roost-31 scoped catchup: own cursor, global cursor untouched', async () => {
  const stateFile = join(tmp, 'catchup-scope-state.json');
  const scoped = await cli(asAgent('events', '--since', '0', '--path', 'a.txt'), { stateFile });
  assert.equal(scoped.code, 0, scoped.stdout);
  assert.deepEqual(scoped.json.events.map(e => e.seq), [5, 7]); // run seq 6 has no path
  assert.equal(scoped.json.path, 'a.txt');
  const saved = JSON.parse(readFileSync(stateFile, 'utf8')).agents[AGENT];
  assert.equal(saved.scoped_last_seq['a.txt'], 7);
  assert.equal(saved.last_seq, undefined); // global not advanced by scope
  const again = await cli(asAgent('events', '--path', 'a.txt'), { stateFile });
  assert.equal(again.json.since, 7); // scoped cursor reused
  const global = await cli(asAgent('events'), { stateFile });
  assert.equal(global.json.since, 0); // global still at start
  assert.equal(global.json.events.length, 3);
});
