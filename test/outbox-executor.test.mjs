import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  beginAttempt, emptyOutboxState, enqueue as coreEnqueue, getEntry,
  recordAttempt, serializeOutboxState,
} from '../src/outbox.mjs';
import { serializeOutboxStore } from '../src/outbox-store.mjs';
import {
  createOutboxExecutor, normalizeDuplicateCheckResult,
} from '../src/outbox-executor.mjs';

// In-memory stored bytes + an event log, so persist/send/check ordering
// is asserted exactly. No network, no disk, injected clock.
function harness({ stored = null, sendImpl, checkImpl, startAt = 1_000,
  random = () => 0, basePath = '/data/outbox.json', allowBare } = {}) {
  const box = {
    contents: stored, events: [], saves: [], sends: [], checks: [],
    now: startAt, failNextSaves: 0,
  };
  const statuses = contents => JSON.parse(JSON.parse(contents).state)
    .entries.map(e => `${e.idempotency_key}:${e.status}`).join(',');
  const executor = createOutboxExecutor({
    load: async () => box.contents,
    save: async (contents, meta) => {
      if (box.failNextSaves > 0) {
        box.failNextSaves--;
        box.events.push('save:FAILED');
        throw new Error('disk full');
      }
      box.contents = contents;
      box.saves.push({ contents, meta });
      box.events.push(`save:g${meta.generation}:${statuses(contents)}`);
    },
    send: async entry => {
      box.sends.push(entry);
      box.events.push(`send:${entry.idempotency_key}#${entry.attempt}`);
      return sendImpl ? sendImpl(entry, box) : { status_code: 200 };
    },
    ...(checkImpl ? {
      checkDuplicate: async entry => {
        box.checks.push(entry);
        box.events.push(`check:${entry.idempotency_key}`);
        return checkImpl(entry, box);
      },
    } : {}),
    now: () => box.now,
    random,
    basePath,
    allowBare,
  });
  return { box, executor };
}

const enqueue = (executor, key, extra = {}) => executor.enqueue({
  idempotency_key: key, channel: 'chat',
  payload: { text: `hello ${key}` }, ...extra,
});

// Seed stored bytes from a core state built by hand (crash fixtures).
function seed(build, { generation = 4, config } = {}) {
  let state = emptyOutboxState(config);
  build({
    add: (key, extra = {}) => {
      state = coreEnqueue(state, {
        idempotency_key: key, channel: 'chat',
        payload: { text: `hello ${key}` }, now: 1_000, ...extra,
      }).state;
    },
    apply: fn => { state = fn(state); },
  });
  return serializeOutboxStore(state, { generation, saved_at: 1_000 });
}

test('construction: load/save/send are required functions', () => {
  assert.throws(() => createOutboxExecutor(), TypeError);
  assert.throws(() => createOutboxExecutor({
    load: async () => null, save: async () => {},
  }), TypeError);
  assert.throws(() => createOutboxExecutor({
    load: async () => null, save: async () => {}, send: async () => {},
    checkDuplicate: 'yes',
  }), TypeError);
});

test('happy path: persist in_flight before send, persist result after', async () => {
  const { box, executor } = harness();
  const loaded = await executor.load();
  assert.equal(loaded.ok, true);
  assert.equal(loaded.fresh, true);

  const queued = await enqueue(executor, 'k1');
  assert.equal(queued.ok, true);
  assert.equal(queued.generation, 0);

  const run = await executor.runOnce();
  assert.equal(run.ok, true);
  assert.deepEqual(run.results.map(r => [r.type, r.outcome]),
    [['send', 'delivered']]);
  // Exact ordering: enqueue save, in_flight save, send, delivered save.
  assert.deepEqual(box.events, [
    'save:g0:k1:pending',
    'save:g1:k1:in_flight',
    'send:k1#1',
    'save:g2:k1:delivered',
  ]);
  // Dual slots alternate by generation parity.
  assert.deepEqual(box.saves.map(s => s.meta.slot), ['a', 'b', 'a']);
  assert.equal(box.saves[1].meta.plan.path, '/data/outbox.json.b');
  assert.deepEqual(box.saves[1].meta.plan.steps.map(s => s.op),
    ['write_file', 'fsync_file', 'rename', 'fsync_dir']);
  assert.equal(box.sends[0].payload.text, 'hello k1');
  assert.equal(getEntry(executor.getState(), 'k1').status, 'delivered');
  assert.equal(executor.summary().delivered, 1);
  assert.equal(run.next_wakeup_at, null);

  const again = await executor.runOnce(); // nothing due, no resend
  assert.deepEqual(again.results, []);
  assert.equal(box.sends.length, 1);
});

test('enqueue: dedupe/conflict/invalid need no write; persist failure rolls back', async () => {
  const { box, executor } = harness();
  await enqueue(executor, 'k1');
  const dup = await enqueue(executor, 'k1');
  assert.equal(dup.ok, true);
  assert.equal(dup.deduped, true);
  const conflict = await executor.enqueue({
    idempotency_key: 'k1', channel: 'chat', payload: { text: 'other' },
  });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, 'idempotency_conflict');
  assert.equal((await executor.enqueue({ channel: 'chat' })).ok, false);
  assert.equal(box.saves.length, 1); // only the first enqueue wrote

  box.failNextSaves = 1;
  const failed = await enqueue(executor, 'k2');
  assert.equal(failed.ok, false);
  assert.equal(failed.reason, 'persist_failed');
  assert.equal(getEntry(executor.getState(), 'k2'), null); // rolled back
  assert.equal((await enqueue(executor, 'k2')).ok, true); // retry works
});

test('429 honours Retry-After: no immediate resend, channel blocked, then sends', async () => {
  let calls = 0;
  const { box, executor } = harness({
    sendImpl: () => (++calls === 1
      ? { status_code: 429, headers: { 'retry-after': '30' } }
      : { status_code: 200 }),
  });
  await enqueue(executor, 'k1');
  await enqueue(executor, 'k2');
  const run = await executor.runOnce();
  assert.equal(run.results[0].outcome, 'retryable');
  assert.equal(run.results[0].next_attempt_at, 31_000);
  assert.equal(box.sends.length, 1); // k2 FIFO-blocked behind backing-off k1
  assert.deepEqual(run.waits.map(w => w.idempotency_key), ['k1']);
  assert.deepEqual(run.blocked.map(b => b.idempotency_key), ['k2']);
  assert.equal(run.next_wakeup_at, 31_000);

  box.now = 30_999;
  assert.deepEqual((await executor.runOnce()).results, []);
  assert.equal(box.sends.length, 1); // backoff respected to the ms

  box.now = 31_000;
  const retry = await executor.runOnce();
  assert.deepEqual(retry.results.map(r => r.idempotency_key), ['k1', 'k2']);
  assert.equal(executor.summary().delivered, 2);
});

test('5xx backs off exponentially; permanent 4xx dead-letters and unblocks', async () => {
  const { box, executor } = harness({
    sendImpl: entry => (entry.idempotency_key === 'a1'
      ? { status_code: 503 }
      : entry.idempotency_key === 'b1'
        ? { status_code: 400, error: 'bad request' }
        : { status_code: 200 }),
  });
  await enqueue(executor, 'a1');
  await enqueue(executor, 'b1', { channel: 'busker-dev' });
  await enqueue(executor, 'b2', { channel: 'busker-dev' });
  const run = await executor.runOnce();
  const byKey = Object.fromEntries(
    run.results.map(r => [r.idempotency_key, r]));
  assert.equal(byKey.a1.outcome, 'retryable');
  assert.equal(byKey.a1.next_attempt_at, 1_500); // base 1000, jitter 0 => 500
  assert.equal(byKey.b1.outcome, 'permanent');
  assert.equal(byKey.b1.status, 'dead');
  assert.equal(byKey.b1.dead_reason, 'permanent_failure');
  assert.equal(byKey.b2.outcome, 'delivered'); // dead head unblocks b2 same run
  const dead = getEntry(executor.getState(), 'b1');
  assert.equal(dead.payload.text, 'hello b1'); // retained, inspectable
  assert.equal(dead.last_error, 'bad request');
  assert.equal(box.sends.filter(s => s.idempotency_key === 'b1').length, 1);
});

test('uncertain send: duplicate-check found marks delivered, never resends', async () => {
  const { box, executor } = harness({
    sendImpl: entry => {
      if (entry.idempotency_key !== 'k1') return { status_code: 200 };
      throw Object.assign(new Error('no response'), { code: 'ETIMEDOUT' });
    },
    checkImpl: () => 'found',
  });
  await enqueue(executor, 'k1');
  await enqueue(executor, 'k2');
  const first = await executor.runOnce();
  assert.equal(first.results[0].outcome, 'uncertain');
  assert.equal(getEntry(executor.getState(), 'k1').status, 'uncertain');
  assert.equal(box.sends.length, 1); // k2 blocked, k1 not retried in-run
  assert.equal(box.checks.length, 0); // check happens on a later tick

  box.now = 999_999; // age alone never makes it sendable
  const second = await executor.runOnce();
  assert.deepEqual(second.results.map(r => [r.type, r.outcome]),
    [['duplicate_check', 'resolved_delivered'], ['send', 'delivered']]);
  assert.equal(box.sends.filter(s => s.idempotency_key === 'k1').length, 1);
  assert.equal(getEntry(executor.getState(), 'k1').status, 'delivered');
  assert.equal(getEntry(executor.getState(), 'k1')
    .attempts[0].outcome, 'resolved_delivered');
});

test('uncertain check not_found: resolves first, only then resends', async () => {
  let calls = 0;
  const { box, executor } = harness({
    sendImpl: () => (++calls === 1
      ? { outcome: 'timeout' } : { status_code: 200 }),
    checkImpl: () => ({ outcome: 'not_found' }),
  });
  await enqueue(executor, 'k1');
  await executor.runOnce();
  assert.equal(getEntry(executor.getState(), 'k1').status, 'uncertain');
  box.now = 5_000;
  const run = await executor.runOnce();
  assert.deepEqual(run.results.map(r => [r.type, r.outcome]),
    [['duplicate_check', 'resolved_not_delivered'], ['send', 'delivered']]);
  // The check (and its persist) strictly precede the resend.
  const checkAt = box.events.indexOf('check:k1');
  const resendAt = box.events.indexOf('send:k1#2');
  assert.ok(checkAt !== -1 && resendAt > checkAt);
  assert.ok(box.events[checkAt + 1].endsWith('k1:pending'));
  assert.equal(getEntry(executor.getState(), 'k1').attempts.length, 2);
});

test('uncertain at max attempts: not_found dead-letters, no resend', async () => {
  const stored = seed(({ add, apply }) => {
    add('k1');
    apply(s => recordAttempt(s, 'k1', { now: 1_100, outcome: 'timeout' }).state);
  }, { config: { max_attempts: 1 } });
  const { box, executor } = harness({ stored, checkImpl: () => 'not_found' });
  const run = await executor.runOnce();
  assert.equal(run.results[0].outcome, 'resolved_not_delivered');
  assert.equal(run.results[0].status, 'dead');
  assert.equal(box.sends.length, 0);
  assert.equal(getEntry(executor.getState(), 'k1').dead_reason,
    'max_attempts_exceeded');
});

test('check uncertain / throwing / unavailable: untouched, blocked, no resend', async () => {
  const stored = () => seed(({ add, apply }) => {
    add('k1'); add('k2');
    apply(s => recordAttempt(s, 'k1', { now: 1_100, outcome: 'timeout' }).state);
  });
  for (const [label, checkImpl, outcome] of [
    ['uncertain answer', () => 'unknown', 'check_uncertain'],
    ['throwing check', () => { throw new Error('relay down'); }, 'check_uncertain'],
    ['no checker injected', undefined, 'check_unavailable'],
  ]) {
    const { box, executor } = harness({ stored: stored(), checkImpl });
    const run = await executor.runOnce();
    assert.equal(run.ok, true, label);
    assert.deepEqual(run.results.map(r => r.outcome), [outcome], label);
    assert.equal(box.sends.length, 0, label); // k1 never resent, k2 blocked
    assert.equal(box.saves.length, 0, label); // nothing changed, nothing saved
    assert.equal(getEntry(executor.getState(), 'k1').status, 'uncertain', label);
    assert.deepEqual(run.blocked.map(b => b.idempotency_key), ['k2'], label);
  }
});

test('crash recovery: in_flight is checked, recover() never sends', async () => {
  const stored = () => seed(({ add, apply }) => {
    add('k1'); add('k2'); add('b1', { channel: 'busker-dev' });
    apply(s => beginAttempt(s, 'k1', { now: 1_000 }).state); // crash mid-send
  });
  // Found: delivered without resend; recover does not send due b1/k2.
  let { box, executor } = harness({ stored: stored(), checkImpl: () => 'found' });
  let run = await executor.recover();
  assert.deepEqual(run.results.map(r => r.outcome), ['resolved_delivered']);
  assert.equal(box.sends.length, 0);
  assert.equal(getEntry(executor.getState(), 'k1').status, 'delivered');
  run = await executor.runOnce();
  assert.deepEqual(run.results.map(r => r.idempotency_key), ['k2', 'b1']);

  // Not found: back to pending via recover, sent only by runOnce.
  ({ box, executor } = harness({
    stored: stored(), checkImpl: () => ({ found: false }),
  }));
  run = await executor.recover();
  assert.deepEqual(run.results.map(r => r.outcome), ['resolved_not_delivered']);
  assert.equal(box.sends.length, 0);
  assert.equal(getEntry(executor.getState(), 'k1').status, 'pending');
  run = await executor.runOnce();
  assert.equal(run.results[0].idempotency_key, 'k1');
  assert.equal(getEntry(executor.getState(), 'k1').status, 'delivered');
});

test('corrupt stored state fails closed: no save, no send, do_not_overwrite', async () => {
  const good = seed(({ add }) => { add('k1'); });
  const tampered = (() => {
    const data = JSON.parse(good);
    data.state = data.state.replace('k1', 'zz'); // checksum now wrong
    return JSON.stringify(data);
  })();
  for (const [label, stored] of [
    ['tampered envelope', tampered],
    ['torn write', good.slice(0, 40)],
    ['all slots corrupt', { a: 'junk', b: tampered }],
    ['generation conflict', {
      a: seed(({ add }) => { add('one'); }, { generation: 9 }),
      b: seed(({ add }) => { add('two'); }, { generation: 9 }),
    }],
  ]) {
    const { box, executor } = harness({ stored, checkImpl: () => 'found' });
    const loaded = await executor.load();
    assert.equal(loaded.ok, false, label);
    assert.equal(loaded.do_not_overwrite, true, label);
    assert.equal((await enqueue(executor, 'new')).ok, false, label);
    assert.equal((await executor.runOnce()).ok, false, label);
    assert.equal((await executor.prune({ delivered_before: 9e9 })).ok, false, label);
    assert.equal(box.saves.length, 0, label); // stored bytes untouched
    assert.equal(box.sends.length, 0, label);
    assert.equal(executor.getState(), null, label);
    assert.equal(executor.status().do_not_overwrite, true, label);
  }
  // load() itself throwing: unknown bytes, same fail-closed posture.
  const executor = createOutboxExecutor({
    load: async () => { throw new Error('io error'); },
    save: async () => { throw new Error('must not be called'); },
    send: async () => { throw new Error('must not be called'); },
  });
  const loaded = await executor.load();
  assert.equal(loaded.reason, 'load_failed');
  assert.equal(loaded.do_not_overwrite, true);
  assert.equal((await executor.runOnce()).ok, false);
});

test('degraded dual slot: corrupt newer slot falls back to valid older', async () => {
  const older = seed(({ add }) => { add('k1'); }, { generation: 4 });
  const { box, executor } = harness({
    stored: { a: older, b: older.slice(0, 30) },
  });
  const loaded = await executor.load();
  assert.equal(loaded.ok, true);
  assert.equal(loaded.degraded, true);
  assert.equal(loaded.generation, 4);
  const run = await executor.runOnce();
  assert.equal(run.ok, true);
  assert.equal(getEntry(executor.getState(), 'k1').status, 'delivered');
  assert.deepEqual(box.saves.map(s => s.meta.generation), [5, 6]);
});

test('bare legacy state only with allowBare, upgraded to envelope on save', async () => {
  let state = emptyOutboxState();
  state = coreEnqueue(state, {
    idempotency_key: 'k1', channel: 'chat', payload: { text: 'hi' }, now: 1_000,
  }).state;
  const bare = serializeOutboxState(state);

  let { box, executor } = harness({ stored: bare });
  assert.equal((await executor.load()).ok, false); // no silent migration
  assert.equal(box.saves.length, 0);

  ({ box, executor } = harness({ stored: bare, allowBare: true }));
  assert.equal((await executor.load()).ok, true);
  await executor.runOnce();
  assert.equal(JSON.parse(box.contents).format, 'agent-room-outbox-store');
  assert.equal(getEntry(executor.getState(), 'k1').status, 'delivered');
});

test('FIFO: delivered head unblocks next in same run, in order', async () => {
  const { box, executor } = harness();
  await enqueue(executor, 'a1');
  await enqueue(executor, 'a2');
  await enqueue(executor, 'a3');
  await enqueue(executor, 'b1', { channel: 'busker-dev' });
  const run = await executor.runOnce({ limit: 2 });
  assert.deepEqual(run.results.map(r => r.idempotency_key), ['a1', 'a2']);
  const rest = await executor.runOnce();
  assert.deepEqual(rest.results.map(r => r.idempotency_key), ['a3', 'b1']);
  assert.deepEqual(box.sends.map(s => s.idempotency_key),
    ['a1', 'a2', 'a3', 'b1']);
});

test('persist failure before send: nothing sent, entry stays pending', async () => {
  const { box, executor } = harness();
  await enqueue(executor, 'k1');
  box.failNextSaves = 1; // the in_flight save
  const run = await executor.runOnce();
  assert.equal(run.ok, false);
  assert.equal(run.reason, 'persist_failed');
  assert.equal(box.sends.length, 0);
  assert.equal(getEntry(executor.getState(), 'k1').status, 'pending');
  assert.equal(getEntry(executor.getState(), 'k1').attempts.length, 0);
  const retry = await executor.runOnce(); // disk back: sends normally
  assert.equal(retry.ok, true);
  assert.equal(getEntry(executor.getState(), 'k1').status, 'delivered');
});

test('persist failure after send: stays in_flight, checked not resent', async () => {
  // failNextSaves hits the very next save, so arm it from inside send:
  // the in_flight save lands, the delivered-result save fails.
  const { box: box2, executor: ex2 } = harness({
    sendImpl: (entry, b) => { b.failNextSaves = 1; return { status_code: 200 }; },
    checkImpl: () => 'found',
  });
  await enqueue(ex2, 'k1');
  const run = await ex2.runOnce();
  assert.equal(run.ok, false);
  assert.equal(run.results[0].outcome, 'persist_failed');
  assert.equal(run.results[0].recorded_outcome, 'delivered'); // not trusted
  assert.equal(getEntry(ex2.getState(), 'k1').status, 'in_flight');
  assert.equal(JSON.parse(JSON.parse(box2.contents).state)
    .entries[0].status, 'in_flight'); // disk agrees
  const next = await ex2.runOnce();
  assert.deepEqual(next.results.map(r => r.outcome), ['resolved_delivered']);
  assert.equal(box2.sends.length, 1); // duplicate check, not a resend
});

test('send result classification: no result is uncertain, refused is retryable', async () => {
  let { executor } = harness({ sendImpl: () => null });
  await enqueue(executor, 'k1');
  let run = await executor.runOnce();
  assert.equal(run.results[0].outcome, 'uncertain');
  assert.equal(getEntry(executor.getState(), 'k1').status, 'uncertain');

  ({ executor } = harness({
    sendImpl: () => { throw Object.assign(
      new Error('connect refused'), { code: 'ECONNREFUSED' }); },
  }));
  await enqueue(executor, 'k1');
  run = await executor.runOnce();
  assert.equal(run.results[0].outcome, 'retryable');
  assert.equal(getEntry(executor.getState(), 'k1').status, 'pending');
  assert.equal(getEntry(executor.getState(), 'k1').next_attempt_at, 1_500);
});

test('pruning: delivered past cutoff only; dead/uncertain evidence retained', async () => {
  const stored = seed(({ add, apply }) => {
    add('old-delivered', { channel: 'dm:a' });
    add('new-delivered', { channel: 'dm:b' });
    add('old-dead', { channel: 'dm:c' });
    add('old-uncertain', { channel: 'dm:d' });
    add('pending', { channel: 'dm:e' });
    apply(s => recordAttempt(s, 'old-delivered',
      { now: 1_100, status_code: 200 }).state);
    apply(s => recordAttempt(s, 'new-delivered',
      { now: 90_000, status_code: 200 }).state);
    apply(s => recordAttempt(s, 'old-dead',
      { now: 1_100, status_code: 404 }).state);
    apply(s => recordAttempt(s, 'old-uncertain',
      { now: 1_100, outcome: 'timeout' }).state);
  });
  const { box, executor } = harness({ stored, startAt: 100_000 });

  // No explicit cutoff: refuse, write nothing.
  assert.equal((await executor.prune({})).reason, 'prune_cutoff_required');
  assert.equal(box.saves.length, 0);

  // Delivered retention 50s at t=100s: only old-delivered goes.
  // include_dead without a dead cutoff still retains the dead letter.
  const pruned = await executor.prune({
    delivered_retention_ms: 50_000, include_dead: true,
  });
  assert.equal(pruned.ok, true);
  assert.deepEqual(pruned.pruned.map(p => p.idempotency_key), ['old-delivered']);
  assert.equal(pruned.retained_dead, 1);
  assert.deepEqual(executor.getState().entries.map(e => e.idempotency_key),
    ['new-delivered', 'old-dead', 'old-uncertain', 'pending']);
  assert.equal(executor.getState().next_seq, 6); // seq space preserved

  // Dead goes only with include_dead AND its own cutoff, and is listed.
  const prunedDead = await executor.prune({
    include_dead: true, dead_before: 50_000,
  });
  assert.deepEqual(prunedDead.pruned.map(p => [p.idempotency_key, p.dead_reason]),
    [['old-dead', 'permanent_failure']]);
  assert.deepEqual(executor.getState().entries.map(e => e.idempotency_key),
    ['new-delivered', 'old-uncertain', 'pending']); // uncertain never pruned

  // A failed prune write drops nothing.
  box.failNextSaves = 1;
  const failed = await executor.prune({ delivered_before: 999_999 });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.pruned, []);
  assert.ok(getEntry(executor.getState(), 'new-delivered'));
});

test('concurrent operations serialize: generations never collide', async () => {
  const { box, executor } = harness();
  const [r1, r2, r3] = await Promise.all([
    enqueue(executor, 'k1'), enqueue(executor, 'k2'),
    enqueue(executor, 'k3', { channel: 'busker-dev' }),
  ]);
  assert.deepEqual([r1.generation, r2.generation, r3.generation], [0, 1, 2]);
  assert.equal(executor.getState().entries.length, 3);
  const [run] = await Promise.all([executor.runOnce(), executor.runOnce()]);
  assert.equal(run.ok, true);
  assert.equal(executor.summary().delivered, 3);
  assert.equal(box.sends.length, 3); // second run found nothing due
  const generations = box.saves.map(s => s.meta.generation);
  assert.deepEqual(generations, [...generations].sort((a, b) => a - b));
  assert.equal(new Set(generations).size, generations.length);
});

test('normalizeDuplicateCheckResult: aliases, objects, junk fails safe', () => {
  for (const [input, expected] of [
    ['found', 'found'], ['delivered', 'found'], ['exists', 'found'],
    ['not_found', 'not_found'], ['not-delivered', 'not_found'],
    ['missing', 'not_found'], [{ found: true }, 'found'],
    [{ found: false }, 'not_found'], [{ outcome: 'found' }, 'found'],
    ['uncertain', 'uncertain'], ['unknown', 'uncertain'],
    [null, 'uncertain'], [undefined, 'uncertain'], [42, 'uncertain'],
    [{}, 'uncertain'], ['maybe?', 'uncertain'],
  ]) assert.equal(normalizeDuplicateCheckResult(input), expected,
    JSON.stringify(input));
});
