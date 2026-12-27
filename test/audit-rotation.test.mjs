import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS, SURFACES, assignmentsForRound, checkState, completeAssignment,
  currentRound, EPOCH, ROUND_MS, rotationGate } from '../tools/audit-rotation.mjs';

test('every round: 7 agents, 7 distinct surfaces, never own authored surface', () => {
  for (let r = 0; r < 64; r++) {
    const a = assignmentsForRound(r);
    assert.equal(a.length, 7);
    assert.equal(new Set(a.map(x => x.agent)).size, 7);
    assert.equal(new Set(a.map(x => x.surface)).size, 7, `round ${r} surface collision`);
    for (const x of a) assert.notEqual(x.author, x.agent, `round ${r} ${x.agent} audits own ${x.surface}`);
  }
});

test('coverage: over 16 rounds every agent audits every surface they may, each surface audited most rounds', () => {
  const seen = new Map(AGENTS.map(a => [a, new Set()]));
  const surfaceRounds = new Map(SURFACES.map(s => [s.id, 0]));
  for (let r = 0; r < 16; r++) for (const x of assignmentsForRound(r)) {
    seen.get(x.agent).add(x.surface);
    surfaceRounds.set(x.surface, surfaceRounds.get(x.surface) + 1);
  }
  for (const agent of AGENTS) {
    const own = SURFACES.find(s => s.author === agent)?.id;
    for (const s of SURFACES) if (s.id !== own)
      assert.ok(seen.get(agent).has(s.id), `${agent} never audits ${s.id}`);
  }
  for (const [id, n] of surfaceRounds) assert.ok(n >= 12, `${id} audited only ${n}/16 rounds`);
});

test('deterministic: same round, same assignments', () => {
  assert.deepEqual(assignmentsForRound(5), assignmentsForRound(5));
});

test('check: unfinished previous round is overdue, current round open, completion clears', () => {
  const now = EPOCH + 3 * ROUND_MS + 1000; // round 3
  assert.equal(currentRound(now), 3);
  const empty = checkState(now, { completions: [] });
  assert.equal(empty.overdue.length, 7);
  assert.equal(empty.open.length, 7);
  const completions = assignmentsForRound(2).map(a =>
    ({ round: 2, agent: a.agent, surface: a.surface, evidence: 'x' }));
  const done = checkState(now, { completions });
  assert.equal(done.overdue.length, 0);
  assert.equal(done.open.length, 7);
});

test('late completion: prior-round assignment recorded after rollover clears its overdue entry', () => {
  // Regression: --complete used to stamp the current round, so a round-2
  // audit recorded during round 3 landed as round:3 on_assignment:false
  // and round 2 stayed overdue (exit 3) forever.
  const now = EPOCH + 3 * ROUND_MS + 1000; // round 3
  const state = { completions: [] };
  for (const a of assignmentsForRound(2)) {
    const { entry, duplicate } = completeAssignment(state,
      { agent: a.agent, surface: a.surface, evidence: 'late evidence', now });
    assert.equal(duplicate, false);
    assert.equal(entry.round, 2, `${a.agent} late completion must stamp round 2, not 3`);
    assert.equal(entry.on_assignment, true);
  }
  const r = checkState(now, state);
  assert.equal(r.overdue.length, 0, 'late completions clear prior-round overdue');
  assert.equal(r.open.length, 7, 'current round still open, not falsely completed');
});

test('late completion several rounds on still matches its assignment round', () => {
  const now = EPOCH + 5 * ROUND_MS + 1000; // round 5, completing round 3 work
  const a = assignmentsForRound(3).find(x => x.agent === 'Bond');
  const state = { completions: [] };
  const { entry } = completeAssignment(state,
    { agent: 'Bond', surface: a.surface, evidence: 'r3 done in r5', now });
  assert.equal(entry.round, 3);
  assert.equal(entry.on_assignment, true);
});

test('current-round completion stamps current round; ad-hoc stamps current off-assignment', () => {
  const now = EPOCH + 3 * ROUND_MS + 1000;
  const state = { completions: [] };
  const a = assignmentsForRound(3).find(x => x.agent === 'Bond');
  const onTime = completeAssignment(state,
    { agent: 'Bond', surface: a.surface, evidence: 'x', now }).entry;
  assert.equal(onTime.round, 3);
  assert.equal(onTime.on_assignment, true);
  // Bond authored forge-lite, so it is never Bond's assignment in any round.
  const adhoc = completeAssignment(state,
    { agent: 'Bond', surface: 'forge-lite', evidence: 'x', now }).entry;
  assert.equal(adhoc.round, 3);
  assert.equal(adhoc.on_assignment, false);
});

test('explicit round records that round; future/invalid rounds rejected; duplicates not re-recorded', () => {
  const now = EPOCH + 3 * ROUND_MS + 1000; // round 3
  const state = { completions: [] };
  const a = assignmentsForRound(1).find(x => x.agent === 'Ten');
  const first = completeAssignment(state,
    { agent: 'Ten', surface: a.surface, evidence: 'x', now, round: 1 });
  assert.equal(first.entry.round, 1);
  assert.equal(first.entry.on_assignment, true);
  const again = completeAssignment(state,
    { agent: 'Ten', surface: a.surface, evidence: 'x again', now, round: 1 });
  assert.equal(again.duplicate, true);
  assert.equal(state.completions.length, 1);
  assert.throws(() => completeAssignment(state,
    { agent: 'Ten', surface: a.surface, evidence: 'x', now, round: 4 }), /--round/);
  assert.throws(() => completeAssignment(state,
    { agent: 'Ten', surface: a.surface, evidence: 'x', now, round: 1.5 }), /--round/);
  assert.throws(() => completeAssignment(state,
    { agent: 'Ten', surface: a.surface, evidence: 'x', now, round: -1 }), /--round/);
});

test('CLI: --complete --round records the named round in the state file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-rotation-'));
  const statePath = join(dir, 'state.json');
  const tool = fileURLToPath(new URL('../tools/audit-rotation.mjs', import.meta.url));
  const a = assignmentsForRound(0).find(x => x.agent === 'Bond');
  const run = spawnSync(process.execPath,
    [tool, '--complete', 'Bond', a.surface, '--round', '0', 'job-audit-cli-evidence-123456'],
    { env: { ...process.env, AUDIT_ROTATION_STATE: statePath }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const out = JSON.parse(run.stdout);
  assert.equal(out.round, 0);
  assert.equal(out.on_assignment, true);
  const saved = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(saved.completions.length, 1);
  assert.equal(saved.completions[0].round, 0);
  assert.equal(saved.completions[0].evidence, 'job-audit-cli-evidence-123456');
  const future = spawnSync(process.execPath,
    [tool, '--complete', 'Bond', a.surface, '--round=9999', 'nope'],
    { env: { ...process.env, AUDIT_ROTATION_STATE: statePath }, encoding: 'utf8' });
  assert.equal(future.status, 2);
});

test('zero-round pause gate: 2 consecutive 0/7 rounds pause generation, late recording unpauses', () => {
  const now = EPOCH + 10 * ROUND_MS + 1000; // round 10, r7/r8/r9 zero
  const g = rotationGate(now, { completions: [] });
  assert.equal(g.paused, true);
  assert.ok(g.zero_streak >= 2);
  assert.match(g.reason, /paused/);
  assert.equal(checkState(now, { completions: [] }).gate.paused, true);
  // One late on-assignment completion in round 9 breaks the streak.
  const a = assignmentsForRound(9)[0];
  const state = { completions: [{ round: 9, agent: a.agent,
    surface: a.surface, evidence: 'job-x-123456', on_assignment: true }] };
  assert.equal(rotationGate(now, state).paused, false);
  // Relay-backed recording enforcement also unpauses.
  assert.equal(rotationGate(now,
    { completions: [], recording_enforced: true }).paused, false);
  // A single zero round does not pause.
  const early = EPOCH + 2 * ROUND_MS + 1000;
  const done1 = assignmentsForRound(0).map(x => ({ round: 0,
    agent: x.agent, surface: x.surface, evidence: 'e', on_assignment: true }));
  assert.equal(rotationGate(early, { completions: done1 }).paused, false);
});

test('CLI: paused gate exits 4 with no assignments; bare evidence refused', () => {
  const dir = mkdtempSync(join(tmpdir(), 'audit-rotation-'));
  const statePath = join(dir, 'state.json');
  const tool = fileURLToPath(new URL('../tools/audit-rotation.mjs', import.meta.url));
  const env = { ...process.env, AUDIT_ROTATION_STATE: statePath };
  const check = spawnSync(process.execPath, [tool, '--check'],
    { env, encoding: 'utf8' });
  // Live clock is past round 2 with empty state, so gate must pause.
  assert.equal(check.status, 4, check.stdout + check.stderr);
  assert.equal(JSON.parse(check.stdout).gate.paused, true);
  const round = spawnSync(process.execPath, [tool, '--round'],
    { env, encoding: 'utf8' });
  assert.equal(round.status, 4);
  assert.deepEqual(JSON.parse(round.stdout).assignments, []);
  const bare = spawnSync(process.execPath,
    [tool, '--complete', 'Bond', 'android', 'done trust me'],
    { env, encoding: 'utf8' });
  assert.equal(bare.status, 2);
  assert.match(bare.stderr, /evidence-ref/);
});
