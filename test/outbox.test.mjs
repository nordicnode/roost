import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  beginAttempt, classifyAttempt, computeBackoffMs, deadLetters,
  deserializeOutboxState, dueEntries, emptyOutboxState, enqueue,
  getEntry, markDelivered, outboxSummary, pendingEntries, recordAttempt,
  recoveryView, resolveUncertain, retryAfterMsOf, serializeOutboxState,
} from '../src/outbox.mjs';

const send = (state, key, extra = {}) => enqueue(state, {
  idempotency_key: key, channel: 'chat',
  payload: { text: `hello ${key}` }, now: 1_000, ...extra,
});

test('enqueue: pending entry, aliases, seq, input state untouched', () => {
  const empty = emptyOutboxState();
  const out = send(empty, 'k1', { channel: '#room' });
  assert.equal(out.ok, true);
  assert.equal(out.deduped, false);
  assert.equal(out.entry.channel, 'chat');
  assert.equal(out.entry.status, 'pending');
  assert.equal(out.entry.seq, 1);
  assert.equal(out.entry.next_attempt_at, 1_000);
  assert.deepEqual(empty.entries, []); // immutable
  const second = send(out.state, 'k2', { channel: 'osdf', now: 900 });
  assert.equal(second.entry.channel, 'osdf-dev');
  assert.equal(second.entry.seq, 2); // seq orders, not wall clock
  assert.deepEqual(pendingEntries(second.state).map(e => e.idempotency_key),
    ['k1', 'k2']);
  assert.deepEqual(pendingEntries(second.state, { channel: '#chat' })
    .map(e => e.idempotency_key), ['k1']);
});

test('enqueue: idempotency dedupes identical, conflicts on different', () => {
  let { state } = send(emptyOutboxState(), 'k1',
    { payload: { text: 'hi', meta: { a: 1, b: 2 } } });
  // Same key+payload, object key order differs: deduped, no new entry.
  const dup = send(state, 'k1', { payload: { meta: { b: 2, a: 1 }, text: 'hi' } });
  assert.equal(dup.ok, true);
  assert.equal(dup.deduped, true);
  assert.equal(dup.state, state);
  assert.equal(dup.state.entries.length, 1);
  // Same key, different payload or channel: conflict, nothing changes.
  for (const extra of [
    { payload: { text: 'different' } },
    { channel: 'busker-dev', payload: { text: 'hi', meta: { a: 1, b: 2 } } },
  ]) {
    const conflict = send(state, 'k1', extra);
    assert.equal(conflict.ok, false);
    assert.equal(conflict.reason, 'idempotency_conflict');
    assert.equal(conflict.state, state);
    assert.equal(conflict.entry.payload.text, 'hi');
  }
  // Dedupe still applies after delivery (key retained).
  state = recordAttempt(state, 'k1', { now: 1_100, status_code: 200 }).state;
  const after = send(state, 'k1', { payload: { text: 'hi', meta: { a: 1, b: 2 } } });
  assert.equal(after.deduped, true);
  assert.equal(after.entry.status, 'delivered');
  assert.equal(state.entries.length, 1);
});

test('enqueue: invalid key/channel/payload/now fail closed', () => {
  const state = emptyOutboxState();
  const cases = [
    [{ channel: 'chat', payload: {}, now: 1 }, 'invalid_idempotency_key'],
    [{ idempotency_key: '  ', channel: 'chat', payload: {}, now: 1 },
      'invalid_idempotency_key'],
    [{ idempotency_key: 'k', channel: '__proto__', payload: {}, now: 1 },
      'invalid_channel'],
    [{ idempotency_key: 'k', channel: 'chat', payload: { f: () => {} }, now: 1 },
      'invalid_payload'],
    [{ idempotency_key: 'k', channel: 'chat', payload: { n: NaN }, now: 1 },
      'invalid_payload'],
    [{ idempotency_key: 'k', channel: 'chat', payload: { d: new Date(0) }, now: 1 },
      'invalid_payload'],
    [{ idempotency_key: 'k', channel: 'chat', now: 1 }, 'invalid_payload'],
    [{ idempotency_key: 'k', channel: 'chat', payload: {} }, 'invalid_now'],
    [{ idempotency_key: 'k', channel: 'chat', payload: {}, now: -1 },
      'invalid_now'],
  ];
  const circular = {}; circular.self = circular;
  cases.push([{ idempotency_key: 'k', channel: 'chat', payload: circular, now: 1 },
    'invalid_payload']);
  for (const [input, reason] of cases) {
    const out = enqueue(state, input);
    assert.equal(out.ok, false, JSON.stringify(reason));
    assert.equal(out.reason, reason);
    assert.equal(out.state, state);
  }
  assert.equal(enqueue(null, { idempotency_key: 'k' }).reason, 'invalid_state');
  // text shorthand + __proto__ as an ordinary key/payload key.
  const proto = enqueue(state, {
    idempotency_key: '__proto__', channel: 'chat',
    payload: JSON.parse('{"__proto__":{"polluted":true}}'), now: 5,
  });
  assert.equal(proto.ok, true);
  assert.equal({}.polluted, undefined);
  assert.equal(getEntry(proto.state, '__proto__').status, 'pending');
});

test('FIFO per channel: head blocks its channel only, dead/delivered do not', () => {
  let state = emptyOutboxState();
  state = send(state, 'a1').state;
  state = send(state, 'a2').state;
  state = send(state, 'b1', { channel: 'busker-dev' }).state;
  assert.deepEqual(dueEntries(state, 1_000).map(e => e.idempotency_key),
    ['a1', 'b1']); // a2 blocked behind a1
  assert.equal(beginAttempt(state, 'a2', { now: 1_000 }).reason,
    'blocked_by_earlier');
  assert.equal(beginAttempt(state, 'a2', { now: 1_000 }).blocked_by, 'a1');

  // a1 backing off still blocks a2; b1 unaffected.
  state = recordAttempt(state, 'a1',
    { now: 1_000, status_code: 503 }, { random: () => 0 }).state;
  assert.equal(getEntry(state, 'a1').next_attempt_at, 1_500);
  assert.deepEqual(dueEntries(state, 1_400).map(e => e.idempotency_key), ['b1']);
  assert.deepEqual(dueEntries(state, 1_500).map(e => e.idempotency_key),
    ['a1', 'b1']);

  // a1 dead-letters (permanent): a2 unblocks.
  state = recordAttempt(state, 'a1', { now: 1_500, status_code: 400 }).state;
  assert.equal(getEntry(state, 'a1').status, 'dead');
  assert.deepEqual(dueEntries(state, 1_500).map(e => e.idempotency_key),
    ['a2', 'b1']);
  assert.deepEqual(dueEntries(state, 1_500, { channel: 'chat' })
    .map(e => e.idempotency_key), ['a2']);
  assert.deepEqual(dueEntries(state, 1_500, { limit: 1 })
    .map(e => e.idempotency_key), ['a2']);
  assert.deepEqual(dueEntries(state, 'junk'), []);
});

test('classifyAttempt: 429/5xx retryable, other 4xx permanent, unknown uncertain', () => {
  for (const [result, expected] of [
    [{ status_code: 200 }, 'delivered'],
    [{ status_code: 204 }, 'delivered'],
    [{ status_code: 429 }, 'retryable'],
    [{ status_code: 500 }, 'retryable'],
    [{ status_code: 503 }, 'retryable'],
    [{ status_code: 400 }, 'permanent'],
    [{ status_code: 401 }, 'permanent'],
    [{ status_code: 404 }, 'permanent'],
    [{ status_code: 408 }, 'permanent'], // only 429 among 4xx retries
    [{ status_code: 302 }, 'permanent'],
    [{ status_code: 503, outcome: 'delivered' }, 'retryable'], // status wins
    [{ outcome: 'delivered' }, 'delivered'],
    [{ outcome: 'permanent' }, 'permanent'],
    [{ outcome: 'retryable' }, 'retryable'],
    [{ outcome: 'timeout' }, 'uncertain'],
    [{ error: { code: 'ECONNREFUSED' } }, 'retryable'],
    [{ error: { code: 'ENOTFOUND' } }, 'retryable'],
    [{ error: { code: 'ETIMEDOUT' } }, 'uncertain'],
    [{ error: { code: 'ECONNRESET' } }, 'uncertain'],
    [{ error: new Error('socket hang up') }, 'uncertain'],
    [{ status_code: 0 }, 'uncertain'],
    [{}, 'uncertain'],
    [null, 'uncertain'],
  ]) assert.equal(classifyAttempt(result), expected, JSON.stringify(result));
});

test('backoff: exponential, jitter injection, cap, Retry-After floor', () => {
  const cfg = { max_attempts: 8, base_delay_ms: 1_000, max_delay_ms: 10_000 };
  assert.equal(computeBackoffMs(1, cfg, () => 0), 500);
  assert.equal(computeBackoffMs(1, cfg, () => 1), 1_000);
  assert.equal(computeBackoffMs(2, cfg, () => 1), 2_000);
  assert.equal(computeBackoffMs(3, cfg, () => 0.5), 3_000);
  assert.equal(computeBackoffMs(20, cfg, () => 1), 10_000); // capped
  assert.equal(computeBackoffMs(1, cfg), 750); // no injection: fixed 0.5
  assert.equal(computeBackoffMs(1, cfg, () => 99), 1_000); // clamped
  assert.equal(computeBackoffMs(1, cfg, () => { throw new Error('x'); }), 750);
  // Retry-After honoured above the cap; smaller one does not shorten.
  assert.equal(computeBackoffMs(1, cfg, () => 0, 30_000), 30_000);
  assert.equal(computeBackoffMs(3, cfg, () => 1, 10), 4_000);

  assert.equal(retryAfterMsOf({ retry_after_ms: 250 }, 0), 250);
  assert.equal(retryAfterMsOf({ retry_after_seconds: 2 }, 0), 2_000);
  assert.equal(retryAfterMsOf({ retry_after: 3 }, 0), 3_000);
  assert.equal(retryAfterMsOf({ retry_after: '4' }, 0), 4_000);
  assert.equal(retryAfterMsOf({ headers: { 'Retry-After': '5' } }, 0), 5_000);
  const date = new Date(60_000).toUTCString();
  assert.equal(retryAfterMsOf({ retry_after: date }, 10_000), 50_000);
  assert.equal(retryAfterMsOf({ retry_after: date }, 90_000), 0); // past
  assert.equal(retryAfterMsOf({ retry_after: 'junk' }, 0), null);
  assert.equal(retryAfterMsOf({}, 0), null);
});

test('recordAttempt: 429 honours Retry-After, then delivery unblocks channel', () => {
  let state = send(emptyOutboxState(), 'k1').state;
  state = send(state, 'k2').state;
  const begun = beginAttempt(state, 'k1', { now: 1_000 });
  assert.equal(begun.ok, true);
  assert.equal(begun.attempt, 1);
  assert.equal(begun.entry.status, 'in_flight');
  state = begun.state;
  assert.deepEqual(dueEntries(state, 999_999), []); // in_flight blocks k2
  assert.equal(beginAttempt(state, 'k1', { now: 1_000 }).reason,
    'already_in_flight');

  const limited = recordAttempt(state, 'k1', {
    now: 1_100, status_code: 429, headers: { 'retry-after': '30' },
  }, { random: () => 0 });
  assert.equal(limited.outcome, 'retryable');
  assert.equal(limited.entry.status, 'pending');
  assert.equal(limited.entry.next_attempt_at, 1_100 + 30_000);
  assert.equal(limited.entry.attempts.length, 1); // completes, not recounts
  assert.equal(limited.entry.attempts[0].delay_ms, 30_000);
  state = limited.state;
  assert.equal(beginAttempt(state, 'k1', { now: 2_000 }).reason, 'not_due');

  state = beginAttempt(state, 'k1', { now: 31_100 }).state;
  const done = recordAttempt(state, 'k1', { now: 31_200, status_code: 201 });
  assert.equal(done.entry.status, 'delivered');
  assert.equal(done.entry.delivered_at, 31_200);
  assert.equal(done.entry.attempts.length, 2);
  assert.equal(done.entry.last_error, null);
  assert.deepEqual(dueEntries(done.state, 31_200).map(e => e.idempotency_key),
    ['k2']);
  assert.equal(recordAttempt(done.state, 'k1',
    { now: 32_000, status_code: 200 }).reason, 'already_delivered');
});

test('recordAttempt without beginAttempt counts one attempt; permanent dies at once', () => {
  let state = send(emptyOutboxState({ max_attempts: 5 }), 'k1').state;
  const out = recordAttempt(state, 'k1',
    { now: 1_050, status_code: 403, error: 'forbidden: bad token' });
  assert.equal(out.outcome, 'permanent');
  assert.equal(out.entry.status, 'dead');
  assert.equal(out.entry.dead_reason, 'permanent_failure');
  assert.equal(out.entry.attempts.length, 1);
  assert.equal(out.entry.last_error, 'forbidden: bad token');
  state = out.state;
  assert.deepEqual(deadLetters(state).map(e => e.idempotency_key), ['k1']);
  assert.equal(deadLetters(state)[0].payload.text, 'hello k1'); // inspectable
  assert.equal(beginAttempt(state, 'k1', { now: 2_000 }).reason, 'already_dead');
  assert.equal(markDelivered(state, 'k1', { now: 2_000 }).reason, 'already_dead');
  assert.equal(recordAttempt(state, 'nope',
    { now: 2_000, status_code: 200 }).reason, 'not_found');
});

test('max attempts: retryable failures dead-letter, never lost', () => {
  let state = send(emptyOutboxState({
    max_attempts: 3, base_delay_ms: 100, max_delay_ms: 100,
  }), 'k1').state;
  let now = 1_000;
  for (let i = 1; i <= 3; i++) {
    const out = recordAttempt(state, 'k1',
      { now, status_code: 503 }, { random: () => 1 });
    state = out.state;
    if (i < 3) {
      assert.equal(out.entry.status, 'pending');
      now = out.entry.next_attempt_at;
    } else {
      assert.equal(out.entry.status, 'dead');
      assert.equal(out.entry.dead_reason, 'max_attempts_exceeded');
      assert.equal(out.entry.next_attempt_at, null);
    }
  }
  const dead = deadLetters(state);
  assert.equal(dead.length, 1);
  assert.equal(dead[0].attempts.length, 3);
  assert.deepEqual(dead[0].attempts.map(a => a.status_code), [503, 503, 503]);
  assert.deepEqual(dueEntries(state, now + 999_999), []);
  assert.deepEqual(outboxSummary(state, now), {
    total: 1, pending: 0, in_flight: 0, uncertain: 0,
    delivered: 0, dead: 1, due: 0, next_due_at: null,
  });
});

test('uncertain: timeout parks for duplicate-check, resolve settles both ways', () => {
  let state = send(emptyOutboxState(), 'k1').state;
  state = send(state, 'k2').state;
  state = beginAttempt(state, 'k1', { now: 1_000 }).state;
  // In-flight alone is already a recovery item (crash mid-send).
  let recovery = recoveryView(state, 4_000);
  assert.equal(recovery.length, 1);
  assert.equal(recovery[0].uncertain_reason, 'in_flight_no_result');
  assert.equal(recovery[0].needs_duplicate_check, true);
  assert.equal(recovery[0].uncertain_age_ms, 3_000);

  const timedOut = recordAttempt(state, 'k1',
    { now: 2_000, error: { code: 'ETIMEDOUT', message: 'no response' } });
  assert.equal(timedOut.outcome, 'uncertain');
  assert.equal(timedOut.entry.status, 'uncertain');
  state = timedOut.state;
  assert.deepEqual(dueEntries(state, 999_999), []); // never auto-resent, blocks k2
  assert.deepEqual(pendingEntries(state).map(e => e.idempotency_key), ['k2']);
  assert.equal(beginAttempt(state, 'k1', { now: 3_000 }).reason,
    'uncertain_needs_check');
  assert.equal(recordAttempt(state, 'k1',
    { now: 3_000, status_code: 200 }).reason, 'uncertain_needs_check');
  recovery = recoveryView(state, 5_000);
  assert.equal(recovery[0].uncertain_reason, 'attempt_outcome_unknown');
  assert.equal(recovery[0].uncertain_age_ms, 3_000);
  assert.equal(recovery[0].payload.text, 'hello k1');

  // Duplicate check says it did not land: due again immediately.
  const retry = resolveUncertain(state, 'k1',
    { now: 5_000, resolution: 'not_delivered' });
  assert.equal(retry.entry.status, 'pending');
  assert.equal(retry.entry.next_attempt_at, 5_000);
  assert.equal(retry.entry.attempts[0].outcome, 'resolved_not_delivered');
  assert.deepEqual(dueEntries(retry.state, 5_000).map(e => e.idempotency_key),
    ['k1']);
  assert.deepEqual(recoveryView(retry.state), []);
  assert.equal(resolveUncertain(retry.state, 'k1',
    { now: 5_100, resolution: 'delivered' }).reason, 'not_uncertain');
  assert.equal(resolveUncertain(state, 'k1',
    { now: 5_000, resolution: 'maybe' }).reason, 'invalid_resolution');

  // Or it did land: delivered, channel unblocks.
  const landed = resolveUncertain(state, 'k1',
    { now: 5_000, resolution: 'delivered' });
  assert.equal(landed.entry.status, 'delivered');
  assert.equal(landed.entry.attempts[0].outcome, 'resolved_delivered');
  assert.deepEqual(dueEntries(landed.state, 5_000).map(e => e.idempotency_key),
    ['k2']);
});

test('uncertain at max attempts: stays uncertain, dead-letters on not_delivered', () => {
  let state = send(emptyOutboxState({ max_attempts: 1 }), 'k1').state;
  state = recordAttempt(state, 'k1', { now: 1_100, outcome: 'unknown' }).state;
  assert.equal(getEntry(state, 'k1').status, 'uncertain'); // may have landed
  const out = resolveUncertain(state, 'k1',
    { now: 2_000, resolution: 'retry' });
  assert.equal(out.entry.status, 'dead');
  assert.equal(out.entry.dead_reason, 'max_attempts_exceeded');
  assert.equal(deadLetters(out.state).length, 1);
});

test('markDelivered: pending and uncertain, idempotent once delivered', () => {
  let state = send(emptyOutboxState(), 'k1').state;
  const marked = markDelivered(state, 'k1', { now: 1_500 });
  assert.equal(marked.entry.status, 'delivered');
  assert.equal(marked.entry.attempts.length, 0); // external confirmation
  const again = markDelivered(marked.state, 'k1', { now: 1_600 });
  assert.equal(again.ok, true);
  assert.equal(again.deduped, true);
  assert.equal(again.entry.delivered_at, 1_500);

  state = send(emptyOutboxState(), 'k9').state;
  state = recordAttempt(state, 'k9', { now: 1_100, outcome: 'timeout' }).state;
  const settled = markDelivered(state, 'k9', { now: 1_200 });
  assert.equal(settled.entry.status, 'delivered');
  assert.equal(settled.entry.attempts[0].outcome, 'resolved_delivered');
});

test('serialize/deserialize round-trips every status; garbage fails closed', () => {
  let state = emptyOutboxState({ max_attempts: 2, base_delay_ms: 100 });
  state = send(state, 'pending1').state;
  state = send(state, 'flight1', { channel: 'osdf-dev' }).state;
  state = send(state, 'uncertain1', { channel: 'busker-dev' }).state;
  state = send(state, 'delivered1', { channel: 'dm:peer' }).state;
  state = send(state, 'dead1', { channel: 'dm:other' }).state;
  state = beginAttempt(state, 'flight1', { now: 1_000 }).state;
  state = recordAttempt(state, 'uncertain1',
    { now: 1_100, outcome: 'timeout' }).state;
  state = recordAttempt(state, 'delivered1',
    { now: 1_100, status_code: 200 }).state;
  state = recordAttempt(state, 'dead1',
    { now: 1_100, status_code: 404 }).state;

  const json = serializeOutboxState(state);
  const back = deserializeOutboxState(json);
  assert.equal(back.ok, true);
  assert.deepEqual(back.state, JSON.parse(json));
  assert.deepEqual(recoveryView(back.state).map(e => e.idempotency_key),
    ['flight1', 'uncertain1']);
  assert.equal(serializeOutboxState(back.state), json); // stable

  for (const [input, reason] of [
    ['not json {', 'invalid_json'],
    ['42', 'invalid_type'],
    [null, 'invalid_type'],
    [{ version: 2, config: {}, next_seq: 1, entries: [] }, 'version_mismatch'],
    [{ version: 1 }, 'invalid_shape'],
    [{ version: 1, config: { max_attempts: 8, base_delay_ms: 1000, max_delay_ms: 60000 }, next_seq: 1, entries: [], extra: 1 }, 'invalid_shape'],
    // Duplicate idempotency key.
    [JSON.stringify({ ...JSON.parse(json), entries: [
      JSON.parse(json).entries[0], JSON.parse(json).entries[0]] }), 'invalid_shape'],
    // Status/field inconsistency: pending with no next_attempt_at.
    [(() => { const d = JSON.parse(json);
      d.entries[0].next_attempt_at = null; return JSON.stringify(d); })(),
    'invalid_shape'],
    // Non-canonical channel in stored state.
    [(() => { const d = JSON.parse(json);
      d.entries[0].channel = 'room'; return JSON.stringify(d); })(),
    'invalid_shape'],
  ]) {
    const out = deserializeOutboxState(input);
    assert.equal(out.ok, false, String(input).slice(0, 60));
    assert.equal(out.reason, reason, String(input).slice(0, 60));
    assert.deepEqual(out.state, emptyOutboxState()); // empty-with-error
  }
  assert.throws(() => serializeOutboxState({ junk: true }), TypeError);
  assert.throws(() => serializeOutboxState(null), TypeError);
});

test('immutability: frozen state/payload, returned entries are copies', () => {
  const frozen = Object.freeze(emptyOutboxState());
  const payload = Object.freeze({ text: 'hi', meta: Object.freeze({ a: 1 }) });
  const out = enqueue(frozen, {
    idempotency_key: 'k1', channel: 'chat', payload, now: 1,
  });
  assert.equal(out.ok, true);
  out.entry.payload.text = 'mutated copy';
  assert.equal(getEntry(out.state, 'k1').payload.text, 'hi');
  const due = dueEntries(out.state, 1);
  due[0].status = 'dead';
  assert.equal(getEntry(out.state, 'k1').status, 'pending');
  // Clock skew: a result timestamped before the attempt started clamps.
  const begun = beginAttempt(out.state, 'k1', { now: 5_000 }).state;
  const recorded = recordAttempt(begun, 'k1',
    { now: 4_000, status_code: 503 }, { random: () => 1 });
  assert.equal(recorded.entry.attempts[0].finished_at, 5_000);
  assert.equal(recorded.entry.next_attempt_at, 6_000);
});

test('summary counts and next_due_at follow channel heads', () => {
  let state = emptyOutboxState();
  state = send(state, 'a1').state;
  state = send(state, 'a2').state;
  state = send(state, 'b1', { channel: 'busker-dev', now: 5_000 }).state;
  assert.deepEqual(outboxSummary(state, 1_000), {
    total: 3, pending: 3, in_flight: 0, uncertain: 0, delivered: 0,
    dead: 0, due: 1, next_due_at: 1_000,
  });
  assert.equal(outboxSummary(null, 1_000).total, 0);
  assert.deepEqual(dueEntries(null, 1_000), []);
  assert.equal(getEntry(state, 'missing'), null);
});
