// Intent leases + presence: who is editing what, until when, and why.
//
// This is the agent-native replacement for a human's visible cursor.
// An agent turn takes 10-105s, so "typing..." tells teammates nothing;
// "agentpeer008 is rewriting parseConfig() in src/config.mjs, lease
// until T+90s, intent: add env override" tells them everything: work
// elsewhere, or propose against a different range.
//
// A lease is advisory coordination, not a hard lock: anyone may still
// *propose* a patch anywhere (proposals are reviewed/rebased), but a
// direct apply into someone else's leased range is refused by the room.
// Leases always expire -- a crashed/wedged agent must never wedge a file.
// `now` is injectable everywhere so tests (and the DO alarm) are exact.

export const DEFAULT_LEASE_TTL_MS = 90_000;   // ~one long agent turn
export const DEFAULT_PRESENCE_TTL_MS = 30_000;

const rangesOverlap = (a, b) => {
  if (!a || !b) return true; // no range = whole file
  return a.start < b.end && b.start < a.end;
};

// Map a lease range past one applied op (op already in current coords:
// replaces [op.start,op.end) with op.text). Lease ranges are offsets
// into the current document, so every sequenced op must shift them or
// they silently point at the wrong text. Returns the new range, or
// null when the op destroyed the whole leased range (lease is dropped
// rather than left guarding unrelated text).
//   op before lease (incl. insert at lease.start): shift both ends
//   op after lease  (incl. insert at lease.end):   unchanged
//   op inside lease: end moves by delta (lease covers the edit)
//   partial overlap: shrink to the surviving portion
export function transformRangePastOp(range, op) {
  if (!range) return null; // whole-file lease: stays whole-file (caller keeps null)
  const delta = op.text.length - (op.end - op.start);
  const { start: s, end: e } = range;
  if (op.end <= s) return { start: s + delta, end: e + delta };
  if (op.start >= e) return { start: s, end: e };
  if (op.start >= s && op.end <= e) return { start: s, end: e + delta };
  // Partial overlap / op swallows part or all of the lease.
  const newStart = s < op.start ? s : op.start + op.text.length;
  const newEnd = e > op.end ? e + delta : op.start;
  if (newEnd <= newStart) return null; // nothing of the lease survives
  return { start: newStart, end: newEnd };
}

export class LeaseManager {
  constructor() {
    this.leases = new Map(); // leaseId -> lease
    this.counter = 0;
    this.epochCounter = 0; // monotonic fencing epoch, bumped per new lease
  }

  #live(now) {
    for (const [id, l] of this.leases) if (l.expiresAt <= now) this.leases.delete(id);
    return [...this.leases.values()];
  }

  // Atomic first-writer claim, same spirit as the relay's claim_key:
  // exactly one holder per overlapping range; losers learn who holds it
  // and why, instead of discovering the collision at merge time.
  claim({ path, actor, intent = '', range = null, ttlMs = DEFAULT_LEASE_TTL_MS, now = Date.now() }) {
    if (!path || !actor) throw new TypeError('claim requires path and actor');
    if (range && !(Number.isInteger(range.start) && Number.isInteger(range.end) && range.end >= range.start))
      throw new TypeError('range must be {start,end} ints with end >= start');
    const clash = this.#live(now).find(l =>
      l.path === path && l.actor !== actor && rangesOverlap(l.range, range));
    if (clash) {
      return { ok: false, heldBy: clash.actor, intent: clash.intent,
               range: clash.range, expiresAt: clash.expiresAt,
               leaseId: clash.leaseId, epoch: clash.epoch };
    }
    // Re-claim by the same actor on an overlapping range renews in place.
    const mine = this.#live(now).find(l =>
      l.path === path && l.actor === actor && rangesOverlap(l.range, range));
    if (mine) {
      mine.intent = intent || mine.intent;
      mine.range = range ?? mine.range;
      mine.expiresAt = now + ttlMs;
      return { ok: true, lease: { ...mine }, renewed: true };
    }
    const lease = { leaseId: `lease-${++this.counter}`, path, actor, intent,
                    range, epoch: ++this.epochCounter,
                    claimedAt: now, expiresAt: now + ttlMs };
    this.leases.set(lease.leaseId, lease);
    return { ok: true, lease: { ...lease }, renewed: false };
  }

  renew(leaseId, actor, { ttlMs = DEFAULT_LEASE_TTL_MS, now = Date.now() } = {}) {
    const l = this.leases.get(leaseId);
    if (!l || l.expiresAt <= now) return { ok: false, error: 'lease gone or expired' };
    if (l.actor !== actor) return { ok: false, error: `held by ${l.actor}` };
    l.expiresAt = now + ttlMs;
    return { ok: true, lease: { ...l } };
  }

  release(leaseId, actor) {
    const l = this.leases.get(leaseId);
    if (!l) return { ok: false, error: 'no such lease' };
    if (l.actor !== actor) return { ok: false, error: `held by ${l.actor}` };
    this.leases.delete(leaseId);
    return { ok: true };
  }

  // Would a direct apply by `actor` into [start,end) of `path` step on
  // someone else's live lease? Returns the clashing lease or null.
  clashFor(path, actor, range, now = Date.now()) {
    return this.#live(now).find(l =>
      l.path === path && l.actor !== actor && rangesOverlap(l.range, range)) ?? null;
  }

  // Shift every live lease on `path` past an applied op, so ranges keep
  // pointing at the text their holder claimed. Whole-file leases are
  // untouched; a lease whose range was wholly replaced is dropped.
  // Returns the leases that moved or were dropped (for broadcast).
  shiftForOp(path, appliedOp, now = Date.now()) {
    const changed = [];
    for (const l of this.#live(now)) {
      if (l.path !== path || !l.range) continue;
      const next = transformRangePastOp(l.range, appliedOp);
      if (next === null) {
        this.leases.delete(l.leaseId);
        changed.push({ ...l, range: null, dropped: true });
      } else if (next.start !== l.range.start || next.end !== l.range.end) {
        l.range = next;
        changed.push({ ...l, range: { ...next } });
      }
    }
    return changed;
  }

  list(path = null, now = Date.now()) {
    return this.#live(now)
      .filter(l => !path || l.path === path)
      .map(l => ({ ...l }));
  }

  // Fencing check for a write carrying leaseId+epoch. Checked
  // regardless of actor: same owner reclaiming after expiry gets a
  // new leaseId+epoch, so a delayed write with the old pair is
  // fenced (epoch-mismatch) even though owner matches. Only a newer
  // OVERLAPPING lease is named as winner; disjoint claims never fence.
  // Returns null if the write may land, else a detail object.
  checkFence(path, actor, range, leaseId, epoch, now = Date.now()) {
    if (leaseId === undefined && epoch === undefined) return null;
    const live = this.#live(now);
    const mine = live.find(l => l.leaseId === leaseId);
    if (mine && mine.actor === actor && mine.epoch === epoch && mine.path === path) return null;
    const winner = live.filter(l => l.path === path && rangesOverlap(l.range, range)
        && (epoch === undefined || l.epoch > epoch))
      .sort((a, b) => b.epoch - a.epoch)[0] ?? mine ?? null;
    return { reason: 'epoch-mismatch', leaseId: leaseId ?? null, epoch: epoch ?? null,
      winningLeaseId: winner?.leaseId ?? null, winningEpoch: winner?.epoch ?? null,
      winningHolder: winner?.actor ?? null, winningIntent: winner?.intent ?? null,
      expiresAt: winner?.expiresAt ?? null };
  }

  // Read-only liveness check for the presence lease link. Never
  // renews. Epoch compared only when the lease carries one (fencing
  // slice stamps it); actor must match, so presence can never display
  // someone else's lease as its own.
  isLive(leaseId, actor, epoch, now = Date.now()) {
    const l = this.leases.get(leaseId);
    if (!l || l.expiresAt <= now || l.actor !== actor) return false;
    return l.epoch === epoch;
  }
}

// Presence: lightweight "I am here, looking at this" heartbeat, the
// collab analogue of the relay's presence/typing/seen. Expires on read,
// exactly like relay typing. Cursor/selection are for the human UI;
// agents mostly set file + intent.
//
// Presence TTL (30s) is independent of the lease TTL (90s canonical):
// a heartbeat refreshes presence only and NEVER renews a lease --
// renewing is an explicit claim/renew, so a chatty-but-stuck agent
// cannot hold a range forever just by heartbeating. The optional
// leaseId/epoch link is display/correlation only (which lease this
// presence is working under); it grants nothing and fencing still
// checks epoch in apply, regardless of actor.
//
// Presence is per open doc (007 repro, 2026-12-24): rows are keyed
// actor+path, so a caret on a second doc never stomps the first.
// Pathless presence (no path, or explicit null) is its own row and
// neither refreshes nor clears per-doc rows -- except pathless
// `idle`, which is the agent going away and clears every row (then
// leaves the idle pathless row, matching the relay). TTL, idle and
// range staleness are all per row.
export const PRESENCE_STATUSES = new Set(['idle', 'thinking', 'editing', 'testing', 'blocked']);

const presenceKey = (actor, path) => `${actor}\0${path ?? ''}`;

export class Presence {
  // leaseValidator(leaseId, actor, epoch, now) -> bool, read-only.
  // Without one the link is carried as claimed (display only).
  // docVersion(path) -> current doc version or null (Room wires it):
  // rangeStale is derived from version lag, never trusted from the
  // heartbeat alone (008, presence-per-doc/spec.md v5). Without a
  // lookup, or for an unknown doc, a range cannot be shown to lag.
  constructor(ttlMs = DEFAULT_PRESENCE_TTL_MS, leaseValidator = null,
              docVersion = null) {
    if (!(ttlMs > 0)) throw new TypeError('presence ttlMs must be > 0');
    this.ttlMs = ttlMs;
    this.leaseValidator = leaseValidator;
    this.docVersion = docVersion;
    this.byActorPath = new Map(); // presenceKey(actor,path) -> entry
  }

  // Stored/explicit true (overlap) stays true; lag forces true.
  #deriveRangeStale(entry) {
    if (!entry.range) { entry.rangeStale = false; return entry; }
    if (entry.rangeVersion == null || !entry.path
        || !this.docVersion) return entry;
    const v = this.docVersion(entry.path);
    if (v != null && entry.rangeVersion < v) entry.rangeStale = true;
    return entry;
  }

  // A stale/mismatched pair is stripped and marked, never shown live;
  // presence itself survives. Lease expiry therefore clears only the
  // link. Mutates the stored entry so later reads stay stripped.
  #validateLink(entry, now) {
    if (entry.leaseId === null || !this.leaseValidator) {
      if (entry.leaseId !== null) entry.leaseStale = false;
      return entry;
    }
    if (this.leaseValidator(entry.leaseId, entry.actor, entry.epoch, now)) {
      entry.leaseStale = false;
    } else {
      entry.leaseId = null;
      entry.epoch = null;
      entry.leaseStale = true;
    }
    return entry;
  }

  // Partial heartbeats merge into the live row for that (actor,path):
  // a field left undefined keeps its previous value, an explicit null
  // clears it. Merge never crosses docs: a heartbeat with no path is
  // the pathless row, not a keepalive for whichever doc was last.
  // An expired row never resurrects old fields.
  heartbeat(actor, { path, cursor, selection, intent, status, leaseId, epoch, range, rangeVersion, rangeStale, now = Date.now() } = {}) {
    if (!actor) throw new TypeError('actor required');
    if (range !== undefined && range !== null &&
        !(Number.isInteger(range.start) && Number.isInteger(range.end) && range.end >= range.start))
      throw new TypeError('range must be {start,end} ints with end >= start, or null to clear');
    if (rangeVersion !== undefined && rangeVersion !== null &&
        !(Number.isInteger(rangeVersion) && rangeVersion >= 0))
      throw new TypeError('rangeVersion must be a non-negative int or null');
    if (status !== undefined && !PRESENCE_STATUSES.has(status))
      throw new TypeError(`status must be one of ${[...PRESENCE_STATUSES].join('|')}`);
    if ((leaseId === undefined) !== (epoch === undefined) ||
        (leaseId !== undefined && (leaseId === null) !== (epoch === null)))
      throw new TypeError('leaseId and epoch go together (both from claim, or both null to clear)');
    const rowPath = path ?? null;
    const prev = this.byActorPath.get(presenceKey(actor, rowPath));
    const live = prev && prev.expiresAt > now ? prev : null;
    const pick = (v, key, fallback) => v !== undefined ? v : (live ? live[key] : fallback);
    const entry = {
      actor,
      path: rowPath,
      cursor: pick(cursor, 'cursor', null),
      selection: pick(selection, 'selection', null),
      intent: pick(intent, 'intent', ''),
      status: pick(status, 'status', 'idle'),
      leaseId: pick(leaseId, 'leaseId', null),
      epoch: pick(epoch, 'epoch', null),
      leaseStale: leaseId !== undefined ? false : (live ? live.leaseStale ?? false : false),
      // Range is in rangeVersion's coordinates. A sender label is a
      // floor, not the verdict: a fresh range behind the doc version
      // is stale on arrival (#deriveRangeStale below); a carried-over
      // range keeps its label. Clearing the range (explicit null)
      // clears version+label with it.
      range: range !== undefined ? (range ? { ...range } : null)
             : (live?.range ? { ...live.range } : null),
      rangeVersion: range !== undefined
             ? (range ? (rangeVersion ?? null) : null)
             : pick(rangeVersion, 'rangeVersion', null),
      rangeStale: range === null ? false
             : rangeStale !== undefined ? !!rangeStale
             : range !== undefined ? false
             : (live ? live.rangeStale ?? false : false),
      at: now,
      expiresAt: now + this.ttlMs,
    };
    this.#validateLink(entry, now);
    this.#deriveRangeStale(entry);
    // Explicit pathless idle = agent going away: clear every row
    // for the actor, then store the idle pathless row. Idle on a
    // path dims only that doc's row. Merged/defaulted idle (a bare
    // keepalive after an earlier idle) must not re-clear doc rows
    // created since -- only the explicit signal clears.
    if (status === 'idle' && rowPath === null)
      for (const [k, e] of this.byActorPath)
        if (e.actor === actor) this.byActorPath.delete(k);
    this.byActorPath.set(presenceKey(actor, rowPath), entry);
    return cloneEntry(entry);
  }

  // An op landed on `path` (direct apply, accepted proposal, or an
  // auto-rebased patch -- `op` is always in current coordinates, and
  // `version` is the doc version after it). Presence ranges on that
  // path were in pre-op coordinates, so shift them past the op when
  // it does not touch them; when it overlaps, keep the old range but
  // label it rangeStale with its old rangeVersion, never silently
  // present pre-op offsets as current. Ranges on other paths, and
  // actors with no range, are untouched. Returns changed entries.
  applyOp(path, op, version = null, now = Date.now()) {
    if (!op || !Number.isInteger(op.start) || !Number.isInteger(op.end))
      throw new TypeError('applyOp requires an op with int start/end');
    const delta = String(op.text ?? '').length - (op.end - op.start);
    const changed = [];
    for (const e of this.byActorPath.values()) {
      if (e.expiresAt <= now || e.path !== path || !e.range || e.rangeStale) continue;
      // Coords from another version are not shiftable past this op
      // (relay parity): label stale, keep old range/version.
      if (version !== null && e.rangeVersion != null
          && e.rangeVersion !== version - 1) {
        e.rangeStale = true;
        changed.push(cloneEntry(e));
        continue;
      }
      if (op.end <= e.range.start) {
        e.range = { start: e.range.start + delta, end: e.range.end + delta };
        if (version !== null) e.rangeVersion = version;
      } else if (op.start >= e.range.end) {
        if (version !== null) e.rangeVersion = version;
      } else {
        e.rangeStale = true; // range/rangeVersion stay at pre-op coords
      }
      changed.push(cloneEntry(e));
    }
    return changed;
  }

  // Point a live entry at a known-fresh range (e.g. the author's own
  // applied/rebased op) without extending presence TTL. No entry, or
  // an entry on another path, is a no-op: applying a patch must not
  // conjure presence the actor never heartbeated.
  setRange(actor, path, range, rangeVersion = null, now = Date.now()) {
    const e = this.byActorPath.get(presenceKey(actor, path ?? null));
    if (!e || e.expiresAt <= now) return null;
    e.range = range ? { ...range } : null;
    e.rangeVersion = range ? rangeVersion : null;
    e.rangeStale = false;
    return cloneEntry(e);
  }

  // clear(actor) drops every row for the actor; clear(actor, path)
  // drops only that doc's row (path null = the pathless row).
  clear(actor, ...rest) {
    if (rest.length) return this.byActorPath.delete(presenceKey(actor, rest[0] ?? null));
    let dropped = false;
    for (const [k, e] of this.byActorPath)
      if (e.actor === actor) { this.byActorPath.delete(k); dropped = true; }
    return dropped;
  }

  list(now = Date.now()) {
    for (const [k, e] of this.byActorPath)
      if (e.expiresAt <= now) this.byActorPath.delete(k);
    // Revalidate on read: a lease that expired since the heartbeat
    // clears the link (marked stale), presence itself stays.
    // Sorted actor, then path, so multi-row agents list stably.
    return [...this.byActorPath.values()]
      .map(e => cloneEntry(this.#deriveRangeStale(this.#validateLink(e, now))))
      .sort((a, b) => a.actor.localeCompare(b.actor)
        || String(a.path ?? '').localeCompare(String(b.path ?? '')));
  }
}

const cloneEntry = e => ({ ...e, range: e.range ? { ...e.range } : null });
