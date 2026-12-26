import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeUsageInfo, usageView, benchDecision, blindTo,
  totalRemainingPct } from '../pc-relay/usage-bench.mjs';
import { planAssignments } from '../pc-relay/job-enforcement.mjs';
import { reassignBenchedSeats } from '../pc-relay/research-api.mjs';

const NOW = Date.parse('2026-12-26T00:50:00Z');
const low = { weekly_remaining_pct: 5, bonus_remaining_pct: 15,
  weekly_reset_at: NOW + 86_400_000, checked_at: NOW };

test('bench at total <=10, blind except bench notice', () => {
  const usage = usageView(sanitizeUsageInfo(low, NOW), NOW);
  assert.equal(usage.total_remaining_pct, 10);
  const d = benchDecision(null, usage, NOW);
  assert.equal(d.action, 'bench');
  const bench = { 'a@x': { benched: true } };
  assert.equal(blindTo('a@x', bench,
    { payload: { text: 'job assigned' } }), true);
  assert.equal(blindTo('a@x', bench,
    { payload: { bench_notice: true } }), false);
  assert.equal(blindTo('HAL', bench, { payload: {} }), false);
  assert.equal(blindTo('b@x', bench, { payload: {} }), false);
});

test('unknown/stale never bench; reset unbenches', () => {
  assert.equal(benchDecision(null, usageView(null, NOW), NOW).action, null);
  const stale = usageView(sanitizeUsageInfo(low, NOW - 3_600_000),
    NOW);
  assert.equal(stale.state, 'stale');
  assert.equal(benchDecision(null, stale, NOW).action, null);
  const prev = { benched: true, since: NOW - 1000,
    weekly_reset_at: NOW - 1 };
  assert.equal(benchDecision(prev, stale, NOW).action, 'unbench');
});

test('HAL shape: weekly 0 bonus 69 total 34.5 not benched', () => {
  assert.equal(totalRemainingPct({ weekly_remaining_pct: 0,
    bonus_remaining_pct: 69 }), 34.5);
});

test('planAssignments never assigns benched seats', () => {
  const jobs = Array.from({ length: 9 }, (_, i) => ({
    id: 'j' + i, state: 'open', priority: 5, project: 'roost',
    created_at: NOW - i * 1000, title: 'job ' + i }));
  const plan = planAssignments(jobs, ['a@x', 'b@x'], NOW,
    { benchedAgents: ['a@x'] });
  assert.ok(plan.assignments.length > 0);
  assert.ok(plan.assignments.every(a => a.agent === 'b@x'));
});

test('research seats reassigned off benched agents', () => {
  const plan = { seats: [
    { seat_id: 's1', agent: 'agentpeer007@example.invalid' },
    { seat_id: 's2', agent: 'agentpeer008@example.invalid' }] };
  reassignBenchedSeats(plan, ['agentpeer007@example.invalid']);
  assert.notEqual(plan.seats[0].agent, 'agentpeer007@example.invalid');
  assert.equal(plan.seats[0].reassigned_from,
    'agentpeer007@example.invalid');
  assert.equal(plan.seats[1].agent, 'agentpeer008@example.invalid');
});
