// UX/CLI review lane D (PR-5 forge + jobs presence):
// F7 signingKeyFor throwing must not wedge the worktree, forge
// reset owner+fence rollback, F17 idempotent land, F10
// auto-assign only warm/seen-<5m (exactly-3, bench/custom blind).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createForge } from '../pc-relay/forge-lite.mjs';
import { planAssignments, presenceEligibility }
  from '../pc-relay/job-enforcement.mjs';
import { sshKeygenSkip } from './helpers/hygiene.mjs';

const dirs = [];
after(() => dirs.forEach(d =>
  fs.rmSync(d, { recursive: true, force: true })));
function forgeSetup(opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'uxcli-d-'));
  dirs.push(root);
  const forge = createForge({ root,
    testCommand: ['node', '-e', 'process.exit(0)'], ...opts });
  forge.ensureRepo();
  return { root, forge };
}
const patchFor = (file, content) => [
  `diff --git a/${file} b/${file}`, 'new file mode 100644',
  '--- /dev/null', `+++ b/${file}`, '@@ -0,0 +1 @@',
  `+${content}`, ''].join('\n');
const porcelain = wt => execFileSync('git',
  ['-C', wt, 'status', '--porcelain'], { encoding: 'utf8' }).trim();

test('F7: throwing signingKeyFor leaves worktree clean, retry lands',
  { skip: sshKeygenSkip }, () => {
    const { root, forge } = forgeSetup({
      signingKeyFor: () => { throw new Error('ssh-keygen missing'); } });
    const c = forge.claim({ jobId: 'job-key', agent: 'Bond',
      scopes: ['src/**'], epoch: 1 });
    assert.equal(c.status, 201, JSON.stringify(c.json));
    const r = forge.pushPatch({ jobId: 'job-key', agent: 'Bond',
      epoch: 1, fenceToken: c.json.fence_token,
      patch: patchFor('src/a.txt', 'hello'), message: 'a' });
    assert.equal(r.status, 500, JSON.stringify(r.json));
    assert.match(r.json.error, /signing key generation failed/);
    assert.match(r.json.error, /worktree untouched/);
    // Clean, not staged-forever: no dirty wedge, head still base.
    assert.equal(porcelain(c.json.worktree_path), '');
    const entry = forge.status().json.entries
      .find(e => e.job_id === 'job-key');
    assert.equal(entry.head_sha, entry.base_sha);
    // Retry with a working key (same root/state/fence) succeeds
    // instead of 409 worktree-dirty forever.
    const forge2 = createForge({ root,
      testCommand: ['node', '-e', 'process.exit(0)'] });
    const retry = forge2.pushPatch({ jobId: 'job-key', agent: 'Bond',
      epoch: 1, fenceToken: c.json.fence_token,
      patch: patchFor('src/a.txt', 'hello'), message: 'a' });
    assert.equal(retry.json.ok, true, JSON.stringify(retry.json));
    assert.deepEqual(retry.json.files, ['src/a.txt']);
  });

test('F7: forge reset is owner+fence rollback, then push works',
  { skip: sshKeygenSkip }, () => {
    const { forge } = forgeSetup();
    const c = forge.claim({ jobId: 'job-wedge', agent: 'Bond',
      scopes: ['src/**'], epoch: 1 });
    const wt = c.json.worktree_path;
    // Wedge it the old way: staged + modified + untracked.
    fs.mkdirSync(path.join(wt, 'src'), { recursive: true });
    fs.writeFileSync(path.join(wt, 'src/staged.txt'), 'staged\n');
    execFileSync('git', ['-C', wt, 'add', 'src/staged.txt']);
    fs.appendFileSync(path.join(wt, 'README.md'), 'local edit\n');
    fs.writeFileSync(path.join(wt, 'src/untracked.txt'), 'junk\n');
    assert.notEqual(porcelain(wt), '');
    // Non-owner, bad fence, stale epoch: all refused, wedge intact.
    assert.equal(forge.reset({ jobId: 'job-wedge', agent: 'Nord',
      epoch: 1, fenceToken: c.json.fence_token }).status, 403);
    assert.equal(forge.reset({ jobId: 'job-wedge', agent: 'Bond',
      epoch: 1, fenceToken: 'wrong' }).status, 409);
    assert.equal(forge.reset({ jobId: 'job-wedge', agent: 'Bond',
      epoch: 99, fenceToken: c.json.fence_token }).status, 409);
    assert.notEqual(porcelain(wt), '');
    const r = forge.reset({ jobId: 'job-wedge', agent: 'Bond',
      epoch: 1, fenceToken: c.json.fence_token });
    assert.equal(r.json.ok, true, JSON.stringify(r.json));
    assert.equal(r.json.reset, true);
    assert.ok(r.json.was_dirty.length >= 2);
    assert.equal(porcelain(wt), '');
    assert.equal(r.json.entry.state, 'claimed'); // claim kept
    // Owner can immediately push again on the same fence.
    const push = forge.pushPatch({ jobId: 'job-wedge', agent: 'Bond',
      epoch: 1, fenceToken: c.json.fence_token,
      patch: patchFor('src/a.txt', 'hello'), message: 'a' });
    assert.equal(push.json.ok, true, JSON.stringify(push.json));
    // Submitted work is under review: reset refused there.
    assert.equal(forge.submit({ jobId: 'job-wedge', agent: 'Bond',
      epoch: 1, fenceToken: c.json.fence_token }).json.ok, true);
    assert.equal(forge.reset({ jobId: 'job-wedge', agent: 'Bond',
      epoch: 1, fenceToken: c.json.fence_token }).status, 409);
  });

test('F17: land on landed is ok:true already landed + sha',
  { skip: sshKeygenSkip }, async () => {
    const { forge } = forgeSetup();
    const c = forge.claim({ jobId: 'job-land', agent: 'Bond',
      scopes: ['src/**'], epoch: 1 });
    assert.equal(forge.pushPatch({ jobId: 'job-land', agent: 'Bond',
      epoch: 1, fenceToken: c.json.fence_token,
      patch: patchFor('src/a.txt', 'hello'), message: 'a' }).json.ok, true);
    assert.equal(forge.submit({ jobId: 'job-land', agent: 'Bond',
      epoch: 1, fenceToken: c.json.fence_token }).json.ok, true);
    assert.equal(forge.review({ jobId: 'job-land', reviewer: 'Nord',
      verdict: 'approve' }).json.ok, true);
    const first = forge.land({ jobId: 'job-land', agent: 'Bond' });
    assert.equal(first.json.ok, true, JSON.stringify(first.json));
    assert.ok(first.json.sha);
    assert.equal(first.json.sha, first.json.main_sha);
    const attempts = first.json.entry.land_attempts;
    // Owner retry, reviewer retry (was 403 held-by), async retry:
    // all idempotent success naming the same sha, no new attempt.
    for (const agent of ['Bond', 'Nord', 'HAL']) {
      const again = forge.land({ jobId: 'job-land', agent });
      assert.equal(again.status, 200, JSON.stringify(again.json));
      assert.equal(again.json.ok, true);
      assert.equal(again.json.already, 'landed');
      assert.equal(again.json.sha, first.json.sha);
      assert.equal(again.json.entry.state, 'landed');
      assert.equal(again.json.entry.land_attempts, attempts);
    }
    const asyncAgain = forge.landAsync(
      { jobId: 'job-land', agent: 'Nord' });
    assert.equal(asyncAgain.json.ok, true);
    assert.equal(asyncAgain.json.already, 'landed');
    assert.equal((await asyncAgain.done).json.sha, first.json.sha);
    // Reset on landed history is refused, not a rollback.
    assert.equal(forge.reset({ jobId: 'job-land', agent: 'Bond',
      epoch: 1, fenceToken: c.json.fence_token }).status, 409);
  });

const job = (id, over = {}) => ({ id, title: `Fix relay ${id}`,
  state: 'open', priority: 5, assignee: null, deps: [], history: [],
  created_at: 0, updated_at: 0, project: 'roost', ...over });

test('F10: presence eligibility warm / seen<5m / blind outranks', () => {
  const t = 10_000_000;
  assert.equal(presenceEligibility(
    { warm: { state: 'warm' } }, t).eligible, true);
  assert.equal(presenceEligibility(
    { warm: { state: 'cold' }, last_seen_at: t - 60_000 }, t)
    .reason, 'seen_recently');
  assert.equal(presenceEligibility(
    { last_seen_at: t - 5 * 60_000 + 1 }, t).eligible, true);
  // Strictly <5m: exactly 5m is stale.
  assert.equal(presenceEligibility(
    { last_seen_at: t - 5 * 60_000 }, t).reason, 'stale_presence');
  assert.equal(presenceEligibility(null, t).reason, 'no_presence');
  assert.equal(presenceEligibility({}, t).reason, 'no_presence');
  // Blindness outranks warmth/heartbeat.
  assert.equal(presenceEligibility(
    { warm: { state: 'warm' }, custom_client: true }, t).reason,
    'custom_client_blind');
  assert.equal(presenceEligibility(
    { last_seen_at: t, bench: { benched: true } }, t).reason,
    'usage_benched');
});

test('F10: auto-assign only warm/seen<5m, exactly-3, rest open', () => {
  const t = 10_000_000;
  const jobs = Array.from({ length: 12 }, (_, i) => job(`job-${i}`));
  const plan = planAssignments(jobs,
    ['bond', 'nord', 'nine', 'ten', 'wren', 'muse'], t, {
      presence: {
        bond: { warm: { state: 'warm' } },
        nord: { last_seen_at: t - 60_000 },
        nine: { last_seen_at: t - 10 * 60_000 }, // stale
        // ten: never heartbeat (absent)
        wren: { warm: { state: 'warm' }, custom_client: true },
        muse: { warm: { state: 'warm' } },
      },
      benchedAgents: ['muse'],
    });
  assert.equal(plan.presence_filter, 'applied');
  assert.deepEqual(plan.eligible_agents.sort(), ['bond', 'nord']);
  // Exactly 3 each for eligible seats, nobody else gets work.
  assert.deepEqual(plan.occupancy, { bond: 3, nord: 3 });
  assert.equal(plan.assignments.length, 6);
  assert.ok(plan.assignments.every(
    a => ['bond', 'nord'].includes(a.agent)));
  assert.equal(plan.ready_unassigned, 6); // rest stay open
  assert.deepEqual(plan.under, []); // offline seats not pestered
  const reasons = Object.fromEntries(
    plan.ineligible_agents.map(x => [x.agent, x.reason]));
  assert.deepEqual(reasons, { nine: 'stale_presence',
    ten: 'no_presence', wren: 'custom_client_blind',
    muse: 'usage_benched' });
});

test('F10: empty presence assigns nobody; bound-offline waits', () => {
  const t = 10_000_000;
  const empty = planAssignments([job('job-a'), job('job-b')],
    ['bond', 'nord'], t, { presence: {} });
  assert.deepEqual(empty.assignments, []);
  assert.equal(empty.ready_unassigned, 2);
  assert.deepEqual(empty.under, []);
  // Bound to an offline seat: waits, never handed to a warm seat.
  const bound = job('job-bound', { binding: { agent: 'nine',
    reason: 'lane', until: t + 3600e3 } });
  const plan = planAssignments([bound, job('job-free')],
    ['bond', 'nine'], t, { presence: {
      bond: { warm: { state: 'warm' } },
      nine: { last_seen_at: t - 30 * 60_000 } } });
  assert.deepEqual(plan.assignments.map(a => a.job_id), ['job-free']);
  assert.deepEqual(plan.bound_waiting, [{ job_id: 'job-bound',
    agent: 'nine', reason: 'bound_not_present',
    until: t + 3600e3 }]);
  // Bound to a custom-blind seat: override, warm seat takes it.
  const blindBound = job('job-blind-bound', { binding:
    { agent: 'wren', reason: 'lane', until: t + 3600e3 } });
  const plan2 = planAssignments([blindBound], ['bond', 'wren'], t, {
    presence: { bond: { warm: { state: 'warm' } },
      wren: { warm: { state: 'warm' }, custom_client: true } } });
  assert.equal(plan2.assignments[0].agent, 'bond');
  assert.equal(plan2.assignments[0].binding_override.reason,
    'binding_blind');
});

test('F10: exactly-3 cap with held work; no-presence is named', () => {
  const t = 10_000_000;
  const held = [job('job-h1', { state: 'in_progress',
      assignee: 'bond' }),
    job('job-h2', { state: 'blocked', assignee: 'bond' })];
  const open = Array.from({ length: 5 }, (_, i) => job(`job-o${i}`));
  const plan = planAssignments([...held, ...open], ['bond'], t,
    { presence: { bond: { last_seen_at: t - 1000 } } });
  assert.equal(plan.assignments.length, 1); // 2 held + 1 = exactly 3
  assert.equal(plan.occupancy.bond, 3);
  // Unwired caller (no presence supplied): legacy assignment, but
  // the plan names it so the wiring gap is never silent.
  const legacy = planAssignments([job('job-x')], ['bond'], t, {});
  assert.equal(legacy.presence_filter, 'not_supplied');
  assert.equal(legacy.assignments.length, 1);
});
