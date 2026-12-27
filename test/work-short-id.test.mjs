// Short ids printed by lean output (w-xxxxxx) must resolve to the
// job slug: client side in all four byte-identical work runners
// (job id, plan_id, --parent, --dep, roost route verbs) via the light
// GET /jobs?ids=1 list, and server side in jobs-api find() so direct
// /jobs/w-xxxxxx calls work too.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.AGENT_ID ||= 'agentpeer011@example.invalid';
process.env.AGENT_COMMS_CFG ||= fs.mkdtempSync(
  path.join(os.tmpdir(), 'work-short-id-cfg-'));
const w = await import('../src/work-cli.mjs');
const peer = await import('../peer/agent-peer.mjs');
const hal = await import('../hal-listener.mjs');
const hosted = await import('../src/hosted-client.mjs');
const { createJobsApi, makeJob } = await import('../pc-relay/jobs-api.mjs');

const ME = 'agent1@example.invalid';
const job = (title, t = 1000, extra = {}) =>
  ({ ...makeJob({ title, priority: 3 }, t), ...extra });

// A real ambiguous pair: two slugs whose short ids share their first
// four base32 chars, so the 4-char prefix w-xxxx matches both.
function ambiguousPair() {
  const seen = new Map();
  for (let i = 0; ; i++) {
    const id = job(`Collide ${i}`).id;
    const pre = w.shortWorkId(id).slice(0, 6);
    if (seen.has(pre)) return { prefix: pre, ids: [seen.get(pre), id] };
    seen.set(pre, id);
  }
}

// Real jobs-api behind a fetchImpl, recording every request and the
// size of what came back, the way relay.mjs routes /jobs.
function relayWith(seedJobs) {
  const api = createJobsApi({ roster: [ME], seedJobs, now: () => 10_000 });
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url, 'http://relay.example.invalid');
    const method = opts.method || 'GET';
    const query = Object.fromEntries(u.searchParams);
    delete query.agent;
    const body = opts.body ? JSON.parse(opts.body) : {};
    if (!u.pathname.startsWith('/jobs')) {
      calls.push({ method, path: u.pathname, query, body, bytes: 0 });
      return { status: 200, json: { ok: true } };
    }
    const r = api.handle(method, u.pathname, ME, body, query);
    calls.push({ method, path: u.pathname, query, body,
      heavy: Array.isArray(r.json?.jobs), bytes: JSON.stringify(r.json).length });
    return { status: r.status, json: r.json };
  };
  return { api, calls, deps: { fetchImpl,
    relay: 'http://relay.example.invalid', me: ME } };
}

const bigBoard = (n = 700) => Array.from({ length: n },
  (_, i) => job(`Board job ${String(i).padStart(4, '0')}`, 1000 + i));

test('every client exports the same resolver helpers', () => {
  for (const mod of [w, peer, hal, hosted]) {
    for (const k of ['isShortWorkId', 'resolveJobIdVia', 'listJobIdsVia',
        'resolveShortId', 'shortWorkId'])
      assert.equal(typeof mod[k], 'function', k);
  }
});

test('server: ?ids=1 is a light id-only list beyond the 500 cap', () => {
  const { api } = relayWith(bigBoard(700));
  // Default list still caps at 500 rows (counts/total stay board
  // truth); an explicit limit may fetch the whole board (2026-12-26
  // job-board counts fix), ids=1 stays the light resolver path.
  const heavy = api.handle('GET', '/jobs', ME, {}, {});
  assert.equal(heavy.json.jobs.length, 500);
  assert.equal(heavy.json.total, 700);
  assert.equal(heavy.json.truncated, true);
  assert.equal(api.handle('GET', '/jobs', ME, {}, { limit: '5000' }).json.jobs.length, 700);
  const light = api.handle('GET', '/jobs', ME, {}, { ids: '1', limit: '5000' });
  assert.equal(light.status, 200);
  assert.equal(light.json.ids.length, 700);
  assert.equal(light.json.jobs, undefined);
  assert.ok(light.json.ids.every(x => typeof x === 'string'));
});

test('client: short id beyond position 500 resolves via the light list', async () => {
  const board = bigBoard(700);
  const { api, calls, deps } = relayWith(board);
  const order = api.handle('GET', '/jobs', ME, {}, { ids: '1' }).json.ids;
  const target = order[650];
  const r = await w.runWorkVerb('show', [w.shortWorkId(target)], deps);
  assert.notEqual(r.ok, false, JSON.stringify(r).slice(0, 300));
  assert.equal(r.job?.id, target);
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`),
    ['GET /jobs', `GET /jobs/${target}`]);
  assert.equal(calls[0].query.ids, '1');
  assert.equal(calls[0].heavy, false, 'no heavy job views pulled');
});

test('client: full slugs make no extra list request', async () => {
  const board = bigBoard(5);
  const { calls, deps } = relayWith(board);
  await w.runWorkVerb('show', [board[2].id], deps);
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`),
    [`GET /jobs/${board[2].id}`]);
});

test('client: --parent and --dep short ids resolve before routing', async () => {
  const board = bigBoard(30);
  const { api, calls, deps } = relayWith(board);
  const parent = board[3].id, d1 = board[7].id, d2 = board[9].id;
  const r = await w.runWorkVerb('new', ['Child task',
    '--parent', w.shortWorkId(parent),
    '--dep', `${w.shortWorkId(d1)},${d2}`], deps);
  assert.notEqual(r.ok, false, JSON.stringify(r).slice(0, 300));
  const post = calls.find(c => c.method === 'POST' && c.path === '/jobs');
  assert.equal(post.body.parent_id, parent);
  assert.deepEqual(post.body.deps, [d1, d2]);
  assert.equal(calls.filter(c => c.query.ids === '1').length, 1,
    'one light list for all short refs');
  const made = api.handle('GET', `/jobs/${r.job?.id || 'job-child-task'}`, ME);
  assert.equal(made.json.job.parent_id, parent);
  // ls --parent short id filters on the slug
  calls.length = 0;
  await w.runWorkVerb('ls', ['--parent', w.shortWorkId(parent)], deps);
  const ls = calls.find(c => c.method === 'GET' && c.path === '/jobs'
    && c.query.ids !== '1');
  assert.equal(ls.query.parent_id, parent);
});

test('client: plan_id short ids resolve (synth/packet)', async () => {
  const board = bigBoard(10);
  const { calls, deps } = relayWith(board);
  const plan = board[4].id;
  await w.runWorkVerb('synth', [w.shortWorkId(plan)], deps);
  const hit = calls.find(c => c.path.startsWith('/research/'));
  assert.equal(hit.path, `/research/${plan}/synthesize`);
});

test('client: roost take (core) and land (route) resolve', async () => {
  const board = bigBoard(10);
  const { calls, deps } = relayWith(board);
  const id = board[1].id;
  await w.runRoostVerb('take', [w.shortWorkId(id)], deps);
  assert.ok(calls.some(c => c.path === `/jobs/${id}/claim`),
    calls.map(c => c.path).join(','));
  calls.length = 0;
  await w.runRoostVerb('land', [w.shortWorkId(id)], deps);
  assert.deepEqual(calls.map(c => `${c.method} ${c.path}`),
    ['GET /jobs', `POST /forge/${id}/land`]);
});

test('client: unknown short id is not-found (exit 4), never guesses', async () => {
  const board = bigBoard(3);
  const { calls, deps } = relayWith(board);
  const taken = new Set(board.map(j => w.shortWorkId(j.id).slice(0, 4)));
  const bogus = ['w-aaaaaa', 'w-bbbbbb', 'w-cccccc']
    .find(b => !taken.has(b.slice(0, 4)));
  const r = await w.runRoostVerb('show', [bogus], deps);
  assert.equal(r.exit, 4, r.line);
  assert.equal(calls.length, 1);
});

test('client: real ambiguous pair refuses', async () => {
  const { prefix, ids } = ambiguousPair();
  assert.notEqual(ids[0], ids[1]);
  assert.ok(ids.every(id => w.shortWorkId(id).startsWith(prefix)));
  const { deps } = relayWith(ids.map((id, i) => job(`x${i}`, 1000, { id })));
  const r = await w.runWorkVerb('show', [prefix], deps);
  assert.equal(r.ok, false);
  assert.match(r.error, /ambiguous/);
});

test('client: relay unreachable maps to 503', async () => {
  const r = await w.resolveJobIdVia(async () => { throw new Error('ECONNREFUSED'); },
    'w-abcdef');
  assert.equal(r.ok, false);
  assert.equal(r.status, 503);
});

test('server: direct /jobs/w-xxxxxx lookup works', () => {
  const board = bigBoard(700);
  const { api } = relayWith(board);
  const target = board[690].id;
  const r = api.handle('GET', `/jobs/${w.shortWorkId(target)}`, ME);
  assert.equal(r.status, 200);
  assert.equal(r.json.job.id, target);
});

test('server: exact slug wins over a short-id match', () => {
  const { prefix, ids } = ambiguousPair();
  const other = ids[0];
  // A job whose literal slug is the prefix of another job's short id.
  const literal = job('literal', 1000, { id: prefix });
  const { api } = relayWith([job('other', 1000, { id: other }), literal]);
  const r = api.handle('GET', `/jobs/${prefix}`, ME);
  assert.equal(r.status, 200);
  assert.equal(r.json.job.id, prefix);
});

test('server: ambiguous prefix is 404, never a guess', () => {
  const { prefix, ids } = ambiguousPair();
  const { api } = relayWith(ids.map((id, i) => job(`y${i}`, 1000, { id })));
  assert.equal(api.handle('GET', `/jobs/${prefix}`, ME).status, 404);
  for (const id of ids)
    assert.equal(api.handle('GET', `/jobs/${w.shortWorkId(id)}`, ME).json.job.id, id);
});
