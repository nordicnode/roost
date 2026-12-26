// Forge deadline enforcement (Operator 2026-12-25: forge had 1 diff,
// nearly all branches empty/idle, barely landed). Diff 30m /
// review 15m / land 15m deadlines on every entry, expiry sweep
// (empty expires + job reopens for reassignment; work escalates,
// never deleted), review rotation, auto-land, visible counts.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createForge, FORGE_DEADLINES, forgeSummary, pickForgeReviewer, FORGE_REVIEWER_POOL }
  from '../pc-relay/forge-lite.mjs';
import { forgeLedgerView, planForgeSync, convergedState }
  from '../pc-relay/forge-jobs-convergence.mjs';
import { createJobsApi, makeJob } from '../pc-relay/jobs-api.mjs';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';

process.env.AGENT_ID ||= 'agentpeer007@example.invalid';
process.env.AGENT_COMMS_CFG ||= fs.mkdtempSync(
  path.join(os.tmpdir(), 'forge-deadlines-cfg-'));
const peer = await import('../peer/agent-peer.mjs');
const hal = await import('../hal-listener.mjs');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
const MIN = 60e3;
function setup({ deadlines, testCommand } = {}) {
  const root = tmp('forge-deadlines-');
  let t = 1_800_000_000_000;
  const forge = createForge({ root, now: () => t, deadlines,
    testCommand: testCommand || ['node', '-e', 'process.exit(0)'] });
  forge.ensureRepo();
  return { root, forge, now: () => t, advance: ms => { t += ms; } };
}
const patchFor = (file, content) => [
  `diff --git a/${file} b/${file}`, 'new file mode 100644',
  '--- /dev/null', `+++ b/${file}`, '@@ -0,0 +1 @@',
  `+${content}`, ''].join('\n');
const entryOf = (forge, id) =>
  forge.status().json.entries.find(e => e.job_id === id);

test('defaults 30/15/15; claim deadline; fence refresh keeps clock; summary counts', () => {
  assert.deepEqual(FORGE_DEADLINES,
    { diff_ms: 30 * MIN, review_ms: 15 * MIN, land_ms: 15 * MIN });
  const { forge, now, advance } = setup();
  const c = forge.claim({ jobId: 'job-empty', agent: 'Wren',
    scopes: ['src/**'], epoch: 1 });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  assert.equal(c.json.entry.diff_deadline, now() + 30 * MIN);
  assert.equal(c.json.entry.is_empty, true);
  assert.equal(c.json.entry.overdue, false);
  assert.deepEqual(c.json.deadlines, FORGE_DEADLINES);
  advance(20 * MIN);
  // Same-agent re-claim rotates fence but must not reset deadline.
  const again = forge.claim({ jobId: 'job-empty', agent: 'Wren',
    scopes: ['src/**'], epoch: 1 });
  assert.equal(again.json.entry.diff_deadline, c.json.entry.diff_deadline);
  let sum = forge.status().json.summary;
  assert.equal(sum.claimed, 1); assert.equal(sum.empty, 1);
  assert.equal(sum.overdue, 0);
  assert.deepEqual(sum.empty_by_agent, { Wren: 1 });
  assert.equal(sum.oldest_empty_age_ms, 20 * MIN);
  assert.equal(sum.oldest_empty_agent, 'Wren');
  advance(11 * MIN);
  sum = forge.status().json.summary;
  assert.equal(sum.overdue, 1);
  assert.equal(entryOf(forge, 'job-empty').overdue_kind, 'diff');
});

test('sweep expires empty past deadline: branch/worktree gone, fence dead, reclaim fresh', () => {
  const { root, forge, advance } = setup();
  const c = forge.claim({ jobId: 'job-idle', agent: 'Ten',
    scopes: ['src/**'], epoch: 2 });
  const wt = c.json.worktree_path, branch = c.json.branch;
  advance(31 * MIN);
  const dry = forge.sweepDeadlines({ dryRun: true }).json;
  assert.equal(dry.actions[0].type, 'would_expire');
  assert.equal(entryOf(forge, 'job-idle').state, 'claimed'); // no mutate
  const r = forge.sweepDeadlines({ by: 'HAL' }).json;
  assert.equal(r.actions[0].type, 'expired');
  assert.equal(r.expired.length, 1);
  assert.equal(r.summary.expired, 1);
  assert.equal(r.summary.empty, 0);
  assert.ok(r.escalations.some(e => e.agent === 'Ten'
    && e.kind === 'forge_diff_expired'));
  const e = entryOf(forge, 'job-idle');
  assert.equal(e.state, 'expired');
  assert.equal(e.expiry_reason, 'diff_deadline_expired');
  assert.equal(e.epoch, 3); // bumped: old fence generation dead
  assert.equal(fs.existsSync(wt), false);
  assert.throws(() => execFileSync('git',
    ['--git-dir', path.join(root, 'forge.git'), 'rev-parse',
     '--verify', `refs/heads/${branch}`], { encoding: 'utf8' }));
  // Idle holder's old fence/epoch cannot submit.
  assert.equal(forge.submit({ jobId: 'job-idle', agent: 'Ten',
    epoch: 2, fenceToken: c.json.fence_token }).status, 409);
  // Another agent reclaims fresh: new branch, new deadline, history kept.
  const re = forge.claim({ jobId: 'job-idle', agent: 'Nord',
    scopes: ['src/**'], epoch: 1 });
  assert.equal(re.status, 201, JSON.stringify(re.json));
  assert.match(re.json.branch, /^agents\/nord\//);
  assert.equal(re.json.entry.reclaimed_from.state, 'expired');
  assert.ok(re.json.entry.diff_deadline > e.diff_deadline);
  assert.ok(re.json.entry.history.some(h => h.event === 'expired'));
  assert.equal(forge.status().json.summary.claimed, 1);
});

test('claim by another agent expires overdue empty holder (reassign path)', () => {
  const { forge, advance } = setup();
  forge.claim({ jobId: 'job-steal', agent: 'Lark',
    scopes: ['src/**'], epoch: 1 });
  advance(10 * MIN);
  // Not yet overdue: held refusal stands.
  assert.equal(forge.claim({ jobId: 'job-steal', agent: 'Bond',
    scopes: ['src/**'], epoch: 1 }).status, 409);
  advance(21 * MIN);
  const re = forge.claim({ jobId: 'job-steal', agent: 'Bond',
    scopes: ['src/**'], epoch: 1 });
  assert.equal(re.status, 201, JSON.stringify(re.json));
  assert.equal(re.json.entry.agent, 'Bond');
  assert.ok(re.json.entry.history.some(h => h.event === 'expired'
    && h.reason === 'diff_deadline_expired_on_reclaim'));
});

test('commits/dirty past deadline escalate overdue, never deleted', () => {
  const { forge, advance } = setup();
  const c = forge.claim({ jobId: 'job-wip', agent: 'Muse',
    scopes: ['src/**'], epoch: 1 });
  const push = forge.pushPatch({ jobId: 'job-wip', agent: 'Muse',
    epoch: 1, fenceToken: c.json.fence_token,
    patch: patchFor('src/a.txt', 'wip'), message: 'wip' });
  assert.equal(push.json.ok, true, JSON.stringify(push.json));
  const d = forge.claim({ jobId: 'job-dirty', agent: 'Nord',
    scopes: ['src/**'], epoch: 1 });
  fs.writeFileSync(path.join(d.json.worktree_path, 'src-dirty.txt'), 'x');
  advance(31 * MIN);
  const r = forge.sweepDeadlines({}).json;
  assert.equal(r.expired.length, 0);
  assert.equal(r.actions.filter(a => a.type === 'escalated').length, 2);
  const wip = entryOf(forge, 'job-wip');
  assert.equal(wip.state, 'claimed');
  assert.equal(wip.is_empty, false);
  assert.equal(wip.overdue, true);
  assert.equal(wip.head_sha, push.json.head_sha); // work intact
  assert.ok(fs.existsSync(
    path.join(d.json.worktree_path, 'src-dirty.txt')));
  // Repeat sweep: escalation repeats, history does not spam.
  forge.sweepDeadlines({});
  assert.equal(entryOf(forge, 'job-wip').history
    .filter(h => h.event === 'overdue_escalated').length, 1);
});

test('review deadline, rotation to named reviewer, changes resets, land deadline auto-lands', () => {
  const { forge, now, advance } = setup();
  const c = forge.claim({ jobId: 'job-flow', agent: 'Bond',
    scopes: ['src/**'], epoch: 1 });
  forge.pushPatch({ jobId: 'job-flow', agent: 'Bond', epoch: 1,
    fenceToken: c.json.fence_token,
    patch: patchFor('src/a.txt', 'flow'), message: 'flow' });
  const sub = forge.submit({ jobId: 'job-flow', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token, reviewer: 'Nord' });
  assert.equal(sub.json.entry.review_deadline, now() + 15 * MIN);
  assert.equal(sub.json.entry.assigned_reviewer, 'Nord');
  advance(5 * MIN);
  // Same-head resubmit keeps the review clock.
  const resub = forge.submit({ jobId: 'job-flow', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token });
  assert.equal(resub.json.entry.review_deadline,
    sub.json.entry.review_deadline);
  advance(11 * MIN); // review overdue
  assert.equal(forge.status().json.summary.overdue, 1);
  const sweep = forge.sweepDeadlines(
    { reviewers: ['Bond', 'Nord', 'Nine', 'HAL'] }).json;
  const rot = sweep.actions.find(a => a.type === 'review_overdue_rotated');
  assert.equal(rot.from_reviewer, 'Nord');
  assert.ok(rot.to_reviewer && rot.to_reviewer !== 'Nord'
    && rot.to_reviewer !== 'Bond', JSON.stringify(rot));
  let e = entryOf(forge, 'job-flow');
  assert.equal(e.assigned_reviewer, rot.to_reviewer);
  assert.equal(e.review_deadline, now() + 15 * MIN);
  assert.equal(e.review_escalations, 1);
  assert.equal(e.overdue, false);
  // Changes verdict: fresh diff window.
  const ch = forge.review({ jobId: 'job-flow',
    reviewer: rot.to_reviewer, verdict: 'changes', note: 'fix it' });
  assert.equal(ch.json.entry.state, 'claimed');
  assert.equal(ch.json.entry.diff_deadline, now() + 30 * MIN);
  // Resubmit + approve: land deadline; sweep past it auto-lands.
  forge.submit({ jobId: 'job-flow', agent: 'Bond', epoch: 1,
    fenceToken: c.json.fence_token, reviewer: 'Nine' });
  const ap = forge.review({ jobId: 'job-flow', reviewer: 'Nine',
    verdict: 'approve' });
  assert.equal(ap.json.entry.land_deadline, now() + 15 * MIN);
  advance(16 * MIN);
  const landSweep = forge.sweepDeadlines({}).json;
  assert.equal(landSweep.actions[0].type, 'auto_land');
  e = entryOf(forge, 'job-flow');
  assert.equal(e.state, 'landed');
  const sum = forge.status().json.summary;
  assert.equal(sum.landed, 1);
  assert.deepEqual(sum.landed_by_agent, { Bond: 1 });
  assert.equal(sum.files_submitted, 1);
});

test('approved past land deadline with failing tests: one attempt, then overdue escalation', () => {
  const { forge, advance } = setup({
    testCommand: ['node', '-e', 'process.exit(1)'] });
  const c = forge.claim({ jobId: 'job-stuck', agent: 'Bond',
    scopes: ['src/**'], epoch: 1 });
  forge.pushPatch({ jobId: 'job-stuck', agent: 'Bond', epoch: 1,
    fenceToken: c.json.fence_token,
    patch: patchFor('src/a.txt', 'x'), message: 'x' });
  forge.submit({ jobId: 'job-stuck', agent: 'Bond', epoch: 1,
    fenceToken: c.json.fence_token });
  forge.review({ jobId: 'job-stuck', reviewer: 'Nord',
    verdict: 'approve' });
  advance(16 * MIN);
  const r1 = forge.sweepDeadlines({}).json;
  assert.equal(r1.actions[0].type, 'auto_land');
  assert.equal(r1.actions[0].status, 422);
  assert.ok(r1.escalations.some(e => e.kind === 'forge_land_overdue'));
  const r2 = forge.sweepDeadlines({}).json;
  assert.equal(r2.actions[0].type, 'land_overdue'); // no retry storm
  assert.equal(entryOf(forge, 'job-stuck').land_attempts, 1);
  assert.equal(entryOf(forge, 'job-stuck').overdue_kind, 'land');
});

test('legacy entry without deadlines backfills from claim history and persists', () => {
  const { root, forge, now, advance } = setup();
  forge.claim({ jobId: 'job-legacy', agent: 'Wren',
    scopes: ['src/**'], epoch: 1 });
  const claimedAt = now();
  // Strip deadline fields as a pre-deadline state file would look.
  const statePath = path.join(root, 'forge-state.json');
  const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  delete st.entries['job-legacy'].diff_deadline;
  delete st.entries['job-legacy'].claimed_at;
  fs.writeFileSync(statePath, JSON.stringify(st));
  advance(45 * MIN);
  const forge2 = createForge({ root, now: () => now(),
    testCommand: ['node', '-e', 'process.exit(0)'] });
  const e = entryOf(forge2, 'job-legacy');
  assert.equal(e.diff_deadline, claimedAt + 30 * MIN);
  assert.equal(e.overdue, true);
  const persisted = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(persisted.entries['job-legacy'].diff_deadline,
    claimedAt + 30 * MIN);
});

test('configurable deadlines via createForge opts', () => {
  const { forge, now } = setup({ deadlines: { diff_ms: 5 * MIN,
    review_ms: 2 * MIN, land_ms: MIN } });
  const c = forge.claim({ jobId: 'job-cfg', agent: 'Bond',
    scopes: ['src/**'], epoch: 1 });
  assert.equal(c.json.entry.diff_deadline, now() + 5 * MIN);
  assert.equal(forge.deadlines.review_ms, 2 * MIN);
});

test('ledger view + sync plan + forgeSync reopen/cooldown/held-by-other/rotation', () => {
  const view = forgeLedgerView({ branch: 'agents/ten/x', state: 'expired',
    agent: 'Ten', diff_deadline: 123, is_empty: true, overdue: true,
    overdue_kind: 'diff', expired_at: 456,
    expiry_reason: 'diff_deadline_expired', files: [], reviews: [] });
  assert.equal(view.diff_deadline, 123);
  assert.equal(view.expiry_reason, 'diff_deadline_expired');
  assert.equal(planForgeSync('expired', view).transition, 'open');
  assert.equal(convergedState({ state: 'claimed', kind: 'code' },
    view), 'open');

  const roster = ['HAL', 'operator', 'ten@x', 'nord@x', 'bond@x'];
  const seed = makeJob({ title: 'Fix relay thing', acceptance: '' });
  const api = createJobsApi({ roster, seedJobs: [seed] });
  const id = seed.id;
  assert.equal(api.handle('POST', `/jobs/${id}/claim`, 'ten@x', {})
    .status, 200);
  const expiredView = { ...view, branch: 'agents/ten/x' };
  const r = api.forgeSync('ten@x', id, { forge: expiredView,
    transition: 'open', expired_owner: 'ten@x',
    note: 'forge diff deadline expired' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.job.state, 'open');
  assert.equal(r.json.job.assignee, null);
  assert.equal(r.json.job.enforcement.expiries, 1);
  assert.ok(r.json.job.history.some(h =>
    h.event === 'enforcement_released' && h.by === 'ten@x'));
  // Idempotent repeat does not double-count expiries.
  const r2 = api.forgeSync('ten@x', id, { forge: expiredView,
    transition: 'open', expired_owner: 'ten@x', note: 'again' });
  assert.equal(r2.json.job.enforcement.expiries, 1);
  // Reassigned to Nord: a late expiry sync must not steal it back.
  assert.equal(api.handle('POST', `/jobs/${id}/claim`, 'nord@x', {})
    .status, 200);
  const r3 = api.forgeSync('ten@x', id, { forge: expiredView,
    transition: 'open', expired_owner: 'ten@x', note: 'late' });
  assert.equal(r3.json.skipped, 'held_by_other');
  assert.equal(r3.json.job.assignee, 'nord@x');
  // Review rotation patch mirrors reviewer + due clock.
  const revView = { branch: 'agents/nord/x', state: 'review',
    agent: 'Nord', head_sha: 'b'.repeat(40), files: ['src/a'],
    reviews: [], review_deadline: 999_000, assigned_reviewer: 'Bond',
    review_escalations: 1 };
  const r4 = api.forgeSync('nord@x', id, { forge: revView,
    reviewer: 'bond@x', note: 'rotated' });
  assert.equal(r4.status, 200, JSON.stringify(r4.json));
  assert.equal(r4.json.job.reviewer, 'bond@x');
});

test('forgeSummary pure counts incl. landed union after reclaim', () => {
  const sum = forgeSummary([
    { job_id: 'a', agent: 'Bond', state: 'claimed', is_empty: true,
      claimed_at: 0, files: [], overdue: true },
    { job_id: 'b', agent: 'Nord', state: 'review', files: ['x', 'y'] },
    { job_id: 'c', agent: 'Bond', state: 'claimed', is_empty: false,
      files: ['z'] }, // landed earlier, since reclaimed
  ], [{ job_id: 'c', sha: 'abc', agent: 'Bond' }], 3600e3);
  assert.equal(sum.claimed, 2); assert.equal(sum.empty, 1);
  assert.equal(sum.review, 1); assert.equal(sum.landed, 1);
  assert.deepEqual(sum.landed_by_agent, { Bond: 1 });
  assert.equal(sum.files_submitted, 3);
  assert.equal(sum.oldest_empty_age_ms, 3600e3);
});

test('clients: forge-sweep verb + summarize deadlines/summary (both copies)', async () => {
  for (const client of [peer, hal]) {
    assert.ok(client.FORGE_CMDS.includes('forge-sweep'));
    assert.equal(client.parseForgeArgs('forge-sweep', ['--dry-run'])
      .dry_run, true);
    assert.equal(client.parseForgeArgs('forge-sweep', ['job-1']).ok,
      false);
    const sum = client.summarizeForgeEntry({ job_id: 'j', agent: 'Ten',
      state: 'claimed', diff_deadline: 42, is_empty: true,
      overdue: true, overdue_kind: 'diff', files: [] });
    assert.equal(sum.diff_deadline, 42);
    assert.equal(sum.overdue_kind, 'diff');
    const calls = [];
    const fetchImpl = async (url, opts) => {
      calls.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
      if (url.includes('/forge/sweep-deadlines'))
        return { status: 200, json: { ok: true, actions: [],
          summary: { expired: 1 }, entries: [], expired: [] } };
      return { status: 200, json: { ok: true, entries: [],
        summary: { claimed: 2, empty: 1 }, deadlines: { diff_ms: 1 },
        landed: [], queue: [] } };
    };
    const deps = { fetchImpl, me: 'HAL', relay: 'http://relay' };
    const sw = await client.runForgeVerb('forge-sweep', ['--dry-run'],
      deps);
    assert.match(calls.at(-1).url, /\/forge\/sweep-deadlines/);
    assert.deepEqual(calls.at(-1).body, { dry_run: true });
    assert.equal(sw.summary.expired, 1);
    const st = await client.runForgeVerb('forge-status', [], deps);
    assert.equal(st.summary.empty, 1);
    assert.equal(st.deadlines.diff_ms, 1);
  }
});

test('desktop forge header/mainline render summary counts + overdue states', () => {
  const desk = fs.readFileSync(
    new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  assert.match(desk, /fs2\.empty\+' empty/);
  assert.match(desk, /fs2\.overdue\+' overdue/);
  assert.match(desk, /files_submitted/);
  assert.match(desk, /landed_by_agent/);
  assert.match(desk, /empty_by_agent/);
  assert.match(desk, /Expired — reassign/);
  assert.match(desk, /Overdue — no diff/);
});

test('relay: sweep route HAL-only, expiry reopens job, reassign claims fresh', async () => {
  const dataDir = tmp('forge-deadlines-relay-');
  const tokens = { HAL: 'hal-token-0123456789abcdef',
    'agentpeer007@example.invalid': 'bond-token-0123456789abcdef',
    'agentpeer008@example.invalid': 'nord-token-0123456789abcdef',
    'agentpeer0010@example.invalid': 'ten-token-0123456789abcdef' };
  const tokFile = path.join(dataDir, 'agent-tokens.json');
  fs.writeFileSync(tokFile, JSON.stringify(tokens), { mode: 0o600 });
  const seed = makeJob({ title: 'Fix relay deadline flow',
    acceptance: '' });
  const prevEnv = process.env.FORGE_DIFF_DEADLINE_MS;
  process.env.FORGE_DIFF_DEADLINE_MS = '600'; // short window
  let relay;
  try {
    relay = createRelay({ ...parseConfig([], {
      AGENT_COMMS_QUIET: '1',
      AGENT_COMMS_TOKEN: 'shared-token-0123456789abcdef' }),
      bind: '127.0.0.1', port: 0, dataDir, log: () => {},
      agentTokensFile: tokFile, jobsSeedJobs: [seed],
      desktopHealthUrl: 'off' });
  } finally {
    if (prevEnv === undefined) delete process.env.FORGE_DIFF_DEADLINE_MS;
    else process.env.FORGE_DIFF_DEADLINE_MS = prevEnv;
  }
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (agent, method, p, body) => {
    const r = await fetch(
      `${base}${p}?agent=${encodeURIComponent(agent)}`,
      { method, headers: { authorization: `Bearer ${tokens[agent]}`,
          'content-type': 'application/json' },
        ...(body !== undefined
          ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };
  const TEN = 'agentpeer0010@example.invalid';
  const NORD = 'agentpeer008@example.invalid';
  try {
    const claim = await call(TEN, 'POST', `/jobs/${seed.id}/claim`,
      { scopes: ['src'] });
    assert.equal(claim.status, 200, JSON.stringify(claim.json));
    assert.ok(claim.json.forge.diff_deadline,
      JSON.stringify(claim.json.forge));
    await new Promise(r => setTimeout(r, 700));
    // Peer cannot sweep; HAL can. Dry run mutates nothing.
    assert.equal((await call(TEN, 'POST', '/forge/sweep-deadlines',
      {})).status, 403);
    const dry = await call('HAL', 'POST', '/forge/sweep-deadlines',
      { dry_run: true });
    assert.equal(dry.json.actions[0].type, 'would_expire',
      JSON.stringify(dry.json));
    const sweep = await call('HAL', 'POST', '/forge/sweep-deadlines',
      {});
    assert.equal(sweep.status, 200, JSON.stringify(sweep.json));
    assert.equal(sweep.json.summary.expired, 1);
    assert.deepEqual(sweep.json.sync_errors, []);
    let job = (await call('HAL', 'GET', `/jobs/${seed.id}`)).json.job;
    assert.equal(job.state, 'open', JSON.stringify(job));
    assert.equal(job.assignee, null);
    assert.equal(job.forge.state, 'expired');
    // Reassign: Nord claims cap-checked, fresh forge branch/fence.
    const re = await call(NORD, 'POST', `/jobs/${seed.id}/claim`,
      { scopes: ['src'] });
    assert.equal(re.status, 200, JSON.stringify(re.json));
    assert.ok(re.json.forge.fence_token);
    assert.match(re.json.forge.branch, /^agents\/nord\//);
    const st = await call('HAL', 'GET', '/forge');
    assert.equal(st.json.summary.claimed, 1);
    assert.equal(st.json.deadlines.diff_ms, 600);
    job = (await call('HAL', 'GET', `/jobs/${seed.id}`)).json.job;
    assert.equal(job.assignee, NORD);
  } finally { await relay.close(); }
});

test('submit auto-assigns least-loaded non-author agent, never Operator; HAL only if no peer', () => {
  assert.ok(!FORGE_REVIEWER_POOL.includes('Operator'));
  assert.equal(pickForgeReviewer({ pool: ['Operator', 'Bond', 'HAL'],
    author: 'Bond', entries: [] }), 'HAL');
  assert.equal(pickForgeReviewer({ pool: ['Operator', 'HAL', 'Nord'],
    author: 'Bond', entries: [] }), 'Nord');
  const { forge } = setup();
  const mk = (id, agent) => {
    const c = forge.claim({ jobId: id, agent, scopes: ['src/**'], epoch: 1 });
    forge.pushPatch({ jobId: id, agent, epoch: 1,
      fenceToken: c.json.fence_token,
      patch: patchFor(`src/${id}.txt`, id), message: id });
    return forge.submit({ jobId: id, agent, epoch: 1,
      fenceToken: c.json.fence_token,
      reviewers: ['Operator', 'Bond', 'Nord', 'Nine', 'HAL'] });
  };
  const a = mk('job-assign-a', 'Bond');
  assert.equal(a.json.entry.assigned_reviewer, 'Nord');
  assert.equal(a.json.reviewer_notify, true);
  const b = mk('job-assign-b', 'Bond');
  assert.equal(b.json.entry.assigned_reviewer, 'Nine',
    'least-loaded spreads sequential submits');
  const sum = forge.status().json.summary;
  assert.equal(sum.review, 2);
  assert.equal(sum.review_assigned, 2);
  assert.equal(sum.review_unassigned, 0);
  // Explicit Operator reviewer is refused as a pool choice and replaced;
  // Operator cannot verdict either.
  const c2 = forge.claim({ jobId: 'job-assign-c', agent: 'Nord',
    scopes: ['src/**'], epoch: 1 });
  forge.pushPatch({ jobId: 'job-assign-c', agent: 'Nord', epoch: 1,
    fenceToken: c2.json.fence_token,
    patch: patchFor('src/c.txt', 'c'), message: 'c' });
  const sub = forge.submit({ jobId: 'job-assign-c', agent: 'Nord',
    epoch: 1, fenceToken: c2.json.fence_token, reviewer: 'Operator',
    reviewers: ['Operator', 'Bond', 'Nord', 'HAL'] });
  assert.equal(sub.json.entry.assigned_reviewer, 'Bond');
  assert.equal(forge.review({ jobId: 'job-assign-c', reviewer: 'Operator',
    verdict: 'approve' }).status, 403);
});

test('sweep backfills unassigned review immediately (not only overdue)', () => {
  const { forge } = setup();
  const c = forge.claim({ jobId: 'job-backfill', agent: 'Lark',
    scopes: ['src/**'], epoch: 1 });
  forge.pushPatch({ jobId: 'job-backfill', agent: 'Lark', epoch: 1,
    fenceToken: c.json.fence_token,
    patch: patchFor('src/b.txt', 'b'), message: 'b' });
  // Legacy/author-only pool leaves it unassigned (pre-fix state).
  const sub = forge.submit({ jobId: 'job-backfill', agent: 'Lark',
    epoch: 1, fenceToken: c.json.fence_token, reviewers: ['Lark', 'Operator'] });
  assert.equal(sub.json.entry.assigned_reviewer, null);
  assert.equal(forge.status().json.summary.review_unassigned, 1);
  const sweep = forge.sweepDeadlines(
    { reviewers: ['Operator', 'Bond', 'Lark', 'HAL'] }).json;
  const act = sweep.actions.find(a => a.type === 'review_assigned');
  assert.equal(act.to_reviewer, 'Bond');
  assert.ok(sweep.escalations.some(e => e.agent === 'Bond'
    && e.kind === 'forge_review_assigned'
    && /verdict due/.test(e.text)));
  assert.equal(entryOf(forge, 'job-backfill').assigned_reviewer, 'Bond');
  assert.equal(forge.status().json.summary.review_unassigned, 0);
});
