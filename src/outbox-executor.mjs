// Outbox I/O executor for Agent Room sends (zero dependencies).
//
// The layer that actually *does* things, over the two pure cores:
// src/outbox.mjs decides state transitions, src/outbox-store.mjs
// decides stored bytes / write plans / tick actions. This module owns
// the ordering of injected I/O around those decisions:
//
//   load bytes -> verify (fail closed) -> tick plan -> for each action:
//     send:            persist beginAttempt state, THEN send, then
//                      persist recordAttempt state
//     duplicate_check: check by idempotency key, persist the
//                      resolveUncertain state; never a blind resend
//
// All I/O is injected, so the whole executor is testable offline:
//   createOutboxExecutor({
//     load,            // async () => stored bytes (see below)
//     save,            // async (contents, meta) => void; throw or
//                      //   return false to signal a failed write
//     send,            // async (entry) => result for recordAttempt
//                      //   ({ status_code, outcome, error,
//                      //      retry_after..., headers }); throwing is
//                      //   classified by outbox.mjs (refused/DNS
//                      //   retryable, timeout/reset/unknown uncertain)
//     checkDuplicate,  // optional async (entry) => 'found' |
//                      //   'not_found' | 'uncertain' (aliases and
//                      //   { outcome } / { found } objects accepted;
//                      //   a throw counts as 'uncertain')
//     now,             // () => ms; defaults to Date.now
//     random,          // () => [0,1) for backoff jitter (optional)
//     basePath,        // optional; when set, save's meta.plan is the
//                      //   dual-slot atomic write plan for this
//                      //   generation and meta.slot its slot
//     allowBare,       // accept a bare outbox.mjs serialization on load
//   })
//
// load() may return:
//   null / undefined / ''      fresh install, empty outbox
//   string                     one stored envelope (deserializeOutboxStore)
//   { a, b } or [{slot,contents}]  dual slots (chooseNewestValidSlot;
//                              a corrupt sibling beside a valid slot is
//                              degraded-but-usable, reported on load)
// Anything corrupt/tampered, or load() itself throwing, poisons the
// executor: do_not_overwrite stays true, save/send are never called,
// and every mutating method refuses. Stored bytes are evidence; this
// layer never replaces them with an empty state.
//
// Persist-before/after rules (the crash contract):
// - A send is attempted only after the in_flight state is durably
//   saved. If that save fails, nothing is sent.
// - In-memory state advances only after its save succeeds. If the
//   save after a send fails, the entry stays in_flight (exactly what
//   is on disk), so the next run duplicate-checks it instead of
//   trusting an unsaved result or blindly resending.
// - Generations increase by 1 per successful save, alternating dual
//   slots when basePath is set, so the previous generation survives
//   as fallback while the new one lands.
//
// Uncertain outcomes (timeout/reset/unknown, or an in_flight entry
// recovered after a crash) are NEVER resent by this layer. They are
// duplicate-checked first: 'found' marks delivered without a resend,
// 'not_found' resolves to pending (or dead at max attempts) and only
// then may be sent, and an uncertain/failed/absent check leaves the
// entry untouched, blocking its channel, for a later run.
//
// Methods (all async except the inspectors; operations are serialized
// internally so enqueue/runOnce/prune cannot interleave):
//   load()            verify + adopt stored state (auto-run on first use)
//   enqueue(input)    core enqueue + persist (dedupes need no write)
//   runOnce(opts?)    one bounded tick loop: duplicate checks and due
//                     FIFO-head sends, { limit = 100, channel }
//   recover(opts?)    duplicate checks only, no sends (crash recovery)
//   prune(opts)       drop old terminal entries (see below)
//   getState()        canonical state clone, or null if not loaded/poisoned
//   summary()         outboxSummary at the injected clock, or null
//   status()          { loaded, ok, reason, do_not_overwrite, generation,
//                       degraded, fresh }
//
// Pruning is explicit and conservative: delivered entries go only past
// a caller-supplied cutoff (delivered_before or delivered_retention_ms)
// because pruning a delivered entry also drops its idempotency-key
// dedupe. Dead letters are retained unless include_dead is true AND a
// dead cutoff is supplied — dead-letter evidence is never dropped
// silently; the result lists every pruned key. Pending/in_flight/
// uncertain entries are never pruned, at any age.

import {
  beginAttempt, enqueue as coreEnqueue, outboxSummary, recordAttempt,
  resolveUncertain,
} from './outbox.mjs';
import {
  canonicalOutboxState, chooseNewestValidSlot, deserializeOutboxStore,
  planDualSlotWrite, serializeOutboxStore, tickOutboxStore,
} from './outbox-store.mjs';

const isPlain = v => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const isTime = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const cloneJson = v => JSON.parse(JSON.stringify(v));

// Normalize a duplicate-check answer to 'found' | 'not_found' |
// 'uncertain'. Anything unrecognised is 'uncertain' — fail safe toward
// not resending, never toward assuming either way.
export function normalizeDuplicateCheckResult(result) {
  try {
    let value = result;
    if (isPlain(result)) {
      if (typeof result.found === 'boolean')
        return result.found ? 'found' : 'not_found';
      value = result.outcome ?? result.status ?? result.result;
    }
    if (typeof value !== 'string') return 'uncertain';
    const key = value.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (['found', 'delivered', 'exists', 'present', 'duplicate'].includes(key))
      return 'found';
    if (['not_found', 'not_delivered', 'missing', 'absent', 'none'].includes(key))
      return 'not_found';
    return 'uncertain'; // 'uncertain', 'unknown', anything else
  } catch { return 'uncertain'; }
}

// Pick only the fields recordAttempt/classifyAttempt understand out of
// a send result, so a hostile or sloppy result object cannot smuggle
// extra state in. A non-object result is an explicit uncertain: a send
// that returned nothing proves nothing.
function cleanSendResult(result, now) {
  if (!isPlain(result))
    return { now, outcome: 'uncertain', error: 'send_returned_no_result' };
  const clean = { now };
  for (const field of [
    'status_code', 'statusCode', 'status', 'outcome', 'error',
    'error_code', 'retry_after_ms', 'retryAfterMs', 'retry_after_seconds',
    'retryAfterSeconds', 'retry_after', 'retryAfter', 'headers',
  ]) {
    try {
      if (result[field] !== undefined) clean[field] = result[field];
    } catch { /* hostile getter: field omitted, classification fails safe */ }
  }
  return clean;
}

export function createOutboxExecutor(deps = {}) {
  if (!isPlain(deps)) throw new TypeError('executor deps must be an object');
  const { load, save, send, checkDuplicate, random } = deps;
  for (const [name, fn] of [['load', load], ['save', save], ['send', send]])
    if (typeof fn !== 'function')
      throw new TypeError(`executor dep ${name} must be a function`);
  if (checkDuplicate !== undefined && typeof checkDuplicate !== 'function')
    throw new TypeError('executor dep checkDuplicate must be a function');
  const clock = deps.now === undefined ? Date.now : deps.now;
  if (typeof clock !== 'function')
    throw new TypeError('executor dep now must be a function');
  if (random !== undefined && typeof random !== 'function')
    throw new TypeError('executor dep random must be a function');
  const basePath = typeof deps.basePath === 'string' && deps.basePath
    ? deps.basePath : null;
  const allowBare = deps.allowBare === true;

  // Committed state: only ever replaced after its save succeeds (or by
  // a verified load). `generation` is the last persisted generation;
  // the next save uses generation + 1 (fresh installs start at -1 so
  // their first save is generation 0, slot a).
  let state = null;
  let generation = -1;
  let loadStatus = null; // { ok, reason, do_not_overwrite, degraded, fresh }

  // Serialize all operations: one executor owns one stored outbox, and
  // interleaved enqueue/runOnce would break persist ordering.
  let queue = Promise.resolve();
  const serialized = fn => {
    const run = queue.then(fn, fn);
    queue = run.then(() => {}, () => {});
    return run;
  };

  const nowMs = () => {
    try {
      const value = clock();
      return isTime(value) ? value : null;
    } catch { return null; }
  };

  async function doLoad() {
    if (loadStatus) return loadStatus;
    let stored;
    try {
      stored = await load();
    } catch (error) {
      // Unknown stored bytes: do not overwrite what we could not read.
      loadStatus = {
        ok: false, reason: 'load_failed', do_not_overwrite: true,
        degraded: false, fresh: false,
        error: String(error?.message ?? error).slice(0, 500),
      };
      return loadStatus;
    }
    let out;
    if (stored === null || stored === undefined || stored === '') {
      out = chooseNewestValidSlot({ a: null, b: null });
    } else if (typeof stored === 'string') {
      out = deserializeOutboxStore(stored, { allow_bare: allowBare });
    } else if (Array.isArray(stored) || isPlain(stored)) {
      out = chooseNewestValidSlot(stored, { allow_bare: allowBare });
    } else {
      out = { ok: false, reason: 'invalid_type', do_not_overwrite: true };
    }
    if (!out.ok) {
      loadStatus = {
        ok: false, reason: out.reason ?? 'invalid_store',
        do_not_overwrite: true, degraded: out.degraded ?? false,
        fresh: false, slots: out.slots ?? null,
      };
      return loadStatus;
    }
    state = out.state;
    generation = out.fresh ? -1 : out.meta.generation;
    loadStatus = {
      ok: true, reason: null, do_not_overwrite: false,
      degraded: out.degraded ?? false, fresh: out.fresh ?? false,
      recovered_from: out.recovered_from ?? null,
      slot: out.slot ?? null, slots: out.slots ?? null,
    };
    return loadStatus;
  }

  // Persist `nextState` as the next generation; commit in memory only
  // on success. Returns { ok, generation } or { ok:false, reason }.
  async function persist(nextState) {
    const canonical = canonicalOutboxState(nextState);
    if (!canonical) return { ok: false, reason: 'invalid_state' };
    const savedAt = nowMs();
    if (savedAt === null) return { ok: false, reason: 'invalid_now' };
    const nextGeneration = generation + 1;
    let contents;
    try {
      contents = serializeOutboxStore(canonical, {
        generation: nextGeneration, saved_at: savedAt,
      });
    } catch { return { ok: false, reason: 'invalid_state' }; }
    const plan = basePath
      ? planDualSlotWrite(basePath, contents, nextGeneration) : null;
    if (basePath && !plan) return { ok: false, reason: 'invalid_base_path' };
    try {
      const written = await save(contents, {
        generation: nextGeneration, saved_at: savedAt,
        slot: plan?.slot ?? null, plan,
      });
      if (written === false) throw new Error('save returned false');
    } catch (error) {
      return {
        ok: false, reason: 'persist_failed',
        error: String(error?.message ?? error).slice(0, 500),
      };
    }
    state = canonical;
    generation = nextGeneration;
    return { ok: true, generation };
  }

  const poisoned = () => ({
    ok: false, reason: loadStatus?.reason ?? 'not_loaded',
    do_not_overwrite: true,
  });

  async function doEnqueue(input) {
    const loaded = await doLoad();
    if (!loaded.ok) return { ...poisoned(), entry: null, deduped: false };
    const withNow = isPlain(input) && input.now === undefined
      ? { ...input, now: nowMs() } : input;
    const out = coreEnqueue(state, withNow);
    if (!out.ok)
      return { ok: false, reason: out.reason, entry: out.entry, deduped: false };
    if (out.deduped)
      return { ok: true, reason: null, entry: out.entry, deduped: true };
    const saved = await persist(out.state);
    if (!saved.ok)
      return { ...saved, entry: null, deduped: false }; // rolled back
    return {
      ok: true, reason: null, entry: out.entry, deduped: false,
      generation: saved.generation,
    };
  }

  // One duplicate check. Resolves + persists on a definitive answer;
  // an uncertain/failed/absent check changes and persists nothing.
  async function doDuplicateCheck(action) {
    const entry = state.entries.find(
      e => e.idempotency_key === action.idempotency_key);
    const base = {
      type: 'duplicate_check', idempotency_key: action.idempotency_key,
      channel: action.channel, seq: action.seq,
    };
    if (!checkDuplicate)
      return { ...base, outcome: 'check_unavailable', auto_resend: false };
    let answer;
    try {
      answer = normalizeDuplicateCheckResult(await checkDuplicate(cloneJson(entry)));
    } catch {
      answer = 'uncertain'; // a failed check proves nothing either way
    }
    if (answer === 'uncertain')
      return { ...base, outcome: 'check_uncertain', auto_resend: false };
    const at = nowMs();
    if (at === null) return { ...base, outcome: 'invalid_now', fatal: true };
    const resolved = resolveUncertain(state, action.idempotency_key, {
      now: at,
      resolution: answer === 'found' ? 'delivered' : 'not_delivered',
    });
    if (!resolved.ok)
      return { ...base, outcome: resolved.reason, fatal: true };
    const saved = await persist(resolved.state);
    if (!saved.ok)
      return { ...base, outcome: saved.reason, fatal: true, error: saved.error };
    return {
      ...base,
      outcome: answer === 'found' ? 'resolved_delivered' : 'resolved_not_delivered',
      status: resolved.entry.status, generation: saved.generation,
    };
  }

  // One send: persist in_flight, send, persist the recorded result.
  async function doSend(action) {
    const base = {
      type: 'send', idempotency_key: action.idempotency_key,
      channel: action.channel, seq: action.seq, attempt: action.attempt,
    };
    const begunAt = nowMs();
    if (begunAt === null) return { ...base, outcome: 'invalid_now', fatal: true };
    const begun = beginAttempt(state, action.idempotency_key, { now: begunAt });
    if (!begun.ok) return { ...base, outcome: begun.reason, fatal: true };
    const savedBegin = await persist(begun.state);
    if (!savedBegin.ok) // never send what we could not record attempting
      return { ...base, outcome: savedBegin.reason, fatal: true, error: savedBegin.error };

    let result;
    try {
      result = await send({
        idempotency_key: begun.entry.idempotency_key,
        channel: begun.entry.channel,
        payload: cloneJson(begun.entry.payload),
        seq: begun.entry.seq,
        attempt: begun.attempt,
        enqueued_at: begun.entry.enqueued_at,
      });
    } catch (error) {
      result = { error }; // classified by outbox.mjs, fail-safe
    }
    const finishedAt = nowMs();
    if (finishedAt === null)
      return { ...base, outcome: 'invalid_now', fatal: true, sent: true };
    const recorded = recordAttempt(
      state, action.idempotency_key, cleanSendResult(result, finishedAt),
      { random });
    if (!recorded.ok)
      return { ...base, outcome: recorded.reason, fatal: true, sent: true };
    const savedResult = await persist(recorded.state);
    if (!savedResult.ok) {
      // Disk still says in_flight; in-memory state was not advanced,
      // so the next run duplicate-checks instead of trusting this.
      return {
        ...base, outcome: savedResult.reason, fatal: true, sent: true,
        recorded_outcome: recorded.outcome, error: savedResult.error,
      };
    }
    return {
      ...base, outcome: recorded.outcome, status: recorded.entry.status,
      next_attempt_at: recorded.entry.next_attempt_at,
      dead_reason: recorded.entry.dead_reason,
      generation: savedResult.generation,
    };
  }

  async function doRun(opts, { checksOnly }) {
    const loaded = await doLoad();
    const report = {
      ok: false, reason: null, results: [], waits: [], blocked: [],
      next_wakeup_at: null, summary: null, do_not_overwrite: false,
    };
    if (!loaded.ok) return { ...report, ...poisoned() };
    const limitRaw = isPlain(opts) ? opts.limit : undefined;
    const limit = Number.isFinite(limitRaw)
      ? Math.min(10_000, Math.max(0, Math.floor(limitRaw))) : 100;
    const channel = isPlain(opts) ? opts.channel : undefined;

    // Keys sent or checked-and-left-uncertain in this run are not
    // reprocessed until the next run: an uncertain send outcome gets
    // its duplicate check on a later tick, never an immediate resend
    // loop, and a backing-off head is not retried early.
    const settledThisRun = new Set();
    let fatal = null;
    while (report.results.length < limit) {
      const at = nowMs();
      if (at === null) { fatal = 'invalid_now'; break; }
      const tick = tickOutboxStore(state, at, { channel });
      if (!tick.ok) { fatal = tick.reason; break; }
      report.waits = tick.waits;
      report.blocked = tick.blocked;
      report.next_wakeup_at = tick.next_wakeup_at;
      const actionable = tick.actions.filter(a =>
        (a.type === 'duplicate_check' || (a.type === 'send' && !checksOnly))
        && !settledThisRun.has(a.idempotency_key));
      if (!actionable.length) break;
      const action = actionable[0]; // seq order across channels
      const result = action.type === 'send'
        ? await doSend(action) : await doDuplicateCheck(action);
      report.results.push(result);
      if (result.type === 'send'
        || ['check_uncertain', 'check_unavailable'].includes(result.outcome))
        settledThisRun.add(result.idempotency_key);
      if (result.fatal) { fatal = result.outcome; break; }
    }
    const at = nowMs();
    if (at !== null) {
      const tick = tickOutboxStore(state, at, { channel });
      if (tick.ok) {
        report.waits = tick.waits;
        report.blocked = tick.blocked;
        report.next_wakeup_at = tick.next_wakeup_at;
      }
      report.summary = outboxSummary(state, at);
    }
    report.ok = fatal === null;
    report.reason = fatal;
    report.generation = generation;
    return report;
  }

  async function doPrune(opts) {
    const loaded = await doLoad();
    if (!loaded.ok) return { ...poisoned(), pruned: [] };
    if (!isPlain(opts))
      return { ok: false, reason: 'prune_cutoff_required', pruned: [] };
    const at = opts.now === undefined ? nowMs() : opts.now;
    if (!isTime(at)) return { ok: false, reason: 'invalid_now', pruned: [] };
    const cutoff = (before, retention) => {
      if (isTime(before)) return before;
      if (Number.isFinite(retention) && retention >= 0) return at - retention;
      return null;
    };
    const deliveredCutoff = cutoff(
      opts.delivered_before, opts.delivered_retention_ms);
    const deadCutoff = opts.include_dead === true
      ? cutoff(opts.dead_before, opts.dead_retention_ms) : null;
    if (deliveredCutoff === null && deadCutoff === null)
      return { ok: false, reason: 'prune_cutoff_required', pruned: [] };

    const pruned = [];
    const kept = [];
    let retainedDead = 0;
    for (const entry of state.entries) {
      const dropDelivered = entry.status === 'delivered'
        && deliveredCutoff !== null && entry.delivered_at <= deliveredCutoff;
      const dropDead = entry.status === 'dead'
        && deadCutoff !== null && entry.dead_at <= deadCutoff;
      if (dropDelivered || dropDead) {
        pruned.push({
          idempotency_key: entry.idempotency_key, status: entry.status,
          delivered_at: entry.delivered_at, dead_at: entry.dead_at,
          dead_reason: entry.dead_reason,
        });
      } else {
        if (entry.status === 'dead') retainedDead++;
        kept.push(entry);
      }
    }
    if (!pruned.length)
      return {
        ok: true, reason: null, pruned, retained_dead: retainedDead,
        generation,
      };
    // next_seq is preserved, so seq order/validity survive pruning;
    // persist() re-validates the candidate before writing anything.
    const saved = await persist({ ...state, entries: kept });
    if (!saved.ok) return { ...saved, pruned: [] }; // nothing dropped
    return {
      ok: true, reason: null, pruned, retained_dead: retainedDead,
      generation: saved.generation,
    };
  }

  return {
    load: () => serialized(async () => ({ ...(await doLoad()), generation })),
    enqueue: input => serialized(() => doEnqueue(input)),
    runOnce: (opts = {}) => serialized(() => doRun(opts, { checksOnly: false })),
    recover: (opts = {}) => serialized(() => doRun(opts, { checksOnly: true })),
    prune: opts => serialized(() => doPrune(opts)),
    getState: () => (state ? cloneJson(state) : null),
    summary: () => {
      const at = nowMs();
      return state && at !== null ? outboxSummary(state, at) : null;
    },
    status: () => ({
      loaded: loadStatus !== null,
      ok: loadStatus?.ok ?? false,
      reason: loadStatus?.reason ?? null,
      do_not_overwrite: loadStatus?.do_not_overwrite ?? false,
      degraded: loadStatus?.degraded ?? false,
      fresh: loadStatus?.fresh ?? false,
      generation,
    }),
  };
}
