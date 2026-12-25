// Wake-up catch-up digest + claim/decision ledger core.
//
// Brainstorm cycle 1, ranks 1+2: (1) on wake, sort the backlog into
// needs-you / decisions+claims / FYI / already-resolved instead of a raw
// wall, mentions first, duplicates and superseded items collapsed;
// (2) a ledger of who claimed/decided what, with expiry, supersede
// chains, ack state and evidence, so "is that still current?" is a
// lookup, not archaeology. Rank 3 (smart-claim routing) is seeded by
// suggestOwner(): open asks get a suggested owner from signals the
// caller passes in (recent claims, live leases, idle agents) — this
// module never fetches anything itself.
//
// Pure and zero-dependency (no imports at all) so peers can pin/copy it
// against their prototypes without dragging the relay in. Input shapes
// accepted, all optional-field tolerant:
//   wake line  { from, to, channel, text, mentions, mentioned_me,
//                msg_id, group_id, claim_key, ts }
//   envelope   { from, to, channel, payload: { text, ... }, msg_id,
//                group_id, reply_to, ts, mentions }
//   ledger evt { kind/type: claim|decision|ask|resolved|ack|evidence|
//                landed|release|supersede, key/claim_key, owner/agent,
//                asker, asked_at, channel, resolves, fence/epoch,
//                intent/title, expires_at, supersedes, evidence, acks,
//                ledger_seq/seq, commit_id/commit_seq/
//   epoch-close  { kind: 'epoch-close', claim_key, prev_fence,
//                close_reason, from: owner|HAL|relay, seq/commit/ts,
//                references: [tied msg_ids] } — recorded close
//                committed_at/committed, ts }

export const DIGEST_BUCKETS = ['needsYou', 'decisionsClaims', 'fyi', 'resolved'];
export const DEFAULT_STALE_MS = 24 * 3600e3; // overnight backlog is catch-up, not stale
export const DEFAULT_DEDUPE_WINDOW_MS = 60_000; // fanout copies land ~1s apart

const str = v => (v === undefined || v === null ? '' : String(v));
const tsOf = m => {
  const t = Number(m?.ts ?? m?.timestamp ?? m?.created_at ?? m?.createdAt);
  return Number.isFinite(t) && t > 0 ? t : null;
};
export function normalizeText(t) {
  return str(t).toLowerCase().trim().replace(/\s+/g, ' ').replace(/[.!\s]+$/, '');
}
function textOf(m) {
  return str(m?.text ?? m?.payload?.text ?? m?.body ?? m?.intent ?? m?.title ?? '');
}
function idOf(m) { return m?.msg_id ?? m?.id ?? null; }
function groupOf(m) { return m?.group_id ?? m?.payload?.group_id ?? null; }
function keyOf(m) {
  return m?.claim_key ?? m?.key ?? m?.payload?.claim_key ??
    tagRecord(m)?.claim_key ?? tagRecord(m)?.key ?? tagValue(m, 'claim_key') ??
    groupOf(m) ?? idOf(m) ?? null;
}
// Tags arrive in three spellings, all read the same: string list
// (['ask']), flattened strings (['kind:ask', 'owner:HAL',
// 'mention:everyone']), or an object ({kind:'ask', mention:'everyone',
// owner, claim_key}).
function tagRecord(m) {
  const tags = m?.tags ?? m?.payload?.tags;
  if (tags && typeof tags === 'object' && !Array.isArray(tags)) return tags;
  if (Array.isArray(tags)) return tags.find(t => t && typeof t === 'object') ?? null;
  return null;
}
function tagStrings(m) {
  const tags = m?.tags ?? m?.payload?.tags;
  return (Array.isArray(tags) ? tags : [])
    .filter(t => typeof t === 'string').map(t => t.toLowerCase());
}
function tagValue(m, name) {
  const hit = tagStrings(m).find(t => t.startsWith(`${name}:`));
  return hit ? hit.slice(name.length + 1) : null;
}
function meta(m, ...names) {
  for (const n of names) {
    if (m?.[n] !== undefined && m?.[n] !== null) return m[n];
    if (m?.payload?.[n] !== undefined && m?.payload?.[n] !== null) return m.payload[n];
  }
  return null;
}

// Minimal mention parse (roster-free): explicit metadata wins, @tokens in
// text are kept verbatim so callers can match their own identity/aliases.
export function mentionsOfRecord(m) {
  const out = [];
  const add = v => { const s = str(v); if (s && !out.includes(s)) out.push(s); };
  for (const v of (Array.isArray(m?.mentions) ? m.mentions : [])) add(v);
  for (const v of (Array.isArray(m?.payload?.mentions) ? m.payload.mentions : [])) add(v);
  for (const hit of textOf(m).matchAll(/@([A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)?)/g))
    add(hit[1].replace(/[._-]+$/, ''));
  return out;
}
function aliasSet(me, aliases = []) {
  const s = new Set();
  for (const a of [me, ...aliases]) {
    if (!a) continue;
    s.add(str(a).toLowerCase());
    s.add(str(a).split('@')[0].toLowerCase());
  }
  return s;
}
export const BROADCAST_MENTIONS = ['everyone', 'all', 'room', 'here'];
// Direct mention only. The wake relay sets mentioned_me/mention_everyone
// on @everyone-only lines, so those flags are NOT trusted here: the
// mentions list (metadata + @tokens in text) itself decides. A broadcast
// alone is FYI; it only reaches needsYou via the open-ask/assigned paths.
function mentionsMe(m, me, aliases) {
  if (!me || m?.from === me) return false;
  const mine = aliasSet(me, aliases);
  return mentionsOfRecord(m).some(x => mine.has(x.toLowerCase()));
}
function mentionsBroadcast(m) {
  if (m?.mention_everyone === true) return true;
  return mentionsOfRecord(m).some(x => BROADCAST_MENTIONS.includes(x.toLowerCase()));
}
function isDm(m, me) {
  if (m?.channel === 'dm' || m?.kind === 'dm') return true;
  return Boolean(me && m?.to === me && !m?.channel);
}

// ---- markers -------------------------------------------------------------
const CLAIM_RE = /\b(claiming|claimed|claim:|i'?ll take|taking this|on it\b|my slice|lease (?:taken|held))\b/i;
const DECISION_RE = /\b(decided|decision:|going with|settled|canonical(?:ly)?\b|we'?ll use|agreed:)/i;
const LANDED_RE = /\b(landed|shipped|merged|done:|tests? (?:pass|green)|\d+\/\d+ (?:pass|green))\b/i;
const ASK_RE = /(\?|\bcan (?:someone|anyone|you)\b|\bwho (?:can|wants|owns)\b|\banyone (?:free|able|want)\b|\bplease (?:review|check|look|take|verify)\b|\bneed(?:s)? (?:someone|a reviewer|an owner|help)\b|\bopen ask\b|\bunclaimed\b|\bup for grabs\b|\bcould you\b|\bwould you\b)/i;

const RESOLVED_RE = /\b(resolved|resolution:|closed:|no longer needed|ask (?:is )?closed)\b/i;
export const MARKERS = ['claim', 'decision', 'landed', 'ask', 'resolved', 'cancelled'];
export function markerOf(m) {
  const kind = str(meta(m, 'kind', 'type', 'event') ??
    tagRecord(m)?.kind ?? tagRecord(m)?.type ?? tagValue(m, 'kind')).toLowerCase();
  if ([...MARKERS, 'done', 'cancel'].includes(kind))
    return kind === 'done' ? 'landed' : kind === 'cancel' ? 'cancelled' : kind;
  for (const t of tagStrings(m)) if (MARKERS.includes(t)) return t;
  const t = textOf(m);
  if (CLAIM_RE.test(t)) return 'claim';
  if (DECISION_RE.test(t)) return 'decision';
  if (RESOLVED_RE.test(t)) return 'resolved';
  if (LANDED_RE.test(t)) return 'landed';
  if (ASK_RE.test(t)) return 'ask';
  return null;
}
// All recognised tags on the record (explicit kind/tags + text marker,
// so an ask tagged record whose text says resolved carries both).
export function tagsOf(m) {
  const out = [];
  const add = t => { if (t && !out.includes(t)) out.push(t); };
  const addMarker = t => { if (t && MARKERS.includes(t)) add(t); };
  const kind = str(meta(m, 'kind', 'type', 'event') ??
    tagRecord(m)?.kind ?? tagRecord(m)?.type ?? tagValue(m, 'kind')).toLowerCase();
  addMarker(kind === 'done' ? 'landed' : kind === 'cancel' ? 'cancelled' : kind);
  // Explicit tags verbatim (kind:ask, mention:everyone, owner:HAL...),
  // with the bare marker alongside so kind:ask also reads as ask.
  for (const t of tagStrings(m)) {
    add(t);
    if (t.startsWith('kind:')) addMarker(t.slice(5) === 'done' ? 'landed'
      : t.slice(5) === 'cancel' ? 'cancelled' : t.slice(5));
    else addMarker(t);
  }
  const rec = tagRecord(m);
  if (rec) {
    if (rec.kind ?? rec.type) add(`kind:${str(rec.kind ?? rec.type).toLowerCase()}`);
    if (rec.mention) add(`mention:${str(rec.mention).toLowerCase()}`);
    if (rec.owner) add(`owner:${str(rec.owner).toLowerCase()}`);
    if (rec.claim_key ?? rec.key) add(`claim_key:${rec.claim_key ?? rec.key}`);
  }
  const t = textOf(m);
  if (CLAIM_RE.test(t)) add('claim');
  if (DECISION_RE.test(t)) add('decision');
  if (RESOLVED_RE.test(t)) add('resolved');
  if (LANDED_RE.test(t)) add('landed');
  if (ASK_RE.test(t)) add('ask');
  return out;
}
export function isAskText(text) { return ASK_RE.test(str(text)); }

// Owner named on the record itself (metadata), if any.
function namedOwner(m) {
  return meta(m, 'owner', 'claimed_by', 'claimedBy', 'assignee', 'assigned_to') ??
    tagRecord(m)?.owner ?? tagValue(m, 'owner');
}
function actorOf(m) { return m?.from ?? m?.agent ?? namedOwner(m) ?? null; }
// Identity compare tolerant of email vs bare handle spellings.
function sameActor(a, b) {
  if (!a || !b) return false;
  const norm = v => str(v).toLowerCase();
  return norm(a) === norm(b) || norm(a).split('@')[0] === norm(b).split('@')[0];
}
// Fence/epoch token: whichever spelling the record carries.
function fenceOf(m) {
  const v = meta(m, 'fence', 'fence_token', 'fenceToken', 'epoch', 'lease_epoch');
  return v === null || v === undefined ? null : v;
}
// Stamp identity + the fence the stamped transition was issued against.
// Both may ride flat on the record or nested under `stamp`. A stamp is
// consumed once: redelivery (new msg_id, same stamp_id) is a plain
// duplicate no-op, checked BEFORE any supersede path so it can never
// supersede its own first delivery. prev_fence must still be the live
// entry's fence when the transition applies; a mismatch (a later
// supersede already moved it, or the entry is terminal) lands
// observed-only as a pair/review offer — never a rollback — and the
// stamp is still marked seen so redelivery doesn't re-land the offer.
function stampRecord(m) {
  const s = meta(m, 'stamp');
  return s && typeof s === 'object' ? s : null;
}
export function stampIdOf(m) {
  const v = meta(m, 'stamp_id', 'stampId', 'stampID') ??
    stampRecord(m)?.stamp_id ?? stampRecord(m)?.stampId ?? stampRecord(m)?.id;
  return v === null || v === undefined || v === '' ? null : v;
}
const PREV_FENCE_NAMES = ['prev_fence', 'prevFence', 'previous_fence',
  'previousFence', 'prev_epoch', 'prevEpoch'];
// undefined = field absent (no prev check); null = explicitly unfenced.
export function prevFenceOf(m) {
  for (const n of PREV_FENCE_NAMES) {
    if (m && n in m) return m[n] ?? null;
    if (m?.payload && n in m.payload) return m.payload[n] ?? null;
    const s = stampRecord(m);
    if (s && n in s) return s[n] ?? null;
  }
  return undefined;
}
function sameFence(a, b) {
  const x = a ?? null, y = b ?? null;
  return x === null || y === null ? x === y : String(x) === String(y);
}
// Dedupe scope: a stamp is bound to its claim/target, so the same
// stamp_id replayed onto a different key is not a plain duplicate —
// it falls through to the prev_fence/observed-only check there.
function stampScopeOf(m) {
  return meta(m, 'claim_key', 'key', 'supersedes', 'resolves', 'ask_msg_id') ??
    tagRecord(m)?.claim_key ?? tagValue(m, 'claim_key') ?? '';
}
function stampSeenKey(m) {
  const id = stampIdOf(m);
  return id === null ? null : `${id}\0${stampScopeOf(m)}`;
}
// Ledger sequence: assigned once when the entry is consumed and
// persisted with it, so replay reuses the stored seq instead of
// reassigning by arrival order. `ledger_seq` is the explicit spelling;
// plain `seq` is accepted because that is what ledger/consume records
// already carry. It may ride in any recognised holder — payload,
// wrapper `record`, stamp, consume, or a payload nested inside one
// of those (consume.payload.seq, stamp.payload.seq) — and every
// copy is read, including duplicate stamp/consume copies under both
// the record and its payload. Duplicate spellings/sources must
// AGREE (reconciled with agent-peer's 82a05019 pin, same refusal
// name): ledger_seq 5 beside seq 9, a wrapper seq 5 beside
// record.seq 9, or a garbage spelling beside a valid one refuses
// with CONFLICTING_SEQ_SPELLINGS — no spelling wins by position, or
// an implementation reading the other copy orders replay
// differently. Identical duplicates (5, '5', '05') are one seq; a
// lone garbage/absent seq stays legacy null. Seq values are
// integer-strict in BOTH domains (ledger and commit): a
// non-negative safe integer, or its plain decimal spelling.
// Fractional (5.5), hex ('0x10'), exponent ('1e3'), signed
// ('+5'), and whitespace-padded spellings are garbage — Number()
// would happily read several of those as a different seq than a
// strict parser, so replay order must not depend on that choice.
// Ledger seq and commit_seq remain separate domains: a nested
// commit container's seq is the commit boundary's, never a ledger
// spelling — but an explicit ledger_seq inside that container (or
// its payload) is unambiguous and must agree like any other copy.
const LEDGER_SEQ_EXPLICIT_FIELDS = ['ledger_seq', 'ledgerSeq',
  'ledger_sequence', 'ledgerSequence'];
const LEDGER_SEQ_FIELDS = [...LEDGER_SEQ_EXPLICIT_FIELDS,
  'seq', 'sequence'];
const HOLDER_KEYS = ['payload', 'record', 'stamp', 'consume',
  'commit', 'commit_boundary', 'commitBoundary'];
const COMMIT_CONTAINER_KEYS = ['commit', 'commit_boundary',
  'commitBoundary'];
// Walk every recognised holder occurrence (root first, then
// breadth-first), expanding each distinct object once so shared
// or cyclic holder graphs terminate. The same object reached
// under two keys is visited under both — field policy can differ
// by key (a consume container's seq is boundary shorthand on a
// commit argument, a payload's seq is a ledger spelling) — while
// its children are still expanded only once.
function walkHolders(root, visit) {
  if (!root || typeof root !== 'object') return;
  const expanded = new Set();
  const queue = [{ holder: root, key: null, parent: null }];
  for (let i = 0; i < queue.length; i++) {
    const entry = queue[i];
    visit(entry);
    if (expanded.has(entry.holder)) continue;
    expanded.add(entry.holder);
    for (const key of HOLDER_KEYS) {
      const child = entry.holder[key];
      if (child && typeof child === 'object')
        queue.push({ holder: child, key, parent: entry.holder });
    }
  }
}
function seqNumber(v) {
  if (typeof v === 'number')
    return Number.isSafeInteger(v) && v >= 0 ? (v === 0 ? 0 : v) : null;
  if (typeof v === 'string' && /^[0-9]+$/.test(v)) {
    const n = Number(v);
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}
function conflictingSeqError(values) {
  const err = new TypeError(
    'conflicting duplicate ledger_seq spellings refused: ' +
    `${values.map(v => JSON.stringify(v)).join(' vs ')} — ` +
    'one record, one seq; identical duplicates are fine, and no ' +
    'spelling wins by position');
  err.code = 'CONFLICTING_SEQ_SPELLINGS';
  err.reason = 'conflicting-seq-spellings';
  err.values = values;
  return err;
}
function ledgerSeqValues(m, commitArg = false) {
  const out = [];
  const seen = new Map(); // holder -> fields already collected
  walkHolders(m, ({ holder, key }) => {
    // Field policy by holder: payload/record/stamp copies carry
    // every ledger spelling; a commit container's own seq is the
    // boundary's, so only explicit ledger fields count there. A
    // consume container's seq is a ledger spelling on a record
    // but boundary shorthand on a commit argument, where only
    // explicit ledger fields count — its nested payload, though,
    // is an envelope copy and carries every spelling again. The
    // commit argument's top-level seq is likewise shorthand.
    const fields = (commitArg && holder === m) ||
        COMMIT_CONTAINER_KEYS.includes(key) ||
        (commitArg && key === 'consume')
      ? LEDGER_SEQ_EXPLICIT_FIELDS : LEDGER_SEQ_FIELDS;
    let done = seen.get(holder);
    if (!done) seen.set(holder, done = new Set());
    for (const n of fields) {
      if (done.has(n)) continue;
      done.add(n);
      if (holder[n] !== undefined && holder[n] !== null &&
          holder[n] !== '')
        out.push(holder[n]);
    }
  });
  return out;
}
export function ledgerSeqOf(m) {
  if (!m || typeof m !== 'object') return null;
  const raw = ledgerSeqValues(m);
  const valid = [], invalid = [];
  for (const v of raw) {
    const n = seqNumber(v);
    if (n !== null) valid.push(n); else invalid.push(v);
  }
  if (new Set(valid).size > 1 || (valid.length && invalid.length))
    throw conflictingSeqError(raw);
  return valid.length ? valid[0] : null;
}
// Refuse a conflicting ledger seq on a record about to settle
// ordering or be persisted (stampCommitBoundary writes a boundary
// onto it, so a half-orderable record must not be stamped either).
export function assertLedgerSeq(m, context = 'record') {
  try {
    return ledgerSeqOf(m);
  } catch (err) {
    err.message = `${err.message} (${context}` +
      `${idOf(m) ?? idOf(m?.record) ? ` ${idOf(m) ?? idOf(m?.record)}` : ''})`;
    throw err;
  }
}
function assertLedgerSeqs(records, context) {
  for (const m of records || [])
    if (m && typeof m === 'object') assertLedgerSeq(m, context);
}
// Commit boundary: the batch in which a record was first consumed,
// persisted on the entry itself. commit_seq is MANDATORY for a
// boundary: it is the only field that orders batches on replay.
// commit_id is a label and committed_at is wall-clock metadata
// (skew can invert it) — neither orders anything. A partial boundary
// (id/at/committed without a valid integer commit_seq) is refused
// wherever it would settle ordering or be persisted, because an
// id-only or at-only pair of batches replayed in the wrong order
// flips an already-committed winner to observed-only. No boundary
// at all is legacy-allowed: the record is simply uncommitted and the
// usual seq/ts rival rules decide. A valid boundary is what stops
// full replay rewriting history: an unsequenced stamp that already
// committed in an earlier batch stays the winner when replayed
// alongside a later sequenced rival — the rival lands
// stale-prev_fence observed-only instead of retroactively
// displacing it. Within one commit batch the usual seq rules
// decide, so the marker is a boundary, not a blanket "unsequenced
// wins". Explicit spellings in any recognised holder (flat,
// payload, record, stamp, consume, commit container, or a payload
// nested inside one of those) all read the same, as does shorthand
// id/seq/at directly inside a commit/consume container — and
// duplicate spellings must AGREE. A flat
// commit_seq 1 beside a payload/nested seq 2 (or a valid spelling
// beside a garbage one) is a conflicting boundary and refuses:
// no spelling wins by position, or another implementation reading
// the other spelling orders replay differently. Agreeing
// duplicates (1 and '1', epoch and the same instant as a date
// string) are one boundary. The committed/commit_invalid boolean
// markers keep their repair semantics below (a flat repair stamp
// clears stale false/flag markers); seq/id/at never flat-win.
function commitTime(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean')
    return null;
  const n = Number(v);
  if (Number.isFinite(n) && n > 0) return n;
  const parsed = Date.parse(v);
  return Number.isFinite(parsed) ? parsed : null;
}
// Same integer-strict parser as ledger seq (seqNumber above):
// commit_seq '0x10'/'1e3'/5.5 is garbage, never a boundary seq.
const commitSeqNumber = seqNumber;
const COMMIT_ID_FIELDS = ['commit_id', 'commitId', 'batch_id', 'batchId',
  'commit_boundary_id', 'commitBoundaryId'];
const COMMIT_SEQ_FIELDS = ['commit_seq', 'commitSeq', 'batch_seq',
  'batchSeq', 'commit_index', 'commitIndex', 'boundary_seq', 'boundarySeq'];
const COMMIT_AT_FIELDS = ['committed_at', 'committedAt', 'commit_at',
  'commitAt', 'batch_committed_at', 'batchCommittedAt'];
const COMMITTED_FIELDS = ['committed', 'is_committed', 'isCommitted'];
const COMMIT_INVALID_FIELDS = ['commit_invalid', 'commitInvalid'];
// Raw present values (null/undefined = absent, so the null fields
// commitFields emits for an uncommitted record stay legacy-allowed;
// '' or garbage still counts as a marker someone tried to write).
function ownPresentValues(holder, names) {
  const out = [];
  if (holder && typeof holder === 'object')
    for (const n of names)
      if (holder[n] !== undefined && holder[n] !== null) out.push(holder[n]);
  return out;
}
// Resolve every spelling of one boundary field together. Distinct
// valid values, or a garbage spelling beside a valid one, conflict
// — position never picks a winner, so the resolved value is null
// and the boundary is invalid. Empty id/at spellings are absent
// (an explicit no-label/no-time), empty seq is garbage.
function resolveCommitValues(values, normalize, { emptyAbsent = false } = {}) {
  const distinct = [];
  let garbage = false;
  for (const v of values) {
    if (emptyAbsent && v === '') continue;
    const n = normalize(v);
    if (n === null) { garbage = true; continue; }
    if (!distinct.includes(n)) distinct.push(n);
  }
  const conflict = distinct.length > 1 || (garbage && distinct.length > 0);
  return { value: conflict ? null : distinct[0] ?? null, conflict, garbage };
}
const commitIdValue = v => (typeof v === 'string' ||
  (typeof v === 'number' && Number.isFinite(v))) ? String(v) : null;
export function commitBoundaryOf(m) {
  if (!m || typeof m !== 'object') return null;
  const values = { id: [], seq: [], at: [], committed: [], invalid: [] };
  let present = false;
  const seenFields = new Map(); // holder -> fields already collected
  const seenContainers = new Map(); // holder -> container keys checked
  const collect = (holder, names, target) => {
    let done = seenFields.get(holder);
    if (!done) seenFields.set(holder, done = new Set());
    for (const n of names) {
      if (done.has(n)) continue;
      done.add(n);
      if (holder[n] !== undefined && holder[n] !== null)
        target.push(holder[n]);
    }
  };
  // Shorthand id/seq/at counts only directly inside a commit or
  // consume container; a payload nested inside one is an envelope
  // copy, so only its explicit commit spellings count (collected
  // when the walker reaches it) and its seq stays a ledger copy.
  const collectShorthand = c => {
    collect(c, ['id'], values.id);
    collect(c, ['seq', 'sequence', 'index'], values.seq);
    collect(c, ['at', 'ts'], values.at);
  };
  walkHolders(m, ({ holder }) => {
    collect(holder, COMMIT_ID_FIELDS, values.id);
    collect(holder, COMMIT_SEQ_FIELDS, values.seq);
    collect(holder, COMMIT_AT_FIELDS, values.at);
    collect(holder, COMMITTED_FIELDS, values.committed);
    collect(holder, COMMIT_INVALID_FIELDS, values.invalid);
    let checked = seenContainers.get(holder);
    if (!checked) seenContainers.set(holder, checked = new Set());
    for (const name of COMMIT_CONTAINER_KEYS) {
      if (checked.has(name)) continue;
      checked.add(name);
      const v = holder[name];
      if (v === undefined || v === null || v === false) continue;
      present = true; // even an empty container is a partial boundary
      if (typeof v === 'string') values.id.push(v);
      else if (typeof v === 'object') collectShorthand(v);
      else values.seq.push(v); // garbage container: unorderable marker
    }
    if (!checked.has('consume')) {
      checked.add('consume');
      const c = holder.consume;
      if (c && typeof c === 'object') {
        const nestedKeys = [...COMMIT_ID_FIELDS, ...COMMIT_SEQ_FIELDS,
          ...COMMIT_AT_FIELDS, ...COMMITTED_FIELDS,
          ...COMMIT_INVALID_FIELDS,
          'id', 'seq', 'sequence', 'index', 'at', 'ts'];
        if (nestedKeys.some(k => c[k] !== undefined && c[k] !== null))
          present = true;
        collectShorthand(c);
      }
    }
  });
  if (values.id.length || values.seq.length || values.at.length ||
      values.committed.some(v => v !== false) ||
      values.invalid.some(v => v !== false)) present = true;
  if (!present) return null; // no boundary: legacy-allowed, uncommitted
  const seqInfo = resolveCommitValues(values.seq, commitSeqNumber);
  const idInfo = resolveCommitValues(values.id, commitIdValue,
    { emptyAbsent: true });
  const atInfo = resolveCommitValues(values.at, commitTime,
    { emptyAbsent: true });
  const conflicts = [
    ...(seqInfo.conflict ? ['commit_seq'] : []),
    ...(idInfo.conflict ? ['commit_id'] : []),
    ...(atInfo.conflict ? ['committed_at'] : []),
  ];
  // A flat repair stamp (committed:true / commit_invalid:false)
  // clears stale payload/nested false/flag markers; a lone
  // committed:false beside a seq is inconsistent and refuses.
  const flagged = values.invalid.includes(true) &&
    !values.invalid.includes(false);
  const inconsistent = values.committed.includes(false) &&
    !values.committed.includes(true);
  const invalidFields = [
    ...(idInfo.garbage && !idInfo.conflict ? ['commit_id'] : []),
    ...(atInfo.garbage && !atInfo.conflict ? ['committed_at'] : []),
    ...(values.committed.some(v => typeof v !== 'boolean') ||
      inconsistent ? ['committed'] : []),
    ...(values.invalid.some(v => typeof v !== 'boolean') ||
      flagged ? ['commit_invalid'] : []),
  ];
  const seq = seqInfo.value, id = idInfo.value, at = atInfo.value;
  if (seq !== null && !conflicts.length && !invalidFields.length)
    return { id, seq, at, committed: true };
  // Partial/conflicting/inconsistent boundary: flagged for
  // inspection here, refused by assertCommitBoundary wherever it
  // would settle order. A conflicting seq resolves to null above,
  // so even a caller that ignores `invalid` cannot order on it.
  return { id, seq, at, committed: false, invalid: true,
    reason: conflicts.length ? 'commit-boundary-conflict'
      : seq === null ? 'commit_seq-required'
      : flagged ? 'commit-invalid-flagged' : 'commit-boundary-inconsistent',
    ...(conflicts.length ? { conflicts } : {}),
    ...(invalidFields.length ? { invalidFields } : {}) };
}
function commitSeqError(context, boundary = null) {
  const conflict = boundary?.reason === 'commit-boundary-conflict';
  const err = new TypeError(conflict
    ? `conflicting duplicate commit boundary spellings refused (${context}): ` +
      `${(boundary.conflicts || []).join('/')} spellings must agree exactly — ` +
      'no spelling wins by position, so commit_seq ordering cannot ' +
      'depend on which copy an implementation reads'
    : `commit_seq is mandatory: partial commit boundary refused (${context}); ` +
      'commit_id/committed_at/committed alone cannot order replay — ' +
      'supply a valid integer commit_seq, or no boundary at all (legacy)');
  err.code = conflict ? 'COMMIT_BOUNDARY_CONFLICT' : 'COMMIT_SEQ_REQUIRED';
  err.reason = boundary?.reason ?? 'commit_seq-required';
  err.boundary = boundary;
  return err;
}
// Refuse a partial/conflicting boundary on a record that is about
// to settle ordering or be persisted. No boundary returns null.
export function assertCommitBoundary(m, context = 'record') {
  const boundary = commitBoundaryOf(m);
  if (boundary?.invalid) {
    const label = idOf(m) ?? idOf(m?.record);
    throw commitSeqError(label ? `${context} ${label}` : context, boundary);
  }
  return boundary;
}
function assertCommitBoundaries(records, context) {
  for (const m of records || [])
    if (m && typeof m === 'object') assertCommitBoundary(m, context);
}
// Ledger-seq spellings riding on a commit argument, from every
// holder a record's ledger seq is read from — flat, payload,
// wrapper record, stamp, consume, commit containers, and payloads
// nested inside any of those. Only seq/sequence at the top level
// and directly inside consume/commit containers is excluded: that
// is boundary shorthand, not a ledger spelling. Nested seq copies
// (payload.seq, record.seq, stamp.payload.seq,
// consume.payload.seq) are ledger spellings here exactly as on a
// record, so { commit_seq: 3, consume: { payload:
// { ledger_seq: 9 } } } cannot stamp 3 and silently drop the 9.
function commitArgLedgerValues(commit) {
  return ledgerSeqValues(commit, true);
}
// A boundary being written (stampCommitBoundary / opts.commit):
// absent is legacy-allowed, partial/conflicting refuses before
// anything is stamped, so a half-boundary is never persisted.
// Shorthand { id, seq, at } merges with the long spellings, so
// { commit_id: 'b', seq: 3 } is a whole boundary — but shorthand
// is just another spelling: { seq: 1, commit_seq: 2 } conflicts
// exactly like flat-vs-payload, and a garbage shorthand beside a
// valid long spelling refuses instead of being ignored.
function normalizeCommit(commit) {
  if (commit === null || commit === undefined) return null;
  if (typeof commit === 'number') {
    const seq = commitSeqNumber(commit);
    if (seq === null) throw commitSeqError('commit argument');
    return { id: null, seq, at: null, committed: true };
  }
  if (typeof commit !== 'object') throw commitSeqError('commit argument');
  const boundary = commitBoundaryOf(commit);
  // A conflicting/flagged/inconsistent boundary cannot be repaired
  // by shorthand merging; only a plain partial (seq missing, the
  // rest clean) may take its seq from shorthand.
  if (boundary?.invalid && (boundary.reason !== 'commit_seq-required' ||
      boundary.invalidFields?.length))
    throw commitSeqError('commit argument', boundary);
  const shorthand = [
    ['commit_seq', 'seq', ['seq', 'sequence', 'index'], commitSeqNumber, {}],
    ['commit_id', 'id', ['id'], commitIdValue, { emptyAbsent: true }],
    ['committed_at', 'at', ['at', 'ts'], commitTime, { emptyAbsent: true }],
  ];
  const merged = { id: boundary?.id ?? null, seq: boundary?.seq ?? null,
    at: boundary?.at ?? null };
  const conflicts = [], invalidFields = [];
  for (const [field, key, names, normalize, opts] of shorthand) {
    const info = resolveCommitValues(ownPresentValues(commit, names),
      normalize, opts);
    if (info.conflict ||
        (info.garbage && merged[key] !== null) ||
        (info.value !== null && merged[key] !== null &&
          String(info.value) !== String(merged[key])))
      conflicts.push(field);
    else if (info.garbage && key !== 'seq') invalidFields.push(field);
    else if (info.value !== null) merged[key] = info.value;
  }
  // A ledger_seq spelling on the commit argument is a different
  // domain, so it never supplies the commit seq — but it must not
  // be silently dropped beside a different commit seq either,
  // whichever holder it rides in (flat/payload/record/stamp/
  // consume/commit container, or a payload nested inside one):
  // disagreeing (or garbage beside
  // valid) refuses as conflicting seq spellings, agreeing is
  // harmless.
  const ledgerValues = commitArgLedgerValues(commit);
  if (ledgerValues.length) {
    const info = resolveCommitValues(ledgerValues, commitSeqNumber);
    if (info.conflict || (info.garbage && merged.seq !== null) ||
        (info.value !== null && merged.seq !== null &&
          info.value !== merged.seq))
      throw conflictingSeqError([...ledgerValues, merged.seq]
        .filter(v => v !== null && v !== undefined));
  }
  if (conflicts.length)
    throw commitSeqError('commit argument',
      { ...merged, committed: false, invalid: true,
        reason: 'commit-boundary-conflict', conflicts });
  if (invalidFields.length || merged.seq === null)
    throw commitSeqError('commit argument',
      { ...merged, committed: false, invalid: true,
        reason: merged.seq === null ? 'commit_seq-required'
          : 'commit-boundary-inconsistent',
        ...(invalidFields.length ? { invalidFields } : {}) });
  return { ...merged, committed: true };
}
function commitFields(boundary) {
  if (!boundary) return { committed: false, commit_id: null,
    commit_seq: null, committed_at: null,
    commit_invalid: false, commit_invalid_reason: null };
  if (boundary.invalid) return { committed: false,
    commit_id: boundary.id, commit_seq: boundary.seq,
    committed_at: boundary.at, commit_invalid: true,
    commit_invalid_reason: boundary.reason };
  return { committed: true, commit_id: boundary.id,
    commit_seq: boundary.seq, committed_at: boundary.at,
    commit_invalid: false, commit_invalid_reason: null };
}
// Remove every commit-boundary spelling from a copy of a record,
// in every recognised holder (flat, payload, record, stamp,
// consume, and payloads nested inside those), preserving all
// other data. A stamp that writes a boundary writes the ONE
// canonical flat spelling set; leaving a stale nested spelling
// beside it would make the repaired record conflicting. Commit
// containers are dropped whole; a consume container also loses
// its shorthand id/seq/at (generic id/seq elsewhere is data, not
// boundary, and stays). Shared/cyclic holders are memoised per
// role so the copy terminates and stays shared.
function stripCommitSpellings(m) {
  const fields = [...COMMIT_ID_FIELDS, ...COMMIT_SEQ_FIELDS,
    ...COMMIT_AT_FIELDS, ...COMMITTED_FIELDS, ...COMMIT_INVALID_FIELDS,
    'commit_invalid_reason', 'commitInvalidReason'];
  const memo = new Map(); // holder -> Map(consumeRole -> cleaned copy)
  const clean = (holder, consumeRole = false) => {
    if (!holder || typeof holder !== 'object') return holder;
    let byRole = memo.get(holder);
    if (!byRole) memo.set(holder, byRole = new Map());
    if (byRole.has(consumeRole)) return byRole.get(consumeRole);
    const out = Array.isArray(holder) ? holder.slice() : { ...holder };
    byRole.set(consumeRole, out);
    for (const f of fields) delete out[f];
    if (consumeRole)
      for (const f of ['id', 'seq', 'sequence', 'index', 'at', 'ts'])
        delete out[f];
    for (const key of HOLDER_KEYS) {
      if (COMMIT_CONTAINER_KEYS.includes(key)) {
        delete out[key];
        continue;
      }
      const child = holder[key];
      if (!child || typeof child !== 'object') continue;
      out[key] = clean(child, key === 'consume');
      if (key === 'consume' && !Object.keys(out[key]).length)
        delete out[key];
    }
    return out;
  };
  return clean(m);
}
// Stamp a batch with its commit boundary before persisting it, so a
// later full replay orders it as the earlier batch it was. Records
// that already carry a valid boundary keep it (that is the point);
// a record carrying a partial/conflicting boundary refuses, unless
// { overwrite: true } with a valid boundary deliberately repairs
// it — the repair strips every stale spelling, so the result
// carries exactly one boundary. No commit argument is
// legacy-allowed and stamps nothing.
export function stampCommitBoundary(records, commit, { overwrite = false } = {}) {
  const boundary = normalizeCommit(commit);
  const list = records || [];
  assertLedgerSeqs(list, 'stampCommitBoundary record');
  if (!boundary) {
    assertCommitBoundaries(list, 'stampCommitBoundary record');
    return [...list];
  }
  return list.map(m => {
    const existing = m && typeof m === 'object' ? commitBoundaryOf(m) : null;
    if (existing?.invalid && !overwrite)
      throw commitSeqError(
        `stampCommitBoundary record ${idOf(m) ?? ''}`.trim(), existing);
    return !overwrite && existing && !existing.invalid
      ? m : { ...stripCommitSpellings(m), ...commitFields(boundary) };
  });
}
// Causal predecessor: the base/ask a transition targets orders before
// the transition, whatever seq/commit either carries. Without this,
// the mixed seq/no-seq rule sorted a sequenced supersede before its
// unsequenced base and the base then superseded the supersede.
function markerValue(m) {
  return m?.marker ?? m?._type ?? markerOf(m?.record ?? m);
}
function prevFenceValue(m) {
  if (m && typeof m === 'object' && 'hasPrevFence' in m)
    return m.hasPrevFence ? (m.prev_fence ?? null) : undefined;
  const raw = prevFenceOf(m);
  return raw !== undefined ? raw : prevFenceOf(m?.record);
}
function refsOf(m, names) {
  const out = [];
  for (const src of [m, m?.record].filter(x => x && typeof x === 'object'))
    for (const n of names) {
      const v = meta(src, n);
      if (v !== null && v !== undefined && v !== '' && !out.includes(v)) out.push(v);
    }
  return out;
}
const TARGET_REF_NAMES = ['supersedes', 'resolves', 'resolves_key', 'resolvesKey',
  'cancels', 'cancels_key', 'cancelsKey', 'reply_to', 'replyTo', 'ref', 'target'];
// Ordering metadata extracted once per record: the comparator runs
// O(n log n) times per batch and must not re-parse tags/refs/commit
// fields on every comparison (500-line wake digest budget).
function orderMeta(m, index = 0) {
  return {
    m, index,
    id: idOf(m) ?? idOf(m?.record),
    key: keyOf(m) ?? keyOf(m?.record),
    fence: fenceOf(m) ?? fenceOf(m?.record),
    prev: prevFenceValue(m),
    seq: ledgerSeqOf(m), // wrapper + record copies must agree
    commit: commitBoundaryOf(m),
    ts: tsOf(m) ?? tsOf(m?.record) ?? 0,
    stamp: stampIdOf(m) ?? stampIdOf(m?.record),
    marker: markerValue(m),
    refs: refsOf(m, TARGET_REF_NAMES),
    targets: refsOf(m, ['supersedes', 'resolves', 'resolves_key', 'resolvesKey']),
  };
}
function isPredecessorMeta(a, b) {
  if (a.m === b.m) return false;
  if (a.id && b.refs.includes(a.id)) return true;
  if (!a.key) return false;
  const sameKey = b.key === a.key;
  if (!b.refs.includes(a.key) && !(sameKey && b.prev !== undefined)) return false;
  if (b.prev !== undefined) {
    // Base = the entry whose fence the transition was issued against
    // and which is not itself a prev_fence transition. A rival that
    // merely carries the same fence as the real predecessor (stale
    // c2 vs applied c2, both fence 2) must not predecessor the next
    // transition — orderLedgerRecords picks the rival-group winner
    // for that edge instead.
    return a.prev === undefined && sameFence(a.fence, b.prev);
  }
  if (['resolved', 'cancelled', 'landed', 'ack', 'evidence', 'release']
      .includes(b.marker) && ['ask', 'claim', 'decision'].includes(a.marker))
    return true;
  if (b.marker === 'claim' && a.marker === 'ask') return true;
  // Key-targeted supersede/resolve: the base itself does not
  // transition against the same key; a rival supersede does, so
  // rival-vs-rival stays with commit/seq/ts below.
  return !a.refs.includes(a.key);
}
function samePrevRivalsMeta(a, b) {
  if (a.prev === undefined || b.prev === undefined || !sameFence(a.prev, b.prev))
    return false;
  return (a.key && a.key === b.key) ||
    a.targets.some(t => b.targets.includes(t));
}
function compareMeta(a, b) {
  if (isPredecessorMeta(a, b)) return -1;
  if (isPredecessorMeta(b, a)) return 1;
  const aCommit = a.commit, bCommit = b.commit;
  // commit_seq alone orders batches; committed_at is metadata and
  // never an ordering key (clock skew would invert replay), and a
  // partial boundary never reaches here — orderLedgerRecords and
  // compareLedgerOrder refuse it before any comparison settles.
  if (aCommit?.seq !== null && aCommit?.seq !== undefined &&
      bCommit?.seq !== null && bCommit?.seq !== undefined &&
      aCommit.seq !== bCommit.seq) return aCommit.seq - bCommit.seq;
  const rivals = samePrevRivalsMeta(a, b);
  const aCommitted = aCommit?.seq !== null && aCommit?.seq !== undefined;
  const bCommitted = bCommit?.seq !== null && bCommit?.seq !== undefined;
  if (rivals && aCommitted !== bCommitted)
    return aCommitted ? -1 : 1; // committed rival already won its batch
  if (a.seq !== null && b.seq !== null && a.seq !== b.seq) return a.seq - b.seq;
  if (rivals && a.seq !== null && b.seq === null) return -1;
  if (rivals && a.seq === null && b.seq !== null) return 1;
  if (a.ts !== b.ts) return a.ts - b.ts;
  if (a.stamp !== null && b.stamp !== null && String(a.stamp) !== String(b.stamp))
    return String(a.stamp) < String(b.stamp) ? -1 : 1;
  return a.index - b.index;
}
// Transition order for the stamp gate and every pass that applies
// ledger state:
//   1. causal predecessor (base/ask) before its transition — an
//      unsequenced base still orders before a sequenced supersede;
//   2. commit boundary: earlier commit_seq batch before later, and
//      a committed same-prev_fence rival before an uncommitted
//      (legacy, no-boundary) one, so full replay cannot demote an
//      already-committed winner; a partial boundary (no commit_seq)
//      refuses instead of ordering on id/at;
//   3. ledger seq between sequenced records;
//   4. mixed seq/no-seq: seq wins ONLY between same-prev_fence
//      rivals in the same commit boundary (the unsequenced rival
//      lands observed-only) — it is not a global sort key;
//   5. ts fallback; ts tie with no seq breaks on stamp_id.

// Missing-base epochs + recorded closes (HAL, 2026-12-24): a stamp
// whose prev_fence base is absent parks observed-only — parked is
// NOT terminal and persists no loser outcome — until the base
// lands, a later fence commits, or a recorded epoch-close settles
// it terminal observed-only. Expiry is a trigger only when it
// materialises as that close record; there is no wall-clock check
// at replay, or the same log settles differently depending when it
// is replayed. Closes are keyed by claim_key+prev_fence, so a close
// replaying before the parked stamp, or a duplicate close, settles
// it exactly once. Close authorizer is pinned narrow: claim owner,
// HAL, or relay ONLY (exact HAL/relay, no agent-comms/system alias,
// no hal@… handle widening) — anyone else's close is forged,
// settles nothing, and is listed (every distinct forged close, not
// just the first).
const EPOCH_CLOSE_KINDS = ['epoch-close', 'epoch-closed', 'expiry-close',
  'recorded-close', 'commit-close'];
function recordKindOf(m) {
  return str(meta(m, 'kind', 'type', 'event')).toLowerCase();
}
export function isEpochCloseRecord(m) {
  return EPOCH_CLOSE_KINDS.includes(recordKindOf(m));
}
function epochGroupKey(key, prevFence) {
  return `${key ?? ''}\0${prevFence ?? null}`;
}
// Close ordering domains rank SEPARATELY, never in one numeric
// space (0012/009): commit_seq (persisted batch boundary) first,
// then ledger seq, then ts-only, then no order info at all. A
// ts-only close carries an epoch-sized number that must not lose
// to — or beat — a small seq by magnitude; a sequenced close has
// provable consume order and outranks authoring time. Within a
// domain the smaller value stands. Same domain + same value with
// different reasons is a corrupt tie (below), never replay arrival.
export function closeOrderOf(record) {
  const commitSeq = commitBoundaryOf(record)?.seq;
  if (commitSeq !== null && commitSeq !== undefined)
    return { domain: 'commit', rank: 0, value: commitSeq };
  const seq = ledgerSeqOf(record);
  if (seq !== null) return { domain: 'ledger', rank: 1, value: seq };
  const ts = tsOf(record);
  if (ts !== null) return { domain: 'ts', rank: 2, value: ts };
  return { domain: 'none', rank: 3, value: null };
}
function compareCloseOrder(a, b) {
  if (a.order.rank !== b.order.rank) return a.order.rank - b.order.rank;
  const av = a.order.value ?? 0, bv = b.order.value ?? 0;
  if (av !== bv) return av - bv;
  // Deterministic pick among same-outcome duplicates only; a
  // different-reason tie is corrupt and never reaches this.
  return String(a.msg_id ?? '') < String(b.msg_id ?? '') ? -1
    : String(a.msg_id ?? '') > String(b.msg_id ?? '') ? 1 : 0;
}
function closeReferencesOf(m) {
  const out = [];
  for (const name of ['references', 'reference_msg_ids', 'referenceMsgIds',
      'settles', 'settles_msg_ids', 'settlesMsgIds', 'resolves_pair',
      'resolvesPair', 'pair_msg_ids', 'pairMsgIds', 'corrupt_pair',
      'corruptPair', 'references_pair', 'referencesPair']) {
    const v = meta(m, name);
    for (const x of Array.isArray(v) ? v : v ? [v] : [])
      if (x !== null && x !== undefined && x !== '' && !out.includes(x)) out.push(x);
  }
  return out;
}
export function epochClosesOf(records, extra = []) {
  const byGroup = new Map();
  const seen = new Set();
  for (const m of [...(records || []), ...(extra || [])]) {
    if (!m || typeof m !== 'object' || !isEpochCloseRecord(m)) continue;
    assertCommitBoundary(m, 'epoch-close record');
    const key = meta(m, 'claim_key', 'key', 'supersedes');
    const prevFence = prevFenceOf(m);
    if (key === null || key === undefined || prevFence === undefined) continue;
    const close = { kind: 'epoch-close', raw_kind: recordKindOf(m),
      claim_key: key, key,
      prev_fence: prevFence, by: m.from ?? m.agent ?? null,
      reason: meta(m, 'close_reason', 'reason') ?? null,
      expires_at: Number(meta(m, 'expires_at', 'expiresAt',
        'pending_expires_at', 'pendingExpiresAt')) || null,
      payload_hash: meta(m, 'payload_hash', 'payloadHash', 'hash', 'sha256') ?? null,
      references: closeReferencesOf(m),
      order: closeOrderOf(m), msg_id: idOf(m), record: m };
    close.order_domain = close.order.domain;
    close.order_value = close.order.value;
    // Exact redelivery (same msg_id + same outcome) is one close.
    const dedupeKey = [close.msg_id, close.by, close.reason,
      close.payload_hash, close.order.domain, close.order.value].join('\0');
    if (close.msg_id !== null && seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const gk = epochGroupKey(key, prevFence);
    if (!byGroup.has(gk)) byGroup.set(gk, []);
    byGroup.get(gk).push(close);
  }
  return byGroup;
}
export function closeAuthorized(close, owner) {
  const by = close?.by;
  if (!by) return false;
  const exact = str(by).trim().toLowerCase();
  if (exact === 'hal' || exact === 'relay') return true;
  if (!owner) return false;
  // Owner match is exact, or bare-handle vs that owner's email —
  // never local-part matching across domains (agent9@example.invalid is
  // not HAL, and agent10@example.invalid is not owner agent11@example.invalid).
  const o = str(owner).trim().toLowerCase();
  if (exact === o) return true;
  if (!exact.includes('@') && o.includes('@'))
    return exact === o.split('@')[0];
  if (exact.includes('@') && !o.includes('@'))
    // Bare peer handle vs its roster email is fine; a bare
    // privileged owner (HAL/relay) is exact-only above, so
    // agent9@example.invalid / agent12@example.invalid never match it.
    return o !== 'hal' && o !== 'relay' && exact.split('@')[0] === o;
  return false;
}
// Every distinct forged close, deduped idempotently: exact msg_id
// redelivery and a re-send under a new msg_id with the same
// key+fence+author+reason+payload_hash are one entry, so replay
// never re-creates the pair-review row; a different payload_hash
// is a different (conflicting) forged close and stays listed.
function dedupeCloseList(list) {
  const out = [], seenMsg = new Set(), seenSemantic = new Set();
  // Deterministic representative: replay order must not choose
  // which msg_id of a semantic re-send survives.
  const ordered = [...list].sort((a, b) =>
    String(a.msg_id ?? '') < String(b.msg_id ?? '') ? -1
      : String(a.msg_id ?? '') > String(b.msg_id ?? '') ? 1 : 0);
  for (const c of ordered) {
    const semantic = [c.claim_key, c.prev_fence, str(c.by).toLowerCase(),
      c.reason, c.payload_hash ?? ''].join('\0');
    if (c.msg_id !== null && seenMsg.has(c.msg_id)) continue;
    if (seenSemantic.has(semantic)) continue;
    if (c.msg_id !== null) seenMsg.add(c.msg_id);
    seenSemantic.add(semantic);
    out.push(c);
  }
  return out;
}
function forgedClosesOf(list, owner) {
  return dedupeCloseList(list.filter(c => !closeAuthorized(c, owner)));
}
// At-or-before only inside a COMMON ordering domain: a seq'd close
// vs a ts-only base (or vice versa) proves nothing about which
// landed first, so it must not settle on rank alone.
function closeAtOrBefore(close, other) {
  if (!other) return false;
  const aCommit = commitBoundaryOf(close.record)?.seq;
  const bCommit = commitBoundaryOf(other)?.seq;
  if (aCommit !== null && aCommit !== undefined &&
      bCommit !== null && bCommit !== undefined) return aCommit <= bCommit;
  const aSeq = ledgerSeqOf(close.record), bSeq = ledgerSeqOf(other);
  if (aSeq !== null && bSeq !== null) return aSeq <= bSeq;
  const aTs = tsOf(close.record), bTs = tsOf(other);
  if (aTs !== null && bTs !== null) return aTs <= bTs;
  return false;
}
// Authorized close for this stamp's epoch, if it settles the stamp:
// a close at/before the stamp in a common order domain settles it
// even if the base also lands (no resurrection after a recorded
// close); a close after the stamp settles it only while it is
// still parked (base absent) — base+stamp applying before the
// close arbitrates normally and is not retroactively un-applied.
// Conflicting authorized closes: earliest in close order stands,
// later different-reason closes land conflict observed-only. A
// corrupt tie (same domain+value, different reasons at the front)
// settles NOTHING: the stamp stays parked/non-terminal, the tie
// is flagged with both msg_ids for pair review, and only a later
// authorized close ordering STRICTLY AFTER the tie front and
// explicitly referencing every tied msg_id settles it — an
// ordinary later close must not quietly pick a side.
function settlingClose(closes, key, prevFence, owner, stampRecord,
    basePresent, baseRecord = null, knownIds = null) {
  const list = closes?.get(epochGroupKey(key, prevFence)) || [];
  const forged = forgedClosesOf(list, owner);
  const authorizedAll = list.filter(c => closeAuthorized(c, owner))
    .sort(compareCloseOrder);
  // A close referencing other closes in this epoch is a corrupt-tie
  // resolver, never a front close itself: it claims knowledge of
  // the tie, so it can only settle by ordering strictly after the
  // tie front (below) and naming every tied msg_id. One ordering
  // at/before the front — equal, lower, unsequenced, or an earlier
  // domain, however strong — settles nothing and lands explicitly
  // in invalidResolvers; a plain close at the front value with no
  // references instead joins the tie as another member.
  // A resolver naming a ref that is not in the log yet (a ghost)
  // parks pending that ref: we cannot know whether the missing
  // record is a tied close, an anachronistic ref, or neither, so
  // partial replay must not settle terminally what the full log
  // might park, nor drop the resolver silently. Pending resolvers
  // are listed explicitly (pendingResolvers, with the unknown
  // refs) and settle nothing until every named ref is known;
  // only then are they judged valid/invalid on the full log.
  // Pending is surfaced, never silent, and never parks forever
  // by wall-clock: expires_at on the resolver is only the trigger
  // for someone authorised to WRITE a recorded expiry close
  // (kind 'expiry-close', or reason missing-ref-expired /
  // pending-ref-expired / ghost-ref-expired / resolver-expired)
  // naming the pending resolver. That recorded close — replayed
  // like any other, no clock read at replay — expires the
  // pending resolver (expiredResolvers) and, with no other front,
  // settles the parked stamp terminal observed-only; against a
  // corrupt tie it must also name the tied pair and order
  // strictly after the tie front to settle the tie, otherwise it
  // only expires the pending resolver and the tie stays corrupt.
  // A settling front/resolver likewise expires every pending
  // resolver in the epoch (epoch-settled): once the epoch is
  // terminal a ghost arriving later cannot resurrect it, so the
  // pending row must not linger as a silent stall. A forged
  // expiry close settles/expires nothing.
  const authorizedIds = new Set(authorizedAll.map(c => c.msg_id));
  const known = new Set(knownIds || []);
  for (const c of list) if (c.msg_id !== null) known.add(c.msg_id);
  if (idOf(stampRecord) !== null) known.add(idOf(stampRecord));
  const refsOf = c => c.references.filter(id => id !== c.msg_id);
  const unknownRefsOf = c => refsOf(c).filter(id => !known.has(id));
  const knownCloseRefsOf = c =>
    refsOf(c).filter(id => authorizedIds.has(id));
  const isPendingResolver = c => unknownRefsOf(c).length > 0;
  // Any reference to a known authorized close in this epoch makes
  // it resolver-shaped (naming only one tied close is an invalid
  // resolver, not an ordinary later close that vanishes).
  const isResolver = c => !isPendingResolver(c) &&
    knownCloseRefsOf(c).length >= 1;
  const pendingRaw = authorizedAll.filter(isPendingResolver);
  const pendingIds = new Set(pendingRaw.map(c => c.msg_id));
  const PENDING_EXPIRY_REASONS = ['missing-ref-expired',
    'pending-ref-expired', 'ghost-ref-expired', 'resolver-expired',
    'missing-reference-expired', 'pending-resolver-expired'];
  const isExpiryClose = c => !pendingRaw.includes(c) &&
    refsOf(c).some(id => pendingIds.has(id)) &&
    (c.raw_kind === 'expiry-close' ||
      PENDING_EXPIRY_REASONS.includes(str(c.reason).toLowerCase()) ||
      // Plain 'expired' naming only pending resolvers (no tied
      // closes) is expiry intent too; naming the tie as well
      // stays a tie resolver and expires pending epoch-settled.
      (['expired', 'expiry', 'expire']
        .includes(str(c.reason).toLowerCase()) &&
        knownCloseRefsOf(c).every(id => pendingIds.has(id))));
  // Strictly after an order front: same domain+value, an earlier
  // domain, a smaller value, or no seq against a sequenced front
  // all fail. A sequenced close also orders after a ts/none front
  // (provable consume order); a ts-only close never orders after
  // a sequenced front.
  const orderAfter = (c, order) => {
    const tupleAfter = c.order.rank > order.rank ||
      (c.order.rank === order.rank &&
        (c.order.value ?? 0) > (order.value ?? 0));
    return c.order.rank <= 1
      ? tupleAfter || order.rank >= 2
      : tupleAfter && order.rank >= 2;
  };
  // An expiry close naming a pending resolver it does not order
  // after is anachronistic (it claims knowledge of a resolver
  // that had not landed): invalid, expires nothing.
  const expiryCloses = [], invalidExpiryCloses = [];
  for (const c of authorizedAll.filter(isExpiryClose)) {
    const named = pendingRaw.filter(r => refsOf(c).includes(r.msg_id));
    (named.every(r => orderAfter(c, r.order))
      ? expiryCloses : invalidExpiryCloses).push(c);
  }
  const pendingEntry = c => ({ ...c, status: 'pending-ref',
    pending: true, parked: true, terminal: false,
    unknown_references: unknownRefsOf(c),
    unknownReferences: unknownRefsOf(c),
    pending_references: unknownRefsOf(c),
    pending_reason: 'unknown-reference',
    pendingReason: 'unknown-reference',
    expires_at: c.expires_at ?? null,
    requires_recorded_close: true,
    expiry_path: 'recorded-epoch-close' });
  const expiredEntry = (c, by, reason) => ({ ...pendingEntry(c),
    status: 'expired-pending-ref', pending: false, parked: false,
    terminal: true, expired: true,
    settled_by: by?.msg_id ?? null, settledBy: by?.msg_id ?? null,
    expiry_reason: reason, expiryReason: reason });
  // Split pending into still-pending vs expired. `by` settling
  // the whole epoch expires every pending resolver; an expiry
  // close that does not settle the epoch expires only the
  // pending resolvers it names.
  const splitPending = (by, wholeEpoch) => {
    const pendingResolvers = [], expiredResolvers = [];
    for (const c of pendingRaw) {
      const namedBy = expiryCloses.find(e =>
        refsOf(e).includes(c.msg_id));
      if (wholeEpoch && by)
        expiredResolvers.push(expiredEntry(c, by,
          namedBy === by ? 'missing-ref-expired' : 'epoch-settled'));
      else if (namedBy)
        expiredResolvers.push(expiredEntry(c, namedBy,
          'missing-ref-expired'));
      else pendingResolvers.push(pendingEntry(c));
    }
    return { pendingResolvers, expiredResolvers };
  };
  const authorized = authorizedAll.filter(c =>
    !isResolver(c) && !isPendingResolver(c) && !isExpiryClose(c));
  const resolvers = authorizedAll.filter(c =>
    isResolver(c) && !isExpiryClose(c));
  const invalidEntry = (c, reason) => ({ ...c,
    status: 'invalid-resolver', invalid: true,
    invalid_reason: reason, invalidReason: reason,
    unknown_references: [], unknownReferences: [] });
  const invalidExpiry = invalidExpiryCloses.map(c =>
    invalidEntry(c, 'expiry-not-after-pending-resolver'));
  if (!authorized.length) {
    // No front: a recorded expiry close naming the pending
    // resolver is the exit when the ghost never arrives — it
    // settles the parked stamp terminal (base absent, or at/
    // before the stamp/base in a common domain) and expires the
    // pending resolver. Base+stamp already applying before it
    // still expires the named pending resolver, stamp untouched.
    const expiry = expiryCloses[0] ?? null;
    const settles = expiry && (!basePresent ||
      closeAtOrBefore(expiry, stampRecord) ||
      (baseRecord && closeAtOrBefore(expiry, baseRecord)));
    const { pendingResolvers, expiredResolvers } =
      splitPending(settles ? expiry : null, Boolean(settles));
    return { close: settles ? expiry : null, forged,
      conflicts: settles ? dedupeCloseList(expiryCloses.filter(c =>
        c !== expiry && c.reason !== expiry.reason)) : [],
      corrupt: [], pendingResolvers, expiredResolvers,
      invalidResolvers: [...resolvers.map(c =>
        invalidEntry(c, 'no-corrupt-tie')), ...invalidExpiry] };
  }
  const front = authorized[0];
  const frontGroup = authorized.filter(c =>
    c.order.rank === front.order.rank && c.order.value === front.order.value);
  const frontReasons = [...new Set(frontGroup.map(c => c.reason))];
  let close = front, corrupt = [], invalidResolvers = [];
  if (frontReasons.length > 1) {
    const tiedIds = [...new Set(frontGroup.map(c => c.msg_id))];
    const eligible = c => orderAfter(c, front.order);
    const namesTie = c =>
      tiedIds.every(id => id !== null && c.references.includes(id));
    const candidates = [...resolvers, ...expiryCloses]
      .sort(compareCloseOrder);
    const resolver = candidates.find(c => eligible(c) && namesTie(c));
    invalidResolvers = [...candidates.filter(c => c !== resolver &&
        // An expiry close naming only the pending resolver did
        // its job (below); it is not an invalid tie resolver.
        !(expiryCloses.includes(c) && !namesTie(c)))
      .map(c => invalidEntry(c, namesTie(c)
        ? 'not-strictly-after-tie-front'
        : 'does-not-name-tied-pair'))];
    const { pendingResolvers, expiredResolvers } =
      splitPending(resolver, Boolean(resolver));
    corrupt = [{ kind: 'corrupt-close-tie', claim_key: key,
      prev_fence: prevFence, msg_ids: tiedIds,
      reasons: frontReasons, order_domain: front.order.domain,
      order_value: front.order.value, closes: frontGroup,
      invalidResolvers, pendingResolvers, expiredResolvers,
      resolvedBy: resolver?.msg_id ?? null,
      resolved_by: resolver?.msg_id ?? null }];
    close = resolver ?? null;
    if (!close) return { close: null, forged, conflicts: [], corrupt,
      pendingResolvers, expiredResolvers,
      invalidResolvers: [...invalidResolvers, ...invalidExpiry] };
  } else {
    // Resolver-shaped closes against a non-corrupt front settle
    // nothing themselves; list them instead of dropping them.
    invalidResolvers = resolvers.map(c =>
      invalidEntry(c, 'no-corrupt-tie'));
  }
  const conflicts = dedupeCloseList(authorized.filter(c =>
    c !== close && !frontGroup.includes(c) && c.reason !== close.reason));
  const settles = !basePresent || closeAtOrBefore(close, stampRecord) ||
    (baseRecord && closeAtOrBefore(close, baseRecord)) ||
    // A corrupt-tie resolver settles the parked epoch it references
    // even when the base landed after the tie: the tie, not the
    // resolver's own position vs the base, is what froze it.
    corrupt.length > 0;
  const { pendingResolvers, expiredResolvers } =
    splitPending(settles ? close : null, Boolean(settles));
  if (corrupt.length) {
    corrupt[0].pendingResolvers = pendingResolvers;
    corrupt[0].expiredResolvers = expiredResolvers;
  }
  return { close: settles ? close : null, forged, conflicts, corrupt,
    pendingResolvers, expiredResolvers,
    invalidResolvers: [...invalidResolvers, ...invalidExpiry] };
}
function mergeCloseLists(target, list, keyOfClose) {
  for (const c of list || [])
    if (!target.some(x => keyOfClose(x) === keyOfClose(c))) target.push(c);
}
const closeListKey = c => [c.claim_key, c.prev_fence,
  str(c.by).toLowerCase(), c.reason, c.payload_hash ?? ''].join('\0');
const corruptListKey = c => [c.claim_key, c.prev_fence,
  ...(c.msg_ids || [])].join('\0');
const resolverListKey = c => [c.claim_key, c.prev_fence,
  c.msg_id ?? '', c.invalid_reason ?? c.pending_reason ?? ''].join('\0');
// Every msg_id present in this log slice: a resolver reference to
// anything outside it is a ghost ref and parks pending (above).
function knownRecordIds(records, extra = []) {
  const ids = new Set();
  for (const m of [...(records || []), ...(extra || [])]) {
    const id = idOf(m);
    if (id !== null && id !== undefined && id !== '') ids.add(id);
  }
  return ids;
}
export function compareLedgerOrder(a, b) {
  assertCommitBoundary(a, 'compareLedgerOrder record');
  assertCommitBoundary(b, 'compareLedgerOrder record');
  assertLedgerSeq(a, 'compareLedgerOrder record');
  assertLedgerSeq(b, 'compareLedgerOrder record');
  return compareMeta(orderMeta(a, 0), orderMeta(b, 1));
}
// Deterministic transition order for a whole batch: topological on
// causal predecessor edges (base before supersede/resolve/cancel),
// priority by compareLedgerOrder among ready records. A pairwise
// sort alone can still interleave a base after its transition in a
// larger batch; this cannot. Cycles (mutual refs) break by the same
// comparator + input order, so replay stays deterministic.
export function orderLedgerRecords(records) {
  const nodes = [...(records || [])];
  assertCommitBoundaries(nodes, 'orderLedgerRecords record');
  assertLedgerSeqs(nodes, 'orderLedgerRecords record');
  const metas = nodes.map((m, i) => orderMeta(m, i));
  const byId = new Map(), byKey = new Map();
  const addTo = (map, k, meta) => {
    if (k === null || k === undefined || k === '') return;
    if (!map.has(k)) map.set(k, []);
    map.get(k).push(meta);
  };
  for (const meta of metas) { addTo(byId, meta.id, meta); addTo(byKey, meta.key, meta); }
  const indegree = new Map(metas.map(meta => [meta, 0]));
  const dependents = new Map(metas.map(meta => [meta, new Set()]));
  const addEdge = (from, to) => {
    if (from === to || dependents.get(from).has(to)) return;
    dependents.get(from).add(to);
    indegree.set(to, indegree.get(to) + 1);
  };
  for (const b of metas) {
    const candidates = new Set();
    for (const ref of b.refs) {
      for (const a of byId.get(ref) || []) candidates.add(a);
      for (const a of byKey.get(ref) || []) candidates.add(a);
    }
    if (b.prev !== undefined)
      for (const a of byKey.get(b.key) || []) candidates.add(a);
    for (const a of candidates)
      if (a !== b && isPredecessorMeta(a, b)) addEdge(a, b);
  }
  // Prev-fence chain edges, rival-group aware: within one
  // same-prev_fence group the winner (commit, then seq, then ts)
  // predecessors the next transition; losers order AFTER that next
  // transition, so a stale stamp is evaluated against the advanced
  // live fence and its offer lands on the live entry, not on the
  // superseded one it raced. Winner also predecessors losers, so a
  // loser never applies first just because its ts is earlier.
  const prevGroups = new Map();
  for (const meta of metas) {
    if (meta.prev === undefined) continue;
    const scope = meta.key ?? meta.targets[0] ?? '';
    const gk = `${scope}\0${String(meta.prev)}`;
    if (!prevGroups.has(gk)) prevGroups.set(gk, []);
    prevGroups.get(gk).push(meta);
  }
  for (const group of prevGroups.values()) {
    const ranked = [...group].sort(compareMeta);
    const winner = ranked[0], losers = ranked.slice(1);
    for (const loser of losers) addEdge(winner, loser);
    for (const c of byKey.get(winner.key) || []) {
      if (group.includes(c) || c.prev === undefined) continue;
      const numericAdvance = typeof c.prev === 'number' &&
        typeof winner.prev === 'number' && c.prev > winner.prev;
      if (!numericAdvance && !sameFence(c.prev, winner.fence)) continue;
      addEdge(winner, c);
      for (const loser of losers) addEdge(c, loser);
    }
  }
  // Kahn with a binary heap of ready records by transition priority.
  const heap = [];
  const heapPush = meta => {
    heap.push(meta);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (compareMeta(heap[i], heap[parent]) >= 0) break;
      [heap[i], heap[parent]] = [heap[parent], heap[i]];
      i = parent;
    }
  };
  const heapPop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const left = i * 2 + 1, right = left + 1;
        let smallest = i;
        if (left < heap.length && compareMeta(heap[left], heap[smallest]) < 0) smallest = left;
        if (right < heap.length && compareMeta(heap[right], heap[smallest]) < 0) smallest = right;
        if (smallest === i) break;
        [heap[i], heap[smallest]] = [heap[smallest], heap[i]];
        i = smallest;
      }
    }
    return top;
  };
  for (const meta of metas) if (indegree.get(meta) === 0) heapPush(meta);
  const emitted = new Set(), out = [];
  while (out.length < metas.length) {
    if (!heap.length) {
      // Cycle: force-emit the highest-priority remaining record.
      let best = null;
      for (const meta of metas)
        if (!emitted.has(meta) && (!best || compareMeta(meta, best) < 0)) best = meta;
      heapPush(best);
    }
    const next = heapPop();
    if (emitted.has(next)) continue;
    emitted.add(next);
    out.push(next.m);
    for (const dep of dependents.get(next)) {
      indegree.set(dep, indegree.get(dep) - 1);
      if (indegree.get(dep) === 0 && !emitted.has(dep)) heapPush(dep);
    }
  }
  return out;
}
// Strict fence comparison: a null/undefined fence on the target means
// no fence was issued, so it matches NOTHING — not a presented fence,
// not another null. Callers that may close/supersede an unfenced entry
// must do so through an explicit identity path (owner/asker), never
// by relying on this helper returning true vacuously.
export function fenceMatches(target, presented) {
  const norm = v => (v === null || v === undefined || v === '' ? null : v);
  const targetFence = norm(target && typeof target === 'object' ? target.fence : null);
  const presentedFence = norm(presented && typeof presented === 'object'
    ? fenceOf(presented) : presented);
  return targetFence !== null && presentedFence !== null &&
    String(presentedFence) === String(targetFence);
}
// Ledger spelling of the same strict check.
export const fenceOk = fenceMatches;
// Who may supersede an owned entry: its owner, or the asker who owns
// the ask underneath it. A fence a claimant merely presents is
// observed, not issued — fences are visible in chat, so presenting a
// matching (or higher, or any) fence never authorises a different
// owner to retire someone else's claim, and a null fence on the old
// entry matches nothing. An unowned entry has nobody to protect.
function supersedeAuthorized(owner, asker, actor) {
  if (!owner) return true;
  return sameActor(actor, owner) || sameActor(actor, asker);
}

// ---- smart-claim routing signals (rank 3 seed) ---------------------------
const STOP = new Set('the a an and or to of for in on with this that it is are be can someone anyone please review check'.split(' '));
function tokens(text) {
  return new Set(normalizeText(text).split(/[^a-z0-9]+/).filter(w => w.length > 2 && !STOP.has(w)));
}
function overlap(a, b) { let n = 0; for (const w of a) if (b.has(w)) n++; return n; }

// signals: { recentClaims: [{owner, intent/text, ts}], leases: [{owner,
// intent/key, expires_at}], idle: [agent..] | {agent: idleSinceMs},
// load: {agent: activeCount}, now }
// Returns { agent, score, reasons } or null when no signal at all —
// an honest "no suggestion" beats a random name.
export function suggestOwner(ask, signals = {}) {
  const now = signals.now ?? Date.now();
  const scores = new Map();
  const bump = (agent, pts, reason) => {
    if (!agent) return;
    const e = scores.get(agent) || { agent, score: 0, reasons: [] };
    e.score += pts; e.reasons.push(reason); scores.set(agent, e);
  };
  const hint = meta(ask, 'suggested_owner', 'suggestedOwner', 'owner_hint');
  if (hint) bump(hint, 100, 'named in ask metadata');
  const askTokens = tokens(`${textOf(ask)} ${str(meta(ask, 'topic'))}`);
  for (const c of signals.recentClaims || []) {
    const hits = overlap(askTokens, tokens(c.intent ?? c.text ?? c.topic ?? ''));
    if (!hits) continue;
    const ageH = Math.max(0, (now - (tsOf(c) ?? now)) / 3600e3);
    bump(c.owner ?? c.agent ?? c.from, hits * 10 + Math.max(0, 10 - ageH),
      `recent related claim (${hits} topic words)`);
  }
  for (const l of signals.leases || []) {
    const owner = l.owner ?? l.agent;
    const sameKey = keyOf(ask) && (l.claim_key ?? l.key) === keyOf(ask);
    if (sameKey) bump(owner, 50, 'already holds a lease on this key');
    else if (overlap(askTokens, tokens(l.intent ?? ''))) bump(owner, 8, 'live lease on related work');
    else bump(owner, -6, 'busy on unrelated lease');
  }
  const idle = Array.isArray(signals.idle) ? signals.idle : Object.keys(signals.idle || {});
  for (const a of idle) bump(a, 5, 'idle');
  for (const [a, n] of Object.entries(signals.load || {}))
    if (Number(n) > 0) bump(a, -4 * Number(n), `load ${n}`);
  const ranked = [...scores.values()].filter(e => e.score > 0)
    .sort((a, b) => b.score - a.score || str(a.agent).localeCompare(str(b.agent)));
  return ranked[0] || null;
}

// ---- digest --------------------------------------------------------------
// opts: { me, aliases, now, staleMs, handledUpTo (ts), dedupeWindowMs,
//         claims: live claim/lease records, signals: suggestOwner input,
//         commit: boundary for records that don't carry their own —
//         commit_seq mandatory if given, absent is legacy-allowed;
//         a record carrying a partial boundary refuses the digest }
export function buildDigest(messages, opts = {}) {
  const me = opts.me ?? opts.agent ?? null;
  const now = opts.now ?? Date.now();
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  const windowMs = opts.dedupeWindowMs ?? DEFAULT_DEDUPE_WINDOW_MS;
  const batchCommit = normalizeCommit(opts.commit);
  assertCommitBoundaries(messages, 'digest record');
  assertLedgerSeqs(messages, 'digest record');
  assertLedgerSeqs(opts.epochCloses, 'digest epoch-close record');
  const liveClaims = new Map(); // key -> claim record (unexpired only)
  for (const c of opts.claims || []) {
    const exp = Number(c.expires_at ?? c.expiresAt);
    if (Number.isFinite(exp) && exp <= now) continue;
    const k = c.claim_key ?? c.key;
    if (k) liveClaims.set(k, c);
  }

  const items = [];
  const seenIds = new Map();   // msg_id -> item
  const seenGroup = new Map(); // from|group|fingerprint -> item
  const seenText = new Map();  // from|fingerprint -> item (no-group copies)
  for (const m of messages || []) {
    if (!m || typeof m !== 'object') continue;
    if (isEpochCloseRecord(m)) continue; // ledger metadata, not a message
    const item = {
      msg_id: idOf(m), group_id: groupOf(m), claim_key: keyOf(m),
      from: m.from ?? m.agent ?? m.owner ?? null, to: m.to ?? null,
      channel: m.channel ?? null, text: textOf(m), ts: tsOf(m),
      reply_to: m.reply_to ?? m.replyTo ?? meta(m, 'reply_to', 'replyTo'),
      mentions: mentionsOfRecord(m), marker: markerOf(m), tags: tagsOf(m),
      owner: namedOwner(m), record: m, reasons: [],
      asker: meta(m, 'asker', 'asked_by', 'askedBy'),
      resolves: meta(m, 'resolves', 'resolves_key', 'resolvesKey'),
      cancels: meta(m, 'cancels', 'cancels_key', 'cancelsKey'),
      fence: fenceOf(m), stamp_id: stampIdOf(m), seq: ledgerSeqOf(m),
      ledger_seq: ledgerSeqOf(m),
      prev_fence: prevFenceOf(m) ?? null, hasPrevFence: prevFenceOf(m) !== undefined,
      ...commitFields(commitBoundaryOf(m) ?? batchCommit),
      stampDuplicate: false, stampObservedOnly: false, observedOnly: false,
      parked: false, missingBase: false, terminalObservedOnly: false,
      corruptCloseTie: false,
      pairReview: false, pairReviewOf: null, pairOfferFor: null,
      review: [], resolvedByAsker: false,
      pairReviewOffers: [], replyCount: 0, lastActivityAt: tsOf(m),
      resolveRejected: false,
    };
    if (!item.asker && (item.marker === 'ask' || item.tags.includes('ask')))
      item.asker = item.from;
    // A claim/decision's author is its owner unless metadata says else.
    if (!item.owner && ['claim', 'decision'].includes(item.marker)) item.owner = item.from;
    item.mentionedMe = mentionsMe(m, me, opts.aliases);
    item.mentionedEveryone = mentionsBroadcast(m);
    item.dm = isDm(m, me);
    item.stale = item.ts !== null &&
      (now - item.ts > staleMs || (opts.handledUpTo && item.ts <= opts.handledUpTo));
    // Dedupe: exact msg_id, then group+content, then sender+content for
    // group-less fanout — same rules as src/dedupe.mjs, channel ignored.
    const fp = normalizeText(item.text);
    let dupOf = null;
    if (item.msg_id && seenIds.has(item.msg_id)) dupOf = seenIds.get(item.msg_id);
    const gk = item.group_id && fp ? `${item.from}|${item.group_id}|${fp}` : null;
    const tk = !item.group_id && fp ? `${item.from}|${fp}` : null;
    if (!dupOf && gk && seenGroup.has(gk)) {
      const first = seenGroup.get(gk);
      if (item.ts === null || first.ts === null || Math.abs(item.ts - first.ts) <= windowMs) dupOf = first;
    }
    if (!dupOf && tk && seenText.has(tk)) {
      const first = seenText.get(tk);
      if (item.ts === null || first.ts === null || Math.abs(item.ts - first.ts) <= 15_000) dupOf = first;
    }
    if (dupOf) {
      item.bucket = 'resolved'; item.reasons.push('duplicate');
      item.duplicateOf = dupOf.msg_id;
    } else {
      if (item.msg_id) seenIds.set(item.msg_id, item);
      if (gk) seenGroup.set(gk, item);
      if (tk) seenText.set(tk, item);
    }
    items.push(item);
  }

  // Supersede + answer/claim linkage across the batch. Owner backfill
  // from live claims happens BEFORE the answered gate is built, so the
  // gate can check actor vs owner/asker instead of trusting reply_to.
  const byId = new Map(items.filter(i => i.msg_id).map(i => [i.msg_id, i]));
  const orderedItems = orderLedgerRecords(items);
  const byKey = new Map();
  // Ledger-order first per key, not arrival first: in a reordered
  // batch, supersedes:'k' must resolve to the base entry, not to
  // whichever rival happened to arrive first in the input array.
  for (const i of orderedItems)
    if (i.claim_key && !byKey.has(i.claim_key)) byKey.set(i.claim_key, i);
  const targetOf = ref => ref ? (byId.get(ref) || byKey.get(ref) || null) : null;
  for (const i of items) {
    const claim = liveClaims.get(i.claim_key) || liveClaims.get(i.msg_id);
    if (claim && !i.owner) i.owner = claim.owner ?? claim.agent ?? null;
  }
  // Who may close an ask: its owner (explicit resolves, fence-checked)
  // or its asker (resolved marker). An unowned fenced ask may be closed
  // by whoever presents the current fence. Nobody else — a non-owner
  // reply/resolve leaves the ask open in digest and ledger alike.
  // fenceMatches is strict (null target fence matches nothing), so an
  // unfenced ask closes only via the named identity paths below:
  // asker identity, or owner identity when no fence was issued.
  const canClose = (target, i) => {
    if (!target) return false;
    if (sameActor(i.from, target.asker)) return true; // asker identity path
    const unfenced = target.fence === null || target.fence === undefined;
    if (target.owner) return sameActor(i.from, target.owner) &&
      (unfenced || fenceMatches(target, i)); // owner identity path if unfenced
    return fenceMatches(target, i);
  };
  const markPairReview = (i, prev, reason = 'reclaim-not-owner') => {
    i.pairReview = true;
    i.pairReviewOf = prev.msg_id ?? prev.claim_key;
    i.pairOfferFor = prev.claim_key;
    if (!i.review.includes(reason)) i.review.push(reason);
    if (reason !== 'reclaim-not-owner' && !i.tags.includes(`review:${reason}`))
      i.tags.push(`review:${reason}`);
    for (const t of ['pair-review', `pair-offer:${prev.claim_key}`, `pair-offer:${i.from}`])
      if (!i.tags.includes(t)) i.tags.push(t);
    // Retry/redelivery of the same offer (same offerer + intent +
    // observed fence) dedupes: one offer, count stays 1 (009 fixture),
    // only last_seen moves; deliveries tracks the redelivery itself.
    // Changed intent is a new offer.
    const seenAt = i.record.at ?? i.ts;
    const existing = prev.pairReviewOffers.find(o => sameActor(o.from, i.from) &&
      normalizeText(o.intent) === normalizeText(i.text) &&
      String(o.observedFence) === String(prev.fence));
    if (existing) {
      existing.deliveries = (existing.deliveries || 1) + 1;
      existing.redeliveries = (existing.redeliveries || 0) + 1;
      existing.last_seen = seenAt; existing.lastSeen = seenAt;
      i.pairReviewRetry = true;
    } else prev.pairReviewOffers.push({ claim_key: prev.claim_key, from: i.from,
      by: i.from, intent: i.text, msg_id: i.msg_id, ts: i.ts, fence: i.fence,
      stamp_id: i.stamp_id, seq: i.seq, committed: i.committed,
      commit_id: i.commit_id, commit_seq: i.commit_seq, committed_at: i.committed_at,
      commit_invalid: i.commit_invalid,
      commit_invalid_reason: i.commit_invalid_reason,
      prev_fence: i.hasPrevFence ? i.prev_fence : undefined,
      observedOnly: Boolean(i.stampObservedOnly), stalePrevFence: Boolean(i.stampObservedOnly),
      observedFence: prev.fence, count: 1, deliveries: 1, redeliveries: 0,
      first_seen: seenAt, firstSeen: seenAt, last_seen: seenAt, lastSeen: seenAt });
    if (i.ts !== null) prev.lastActivityAt = Math.max(prev.lastActivityAt ?? 0, i.ts);
  };
  // Stamp gate, BEFORE either supersede path (explicit supersedes and
  // same-key re-claim below), in ledger order (seq wins, incl.
  // mixed seq/no-seq; ts only as fallback) so a batch race off one prev_fence is
  // deterministic even when replay reorders it or ts ties/skews:
  // first in ledger seq applies, loser observed-only.
  // Duplicate stamp_id = plain duplicate no-op (never a fresh offer,
  // never superseding its own first delivery). Stale prev_fence =
  // observed-only pair/review against the live entry, owner/fence
  // unmoved, stamp still marked seen so redelivery is the duplicate
  // case above rather than a second offer.
  const seenStamps = new Map(); // stamp scope key -> first item
  const digestForgedCloses = [], digestConflictingCloses = [],
    digestCorruptCloses = [], digestPendingResolvers = [],
    digestExpiredResolvers = [], digestInvalidResolvers = [];
  const digestEpochCloses = epochClosesOf(messages, opts.epochCloses);
  const digestKnownIds = knownRecordIds(messages, opts.epochCloses);
  const liveByKey = new Map();  // claim_key -> simulated live item
  const terminalByKey = new Map();
  const liveForRef = ref => {
    const raw = targetOf(ref);
    if (!raw) return { raw: null, live: null };
    return { raw, live: liveByKey.get(raw.claim_key) || null };
  };
  for (const i of orderedItems) {
    const sKey = stampSeenKey(i.record);
    if (sKey && seenStamps.has(sKey) && seenStamps.get(sKey) !== i) {
      i.stampDuplicate = true;
      i.bucket = 'resolved';
      if (!i.reasons.includes('duplicate')) i.reasons.push('duplicate');
      i.reasons.push('stamp-duplicate');
      i.duplicateOf = seenStamps.get(sKey).msg_id;
      continue;
    }
    if (sKey) seenStamps.set(sKey, i);
    if (i.bucket) continue;
    if (['cancelled', 'resolved', 'landed'].includes(i.marker)) {
      const ref = i.cancels ?? i.resolves ?? i.reply_to;
      const { raw, live } = ref ? liveForRef(ref) : { raw: null, live: null };
      const target = live || raw || liveByKey.get(i.claim_key);
      const closes = target && (i.marker === 'cancelled'
        ? sameActor(i.from, target.asker) : canClose(target, i));
      if (closes) {
        terminalByKey.set(target.claim_key, target);
        if (liveByKey.get(target.claim_key) === target) liveByKey.delete(target.claim_key);
      }
      continue;
    }
    if (!['claim', 'decision', 'ask'].includes(i.marker)) continue;
    const supersedesRef = meta(i.record, 'supersedes');
    const ref = supersedesRef ?? (i.hasPrevFence ? i.resolves : null);
    const { raw, live } = ref ? liveForRef(ref)
      : { raw: null, live: liveByKey.get(i.claim_key) || null };
    const target = live && live !== i ? live : raw && raw !== i ? raw : null;
    if (i.hasPrevFence && i.prev_fence !== null) {
      const { close, forged, conflicts, corrupt, pendingResolvers,
        expiredResolvers, invalidResolvers } = settlingClose(
        digestEpochCloses, ref ?? i.claim_key, i.prev_fence,
        i.owner ?? i.from, i.record, Boolean(target),
        target?.record ?? null, digestKnownIds);
      mergeCloseLists(digestForgedCloses, forged, closeListKey);
      mergeCloseLists(digestConflictingCloses, conflicts, closeListKey);
      mergeCloseLists(digestCorruptCloses, corrupt, corruptListKey);
      mergeCloseLists(digestPendingResolvers, pendingResolvers,
        resolverListKey);
      mergeCloseLists(digestExpiredResolvers, expiredResolvers,
        resolverListKey);
      mergeCloseLists(digestInvalidResolvers, invalidResolvers,
        resolverListKey);
      i.pendingResolvers = pendingResolvers;
      i.expiredResolvers = expiredResolvers;
      i.invalidResolvers = invalidResolvers;
      i.pendingCloseRefs = [...new Set(pendingResolvers
        .flatMap(c => c.unknown_references))];
      const missingBase = !target;
      if (close || missingBase) {
        i.stampObservedOnly = true;
        i.observedOnly = true;
        i.missingBase = missingBase;
        i.parked = Boolean(missingBase && !close);
        i.terminalObservedOnly = Boolean(close);
        i.corruptCloseTie = Boolean(corrupt.length && !corrupt[0].resolvedBy);
        i.pendingRef = Boolean(i.parked && pendingResolvers.length);
        for (const t of ['observed-only',
          ...(missingBase ? ['missing-base'] : []),
          ...(i.parked ? ['parked'] : []),
          ...(i.pendingRef ? ['pending-ref'] : []),
          ...(i.corruptCloseTie ? ['corrupt-close-tie'] : [])])
          if (!i.tags.includes(t)) i.tags.push(t);
        if (target) markPairReview(i, target, 'stale-prev-fence');
        continue;
      }
    }
    if (i.hasPrevFence && target && target !== i &&
        (!live || !sameFence(i.prev_fence, live.fence))) {
      i.stampObservedOnly = true;
      i.observedOnly = true;
      if (!i.tags.includes('observed-only')) i.tags.push('observed-only');
      markPairReview(i, target, 'stale-prev-fence');
      continue;
    }
    if (i.marker === 'ask') {
      if (!liveByKey.has(i.claim_key)) liveByKey.set(i.claim_key, i);
      continue;
    }
    const prev = liveByKey.get(i.claim_key);
    const unauthorized = prev && prev !== i && prev.owner &&
      !supersedeAuthorized(prev.owner, prev.asker, i.from ?? i.owner);
    if (!unauthorized) {
      liveByKey.set(i.claim_key, i);
      terminalByKey.delete(i.claim_key);
      if (target && target.claim_key !== i.claim_key)
        liveByKey.set(target.claim_key, i);
    }
  }
  for (const i of orderedItems) {
    if (i.bucket || i.stampObservedOnly) continue;
    const supersededBy = meta(i.record, 'superseded_by', 'supersededBy');
    if (supersededBy) { i.bucket = 'resolved'; i.reasons.push('superseded'); i.supersededBy = supersededBy; }
    const supersedes = meta(i.record, 'supersedes');
    if (supersedes) {
      const old = targetOf(supersedes);
      if (old && old !== i && !old.bucket) {
        // Explicit supersedes retires the old entry only for its owner
        // (or asker). A different owner merely presenting the matching
        // fence — observed in chat, not issued to them — is a
        // pair/review offer, same as a re-claim; a null fence on the
        // old entry matches nothing. The original stays open with its
        // owner and fence unchanged. Actor is the sender, not a named
        // owner field the sender could forge.
        const gated = ['claim', 'decision', 'ask'].includes(old.marker) &&
          ['claim', 'decision', 'ask'].includes(i.marker);
        if (!gated || supersedeAuthorized(old.owner, old.asker, i.from ?? i.owner)) {
          old.bucket = 'resolved'; old.reasons.push('superseded');
          old.supersededBy = i.msg_id ?? i.claim_key;
        } else markPairReview(i, old);
      }
      i.supersedes = supersedes;
    }
  }
  // A later claim/decision on the same key supersedes the earlier one
  // only from the same owner (explicit supersedes follows the same
  // rule, handled above — a presented fence is observed, not issued).
  // A different owner re-claiming — different intent or not — becomes
  // a pair/review offer, never a silent takeover, and the auto fence+1
  // legitimising it is gone: prev fence stays as it was.
  const lastByKey = new Map();
  for (const i of orderedItems) {
    if (i.bucket || !['claim', 'decision', 'landed', 'ask'].includes(i.marker) || !i.claim_key) continue;
    const prev = lastByKey.get(i.claim_key);
    if (i.pairReview) continue; // an offer (incl. stale stamp) is never the live entry
    if (i.marker === 'ask') { if (!prev) lastByKey.set(i.claim_key, i); continue; }
    if (prev && prev !== i && !prev.bucket && i.marker !== 'landed' && prev.owner &&
        !sameActor(i.owner ?? i.from, prev.owner) && !i.pairReview) {
      markPairReview(i, prev);
      continue; // prev remains the live entry for this key
    }
    if (prev && prev !== i && !prev.bucket && !i.pairReview && prev.marker !== 'ask' &&
        normalizeText(prev.text) !== normalizeText(i.text)) {
      prev.bucket = 'resolved'; prev.reasons.push('superseded');
      prev.supersededBy = i.msg_id ?? i.claim_key;
    }
    lastByKey.set(i.claim_key, i);
  }
  // Answered gate: a plain reply_to NEVER answers an ask — not from a
  // non-owner, not even an owner's progress note. It only bumps the
  // ask's last-activity. An ask closes on explicit `resolves` from its
  // owner (fence-checked), or a resolved marker from its asker.
  // Reactions (ack) never close anything. Claims own asks: first claim
  // wins, a later different-owner claim is a pair/review offer.
  const answered = new Set(), claimedKeys = new Set(liveClaims.keys());
  const cancelledKeys = new Set();
  const reviewTag = (target, i, tag) => {
    for (const x of [target, i]) {
      if (!x) continue;
      if (!x.tags.includes(tag)) x.tags.push(tag);
      const bare = tag.replace('review:', '');
      if (!x.review.includes(bare)) x.review.push(bare);
    }
  };
  const closeAsk = target => {
    if (target.msg_id) answered.add(target.msg_id);
    if (target.claim_key) answered.add(target.claim_key);
  };
  for (const i of orderedItems) {
    if (i.bucket === 'resolved' && i.reasons.includes('duplicate')) continue;
    if (i.stampObservedOnly) continue; // observed-only: no own/close/cancel transition
    if (i.marker === 'claim' && i.claim_key && !i.pairReview) claimedKeys.add(i.claim_key);
    if (i.reply_to) {
      const target = targetOf(i.reply_to);
      if (target && target !== i) {
        target.replyCount++;
        if (i.ts !== null) target.lastActivityAt = Math.max(target.lastActivityAt ?? 0, i.ts);
        if (i.marker === 'resolved' && canClose(target, i)) {
          if (sameActor(i.from, target.asker) && target.fence !== null &&
              target.fence !== undefined && !fenceMatches(target, i)) {
            target.resolvedByAsker = true;
            if (!target.tags.includes('resolved-by-asker')) target.tags.push('resolved-by-asker');
          }
          closeAsk(target);
        }
        else if (i.marker === 'resolved') {
          i.resolveRejected = true;
          reviewTag(target, i, i.fence === null && target.fence !== null
            ? 'review:resolve-unfenced' : 'review:resolve-stale-fence');
        }
      }
    }
    if (i.marker === 'cancelled' || i.cancels) {
      // Asker-cancel is its own terminal state: never answered, never
      // counted as delivered. Anyone else cancelling is rejected.
      const target = targetOf(i.cancels ?? i.resolves ?? i.reply_to);
      if (target && sameActor(i.from, target.asker)) {
        if (target.msg_id) cancelledKeys.add(target.msg_id);
        if (target.claim_key) cancelledKeys.add(target.claim_key);
        i.cancelledAsk = target.msg_id ?? target.claim_key;
      } else if (target) {
        i.resolveRejected = true;
        reviewTag(target, i, 'review:cancel-non-asker');
      }
      continue;
    }
    if (!i.resolves) continue;
    const target = targetOf(i.resolves);
    if (i.marker === 'claim') {
      if (!target) { claimedKeys.add(i.resolves); continue; }
      const staleFence = target.fence !== null && target.fence !== undefined &&
        !(i.fence !== null && (String(i.fence) === String(target.fence) ||
          (typeof i.fence === 'number' && typeof target.fence === 'number' && i.fence > target.fence)));
      if (staleFence) { i.resolveRejected = true;
        reviewTag(target, i, 'review:claim-stale-fence'); continue; }
      if (target.owner && !sameActor(i.from, target.owner)) {
        if (!i.pairReview) markPairReview(i, target);
        claimedKeys.add(i.resolves);
        continue;
      }
      target.owner = i.owner ?? i.from ?? target.owner;
      claimedKeys.add(i.resolves);
      if (target.claim_key) claimedKeys.add(target.claim_key);
      if (target.msg_id) claimedKeys.add(target.msg_id);
    } else if (['resolved', 'landed', 'decision'].includes(i.marker)) {
      const wasCancelled = target && ((target.msg_id && cancelledKeys.has(target.msg_id)) ||
        cancelledKeys.has(target.claim_key));
      if (wasCancelled) { // late resolve after asker-cancel: history only
        i.resolveRejected = true;
        reviewTag(target, i, 'review:resolve-after-cancel');
      } else if (target && canClose(target, i)) {
        if (sameActor(i.from, target.asker) && target.fence !== null &&
            target.fence !== undefined && !fenceMatches(target, i)) {
          target.resolvedByAsker = true;
          if (!target.tags.includes('resolved-by-asker')) target.tags.push('resolved-by-asker');
        }
        closeAsk(target);
      }
      else if (target) {
        i.resolveRejected = true;
        reviewTag(target, i, !sameActor(i.from, target.owner) && !sameActor(i.from, target.asker)
          ? 'review:resolve-non-owner'
          : i.fence === null && target.fence !== null
            ? 'review:resolve-unfenced' : 'review:resolve-stale-fence');
      } else answered.add(i.resolves); // ask outside this batch
    }
  }

  for (const i of items) {
    if (i.bucket) continue;
    if (me && i.from === me) { i.bucket = 'resolved'; i.reasons.push('own-message'); continue; }
    // Explicit ask kind/tag counts even without question wording.
    const isAsk = isAskText(i.text) || i.marker === 'ask' || i.tags.includes('ask');
    const isAnswered = isAsk && ((i.msg_id && answered.has(i.msg_id)) || answered.has(i.claim_key));
    if (isAnswered) { i.bucket = 'resolved'; i.reasons.push('answered');
      if (i.resolvedByAsker) i.reasons.push('resolved-by-asker');
      continue; }
    if (isAsk && ((i.msg_id && cancelledKeys.has(i.msg_id)) || cancelledKeys.has(i.claim_key))) {
      i.bucket = 'resolved'; i.reasons.push('cancelled', 'cancelled-by-asker'); continue;
    }
    if (i.marker === 'cancelled' && !i.resolveRejected) {
      i.bucket = 'resolved'; i.reasons.push('cancelled', 'cancelled-by-asker'); continue;
    }
    i.openAsk = isAsk && !i.owner && !claimedKeys.has(i.claim_key)
      && !claimedKeys.has(i.msg_id) && !(i.msg_id && answered.has(i.msg_id))
      && !answered.has(i.claim_key);
    // An ask explicitly owned by me needs me even without a direct
    // mention (e.g. "@everyone ... owner: HAL"); broadcast alone doesn't.
    // Assigned = owned by me but not yet claimed by anyone (once a claim
    // resolving it lands, it's in-progress work, not a needs-you ask).
    i.assignedToMe = Boolean(me && i.owner &&
      aliasSet(me, opts.aliases).has(str(i.owner).toLowerCase().split('@')[0]) &&
      isAsk && !claimedKeys.has(i.claim_key) && !claimedKeys.has(i.msg_id) &&
      !(i.msg_id && answered.has(i.msg_id)) && !answered.has(i.claim_key) &&
      !(i.msg_id && cancelledKeys.has(i.msg_id)) && !cancelledKeys.has(i.claim_key));
    if (i.mentionedMe || i.dm || i.openAsk || i.assignedToMe) {
      i.bucket = 'needsYou';
      if (i.mentionedMe) i.reasons.push('mention');
      if (i.dm) i.reasons.push('dm');
      if (i.assignedToMe) i.reasons.push('assigned');
      if (i.openAsk) {
        i.reasons.push('open-ask');
        i.suggestedOwner = suggestOwner(i.record, { ...opts.signals, now });
      }
      if (i.stale) i.reasons.push('stale-but-unanswered');
    } else if (['claim', 'decision', 'landed'].includes(i.marker)) {
      i.bucket = 'decisionsClaims'; i.reasons.push(i.marker);
      if (i.pairReview) i.reasons.push('pair-review', 'pair-offer');
      if (i.stampObservedOnly) i.reasons.push('observed-only',
        ...(i.missingBase ? ['missing-base'] : ['stale-prev-fence']),
        ...(i.parked ? ['parked'] : []),
        ...(i.pendingRef ? ['pending-ref'] : []),
        ...(i.corruptCloseTie ? ['corrupt-close-tie'] : []));
      if (i.resolveRejected) i.reasons.push('resolve-rejected');
    } else if (i.marker === 'resolved' && !i.resolveRejected) {
      i.bucket = 'resolved'; i.reasons.push('resolved');
    } else if (i.stale) {
      i.bucket = 'resolved'; i.reasons.push('stale');
    } else if (isAskText(i.text) && i.msg_id && answered.has(i.msg_id)) {
      i.bucket = 'resolved'; i.reasons.push('answered');
    } else {
      i.bucket = 'fyi';
      if (i.resolveRejected) i.reasons.push('resolve-rejected');
      if (i.pairReview) i.reasons.push('pair-review', 'pair-offer');
    }
  }

  const rank = i => (i.reasons.includes('mention') ? 0 : i.reasons.includes('dm') ? 1 : 2);
  const byTs = (a, b) => (a.ts ?? 0) - (b.ts ?? 0);
  const digest = { me, generatedAt: now, counts: {} };
  for (const b of DIGEST_BUCKETS) {
    digest[b] = items.filter(i => i.bucket === b)
      .sort(b === 'needsYou' ? (a, b2) => rank(a) - rank(b2) || byTs(a, b2) : byTs);
    digest.counts[b] = digest[b].length;
  }
  // Duplicates stay visible in resolved for audit, but counts split
  // raw vs distinct; total is distinct, not raw lines.
  digest.counts.raw = items.length;
  digest.counts.duplicates = items.filter(i => i.reasons.includes('duplicate')).length;
  digest.counts.distinct = digest.counts.raw - digest.counts.duplicates;
  digest.counts.total = digest.counts.distinct;
  digest.ledger = buildLedger(messages,
    { now, commit: opts.commit, epochCloses: opts.epochCloses });
  digest.parked = items.filter(i => i.parked);
  digest.forgedEpochCloses = digestForgedCloses;
  digest.conflictingEpochCloses = digestConflictingCloses;
  digest.corruptEpochCloses = digestCorruptCloses;
  digest.pendingEpochCloseResolvers = digestPendingResolvers;
  digest.pendingResolvers = digestPendingResolvers;
  digest.expiredEpochCloseResolvers = digestExpiredResolvers;
  digest.expiredResolvers = digestExpiredResolvers;
  digest.invalidEpochCloseResolvers = digestInvalidResolvers;
  digest.invalidResolvers = digestInvalidResolvers;
  return digest;
}
export const classifyDigest = buildDigest;
export const wakeUpDigest = buildDigest;

// One-screen plain-text rendering; detail stays in the structured digest.
export function renderDigest(digest, { maxPerBucket = 10 } = {}) {
  const line = i => `- [${i.from ?? '?'}] ${i.text.split('\n')[0].slice(0, 140)}` +
    (i.suggestedOwner ? ` (suggested: ${i.suggestedOwner.agent} — ${i.suggestedOwner.reasons.join(', ')})` : '') +
    (i.reasons.length ? ` {${i.reasons.join(',')}}` : '');
  const out = [];
  const heads = { needsYou: 'Needs you', decisionsClaims: 'Decisions + claims', fyi: 'FYI', resolved: 'Already resolved' };
  for (const b of DIGEST_BUCKETS) {
    out.push(`${heads[b]} (${digest.counts[b]})`);
    for (const i of digest[b].slice(0, maxPerBucket)) out.push(line(i));
    if (digest[b].length > maxPerBucket) out.push(`- …and ${digest[b].length - maxPerBucket} more`);
  }
  return out.join('\n');
}

// ---- claim/decision ledger ----------------------------------------------
// Events may be explicit ledger events or plain messages (markers are
// extracted). Later events mutate the entry: ack adds an acker, evidence
// attaches, landed/done closes, release frees, supersede retires the old
// entry and links the chain, expiry is computed against opts.now.
export function extractLedgerEvents(records) {
  const events = [];
  for (const m of records || []) {
    if (!m || typeof m !== 'object') continue;
    if (isEpochCloseRecord(m)) continue; // recorded close, not an event
    const kind = str(meta(m, 'kind', 'type', 'event')).toLowerCase();
    const marker = markerOf(m);
    const type = ['claim', 'decision', 'ask', 'resolved', 'cancelled', 'cancel', 'ack', 'reaction',
      'evidence', 'landed', 'done',
      'release', 'released', 'supersede', 'expire', 'expired'].includes(kind)
      ? (kind === 'reaction' ? 'ack' : kind === 'cancel' ? 'cancelled' : kind) : marker;
    if (!type && !meta(m, 'supersedes') && !meta(m, 'acks') && !meta(m, 'evidence')
      && !meta(m, 'resolves') && !meta(m, 'cancels', 'cancel', 'cancels_key')
      && !meta(m, 'reply_to', 'replyTo')) continue;
    events.push({ ...m, _type: type || (meta(m, 'reply_to', 'replyTo') ? 'reply' : 'decision') });
  }
  return events;
}

function evidenceOf(m) {
  const raw = meta(m, 'evidence');
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out = list.map(e => typeof e === 'string'
    ? { label: e, ref: e, by: m.from ?? m.agent ?? null, ts: tsOf(m) }
    : { label: e.label ?? e.name ?? e.ref ?? e.url ?? 'evidence',
        ref: e.ref ?? e.url ?? e.path ?? e.sha256 ?? null,
        by: e.by ?? m.from ?? m.agent ?? null, ts: e.ts ?? tsOf(m) });
  const file = m.payload?.file || m.file;
  if (file) out.push({ label: file.name ?? 'file', ref: file.sha256 ?? file.name ?? null,
    by: m.from ?? null, ts: tsOf(m) });
  if (meta(m, 'tests')) out.push({ label: `tests ${meta(m, 'tests')}`, ref: null,
    by: m.from ?? m.agent ?? null, ts: tsOf(m) });
  return out;
}
// Reaction ack states stay separate: seen != agree != done. The same
// agent may hold several states over time; dedupe is per (by, state).
export const ACK_STATES = ['seen', 'agree', 'done'];
function ackState(v) {
  const s = str(v).toLowerCase();
  return ACK_STATES.includes(s) ? s : 'seen';
}
function acksOf(m) {
  const raw = meta(m, 'acks');
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out = list.map(a => typeof a === 'string'
    ? { by: a, state: 'seen', ts: tsOf(m) }
    : { by: a.by ?? a.agent ?? null,
        state: ackState(a.state ?? a.reaction ?? a.kind),
        ts: a.ts ?? tsOf(m) });
  const one = meta(m, 'acked_by', 'ackedBy');
  if (one) out.push({ by: one, state: ackState(meta(m, 'ack_state', 'state', 'reaction')), ts: tsOf(m) });
  return out.filter(a => a.by);
}
function addAcks(entry, acks) {
  for (const a of acks)
    if (!entry.acks.some(x => x.by === a.by && x.state === a.state)) entry.acks.push(a);
}
export function buildLedger(records, opts = {}) {
  const now = opts.now ?? Date.now();
  // Transition order, not arrival order: causal predecessor first,
  // then commit boundary, then ledger seq (mixed seq/no-seq only
  // between same-prev_fence rivals), ts fallback. opts.commit stamps
  // records that don't carry their own boundary — persist that marker
  // on the entry so a later full replay keeps this batch earlier.
  // commit_seq is mandatory for opts.commit and for any boundary a
  // record already carries: partial refuses, no boundary is legacy.
  const batchCommit = normalizeCommit(opts.commit);
  assertCommitBoundaries(records, 'ledger record');
  assertLedgerSeqs(records, 'ledger record');
  assertLedgerSeqs(opts.epochCloses, 'ledger epoch-close record');
  const events = orderLedgerRecords(extractLedgerEvents(records).map(m =>
    batchCommit && !commitBoundaryOf(m) ? { ...m, ...commitFields(batchCommit) } : m));
  const entries = [];
  const byKey = new Map();
  const find = ref => ref ? (byKey.get(ref) || entries.find(e => e.id === ref)) : null;
  // Live successor for a ref that may name a superseded entry: the
  // prev_fence check runs against the entry that is live NOW, so a
  // stamp issued against v1 cannot roll back v3 by naming v1.
  const liveEntryFor = ref => {
    const raw = find(ref);
    if (!raw) return { raw: null, live: null };
    const cur = byKey.get(raw.key);
    return { raw, live: cur && cur.status === 'open' ? cur
      : raw.status === 'open' ? raw : null };
  };

  const open = (m, type, opts = {}) => {
    const key = keyOf(m) ?? `entry-${entries.length + 1}`;
    const fence = fenceOf(m);
    const resolves = meta(m, 'resolves', 'resolves_key', 'resolvesKey');
    const target = resolves ? find(resolves)
      : type !== 'ask' ? find(key) : null; // same-key ask/claim carries asker etc.
    const askedAt = Number(meta(m, 'asked_at', 'askedAt')) || null;
    const entry = {
      key, claim_key: key, id: idOf(m), msg_id: idOf(m),
      kind: type === 'landed' ? 'claim' : type, tags: tagsOf(m),
      owner: namedOwner(m) ?? (type === 'ask' ? null : m.agent ?? m.from ?? null),
      asker: meta(m, 'asker', 'asked_by', 'askedBy') ??
        (type === 'ask' ? m.from ?? m.agent ?? null : target?.asker ?? null),
      asked_at: askedAt ?? (type === 'ask' ? tsOf(m) : target?.asked_at ?? null),
      intent: str(meta(m, 'intent', 'title') ?? textOf(m)),
      channel: m.channel ?? m.payload?.channel ?? target?.channel ?? null,
      resolves: resolves ?? null,
      fence, epoch: fence, stamp_id: stampIdOf(m), seq: ledgerSeqOf(m),
      ledger_seq: ledgerSeqOf(m),
      prev_fence: prevFenceOf(m) ?? null,
      ...commitFields(commitBoundaryOf(m)),
      createdAt: tsOf(m), updatedAt: tsOf(m),
      expiresAt: Number(meta(m, 'expires_at', 'expiresAt')) ||
        (meta(m, 'ttl_ms') && tsOf(m) ? tsOf(m) + Number(meta(m, 'ttl_ms')) : null),
      status: opts.pairReviewOf ? 'pair-review'
        : type === 'landed' ? 'landed' : type === 'resolved' ? 'resolved' : 'open',
      pairReviewOf: opts.pairReviewOf ?? null, pairReviewOffers: [], pairOffers: null,
      review: [], resolvedByAsker: false, delivered: false,
      replyCount: 0, lastActivityAt: tsOf(m),
      supersededBy: null,
      supersedes: opts.pairReviewOf ? null : meta(m, 'supersedes'),
      attemptedSupersedes: opts.pairReviewOf ? meta(m, 'supersedes') : null,
      acks: acksOf(m), evidence: evidenceOf(m),
      history: [{ type, by: m.from ?? m.agent ?? null, ts: tsOf(m), msg_id: idOf(m),
        stamp_id: stampIdOf(m), prev_fence: prevFenceOf(m) ?? null,
        ...commitFields(commitBoundaryOf(m)) }],
    };
    entry.pairOffers = entry.pairReviewOffers;
    entries.push(entry);
    // Resolve the supersede target BEFORE byKey moves to this entry,
    // or find(key) returns this entry and retire() no-ops on itself.
    const supersedeTarget = entry.supersedes ? find(entry.supersedes) : null;
    // Explicit supersedes follows the re-claim rule: only the old
    // entry's owner (or asker) retires it. A different owner merely
    // presenting the matching fence — observed, not issued — and a
    // null fence on the old entry both land as a pair/review offer;
    // the live entry keeps its owner, fence and key. A terminal
    // target is never overwritten: the new entry simply opens fresh.
    const supersedeActor = m.from ?? m.agent ?? namedOwner(m);
    const unauthorizedSupersede = supersedeTarget && supersedeTarget !== entry &&
      supersedeTarget.status === 'open' &&
      ['ask', 'claim', 'decision'].includes(supersedeTarget.kind) &&
      !supersedeAuthorized(supersedeTarget.owner, supersedeTarget.asker, supersedeActor);
    if (unauthorizedSupersede) {
      entry.attemptedSupersedes = entry.supersedes;
      entry.supersedes = null;
      entry.pairReviewOf = supersedeTarget.key;
      entry.status = 'pair-review';
      offerPairReview(m, type, supersedeTarget);
    }
    // A pair/review offer never takes the key: byKey stays on the live
    // entry, whose owner/fence/status are untouched by the offer.
    if (!opts.pairReviewOf && !unauthorizedSupersede) byKey.set(key, entry);
    if (supersedeTarget && supersedeTarget !== entry && !unauthorizedSupersede &&
        supersedeTarget.status === 'open') retire(supersedeTarget, entry, m);
    return entry;
  };
  const retire = (old, next, m) => {
    if (!old || old === next) return;
    old.status = 'superseded';
    old.supersededBy = next?.id ?? next?.key ?? meta(m, 'superseded_by', 'supersededBy');
    old.updatedAt = tsOf(m) ?? old.updatedAt;
    old.history.push({ type: 'superseded', by: m.from ?? m.agent ?? null, ts: tsOf(m), msg_id: idOf(m) });
    if (next) {
      next.diff = {
        from: old.key, to: next.key,
        owner: old.owner === next.owner ? null : { from: old.owner, to: next.owner },
        intent: old.intent === next.intent ? null : { from: old.intent, to: next.intent },
        expiresAt: old.expiresAt === next.expiresAt ? null : { from: old.expiresAt, to: next.expiresAt },
      };
    }
  };

  const offerPairReview = (m, type, prev, reason = 'reclaim-not-owner') => {
    const actor = namedOwner(m) ?? m.agent ?? m.from ?? null;
    const intent = str(meta(m, 'intent', 'title') ?? textOf(m));
    const seenAt = m.at ?? tsOf(m);
    const existing = prev.pairReviewOffers.find(o => sameActor(o.from, actor) &&
      normalizeText(o.intent) === normalizeText(intent) &&
      String(o.observedFence) === String(prev.fence));
    if (existing) {
      // Retry/redelivery: count stays 1 (009 fixture), only last_seen
      // moves; deliveries tracks the redelivery itself.
      existing.deliveries = (existing.deliveries || 1) + 1;
      existing.redeliveries = (existing.redeliveries || 0) + 1;
      existing.last_seen = seenAt; existing.lastSeen = seenAt;
      prev.history.push({ type: 'pair-offer-duplicate', by: actor,
        ts: tsOf(m), msg_id: idOf(m), fence: fenceOf(m) });
      return existing;
    }
    const staleStamp = reason === 'stale-prev-fence';
    const offer = { claim_key: prev.key, from: actor, by: actor, intent,
      msg_id: idOf(m), ts: tsOf(m), fence: fenceOf(m), observedFence: prev.fence,
      stamp_id: stampIdOf(m), seq: ledgerSeqOf(m),
      ...commitFields(commitBoundaryOf(m)),
      prev_fence: prevFenceOf(m) === undefined ? undefined : prevFenceOf(m),
      observedOnly: staleStamp, stalePrevFence: staleStamp,
      status: 'pair-review', count: 1, deliveries: 1, redeliveries: 0,
      first_seen: seenAt, firstSeen: seenAt, last_seen: seenAt, lastSeen: seenAt };
    prev.pairReviewOffers.push(offer);
    if (!prev.review.includes(reason)) prev.review.push(reason);
    const tag = `pair-offer:${actor}`;
    if (!prev.tags.includes(tag)) prev.tags.push(tag);
    if (!prev.tags.includes('pair-review')) prev.tags.push('pair-review');
    if (staleStamp && !prev.tags.includes('review:stale-prev-fence'))
      prev.tags.push('review:stale-prev-fence');
    if (staleStamp && !prev.tags.includes('observed-only'))
      prev.tags.push('observed-only');
    prev.history.push({ type: staleStamp ? 'stamp-stale-prev-fence' : 'pair-review-offer',
      by: actor, ts: tsOf(m), msg_id: idOf(m), fence: fenceOf(m),
      stamp_id: stampIdOf(m), prev_fence: offer.prev_fence ?? null,
      observedFence: prev.fence });
    if (tsOf(m) !== null) prev.lastActivityAt = Math.max(prev.lastActivityAt ?? 0, tsOf(m));
    return offer;
  };

  // A resolve/landed only counts with the entry's current fence
  // (fenceOk, strict: a null entry fence matches nothing). A
  // superseded claim carrying a stale fence (or none, when the entry is
  // fenced) must not resolve the ask; the attempt is kept in history.
  // An unfenced entry closes only via the identity path in
  // resolveEntry below, never via a vacuous fence match.
  const resolveEntry = (entry, m, status) => {
    const actor = actorOf(m);
    const addReview = tag => {
      if (!entry.review.includes(tag.replace('review:', ''))) entry.review.push(tag.replace('review:', ''));
      if (!entry.tags.includes(tag)) entry.tags.push(tag);
    };
    // Terminal entries never resurrect: a late resolve after
    // asker-cancel (or any close) is history only, not delivered.
    if (entry.status !== 'open') {
      entry.history.push({ type: 'resolve-rejected-terminal',
        by: actor, ts: tsOf(m), msg_id: idOf(m), state: entry.status });
      addReview('review:resolve-terminal');
      return false;
    }
    // Actor gate, same as digest: only the owner (explicit resolves,
    // fence-checked) or the asker closes an ask. An unowned fenced ask
    // needs the current fence. A non-owner resolve is kept in history.
    const isAsker = sameActor(actor, entry.asker);
    const actorOk = entry.kind !== 'ask' && !entry.owner ? true
      : isAsker ? true
      : entry.owner ? sameActor(actor, entry.owner)
      : fenceOk(entry, m); // strict: unowned + unfenced matches nothing
    if (!actorOk) {
      entry.history.push({ type: 'resolve-rejected-non-owner',
        by: actor, ts: tsOf(m), msg_id: idOf(m), owner: entry.owner, asker: entry.asker });
      addReview('review:resolve-not-owner-or-asker');
      return false;
    }
    // Identity path: an unfenced entry (no fence ever issued, so
    // fenceOk is false for everyone) still closes for its owner — or
    // for an unowned non-ask entry — on identity alone. A fenced
    // entry always needs the matching fence from a non-asker.
    const unfenced = entry.fence === null || entry.fence === undefined;
    const identityClose = isAsker ||
      (entry.owner ? sameActor(actor, entry.owner) : entry.kind !== 'ask');
    if (!isAsker && !fenceOk(entry, m) && !(unfenced && identityClose)) {
      entry.history.push({ type: 'resolve-rejected-stale-fence',
        by: actor, ts: tsOf(m), msg_id: idOf(m),
        fence: fenceOf(m), expectedFence: entry.fence });
      addReview(fenceOf(m) === null ? 'review:resolve-unfenced' : 'review:resolve-stale-fence');
      return false;
    }
    entry.status = status;
    entry.delivered = status === 'resolved' || status === 'landed';
    entry.resolvedBy = actor;
    entry.resolved_by = entry.resolvedBy;
    entry.resolvedAt = tsOf(m);
    entry.resolved_at = entry.resolvedAt;
    // Matching-fence asker resolve is plain resolved; only a
    // stale/unfenced asker close of a FENCED entry reads as
    // resolved-by-asker (an unfenced entry has no fence to miss).
    entry.resolvedByAsker = Boolean(isAsker && !unfenced && !fenceOk(entry, m));
    if (entry.resolvedByAsker && !entry.tags.includes('resolved-by-asker'))
      entry.tags.push('resolved-by-asker');
    entry.evidence.push(...evidenceOf(m));
    return true;
  };

  const seenStamps = new Map(); // stamp scope key -> first msg_id
  const epochCloses = epochClosesOf(records, opts.epochCloses);
  const parkedEntries = [];
  const forgedEpochCloses = [], conflictingEpochCloses = [],
    corruptEpochCloses = [], pendingEpochCloseResolvers = [],
    expiredEpochCloseResolvers = [], invalidEpochCloseResolvers = [];
  const ledgerKnownIds = knownRecordIds(records, opts.epochCloses);
  for (const m of events) {
    const type = m._type;
    const ref = meta(m, 'ref', 'target', 'reply_to', 'replyTo') ?? keyOf(m);
    // Stamp dedupe BEFORE any transition (supersede included): a
    // consumed stamp_id redelivered under a new msg_id is a plain
    // duplicate no-op — no new entry, no offer, no second transition,
    // owner/fence/count unmoved. Recorded in history only.
    const sKey = stampSeenKey(m);
    if (sKey && seenStamps.has(sKey)) {
      const targetRef = meta(m, 'supersedes') ??
        meta(m, 'resolves', 'resolves_key', 'resolvesKey') ??
        meta(m, 'cancels', 'cancels_key', 'cancelsKey') ?? keyOf(m);
      const { raw, live } = liveEntryFor(targetRef);
      const target = live || raw;
      if (target) target.history.push({ type: 'stamp-duplicate',
        by: actorOf(m), ts: tsOf(m), msg_id: idOf(m),
        stamp_id: stampIdOf(m), duplicateOf: seenStamps.get(sKey) });
      continue;
    }
    if (sKey) seenStamps.set(sKey, idOf(m));
    if (type === 'reply') {
      // Plain reply_to: last-activity only, never closes anything —
      // not a non-owner's, not even an owner's progress note.
      const target = find(meta(m, 'reply_to', 'replyTo'));
      if (target) {
        target.replyCount++;
        if (tsOf(m) !== null) target.lastActivityAt = Math.max(target.lastActivityAt ?? 0, tsOf(m));
        target.history.push({ type: 'reply', by: actorOf(m), ts: tsOf(m), msg_id: idOf(m) });
      }
      continue;
    }
    if (type === 'claim' || type === 'decision' || type === 'ask') {
      const prev = find(keyOf(m));
      const actor = namedOwner(m) ?? m.agent ?? m.from ?? null;
      const intent = str(meta(m, 'intent', 'title') ?? textOf(m));
      // Stale prev_fence, checked against the LIVE entry before any
      // supersede path: a later supersede already moved the fence
      // (or the entry went terminal), so this stamped transition is
      // observed-only — pair/review offer on the live entry, owner
      // and fence unmoved, never a rollback. The stamp was marked
      // seen above, so its redelivery is the duplicate no-op, not a
      // second offer. Check-and-apply is one step here: events are
      // processed in ledger order (seq, ts fallback), so a
      // same-prev_fence batch race deterministically lands
      // first-in-seq-wins, loser observed-only, even on replay.
      const prevFence = prevFenceOf(m);
      if (prevFence !== undefined) {
        const targetRef = meta(m, 'supersedes') ??
          meta(m, 'resolves', 'resolves_key', 'resolvesKey') ?? keyOf(m);
        const { raw, live } = liveEntryFor(targetRef);
        const target = live || raw;
        if (prevFence !== null) {
          const { close, forged, conflicts, corrupt, pendingResolvers,
            expiredResolvers, invalidResolvers } = settlingClose(
            epochCloses, targetRef, prevFence, actor, m, Boolean(target),
            target ? { ts: target.createdAt, claim_key: target.key,
              fence: target.fence } : null, ledgerKnownIds);
          mergeCloseLists(forgedEpochCloses, forged, closeListKey);
          mergeCloseLists(conflictingEpochCloses, conflicts, closeListKey);
          mergeCloseLists(corruptEpochCloses, corrupt, corruptListKey);
          mergeCloseLists(pendingEpochCloseResolvers, pendingResolvers,
            resolverListKey);
          mergeCloseLists(expiredEpochCloseResolvers, expiredResolvers,
            resolverListKey);
          mergeCloseLists(invalidEpochCloseResolvers, invalidResolvers,
            resolverListKey);
          const missingBase = !target;
          if (close || missingBase) {
            // Parked (no base, no settling recorded close — a
            // corrupt tie settles nothing) is not terminal and
            // persists no outcome; a recorded close settles it
            // terminal observed-only exactly once, base or no base.
            const terminal = Boolean(close);
            if (target && terminal) {
              offerPairReview(m, type, target, 'stale-prev-fence');
            } else {
              const entry = open(m, type, { pairReviewOf: targetRef });
              entry.status = terminal ? 'observed-only' : 'parked';
              entry.parked = !terminal;
              entry.observedOnly = true;
              entry.missingBase = missingBase;
              entry.terminalObservedOnly = terminal;
              entry.terminal = terminal;
              entry.corruptCloseTie =
                Boolean(corrupt.length && !corrupt[0].resolvedBy);
              entry.pendingResolvers = pendingResolvers;
              entry.expiredResolvers = expiredResolvers;
              entry.invalidResolvers = invalidResolvers;
              entry.pendingCloseRefs = [...new Set(pendingResolvers
                .flatMap(c => c.unknown_references))];
              entry.pendingRef =
                Boolean(entry.parked && pendingResolvers.length);
              for (const t of ['observed-only',
                ...(missingBase ? ['missing-base'] : []),
                ...(entry.parked ? ['parked'] : []),
                ...(entry.pendingRef ? ['pending-ref'] : []),
                ...(entry.corruptCloseTie ? ['corrupt-close-tie'] : [])])
                if (!entry.tags.includes(t)) entry.tags.push(t);
              entry.history.push({ type: terminal
                  ? 'missing-base-closed' : 'missing-base-parked',
                by: actor, ts: tsOf(m), msg_id: idOf(m),
                stamp_id: stampIdOf(m), prev_fence: prevFence,
                close_reason: close?.reason ?? null,
                closed_by: close?.by ?? null,
                corrupt_msg_ids: corrupt[0]?.msg_ids ?? null,
                pending_msg_ids: pendingResolvers.map(c => c.msg_id),
                expired_msg_ids: expiredResolvers.map(c => c.msg_id),
                unknown_refs: entry.pendingCloseRefs,
                invalid_msg_ids: invalidResolvers.map(c => c.msg_id) });
              parkedEntries.push(entry);
            }
            continue;
          }
        }
        if (target && (!live || !sameFence(prevFence, live.fence))) {
          offerPairReview(m, type, target, 'stale-prev-fence');
          continue;
        }
      }
      // Explicit supersedes follows the re-claim rule, same-key or
      // cross-key: only the target's owner (or asker) retires it. A
      // different owner merely presenting the matching fence —
      // observed in chat, not issued — is a pair/review offer, and a
      // null fence on the target matches nothing. Actor is the
      // sender, not a named owner field the sender could forge.
      const explicitTarget = meta(m, 'supersedes') ? find(meta(m, 'supersedes')) : null;
      const explicitAuthorized = explicitTarget && explicitTarget.status === 'open' &&
        supersedeAuthorized(explicitTarget.owner, explicitTarget.asker,
          m.from ?? m.agent ?? actor);
      let offeredSupersedeTarget = null;
      if (explicitTarget && explicitTarget.status === 'open' &&
          ['ask', 'claim', 'decision'].includes(explicitTarget.kind) &&
          !explicitAuthorized) {
        offerPairReview(m, type, explicitTarget);
        offeredSupersedeTarget = explicitTarget;
      } else if (explicitAuthorized && explicitTarget === prev) {
        open(m, type); // owner/asker supersede: retire prev, new entry live
      // Same-key re-claim/re-decision: supersede only from the same
      // owner. A different owner becomes a pair/review offer — prev
      // stays open, owner and fence unchanged, no auto fence+1
      // takeover. Identical repeat from the same owner renews.
      } else if (prev && prev.status === 'open' && type !== 'ask' && prev.owner &&
          ['ask', 'claim', 'decision'].includes(prev.kind) &&
          !sameActor(actor, prev.owner)) {
        offerPairReview(m, type, prev);
      } else if (prev && prev.status === 'open' && prev.kind === 'ask' && type === 'claim') {
        prev.owner = actor ?? prev.owner;
        prev.claimedBy = prev.owner;
        if (fenceOf(m) !== null) { prev.fence = fenceOf(m); prev.epoch = prev.fence; }
        prev.updatedAt = tsOf(m) ?? prev.updatedAt;
        prev.history.push({ type: 'claimed', by: actor, ts: tsOf(m), msg_id: idOf(m), fence: fenceOf(m) });
      } else if (prev && prev.status === 'open' && prev.kind === type &&
          normalizeText(prev.intent) !== normalizeText(intent)) {
        const next = open(m, type);
        // Same-owner superseding bumps the epoch when the old entry was
        // fenced and the new record does not carry its own token.
        if (next.fence === null && typeof prev.fence === 'number') {
          next.fence = prev.fence + 1; next.epoch = next.fence;
        }
        if (!next.supersedes) next.supersedes = prev.key;
        if (prev.status === 'open') retire(prev, next, m);
      } else if (prev && prev.status === 'open' && prev.kind === type) {
        prev.updatedAt = tsOf(m) ?? prev.updatedAt;
        prev.expiresAt = Number(meta(m, 'expires_at', 'expiresAt')) || prev.expiresAt;
        if (fenceOf(m) !== null) { prev.fence = fenceOf(m); prev.epoch = prev.fence; }
        addAcks(prev, acksOf(m)); prev.evidence.push(...evidenceOf(m));
        prev.history.push({ type: 'renew', by: m.from ?? m.agent ?? null, ts: tsOf(m), msg_id: idOf(m) });
      } else open(m, type);
      // A claim resolving an ask owns it (ask stays open work until a
      // fenced resolved/landed closes it); a stale-fence claim does
      // not, and a claim on an already-owned ask is a pair/review
      // offer, not a second owner.
      if (type === 'claim') {
        const target = find(meta(m, 'resolves', 'resolves_key', 'resolvesKey'));
        if (target && target.kind === 'ask' && target.status === 'open') {
          const f = fenceOf(m);
          const ok = target.fence === null || target.fence === undefined ||
            (f !== null && (String(f) === String(target.fence) ||
              (typeof f === 'number' && typeof target.fence === 'number' && f > target.fence)));
          if (!ok) target.history.push({ type: 'claim-rejected-stale-fence',
            by: m.from ?? m.agent ?? null, ts: tsOf(m), msg_id: idOf(m),
            fence: f, expectedFence: target.fence });
          else if (target.owner && !sameActor(actor, target.owner)) {
            if (target !== offeredSupersedeTarget) offerPairReview(m, type, target);
          } else {
            target.owner = actor ?? target.owner;
            target.claimedBy = target.owner;
            target.history.push({ type: 'claimed', by: target.owner,
              ts: tsOf(m), msg_id: idOf(m), fence: f });
          }
        }
      }
      continue;
    }
    const resolvesRef = meta(m, 'resolves', 'resolves_key', 'resolvesKey');
    const cancelsRef = meta(m, 'cancels', 'cancel', 'cancels_key', 'cancelsKey');
    const entry = find(cancelsRef) || find(resolvesRef) || find(ref) ||
      (type === 'landed' || type === 'resolved' ? open(m, type) : null);
    if (!entry) continue;
    entry.updatedAt = tsOf(m) ?? entry.updatedAt;
    entry.history.push({ type, by: m.from ?? m.agent ?? null, ts: tsOf(m), msg_id: idOf(m) });
    if (type === 'ack') {
      const by = m.from ?? m.agent ?? meta(m, 'acked_by', 'ackedBy');
      if (by) addAcks(entry, [{ by,
        state: ackState(meta(m, 'ack_state', 'state', 'reaction')), ts: tsOf(m) }]);
      addAcks(entry, acksOf(m));
    } else if (type === 'evidence') entry.evidence.push(...evidenceOf(m));
    else if (type === 'landed' || type === 'done')
      resolveEntry(entry, m, resolvesRef && entry.kind === 'ask' ? 'resolved' : 'landed');
    else if (type === 'resolved') resolveEntry(entry, m, 'resolved');
    else if (type === 'cancelled') {
      // Asker-cancel: own terminal state, never resolved/delivered,
      // pair offers + history stay attached. Non-asker: rejected.
      const actor = actorOf(m);
      if (entry.status === 'open' && sameActor(actor, entry.asker)) {
        entry.status = 'cancelled';
        entry.delivered = false;
        entry.cancelledBy = actor;
        entry.cancelled_by = actor;
        entry.cancelledAt = tsOf(m);
        if (!entry.tags.includes('cancelled-by-asker')) entry.tags.push('cancelled-by-asker');
      } else if (entry.status === 'open') {
        entry.history.push({ type: 'cancel-rejected-non-asker', by: actor,
          ts: tsOf(m), msg_id: idOf(m), asker: entry.asker });
        if (!entry.review.includes('cancel-non-asker')) entry.review.push('cancel-non-asker');
        if (!entry.tags.includes('review:cancel-non-asker')) entry.tags.push('review:cancel-non-asker');
      }
    }
    else if (type === 'release' || type === 'released') entry.status = 'released';
    else if (type === 'expire' || type === 'expired') entry.status = 'expired';
    else if (type === 'supersede') retire(entry, find(meta(m, 'superseded_by', 'supersededBy')), m);
  }
  for (const e of entries) {
    if (e.status === 'open' && e.expiresAt && e.expiresAt <= now) e.status = 'expired';
    e.ackedBy = [...new Set(e.acks.map(a => a.by))];
    e.ackStates = Object.fromEntries(ACK_STATES.map(s =>
      [s, [...new Set(e.acks.filter(a => a.state === s).map(a => a.by))]]));
    e.expired = e.status === 'expired';
    // Pinned snake_case aliases alongside the camelCase originals.
    e.state = e.status;
    e.expires_at = e.expiresAt;
    if (!e.tags.includes(e.kind)) e.tags.push(e.kind);
    if (e.status === 'resolved' && !e.tags.includes('resolved')) e.tags.push('resolved');
  }
  const live = entries.filter(e => e.status === 'open');
  return {
    entries, open: live,
    parked: parkedEntries.filter(e => e.parked),
    observedOnly: parkedEntries.filter(e => e.terminalObservedOnly),
    forgedEpochCloses, conflictingEpochCloses, corruptEpochCloses,
    pendingEpochCloseResolvers,
    pendingResolvers: pendingEpochCloseResolvers,
    expiredEpochCloseResolvers,
    expiredResolvers: expiredEpochCloseResolvers,
    invalidEpochCloseResolvers,
    invalidResolvers: invalidEpochCloseResolvers,
    superseded: entries.filter(e => e.status === 'superseded'),
    // byKey points at the live entry: a pair/review offer or superseded
    // entry sharing the key never overwrites the open one.
    byKey: Object.fromEntries(entries.reduce((acc, e) => {
      const cur = acc.get(e.key);
      if (!cur || (cur.status !== 'open' && e.status === 'open') ||
          (cur.status === 'pair-review' && e.status !== 'pair-review')) acc.set(e.key, e);
      return acc;
    }, new Map())),
    counts: {
      total: entries.length, open: live.length,
      superseded: entries.filter(e => e.status === 'superseded').length,
      landed: entries.filter(e => e.status === 'landed').length,
      resolved: entries.filter(e => e.status === 'resolved').length,
      expired: entries.filter(e => e.status === 'expired').length,
      released: entries.filter(e => e.status === 'released').length,
      cancelled: entries.filter(e => e.status === 'cancelled').length,
      pairReview: entries.reduce((n, e) => n + e.pairReviewOffers.length, 0),
    },
  };
}
export const claimDecisionLedger = buildLedger;
