import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJobsApi, JobsStateCorrupt, makeJob } from './jobs-api.mjs';

const A = 'bond@test', B = 'nord@test', OUT = 'mallory@test';
const seed = () => [
  { ...makeJob({ title: 'Low job', priority: 2 }, 1000) },
  { ...makeJob({ title: 'High job', priority: 5 }, 2000) },
  { ...makeJob({ title: 'Mid job', priority: 4 }, 1500) },
];
const api = (opts = {}) => createJobsApi({ roster: [A, B], seedJobs: seed(), now: () => 10_000, ...opts });
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'jobs-api-'));

test('CRUD: list sorted, get, create, update, duplicate refused', () => {
  const a = api();
  const list = a.handle('GET', '/jobs', A);
  assert.equal(list.status, 200);
  assert.deepEqual(list.json.jobs.map(j => j.title), ['High job', 'Mid job', 'Low job']);
  assert.equal(list.json.counts.open, 3);
  const id = list.json.jobs[0].id;
  assert.equal(a.handle('GET', `/jobs/${id}`, B).json.job.title, 'High job');
  assert.equal(a.handle('GET', '/jobs/job-nope', A).status, 404);
  const made = a.handle('POST', '/jobs', A, { title: 'New thing', priority: 9, tags: ['x'] });
  assert.equal(made.status, 201);
  assert.equal(made.json.job.priority, 5); // clamped
  assert.equal(a.handle('POST', '/jobs', B, { title: 'New thing!' }).status, 409); // fingerprint dupe
  assert.equal(a.handle('POST', '/jobs', A, { title: '  ' }).status, 400);
  const upd = a.handle('PATCH', `/jobs/${made.json.job.id}`, B, { detail: 'd', priority: 1 });
  assert.equal(upd.status, 200); assert.equal(upd.json.job.detail, 'd');
  assert.equal(a.handle('PATCH', `/jobs/${id}`, A, { state: 'done' }).status, 400); // no state via update
  assert.equal(a.handle('PATCH', `/jobs/${id}`, A, { assignee: B }).status, 403); // body identity mismatch
  assert.equal(a.handle('GET', '/jobs', A, {}, { state: 'open', limit: 2 }).json.jobs.length, 2);
});

test('identity-bound: non-roster and missing identity refused everywhere', () => {
  const a = api();
  for (const [m, p, body] of [['GET', '/jobs'], ['POST', '/jobs', { title: 'x' }], ['POST', '/jobs/pull'],
                              ['POST', '/jobs/job-high-job/claim'], ['GET', '/jobs/job-high-job']]) {
    assert.equal(a.handle(m, p, OUT, body).status, 403, `${m} ${p} outsider`);
    assert.equal(a.handle(m, p, null, body).status, 401, `${m} ${p} anon`);
  }
  assert.throws(() => createJobsApi({ roster: [], seedJobs: seed() }), /roster required/);
  // spoof: roster caller claiming in body to be someone else
  assert.equal(a.handle('POST', '/jobs/job-high-job/claim', A, { agent: B }).status, 403);
  assert.equal(a.handle('POST', '/jobs/pull', A, { identity: B }).status, 403);
});

test('claim contention: second claim 409, owner renew ok, expired lease reclaimable', () => {
  let t = 10_000;
  const a = createJobsApi({ roster: [A, B], seedJobs: seed(), leaseMs: 1000, now: () => t });
  assert.equal(a.handle('POST', '/jobs/job-high-job/claim', A).status, 200);
  const held = a.handle('POST', '/jobs/job-high-job/claim', B);
  assert.equal(held.status, 409); assert.equal(held.json.assignee, A);
  assert.equal(a.handle('POST', '/jobs/job-high-job/claim', A).status, 200); // renew
  t += 1001; // lease expires
  const re = a.handle('POST', '/jobs/job-high-job/claim', B);
  assert.equal(re.status, 200); assert.equal(re.json.job.assignee, B);
});

test('pull-next: highest priority open unclaimed, atomically claimed, ordering drains', () => {
  const a = api();
  const p1 = a.handle('POST', '/jobs/pull', A);
  assert.equal(p1.json.job.title, 'High job');
  assert.equal(p1.json.job.state, 'in_progress'); // claim means started assert.equal(p1.json.job.assignee, A);
  const p2 = a.handle('POST', '/jobs/pull', B);
  assert.equal(p2.json.job.title, 'Mid job'); // claimed High skipped
  assert.equal(a.handle('POST', '/jobs/pull', B).json.job.title, 'Low job');
  assert.equal(a.handle('POST', '/jobs/pull', A).json.job, null); // drained, not an error
});

test('pull respects deps: blocked high job skipped until dep done', () => {
  const dep = makeJob({ title: 'Dep job', priority: 1 }, 500);
  const top = makeJob({ title: 'Top job', priority: 5, deps: [dep.id] }, 600);
  const a = createJobsApi({ roster: [A, B], seedJobs: [top, dep], now: () => 10_000 });
  assert.equal(a.handle('POST', `/jobs/${top.id}/claim`, A).status, 409); // deps unmet
  assert.equal(a.handle('POST', '/jobs/pull', A).json.job.title, 'Dep job');
  a.handle('POST', `/jobs/${dep.id}/done`, A);
  assert.equal(a.handle('POST', '/jobs/pull', B).json.job.title, 'Top job');
});

test('done/release/transition: owner only, non-owner 403, unclaimed 409', () => {
  const a = api();
  assert.equal(a.handle('POST', '/jobs/job-high-job/done', A).status, 409); // unclaimed
  a.handle('POST', '/jobs/job-high-job/claim', A);
  assert.equal(a.handle('POST', '/jobs/job-high-job/done', B).status, 403);
  assert.equal(a.handle('POST', '/jobs/job-high-job/release', B).status, 403);
  assert.equal(a.handle('POST', '/jobs/job-high-job/transition', B, { state: 'in_progress' }).status, 403);
  assert.equal(a.handle('PATCH', '/jobs/job-high-job', B, { detail: 'hijack' }).status, 403);
  assert.equal(a.handle('POST', '/jobs/job-high-job/transition', A, { state: 'in_progress' }).status, 200);
  const rel = a.handle('POST', '/jobs/job-high-job/release', A);
  assert.equal(rel.json.job.state, 'open'); assert.equal(rel.json.job.assignee, null);
  a.handle('POST', '/jobs/job-high-job/claim', B);
  const done = a.handle('POST', '/jobs/job-high-job/done', B, { note: 'shipped' });
  assert.equal(done.status, 200); assert.equal(done.json.counts.done, 1);
  assert.equal(a.handle('POST', '/jobs/job-high-job/claim', A).status, 409); // done not claimable
});

test('persistence: atomic state file round-trips claim across restart', () => {
  const dir = tmp(); const statePath = path.join(dir, 'jobs-state.json');
  const a = createJobsApi({ roster: [A, B], statePath, seedJobs: seed(), now: () => 10_000 });
  a.handle('POST', '/jobs/job-high-job/claim', A);
  assert.ok(fs.existsSync(statePath));
  assert.equal(fs.readdirSync(dir).filter(f => f.includes('.tmp-')).length, 0); // no tmp litter
  const b = createJobsApi({ roster: [A, B], statePath, now: () => 10_000 }); // no seed needed
  const j = b.handle('GET', '/jobs/job-high-job', B).json.job;
  assert.equal(j.assignee, A); assert.equal(j.state, 'in_progress');
  assert.equal(b.handle('GET', '/jobs', A).json.total, 3);
});

test('corrupt state fail-closed: never starts empty, file untouched', () => {
  const dir = tmp(); const statePath = path.join(dir, 'jobs-state.json');
  for (const bad of ['{not json', '', '   ', '{"jobs":"nope"}', '{"jobs":[{"id":"x"}]}',
                     JSON.stringify({ jobs: [seed()[0], seed()[0]] })]) {
    fs.writeFileSync(statePath, bad);
    assert.throws(() => createJobsApi({ roster: [A], statePath, seedJobs: seed() }), JobsStateCorrupt, JSON.stringify(bad.slice(0, 20)));
    assert.equal(fs.readFileSync(statePath, 'utf8'), bad); // untouched
  }
  // 0-job state and missing-state-without-seed also refuse (never-empty)
  fs.writeFileSync(statePath, '{"version":1,"jobs":[]}');
  assert.throws(() => createJobsApi({ roster: [A], statePath }), JobsStateCorrupt);
  assert.throws(() => createJobsApi({ roster: [A], statePath: path.join(dir, 'missing.json') }), JobsStateCorrupt);
  // explicit opt-in is the only way to boot empty
  const empty = createJobsApi({ roster: [A], statePath: path.join(dir, 'fresh.json'), allowEmptyInit: true });
  assert.equal(empty.handle('GET', '/jobs', A).json.total, 0);
});

test('seed shape: real 64-job seed loads, pull takes a priority-5 job', () => {
  const seedPath = new URL('./incoming/job-board-seed.json', import.meta.url);
  if (!fs.existsSync(seedPath)) return; // seed snapshot only in Bond workspace; skip elsewhere
  const jobs = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  assert.equal(jobs.length, 64);
  const a = createJobsApi({ roster: [A, B], seedJobs: jobs });
  assert.equal(a.handle('GET', '/jobs', A).json.total, 64);
  const pulled = a.handle('POST', '/jobs/pull', A).json.job;
  assert.equal(pulled.priority, 5); assert.equal(pulled.assignee, A);
});

test('reviewer transition: approve/changes/keep, no self-approve (roost-50)', () => {
  const a = api(); const id = 'job-high-job';
  const toReview = who => {
    assert.equal(a.handle('POST', `/jobs/${id}/claim`, who).status, 200);
    assert.equal(a.handle('POST', `/jobs/${id}/transition`, who, { state: 'review', note: 'proof packet abc1234 tests 3/3', decision: 'approve if proof holds' }).status, 200);
  };
  // not in review yet
  assert.equal(a.handle('POST', `/jobs/${id}/review`, B, { verdict: 'approve', note: 'ok' }).status, 409);
  toReview(A);
  // author cannot self-close or self-review any verdict
  assert.equal(a.handle('POST', `/jobs/${id}/done`, A, { note: 'mine' }).status, 403);
  for (const verdict of ['approve', 'changes', 'keep'])
    assert.equal(a.handle('POST', `/jobs/${id}/review`, A, { verdict, note: 'self' }).status, 403, verdict);
  // verdict/note validation
  assert.equal(a.handle('POST', `/jobs/${id}/review`, B, { verdict: 'shrug', note: 'x' }).status, 400);
  assert.equal(a.handle('POST', `/jobs/${id}/review`, B, { verdict: 'keep', note: '  ' }).status, 400);
  assert.equal(a.handle('POST', `/jobs/${id}/review`, B, { verdict: 'keep', note: 'x'.repeat(2001) }).status, 400);
  assert.equal(a.handle('POST', '/jobs/job-nope/review', B, { verdict: 'keep', note: 'x' }).status, 404);
  // keep: PARTIAL verdict recorded, state/assignee unchanged
  const kept = a.handle('POST', `/jobs/${id}/review`, B, { verdict: 'keep_review', note: 'hash-exact, live proof owed' });
  assert.equal(kept.status, 200); assert.equal(kept.json.job.state, 'review');
  assert.equal(kept.json.job.assignee, A);
  assert.equal(kept.json.job.history.at(-1).event, 'review_kept');
  assert.equal(kept.json.job.history.at(-1).by, B);
  // changes: back to open unassigned, claimable again
  const ch = a.handle('POST', `/jobs/${id}/review`, B, { verdict: 'request_changes', note: 'fix anchors' });
  assert.equal(ch.status, 200); assert.equal(ch.json.job.state, 'open');
  assert.equal(ch.json.job.assignee, null); assert.equal(ch.json.job.lease_until, null);
  assert.equal(ch.json.job.history.at(-1).event, 'review_changes_requested');
  // approve: independent reviewer closes, author attribution kept
  toReview(A);
  const ap = a.handle('POST', `/jobs/${id}/review`, B, { verdict: 'approved', note: 'verified live' });
  assert.equal(ap.status, 200); assert.equal(ap.json.job.state, 'done');
  assert.equal(ap.json.job.assignee, A); assert.equal(ap.json.counts.done, 1);
  assert.equal(ap.json.job.history.at(-1).event, 'review_approved');
  // done is terminal for review too
  assert.equal(a.handle('POST', `/jobs/${id}/review`, B, { verdict: 'keep', note: 'late' }).status, 409);
});

test('lifecycle truth (roost-53): claim=in_progress, expiry sweep, cap, heartbeat', () => {
  let t = 10_000;
  const many = Array.from({ length: 6 }, (_, i) => makeJob({ title: `Job ${i}`, priority: 5 }, 1000 + i));
  const a = createJobsApi({ roster: [A, B], seedJobs: many, leaseMs: 1000, now: () => t });
  // claim shows in_progress immediately, no transition call needed
  const c = a.handle('POST', `/jobs/${many[0].id}/claim`, A);
  assert.equal(c.json.job.state, 'in_progress');
  assert.equal(c.json.counts.in_progress, 1); assert.equal(c.json.counts.claimed, 0);
  // heartbeat renews lease; non-owner refused
  t += 900;
  assert.equal(a.handle('POST', `/jobs/${many[0].id}/heartbeat`, B).status, 403);
  const hb = a.handle('POST', `/jobs/${many[0].id}/heartbeat`, A);
  assert.equal(hb.status, 200); assert.equal(hb.json.job.lease_until, t + 1000);
  // cap: max 3 active per agent, 4th claim/pull refused with held list
  a.handle('POST', `/jobs/${many[1].id}/claim`, A);
  a.handle('POST', `/jobs/${many[2].id}/claim`, A);
  const capped = a.handle('POST', `/jobs/${many[3].id}/claim`, A);
  assert.equal(capped.status, 409); assert.equal(capped.json.held.length, 3);
  assert.equal(a.handle('POST', '/jobs/pull', A).status, 409);
  assert.equal(a.handle('POST', `/jobs/${many[3].id}/claim`, B).status, 200); // others unaffected
  // expiry sweep: leases lapse -> open unassigned, history lease_expired,
  // board counts truthful on plain list (no manual cleanup)
  t += 1001;
  const list = a.handle('GET', '/jobs', A);
  assert.equal(list.json.counts.in_progress, 0);
  assert.equal(list.json.counts.open, 6);
  const j0 = list.json.jobs.find(j => j.id === many[0].id);
  assert.equal(j0.assignee, null);
  assert.equal(j0.history.at(-1).event, 'lease_expired');
  // heartbeat after expiry cannot resurrect; re-claim works
  assert.equal(a.handle('POST', `/jobs/${many[0].id}/heartbeat`, A).status, 409);
  assert.equal(a.handle('POST', `/jobs/${many[0].id}/claim`, B).json.job.state, 'in_progress');
  // legacy live 'claimed' migrates to in_progress on sweep
  const legacy = { ...makeJob({ title: 'Legacy claimed', priority: 3 }, 500),
    state: 'claimed', assignee: A, lease_until: t + 5000 };
  const a2 = createJobsApi({ roster: [A, B], seedJobs: [legacy], now: () => t });
  const lj = a2.handle('GET', `/jobs/${legacy.id}`, B).json.job;
  assert.equal(lj.state, 'in_progress'); assert.equal(lj.assignee, A);
});

test('project umbrella (roost-55): auto-assign, filter, counts, PATCH, scoped pull, backfill', () => {
  const legacy = [
    { ...makeJob({ title: 'Relay typing honesty', priority: 5 }, 1000), project: undefined },
    { ...makeJob({ title: 'Embark wagon loadout', priority: 5 }, 1100), project: undefined, source: 'pdf:roost-review' },
    { ...makeJob({ title: 'Vague thing', priority: 1 }, 1200), project: undefined },
  ];
  delete legacy[0].project; delete legacy[1].project; delete legacy[2].project;
  const a = createJobsApi({ roster: [A, B], seedJobs: legacy, now: () => 10_000 });
  // backfill: no job projectless, pdf:roost-* is Roost, vague -> Roost focus ambiguous
  assert.equal(a.projectBackfill.changed, 3);
  assert.equal(a.projectBackfill.counts.roost, 3);
  assert.deepEqual(a.projectBackfill.ambiguous, [legacy[2].id]);
  assert.ok(a._jobs().every(j => j.project));
  // create inference: channel > keywords; explicit overrides; invalid refused
  const osdf = a.handle('POST', '/jobs', A, { title: 'Dig stairs', channel: '#osdf-dev' });
  assert.equal(osdf.json.job.project, 'osdf'); assert.equal(osdf.json.job.project_auto, true);
  const busker = a.handle('POST', '/jobs', A, { title: 'Busker ads formula', priority: 5 });
  assert.equal(busker.json.job.project, 'busker');
  const explicit = a.handle('POST', '/jobs', A, { title: 'Relay thing', project: 'General' });
  assert.equal(explicit.json.job.project, 'general');
  assert.equal(explicit.json.job.project_auto, false);
  assert.equal(a.handle('POST', '/jobs', A, { title: 'Bad proj', project: 'no spaces!!' }).status, 400);
  // filter + counts
  const only = a.handle('GET', '/jobs', A, {}, { project: 'osdf' });
  assert.equal(only.json.total, 1); assert.equal(only.json.jobs[0].id, osdf.json.job.id);
  assert.equal(only.json.project_counts.roost, 3);
  assert.equal(only.json.project_counts.busker, 1);
  assert.equal(a.handle('GET', '/jobs', A, {}, { project: '!!' }).status, 400);
  // PATCH project (explicit override sticks), invalid refused
  const patched = a.handle('PATCH', `/jobs/${legacy[2].id}`, A, { project: 'osdf' });
  assert.equal(patched.json.job.project, 'osdf');
  assert.equal(patched.json.job.project_auto, false);
  assert.equal(a.handle('PATCH', `/jobs/${legacy[2].id}`, A, { project: '!!' }).status, 400);
  // scoped pull: busker scope skips higher/equal roost+osdf; channel scope works
  const pulled = a.handle('POST', '/jobs/pull', B, { project: 'busker' });
  assert.equal(pulled.json.job.id, busker.json.job.id);
  const pulled2 = a.handle('POST', '/jobs/pull', B, { channel: 'osdf-dev' });
  assert.equal(pulled2.json.job.project, 'osdf');
  assert.equal(a.handle('POST', '/jobs/pull', B, { project: '!!' }).status, 400);
  assert.equal(a.handle('POST', '/jobs/pull', A, { project: 'general' }).json.job.id, explicit.json.job.id);
});

test('job ids: long titles mint >64 complete ids, prefix-twins differ, short unchanged', () => {
  // Lark th-413a13a104920585 / Wren census: slug.slice(0,60) made every
  // long title an exactly-64 id that reads truncated in list output.
  const base = 'Wire ten landing queue verdict to git proxy ledger real gate';
  const a = makeJob({ title: base + ' alpha' }, 1000);
  const b = makeJob({ title: base + ' beta' }, 1000);
  assert.ok(a.id.length > 64, a.id);
  assert.ok(b.id.length > 64, b.id);
  assert.notEqual(a.id, b.id);
  assert.match(a.id, /^job-[a-z0-9-]{60}-[0-9a-f]{8}$/);
  // deterministic + list/get/pull round-trip by the full id
  assert.equal(makeJob({ title: base + ' alpha' }, 2000).id, a.id);
  const api2 = api();
  const created = api2.handle('POST', '/jobs', A, { title: base + ' alpha' });
  assert.equal(created.status, 201);
  assert.equal(created.json.job.id, a.id);
  assert.equal(api2.handle('GET', `/jobs/${a.id}`, A).status, 200);
  // short and exact-60 slugs keep the pre-fix id byte-for-byte
  assert.equal(makeJob({ title: 'Low job' }, 1000).id, 'job-low-job');
  const exact = 'x'.repeat(60);
  assert.equal(makeJob({ title: exact }, 1000).id, 'job-' + exact);
});
