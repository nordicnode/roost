// Root stale-progress system simulations (Operator 2026-12-25
// 11:39 PST "smart, sophisticated, robust"): heartbeat-no-progress,
// genuine long job, blocked+next-check, zombie fencing,
// release/reassign, duplicate/generic progress, clock skew,
// adaptive thresholds, honest unknown backfill.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJobsApi } from '../pc-relay/jobs-api.mjs';

const mk = (t, over = {}) => createJobsApi({ roster: ['HAL', 'bond', 'nine'],
  now: () => t.value, leaseMs: 30 * 60_000,
  seedJobs: [{ id: 'job-a', title: 'Alpha roost job', state: 'open',
    priority: 4, assignee: null, lease_until: null, deps: [], tags: [],
    history: [{ at: t.value, event: 'created', by: 'HAL' }],
    created_at: t.value, updated_at: t.value, project: 'roost', ...over }] });
const beat = (api, who = 'bond') => api.handle('POST', '/jobs/heartbeat', who, {});
const advanceBeating = (api, t, mins, who = 'bond') => {
  for (let done = 0; done < mins; done += 25) {
    t.value += Math.min(25, mins - done) * 60_000; beat(api, who);
  }
};

test('heartbeat alone cannot renew indefinitely; escalated then released', () => {
  const t = { value: 10_000_000_000 }; const api = mk(t);
  api.handle('POST', '/jobs/job-a/claim', 'bond', {});
  advanceBeating(api, t, 125); // P4 cap 120m
  const got = api.handle('GET', '/jobs/job-a', 'HAL', {}, {}).json.job;
  assert.equal(got.activity_state, 'escalated');
  assert.equal(beat(api).json.renewed.length, 0);
  advanceBeating(api, t, 60); // >180m release window
  const after = api.handle('GET', '/jobs/job-a', 'HAL', {}, {}).json.job;
  assert.equal(after.state, 'open');
  assert.equal(after.activity_state, 'released');
  assert.ok(after.history.some(h => h.event === 'stale_released'));
});

test('genuine long job: substantive progress keeps renewing', () => {
  const t = { value: 10_000_000_000 }; const api = mk(t);
  api.handle('POST', '/jobs/job-a/claim', 'bond', {});
  for (let i = 0; i < 6; i++) {
    advanceBeating(api, t, 50);
    const p = api.handle('POST', '/jobs/job-a/progress', 'bond',
      { note: `stage ${i} landed, tests ${i + 3}/${i + 3} pass, shared roost-dev/stage-${i}.md` });
    assert.equal(p.status, 200, JSON.stringify(p.json));
    assert.equal(p.json.job.activity_state, 'active');
  }
  assert.equal(api.handle('GET', '/jobs/job-a', 'HAL', {}, {}).json.job.state, 'in_progress');
});

test('generic and duplicate progress rejected, clock not reset', () => {
  const t = { value: 10_000_000_000 }; const api = mk(t);
  api.handle('POST', '/jobs/job-a/claim', 'bond', {});
  assert.equal(api.handle('POST', '/jobs/job-a/progress', 'bond',
    { note: 'still working' }).status, 400);
  assert.equal(api.handle('POST', '/jobs/job-a/progress', 'bond',
    { note: 'making good headway on the thing today' }).status, 400);
  const note = 'folded guard abc1234, tests 8/8, shared roost-dev/guard.md';
  assert.equal(api.handle('POST', '/jobs/job-a/progress', 'bond', { note }).status, 200);
  t.value += 20 * 60_000;
  assert.equal(api.handle('POST', '/jobs/job-a/progress', 'bond', { note }).status, 409);
  const got = api.handle('GET', '/jobs/job-a', 'HAL', {}, {}).json.job;
  assert.equal(got.progress_age_ms, 20 * 60_000);
});

test('blocked requires reason+next check, pauses then escalates', () => {
  const t = { value: 10_000_000_000 }; const api = mk(t);
  api.handle('POST', '/jobs/job-a/claim', 'bond', {});
  assert.equal(api.handle('POST', '/jobs/job-a/transition', 'bond',
    { state: 'blocked', note: 'waiting on PC' }).status, 400);
  const b = api.handle('POST', '/jobs/job-a/transition', 'bond',
    { state: 'blocked', note: 'waiting on PC reboot window', next_check_mins: 120 });
  assert.equal(b.status, 200);
  assert.equal(b.json.job.activity_state, 'blocked');
  t.value += 100 * 60_000;
  assert.equal(api.handle('GET', '/jobs/job-a', 'HAL', {}, {}).json.job.stale_progress, false);
  t.value += 50 * 60_000; // past next-check, progress age 150m
  const got = api.handle('GET', '/jobs/job-a', 'HAL', {}, {}).json.job;
  assert.equal(got.activity_state, 'escalated');
});

test('zombie fencing: old epoch cannot write after release/reassign', () => {
  const t = { value: 10_000_000_000 }; const api = mk(t);
  const c1 = api.handle('POST', '/jobs/job-a/claim', 'bond', {}).json.job;
  api.handle('POST', '/jobs/job-a/release', 'bond',
    { fencing_token: c1.fencing_token, note: 'handing over, partial in shared roost-dev/partial.md' });
  const c2 = api.handle('POST', '/jobs/job-a/claim', 'nine', {}).json.job;
  assert.ok(c2.fencing_token > c1.fencing_token);
  // zombie bond daemon with old token, and nine with old token
  assert.equal(api.handle('POST', '/jobs/job-a/progress', 'nine',
    { fencing_token: c1.fencing_token, note: 'zombie write abc1234 tests 1/1' }).status, 409);
  assert.equal(api.handle('POST', '/jobs/job-a/progress', 'nine',
    { fencing_token: c2.fencing_token, note: 'took over, partial verified abc1234 tests 4/4' }).status, 200);
  const got = api.handle('GET', '/jobs/job-a', 'HAL', {}, {}).json.job;
  assert.ok(got.history.some(h => h.event === 'released' && /partial/.test(h.note)));
});

test('adaptive thresholds + clock skew + unknown backfill', () => {
  const t = { value: 10_000_000_000 };
  const api = mk(t, { priority: 5 });
  const th = api.thresholds({ priority: 5, tags: [] });
  assert.equal(th.stale_ms, 45 * 60_000);
  assert.equal(api.thresholds({ priority: 3, tags: ['large'] }).stale_ms, 180 * 60_000);
  api.handle('POST', '/jobs/job-a/claim', 'bond', {});
  advanceBeating(api, t, 46);
  assert.equal(api.handle('GET', '/jobs/job-a', 'HAL', {}, {}).json.job.activity_state, 'stale');
  // skew: future progress timestamp clamps, flagged
  const t2 = { value: 10_000_000_000 };
  const api2 = mk(t2, { state: 'in_progress', assignee: 'bond',
    lease_until: t2.value + 1800_000,
    last_progress_at: t2.value + 3600_000, history: [] });
  const got = api2.handle('GET', '/jobs/job-a', 'HAL', {}, {}).json.job;
  assert.equal(got.clock_skew, true);
  assert.equal(got.progress_age_ms, 0);
  assert.equal(got.claimed_since_source, 'unknown');
});

test('activity truth: P5 progress 20m ago is quiet, not active; repeat evidence rejected', () => {
  const t = { value: 10_000_000_000 }; const api = mk(t, { priority: 5 });
  api.handle('POST', '/jobs/job-a/claim', 'bond', {});
  const note = 'candidate 2fc7c7b7 tests 26/26, kill proof 2/2; HAL fold owed';
  assert.equal(api.handle('POST', '/jobs/job-a/progress', 'bond', { note }).status, 200);
  t.value += 10 * 60_000;
  assert.equal(api.handle('GET', '/jobs/job-a', 'HAL', {}, {}).json.job.activity_state, 'active');
  t.value += 10 * 60_000; // 20m since progress, P5 stale is 45m
  const got = api.handle('GET', '/jobs/job-a', 'HAL', {}, {}).json.job;
  assert.equal(got.activity_state, 'quiet');
  assert.equal(got.thresholds.active_ms, 11.25 * 60_000);
  assert.equal(got.thresholds.stale_ms, 45 * 60_000);
  // Same evidence reworded does not reset the clock.
  assert.equal(api.handle('POST', '/jobs/job-a/progress', 'bond',
    { note: 'PARTIAL 2fc7c7b7 tests 26/26, kill proof 2/2; HAL fold into live desktop owed' }).status, 409);
  assert.equal(api.handle('GET', '/jobs/job-a', 'HAL', {}, {}).json.job.progress_age_ms, 20 * 60_000);
  // One new evidence token passes.
  assert.equal(api.handle('POST', '/jobs/job-a/progress', 'bond',
    { note: 'folded 9abcdef1 live, tests 27/27' }).status, 200);
});
