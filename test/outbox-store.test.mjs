import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import {
  beginAttempt, emptyOutboxState, enqueue, recordAttempt,
  resolveUncertain, serializeOutboxState,
} from '../src/outbox.mjs';
import {
  OUTBOX_STORE_FORMAT, canonicalOutboxState, chooseNewestValidSlot,
  crashRecoveryView, deserializeOutboxStore, nextWakeupAt,
  planAtomicWrite, planDualSlotWrite, planOutboxTick, selectDueEntries,
  serializeOutboxStore, tickOutboxStore,
} from '../src/outbox-store.mjs';

const send = (state, key, extra = {}) => enqueue(state, {
  idempotency_key: key, channel: 'chat',
  payload: { text: `hello ${key}` }, now: 1_000, ...extra,
}).state;

// chat: a1 backing off until 1500, a2 blocked behind it.
// busker-dev: b1 due. osdf-dev: c1 uncertain (timeout), c2 blocked.
function mixedState() {
  let state = emptyOutboxState();
  state = send(state, 'a1');
  state = send(state, 'a2');
  state = send(state, 'b1', { channel: 'busker-dev' });
  state = send(state, 'c1', { channel: 'osdf-dev' });
  state = send(state, 'c2', { channel: 'osdf-dev' });
  state = recordAttempt(state, 'a1',
    { now: 1_000, status_code: 503 }, { random: () => 0 }).state;
  state = recordAttempt(state, 'c1',
    { now: 1_100, error: { code: 'ETIMEDOUT' } }).state;
  return state;
}

test('envelope round-trip preserves every status and metadata', () => {
  let state = mixedState();
  state = send(state, 'd1', { channel: 'dm:peer' });
  state = beginAttempt(state, 'd1', { now: 1_200 }).state; // in_flight
  state = send(state, 'e1', { channel: 'dm:other' });
  state = recordAttempt(state, 'e1', { now: 1_200, status_code: 404 }).state;

  const text = serializeOutboxStore(state, { generation: 7, saved_at: 2_000 });
  const envelope = JSON.parse(text);
  assert.equal(envelope.format, OUTBOX_STORE_FORMAT);
  assert.equal(envelope.state, serializeOutboxState(state)); // verbatim inner
  assert.match(envelope.checksum, /^sha256:[0-9a-f]{64}$/);

  const back = deserializeOutboxStore(text);
  assert.equal(back.ok, true);
  assert.equal(back.recovered_from, 'envelope');
  assert.equal(back.do_not_overwrite, false);
  assert.deepEqual(back.meta, {
    generation: 7, saved_at: 2_000, checksum: envelope.checksum,
  });
  assert.deepEqual(back.state, JSON.parse(serializeOutboxState(state)));
  // Deterministic: same inputs, same bytes; re-save of restored state too.
  assert.equal(serializeOutboxStore(state, { generation: 7, saved_at: 2_000 }), text);
  assert.equal(
    serializeOutboxStore(back.state, { generation: 7, saved_at: 2_000 }), text);
});

test('deserialize fails closed: tamper, truncation, shape, version', () => {
  const text = serializeOutboxStore(mixedState(), { generation: 3, saved_at: 5 });
  const tamper = mutate => {
    const data = JSON.parse(text); mutate(data); return JSON.stringify(data);
  };
  const cases = [
    ['not json {', 'invalid_json'],
    [text.slice(0, text.length - 20), 'invalid_json'], // torn write
    ['42', 'invalid_type'],
    [null, 'invalid_type'],
    ['', 'invalid_type'],
    [tamper(d => { d.state = d.state.replace('a1', 'zz'); }), 'checksum_mismatch'],
    [tamper(d => { d.checksum = `sha256:${'0'.repeat(64)}`; }), 'checksum_mismatch'],
    [tamper(d => { d.format = 'other'; }), 'format_mismatch'],
    [tamper(d => { d.version = 2; }), 'version_mismatch'],
    [tamper(d => { d.generation = -1; }), 'invalid_generation'],
    [tamper(d => { d.generation = 1.5; }), 'invalid_generation'],
    [tamper(d => { d.saved_at = 'soon'; }), 'invalid_saved_at'],
    [tamper(d => { d.extra = 1; }), 'invalid_shape'],
    [tamper(d => { delete d.checksum; }), 'invalid_shape'],
    [tamper(d => { d.state = 42; }), 'invalid_shape'],
  ];
  for (const [input, reason] of cases) {
    const out = deserializeOutboxStore(input);
    assert.equal(out.ok, false, reason);
    assert.equal(out.reason, reason);
    assert.equal(out.do_not_overwrite, true); // never clobber stored bytes
    assert.deepEqual(out.state, emptyOutboxState());
    assert.equal(out.meta, null);
  }
  // Checksum-valid but inner state invalid: outbox.mjs's own reason surfaces.
  const badInner = '{"version":99}';
  const innerBad = JSON.stringify({
    format: OUTBOX_STORE_FORMAT, version: 1, generation: 1, saved_at: null,
    checksum: `sha256:${createHash('sha256').update(badInner).digest('hex')}`,
    state: badInner,
  });
  assert.equal(deserializeOutboxStore(innerBad).reason, 'version_mismatch');
});

test('serialize throws on invalid state/metadata instead of dropping sends', () => {
  assert.throws(() => serializeOutboxStore({ junk: true }), TypeError);
  assert.throws(() => serializeOutboxStore(null), TypeError);
  assert.throws(
    () => serializeOutboxStore(emptyOutboxState(), { generation: -1 }), TypeError);
  assert.throws(
    () => serializeOutboxStore(emptyOutboxState(), { saved_at: NaN }), TypeError);
  assert.equal(canonicalOutboxState({ junk: true }), null);
  assert.deepEqual(canonicalOutboxState(emptyOutboxState()), emptyOutboxState());
});

test('bare legacy serialization only with explicit allow_bare', () => {
  const bare = serializeOutboxState(mixedState());
  assert.equal(deserializeOutboxStore(bare).ok, false);
  const migrated = deserializeOutboxStore(bare, { allow_bare: true });
  assert.equal(migrated.ok, true);
  assert.equal(migrated.recovered_from, 'bare');
  assert.equal(migrated.meta.generation, 0);
  assert.equal(migrated.state.entries.length, 5);
  assert.equal(
    deserializeOutboxStore('{"version":99}', { allow_bare: true }).reason,
    'version_mismatch');
});

test('dual-slot choice: newest valid wins, corrupt sibling is degraded', () => {
  const older = serializeOutboxStore(send(emptyOutboxState(), 'old'),
    { generation: 4, saved_at: 100 });
  const newer = serializeOutboxStore(mixedState(),
    { generation: 5, saved_at: 200 });
  const picked = chooseNewestValidSlot({ a: older, b: newer });
  assert.equal(picked.ok, true);
  assert.equal(picked.slot, 'b');
  assert.equal(picked.meta.generation, 5);
  assert.equal(picked.degraded, false);
  assert.equal(picked.state.entries.length, 5);

  // Newest slot torn mid-write: fall back to previous generation.
  const degraded = chooseNewestValidSlot({ a: older, b: newer.slice(0, 40) });
  assert.equal(degraded.ok, true);
  assert.equal(degraded.slot, 'a');
  assert.equal(degraded.meta.generation, 4);
  assert.equal(degraded.degraded, true);
  assert.deepEqual(degraded.slots.map(s => s.status), ['valid', 'corrupt']);
});

test('dual-slot choice: fresh vs all-corrupt vs generation conflict', () => {
  const fresh = chooseNewestValidSlot({ a: null, b: '' });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.fresh, true);
  assert.deepEqual(fresh.state, emptyOutboxState());
  assert.equal(fresh.do_not_overwrite, false);

  const corrupt = chooseNewestValidSlot({ a: 'junk', b: '{"format":"x"}' });
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.reason, 'no_valid_slot');
  assert.equal(corrupt.do_not_overwrite, true);

  const one = serializeOutboxStore(send(emptyOutboxState(), 'one'),
    { generation: 9 });
  const two = serializeOutboxStore(send(emptyOutboxState(), 'two'),
    { generation: 9 });
  const conflict = chooseNewestValidSlot([{ slot: 'a', contents: one },
    { slot: 'b', contents: two }]);
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, 'generation_conflict');
  assert.equal(conflict.do_not_overwrite, true);
  // Same generation, identical bytes in both slots: fine.
  assert.equal(chooseNewestValidSlot({ a: one, b: one }).ok, true);
});

test('atomic write plan: temp sibling, fsync, rename, fsync dir', () => {
  const contents = serializeOutboxStore(mixedState(), { generation: 5 });
  const plan = planDualSlotWrite('/data/outbox.json', contents, 5);
  assert.equal(plan.slot, 'b'); // odd generation
  assert.equal(plan.fallback_slot, 'a');
  assert.equal(plan.path, '/data/outbox.json.b');
  assert.match(plan.temp_path, /^\/data\/outbox\.json\.b\.tmp-5-[0-9a-f]{16}$/);
  assert.equal(plan.bytes, Buffer.byteLength(contents, 'utf8'));
  assert.deepEqual(plan.steps.map(s => s.op),
    ['write_file', 'fsync_file', 'rename', 'fsync_dir']);
  assert.deepEqual(plan.steps[2],
    { op: 'rename', from: plan.temp_path, to: plan.path });
  assert.equal(plan.steps[3].path, '/data');
  assert.equal(planDualSlotWrite('/data/outbox.json', contents, 6).slot, 'a');
  // Same bytes converge on the same temp name; different bytes do not.
  assert.equal(planAtomicWrite('/x/y', contents).temp_path,
    planAtomicWrite('/x/y', contents).temp_path);
  assert.notEqual(planAtomicWrite('/x/y', contents).temp_path,
    planAtomicWrite('/x/y', `${contents} `).temp_path);
  assert.equal(planAtomicWrite('/x/', contents), null);
  assert.equal(planAtomicWrite('/x/y', ''), null);
  assert.equal(planAtomicWrite('', contents), null);
  assert.equal(planDualSlotWrite('/x/y', contents, -1), null);
  assert.equal(planAtomicWrite('relative.json', contents).steps[3].path, '.');
});

test('selectDueEntries: FIFO per channel, backoff, limit, fail-closed', () => {
  const state = mixedState();
  // At 1400: a1 backing off (blocks a2), c1 uncertain (blocks c2), b1 due.
  assert.deepEqual(
    selectDueEntries(state, 1_400).entries.map(e => e.idempotency_key), ['b1']);
  // At 1500 a1 is due again; a2 still behind it.
  const due = selectDueEntries(state, 1_500);
  assert.deepEqual(due.entries.map(e => e.idempotency_key), ['a1', 'b1']);
  assert.equal(due.total_due, 2);
  assert.equal(due.truncated, 0);
  const limited = selectDueEntries(state, 1_500, { limit: 1 });
  assert.deepEqual(limited.entries.map(e => e.idempotency_key), ['a1']);
  assert.equal(limited.truncated, 1);
  assert.deepEqual(
    selectDueEntries(state, 1_500, { channel: '#chat' })
      .entries.map(e => e.idempotency_key), ['a1']);
  for (const [args, reason] of [
    [[null, 1_500], 'invalid_state'],
    [[state, 'junk'], 'invalid_now'],
    [[state, 1_500, { channel: '__proto__' }], 'invalid_channel'],
  ]) {
    const out = selectDueEntries(...args);
    assert.equal(out.ok, false);
    assert.equal(out.reason, reason);
    assert.deepEqual(out.entries, []);
  }
});

test('crashRecoveryView flags duplicate-check, never auto-resend', () => {
  let state = mixedState();
  state = send(state, 'd1', { channel: 'dm:peer' });
  state = beginAttempt(state, 'd1', { now: 1_200 }).state; // crash mid-send
  const view = crashRecoveryView(state, 61_100, { stale_after_ms: 30_000 });
  assert.equal(view.ok, true);
  assert.deepEqual(view.entries.map(e => e.idempotency_key), ['c1', 'd1']);
  const [uncertain, inFlight] = view.entries;
  assert.equal(uncertain.action, 'duplicate_check');
  assert.equal(uncertain.auto_resend, false);
  assert.equal(uncertain.uncertain_reason, 'attempt_outcome_unknown');
  assert.deepEqual(uncertain.blocked_keys, ['c2']);
  assert.equal(uncertain.stale, true); // 60s old > 30s threshold
  assert.equal(inFlight.uncertain_reason, 'in_flight_no_result');
  assert.equal(inFlight.attempt_count, 1);
  assert.equal(inFlight.stale, true);
  // No threshold: stale is unknown, not false.
  assert.equal(crashRecoveryView(state, 61_100).entries[0].stale, null);
  assert.equal(crashRecoveryView(null, 1).reason, 'invalid_state');
  assert.equal(crashRecoveryView(state, 'junk').reason, 'invalid_now');
});

test('tick: sends, duplicate checks, waits, blocked, wakeup — pure', () => {
  const state = mixedState();
  const before = serializeOutboxState(state);
  const tick = tickOutboxStore(state, 1_400);
  assert.equal(tick.ok, true);
  assert.equal(serializeOutboxState(state), before); // input untouched
  assert.deepEqual(tick.sends.map(a => a.idempotency_key), ['b1']);
  assert.equal(tick.sends[0].type, 'send');
  assert.equal(tick.sends[0].attempt, 1);
  assert.deepEqual(tick.sends[0].payload, { text: 'hello b1' });
  assert.equal(tick.sends[0].due_since_ms, 400);
  assert.deepEqual(tick.duplicate_checks.map(a => a.idempotency_key), ['c1']);
  assert.equal(tick.duplicate_checks[0].auto_resend, false);
  assert.deepEqual(tick.waits, [{
    type: 'wait', idempotency_key: 'a1', channel: 'chat', seq: 1,
    wake_at: 1_500, delay_ms: 100, attempt_count: 1,
  }]);
  assert.deepEqual(tick.blocked.map(b => [b.idempotency_key, b.blocked_by, b.reason]),
    [['a2', 'a1', 'awaiting_channel_head'],
     ['c2', 'c1', 'head_uncertain']]);
  // Actions are in seq order across kinds; actionable work means wake now.
  assert.deepEqual(tick.actions.map(a => a.idempotency_key), ['a1', 'b1', 'c1']);
  assert.equal(tick.next_wakeup_at, 1_400);
  assert.equal(tick.summary.uncertain, 1);
  assert.equal(planOutboxTick, tickOutboxStore);
});

test('tick: uncertain/in_flight never become sends, however old', () => {
  let state = mixedState();
  state = send(state, 'd1', { channel: 'dm:peer' });
  state = beginAttempt(state, 'd1', { now: 1_200 }).state;
  const tick = tickOutboxStore(state, 999_999_999);
  assert.deepEqual(tick.sends.map(a => a.idempotency_key), ['a1', 'b1']);
  assert.deepEqual(tick.duplicate_checks.map(a => a.idempotency_key),
    ['c1', 'd1']);
  assert.deepEqual(tick.waits, []);
});

test('tick: wait-only wakeup, idle wakeup, limit truncation, channel filter', () => {
  let state = emptyOutboxState();
  state = send(state, 'a1');
  state = recordAttempt(state, 'a1',
    { now: 1_000, status_code: 429, retry_after_ms: 30_000 },
    { random: () => 0 }).state; // Retry-After floor folded into next_attempt_at
  const waiting = tickOutboxStore(state, 2_000);
  assert.deepEqual(waiting.actions.map(a => a.type), ['wait']);
  assert.equal(waiting.next_wakeup_at, 31_000);
  assert.equal(nextWakeupAt(state, 2_000), 31_000);

  const idle = tickOutboxStore(emptyOutboxState(), 2_000);
  assert.deepEqual(idle.actions, []);
  assert.equal(idle.next_wakeup_at, null);
  assert.equal(nextWakeupAt(null, 2_000), null);

  // Due beyond the limit still wakes immediately.
  const truncated = tickOutboxStore(mixedState(), 1_500, { limit: 1 });
  assert.deepEqual(truncated.sends.map(a => a.idempotency_key), ['a1']);
  assert.equal(truncated.truncated_sends, 1);
  assert.equal(truncated.next_wakeup_at, 1_500);

  const chatOnly = tickOutboxStore(mixedState(), 1_400, { channel: 'room' });
  assert.deepEqual(chatOnly.actions.map(a => a.idempotency_key), ['a1']);
  assert.deepEqual(chatOnly.blocked.map(b => b.idempotency_key), ['a2']);
  assert.equal(chatOnly.next_wakeup_at, 1_500);

  for (const [args, reason] of [
    [[null, 1_000], 'invalid_state'],
    [[state, -1], 'invalid_now'],
    [[state, 1_000, { channel: 'a b' }], 'invalid_channel'],
  ]) {
    const out = tickOutboxStore(...args);
    assert.equal(out.ok, false);
    assert.equal(out.reason, reason);
    assert.deepEqual(out.actions, []);
    assert.equal(out.next_wakeup_at, null);
  }
});

test('end-to-end: persist, crash, restore, tick, settle, persist again', () => {
  // Enqueue + begin, persist before the (simulated) network call.
  let state = send(emptyOutboxState(), 'k1');
  state = send(state, 'k2');
  state = beginAttempt(state, 'k1', { now: 1_000 }).state;
  const slotA = serializeOutboxStore(state, { generation: 0, saved_at: 1_000 });

  // Crash before any result; newest slot write was torn, older survives.
  const restored = chooseNewestValidSlot({
    a: slotA, b: serializeOutboxStore(state, { generation: 1 }).slice(0, 30),
  });
  assert.equal(restored.ok, true);
  assert.equal(restored.degraded, true);
  const tick = tickOutboxStore(restored.state, 5_000);
  assert.deepEqual(tick.sends, []); // k1 not resent, k2 blocked behind it
  assert.deepEqual(tick.duplicate_checks.map(a => a.idempotency_key), ['k1']);
  assert.deepEqual(tick.blocked.map(b => b.idempotency_key), ['k2']);

  // Duplicate check (caller-side) says it never landed: settle via
  // outbox.mjs, persist next generation to the other slot, tick sends.
  const settled = resolveUncertain(restored.state, 'k1',
    { now: 5_000, resolution: 'not_delivered' });
  assert.equal(settled.ok, true);
  const nextText = serializeOutboxStore(settled.state,
    { generation: 1, saved_at: 5_000 });
  const plan = planDualSlotWrite('/data/outbox.json', nextText, 1);
  assert.equal(plan.slot, 'b');
  const reloaded = deserializeOutboxStore(nextText);
  assert.equal(reloaded.ok, true);
  assert.deepEqual(
    tickOutboxStore(reloaded.state, 5_000).sends.map(a => a.idempotency_key),
    ['k1']); // k2 still FIFO-blocked behind k1
});
