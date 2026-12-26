import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AGENTS, SURFACES, assignmentsForRound, checkState, currentRound, EPOCH, ROUND_MS }
  from '../tools/audit-rotation.mjs';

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
