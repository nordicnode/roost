// Board occupancy (Operator 2026-12-25 10:37/10:39 PST): every peer
// holds 1-3 in_progress jobs; zero-occupancy nudge regardless of
// slice claims/P5; bulk heartbeat renews all own; review/done that
// leaves owner at 0 returns needs_claim_next; desktop Imported/Claimed/Activity are distinct,
// lease is a separate labelled chip/column.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';
import { createJobsApi } from '../pc-relay/jobs-api.mjs';

const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

test('jobs-api occupancy + bulk heartbeat + claim-next prompt', () => {
  let t = 1_000_000;
  const api = createJobsApi({ roster: ['HAL', 'bond', 'nord'],
    now: () => t, leaseMs: 1800_000,
    seedJobs: [
      { id: 'job-a', title: 'Alpha roost job', state: 'open', priority: 5,
        assignee: null, lease_until: null, deps: [], tags: [], history: [],
        created_at: t, updated_at: t, project: 'roost' },
      { id: 'job-b', title: 'Beta roost job', state: 'open', priority: 4,
        assignee: null, lease_until: null, deps: [], tags: [], history: [],
        created_at: t, updated_at: t, project: 'roost' },
    ] });
  const claim = api.handle('POST', '/jobs/job-a/claim', 'bond', {});
  assert.equal(claim.status, 200);
  const list = api.handle('GET', '/jobs', 'HAL', {}, {});
  assert.deepEqual(list.json.occupancy, { bond: 1 });
  // Bulk heartbeat renews all own, no id needed.
  t += 20 * 60_000;
  const hb = api.handle('POST', '/jobs/heartbeat', 'bond', {});
  assert.equal(hb.status, 200);
  assert.deepEqual(hb.json.renewed, ['job-a']);
  assert.equal(hb.json.needs_claim_next, true); assert.equal(hb.json.held, 1); assert.equal(hb.json.need, 2); // target 3, not 1-is-fine
  const after1 = api.handle('GET', '/jobs/job-a', 'HAL', {}, {});
  assert.equal(after1.json.job.lease_until, t + 1800_000);
  // Zero holder bulk heartbeat prompts claim-next with suggestion.
  const hb0 = api.handle('POST', '/jobs/heartbeat', 'nord', {});
  assert.equal(hb0.json.needs_claim_next, true);
  assert.equal(hb0.json.suggested_next.id, 'job-b');
  // Transition to review leaving owner at 0 prompts claim-next.
  const rev = api.handle('POST', '/jobs/job-a/transition', 'bond',
    { state: 'review', note: 'proof packet abc1234', decision: 'approve if proof holds' });
  assert.equal(rev.status, 200);
  assert.equal(rev.json.needs_claim_next, true);
  assert.equal(rev.json.suggested_next.id, 'job-b');
  assert.deepEqual(rev.json.occupancy, {});
});

async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-jobs-occ-'));
  dirs.push(dir);
  const tokens = { HAL: 'hal-tok-0123456789abcdef00001',
    bond: 'bond-tok-0123456789abcdef0002',
    nord: 'nord-tok-0123456789abcdef0003' };
  const tokensFile = join(dir, 'agent-tokens.json');
  writeFileSync(tokensFile, JSON.stringify(tokens), { mode: 0o600 });
  const cfg = parseConfig([], { AGENT_COMMS_QUIET: '1',
    AGENT_COMMS_JOBS_SCAN_MS: '3600000' });
  Object.assign(cfg, { bind: '127.0.0.1', port: 0,
    dataDir: join(dir, 'data'), token: 'shared-0123456789abcdef',
    agentTokensFile: tokensFile, requireAgentTokens: true,
    roster: ['operator', 'HAL', 'bond', 'nord'],
    desktopHealthUrl: 'off', log: () => {} });
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, { token = tokens.HAL, method = 'GET', body } = {}) => {
    const r = await fetch(base + path, { method,
      headers: { authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  return { relay, call, tokens };
}

test('under-target peers auto-assigned despite live slice claim (exactly 3)', async () => {
  const { relay, call, tokens } = await start();
  try {
    // nord busy slice but 0 board jobs; bond pulls a job (occupancy 1).
    await call('/claim', { token: tokens.nord, method: 'POST',
      body: { agent: 'nord', key: 'slice-nord-real-work-nord',
        channel: 'roost-dev', ttl_ms: 1800000 } });
    await call('/claim', { token: tokens.bond, method: 'POST',
      body: { agent: 'bond', key: 'slice-bond-real-work-bond',
        channel: 'roost-dev', ttl_ms: 1800000 } });
    const pulled = await call('/jobs/pull', { token: tokens.bond,
      method: 'POST', body: { project: 'roost', scopes: ['pc-relay/**'] } });
    assert.equal(pulled.status, 200, JSON.stringify(pulled.json));
    assert.ok(pulled.json.job?.id);
    relay.state.jobs_nudge = {}; // mutation hook may have nudged on pull
    const r = relay.notifyJobsAwareness('test');
    // Enforcement (Operator 16:27 PST): under-target is auto-assigned,
    // not merely nudged. Seed board fills both peers to exactly 3.
    const list = await call('/jobs?limit=100');
    assert.equal(list.json.occupancy.bond, 3, JSON.stringify(list.json.occupancy));
    assert.equal(list.json.occupancy.nord, 3, JSON.stringify(list.json.occupancy));
    assert.deepEqual(r.under_peers, []);
    const dm = (relay.state.backlog.nord ?? [])
      .find(m => m.payload?.jobs_enforcement?.kind === 'auto_assigned');
    assert.ok(dm, 'nord auto-assign DM in backlog');
    assert.match(dm.payload.text, /auto-assigned/);
    // Bulk heartbeat over HTTP renews bond's job.
    const hb = await call('/jobs/heartbeat', { token: tokens.bond,
      method: 'POST', body: {} });
    assert.equal(hb.status, 200, JSON.stringify(hb.json));
    assert.equal(hb.json.renewed.length, 3); assert.ok(hb.json.renewed.includes(pulled.json.job.id));
    // Immediate rescan: occupancy stable at exactly 3, no churn.
    relay.notifyJobsAwareness('test');
    const list2 = await call('/jobs?limit=100');
    assert.equal(list2.json.occupancy.bond, 3);
    assert.equal(list2.json.occupancy.nord, 3);
  } finally { await relay.close(); }
});

test('desktop Age only age, lease separate labelled chip/column', () => {
  const src = readFileSync(new URL('../desktop/agent-room.mjs',
    import.meta.url), 'utf8');
  assert.match(src, /return h\+'h ago'/);
  assert.match(src, /Lease '\+leaseM\+'m left/);
  assert.match(src, /jobColHeads/); assert.match(src, /H\('Board since'\),H\('Claimed'\),H\('Activity'\),H\('Lease',2\)/);
  assert.doesNotMatch(src.slice(src.indexOf('function jobAge'),
    src.indexOf('function paintJobs')), /⏳/);
  assert.doesNotMatch(src, /agecell[^>]*>'\+jobAge\(j,now\)\+lease/);
});

test('blocked counts toward cap: Nord 7-of-3 class cannot recur', () => {
  let t = 2_000_000;
  const seed = Array.from({ length: 8 }, (_, i) => ({
    id: 'job-cap-' + i, title: 'Cap job ' + i, state: 'open', priority: 5,
    assignee: null, lease_until: null, deps: [], tags: [], history: [],
    created_at: t, updated_at: t, project: 'roost' }));
  const api = createJobsApi({ roster: ['HAL', 'nord', 'bond'],
    now: () => t, leaseMs: 1800_000, seedJobs: seed });
  for (let i = 0; i < 3; i++)
    assert.equal(api.handle('POST', `/jobs/job-cap-${i}/claim`, 'nord', {}).status, 200);
  // Block all 3: slots stay occupied, claim/pull both refused.
  for (let i = 0; i < 3; i++)
    assert.equal(api.handle('POST', `/jobs/job-cap-${i}/transition`, 'nord',
      { state: 'blocked', note: 'awaiting HAL fold', next_check_mins: 30 }).status, 200);
  const capped = api.handle('POST', '/jobs/job-cap-3/claim', 'nord', {});
  assert.equal(capped.status, 409);
  assert.equal(capped.json.held.length, 3);
  assert.match(capped.json.error, /blocked counts/);
  assert.equal(api.handle('POST', '/jobs/pull', 'nord', {}).status, 409);
  // Occupancy truth: held 3 = 0 active + 3 blocked, idle, not under.
  const list = api.handle('GET', '/jobs', 'HAL', {}, {});
  assert.equal(list.json.occupancy.nord, 3);
  assert.deepEqual(list.json.occupancy_detail.nord, { held: 3, active: 0, blocked: 3 });
  assert.ok(list.json.occupancy_summary.idle.includes('nord'));
  assert.ok(!list.json.occupancy_summary.under.some(u => u.agent === 'nord'));
  // Blocked job cannot be stolen or PATCHed by another agent.
  assert.equal(api.handle('POST', '/jobs/job-cap-0/claim', 'bond', {}).status, 409);
  assert.equal(api.handle('PATCH', '/jobs/job-cap-0', 'bond', { title: 'stolen' }).status, 403);
  // Bulk heartbeat does not renew blocked leases.
  const hb = api.handle('POST', '/jobs/heartbeat', 'nord', {});
  assert.deepEqual(hb.json.renewed, []);
  assert.equal(hb.json.blocked_held.length, 3);
  assert.equal(hb.json.needs_trim, true);
  // HAL trim: blocked -> review frees a slot, author preserved,
  // reviewer is not the author; then claim succeeds back to 3.
  const rev = api.handle('POST', '/jobs/job-cap-0/transition', 'HAL',
    { state: 'review', note: 'splice-ready packet abc1234, HAL fold owed',
      decision: 'HAL fold/deploy or changes' });
  assert.equal(rev.status, 200, JSON.stringify(rev.json));
  assert.equal(rev.json.job.assignee, 'nord');
  assert.notEqual(rev.json.job.reviewer, 'nord');
  assert.equal(api.handle('POST', '/jobs/job-cap-3/claim', 'nord', {}).status, 200);
  // Review -> in_progress resurrection is cap-checked too.
  const resurrect = api.handle('POST', '/jobs/job-cap-0/transition', 'nord',
    { state: 'in_progress' });
  assert.equal(resurrect.status, 409);
  // HAL release trims; owner claim-next prompt targets nord.
  const rel = api.handle('POST', '/jobs/job-cap-1/release', 'HAL',
    { note: 'occupancy trim' });
  assert.equal(rel.status, 200);
  assert.equal(rel.json.job.state, 'open');
});
