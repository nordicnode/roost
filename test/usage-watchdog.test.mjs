// Usage watchdog + labelled estimate (Operator 2026-12-25 17:10 PST:
// agents not reporting usage, profiles unavailable, smarter
// mechanical solution). Pins: unknown/stale opens an episode with
// DM recovery steps, fold grace for outdated seats, remind/breach/
// repeat clock, close only on fresh, benched exempt, estimate
// labelled + burn-rate projected + never benches, equivalence
// requires usage-report.
import test from 'node:test';
import assert from 'node:assert/strict';
import { planUsageWatchdog, usageWatchdogView }
  from '../pc-relay/usage-watchdog.mjs';
import { usageView, usageEstimate, benchDecision }
  from '../pc-relay/usage-bench.mjs';
import { equivalenceValid, EQUIVALENCE_CAPABILITIES }
  from '../pc-relay/client-update.mjs';

const T0 = Date.UTC(2026, 11, 26, 1, 10, 0);
const seat = (over = {}) => ({ agent: 'agentpeer007@example.invalid',
  name: 'Bond', usage_state: 'unknown', usage_age_ms: null,
  version_state: 'current', benched: false, ...over });

test('current-but-unknown opens immediately with recovery DM', () => {
  const { state, actions } = planUsageWatchdog(null, [seat()], T0);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].type, 'dm');
  assert.equal(actions[0].level, 'initial');
  assert.match(actions[0].text, /usage-refresh/);
  assert.match(actions[0].text, /closes only when a fresh/);
  assert.equal(state.seats[seat().agent].status, 'open');
});

test('outdated unknown gets fold grace, then opens', () => {
  const s = seat({ version_state: 'outdated' });
  let r = planUsageWatchdog(null, [s], T0);
  assert.equal(r.actions.length, 0);
  assert.equal(r.state.seats[s.agent].status, 'grace');
  r = planUsageWatchdog(r.state, [s], T0 + 14 * 60_000);
  assert.equal(r.actions.length, 0);
  r = planUsageWatchdog(r.state, [s], T0 + 15 * 60_000);
  assert.equal(r.actions.length, 1);
  assert.match(r.actions[0].text, /Fold the canonical client/);
});

test('stale opens even when outdated (it reported before)', () => {
  const s = seat({ usage_state: 'stale', version_state: 'outdated',
    usage_age_ms: 60 * 60_000 });
  const { actions } = planUsageWatchdog(null, [s], T0);
  // unknown-only grace: stale means the client exists, chase now
  // after grace rule keyed on missing — stale is not missing.
  assert.equal(actions.length, 1);
});

test('remind 5m, breach 15m escalates, repeat 15m, no dupes', () => {
  let r = planUsageWatchdog(null, [seat()], T0);
  r = planUsageWatchdog(r.state, [seat()], T0 + 60_000);
  assert.equal(r.actions.length, 0);
  r = planUsageWatchdog(r.state, [seat()], T0 + 5 * 60_000);
  assert.deepEqual(r.actions.map(a => a.level), ['remind']);
  r = planUsageWatchdog(r.state, [seat()], T0 + 6 * 60_000);
  assert.equal(r.actions.length, 0);
  r = planUsageWatchdog(r.state, [seat()], T0 + 15 * 60_000);
  assert.deepEqual(r.actions.map(a => a.type), ['dm', 'escalate']);
  assert.match(r.actions[1].text, /overdue/);
  r = planUsageWatchdog(r.state, [seat()], T0 + 16 * 60_000);
  assert.equal(r.actions.length, 0);
  r = planUsageWatchdog(r.state, [seat()], T0 + 30 * 60_000);
  assert.deepEqual(r.actions.map(a => a.level), ['repeat']);
});

test('closes only on fresh; estimate/stale never closes', () => {
  let r = planUsageWatchdog(null, [seat()], T0);
  r = planUsageWatchdog(r.state,
    [seat({ usage_state: 'stale' })], T0 + 60_000);
  assert.equal(r.state.seats[seat().agent].status, 'open');
  r = planUsageWatchdog(r.state,
    [seat({ usage_state: 'fresh' })], T0 + 120_000);
  assert.equal(r.state.seats[seat().agent].status, 'done');
  assert.equal(usageWatchdogView(r.state).summary.done, 1);
});

test('benched seat is exempt (blind means blind)', () => {
  const { state, actions } = planUsageWatchdog(null,
    [seat({ benched: true })], T0);
  assert.equal(actions.length, 0);
  assert.equal(state.seats[seat().agent], undefined);
});

test('operator is never a seat', () => {
  const { actions } = planUsageWatchdog(null,
    [seat({ agent: 'operator', name: 'Operator' })], T0);
  assert.equal(actions.length, 0);
});

const info = (checkedAt, weekly = 40, bonus = 60) => ({
  weekly_remaining_pct: weekly, bonus_remaining_pct: bonus,
  bonus_tokens_left: 1_000_000, checked_at: checkedAt,
  reported_at: checkedAt, source: 'subscription-status' });

test('stale view carries labelled last-known estimate', () => {
  const v = usageView(info(T0), T0 + 2 * 3600_000);
  assert.equal(v.state, 'stale');
  assert.equal(v.estimate.label, 'estimate (last known report)');
  assert.equal(v.estimate.total_remaining_pct, 50);
});

test('estimate projects at burn rate from history, floored', () => {
  const hist = [{ at: T0 - 10 * 3600_000, total_remaining_pct: 70 },
    { at: T0, total_remaining_pct: 50 }];
  const est = usageEstimate(
    { ...info(T0), weekly_remaining_pct: 40,
      bonus_remaining_pct: 60 }, hist, T0 + 5 * 3600_000);
  assert.match(est.label, /projected/);
  assert.equal(est.burn_pct_per_hour, 2);
  assert.equal(est.total_remaining_pct, 40);
  const floored = usageEstimate(
    { ...info(T0), weekly_remaining_pct: 4,
      bonus_remaining_pct: 6 }, hist, T0 + 100 * 3600_000);
  assert.equal(floored.total_remaining_pct, 0);
});

test('fresh view has no estimate; unknown has none either', () => {
  assert.equal(usageView(info(T0), T0 + 60_000).estimate, null);
  assert.equal(usageView(null, T0).estimate, null);
  assert.equal(usageView(null, T0).state, 'unknown');
});

test('estimate never benches: stale low total does not bench', () => {
  const v = usageView(info(T0, 2, 4), T0 + 2 * 3600_000);
  assert.equal(v.state, 'stale');
  assert.ok(v.estimate.total_remaining_pct <= 10);
  const d = benchDecision(null, v, T0 + 2 * 3600_000);
  assert.equal(d.benched, false);
  assert.equal(d.action, null);
});

test('equivalence refused even with usage-report capability', () => {
  // Operator 2026-12-25 17:11 PST: canonical client only, no
  // equivalence route — usage reporting comes from the canonical
  // client, never from an attestation.
  assert.deepEqual(EQUIVALENCE_CAPABILITIES, []);
  const canonical = { epoch: 9, charter_sha256: 'a'.repeat(64) };
  assert.equal(equivalenceValid(
    { charter_hash: 'a'.repeat(64),
      equivalence: { epoch: 9, capabilities: ['usage-report'] } },
    canonical), false);
});
