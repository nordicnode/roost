// Durable persistence / scheduling adapter core for the outbox.
//
// Pure and I/O-free like src/outbox.mjs: this module decides *what*
// should happen (which bytes to write where, which entries are due,
// which need a duplicate check, when to wake next) and returns those
// decisions as data. The caller performs the actual file writes,
// network sends, duplicate checks, and timer scheduling.
//
// Seam note: outbox.mjs does not export its internal strict state
// validator, so this adapter validates a state by round-tripping it
// through the exported fail-closed pair
// serializeOutboxState -> deserializeOutboxState and working only
// with the canonical clone that comes back. That keeps exactly one
// definition of a valid outbox state (outbox.mjs's own) instead of
// duplicating its shape rules here, at the cost of one JSON round
// trip per call — fine at outbox scale, and it means a state this
// adapter accepts is by construction a state outbox.mjs accepts.
//
// Durability model:
// - The stored form is a single envelope string wrapping outbox.mjs's
//   own serialized state verbatim, plus a generation counter, a
//   saved_at timestamp, and a SHA-256 checksum over the exact state
//   bytes. Truncation, bit rot, and torn writes fail the checksum or
//   the strict envelope shape and fail closed — never partially
//   trusted, never silently emptied over a good copy (see
//   do_not_overwrite on failures).
// - planAtomicWrite / planDualSlotWrite describe the write protocol
//   as steps for the caller: write a temp sibling, fsync it, rename
//   over the target, fsync the directory. Dual-slot (A/B) writes
//   alternate by generation so the previous generation survives as
//   a fallback while the new one lands; chooseNewestValidSlot picks
//   the newest slot that verifies and reports a corrupt sibling as
//   degraded rather than fatal.
// - Crash recovery: in_flight / uncertain entries are surfaced only
//   as duplicate_check actions with auto_resend: false. tick never
//   emits a send for them, however old they are; only
//   resolveUncertain in outbox.mjs (after a real duplicate check)
//   settles them.

import { createHash } from 'node:crypto';
import {
  deserializeOutboxState, dueEntries, emptyOutboxState,
  normalizeOutboxChannel, outboxSummary, recoveryView,
  serializeOutboxState,
} from './outbox.mjs';

export const OUTBOX_STORE_FORMAT = 'agent-room-outbox-store';
export const OUTBOX_STORE_VERSION = 1;

const isPlain = v => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const isTime = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const isGeneration = v => Number.isInteger(v) && v >= 0;
const cloneJson = v => JSON.parse(JSON.stringify(v));
const sha256Hex = text => createHash('sha256').update(text, 'utf8').digest('hex');

// Canonical validated clone of a state, or null. See the seam note
// above: serialize throws on invalid, deserialize re-validates.
export function canonicalOutboxState(state) {
  try {
    const back = deserializeOutboxState(serializeOutboxState(state));
    return back.ok ? back.state : null;
  } catch { return null; }
}

// --- envelope serialize / deserialize ------------------------------------

const ENVELOPE_KEYS = [
  'format', 'version', 'generation', 'saved_at', 'checksum', 'state',
];

// serializeOutboxStore(state, { generation, saved_at }) -> string
// Throws TypeError on an invalid state or invalid metadata, mirroring
// serializeOutboxState: persisting must never silently drop sends.
// Deterministic for identical inputs, so re-saving an unchanged state
// at the same generation produces identical bytes.
export function serializeOutboxStore(state, opts = {}) {
  const generation = isPlain(opts) && opts.generation !== undefined
    ? opts.generation : 0;
  const savedAt = isPlain(opts) && opts.saved_at !== undefined
    ? opts.saved_at : null;
  if (!isGeneration(generation)) throw new TypeError('invalid generation');
  if (!(savedAt === null || isTime(savedAt)))
    throw new TypeError('invalid saved_at');
  const stateText = serializeOutboxState(state); // throws if invalid
  return JSON.stringify({
    format: OUTBOX_STORE_FORMAT,
    version: OUTBOX_STORE_VERSION,
    generation,
    saved_at: savedAt,
    checksum: `sha256:${sha256Hex(stateText)}`,
    state: stateText,
  });
}

const storeFail = reason => ({
  ok: false, reason, state: emptyOutboxState(), meta: null,
  recovered_from: null, do_not_overwrite: true,
});

// deserializeOutboxStore(input, { allow_bare }) ->
//   { ok, reason, state, meta, recovered_from, do_not_overwrite }
// Never throws. On failure `state` is an empty outbox purely as a
// shape placeholder and do_not_overwrite is true: the caller must
// surface the failure and keep the stored bytes, not replace them
// with the empty state. A bare outbox.mjs serialization (no envelope)
// is accepted only with allow_bare, as a migration path from storing
// serializeOutboxState output directly; it reports generation 0.
export function deserializeOutboxStore(input, opts = {}) {
  try {
    if (typeof input !== 'string' || !input) return storeFail('invalid_type');
    let data;
    try { data = JSON.parse(input); } catch { return storeFail('invalid_json'); }
    if (!isPlain(data)) return storeFail('invalid_type');

    if (data.format === undefined && isPlain(opts) && opts.allow_bare === true) {
      const bare = deserializeOutboxState(input);
      if (!bare.ok) return storeFail(bare.reason);
      return {
        ok: true, reason: null, state: bare.state,
        meta: { generation: 0, saved_at: null, checksum: null },
        recovered_from: 'bare', do_not_overwrite: false,
      };
    }

    const keys = Object.keys(data);
    if (keys.length !== ENVELOPE_KEYS.length
      || !ENVELOPE_KEYS.every(k => keys.includes(k)))
      return storeFail('invalid_shape');
    if (data.format !== OUTBOX_STORE_FORMAT) return storeFail('format_mismatch');
    if (data.version !== OUTBOX_STORE_VERSION)
      return storeFail('version_mismatch');
    if (!isGeneration(data.generation)) return storeFail('invalid_generation');
    if (!(data.saved_at === null || isTime(data.saved_at)))
      return storeFail('invalid_saved_at');
    if (typeof data.state !== 'string' || !data.state)
      return storeFail('invalid_shape');
    if (data.checksum !== `sha256:${sha256Hex(data.state)}`)
      return storeFail('checksum_mismatch');
    const inner = deserializeOutboxState(data.state);
    if (!inner.ok) return storeFail(inner.reason);
    return {
      ok: true, reason: null, state: inner.state,
      meta: {
        generation: data.generation, saved_at: data.saved_at,
        checksum: data.checksum,
      },
      recovered_from: 'envelope', do_not_overwrite: false,
    };
  } catch { return storeFail('invalid_shape'); }
}

// --- atomic write planning (caller performs the steps) -------------------

function dirnameOf(path) {
  const slash = path.lastIndexOf('/');
  if (slash < 0) return '.';
  return slash === 0 ? '/' : path.slice(0, slash);
}

// Steps to replace `path` with `contents` atomically-ish on POSIX:
// temp sibling (same directory, so rename stays on one filesystem),
// fsync before rename so the renamed bytes are durable, fsync the
// directory after so the rename itself is. The temp name carries the
// content checksum, so concurrent/retried writes of the same bytes
// converge on one name and different bytes never collide. Returns
// null on invalid input rather than a plan the caller could misuse.
export function planAtomicWrite(path, contents, opts = {}) {
  if (typeof path !== 'string' || !path || path.endsWith('/')
    || /[\u0000-\u001f\u007f]/.test(path)) return null;
  if (typeof contents !== 'string' || !contents) return null;
  const generation = isPlain(opts) && opts.generation !== undefined
    ? opts.generation : null;
  if (generation !== null && !isGeneration(generation)) return null;
  const checksum = `sha256:${sha256Hex(contents)}`;
  const tag = generation === null
    ? checksum.slice('sha256:'.length, 'sha256:'.length + 16)
    : `${generation}-${checksum.slice('sha256:'.length, 'sha256:'.length + 16)}`;
  const tempPath = `${path}.tmp-${tag}`;
  return {
    path, temp_path: tempPath, checksum,
    bytes: Buffer.byteLength(contents, 'utf8'),
    steps: [
      { op: 'write_file', path: tempPath, mode: 0o600, exclusive: false },
      { op: 'fsync_file', path: tempPath },
      { op: 'rename', from: tempPath, to: path },
      { op: 'fsync_dir', path: dirnameOf(path) },
    ],
  };
}

// Dual-slot variant: generation parity picks the slot, so writing
// generation N never touches the slot holding generation N-1; a
// crash mid-write leaves the previous generation readable.
export function planDualSlotWrite(basePath, contents, generation) {
  if (!isGeneration(generation)) return null;
  const slot = generation % 2 === 0 ? 'a' : 'b';
  const plan = planAtomicWrite(`${basePath}.${slot}`, contents, { generation });
  if (!plan) return null;
  return { ...plan, slot, generation, fallback_slot: slot === 'a' ? 'b' : 'a' };
}

// chooseNewestValidSlot(slots, { allow_bare })
// slots: { a, b } or [{ slot, contents }, ...]; null/undefined/''
// contents mean "slot missing" (fresh install, not corruption).
// Picks the highest generation that verifies. One corrupt slot beside
// a valid one is degraded-but-usable; all present slots corrupt fails
// closed with do_not_overwrite; the same generation holding two
// different states is a split-brain conflict and also fails closed
// rather than guessing. All slots missing is a fresh start.
export function chooseNewestValidSlot(slots, opts = {}) {
  let list;
  if (Array.isArray(slots)) {
    list = slots.map(s => (isPlain(s)
      ? { slot: String(s.slot ?? ''), contents: s.contents }
      : { slot: '', contents: undefined }));
  } else if (isPlain(slots)) {
    list = Object.entries(slots).map(([slot, contents]) => ({ slot, contents }));
  } else list = [];

  const checked = list.map(({ slot, contents }) => {
    if (contents === null || contents === undefined || contents === '')
      return { slot, status: 'missing' };
    const out = deserializeOutboxStore(contents, opts);
    return out.ok
      ? { slot, status: 'valid', ...out }
      : { slot, status: 'corrupt', reason: out.reason };
  });
  const valid = checked.filter(c => c.status === 'valid');
  const corrupt = checked.filter(c => c.status === 'corrupt');
  const slotReport = checked.map(c => ({
    slot: c.slot, status: c.status,
    ...(c.status === 'valid' ? { generation: c.meta.generation } : {}),
    ...(c.status === 'corrupt' ? { reason: c.reason } : {}),
  }));

  if (!valid.length) {
    if (!corrupt.length) {
      return {
        ok: true, reason: null, fresh: true, degraded: false,
        state: emptyOutboxState(),
        meta: { generation: 0, saved_at: null, checksum: null },
        slot: null, slots: slotReport, do_not_overwrite: false,
      };
    }
    return {
      ok: false, reason: 'no_valid_slot', fresh: false, degraded: true,
      state: emptyOutboxState(), meta: null, slot: null,
      slots: slotReport, do_not_overwrite: true,
    };
  }

  const newest = Math.max(...valid.map(c => c.meta.generation));
  const winners = valid.filter(c => c.meta.generation === newest);
  const distinct = new Set(winners.map(c => c.meta.checksum
    ?? serializeOutboxState(c.state)));
  if (distinct.size > 1) {
    return {
      ok: false, reason: 'generation_conflict', fresh: false, degraded: true,
      state: emptyOutboxState(), meta: null, slot: null,
      slots: slotReport, do_not_overwrite: true,
    };
  }
  const winner = winners[0];
  return {
    ok: true, reason: null, fresh: false, degraded: corrupt.length > 0,
    state: winner.state, meta: winner.meta, slot: winner.slot,
    recovered_from: winner.recovered_from, slots: slotReport,
    do_not_overwrite: false,
  };
}

// --- due selection / crash recovery --------------------------------------

// Channel heads (earliest non-terminal entry per channel) and the
// entries blocked behind each head, from a canonical state.
function channelQueues(state) {
  const heads = new Map();
  const blocked = [];
  for (const entry of state.entries) { // seq order
    if (entry.status === 'delivered' || entry.status === 'dead') continue;
    const head = heads.get(entry.channel);
    if (!head) heads.set(entry.channel, entry);
    else blocked.push({ entry, blocked_by: head });
  }
  return { heads: [...heads.values()], blocked };
}

const blockedReason = head => (head.status === 'pending'
  ? 'awaiting_channel_head'
  : head.status === 'in_flight' ? 'head_in_flight' : 'head_uncertain');

// Due entries at `now`: strict FIFO per channel (only the head can be
// due) and backoff respected (head not due before next_attempt_at) —
// delegated to outbox.mjs's dueEntries so the rule lives in one
// place. Returns a result object so invalid state/now/channel fail
// closed distinctly from "nothing due".
export function selectDueEntries(state, now, opts = {}) {
  const base = canonicalOutboxState(state);
  if (!base) return { ok: false, reason: 'invalid_state', entries: [] };
  if (!isTime(now)) return { ok: false, reason: 'invalid_now', entries: [] };
  const channel = isPlain(opts) && opts.channel !== undefined
    ? normalizeOutboxChannel(opts.channel) : undefined;
  if (isPlain(opts) && opts.channel !== undefined && !channel)
    return { ok: false, reason: 'invalid_channel', entries: [] };
  const limitRaw = isPlain(opts) ? opts.limit : undefined;
  const limit = Number.isFinite(limitRaw)
    ? Math.min(10_000, Math.max(0, Math.floor(limitRaw))) : Infinity;
  const all = dueEntries(base, now, { channel });
  return {
    ok: true, reason: null, entries: all.slice(0, limit),
    total_due: all.length, truncated: Math.max(0, all.length - limit),
  };
}

// Crash-recovery view: every in_flight/uncertain entry, flagged for a
// duplicate check and explicitly never auto-resent, with the channel
// entries it blocks. `stale_after_ms` optionally flags entries whose
// uncertainty age exceeds a threshold for operator attention; age
// alone never makes an entry sendable.
export function crashRecoveryView(state, now, opts = {}) {
  const base = canonicalOutboxState(state);
  if (!base) return { ok: false, reason: 'invalid_state', entries: [] };
  if (now !== undefined && !isTime(now))
    return { ok: false, reason: 'invalid_now', entries: [] };
  const staleAfter = isPlain(opts) && Number.isFinite(opts.stale_after_ms)
    && opts.stale_after_ms >= 0 ? opts.stale_after_ms : null;
  const { blocked } = channelQueues(base);
  const blockedByKey = new Map();
  for (const { entry, blocked_by } of blocked) {
    const list = blockedByKey.get(blocked_by.idempotency_key) ?? [];
    list.push(entry.idempotency_key);
    blockedByKey.set(blocked_by.idempotency_key, list);
  }
  return {
    ok: true, reason: null,
    entries: recoveryView(base, now).map(e => ({
      ...e,
      action: 'duplicate_check',
      auto_resend: false,
      blocks_channel: true,
      blocked_keys: blockedByKey.get(e.idempotency_key) ?? [],
      attempt_count: e.attempts.length,
      stale: staleAfter !== null && e.uncertain_age_ms !== null
        ? e.uncertain_age_ms > staleAfter : null,
    })),
  };
}

// --- tick planner ----------------------------------------------------------

// tickOutboxStore(state, now, { limit, channel, stale_after_ms })
// Pure plan for one scheduler tick; performs no I/O and mutates
// nothing. Actions, in enqueue (seq) order across channels:
//   send            a due channel head; caller persists
//                   beginAttempt's state, then sends, then persists
//                   recordAttempt's state.
//   duplicate_check an in_flight/uncertain head; caller checks by
//                   idempotency key and settles via resolveUncertain.
//                   Never a send, at any age.
//   wait            a pending head still backing off; wake_at is its
//                   next_attempt_at (Retry-After floors included,
//                   since outbox.mjs already folded them in).
// Blocked non-head entries are reported in `blocked`, not as actions.
// next_wakeup_at is `now` when anything is immediately actionable
// (including due entries beyond `limit`), else the earliest wait,
// else null (nothing time-driven pending; only an external event —
// a resolution, a new enqueue — can change the plan).
export function tickOutboxStore(state, now, opts = {}) {
  const fail = reason => ({
    ok: false, reason, now: isTime(now) ? now : null, actions: [],
    sends: [], duplicate_checks: [], waits: [], blocked: [],
    next_wakeup_at: null, summary: null,
  });
  const base = canonicalOutboxState(state);
  if (!base) return fail('invalid_state');
  if (!isTime(now)) return fail('invalid_now');
  const channel = isPlain(opts) && opts.channel !== undefined
    ? normalizeOutboxChannel(opts.channel) : undefined;
  if (isPlain(opts) && opts.channel !== undefined && !channel)
    return fail('invalid_channel');
  const inChannel = e => channel === undefined || e.channel === channel;

  const due = selectDueEntries(base, now, { channel, limit: opts?.limit });
  const recovery = crashRecoveryView(base, now, opts);
  const { heads, blocked } = channelQueues(base);

  const sends = due.entries.map(e => ({
    type: 'send', idempotency_key: e.idempotency_key, channel: e.channel,
    seq: e.seq, payload: cloneJson(e.payload),
    attempt: e.attempts.length + 1, next_attempt_at: e.next_attempt_at,
    due_since_ms: now - e.next_attempt_at,
  }));
  const duplicateChecks = recovery.entries.filter(inChannel).map(e => ({
    type: 'duplicate_check', idempotency_key: e.idempotency_key,
    channel: e.channel, seq: e.seq, status: e.status,
    uncertain_reason: e.uncertain_reason,
    uncertain_age_ms: e.uncertain_age_ms, attempt_count: e.attempt_count,
    blocked_keys: e.blocked_keys, stale: e.stale, auto_resend: false,
  }));
  const waits = heads
    .filter(e => e.status === 'pending' && e.next_attempt_at > now && inChannel(e))
    .map(e => ({
      type: 'wait', idempotency_key: e.idempotency_key, channel: e.channel,
      seq: e.seq, wake_at: e.next_attempt_at,
      delay_ms: e.next_attempt_at - now, attempt_count: e.attempts.length,
    }));

  const actions = [...sends, ...duplicateChecks, ...waits]
    .sort((a, b) => a.seq - b.seq);
  const immediatelyActionable = sends.length > 0
    || duplicateChecks.length > 0 || due.truncated > 0;
  return {
    ok: true, reason: null, now, actions, sends,
    duplicate_checks: duplicateChecks, waits,
    blocked: blocked.filter(({ entry }) => inChannel(entry)).map(
      ({ entry, blocked_by }) => ({
        idempotency_key: entry.idempotency_key, channel: entry.channel,
        seq: entry.seq, status: entry.status,
        blocked_by: blocked_by.idempotency_key,
        reason: blockedReason(blocked_by),
      })),
    truncated_sends: due.truncated,
    next_wakeup_at: immediatelyActionable ? now
      : waits.length ? Math.min(...waits.map(w => w.wake_at)) : null,
    summary: outboxSummary(base, now),
  };
}
export const planOutboxTick = tickOutboxStore;

// When the scheduler should next wake for time-driven work alone:
// `now` if a send/duplicate-check is already actionable, else the
// earliest backing-off head, else null. Null on invalid input.
export function nextWakeupAt(state, now, opts = {}) {
  const tick = tickOutboxStore(state, now, opts);
  return tick.ok ? tick.next_wakeup_at : null;
}
