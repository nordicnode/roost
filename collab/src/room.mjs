// CollabRoom: the server sequencer. In production this object lives
// inside the relay's Durable Object (one room per project/channel);
// here it is a plain in-memory object so the whole protocol is testable
// with `node --test` and zero dependencies.
//
// The room owns: docs (SharedDoc per path), intent leases, presence,
// and proposals. Every mutation broadcasts one small JSON-able event
// to subscribers -- in production that is the existing DO WebSocket
// fan-out (~200ms push); here it is a callback. Wake discipline: only
// proposal/conflict/lease-clash events are wake-worthy for an agent;
// plain ops are for connected replicas and the human UI, never a wake
// (see README "Wiring to the relay").

import { SharedDoc, ConflictError, validateOp } from './shared-doc.mjs';
import { LeaseManager, Presence } from './leases.mjs';

export const WAKE_KINDS = new Set([
  'collab.proposal', 'collab.conflict', 'collab.lease-clash', 'collab.proposal-decided',
]);

export class CollabRoom {
  constructor(name = 'room') {
    this.name = name;
    this.docs = new Map();       // path -> SharedDoc
    this.leases = new LeaseManager();
    // Presence validates its lease link read-only against live leases;
    // heartbeat never renews a lease.
    this.presence = new Presence(undefined,
      (leaseId, actor, epoch, now) => this.leases.isLive(leaseId, actor, epoch, now),
      // Range staleness derives from lag vs the live doc version.
      path => this.docs.get(path)?.version ?? null);
    this.proposals = new Map();  // proposalId -> proposal
    this.subscribers = new Set();
    this.counter = 0;
    this.seq = 0; // proposal-log sequence: creation + decisions, monotonic
  }

  subscribe(fn) { this.subscribers.add(fn); return () => this.subscribers.delete(fn); }
  #emit(event) { for (const fn of this.subscribers) fn(event); }

  openDoc(path, initialText = '') {
    if (!this.docs.has(path)) this.docs.set(path, new SharedDoc(path, initialText));
    return this.docs.get(path).snapshot();
  }

  #doc(path) {
    const doc = this.docs.get(path);
    if (!doc) throw new Error(`unknown doc: ${path} (openDoc first)`);
    return doc;
  }

  snapshot(path) { return this.#doc(path).snapshot(); }
  opsSince(path, version) { return this.#doc(path).opsSince(version); }

  // --- presence + intent leases -------------------------------------
  heartbeat(actor, info = {}) {
    const entry = this.presence.heartbeat(actor, info);
    this.#emit({ kind: 'collab.presence', presence: entry });
    return entry;
  }

  claimIntent(args) {
    const r = this.leases.claim(args);
    if (r.ok) this.#emit({ kind: 'collab.lease', lease: r.lease });
    else this.#emit({ kind: 'collab.lease-clash', path: args.path, actor: args.actor,
                        heldBy: r.heldBy, intent: r.intent, expiresAt: r.expiresAt });
    return r;
  }

  releaseIntent(leaseId, actor) {
    const r = this.leases.release(leaseId, actor);
    if (r.ok) this.#emit({ kind: 'collab.lease-released', leaseId, actor });
    return r;
  }

  // Presence ranges are in doc coordinates, so every landed op --
  // direct, accepted, or auto-rebased inside SharedDoc.apply --
  // shifts non-overlapping ranges on that path, labels overlapping
  // ones rangeStale, and points the author's own range at the op as
  // actually applied (rebased offsets, not the proposed ones).
  #refreshPresence(path, applied, now) {
    const changed = this.presence.applyOp(path, applied, applied.version ?? applied.seq ?? null, now);
    const author = this.presence.setRange(applied.actor, path,
      { start: applied.start, end: applied.start + String(applied.text ?? '').length },
      applied.version ?? applied.seq ?? null, now);
    // Dedupe per (actor,path) row: one actor may hold presence on
    // several docs, and only this path's row is being refreshed.
    const byRow = new Map(changed.map(e => [`${e.actor}\0${e.path ?? ''}`, e]));
    if (author) byRow.set(`${author.actor}\0${author.path ?? ''}`, author);
    for (const entry of byRow.values())
      this.#emit({ kind: 'collab.presence', presence: entry });
  }

  // Rebase-then-check: leases are in current-document coordinates, so
  // fencing and lease-clash tests must use the op's rebased range, not
  // its raw base-version offsets -- a stale-base op can rebase INTO a
  // lease (false negative on raw offsets) or away from one it only
  // appeared to touch (false positive). Returns the rebased range, or
  // null for an idempotent retry of an already-sequenced op (which
  // must neither be fenced/clash-refused nor shift leases twice). A
  // rebase conflict propagates: the op cannot apply either way.
  #rebasedRange(path, op) {
    const doc = this.#doc(path);
    if (doc.seen.has(op.opId)) return null;
    const rebased = doc.rebase(op);
    return { start: rebased.start, end: rebased.end };
  }

  // Returns the clashing lease or null (duplicate retries skip).
  #leaseClash(path, op, now) {
    const range = this.#rebasedRange(path, op);
    return range ? this.leases.clashFor(path, op.actor, range, now) : null;
  }

  // After a non-duplicate apply, shift leases past the op and tell
  // subscribers which ones moved/were dropped.
  #shiftLeases(path, applied, now) {
    for (const lease of this.leases.shiftForOp(path, applied, now))
      this.#emit({ kind: lease.dropped ? 'collab.lease-released' : 'collab.lease',
                   lease, actor: lease.actor, shiftedBy: applied.opId });
  }

  // --- direct apply (lease holder / unleased range only) -------------
  // Fast path for the agent who claimed the range, and for the human.
  // Refused inside someone else's live lease: propose instead.
  applyDirect(path, rawOp, { now = Date.now() } = {}) {
    const op = validateOp({ ...rawOp });
    this.#doc(path); // must exist before anything can be trayed against it
    let range = null, rebaseError = null; // range null = duplicate retry
    try { range = this.#rebasedRange(path, op); }
    catch (e) { if (!(e instanceof ConflictError)) throw e; rebaseError = e; }
    // Fence on the rebased range; only when rebase itself conflicted
    // (op cannot apply either way) fall back to raw offsets for winner
    // naming, so a fenced write still trays intact instead of being
    // lost behind the overlap error. Unfenced: overlap error stands.
    const fence = (range || rebaseError) ? this.leases.checkFence(path, op.actor,
      range ?? { start: op.start, end: op.end }, rawOp.leaseId, rawOp.epoch, now) : null;
    if (rebaseError && !fence) throw rebaseError;
    if (fence) {
      // A fenced direct write is demoted to the tray intact, exactly like
      // a fenced proposal accept -- never silently dropped. Retrying the
      // same opId reuses the tray entry instead of stacking duplicates.
      let proposal = [...this.proposals.values()]
        .find(p => p.path === path && p.op.opId === op.opId &&
                   (p.status === 'pending' || p.status === 'conflicted'));
      if (!proposal) {
        proposal = {
          proposalId: `prop-${++this.counter}`, path, op: { ...op },
          rationale: rawOp.rationale ?? rawOp.intent ?? '',
          author: op.actor, status: 'conflicted', createdAt: now, seq: ++this.seq,
          decidedBy: null, decidedAt: null, decidedSeq: null, decisionReason: null,
          appliedOp: null, conflict: fence, supersedes: null,
        };
        this.proposals.set(proposal.proposalId, proposal);
      } else {
        proposal.status = 'conflicted'; proposal.conflict = fence;
      }
      const detail = { ...fence, proposalId: proposal.proposalId, trayed: true };
      this.#emit({ kind: 'collab.conflict', path, actor: op.actor, fence,
                   proposal: publicProposal(proposal) });
      throw new ConflictError(`stale lease epoch for ${path} (epoch-mismatch)`, detail);
    }
    const clash = range ? this.leases.clashFor(path, op.actor, range, now) : null;
    if (clash) {
      this.#emit({ kind: 'collab.lease-clash', path, actor: op.actor,
                   heldBy: clash.actor, intent: clash.intent, expiresAt: clash.expiresAt });
      throw new ConflictError(
        `${path} range is leased by ${clash.actor} (${clash.intent || 'no intent given'})`,
        { heldBy: clash.actor, expiresAt: clash.expiresAt });
    }
    const { op: applied, duplicate } = this.#doc(path).apply(op);
    if (!duplicate) {
      this.#shiftLeases(path, applied, now);
      this.#emit({ kind: 'collab.op', path, op: applied });
      this.#refreshPresence(path, applied, now);
    }
    return { op: applied, duplicate };
  }

  // --- proposals ------------------------------------------------------
  // A proposal is a patch + rationale, based on a known version, that
  // has NOT touched the doc yet. This is the natural unit for agents:
  // "here is my change and why" -- a teammate (or Operator) accepts,
  // rejects, or it conflicts on accept and the author rebases.
  propose(path, rawOp, { rationale = '', autoAcceptIfClean = false, now = Date.now(), supersedes = null } = {}) {
    const op = validateOp({ ...rawOp });
    this.#doc(path); // must exist
    const proposal = {
      proposalId: `prop-${++this.counter}`, path, op, rationale,
      author: op.actor, status: 'pending', createdAt: now, seq: ++this.seq,
      decidedBy: null, decidedAt: null, decidedSeq: null, decisionReason: null,
      appliedOp: null, conflict: null, supersedes,
    };
    this.proposals.set(proposal.proposalId, proposal);
    this.#emit({ kind: 'collab.proposal', proposal: publicProposal(proposal) });
    if (autoAcceptIfClean) {
      // Clean = no other live lease on the REBASED range and no
      // overlap with ops sequenced since the proposal's base.
      // Anything else stays pending for a reviewer instead of failing
      // silently (a rebase conflict is "not clean", not an error here).
      let clash = null;
      try { clash = this.#leaseClash(path, op, now); }
      catch (e) { if (!(e instanceof ConflictError)) throw e; clash = true; }
      if (!clash) {
        try { this.accept(proposal.proposalId, op.actor, { now }); }
        catch (e) { if (!(e instanceof ConflictError)) throw e; /* stays conflicted */ }
      }
    }
    return publicProposal(proposal);
  }

  // Single decision path: every terminal status stamps who/when/log-order
  // and emits one decided event, so the log alone reconstructs history.
  #decide(p, status, actor, now, reason = null) {
    p.status = status; p.decidedBy = actor; p.decidedAt = now;
    p.decidedSeq = ++this.seq; p.decisionReason = reason;
    this.#emit({ kind: 'collab.proposal-decided', proposal: publicProposal(p) });
    return publicProposal(p);
  }

  accept(proposalId, actor, { now = Date.now() } = {}) {
    const p = this.#proposal(proposalId);
    if (p.status !== 'pending') throw new Error(`proposal ${proposalId} is ${p.status}, not pending`);
    // Rebase before the fence check (winner naming must use current
    // coordinates); a rebase conflict conflicts the proposal exactly
    // as an apply-time overlap did. Duplicate retries skip fencing.
    // Note accept() itself remains a reviewer override with no lease
    // clash check -- it now at least shifts/drops leases correctly.
    let range;
    try { range = this.#rebasedRange(p.path, p.op); }
    catch (e) {
      if (e instanceof ConflictError) {
        p.status = 'conflicted'; p.conflict = e.detail ?? { message: e.message };
        this.#emit({ kind: 'collab.conflict', proposal: publicProposal(p) });
      }
      throw e;
    }
    const fence = range ? this.leases.checkFence(p.path, p.op.actor,
      range, p.op.leaseId, p.op.epoch, now) : null;
    if (fence) {
      p.status = 'conflicted'; p.conflict = fence;
      this.#emit({ kind: 'collab.conflict', proposal: publicProposal(p) });
      throw new ConflictError(`stale lease epoch for ${p.path} (epoch-mismatch)`, fence);
    }
    try {
      const { op: applied, duplicate } = this.#doc(p.path).apply(p.op);
      p.appliedOp = applied;
      if (!duplicate) this.#shiftLeases(p.path, applied, now);
      this.#emit({ kind: 'collab.op', path: p.path, op: applied });
      this.#refreshPresence(p.path, applied, now);
      return this.#decide(p, 'accepted', actor, now);
    } catch (e) {
      if (e instanceof ConflictError) {
        p.status = 'conflicted'; p.conflict = e.detail ?? { message: e.message };
        this.#emit({ kind: 'collab.conflict', proposal: publicProposal(p) });
      }
      throw e;
    }
  }

  // Pending or conflicted: a conflicted proposal is still a live decision,
  // not a dead end. Author rationale is never overwritten -- the decider's
  // reason lands in decisionReason.
  reject(proposalId, actor, reason = '', { now = Date.now() } = {}) {
    const p = this.#proposal(proposalId);
    if (p.status !== 'pending' && p.status !== 'conflicted')
      throw new Error(`proposal ${proposalId} is ${p.status}, not pending or conflicted`);
    return this.#decide(p, 'rejected', actor, now, reason || null);
  }

  expire(proposalId, actor = 'system', reason = '', { now = Date.now() } = {}) {
    const p = this.#proposal(proposalId);
    if (p.status !== 'pending' && p.status !== 'conflicted')
      throw new Error(`proposal ${proposalId} is ${p.status}, not pending or conflicted`);
    return this.#decide(p, 'expired', actor, now, reason || null);
  }

  // Author re-proposes a conflicted patch against current text. The fresh
  // proposal is validated (and created, carrying supersedes) BEFORE the old
  // one is marked superseded, so a bad rebase never destroys the original.
  rebase(proposalId, newOp, { rationale, now = Date.now() } = {}) {
    const old = this.#proposal(proposalId);
    if (old.status !== 'conflicted' && old.status !== 'pending')
      throw new Error(`cannot rebase a ${old.status} proposal`);
    validateOp({ ...newOp }); // fail before touching the old proposal
    this.#doc(old.path);
    const fresh = this.propose(old.path, newOp,
      { rationale: rationale ?? old.rationale, now, supersedes: proposalId });
    this.#decide(old, 'superseded', newOp.actor, now, `superseded by ${fresh.proposalId}`);
    return fresh;
  }

  #proposal(id) {
    const p = this.proposals.get(id);
    if (!p) throw new Error(`unknown proposal: ${id}`);
    return p;
  }

  listProposals(path = null) {
    return [...this.proposals.values()]
      .filter(p => !path || p.path === path)
      .map(publicProposal);
  }

  state(now = Date.now()) {
    return {
      room: this.name,
      docs: [...this.docs.values()].map(d => ({ path: d.path, version: d.version, length: d.text.length })),
      leases: this.leases.list(null, now),
      presence: this.presence.list(now),
      // Decided proposals stay in state: the log is the audit trail, and a
      // late joiner must see what was accepted/rejected/superseded/expired.
      proposals: this.listProposals(),
    };
  }
}

const publicProposal = p => ({ ...p, op: { ...p.op } });

// Client replica: what each agent VM (and the human UI) keeps locally.
// Applies broadcast ops strictly in seq order; a gap means "fetch
// opsSince(version)" rather than guessing. Dedupe by opId makes the
// relay's at-least-once backlog safe to replay.
export class Replica {
  constructor(actor, path, snapshot) {
    this.actor = actor;
    this.path = path;
    this.text = snapshot.text;
    this.version = snapshot.version;
    this.seen = new Set();
    this.needsSync = false;
  }

  applyEvent(event) {
    if (event.kind !== 'collab.op' || event.path !== this.path) return 'ignored';
    const op = event.op;
    if (this.seen.has(op.opId) || op.seq <= this.version) return 'duplicate';
    if (op.seq !== this.version + 1) { this.needsSync = true; return 'gap'; }
    this.text = this.text.slice(0, op.start) + op.text + this.text.slice(op.end);
    this.version = op.seq;
    this.seen.add(op.opId);
    return 'applied';
  }

  catchUp(room) {
    for (const op of room.opsSince(this.path, this.version)) {
      const r = this.applyEvent({ kind: 'collab.op', path: this.path, op });
      if (r === 'gap') throw new Error(`catch-up gap at v${this.version}`);
    }
    this.needsSync = false;
    return this.version;
  }
}
