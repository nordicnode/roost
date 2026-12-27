// Mechanical job-clearing enforcement (Operator 2026-12-25 16:27 PST):
// auto-assign exactly 3, no-diff/submit expiry + reassignment,
// review SLA, landing queue, movement watchdog, forge done gate.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJobsApi } from '../pc-relay/jobs-api.mjs';
import { planAssignments, expiryDecision, landingQueue,
  movementWatchdog, assignmentScore, reviewSlaMs,
  ENFORCEMENT_POLICY } from '../pc-relay/job-enforcement.mjs';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';

const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));
const job = (id, over = {}) => ({ id, title: `Fix relay ${id}`,
  state: 'open', priority: 5, assignee: null, lease_until: null,
  deps: [], tags: [], history: [], created_at: 0, updated_at: 0,
  project: 'roost', ...over });

test('auto-assign fills exactly 3 per peer, scored + deterministic', () => {
  let t = 10_000_000;
  const seed = Array.from({ length: 9 }, (_, i) =>
    job(`job-${i}`, { created_at: t - i * 3600e3 }));
  const api = createJobsApi({ roster: ['HAL', 'bond', 'nord', 'nine'],
    now: () => t, seedJobs: seed,
    nameOf: a => ({ bond: 'Bond', nord: 'Nord', nine: 'Nine' })[a] || a });
  const r = api.handle('POST', '/jobs/enforce', 'HAL', {});
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const occ = r.json.enforcement.occupancy;
  assert.deepEqual(occ.under, []);
  assert.equal(occ.total_held, 9);
  assert.equal(r.json.enforcement.actions
    .filter(a => a.type === 'auto_assigned').length, 9);
  const list = api.handle('GET', '/jobs', 'HAL', {}, {});
  for (const j of list.json.jobs) {
    assert.equal(j.state, 'in_progress');
    assert.ok(j.enforcement.first_diff_due_at > t);
    assert.ok(j.enforcement.submit_due_at > j.enforcement.first_diff_due_at);
    assert.ok(j.history.some(h => h.event === 'auto_assigned'));
  }
  // Second pass is a no-op: exactly 3 is stable, not churn.
  const r2 = api.handle('POST', '/jobs/enforce', 'HAL', {});
  assert.deepEqual(r2.json.enforcement.actions, []);
  // Non-HAL cannot run enforcement.
  assert.equal(api.handle('POST', '/jobs/enforce', 'bond', {}).status, 403);
});

test('no-diff claim expires, reassigns to another agent, cooldown holds', () => {
  let t = 10_000_000;
  const api = createJobsApi({ roster: ['HAL', 'bond', 'nord'],
    now: () => t, leaseMs: 4 * 3600e3,
    seedJobs: [job('job-code'), job('job-b'), job('job-c'),
      job('job-d'), job('job-e'), job('job-f')] });
  api.handle('POST', '/jobs/enforce', 'HAL', {});
  const before = api.handle('GET', '/jobs/job-code', 'HAL', {}, {}).json.job;
  const owner = before.assignee;
  assert.ok(owner);
  // Past P5 first-diff deadline (30m), no diff, no progress.
  t += 31 * 60_000;
  const r = api.handle('POST', '/jobs/enforce', 'HAL', {});
  const rel = r.json.enforcement.actions
    .find(a => a.type === 'released' && a.job_id === 'job-code');
  assert.ok(rel, JSON.stringify(r.json.enforcement.actions));
  assert.equal(rel.reason, 'no_diff');
  assert.equal(rel.agent, owner);
  const afterJ = api.handle('GET', '/jobs/job-code', 'HAL', {}, {}).json.job;
  assert.notEqual(afterJ.assignee, owner); // reassigned, cooldown
  assert.ok(afterJ.assignee);
  assert.equal(afterJ.enforcement.expiries, 1);
  assert.ok(afterJ.history.some(h => h.event === 'enforcement_released'));
});

test('diff earns submit extension; submit overdue then releases', () => {
  let t = 10_000_000;
  const api = createJobsApi({ roster: ['HAL', 'bond'],
    now: () => t, leaseMs: 8 * 3600e3,
    seedJobs: [job('job-x'), job('job-y'), job('job-z')] });
  api.handle('POST', '/jobs/enforce', 'HAL', {});
  const forgeEntries = [{ job_id: 'job-x', agent: 'Bond', state: 'claimed',
    branch: 'agents/bond/x', base_sha: 'aaa', head_sha: 'bbb',
    files: ['pc-relay/relay.mjs'], updated_at: t }];
  t += 121 * 60_000; // past P5 submit 120m, diff exists
  let r = api.handle('POST', '/jobs/enforce', 'HAL',
    { forge_entries: forgeEntries });
  assert.ok(r.json.enforcement.actions
    .some(a => a.type === 'extended' && a.job_id === 'job-x'));
  t += 61 * 60_000; // extension spent
  r = api.handle('POST', '/jobs/enforce', 'HAL',
    { forge_entries: forgeEntries });
  assert.ok(r.json.enforcement.actions
    .some(a => a.type === 'released' && a.job_id === 'job-x'
      && a.reason === 'submit_overdue'));
});

test('review SLA is minutes-scale and overdue review escalates', () => {
  let t = 10_000_000;
  const api = createJobsApi({ roster: ['HAL', 'bond', 'nord'],
    now: () => t,
    seedJobs: [job('job-r', { title: 'Research decision packet',
      tags: ['research'] })] });
  api.handle('POST', '/jobs/job-r/claim', 'bond', {});
  const rev = api.handle('POST', '/jobs/job-r/transition', 'bond',
    { state: 'review', note: 'proof packet abc1234 tests 4/4',
      decision: 'approve if proof holds' });
  assert.equal(rev.status, 200, JSON.stringify(rev.json));
  assert.equal(rev.json.job.review_due_at - t,
    ENFORCEMENT_POLICY.reviewSlaMins[5] * 60_000);
  t += 31 * 60_000;
  const r = api.handle('POST', '/jobs/enforce', 'HAL', {});
  assert.ok(r.json.enforcement.escalations
    .some(e => e.kind === 'review_overdue'));
});

test('forge done gate: branch without landed_sha cannot close', () => {
  let t = 10_000_000;
  const api = createJobsApi({ roster: ['HAL', 'bond'], now: () => t,
    seedJobs: [job('job-g', { assignee: 'bond', state: 'in_progress',
      lease_until: t + 3600e3, claimed_since: t,
      forge: { branch: 'agents/bond/g', state: 'claimed',
        base_sha: 'aaa', head_sha: 'bbb', files: ['x.mjs'] } })] });
  const denied = api.handle('POST', '/jobs/job-g/done', 'bond',
    { note: 'shipped honestly' });
  assert.equal(denied.status, 409);
  assert.match(denied.json.error, /forge gate/);
  // R6-D: forge/kind are server-owned — a client PATCH minting a
  // landed_sha must not walk through the gate (it used to).
  const patch = api.handle('PATCH', '/jobs/job-g', 'bond',
    { forge: { branch: 'agents/bond/g', state: 'landed',
      landed_sha: 'ccc', files: ['x.mjs'] }, kind: 'code' });
  assert.equal(patch.status, 403, JSON.stringify(patch.json));
  assert.match(patch.json.error, /server-owned/);
  assert.equal(api.handle('POST', '/jobs/job-g/done', 'bond',
    { note: 'landed ccc' }).status, 409);
  // Internal forgeSync with a real landed_sha still closes it.
  const done = api.forgeSync('bond', 'job-g', { done: true,
    forge: { branch: 'agents/bond/g', state: 'landed',
      landed_sha: 'ccc', files: ['x.mjs'] },
    note: 'landed via forge' });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.equal(done.json.job.state, 'done');
});

test('28h job: aged P3 outranks fresh P5, review windows shrink', () => {
  // Spot-check job sat open 26h: age bonus capped +51 < one
  // priority level (100), so P3 starved behind fresh P5s.
  const t = 100_000_000_000;
  const aged = job('job-aged', { priority: 3, kind: 'code',
    created_at: t - 26 * 3600e3 });
  const fresh = job('job-fresh-p5', { priority: 5, kind: 'code',
    created_at: t });
  const a = assignmentScore(aged, 'bond', { t });
  const f = assignmentScore(fresh, 'bond', { t });
  assert.ok(a.score > f.score, `${a.score} <= ${f.score}`);
  assert.ok(a.reasons.some(r => r.includes('starvation promotion')));
  // Fresh P5 still beats a merely 2h-old P3: code/priority first
  // until starvation is real.
  const young = job('job-young', { priority: 3, kind: 'code',
    created_at: t - 2 * 3600e3 });
  assert.ok(assignmentScore(young, 'bond', { t }).score < f.score);
  // Aged meta stays buried under fresh code (busywork last).
  const meta = job('job-meta-aged', { priority: 3,
    title: 'Audit triage packet review batch',
    created_at: t - 48 * 3600e3 });
  assert.ok(assignmentScore(meta, 'bond', { t }).score < f.score);
  // Review escalation halves, never resets full: P3 120/60/30.
  assert.equal(reviewSlaMs({ priority: 3 }), 120 * 60_000);
  assert.equal(reviewSlaMs({ priority: 3, review_escalations: 1 }),
    60 * 60_000);
  assert.equal(reviewSlaMs({ priority: 3, review_escalations: 2 }),
    30 * 60_000);
  assert.equal(reviewSlaMs({ priority: 5, review_escalations: 3 }),
    15 * 60_000);
});

test('pure policy: triage after repeated expiries, landing, movement', () => {
  const t = 10_000_000;
  const tired = job('job-tired', { enforcement: { expiries: 3 } });
  const plan = planAssignments([tired, job('job-fresh')],
    ['bond'], t, {});
  assert.deepEqual(plan.triage, ['job-tired']);
  assert.equal(plan.assignments[0].job_id, 'job-fresh');
  const q = landingQueue([
    { job_id: 'a', agent: 'Bond', state: 'approved', updated_at: t - 20 * 60_000 },
    { job_id: 'b', agent: 'Nord', state: 'queued', updated_at: t - 5 * 60_000 },
  ], t);
  assert.equal(q[0].job_id, 'a'); assert.equal(q[0].breach, true);
  assert.equal(q[1].breach, false);
  const stuck = movementWatchdog([
    job('job-open'), job('job-held', { state: 'in_progress',
      assignee: 'bond', history: [{ at: t - 7200e3, event: 'claimed', by: 'bond' }] }),
  ], t);
  assert.equal(stuck.breach, true);
  const moving = movementWatchdog([
    job('job-open'), job('job-held', { state: 'in_progress',
      assignee: 'bond', history: [{ at: t - 60e3, event: 'progress', by: 'bond' }] }),
    job('job-done', { state: 'done',
      history: [{ at: t - 60e3, event: 'done', by: 'nord' }] }),
  ], t);
  assert.equal(moving.breach, false);
  assert.equal(expiryDecision(job('job-b2', { state: 'blocked',
    assignee: 'bond', next_check_at: t - 3600e3 }), t).action, 'release');
});

test('relay scan enforces live: auto-assign + escalation DM + forge gate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-enforce-'));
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
  try {
    // F10: auto-assign only to present seats — bond/nord heartbeat
    // first (a never-seen seat now gets nothing, jobs stay open).
    for (const a of ['bond', 'nord'])
      await call('/heartbeat', { token: tokens[a], method: 'POST',
        body: { agent: a } });
    for (let i = 0; i < 6; i++)
      await call('/jobs', { method: 'POST',
        body: { title: `Fix relay enforcement ${i}`, priority: 5 } });
    relay.notifyJobsAwareness('test');
    const list = await call('/jobs?limit=50');
    const held = list.json.jobs.filter(j => j.state === 'in_progress');
    assert.equal(held.length, 6, JSON.stringify(list.json.counts));
    assert.equal(list.json.occupancy.bond, 3);
    assert.equal(list.json.occupancy.nord, 3);
    assert.ok(list.json.enforcement, 'enforcement summary on list');
    const dm = (relay.state.backlog.bond ?? [])
      .find(m => m.payload?.jobs_enforcement?.kind === 'auto_assigned');
    assert.ok(dm, 'auto-assign DM in bond backlog');
    // Forge gate: named code claim without scopes refused.
    await call('/jobs', { method: 'POST',
      body: { title: 'Fix desktop gate thing', priority: 5 } });
    const open = (await call('/jobs?state=open&limit=50')).json.jobs[0];
    const denied = await call(`/jobs/${open.id}/claim`,
      { token: tokens.bond, method: 'POST', body: {} });
    assert.equal(denied.status, 409, JSON.stringify(denied.json));
    assert.match(denied.json.error, /forge gate/);
  } finally { await relay.close(); }
});
