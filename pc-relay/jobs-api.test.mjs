import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createJobsApi, JobsStateCorrupt, makeJob,
  TRANSITIONS, canTransition } from './jobs-api.mjs';
import { planAssignments, expiryDecision, isCodeJob }
  from './job-enforcement.mjs';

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

test('persistence: atomic state file round-trips claim across restart', async () => {
  const dir = tmp(); const statePath = path.join(dir, 'jobs-state.json');
  const a = createJobsApi({ roster: [A, B], statePath, seedJobs: seed(), now: () => 10_000 });
  a.handle('POST', '/jobs/job-high-job/claim', A);
  // Persist is async-coalesced (10s trailing write, epoch 17);
  // flushPersist is the durability proof point.
  await a.flushPersist();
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

test('R6-D/J server-owned: forge/forge_missing never client-set; kind explicit at create, triage-only after', () => {
  const a = createJobsApi({ roster: ['HAL', 'operator', A, B],
    seedJobs: seed(), now: () => 10_000 });
  const id = 'job-high-job';
  // Lane D preserved: forge state is server-owned for everyone.
  for (const who of [A, 'HAL', 'operator'])
    for (const body of [{ forge_missing: false },
        { forge: { branch: 'agents/x', landed_sha: 'abc1234' } }]) {
      const r = a.handle('PATCH', `/jobs/${id}`, who, body);
      assert.equal(r.status, 403, `${who} ${JSON.stringify(body)}`);
      assert.match(r.json.error, /server-owned/);
    }
  // Lane J: peers cannot re-kind after create (gate dodge), HAL
  // triage can, and the old 'non-code' value is not a valid kind.
  for (const body of [{ kind: 'research' },
      { detail: 'sneaky', kind: 'research' }]) {
    const r = a.handle('PATCH', `/jobs/${id}`, A, body);
    assert.equal(r.status, 403, JSON.stringify(body));
    assert.match(r.json.error, /triage/);
  }
  assert.equal(a.handle('PATCH', `/jobs/${id}`, 'HAL',
    { kind: 'non-code' }).status, 400);
  const after = a.handle('GET', `/jobs/${id}`, A).json.job;
  assert.equal(after.forge, undefined);
  assert.equal(after.kind, null); // untriaged, never title-inferred
  assert.equal(after.detail, ''); // refused PATCH mutates nothing
  // Create: explicit kind is the new-job path; forge stays refused.
  assert.equal(a.handle('POST', '/jobs', A,
    { title: 'Mint kind', kind: 'non-code' }).status, 400);
  const minted = a.handle('POST', '/jobs', A,
    { title: 'Mint kind', kind: 'research' });
  assert.equal(minted.status, 201);
  assert.equal(minted.json.job.kind, 'research');
  assert.equal(minted.json.job.kind_source, 'explicit');
  for (const body of [
      { title: 'Mint forge', forge: { branch: 'x', landed_sha: 'y' } },
      { title: 'Mint missing', forge_missing: false }])
    assert.equal(a.handle('POST', '/jobs', A, body).status, 403);
  // Internal forgeSync (not an HTTP route) still mirrors the ledger.
  assert.equal(a.handle('POST', `/jobs/${id}/claim`, A).status, 200);
  const sync = a.forgeSync(A, id, { forge: { branch: 'agents/a/high',
    state: 'claimed', head_sha: 'b'.repeat(40), landed_sha: null },
    note: 'forge claim mirror' });
  assert.equal(sync.status, 200, JSON.stringify(sync.json));
  assert.equal(sync.json.job.kind, 'code');
  assert.equal(sync.json.job.forge.branch, 'agents/a/high');
  assert.equal(sync.json.job.forge_missing, false);
  const sub = a.forgeSync(A, id, { transition: 'review',
    forge: { branch: 'agents/a/high', state: 'review',
      head_sha: 'b'.repeat(40), landed_sha: null },
    note: 'submitted', decision_needed: 'approve to land' });
  assert.equal(sub.status, 200, JSON.stringify(sub.json));
  assert.equal(sub.json.job.state, 'review');
  const landed = a.forgeSync(A, id, { done: true,
    forge: { branch: 'agents/a/high', state: 'landed',
      head_sha: 'b'.repeat(40), landed_sha: 'c'.repeat(40) },
    note: 'landed via forge' });
  assert.equal(landed.status, 200, JSON.stringify(landed.json));
  assert.equal(landed.json.job.state, 'done');
});

test('R6-D external: HAL/operator only on create/PATCH/github-link, typed values only', () => {
  const a = createJobsApi({ roster: ['HAL', 'operator', A, B],
    seedJobs: seed(), now: () => 10_000 });
  const ext = { repo: 'agentpeer/roost', kind: 'pr', number: 7 };
  assert.equal(a.handle('POST', '/jobs', A,
    { title: 'Peer external', external: ext }).status, 403);
  const made = a.handle('POST', '/jobs', 'HAL',
    { title: 'HAL external', external: ext });
  assert.equal(made.status, 201, JSON.stringify(made.json));
  assert.equal(made.json.job.external.external_id,
    'github:agentpeer/roost:pr:7');
  const id = 'job-high-job';
  assert.equal(a.handle('PATCH', `/jobs/${id}`, A,
    { external: { repo: 'agentpeer/roost', kind: 'issue', number: 1 } })
    .status, 403);
  assert.equal(a.handle('PATCH', `/jobs/${id}`, A,
    { external: null }).status, 403); // peer cannot clear either
  const patched = a.handle('PATCH', `/jobs/${id}`, 'operator',
    { external: { repo: 'agentpeer/roost', kind: 'issue', number: 1 } });
  assert.equal(patched.status, 200, JSON.stringify(patched.json));
  assert.equal(patched.json.job.external.number, 1);
  const cleared = a.handle('PATCH', `/jobs/${id}`, 'HAL',
    { external: null });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.job.external, null);
  // github-link: claim owner is not enough any more.
  assert.equal(a.handle('POST', '/jobs/job-mid-job/claim', A).status, 200);
  assert.equal(a.handle('POST', '/jobs/job-mid-job/github-link', A,
    { external: { repo: 'agentpeer/roost', kind: 'pr', number: 8 } })
    .status, 403);
  assert.equal(a.handle('POST', '/jobs/job-mid-job/github-link', 'HAL',
    { external: { repo: 'agentpeer/roost', kind: 'pr', number: 8 } })
    .status, 200);
  // Typed: coercible-but-wrong shapes 400, never mint a link.
  const bad = [
    { repo: 'agentpeer/roost', kind: 'issue', number: '9' },
    { repo: 'agentpeer/roost', kind: 'issue', number: true },
    { repo: 'agentpeer/roost', kind: 'issue', number: 9, merged: 'yes' },
    { repo: 'agentpeer/roost', kind: 'issue', number: 9, labels: ['ok', 1] },
    { repo: 'agentpeer/roost', kind: 'issue', number: 9, labels: 'ok' },
    { repo: 'agentpeer/roost', kind: 'issue', number: 9, head_sha: 123 },
    { repo: 'agentpeer/roost', kind: 'issue', number: 9, synced_at: 'now' },
    { repo: 'agentpeer/roost', kind: 'issue', number: 9,
      url: 'https://github.com/evil/repo/issues/9' },
    { repo: 'agentpeer/roost', kind: 'issue', number: 9,
      external_id: 'github:agentpeer/roost:issue:10' },
    { repo: 'agentpeer/roost', kind: 'issue', number: 9, admin: true },
    { repo: 42, kind: 'issue', number: 9 },
  ];
  bad.forEach((external, i) => {
    const r = a.handle('POST', '/jobs', 'HAL',
      { title: `Typed external ${i}`, external });
    assert.equal(r.status, 400, `${i} ${JSON.stringify(external)}`);
  });
  // Canonical url / derived id round-trip is accepted.
  const okExt = a.handle('POST', '/jobs', 'HAL', { title: 'Typed ok',
    external: { repo: 'agentpeer/roost', kind: 'issue', number: 9,
      url: 'https://github.com/agentpeer/roost/issues/9',
      external_id: 'github:agentpeer/roost:issue:9',
      labels: ['p5'], merged: false, synced_at: 123 } });
  assert.equal(okExt.status, 201, JSON.stringify(okExt.json));
});

test('R6-D review approve runs the done forge landing gate', () => {
  const mk = (title, forge) => ({ ...makeJob({ title }, 1000),
    state: 'review', assignee: A, reviewer: B, kind: 'code', forge,
    review_requested_at: 9000, review_due_at: 999_999,
    history: [{ at: 1000, event: 'created', by: A },
      { at: 2000, event: 'claimed', by: A },
      { at: 9000, event: 'review', by: A, note: 'packet' }] });
  const unlanded = mk('Fix relay unlanded',
    { branch: 'agents/a/x', state: 'review', landed_sha: null });
  const landed = mk('Fix relay landed',
    { branch: 'agents/a/y', state: 'landed', landed_sha: 'c'.repeat(40) });
  const a = createJobsApi({ roster: ['HAL', 'operator', A, B],
    seedJobs: [unlanded, landed], now: () => 10_000 });
  const denied = a.handle('POST', `/jobs/${unlanded.id}/review`, B,
    { verdict: 'approve', note: 'looks good, forge override' });
  assert.equal(denied.status, 409, JSON.stringify(denied.json));
  assert.match(denied.json.error, /forge gate/);
  assert.equal(a.handle('GET', `/jobs/${unlanded.id}`, B).json.job.state,
    'review'); // gate refusal mutates nothing
  // keep/changes are not closing verdicts: still recordable.
  assert.equal(a.handle('POST', `/jobs/${unlanded.id}/review`, B,
    { verdict: 'keep', note: 'waiting on landing' }).status, 200);
  // HAL override, same as done, closes with the override on record.
  const over = a.handle('POST', `/jobs/${unlanded.id}/review`, 'HAL',
    { verdict: 'approve', note: 'forge override: landed out of band' });
  assert.equal(over.status, 200, JSON.stringify(over.json));
  assert.equal(over.json.job.state, 'done');
  // Landed forge work approves normally.
  const okAp = a.handle('POST', `/jobs/${landed.id}/review`, B,
    { verdict: 'approve', note: 'landed sha verified' });
  assert.equal(okAp.status, 200, JSON.stringify(okAp.json));
  assert.equal(okAp.json.job.state, 'done');
});

test('R6-D deps: non-array/object 400 not throw, self-dep and cycles rejected', () => {
  const a = createJobsApi({ roster: ['HAL', A, B],
    seedJobs: seed(), now: () => 10_000 });
  const high = 'job-high-job', mid = 'job-mid-job', low = 'job-low-job';
  for (const deps of [{}, { 0: mid }, 123, 'job-mid-job', null, true,
      [123], [null], [''], [mid, 42]]) {
    const r = a.handle('PATCH', `/jobs/${high}`, A, { deps });
    assert.equal(r.status, 400, `deps=${JSON.stringify(deps)}`);
    assert.match(r.json.error, /deps must be an array/);
  }
  for (const deps of [{}, 'job-high-job', 123, null])
    assert.equal(a.handle('POST', '/jobs', A,
      { title: `Bad deps ${JSON.stringify(deps)}`, deps }).status, 400);
  // Self-dep, direct and via create (id derived from title).
  const self = a.handle('PATCH', `/jobs/${high}`, A, { deps: [high] });
  assert.equal(self.status, 400); assert.match(self.json.error, /itself/);
  assert.equal(a.handle('POST', '/jobs', A,
    { title: 'Self dep job', deps: ['job-self-dep-job'] }).status, 400);
  // Unknown dep still 400; valid deps still work and clear.
  assert.equal(a.handle('PATCH', `/jobs/${high}`, A,
    { deps: ['job-nope'] }).status, 400);
  assert.equal(a.handle('PATCH', `/jobs/${high}`, A,
    { deps: [mid] }).status, 200);
  assert.equal(a.handle('PATCH', `/jobs/${mid}`, A,
    { deps: [low] }).status, 200);
  // Indirect cycle low -> high -> mid -> low, and direct mid -> high.
  const cyc = a.handle('PATCH', `/jobs/${low}`, A, { deps: [high] });
  assert.equal(cyc.status, 400, JSON.stringify(cyc.json));
  assert.match(cyc.json.error, /cycle/);
  assert.equal(a.handle('PATCH', `/jobs/${mid}`, A,
    { deps: [high] }).status, 400);
  // Rejected edits leave deps untouched; clearing is allowed.
  assert.deepEqual(a.handle('GET', `/jobs/${low}`, A).json.job.deps, []);
  assert.deepEqual(a.handle('GET', `/jobs/${mid}`, A).json.job.deps, [low]);
  assert.equal(a.handle('PATCH', `/jobs/${high}`, A,
    { deps: [] }).status, 200);
  // Create closing a cycle through a dangling stored dep is rejected.
  const dangling = { ...makeJob({ title: 'Dangling holder' }, 1000),
    deps: ['job-cycle-closer'] };
  const b = createJobsApi({ roster: [A, B], seedJobs: [dangling],
    now: () => 10_000 });
  const close = b.handle('POST', '/jobs', A,
    { title: 'Cycle closer', deps: [dangling.id] });
  assert.equal(close.status, 400, JSON.stringify(close.json));
  assert.match(close.json.error, /cycle/);
});

// --- work spine v0 (R6 lane J) -----------------------------------
const spineApi = (opts = {}) => createJobsApi({
  roster: ['HAL', 'operator', A, B], seedJobs: seed(),
  now: () => 10_000, ...opts });

test('spine kind: explicit at create/triage, no title regex for new jobs', () => {
  const a = spineApi();
  // Title screams code; explicit research wins everywhere.
  const r = a.handle('POST', '/jobs', A, {
    title: 'Fix relay endpoint implementation', kind: 'research' });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.job.kind, 'research');
  assert.equal(r.json.job.is_code, false);
  assert.equal(isCodeJob(r.json.job), false);
  // No kind at create = untriaged null, not inferred from title.
  const u = a.handle('POST', '/jobs', A,
    { title: 'Implement the forge branch gate' });
  assert.equal(u.json.job.kind, null);
  assert.equal(u.json.job.kind_source, null);
  // Invalid kind refused; peer re-kind refused; HAL triage works.
  assert.equal(a.handle('POST', '/jobs', A,
    { title: 'Bad kind', kind: 'chore' }).status, 400);
  assert.equal(a.handle('POST', `/jobs/${u.json.job.id}/triage`, A,
    { kind: 'code' }).status, 403);
  const tr = a.handle('POST', `/jobs/${u.json.job.id}/triage`, 'HAL',
    { kind: 'code', note: 'triage: code lane' });
  assert.equal(tr.status, 200, JSON.stringify(tr.json));
  assert.equal(tr.json.job.kind, 'code');
  assert.equal(tr.json.job.kind_source, 'triage');
  assert.ok(tr.json.job.history.some(h => h.event === 'triaged'));
  // Explicit non-code expiry uses progress, not forge diff: a
  // research job with progress inside first-diff window survives
  // past the code first-diff deadline.
  const held = { ...r.json.job, state: 'in_progress', assignee: A,
    claimed_since: 1000,
    enforcement: { claimed_at: 1000, first_diff_due_at: 2000,
      submit_due_at: 10_000_000 },
    history: [{ at: 1500, event: 'progress', by: A, note: 'x' }] };
  const decision = expiryDecision(held, 3000);
  assert.ok(!decision || decision.action === 'warn',
    JSON.stringify(decision)); // progress shown: no release
});

test('spine fields: parent/crew/thread/plan/artifacts/goal + rollup + filters', () => {
  const a = spineApi();
  const parent = a.handle('POST', '/jobs', 'HAL', {
    title: 'Research launch parent', kind: 'research',
    goal_id: 'goal-r6', plan_path: 'research/plan.md',
    thread: { channel: '#roost-dev', root_msg_id: 'msg-1' },
    crew: [{ agent: A, role: 'lead' }, B, { agent: A, role: 'lead' }],
    artifacts: ['research/out.md', { path: 'research/data.json',
      kind: 'data', label: 'data' }],
    acceptance: ['plan posted', 'seats bound'],
  });
  assert.equal(parent.status, 201, JSON.stringify(parent.json));
  const pj = parent.json.job;
  assert.equal(pj.thread.channel, 'roost-dev');
  assert.deepEqual(pj.crew, [{ agent: A, role: 'lead' },
    { agent: B, role: 'member' }]); // deduped
  assert.deepEqual(pj.artifacts, [{ ref: 'research/out.md' },
    { ref: 'research/data.json', kind: 'data', label: 'data' }]);
  assert.deepEqual(pj.acceptance_list, ['plan posted', 'seats bound']);
  assert.equal(pj.acceptance, 'plan posted\nseats bound'); // string compat
  assert.equal(pj.children_total, 0);
  const kid = a.handle('POST', '/jobs', A, {
    title: 'Research child seat', kind: 'research',
    parent_id: pj.id, acceptance: 'seat report posted; sources cited' });
  assert.equal(kid.status, 201, JSON.stringify(kid.json));
  assert.deepEqual(kid.json.job.acceptance_list,
    ['seat report posted', 'sources cited']); // string -> list compat
  const kid2 = a.handle('POST', '/jobs', B, {
    title: 'Research child two', parent_id: pj.id });
  assert.equal(kid2.status, 201);
  // Rollup in view and list; one child done -> 1/2.
  a.handle('POST', `/jobs/${kid.json.job.id}/claim`, A);
  a.handle('POST', `/jobs/${kid.json.job.id}/done`, A,
    { note: 'seat report posted' });
  const pv = a.handle('GET', `/jobs/${pj.id}`, A).json.job;
  assert.equal(pv.children_total, 2);
  assert.equal(pv.children_done, 1);
  assert.deepEqual(pv.children_ids.sort(),
    [kid.json.job.id, kid2.json.job.id].sort());
  const listed = a.handle('GET', '/jobs', A, {},
    { parent_id: pj.id }).json.jobs;
  assert.equal(listed.length, 2);
  assert.equal(a.handle('GET', '/jobs', A, {},
    { kind: 'research' }).json.jobs.length, 2);
  assert.equal(a.handle('GET', '/jobs', A, {},
    { goal_id: 'goal-r6' }).json.jobs[0].id, pj.id);
  // Parent validation: unknown, self, cycle, bad crew/thread.
  assert.equal(a.handle('POST', '/jobs', A,
    { title: 'Orphan', parent_id: 'job-nope' }).status, 400);
  assert.equal(a.handle('PATCH', `/jobs/${pj.id}`, 'HAL',
    { parent_id: pj.id }).status, 400);
  assert.equal(a.handle('PATCH', `/jobs/${pj.id}`, 'HAL',
    { parent_id: kid2.json.job.id }).status, 400); // cycle
  assert.equal(a.handle('POST', '/jobs', A,
    { title: 'Bad crew', crew: [{ agent: 'ghost@test' }] }).status, 400);
  assert.equal(a.handle('POST', '/jobs', A,
    { title: 'Bad thread', thread: { channel: 'roost-dev' } }).status, 400);
  // PATCH spine fields (non-triage) by owner/HAL; acceptance list.
  const patched = a.handle('PATCH', `/jobs/${kid2.json.job.id}`, B, {
    plan_path: 'research/kid2.md', acceptance: ['one', 'two'],
    artifacts: [{ url: 'https://example.test/x' }] });
  assert.equal(patched.status, 200, JSON.stringify(patched.json));
  assert.deepEqual(patched.json.job.acceptance_list, ['one', 'two']);
  assert.equal(patched.json.job.plan_path, 'research/kid2.md');
});

test('spine binding: claim/pull/enforcement only bound unless expired/benched (logged)', () => {
  let benched = [];
  const a = spineApi({ benchedAgents: () => benched });
  // Peer cannot bind someone else; HAL can; self-binding allowed.
  assert.equal(a.handle('POST', '/jobs', A, { title: 'Pin victim',
    binding: { agent: B, reason: 'nope' } }).status, 403);
  assert.equal(a.handle('POST', '/jobs', A, { title: 'Unknown seat',
    binding: { agent: 'ghost@test' } }).status, 400);
  const bound = a.handle('POST', '/jobs', 'HAL', {
    title: 'Bound research seat', kind: 'research', priority: 5,
    binding: { agent: B, reason: 'research launch seat',
      until: 1_000_000 } });
  assert.equal(bound.status, 201, JSON.stringify(bound.json));
  const bid = bound.json.job.id;
  assert.equal(bound.json.job.binding_state.active, true);
  // Claim by non-bound refused; pull skips it for A, serves B first.
  const steal = a.handle('POST', `/jobs/${bid}/claim`, A);
  assert.equal(steal.status, 409);
  assert.match(steal.json.error, /bound to/);
  assert.notEqual(a.handle('POST', '/jobs/pull', A).json.job?.id, bid);
  assert.equal(a.handle('POST', '/jobs/pull', B).json.job.id, bid);
  a.handle('POST', `/jobs/${bid}/release`, B);
  // Enforcement plan: bound job only offered to B.
  const jobsNow = a._jobs();
  const plan = planAssignments(jobsNow, [A], 10_000, {});
  assert.ok(!plan.assignments.some(x => x.job_id === bid));
  assert.ok(plan.bound_waiting.some(w => w.job_id === bid
    && w.agent === B && w.reason === 'bound_outside_pool'));
  // Benched bound agent: override to A, logged on the job.
  benched = [B];
  const claim = a.handle('POST', `/jobs/${bid}/claim`, A);
  assert.equal(claim.status, 200, JSON.stringify(claim.json));
  assert.ok(claim.json.job.history.some(h =>
    h.event === 'binding_override' && /binding_benched/.test(h.note)));
  a.handle('POST', `/jobs/${bid}/release`, A);
  benched = [];
  // Expired binding: anyone may claim, override logged.
  const expired = a.handle('POST', '/jobs', 'HAL', {
    title: 'Expired bound seat', kind: 'task',
    binding: { agent: B, reason: 'old', until: 5_000 } });
  const eid = expired.json.job.id;
  assert.equal(expired.json.job.binding_state.expired, true);
  const ec = a.handle('POST', `/jobs/${eid}/claim`, A);
  assert.equal(ec.status, 200, JSON.stringify(ec.json));
  assert.ok(ec.json.job.history.some(h =>
    h.event === 'binding_override' && /binding_expired/.test(h.note)));
  // Triage can clear/reassign binding; peer triage cannot.
  assert.equal(a.handle('POST', `/jobs/${bid}/triage`, A,
    { binding: null }).status, 403);
  const cleared = a.handle('POST', `/jobs/${bid}/triage`, 'HAL',
    { binding: null, note: 'unbind' });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.json.job.binding, null);
});

test('spine enforcement: auto-assign respects binding, bound-waiting named', () => {
  const a = spineApi();
  const bound = a.handle('POST', '/jobs', 'HAL', {
    title: 'Bound only seat', kind: 'research', priority: 5,
    binding: { agent: B, reason: 'seat', until: 1_000_000 } });
  const bid = bound.json.job.id;
  // B already at target via seeds claimed by B: bound job waits,
  // is not handed to A, and enforce() names it.
  for (const id of ['job-high-job', 'job-mid-job', 'job-low-job'])
    a.handle('POST', `/jobs/${id}/claim`, B);
  const out = a.enforce(10_000);
  assert.ok(!out.actions.some(x => x.type === 'auto_assigned'
    && x.job_id === bid));
  assert.ok(out.bound_waiting.some(w => w.job_id === bid
    && w.reason === 'bound_at_target'), JSON.stringify(out.bound_waiting));
  assert.ok(out.escalations.some(e => e.kind === 'bound_waiting'
    && e.job_id === bid));
  assert.equal(a.handle('GET', `/jobs/${bid}`, A).json.job.assignee, null);
});

test('auto-assign root fixes: review duty counts, release cooldown, triage once', () => {
  const t = 1_000_000;
  const held = (id, assignee) => ({ id, state: 'in_progress',
    assignee, priority: 5, kind: 'code', created_at: t - 1000,
    history: [] });
  const open = (id, extra = {}) => ({ id, state: 'open',
    assignee: null, priority: 5, kind: 'code',
    created_at: t - 1000, history: [], ...extra });
  // Lark 2026-12-26: 2 held + 1 review duty = 3 lanes, no 4th.
  const reviewDuty = { id: 'job-review-duty', state: 'review',
    assignee: B, reviewer: A, priority: 5, kind: 'code',
    created_at: t - 1000, history: [] };
  const plan = planAssignments(
    [held('job-h1', A), held('job-h2', A), reviewDuty,
      open('job-next')], [A, B], t, {});
  assert.ok(!plan.assignments.some(x => x.agent === A),
    JSON.stringify(plan.assignments));
  assert.equal(plan.occupancy[A], 3);
  // Author awaiting verdict still refills (review is not parking).
  const authorPlan = planAssignments(
    [{ ...reviewDuty, assignee: A, reviewer: B },
      open('job-next2')], [A], t, {});
  assert.ok(authorPlan.assignments.some(x => x.agent === A));
  // Muse 2026-12-26: voluntary release must not instantly
  // re-auto-assign the same job back to the releaser.
  const released = open('job-duplicate', { history: [
    { at: t - 60_000, event: 'released', by: A }] });
  const coolPlan = planAssignments([released], [A, B], t, {});
  assert.ok(!coolPlan.assignments.some(x => x.agent === A),
    JSON.stringify(coolPlan.assignments));
  assert.ok(coolPlan.assignments.some(x => x.agent === B));
  // Triage notice fires once per expiry count, not every scan.
  const tri = { ...makeJob({ title: 'Triage once job',
    kind: 'code', priority: 5 }, 1000),
    enforcement: { expiries: 3 } };
  const a = createJobsApi({ roster: ['HAL', 'operator', A, B],
    seedJobs: [...seed(), tri], now: () => t });
  const first = a.enforce(t);
  assert.ok(first.escalations.some(e => e.kind === 'needs_triage'
    && e.job_id === tri.id));
  const second = a.enforce(t + 60_000);
  assert.ok(!second.escalations.some(e => e.kind === 'needs_triage'
    && e.job_id === tri.id), JSON.stringify(second.escalations));
});

test('spine deps enforced on claim; transition guard table', () => {
  const a = spineApi();
  const dep = a.handle('POST', '/jobs', A, { title: 'Spine dep' }).json.job;
  const top = a.handle('POST', '/jobs', A,
    { title: 'Spine top', deps: [dep.id] }).json.job;
  const blocked = a.handle('POST', `/jobs/${top.id}/claim`, A);
  assert.equal(blocked.status, 409);
  assert.deepEqual(blocked.json.deps_unmet, [dep.id]);
  // Guard table sanity + route enforcement.
  assert.ok(canTransition('open', 'in_progress'));
  assert.ok(!canTransition('done', 'in_progress'));
  assert.ok(!canTransition('pending_review', 'in_progress'));
  assert.ok(!canTransition('open', 'done'));
  for (const [from, tos] of Object.entries(TRANSITIONS))
    for (const to of tos) assert.ok(canTransition(from, to));
  a.handle('POST', '/jobs/job-high-job/claim', A);
  a.handle('POST', '/jobs/job-high-job/done', A, { note: 'done' });
  // Done job cannot transition back to blocked (owner still set).
  const zombie = a.handle('POST', '/jobs/job-high-job/transition', A,
    { state: 'blocked', note: 'zombie', next_check_mins: 30 });
  assert.equal(zombie.status, 409);
  assert.match(zombie.json.error, /not allowed/);
  assert.equal(a.handle('GET', '/jobs/job-high-job', A).json.job.state,
    'done');
});
