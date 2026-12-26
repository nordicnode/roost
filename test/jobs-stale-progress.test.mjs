// Stale-progress truth (Operator 2026-12-25 11:34 PST: 5h-old jobs):
// Created != Claimed != Activity; expiry/reclaim keeps stint;
// heartbeat is liveness not progress, capped at 120m; stale flag
// >60m; auto-release >180m; progress note resets the clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createJobsApi } from '../pc-relay/jobs-api.mjs';

const seed = (t, created) => [{ id: 'job-a', title: 'Alpha roost job',
  state: 'open', priority: 4, assignee: null, lease_until: null,
  deps: [], tags: [], history: [{ at: created, event: 'created', by: 'HAL' }],
  created_at: created, updated_at: created, project: 'roost' }];

test('created vs claimed vs progress; heartbeat cap; auto-release', () => {
  let t = 10_000_000_000;
  const created = t - 5 * 3600_000; // born 5h ago, like Bond's job
  const api = createJobsApi({ roster: ['HAL', 'bond'], now: () => t,
    leaseMs: 30 * 60_000, seedJobs: seed(t, created) });
  const claim = api.handle('POST', '/jobs/job-a/claim', 'bond', {});
  assert.equal(claim.json.job.created_at, created);
  assert.equal(claim.json.job.claimed_since, t);
  assert.equal(claim.json.job.stale_progress, false);
  // 61m, heartbeat renews but stale flag is on; updated_at untouched.
  const upd = claim.json.job.updated_at;
  t += 61 * 60_000;
  // lease expired at +30m; reclaim continues stint, clock not reset
  const re = api.handle('POST', '/jobs/job-a/claim', 'bond', {});
  assert.equal(re.json.job.claimed_since, t - 61 * 60_000);
  assert.equal(re.json.job.stale_progress, true);
  const hb = api.handle('POST', '/jobs/heartbeat', 'bond', {});
  assert.deepEqual(hb.json.renewed, ['job-a']); // <120m still renews
  assert.deepEqual(hb.json.stale, []);
  const got = api.handle('GET', '/jobs/job-a', 'HAL', {}, {});
  assert.equal(got.json.job.last_heartbeat_at, t);
  assert.equal(got.json.job.progress_age_ms, 61 * 60_000);
  // >120m no progress: heartbeat refuses to renew (daemon beats
  // every 5m, so it hits the cap while lease still live)
  for (let i = 0; i < 2; i++) { t += 25 * 60_000;
    api.handle('POST', '/jobs/heartbeat', 'bond', {}); }
  t += 11 * 60_000; // 122m since claim, lease still live
  const hb2 = api.handle('POST', '/jobs/job-a/heartbeat', 'bond', {});
  assert.equal(hb2.status, 409);
  assert.equal(hb2.json.stale_progress, true);
  const bulk = api.handle('POST', '/jobs/heartbeat', 'bond', {});
  assert.deepEqual(bulk.json.renewed, []);
  assert.equal(bulk.json.stale[0].id, 'job-a');
  // progress note resets clock and renews
  const prog = api.handle('POST', '/jobs/job-a/progress', 'bond',
    { note: 'folded pattern abc1234, proof running tests 6/6' });
  assert.equal(prog.status, 200);
  assert.equal(prog.json.job.stale_progress, false);
  assert.equal(prog.json.job.last_progress_at, t);
  // >180m after that: sweep auto-releases to open
  t += 181 * 60_000;
  const list = api.handle('GET', '/jobs', 'HAL', {}, {});
  const job = list.json.jobs.find(j => j.id === 'job-a');
  assert.equal(job.state, 'open');
  assert.equal(job.assignee, null);
  assert.ok(job.history.some(h => ['stale_released', 'lease_expired', 'enforcement_released'].includes(h.event)), 'released by sweep/enforcement');
});

test('desktop shows Imported/Claimed/Activity distinctly', () => {
  const d = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  assert.match(d, /in_progress:\[H\('Owner'\),H\('Source'\),H\('Board since'\),H\('Claimed'\),H\('Activity'\),H\('Lease'\),H\('State'\)\]/);
  assert.match(d, /no progress/);
  assert.match(d, /heartbeat is liveness, not progress/);
  assert.doesNotMatch(d, /<span>Age<\/span>/);
});
