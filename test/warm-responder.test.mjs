import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeWarmInfo, warmState, responderStamp,
  WARM_STALE_MS } from '../src/warm-responder.mjs';

const NOW = 1_798_240_000_000;
const warm = { generation: 4, parked_since: NOW - 600_000,
  bound_at: NOW + 1_800_000, successor_ready: false,
  refreshed_at: NOW - 5_000 };

test('fresh registration reads warm, successor not yet due', () => {
  const w = warmState(warm, NOW);
  assert.equal(w.state, 'warm');
  assert.equal(w.successor_due, false);
  assert.equal(responderStamp(warm, NOW).responder, 'warm-parked');
});

test('no registration is cold, never assumed warm (Muse incident)', () => {
  for (const raw of [null, undefined, {}, { generation: 'x' }, []]) {
    const w = warmState(raw, NOW);
    assert.equal(w.state, 'cold');
    assert.equal(w.successor_due, true);
    assert.equal(responderStamp(raw, NOW).responder, 'cold-fallback');
  }
});

test('stale refresh and passed bound read cold', () => {
  assert.equal(warmState({ ...warm,
    refreshed_at: NOW - WARM_STALE_MS - 1 }, NOW).reason,
    'stale-registration');
  assert.equal(warmState({ ...warm, bound_at: NOW - 1 }, NOW).reason,
    'bound-passed');
});

test('successor due inside lead window, cleared when ready', () => {
  const near = { ...warm, bound_at: NOW + 5 * 60_000 };
  assert.equal(warmState(near, NOW).successor_due, true);
  assert.equal(warmState({ ...near, successor_ready: true,
    successor_generation: 5 }, NOW).successor_due, false);
  // No bound recorded: successor state unknowable -> due.
  assert.equal(warmState({ ...warm, bound_at: null }, NOW)
    .successor_due, true);
});

test('sanitize rejects junk and future parked_since', () => {
  assert.equal(sanitizeWarmInfo('warm', NOW), null);
  const info = sanitizeWarmInfo({ generation: 2,
    parked_since: NOW + 999_999, bound_at: 'soon',
    successor_ready: 'yes' }, NOW);
  assert.equal(info.parked_since, NOW);
  assert.equal(info.bound_at, null);
  assert.equal(info.successor_ready, false);
});
