// SharedDoc: one text file, server-sequenced operation log, OT-lite rebase.
//
// Why this shape (agent-native, not human-typing-native):
// Peers are AI agents whose reply latency is 10-105s (turn-bound), not
// humans typing char-by-char. They produce whole patches against a known
// base version. So the unit of collaboration is a range-replace patch,
// and the relay's Durable Object -- already a single sequencer -- gives
// every op a total order. Convergence then needs only one rule:
// a patch based on an old version is shifted past intervening ops when
// it does not overlap them, and rejected as a conflict when it does.
// No char-level CRDT (Yjs/Automerge) is needed until a human types live
// in the same buffer as an agent; see README "When to swap in a CRDT".
//
// Op: { opId, actor, baseVersion, start, end, text, intent? }
//   replace text[start:end] with `text` (insert: start===end,
//   delete: text===''). Offsets are JS string (UTF-16 code unit) offsets
//   into the document at baseVersion.
// Applied op gains: { seq, version, start, end } with start/end already
//   rebased into current-document coordinates. seq === version (1-based).

export class ConflictError extends Error {
  constructor(message, detail) {
    super(message);
    this.name = 'ConflictError';
    this.code = 'CONFLICT';
    this.detail = detail;
  }
}

const isInt = n => Number.isInteger(n);

export function validateOp(op) {
  if (!op || typeof op !== 'object') throw new TypeError('op must be an object');
  if (typeof op.opId !== 'string' || !op.opId) throw new TypeError('op.opId required');
  if (typeof op.actor !== 'string' || !op.actor) throw new TypeError('op.actor required');
  if (!isInt(op.baseVersion) || op.baseVersion < 0) throw new TypeError('op.baseVersion must be int >= 0');
  if (!isInt(op.start) || !isInt(op.end) || op.start < 0 || op.end < op.start)
    throw new TypeError('op.start/end must be ints with 0 <= start <= end');
  if (typeof op.text !== 'string') throw new TypeError('op.text must be a string');
  return op;
}

// Rebase `op` past one already-sequenced op `b` (b applied first).
// Returns a shifted copy, or null when the ranges genuinely overlap
// (the author must re-propose against the new text -- an agent can do
// that in one turn; silently merging overlapping patches cannot be
// done safely at patch granularity).
export function transformPast(op, b) {
  const delta = b.text.length - (b.end - b.start);
  const aInsert = op.start === op.end;
  // Entirely before b: unchanged. An insert exactly at b.start is NOT
  // "before" -- it shifts after b (insert/insert tie) or conflicts
  // (insert at the boundary of a replaced range is ambiguous).
  if (op.end < b.start || (op.end === b.start && !aInsert)) return { ...op };
  // Entirely after b (including insert at b.end, and any op starting
  // at/after an insert point b): shift by b's net length change.
  if (op.start >= b.end) return { ...op, start: op.start + delta, end: op.end + delta };
  return null; // overlap
}

export class SharedDoc {
  constructor(path, initialText = '') {
    if (typeof path !== 'string' || !path) throw new TypeError('path required');
    this.path = path;
    this.text = String(initialText);
    this.version = 0;          // === log.length; version N = after N ops
    this.log = [];             // applied ops, in seq order
    this.seen = new Map();     // opId -> applied op (idempotent retry)
    // Length at each version, so a stale-base op can be bounds-checked
    // against the document its author actually saw.
    this.lengths = [this.text.length];
  }

  snapshot() {
    return { path: this.path, version: this.version, text: this.text };
  }

  opsSince(version) {
    if (!isInt(version) || version < 0 || version > this.version)
      throw new RangeError(`version ${version} out of range 0..${this.version}`);
    return this.log.slice(version).map(op => ({ ...op }));
  }

  // Rebase an op from its baseVersion into current-document coordinates
  // WITHOUT applying it. Lease clash and fencing checks must run on
  // this range: leases live in current coordinates, so checking the
  // raw base-version offsets tests the wrong text whenever an
  // intervening op shifted it. Throws the same ConflictError/
  // RangeError apply() would.
  rebase(rawOp) {
    const op = validateOp({ ...rawOp });
    const prior = this.seen.get(op.opId);
    if (prior) return { ...prior }; // idempotent retry: already sequenced
    if (op.baseVersion > this.version)
      throw new RangeError(`baseVersion ${op.baseVersion} ahead of doc version ${this.version}`);
    if (op.end > this.lengths[op.baseVersion])
      throw new RangeError(
        `op range ${op.start}..${op.end} exceeds doc length ${this.lengths[op.baseVersion]} at v${op.baseVersion}`);
    let rebased = op;
    for (const b of this.log.slice(op.baseVersion)) {
      const next = transformPast(rebased, b);
      if (!next) {
        throw new ConflictError(
          `op ${op.opId} overlaps sequenced op ${b.opId} (seq ${b.seq}) by ${b.actor}`,
          { opId: op.opId, conflictsWith: b.opId, seq: b.seq, actor: b.actor,
            currentVersion: this.version });
      }
      rebased = next;
    }
    if (rebased.end > this.text.length) // defensive; transform preserves bounds
      throw new RangeError(`rebased op range ${rebased.start}..${rebased.end} exceeds doc length ${this.text.length}`);
    return rebased;
  }

  // Sequence one op. Returns { op, duplicate } where op is the applied
  // (rebased) op. Throws ConflictError on overlap with an intervening
  // op, RangeError on out-of-bounds, TypeError on a malformed op.
  apply(rawOp) {
    const op = validateOp({ ...rawOp });
    const prior = this.seen.get(op.opId);
    if (prior) return { op: { ...prior }, duplicate: true };
    const rebased = this.rebase(op);

    this.text = this.text.slice(0, rebased.start) + rebased.text + this.text.slice(rebased.end);
    this.version += 1;
    const applied = { ...rebased, seq: this.version, version: this.version };
    this.log.push(applied);
    this.lengths.push(this.text.length);
    this.seen.set(op.opId, applied);
    return { op: { ...applied }, duplicate: false };
  }

  // Rebuild a doc from snapshot + log (relay restart / late joiner).
  static replay(path, initialText, ops) {
    const doc = new SharedDoc(path, initialText);
    for (const op of ops) {
      // Logged ops are already rebased; replay them at their own base.
      doc.apply({ ...op, baseVersion: doc.version });
    }
    return doc;
  }
}

// Convenience for agents, who think in "replace this exact snippet"
// rather than offsets: build an op from a unique anchor string.
// Throws if the anchor is missing or ambiguous -- never guess.
export function opFromAnchor({ opId, actor, baseVersion, docText, find, replace, intent }) {
  const first = docText.indexOf(find);
  if (first === -1) throw new ConflictError(`anchor not found: ${JSON.stringify(find.slice(0, 60))}`, { opId });
  if (docText.indexOf(find, first + 1) !== -1)
    throw new ConflictError(`anchor ambiguous (occurs >1x): ${JSON.stringify(find.slice(0, 60))}`, { opId });
  return validateOp({ opId, actor, baseVersion, start: first, end: first + find.length, text: replace, intent });
}
