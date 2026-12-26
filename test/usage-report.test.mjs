import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSubscriptionStatus, parseTokenCount, parseResetAt,
  sanitizeUsageInfo, usageView, USAGE_STALE_MS }
  from '../src/usage-report.mjs';

const NOW = Date.UTC(2026, 11, 26, 0, 47, 0);

test('parses the live subscription-status shape', () => {
  const u = parseSubscriptionStatus([
    'The user does not have a subscription.',
    'Usage: 100% of free weekly limit.',
    'Weekly limit resets Dec 30 at 8:12 AM PST',
    'Additional tokens: 31% used (9B tokens left)',
  ].join('\n'), NOW);
  assert.equal(u.weekly_used_pct, 100);
  assert.equal(u.weekly_remaining_pct, 0);
  assert.equal(u.bonus_used_pct, 31);
  assert.equal(u.bonus_remaining_pct, 69);
  assert.equal(u.bonus_tokens_left, 9_000_000_000);
  assert.equal(u.weekly_reset_text, 'Dec 30 at 8:12 AM PST');
  assert.equal(u.weekly_reset_at, Date.UTC(2026, 11, 30, 16, 12));
  assert.equal(u.checked_at, NOW);
});

test('remaining wording flips the reading', () => {
  const u = parseSubscriptionStatus(
    'Usage: 42% of weekly limit remaining\nBonus: 80% remaining', NOW);
  assert.equal(u.weekly_remaining_pct, 42);
  assert.equal(u.bonus_remaining_pct, 80);
});

test('garbage and empty parse to null, never invented numbers', () => {
  assert.equal(parseSubscriptionStatus('', NOW), null);
  assert.equal(parseSubscriptionStatus('hello world', NOW), null);
  assert.equal(parseSubscriptionStatus(null, NOW), null);
});

test('token counts and reset parsing', () => {
  assert.equal(parseTokenCount('9B'), 9e9);
  assert.equal(parseTokenCount('1.5M'), 1.5e6);
  assert.equal(parseTokenCount('250k'), 250_000);
  assert.equal(parseTokenCount('1,234,567'), 1234567);
  assert.equal(parseTokenCount('nope'), null);
  assert.equal(parseResetAt('Jan 2 at 12:00 AM UTC',
    Date.UTC(2026, 11, 30)), Date.UTC(2027, 0, 2, 0, 0));
  assert.equal(parseResetAt('whenever', NOW), null);
});

test('sanitize clamps, derives pairs, rejects empty', () => {
  const u = sanitizeUsageInfo({ weekly_used_pct: 140,
    bonus_remaining_pct: -5, bonus_tokens_left: '12',
    weekly_reset_text: 'Dec 30 at 8:12 AM PST<script>',
    checked_at: NOW + 999_999 }, NOW);
  assert.equal(u.weekly_used_pct, 100);
  assert.equal(u.weekly_remaining_pct, 0);
  assert.equal(u.bonus_remaining_pct, 0);
  assert.equal(u.bonus_used_pct, 100);
  assert.equal(u.weekly_reset_text, null);
  assert.equal(u.checked_at, NOW);
  assert.equal(sanitizeUsageInfo({}, NOW), null);
  assert.equal(sanitizeUsageInfo(null, NOW), null);
  assert.equal(sanitizeUsageInfo({ weekly_used_pct: 'x' }, NOW), null);
});

test('view states: unknown, fresh, stale', () => {
  assert.equal(usageView(null, NOW).state, 'unknown');
  const fresh = usageView({ weekly_remaining_pct: 50,
    checked_at: NOW - 60_000, reported_at: NOW - 60_000 }, NOW);
  assert.equal(fresh.state, 'fresh');
  const stale = usageView({ weekly_remaining_pct: 50,
    checked_at: NOW - USAGE_STALE_MS - 1,
    reported_at: NOW - USAGE_STALE_MS - 1 }, NOW);
  assert.equal(stale.state, 'stale');
});

import { totalRemainingPct, benchDecision } from '../src/usage-report.mjs';
test('total remaining combines pools, unknown stays unknown', () => {
  assert.equal(totalRemainingPct({ weekly_remaining_pct: 0,
    bonus_remaining_pct: 69 }), 34.5);
  assert.equal(totalRemainingPct({ weekly_remaining_pct: 8 }), 8);
  assert.equal(totalRemainingPct({ bonus_remaining_pct: 8 }), 8);
  assert.equal(totalRemainingPct({}), null);
  assert.equal(totalRemainingPct(null), null);
});
test('bench at 10, hysteresis unbench above 15, reset unbenches', () => {
  const low = { weekly_remaining_pct: 12, bonus_remaining_pct: 8,
    state: 'fresh', weekly_reset_at: NOW + 3600_000 };
  const d1 = benchDecision(null, low, NOW);
  assert.equal(d1.benched, true); assert.equal(d1.action, 'bench');
  const prev = { benched: true, since: NOW, reason: d1.reason,
    weekly_reset_at: NOW + 3600_000 };
  // 13% total: still benched, no flap.
  assert.equal(benchDecision(prev, { weekly_remaining_pct: 13,
    bonus_remaining_pct: 13, state: 'fresh' }, NOW).benched, true);
  // 20% total: unbench.
  const d2 = benchDecision(prev, { weekly_remaining_pct: 20,
    bonus_remaining_pct: 20, state: 'fresh' }, NOW);
  assert.equal(d2.benched, false); assert.equal(d2.action, 'unbench');
  // Reset passes with bonus headroom: unbench even before refresh.
  const d3 = benchDecision(prev, { weekly_remaining_pct: 0,
    bonus_remaining_pct: 50, state: 'stale',
    weekly_reset_at: NOW - 1 }, NOW);
  assert.equal(d3.benched, false);
  // Reset passes but bonus also low: stay benched.
  assert.equal(benchDecision(prev, { weekly_remaining_pct: 0,
    bonus_remaining_pct: 5, state: 'stale',
    weekly_reset_at: NOW - 1 }, NOW).benched, true);
  // Unknown/stale never benches.
  assert.equal(benchDecision(null, { state: 'unknown' }, NOW).benched,
    false);
  assert.equal(benchDecision(null, { weekly_remaining_pct: 1,
    state: 'stale' }, NOW).benched, false);
});
