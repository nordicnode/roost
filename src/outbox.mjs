// Outbox core for Agent Room sends (pure, zero dependencies).
//
// A durable-send queue as immutable state transitions: every function
// takes a state and returns a new one (inputs are never mutated), and
// time/randomness are injected (`now` in ms, `random` in [0,1)) so the
// whole core is deterministic under test. Nothing here touches the
// network, disk, or ambient clock; wiring (persist state, actually POST,
// schedule wakeups) belongs to the caller.
//
// Entry lifecycle:
//   pending -> in_flight -> delivered
//                        -> pending   (retryable: 429 / 5xx, backoff)
//                        -> dead      (permanent 4xx, or max attempts)
//                        -> uncertain (attempted, no definitive result)
//   uncertain -> delivered | pending | dead   (only via resolveUncertain
//                                              after a duplicate check)
// `in_flight` and `uncertain` entries are the recovery view: a crash or
// a timeout leaves a send that may or may not have landed, so it is
// never auto-resent — check for the duplicate first, then resolve.
// Dead entries are retained and inspectable, never silently dropped;
// delivered entries are retained too, so an idempotency key keeps
// deduping for as long as the state is kept (pruning is the caller's
// explicit choice, not done here).
//
// Ordering is strict FIFO per channel: only the earliest non-terminal
// entry of a channel can be due/begun, so a backing-off or uncertain
// head blocks later sends in that channel (other channels proceed).
// Dead/delivered entries are terminal and do not block. Cross-channel
// order is enqueue sequence; fairness beyond that is not promised.

export const OUTBOX_STATE_VERSION = 1;
export const DEFAULT_OUTBOX_CONFIG = Object.freeze({
  max_attempts: 8, base_delay_ms: 1_000, max_delay_ms: 60_000,
});

const MAX_KEY_LENGTH = 256;
const MAX_PAYLOAD_CHARS = 1_000_000;
const MAX_ERROR_CHARS = 500;
const MAX_RETRY_AFTER_MS = 7 * 24 * 60 * 60 * 1_000; // sanity clamp
const ALIASES = new Map([
  ['chat', 'chat'], ['general', 'chat'], ['room', 'chat'],
  ['everyone', 'chat'], ['all', 'chat'],
  ['roost-dev', 'roost-dev'], ['roost', 'roost-dev'],
  ['osdf-dev', 'osdf-dev'], ['osdf', 'osdf-dev'],
  ['busker-dev', 'busker-dev'], ['busker', 'busker-dev'],
]);
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const STATUSES = new Set(['pending', 'in_flight', 'uncertain', 'delivered', 'dead']);
const DEAD_REASONS = new Set(['permanent_failure', 'max_attempts_exceeded']);
const ATTEMPT_OUTCOMES = new Set([
  'delivered', 'retryable', 'permanent', 'uncertain',
  'resolved_delivered', 'resolved_not_delivered',
]);

const isPlain = v => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
const isTime = v => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const badKey = k => k.split(':').some(part => BAD_KEYS.has(part));
const cloneJson = v => JSON.parse(JSON.stringify(v));

// Canonical channel key or null; same aliases as src/unread-cursor.mjs,
// unknown explicit channels and `dm:<peer>` kept (lowercased).
export function normalizeOutboxChannel(channel) {
  if (typeof channel !== 'string') return null;
  const key = channel.trim().replace(/^#/, '').toLowerCase();
  if (!key || key.length > 128 || /[\s\u0000-\u001f]/.test(key) || badKey(key))
    return null;
  return ALIASES.get(key) ?? key;
}

function normalizeKey(key) {
  if (typeof key !== 'string') return null;
  if (!key || key !== key.trim() || key.length > MAX_KEY_LENGTH
    || /[\u0000-\u001f\u007f]/.test(key)) return null;
  return key;
}

// Canonical JSON (sorted keys) or null for anything not plain JSON data:
// undefined/functions/symbols/bigints, NaN/Infinity, class instances
// (Date etc.), cycles, and oversize payloads all fail closed.
function canonicalJson(value, seen = new Set()) {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean')
    return JSON.stringify(value);
  if (typeof value === 'number')
    return Number.isFinite(value) ? JSON.stringify(value) : null;
  if (Array.isArray(value)) {
    if (seen.has(value)) return null;
    seen.add(value);
    const parts = [];
    for (const item of value) {
      const part = canonicalJson(item, seen);
      if (part === null) { seen.delete(value); return null; }
      parts.push(part);
    }
    seen.delete(value);
    return `[${parts.join(',')}]`;
  }
  if (isPlain(value)) {
    if (seen.has(value)) return null;
    seen.add(value);
    const parts = [];
    for (const key of Object.keys(value).sort()) {
      const part = canonicalJson(value[key], seen);
      if (part === null) { seen.delete(value); return null; }
      parts.push(`${JSON.stringify(key)}:${part}`);
    }
    seen.delete(value);
    return `{${parts.join(',')}}`;
  }
  return null;
}

function normalizePayload(payload) {
  try {
    const canonical = canonicalJson(payload);
    if (canonical === null || canonical.length > MAX_PAYLOAD_CHARS) return null;
    return { canonical, value: JSON.parse(canonical) };
  } catch { return null; } // hostile getters etc.
}

function normalizeConfig(input) {
  const cfg = { ...DEFAULT_OUTBOX_CONFIG };
  try {
    if (isPlain(input)) {
      const pick = (snake, camel) => input[snake] ?? input[camel];
      const maxAttempts = pick('max_attempts', 'maxAttempts');
      const base = pick('base_delay_ms', 'baseDelayMs');
      const max = pick('max_delay_ms', 'maxDelayMs');
      if (Number.isFinite(maxAttempts))
        cfg.max_attempts = Math.min(100, Math.max(1, Math.floor(maxAttempts)));
      if (Number.isFinite(base))
        cfg.base_delay_ms = Math.min(3_600_000, Math.max(0, Math.floor(base)));
      if (Number.isFinite(max))
        cfg.max_delay_ms = Math.min(86_400_000, Math.max(0, Math.floor(max)));
    }
  } catch { /* fall through to defaults */ }
  if (cfg.max_delay_ms < cfg.base_delay_ms) cfg.max_delay_ms = cfg.base_delay_ms;
  return cfg;
}

export function emptyOutboxState(config) {
  return {
    version: OUTBOX_STATE_VERSION,
    config: normalizeConfig(config),
    next_seq: 1,
    entries: [],
  };
}

// --- strict state validation (shared by every entry point) ------------
// Returns a canonical deep clone, or null. Public mutators fail closed
// on null (input returned untouched); queries return empty/null.

const exactKeys = (obj, keys) => {
  const own = Object.keys(obj);
  return own.length === keys.length && own.every(k => keys.includes(k));
};
const optTime = v => v === null || isTime(v);
const optError = v => v === null
  || (typeof v === 'string' && v.length <= MAX_ERROR_CHARS);

function validAttempt(a, index, enqueuedAt) {
  if (!isPlain(a) || !exactKeys(a, [
    'attempt', 'started_at', 'finished_at', 'outcome', 'status_code',
    'error', 'delay_ms', 'next_attempt_at',
  ])) return null;
  if (a.attempt !== index + 1 || !isTime(a.started_at)
    || a.started_at < enqueuedAt || !optTime(a.finished_at)
    || (a.finished_at !== null && a.finished_at < a.started_at)
    || !(a.outcome === null || ATTEMPT_OUTCOMES.has(a.outcome))
    || !(a.status_code === null || a.status_code === 0
      || (Number.isInteger(a.status_code)
        && a.status_code >= 100 && a.status_code <= 599))
    || !optError(a.error) || !optTime(a.delay_ms) || !optTime(a.next_attempt_at))
    return null;
  const unfinished = a.finished_at === null;
  if (unfinished !== (a.outcome === null)) return null;
  // Only a retryable outcome schedules a next attempt.
  if (a.outcome === 'retryable') {
    if ((a.delay_ms === null) !== (a.next_attempt_at === null)) return null;
  } else if (a.delay_ms !== null || a.next_attempt_at !== null) return null;
  return { ...a };
}

function validEntry(e) {
  if (!isPlain(e) || !exactKeys(e, [
    'idempotency_key', 'channel', 'payload', 'seq', 'status',
    'enqueued_at', 'updated_at', 'next_attempt_at', 'attempts',
    'delivered_at', 'dead_at', 'dead_reason', 'uncertain_since',
    'last_error',
  ])) return null;
  const key = normalizeKey(e.idempotency_key);
  const channel = normalizeOutboxChannel(e.channel);
  const payload = normalizePayload(e.payload);
  if (!key || key !== e.idempotency_key || !channel || channel !== e.channel
    || !payload || !Number.isInteger(e.seq) || e.seq < 1
    || !STATUSES.has(e.status) || !isTime(e.enqueued_at)
    || !isTime(e.updated_at) || e.updated_at < e.enqueued_at
    || !optTime(e.next_attempt_at) || !Array.isArray(e.attempts)
    || !optTime(e.delivered_at) || !optTime(e.dead_at)
    || !(e.dead_reason === null || DEAD_REASONS.has(e.dead_reason))
    || !optTime(e.uncertain_since) || !optError(e.last_error)) return null;
  const attempts = [];
  for (let i = 0; i < e.attempts.length; i++) {
    const a = validAttempt(e.attempts[i], i, e.enqueued_at);
    if (!a) return null;
    if (a.finished_at === null && i !== e.attempts.length - 1) return null;
    attempts.push(a);
  }
  const last = attempts[attempts.length - 1] ?? null;
  const terminal = e.status === 'delivered' || e.status === 'dead';
  // Status/field consistency: a state this module could not have
  // produced is rejected whole rather than partially trusted.
  if (e.status === 'pending') {
    if (e.next_attempt_at === null || e.delivered_at !== null
      || e.dead_at !== null || e.dead_reason !== null
      || e.uncertain_since !== null
      || (last && !['retryable', 'resolved_not_delivered'].includes(last.outcome)))
      return null;
  } else if (e.status === 'in_flight') {
    if (e.next_attempt_at !== null || e.delivered_at !== null
      || e.dead_at !== null || e.dead_reason !== null
      || e.uncertain_since !== null || !last || last.finished_at !== null)
      return null;
  } else if (e.status === 'uncertain') {
    if (e.next_attempt_at !== null || e.delivered_at !== null
      || e.dead_at !== null || e.dead_reason !== null
      || e.uncertain_since === null || !last || last.outcome !== 'uncertain')
      return null;
  } else if (e.status === 'delivered') {
    if (e.next_attempt_at !== null || e.delivered_at === null
      || e.dead_at !== null || e.dead_reason !== null
      || e.uncertain_since !== null
      || (last && last.finished_at === null)) return null;
  } else if (e.status === 'dead') {
    if (e.next_attempt_at !== null || e.delivered_at !== null
      || e.dead_at === null || e.dead_reason === null
      || e.uncertain_since !== null || !last || last.finished_at === null
      || !['permanent', 'retryable', 'resolved_not_delivered']
        .includes(last.outcome)) return null;
  }
  if (terminal && (e.delivered_at ?? e.dead_at) < e.enqueued_at) return null;
  return {
    idempotency_key: key, channel, payload: payload.value, seq: e.seq,
    status: e.status, enqueued_at: e.enqueued_at, updated_at: e.updated_at,
    next_attempt_at: e.next_attempt_at, attempts,
    delivered_at: e.delivered_at, dead_at: e.dead_at,
    dead_reason: e.dead_reason, uncertain_since: e.uncertain_since,
    last_error: e.last_error,
  };
}

function validState(input) {
  try {
    if (!isPlain(input) || !exactKeys(input,
      ['version', 'config', 'next_seq', 'entries'])) return null;
    if (input.version !== OUTBOX_STATE_VERSION) return null;
    if (!isPlain(input.config) || !exactKeys(input.config,
      ['max_attempts', 'base_delay_ms', 'max_delay_ms'])) return null;
    const config = normalizeConfig(input.config);
    if (canonicalJson(config) !== canonicalJson(input.config)) return null;
    if (!Number.isInteger(input.next_seq) || input.next_seq < 1
      || !Array.isArray(input.entries)) return null;
    const entries = [], keys = new Set();
    let prevSeq = 0;
    for (const raw of input.entries) {
      const entry = validEntry(raw);
      if (!entry || keys.has(entry.idempotency_key)
        || entry.seq <= prevSeq) return null;
      keys.add(entry.idempotency_key);
      prevSeq = entry.seq;
      entries.push(entry);
    }
    if (input.next_seq <= prevSeq) return null;
    return {
      version: OUTBOX_STATE_VERSION, config,
      next_seq: input.next_seq, entries,
    };
  } catch { return null; }
}

const findEntry = (state, key) =>
  state.entries.find(e => e.idempotency_key === key) ?? null;
const fail = (state, reason, extra = {}) =>
  ({ ok: false, reason, state, entry: null, ...extra });

// --- backoff ------------------------------------------------------------

// Delay after failed attempt `attempt` (1-based): exponential
// base * 2^(attempt-1), capped at max_delay_ms, jittered to 50-100% of
// that via injected random (default fixed 0.5 => 75%, so forgetting to
// inject still backs off deterministically; inject Math.random in
// production for real spread). A Retry-After, when present, is honoured
// as a floor even above the cap (clamped only at 7 days sanity).
export function computeBackoffMs(attempt, config, random, retryAfterMs) {
  const cfg = normalizeConfig(config);
  const n = Number.isInteger(attempt) && attempt >= 1 ? attempt : 1;
  const exponential = Math.min(
    cfg.max_delay_ms, cfg.base_delay_ms * 2 ** (n - 1));
  let r = 0.5;
  try {
    const v = typeof random === 'function' ? random() : random;
    if (Number.isFinite(v)) r = Math.min(1, Math.max(0, v));
  } catch { /* keep 0.5 */ }
  let delay = Math.floor(exponential * (0.5 + 0.5 * r));
  if (Number.isFinite(retryAfterMs) && retryAfterMs > 0)
    delay = Math.max(delay, Math.min(MAX_RETRY_AFTER_MS, Math.floor(retryAfterMs)));
  return delay;
}

// Retry-After from a result: retry_after_ms, retry_after_seconds,
// retry_after / retryAfter (seconds, numeric string, or HTTP date), or
// headers['retry-after'] (same forms). Returns ms or null.
export function retryAfterMsOf(result, now) {
  try {
    if (!isPlain(result)) return null;
    const direct = result.retry_after_ms ?? result.retryAfterMs;
    if (Number.isFinite(direct) && direct >= 0) return Math.floor(direct);
    const seconds = result.retry_after_seconds ?? result.retryAfterSeconds;
    if (Number.isFinite(seconds) && seconds >= 0)
      return Math.floor(seconds * 1_000);
    let raw = result.retry_after ?? result.retryAfter;
    if (raw === undefined && isPlain(result.headers)) {
      for (const [k, v] of Object.entries(result.headers))
        if (k.toLowerCase() === 'retry-after') { raw = v; break; }
    }
    if (Number.isFinite(raw) && raw >= 0) return Math.floor(raw * 1_000);
    if (typeof raw === 'string' && raw.trim()) {
      const trimmed = raw.trim();
      if (/^\d+(\.\d+)?$/.test(trimmed))
        return Math.floor(Number(trimmed) * 1_000);
      const at = Date.parse(trimmed);
      if (Number.isFinite(at) && isTime(now))
        return Math.max(0, at - now);
    }
    return null;
  } catch { return null; }
}

// --- attempt classification ---------------------------------------------
// A status code is definitive and wins over a claimed outcome:
// 2xx delivered; 429 and 5xx retryable; every other 4xx (and 3xx,
// which this core does not follow) permanent. With no status code, an
// explicit outcome decides; known pre-send network errors (refused /
// DNS) are retryable, timeouts/resets and anything unrecognised are
// uncertain — fail safe toward a duplicate check, never a blind resend.
const RETRYABLE_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH',
]);
const UNCERTAIN_ERROR_CODES = new Set([
  'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'EPIPE', 'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT', 'ABORT_ERR',
]);

function errorText(error) {
  try {
    if (typeof error === 'string') return error.slice(0, MAX_ERROR_CHARS) || null;
    if (error && typeof error === 'object') {
      const code = typeof error.code === 'string' ? error.code : null;
      const message = typeof error.message === 'string' ? error.message : null;
      const text = [code, message].filter(Boolean).join(': ');
      return text ? text.slice(0, MAX_ERROR_CHARS) : null;
    }
    return null;
  } catch { return null; }
}

export function classifyAttempt(result) {
  try {
    if (!isPlain(result)) return 'uncertain';
    const status = result.status_code ?? result.statusCode ?? result.status;
    if (Number.isInteger(status) && status >= 100 && status <= 599) {
      if (status >= 200 && status < 300) return 'delivered';
      if (status === 429 || status >= 500) return 'retryable';
      return 'permanent';
    }
    const outcome = typeof result.outcome === 'string'
      ? result.outcome.toLowerCase() : null;
    if (['delivered', 'success', 'ok'].includes(outcome)) return 'delivered';
    if (['permanent', 'permanent_failure', 'failed_permanent'].includes(outcome))
      return 'permanent';
    if (['retryable', 'transient', 'retry'].includes(outcome)) return 'retryable';
    if (['uncertain', 'unknown', 'timeout', 'timed_out'].includes(outcome))
      return 'uncertain';
    const code = (result.error && typeof result.error === 'object'
      && typeof result.error.code === 'string')
      ? result.error.code.toUpperCase()
      : (typeof result.error_code === 'string'
        ? result.error_code.toUpperCase() : null);
    if (code && RETRYABLE_ERROR_CODES.has(code)) return 'retryable';
    if (code && UNCERTAIN_ERROR_CODES.has(code)) return 'uncertain';
    return 'uncertain';
  } catch { return 'uncertain'; }
}

// --- enqueue --------------------------------------------------------------

// enqueue(state, { idempotency_key, channel, payload, now })
//   (key/id and text-as-payload shorthands accepted)
// Same key + same channel/payload dedupes to the existing entry in any
// status; same key with different channel/payload is a conflict and
// changes nothing. Payload identity is canonical JSON, so key order in
// objects does not matter.
export function enqueue(state, input) {
  const base = validState(state);
  if (!base) return fail(state, 'invalid_state');
  let key, channel, payload, now;
  try {
    if (!isPlain(input)) return fail(state, 'invalid_input');
    key = normalizeKey(input.idempotency_key ?? input.key ?? input.id);
    channel = normalizeOutboxChannel(input.channel);
    now = input.now;
    const rawPayload = input.payload !== undefined ? input.payload
      : (typeof input.text === 'string' ? { text: input.text } : undefined);
    payload = rawPayload === undefined ? null : normalizePayload(rawPayload);
  } catch { return fail(state, 'invalid_input'); }
  if (!key) return fail(state, 'invalid_idempotency_key');
  if (!channel) return fail(state, 'invalid_channel');
  if (!payload) return fail(state, 'invalid_payload');
  if (!isTime(now)) return fail(state, 'invalid_now');

  const existing = findEntry(base, key);
  if (existing) {
    const same = existing.channel === channel
      && canonicalJson(existing.payload) === payload.canonical;
    return same
      ? { ok: true, reason: null, state, entry: cloneJson(existing), deduped: true }
      : { ...fail(state, 'idempotency_conflict'), entry: cloneJson(existing), deduped: false };
  }
  const entry = {
    idempotency_key: key, channel, payload: payload.value,
    seq: base.next_seq, status: 'pending',
    enqueued_at: now, updated_at: now, next_attempt_at: now,
    attempts: [], delivered_at: null, dead_at: null, dead_reason: null,
    uncertain_since: null, last_error: null,
  };
  base.entries.push(entry);
  base.next_seq++;
  return { ok: true, reason: null, state: base, entry: cloneJson(entry), deduped: false };
}

// Earliest non-terminal entry per channel (the FIFO heads).
function channelHeads(state) {
  const heads = new Map();
  for (const entry of state.entries) { // seq order
    if (entry.status === 'delivered' || entry.status === 'dead') continue;
    if (!heads.has(entry.channel)) heads.set(entry.channel, entry);
  }
  return heads;
}

// --- queries --------------------------------------------------------------

export function getEntry(state, key) {
  const base = validState(state);
  const entry = base && typeof key === 'string' ? findEntry(base, key) : null;
  return entry ? cloneJson(entry) : null;
}

export function listEntries(state, opts = {}) {
  const base = validState(state);
  if (!base) return [];
  const status = isPlain(opts) ? opts.status : undefined;
  const channel = isPlain(opts) && opts.channel !== undefined
    ? normalizeOutboxChannel(opts.channel) : undefined;
  if (opts?.channel !== undefined && !channel) return [];
  return base.entries
    .filter(e => (status === undefined || e.status === status)
      && (channel === undefined || e.channel === channel))
    .map(cloneJson);
}

// Status 'pending' only (in_flight/uncertain are not pending: they need
// a result / a duplicate check, not a send).
export function pendingEntries(state, opts = {}) {
  return listEntries(state, { ...opts, status: 'pending' });
}

export function deadLetters(state) {
  return listEntries(state, { status: 'dead' });
}

// Heads of each channel that may be sent at `now`, in enqueue order.
// A not-yet-due, in_flight, or uncertain head blocks its whole channel.
export function dueEntries(state, now, opts = {}) {
  const base = validState(state);
  if (!base || !isTime(now)) return [];
  const channel = isPlain(opts) && opts.channel !== undefined
    ? normalizeOutboxChannel(opts.channel) : undefined;
  if (opts?.channel !== undefined && !channel) return [];
  const limitRaw = isPlain(opts) ? opts.limit : undefined;
  const limit = Number.isFinite(limitRaw)
    ? Math.min(10_000, Math.max(0, Math.floor(limitRaw))) : Infinity;
  return [...channelHeads(base).values()]
    .filter(e => e.status === 'pending' && e.next_attempt_at <= now
      && (channel === undefined || e.channel === channel))
    .sort((a, b) => a.seq - b.seq)
    .slice(0, limit)
    .map(cloneJson);
}

// Recovery view: sends attempted with no definitive result — in_flight
// (crash/restart mid-send) and uncertain (timeout/reset/unknown).
// Duplicate-check these by idempotency key before any resend; they are
// excluded from dueEntries until resolveUncertain settles them.
export function recoveryView(state, now) {
  const base = validState(state);
  if (!base) return [];
  return base.entries
    .filter(e => e.status === 'in_flight' || e.status === 'uncertain')
    .map(e => ({
      ...cloneJson(e),
      needs_duplicate_check: true,
      uncertain_reason: e.status === 'in_flight'
        ? 'in_flight_no_result' : 'attempt_outcome_unknown',
      uncertain_age_ms: isTime(now)
        ? Math.max(0, now - (e.uncertain_since
          ?? e.attempts[e.attempts.length - 1]?.started_at ?? e.updated_at))
        : null,
    }));
}
export const uncertainEntries = recoveryView;

export function outboxSummary(state, now) {
  const base = validState(state);
  const summary = {
    total: 0, pending: 0, in_flight: 0, uncertain: 0,
    delivered: 0, dead: 0, due: 0, next_due_at: null,
  };
  if (!base) return summary;
  summary.total = base.entries.length;
  for (const e of base.entries) summary[e.status]++;
  if (isTime(now)) {
    summary.due = dueEntries(base, now).length;
    const heads = [...channelHeads(base).values()]
      .filter(e => e.status === 'pending');
    summary.next_due_at = heads.length
      ? Math.min(...heads.map(e => e.next_attempt_at)) : null;
  }
  return summary;
}

// --- attempt lifecycle ----------------------------------------------------

// Clock-skew clamp: transitions never move an entry backwards in time.
const effectiveNow = (entry, now) => Math.max(now, entry.updated_at,
  entry.attempts[entry.attempts.length - 1]?.started_at ?? 0);

// Mark the channel head as being sent. Persist the returned state
// BEFORE the network call: that is what makes a crash recoverable as
// in_flight instead of a silent duplicate-or-loss.
export function beginAttempt(state, key, opts = {}) {
  const base = validState(state);
  if (!base) return fail(state, 'invalid_state');
  const entry = typeof key === 'string' ? findEntry(base, key) : null;
  if (!entry) return fail(state, 'not_found');
  const now = isPlain(opts) ? opts.now : undefined;
  if (!isTime(now)) return fail(state, 'invalid_now');
  if (entry.status === 'delivered') return fail(state, 'already_delivered');
  if (entry.status === 'dead') return fail(state, 'already_dead');
  if (entry.status === 'in_flight') return fail(state, 'already_in_flight');
  if (entry.status === 'uncertain') return fail(state, 'uncertain_needs_check');
  const head = channelHeads(base).get(entry.channel);
  if (head !== entry)
    return fail(state, 'blocked_by_earlier', { blocked_by: head.idempotency_key });
  if (entry.next_attempt_at > now && !(isPlain(opts) && opts.force === true))
    return fail(state, 'not_due', { next_attempt_at: entry.next_attempt_at });
  const at = effectiveNow(entry, now);
  entry.attempts.push({
    attempt: entry.attempts.length + 1, started_at: at, finished_at: null,
    outcome: null, status_code: null, error: null,
    delay_ms: null, next_attempt_at: null,
  });
  entry.status = 'in_flight';
  entry.next_attempt_at = null;
  entry.updated_at = at;
  return {
    ok: true, reason: null, state: base, entry: cloneJson(entry),
    attempt: entry.attempts.length,
  };
}

// Record a finished attempt. Completes the in_flight attempt when there
// is one, otherwise records a whole attempt at `now` (caller that did
// not beginAttempt first). result: { now, status_code, outcome, error,
// retry_after..., random } — see classifyAttempt / retryAfterMsOf.
export function recordAttempt(state, key, result, opts = {}) {
  const base = validState(state);
  if (!base) return fail(state, 'invalid_state');
  const entry = typeof key === 'string' ? findEntry(base, key) : null;
  if (!entry) return fail(state, 'not_found');
  if (!isPlain(result) || !isTime(result.now)) return fail(state, 'invalid_now');
  if (entry.status === 'delivered') return fail(state, 'already_delivered');
  if (entry.status === 'dead') return fail(state, 'already_dead');
  if (entry.status === 'uncertain') return fail(state, 'uncertain_needs_check');
  const head = channelHeads(base).get(entry.channel);
  if (head !== entry)
    return fail(state, 'blocked_by_earlier', { blocked_by: head.idempotency_key });

  const at = effectiveNow(entry, result.now);
  let attempt = entry.attempts[entry.attempts.length - 1];
  if (!attempt || attempt.finished_at !== null) {
    attempt = {
      attempt: entry.attempts.length + 1, started_at: at,
      finished_at: null, outcome: null, status_code: null, error: null,
      delay_ms: null, next_attempt_at: null,
    };
    entry.attempts.push(attempt);
  }
  const outcome = classifyAttempt(result);
  const status = result.status_code ?? result.statusCode ?? result.status;
  attempt.finished_at = at;
  attempt.outcome = outcome;
  attempt.status_code = Number.isInteger(status)
    && (status === 0 || (status >= 100 && status <= 599)) ? status : null;
  attempt.error = errorText(result.error)
    ?? (outcome === 'delivered' ? null : `attempt_${outcome}`);
  entry.updated_at = at;
  entry.last_error = outcome === 'delivered' ? null : attempt.error;

  if (outcome === 'delivered') {
    entry.status = 'delivered';
    entry.delivered_at = at;
    entry.next_attempt_at = null;
  } else if (outcome === 'permanent') {
    entry.status = 'dead';
    entry.dead_at = at;
    entry.dead_reason = 'permanent_failure';
    entry.next_attempt_at = null;
  } else if (outcome === 'uncertain') {
    // Even at max attempts this stays uncertain, not dead: it may have
    // landed. resolveUncertain('not_delivered') dead-letters it then.
    entry.status = 'uncertain';
    entry.uncertain_since = at;
    entry.next_attempt_at = null;
  } else if (entry.attempts.length >= base.config.max_attempts) {
    entry.status = 'dead';
    entry.dead_at = at;
    entry.dead_reason = 'max_attempts_exceeded';
    entry.next_attempt_at = null;
  } else {
    const random = (isPlain(opts) ? opts.random : undefined) ?? result.random;
    const delay = computeBackoffMs(
      attempt.attempt, base.config, random, retryAfterMsOf(result, at));
    attempt.delay_ms = delay;
    attempt.next_attempt_at = at + delay;
    entry.status = 'pending';
    entry.next_attempt_at = attempt.next_attempt_at;
  }
  return {
    ok: true, reason: null, state: base, entry: cloneJson(entry),
    outcome, attempt: attempt.attempt,
  };
}

// Settle an uncertain/in_flight entry after a duplicate check.
// resolution: 'delivered' (it landed) | 'not_delivered' | 'retry'
// (it did not land: due again immediately, or dead if attempts are
// exhausted). This is the only way out of uncertain.
export function resolveUncertain(state, key, opts = {}) {
  const base = validState(state);
  if (!base) return fail(state, 'invalid_state');
  const entry = typeof key === 'string' ? findEntry(base, key) : null;
  if (!entry) return fail(state, 'not_found');
  if (!isPlain(opts) || !isTime(opts.now)) return fail(state, 'invalid_now');
  const resolution = opts.resolution;
  if (!['delivered', 'not_delivered', 'retry'].includes(resolution))
    return fail(state, 'invalid_resolution');
  if (entry.status !== 'uncertain' && entry.status !== 'in_flight')
    return fail(state, 'not_uncertain');
  const at = effectiveNow(entry, opts.now);
  const attempt = entry.attempts[entry.attempts.length - 1];
  entry.updated_at = at;
  entry.uncertain_since = null;
  if (resolution === 'delivered') {
    attempt.finished_at ??= at;
    attempt.outcome = 'resolved_delivered';
    attempt.error = null;
    entry.status = 'delivered';
    entry.delivered_at = at;
    entry.next_attempt_at = null;
    entry.last_error = null;
  } else {
    attempt.finished_at ??= at;
    attempt.outcome = 'resolved_not_delivered';
    if (entry.attempts.length >= base.config.max_attempts) {
      entry.status = 'dead';
      entry.dead_at = at;
      entry.dead_reason = 'max_attempts_exceeded';
      entry.next_attempt_at = null;
    } else {
      entry.status = 'pending';
      entry.next_attempt_at = at;
    }
  }
  return { ok: true, reason: null, state: base, entry: cloneJson(entry) };
}

// Mark delivered on external confirmation (e.g. duplicate check found
// it, or a 2xx handled outside recordAttempt). Works from pending,
// in_flight, and uncertain; dead entries are not resurrected.
export function markDelivered(state, key, opts = {}) {
  const base = validState(state);
  if (!base) return fail(state, 'invalid_state');
  const entry = typeof key === 'string' ? findEntry(base, key) : null;
  if (!entry) return fail(state, 'not_found');
  if (!isPlain(opts) || !isTime(opts.now)) return fail(state, 'invalid_now');
  if (entry.status === 'delivered')
    return { ok: true, reason: null, state, entry: cloneJson(entry), deduped: true };
  if (entry.status === 'dead') return fail(state, 'already_dead');
  if (entry.status === 'uncertain' || entry.status === 'in_flight')
    return resolveUncertain(state, key, { now: opts.now, resolution: 'delivered' });
  const at = effectiveNow(entry, opts.now);
  entry.status = 'delivered';
  entry.delivered_at = at;
  entry.next_attempt_at = null;
  entry.updated_at = at;
  entry.last_error = null;
  return { ok: true, reason: null, state: base, entry: cloneJson(entry) };
}

// --- serialize / deserialize ----------------------------------------------
// Serialize throws on an invalid state rather than silently dropping
// sends. Deserialize never throws: garbage fails closed to an empty
// state with a named reason — callers must check `ok` and must not
// overwrite a stored outbox with the empty state on failure.

export function serializeOutboxState(state) {
  const base = validState(state);
  if (!base) throw new TypeError('invalid outbox state');
  return JSON.stringify(base);
}

export function deserializeOutboxState(input) {
  const empty = reason => ({ ok: false, reason, state: emptyOutboxState() });
  try {
    let data = input;
    if (typeof input === 'string') {
      try { data = JSON.parse(input); } catch { return empty('invalid_json'); }
    }
    if (!isPlain(data)) return empty('invalid_type');
    if (data.version !== OUTBOX_STATE_VERSION
      && 'version' in data) return empty('version_mismatch');
    const state = validState(data);
    if (!state) return empty('invalid_shape');
    return { ok: true, reason: null, state };
  } catch {
    return empty('invalid_shape');
  }
}

export const serializeOutbox = serializeOutboxState;
export const deserializeOutbox = deserializeOutboxState;
