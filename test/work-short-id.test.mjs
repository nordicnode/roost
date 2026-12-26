// Short ids printed by lean output (w-xxxxxx) must resolve to the
// job slug in both the core runner and the roost route verbs.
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

const JOBS = ['fix-login-redirect', 'add-presence-cache', 'tidy-docs'];

function fakeRelay(jobs = JOBS) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url, 'http://relay.invalid');
    calls.push(`${opts.method || 'GET'} ${u.pathname}`);
    if (u.pathname === '/jobs' && (opts.method || 'GET') === 'GET')
      return { status: 200, json: { ok: true,
        jobs: jobs.map(id => ({ id, title: id, state: 'open' })) } };
    const m = u.pathname.match(/^\/(?:jobs|forge)\/([^/]+)/);
    const id = m && decodeURIComponent(m[1]);
    if (id && !jobs.includes(id))
      return { status: 404, json: { ok: false, error: `no such job ${id}` } };
    return { status: 200, json: { ok: true,
      job: { id, title: id, state: 'open' } } };
  };
  return { calls, deps: { fetchImpl, relay: 'http://relay.invalid', me: 'agent1' } };
}

test('every client exports the resolver', () => {
  for (const mod of [w, peer, hal, hosted]) {
    assert.equal(typeof mod.resolveJobIdVia, 'function');
    assert.equal(typeof mod.isShortWorkId, 'function');
  }
});

test('core show accepts a short id and hits the slug route', async () => {
  const { calls, deps } = fakeRelay();
  const short = w.shortWorkId('add-presence-cache');
  const r = await w.runWorkVerb('show', [short], deps);
  assert.notEqual(r.ok, false, JSON.stringify(r));
  assert.deepEqual(calls, ['GET /jobs', 'GET /jobs/add-presence-cache']);
});

test('full slugs make no extra job-list request', async () => {
  const { calls, deps } = fakeRelay();
  await w.runWorkVerb('show', ['tidy-docs'], deps);
  assert.deepEqual(calls, ['GET /jobs/tidy-docs']);
});

test('roost take (core claim) resolves a short id', async () => {
  const { calls, deps } = fakeRelay();
  const short = w.shortWorkId('fix-login-redirect');
  await w.runRoostVerb('take', [short], deps);
  assert.equal(calls[0], 'GET /jobs');
  assert.ok(calls.slice(1).every(c => !c.includes(short)), calls.join(','));
  assert.ok(calls.some(c => c.includes('fix-login-redirect')), calls.join(','));
});

test('roost land (route verb) resolves a short id', async () => {
  const { calls, deps } = fakeRelay();
  const short = w.shortWorkId('tidy-docs');
  const r = await w.runRoostVerb('land', [short], deps);
  assert.equal(r.exit, 0, r.line);
  assert.deepEqual(calls, ['GET /jobs', 'POST /forge/tidy-docs/land']);
});

test('unknown short id refuses with not-found, never guesses', async () => {
  const { calls, deps } = fakeRelay(['only-job']);
  let bogus = 'w-aaaaaa';
  if (w.shortWorkId('only-job') === bogus) bogus = 'w-bbbbbb';
  const r = await w.runRoostVerb('show', [bogus], deps);
  assert.equal(r.exit, 4, r.line);
  assert.deepEqual(calls, ['GET /jobs']);
});

test('ambiguous short prefix refuses', async () => {
  const res = w.resolveShortId('w-', ['a']);
  assert.equal(res.ok, true); // not a short-id shape: passthrough
  const ids = Array.from({ length: 4000 }, (_, i) => `job-${i}`);
  const counts = new Map();
  for (const id of ids) {
    const p = w.shortWorkId(id).slice(0, 6);
    counts.set(p, [...(counts.get(p) || []), id]);
  }
  const [prefix] = [...counts].find(([, v]) => v.length > 1);
  const r = await w.resolveJobIdVia(async () =>
    ({ status: 200, jobs: ids.map(id => ({ id })) }), prefix);
  assert.equal(r.ok, false);
  assert.match(r.error, /ambiguous/);
});
