// Review queue root fix (Operator 2026-12-25 12:05 PST: Review
// 145/348 waiting 11h). Census: 145/145 PARTIAL, 111 keep with no
// expiry, 34 no reviewer, Ten authored 85 — review was parking
// for PARTIAL packets. Entry gate, SLA, keep expiry, WIP caps,
// review duty before new packets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createJobsApi, makeJob } from '../pc-relay/jobs-api.mjs';
import { relayVersion, desktopVersion } from './helpers/hygiene.mjs';

const ROSTER = ['HAL', 'bond', 'nord', 'nine', 'ten'];
function api(opts = {}) {
  let t = 1_000_000_000;
  const jobs = Array.from({ length: 8 }, (_, i) =>
    makeJob({ title: `Review queue job ${i}`, priority: 5 }, t + i));
  const a = createJobsApi({ roster: ROSTER, seedJobs: jobs,
    now: () => t, leaseMs: 3600_000, ...opts });
  return { a, jobs, tick: ms => { t += ms; }, now: () => t };
}
const submit = (a, id, who = 'ten', extra = {}) => {
  assert.equal(a.handle('POST', `/jobs/${id}/claim`, who).status, 200);
  return a.handle('POST', `/jobs/${id}/transition`, who,
    { state: 'review', note: 'packet abc1234 tests 9/9 live proof',
      decision: 'approve if live proof holds', ...extra });
};

test('entry gate: evidence + decision required, PARTIAL-owed refused', () => {
  const { a, jobs } = api();
  const id = jobs[0].id;
  a.handle('POST', `/jobs/${id}/claim`, 'ten');
  assert.equal(a.handle('POST', `/jobs/${id}/transition`, 'ten',
    { state: 'review' }).status, 400, 'no evidence');
  assert.equal(a.handle('POST', `/jobs/${id}/transition`, 'ten',
    { state: 'review', note: 'packet abc1234 tests 9/9' }).status,
    400, 'generic acceptance needs decision');
  assert.equal(a.handle('POST', `/jobs/${id}/transition`, 'ten',
    { state: 'review',
      note: 'PARTIAL packet abc1234, HAL fold owed until live' }).status,
    400, 'decision missing first');
  assert.equal(a.handle('POST', `/jobs/${id}/transition`, 'ten',
    { state: 'review', decision: 'x',
      note: 'PARTIAL packet abc1234, HAL fold owed' }).status,
    200, 'explicit decision admits genuinely reviewable PARTIAL');
});

test('submit auto-assigns balanced non-author reviewer + SLA due', () => {
  const { a, jobs, now } = api();
  const r = submit(a, jobs[0].id);
  assert.equal(r.status, 200);
  assert.ok(r.json.job.reviewer && r.json.job.reviewer !== 'ten');
  assert.equal(r.json.job.review_due_at, now() + 30 * 60_000, 'P5 SLA 30m (enforcement)');
  assert.equal(r.json.job.review_decision_needed,
    'approve if live proof holds');
  const list = a.handle('GET', '/jobs', 'HAL', {}, {});
  assert.equal(list.json.review_queue.total, 1);
  assert.equal(list.json.review_queue.unassigned, 0);
  // named reviewer honoured, self-review assignment refused to auto
  const r2 = submit(a, jobs[1].id, 'ten', { reviewer: 'nord' });
  assert.equal(r2.json.job.reviewer, 'nord');
  const bad = a.handle('POST', `/jobs/${jobs[1].id}/review-assign`,
    'HAL', { reviewer: 'ten' });
  assert.equal(bad.status, 403, 'author cannot be reviewer');
});

test('decision flag clears on verdict, never counts done/open', () => {
  const { a, jobs } = api();
  const r = submit(a, jobs[0].id);
  const reviewer = r.json.job.reviewer;
  const changed = a.handle('POST', `/jobs/${jobs[0].id}/review`,
    reviewer, { verdict: 'changes', note: 'needs another pass' });
  assert.equal(changed.json.job.state, 'open');
  assert.equal(changed.json.job.review_decision_needed, null);
  const r2 = submit(a, jobs[1].id);
  const approved = a.handle('POST', `/jobs/${jobs[1].id}/review`,
    r2.json.job.reviewer,
    { verdict: 'approve', note: 'proof holds, land it' });
  assert.equal(approved.json.job.state, 'done');
  assert.equal(approved.json.job.review_decision_needed, null);
});

test('keep expires <=2h, sweep escalates + reassigns, 3rd expiry opens', () => {
  const { a, jobs, tick } = api();
  const id = jobs[0].id;
  const r = submit(a, id);
  const first = r.json.job.reviewer;
  const kept = a.handle('POST', `/jobs/${id}/review`, first,
    { verdict: 'keep', note: 'waiting on live drill', keep_mins: 9999 });
  assert.equal(kept.status, 200);
  assert.ok(kept.json.job.review_keep_until
    <= kept.json.job.review_requested_at + 2 * 3600_000 + 1000,
    'keep capped at 2h');
  tick(2 * 3600_000 + 1000);
  const after = a.handle('GET', `/jobs/${id}`, 'HAL', {}, {});
  assert.equal(after.json.job.state, 'review');
  assert.equal(after.json.job.review_escalations, 1);
  assert.notEqual(after.json.job.reviewer, first, 'reassigned');
  // Two more SLA expiries -> back to open, no indefinite parking.
  tick(2 * 3600_000 + 1000);
  a.handle('GET', '/jobs', 'HAL', {}, {});
  tick(2 * 3600_000 + 1000);
  const opened = a.handle('GET', `/jobs/${id}`, 'HAL', {}, {});
  assert.equal(opened.json.job.state, 'open');
  assert.ok(opened.json.job.history
    .some(h => h.event === 'review_expired_open'));
});

test('author WIP cap + global cap + review duty before pull', () => {
  const { a, jobs } = api({ reviewAuthorCap: 2 });
  assert.equal(submit(a, jobs[0].id).status, 200);
  assert.equal(submit(a, jobs[1].id).status, 200);
  const third = submit(a, jobs[2].id);
  assert.equal(third.status, 409, 'author cap');
  assert.match(third.json.error, /author review WIP cap/);
  const g = api({ reviewWipCap: 1, reviewAuthorCap: 9 });
  assert.equal(submit(g.a, g.jobs[0].id).status, 200);
  assert.equal(submit(g.a, g.jobs[1].id, 'bond').status, 409,
    'global WIP cap');
});

test('legacy review backfill: assignment + due + summary', () => {
  let t = 2_000_000_000;
  const legacy = { ...makeJob({ title: 'Legacy parked packet', priority: 5 }, t - 11 * 3600_000),
    state: 'review', assignee: 'ten',
    history: [{ at: t - 11 * 3600_000, event: 'review', by: 'ten',
      note: 'PARTIAL packet' },
      { at: t - 5 * 3600_000, event: 'review_kept', by: 'nord',
        verdict: 'keep', note: 'still partial' }] };
  const a = createJobsApi({ roster: ROSTER, seedJobs: [legacy],
    now: () => t });
  const list = a.handle('GET', '/jobs', 'HAL', {}, {});
  const j = list.json.jobs[0];
  assert.ok(j.reviewer && j.reviewer !== 'ten', 'assigned');
  assert.ok(j.review_due_at, 'due set');
  assert.equal(list.json.review_queue.total, 1);
  assert.ok(list.json.review_queue.oldest_wait_ms >= 11 * 3600_000 - 1000);
});

test('relay/desktop/charter carry review queue truth', () => {
  const relay = readFileSync(new URL('../pc-relay/relay.mjs',
    import.meta.url), 'utf8');
  const desk = readFileSync(new URL('../desktop/agent-room.mjs',
    import.meta.url), 'utf8');
  const charter = readFileSync(new URL('../AGENTS.md',
    import.meta.url), 'utf8');
  assert.ok(relay.includes(relayVersion()));
  assert.match(relay, /Review duty overdue/);
  assert.ok(desk.includes(desktopVersion()));
  assert.match(desk, /OVERDUE/);
  assert.match(desk, /review_queue/);
  assert.match(charter, /Review queue is a decision queue, not parking/);
});
