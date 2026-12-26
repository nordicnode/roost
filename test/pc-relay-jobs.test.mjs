// Jobs relay splice proof (Bond jobs-api.mjs b6947727 + seed dea7752c
// into pc-relay/relay.mjs roost-45): identity-bound /jobs over real
// HTTP. Bound token lists the committed seed fixture
// (test/fixtures/job-board-seed.json); shared token refused
// (401 require / 403 audit); impersonation via ?agent= or body agent
// 403; Bond routes and Lark aliases (POST /jobs/claim|done {agent,id},
// pull {agent,id}) both work; state persists across restart; corrupt
// jobs state = /jobs 503 with chat/health up and file untouched.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, rmSync }
  from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';
import { relayVersion, jobSeedFixture, jobSeedFixturePath }
  from './helpers/hygiene.mjs';

const SHARED = 'shared-token-0123456789abcdef';
const HAL = 'hal-token-0123456789abcdef0001';
const BOND = 'bond-token-0123456789abcdef002';
const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

async function start({ requireAgentTokens = true, dir = null } = {}) {
  dir ??= mkdtempSync(join(tmpdir(), 'relay-jobs-'));
  if (!dirs.includes(dir)) dirs.push(dir);
  const tokensFile = join(dir, 'agent-tokens.json');
  writeFileSync(tokensFile, JSON.stringify({ HAL, bond: BOND }),
    { mode: 0o600 });
  const cfg = parseConfig([], { AGENT_COMMS_QUIET: '1' });
  Object.assign(cfg, { bind: '127.0.0.1', port: 0,
    dataDir: join(dir, 'data'), token: SHARED,
    agentTokensFile: tokensFile, requireAgentTokens,
    roster: ['operator', 'HAL', 'bond'],
    jobsSeedPath: jobSeedFixturePath(), // committed fixture, not live seed
    desktopHealthUrl: 'off', log: () => {} });
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, { token = HAL, method = 'GET', body } = {}) => {
    const r = await fetch(base + path, { method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  return { relay, call, dir };
}

test('require mode: bound 200/fixture, shared 401, impersonation 403', async () => {
  const { relay, call } = await start();
  try {
    const h = await call('/health', { token: null });
    assert.equal(h.json.relay_version, relayVersion());
    assert.equal(h.json.jobs, true);
    assert.equal(h.json.identity.mode, 'require');
    const list = await call('/jobs?agent=HAL');
    assert.equal(list.status, 200);
    assert.equal(list.json.total, jobSeedFixture().length);
    assert.equal(list.json.counts.open, jobSeedFixture().length);
    assert.equal((await call('/jobs?agent=HAL', { token: SHARED })).status,
      401);
    assert.equal((await call('/jobs?agent=bond')).status, 403);
    assert.equal((await call('/jobs/pull',
      { method: 'POST', body: { agent: 'bond' } })).status, 403);
    assert.equal((await call('/jobs', { token: null })).status, 401);
  } finally { await relay.close(); }
});

test('audit mode: shared token still refused on /jobs (403)', async () => {
  const { relay, call } = await start({ requireAgentTokens: false });
  try {
    assert.equal((await call('/jobs', { token: SHARED })).status, 403);
    assert.equal((await call('/jobs?agent=HAL')).status, 200);
  } finally { await relay.close(); }
});

test('Bond routes + Lark aliases: pull/claim/done, owner-only', async () => {
  const { relay, call, dir } = await start();
  let createdId;
  try {
    const created = await call('/jobs', { method: 'POST',
      body: { title: 'Splice proof job', priority: 5 } });
    assert.equal(created.status, 201);
    createdId = created.json.job.id;
    // Lark pull {agent,id} claims that specific job, not pull-next.
    const pulled = await call('/jobs/pull', { method: 'POST',
      body: { agent: 'HAL', id: createdId } });
    assert.equal(pulled.status, 200);
    assert.equal(pulled.json.job.id, createdId);
    assert.equal(pulled.json.job.assignee, 'HAL');
    assert.ok(pulled.json.job.lease_until > Date.now());
    // Bond claim by another identity 409; non-owner done 403 both shapes.
    assert.equal((await call(`/jobs/${createdId}/claim`,
      { token: BOND, method: 'POST', body: {} })).status, 409);
    assert.equal((await call('/jobs/done', { token: BOND, method: 'POST',
      body: { agent: 'bond', id: createdId } })).status, 403);
    // Lark done {agent,id,note} by owner.
    const done = await call('/jobs/done', { method: 'POST',
      body: { agent: 'HAL', id: createdId, note: 'proof' } });
    assert.equal(done.status, 200);
    assert.equal(done.json.job.state, 'done');
    // Lark claim alias + Bond done route on a second job.
    const c2 = await call('/jobs', { method: 'POST',
      body: { title: 'Second splice job', priority: 4 } });
    const id2 = c2.json.job.id;
    // Enforcement auto-assigned bond to exactly 3: a 4th claim caps.
    const capped = await call('/jobs/claim', { token: BOND,
      method: 'POST', body: { agent: 'bond', id: id2, scopes: ['pc-relay/**'] } });
    assert.equal(capped.status, 409);
    // Forge gate on a held code job: branch, not landed -> done 409.
    const heldBond = (await call('/jobs?limit=100')).json.jobs
      .filter(j => j.assignee === 'bond' && j.state === 'in_progress');
    assert.equal(heldBond.length, 3);
    const gateId = heldBond[0].id;
    await call(`/jobs/${gateId}/claim`, { token: BOND, method: 'POST',
      body: { scopes: ['pc-relay/**'] } });
    assert.equal((await call(`/jobs/${gateId}/done`, { token: BOND,
      method: 'POST', body: {} })).status, 409);
    // Pull-next (no id) claims a priority-5 seed job for the caller.
    const next = await call('/jobs/pull', { method: 'POST',
      body: { agent: 'HAL' } });
    assert.equal(next.status, 200);
    assert.equal(next.json.job.priority, 5);
    assert.equal(next.json.job.assignee, 'HAL');
  } finally { await relay.close(); }
  // Restart on same data dir: state preserved, not reseeded.
  const again = await start({ dir });
  try {
    const list = await again.call('/jobs?agent=HAL&limit=500');
    assert.equal(list.json.total, jobSeedFixture().length + 2);
    assert.ok(list.json.counts.done >= 1);
    assert.equal(list.json.counts.in_progress, 4); // bond exactly 3 auto-assigned + HAL pull assert.equal(list.json.counts.claimed, 0);
    const got = await again.call(`/jobs/${createdId}`);
    assert.equal(got.json.job.state, 'done');
  } finally { await again.relay.close(); }
});

test('corrupt jobs state: /jobs 503, health up, file untouched', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-jobs-corrupt-'));
  dirs.push(dir);
  mkdirSync(join(dir, 'data'), { recursive: true });
  const stateFile = join(dir, 'data', 'jobs-state.json');
  writeFileSync(stateFile, '{corrupt');
  const { relay, call } = await start({ dir });
  try {
    const h = await call('/health', { token: null });
    assert.equal(h.status, 200);
    assert.equal(h.json.jobs, false);
    assert.equal((await call('/jobs?agent=HAL')).status, 503);
    assert.equal(readFileSync(stateFile, 'utf8'), '{corrupt');
  } finally { await relay.close(); }
});
