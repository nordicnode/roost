// Decision pins on the ledger (HAL, 2026-12-24 09:15Z).
// A pin records a settled call so it stops being re-litigated in
// scrollback. Any agent may pin: pinning is just recording, no
// gatekeeping. Pins ride the ledger as kind=decision entries in the
// same stream digest/ledger consumers already read — no second store.
// Append-only: changing a call is a new pin whose `supersedes` points
// back at the old one; the old pin is never edited and carries no
// state field. Active is derived: a pin is active iff no later pin
// supersedes it. HAL can supersede; so can whoever decided the
// original call. Trust check (0012): decided_by must match the
// source message's author, or a pin could attribute a call to
// someone who never made it. Authorship lookup (0009): that match
// is not taken on the pin's word — appendPin resolves source_msg_id
// against the ledger (or a caller-supplied lookup) and refuses an
// unknown source, a source authored by someone else, or an
// ambiguous source id, so a consistently forged author+source pair
// no longer passes shape checks alone. Lookup results get the same
// validation as ledger entries (0012): a decision entry or an entry
// whose own id is not source_msg_id never vouches, and conflicting
// dual id/author spellings refuse as ambiguous. Source entries are
// snapshotted field-by-field exactly once (0012): a getter that
// answers 'HAL' to the validation reads and 'attacker' to the
// author read must not vouch, same treatment makePin got. The opts
// object is read inside the fail-closed try too — a throwing
// lookupSource getter refuses, never throws out of appendPin.
// Existing ledger pins get the same treatment (0008): id,
// supersedes and decided_by are snapshotted before any check and
// re-read for stability — a getter flipping between reads (id
// pin:mine->pin:other dodging the duplicate check, supersedes
// null->pin:old dodging already-superseded, decided_by
// mallory->HAL dodging the supersede-authority check) refuses
// instead of answering each check differently. The whole ledger
// is snapshotted in ONE pass (0012) and that snapshot — never the
// original entries — feeds both the authorship scan and the pin
// checks, so a kind getter answering 'decision' to one pass and
// 'msg' to another cannot be a pin for one check and invisible
// to the other; a final stability re-read after authorship
// refuses any field that flipped during the checks.

const SCOPES = new Set(['digest', 'ledger', 'relay', 'room']);

function isText(v) { return typeof v === 'string' && v.trim().length > 0; }

// --- source authorship lookup -------------------------------------
// A source entry is a ledger/relay message: id under msg_id (relay)
// or id (ledger), author under from (relay) or author. Decision
// pins themselves are never a source for authorship. Dual identity
// fields must agree (0012): msg_id+id or from+author naming
// different values is ambiguous, never silently prefer one spelling.
function sourceIdOf(e) {
  if (!e || typeof e !== 'object' || e.kind === 'decision') return null;
  if (isText(e.msg_id)) return e.msg_id;
  if (isText(e.id)) return e.id;
  return null;
}
function sourceAuthorOf(e) {
  if (!e || typeof e !== 'object') return null;
  if (isText(e.from)) return e.from;
  if (isText(e.author)) return e.author;
  return null;
}
// Read each identity field of a source entry exactly once into a
// plain object; every check and the author read then use the
// snapshot, so a flipping getter cannot answer differently to
// validation than to the author read (0012).
function snapshotSourceEntry(e) {
  return { kind: e.kind, msg_id: e.msg_id, id: e.id, from: e.from, author: e.author };
}
// Why an entry cannot vouch for source_msg_id, or null if it can.
// requireIdMatch is the lookup path (0012): a lookup result is not
// trusted on the caller's word — it must itself be a non-decision
// entry whose own id is exactly the id asked for.
function sourceEntryError(e, source_msg_id, requireIdMatch) {
  if (e.kind === 'decision') {
    return `source_msg_id ${source_msg_id} resolves to a decision pin — pins are never a source`;
  }
  if (isText(e.msg_id) && isText(e.id) && e.msg_id !== e.id) {
    return `source_msg_id ${source_msg_id} entry has conflicting ids (${e.msg_id} vs ${e.id}) — ambiguous source`;
  }
  if (isText(e.from) && isText(e.author) && e.from !== e.author) {
    return `source_msg_id ${source_msg_id} entry has conflicting authors (${e.from} vs ${e.author}) — ambiguous source`;
  }
  if (requireIdMatch && sourceIdOf(e) !== source_msg_id) {
    return `source_msg_id ${source_msg_id} lookup returned entry ${sourceIdOf(e) ?? '(no id)'} — id mismatch, authorship unverified`;
  }
  return null;
}

// Resolve source_msg_id to its author. Sources, in order: entries
// in `ledger`, opts.messages (array), opts.lookupSource (function
// id -> entry|author-string|null, Map, or plain object id->entry).
// Returns {author} or {error}. Fail closed: unknown id, authorless
// entry, conflicting authors for one id, or a throwing lookup all
// refuse rather than wave the pin through.
export function resolveSourceAuthor(source_msg_id, ledger, opts = {}) {
  const authors = new Set();
  let found = false;
  let invalid = null;
  const consider = (e, requireIdMatch = false) => {
    if (typeof e === 'string') { found = true; if (isText(e)) authors.add(e); return; }
    if (!e || typeof e !== 'object') return;
    found = true;
    e = snapshotSourceEntry(e);
    const err = sourceEntryError(e, source_msg_id, requireIdMatch);
    if (err) { invalid ??= err; return; }
    const a = sourceAuthorOf(e);
    if (a) authors.add(a);
  };
  // Snapshot opts inside the fail-closed read (0012): a throwing
  // messages/lookupSource getter refuses instead of escaping.
  let messages, lookup;
  try {
    messages = opts?.messages;
    lookup = opts?.lookupSource ?? opts?.sourceLookup;
  } catch {
    return { error: `source_msg_id ${source_msg_id} lookup could not be read — authorship unverified` };
  }
  try {
    for (const list of [ledger, messages]) {
      if (Array.isArray(list)) {
        // Either id spelling claiming this source pulls the entry in,
        // so a conflicting second spelling is refused, not ignored.
        // A throwing getter anywhere in the scan fails closed (0012)
        // instead of escaping appendPin as an exception. Identity
        // fields are read once into a snapshot (0012 getter flip):
        // kind/msg_id/id for the match, from/author only on a match.
        for (const e of list) {
          if (!e || typeof e !== 'object') continue;
          const snap = { kind: e.kind, msg_id: e.msg_id, id: e.id };
          if (snap.kind !== 'decision'
              && (snap.msg_id === source_msg_id || snap.id === source_msg_id)) {
            snap.from = e.from;
            snap.author = e.author;
            consider(snap);
          }
        }
      }
    }
  } catch {
    return { error: `source_msg_id ${source_msg_id} entry scan failed — authorship unverified` };
  }
  if (lookup !== undefined && lookup !== null) {
    try {
      if (typeof lookup === 'function') consider(lookup(source_msg_id), true);
      else if (lookup instanceof Map) { if (lookup.has(source_msg_id)) consider(lookup.get(source_msg_id), true); }
      else if (typeof lookup === 'object') {
        if (Object.prototype.hasOwnProperty.call(lookup, source_msg_id)) consider(lookup[source_msg_id], true);
      } else return { error: 'lookupSource must be a function, Map, or object' };
    } catch {
      return { error: `source_msg_id ${source_msg_id} lookup failed — authorship unverified` };
    }
  }
  if (invalid) return { error: invalid };
  if (!found) return { error: `source_msg_id ${source_msg_id} not found — authorship unverified, no pin` };
  if (authors.size === 0) return { error: `source_msg_id ${source_msg_id} has no author — authorship unverified` };
  if (authors.size > 1) return { error: `source_msg_id ${source_msg_id} has conflicting authors (${[...authors].join(', ')}) — ambiguous source` };
  return { author: [...authors][0] };
}

function authorshipErrors(input, ledger, opts) {
  if (!isText(input.source_msg_id)) return [];
  const r = resolveSourceAuthor(input.source_msg_id, ledger, opts);
  if (r.error) return [r.error];
  const errors = [];
  if (isText(input.decided_by) && r.author !== input.decided_by) {
    errors.push(`decided_by ${input.decided_by} does not match source_msg_id author ${r.author}`);
  }
  if (isText(input.source_author) && r.author !== input.source_author) {
    errors.push(`source_author ${input.source_author} does not match source_msg_id author ${r.author}`);
  }
  return errors;
}

// decided_at must mean the same instant on every machine (0012/0011/
// 0009/0008): no surrounding whitespace (padded strings parse in local
// time), a time part requires Z/offset (naive times parse local), and
// the WRITTEN calendar fields must exist — Date.parse rolls 2026-02-30
// and T24:00 over instead of refusing. Compare written Y-M-D, not the
// UTC date, so a valid offset time near midnight still passes.
function isValidDecidedAt(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2}))?$/.exec(s);
  if (!m) return false;
  const [, y, mo, d, hh, mm, ss, off] = m;
  const year = +y, month = +mo, day = +d;
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day > daysInMonth) return false;
  if (hh !== undefined) {
    if (+hh > 23 || +mm > 59 || (ss !== undefined && +ss > 59)) return false;
    if (off !== 'Z') {
      const digits = off.slice(1).replace(':', '');
      if (+digits.slice(0, 2) > 23 || +digits.slice(2) > 59) return false;
    }
  }
  return Number.isFinite(Date.parse(s));
}

// makePin(input) -> {ok, pin} | {ok:false, errors}
// input: {id|slug, call, decided_by, decided_at, source_msg_id,
//         source_author, pinned_by, scope?, supersedes?}
// source_author is required (0012): optional meant omitting it
// bypassed the decided_by match entirely. It is stored on the pin
// so appendPin can re-validate the same check, not just shape.
// pinned_by is the recording agent (anyone); decided_by is who made
// the call in the source message. They are deliberately separate.
// makePin(input, opts?) — shape only by default; pass
// {lookupSource} or {messages} (or requireSource with either) to
// also verify authorship at construction. appendPin always verifies.
export function makePin(input = {}, opts = {}) {
  // Null / non-object input returns errors, never throws (0012).
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['pin input must be an object'] };
  }
  // Snapshot every field exactly once (0012 getter flip): a getter
  // that changes value between the check read and the store read
  // must not land a pin whose stored fields were never checked.
  // A throwing getter refuses instead of escaping.
  try {
    const snap = {};
    for (const k of ['slug', 'id', 'call', 'decided_by', 'decided_at',
      'source_msg_id', 'source_author', 'pinned_by', 'scope', 'supersedes']) {
      snap[k] = input[k];
    }
    input = snap;
  } catch {
    return { ok: false, errors: ['pin input could not be read — refusing'] };
  }
  const errors = [];
  // Identity fields are exact (0011): padded ' HAL' is a different
  // decider downstream, so whitespace-padded identities refuse,
  // same as decided_at already does.
  for (const k of ['decided_by', 'source_author', 'pinned_by', 'source_msg_id']) {
    if (isText(input[k]) && input[k] !== input[k].trim()) {
      errors.push(`${k} must not have surrounding whitespace`);
    }
  }
  const slug = isText(input.slug) ? input.slug.trim()
    : isText(input.id) ? input.id.trim().replace(/^pin:/, '') : '';
  if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) errors.push('slug/id must be pin:<stable-slug>');
  // Slug must not silently win over a conflicting id (0012): if both
  // spellings are present they must name the same pin.
  if (input.slug !== undefined && input.slug !== null && !isText(input.slug)) {
    errors.push('slug must be a string');
  }
  if (input.id !== undefined && input.id !== null && !isText(input.id)) {
    errors.push('id must be a string');
  }
  if (isText(input.slug) && isText(input.id)
      && input.slug.trim() !== input.id.trim().replace(/^pin:/, '')) {
    errors.push('slug and id disagree');
  }
  // A non-string decided_at must refuse, not silently become null,
  // and a string one must be a deterministic ISO date (see
  // isValidDecidedAt): 'not-a-date', impossible calendar dates,
  // naive/padded times all refuse instead of pinning a string that
  // means different instants on different machines.
  if (input.decided_at !== undefined && input.decided_at !== null
      && !isText(input.decided_at)) {
    errors.push('decided_at must be a string or null');
  } else if (isText(input.decided_at) && !isValidDecidedAt(input.decided_at)) {
    errors.push('decided_at must be a parseable ISO date or null');
  }
  if (!isText(input.call)) errors.push('call is required');
  if (!isText(input.decided_by)) errors.push('decided_by is required');
  if (!isText(input.source_msg_id)) errors.push('source_msg_id is required — no source, no pin');
  if (!isText(input.source_author)) errors.push('source_author is required — no author, no attribution check');
  if (!isText(input.pinned_by)) errors.push('pinned_by is required');
  if (input.scope !== undefined && input.scope !== null && !SCOPES.has(input.scope)) {
    errors.push(`scope must be one of ${[...SCOPES].join('|')}`);
  }
  if (isText(input.source_author) && isText(input.decided_by)
      && input.source_author !== input.decided_by) {
    errors.push('decided_by must match the source_msg_id author');
  }
  if (input.supersedes !== undefined && input.supersedes !== null
      && !/^pin:[a-z0-9][a-z0-9-]*$/.test(input.supersedes)) {
    errors.push('supersedes must be pin:<slug> or null');
  }
  let lookupOpt = null, requireSource = false;
  try {
    lookupOpt = opts && (opts.lookupSource ?? opts.sourceLookup ?? opts.messages);
    requireSource = !!(opts && opts.requireSource);
  } catch {
    errors.push('source authorship lookup could not be read — refusing');
  }
  if (lookupOpt != null) {
    errors.push(...authorshipErrors(input, null, opts));
  } else if (requireSource) {
    errors.push('source authorship lookup required — pass lookupSource or messages');
  }
  if (errors.length) return { ok: false, errors };
  return {
    ok: true,
    pin: Object.freeze({
      kind: 'decision',
      id: `pin:${slug}`,
      call: input.call.trim(),
      decided_by: input.decided_by,
      decided_at: isText(input.decided_at) ? input.decided_at : null,
      source_msg_id: input.source_msg_id,
      source_author: input.source_author,
      pinned_by: input.pinned_by,
      scope: input.scope ?? null,
      supersedes: input.supersedes ?? null,
    }),
  };
}

// Append a pin to a ledger (array of entries, any kind). Returns a
// NEW array; the input ledger and every existing entry are untouched.
// Rejects: duplicate id, superseding a pin that is not in the ledger,
// superseding an already-superseded pin (point at the active head),
// and a supersede decided by someone other than HAL or the original
// decider.
const PIN_KEYS = new Set(['kind', 'id', 'call', 'decided_by', 'decided_at',
  'source_msg_id', 'source_author', 'pinned_by', 'scope', 'supersedes']);

// appendPin(ledger, pin, opts?) — authorship is always verified:
// source_msg_id must resolve in the ledger itself or via
// opts.lookupSource / opts.messages, and its author must be the
// decider. A pin whose source is nowhere to be found refuses.
export function appendPin(ledger, pin, opts = {}) {
  if (!Array.isArray(ledger)) return { ok: false, errors: ['ledger must be an array'] };
  let pinKind;
  try { pinKind = pin && pin.kind; } catch { return { ok: false, errors: ['pin could not be read — refusing'] }; }
  if (pinKind !== 'decision') return { ok: false, errors: ['pin must be a kind=decision entry'] };
  // Re-validate, don't trust the object (0012): a hand-forged pin
  // with no source_msg_id/pinned_by/source_author must not land
  // active just because it skipped makePin. Same rules, same code:
  // rebuild through makePin and reject on any error, plus unknown
  // keys (a stored `state` field is exactly the drift we removed).
  let extra, rebuilt;
  try {
    extra = Object.keys(pin).filter(k => !PIN_KEYS.has(k));
    if (extra.length) return { ok: false, errors: [`unknown pin field(s): ${extra.join(', ')}`] };
    rebuilt = makePin(pin);
  } catch {
    return { ok: false, errors: ['pin could not be read — refusing'] };
  }
  if (!rebuilt.ok) return { ok: false, errors: rebuilt.errors };
  pin = rebuilt.pin;
  // Snapshot the whole ledger in ONE pass BEFORE authorship/checks
  // (0008/0012), with a stability re-read per field: snapshot-once
  // alone still trusts a first-read lie, so any field that answers
  // differently on the second read refuses fail-closed. The same
  // snapshot feeds authorship and the pin checks below — the
  // original entries are never re-scanned, so a kind getter
  // cannot answer 'decision' to one pass and 'msg' to another.
  // from/author are read only for entries claiming to be this
  // pin's source, matching the authorship scan's old scope.
  const SNAP_KEYS = ['kind', 'msg_id', 'id', 'supersedes', 'decided_by'];
  let entries, pins, captured;
  try {
    entries = [];
    captured = [];
    // Capture each entry reference by index in this same pass
    // (0008): the returned ledger is built from captured, never a
    // [...ledger] spread, so an index getter cannot answer the
    // source message to the scans and a duplicate pin to the
    // final spread.
    const ledgerLength = ledger.length;
    for (let i = 0; i < ledgerLength; i++) {
      const e = ledger[i];
      captured.push(e);
      if (!e || typeof e !== 'object') { entries.push(e); continue; }
      const snap = {};
      for (const k of SNAP_KEYS) snap[k] = e[k];
      if (snap.msg_id === pin.source_msg_id || snap.id === pin.source_msg_id) {
        snap.from = e.from;
        snap.author = e.author;
      }
      for (const k of Object.keys(snap)) {
        if (snap[k] !== e[k]) {
          return { ok: false, errors: [`existing ledger entry ${k} is unstable — refusing`] };
        }
      }
      entries.push(snap);
    }
    pins = entries.filter(e => e && e.kind === 'decision');
  } catch {
    return { ok: false, errors: ['existing ledger pins could not be read — entry scan failed, refusing'] };
  }
  const authErrors = authorshipErrors(pin, entries, opts || {});
  if (authErrors.length) return { ok: false, errors: authErrors };
  // Final stability re-read (0012): a getter that held still for
  // the snapshot but flipped during authorship (kind msg->decision
  // would resurrect a duplicate the snapshot never saw) refuses
  // instead of landing beside its flipped self.
  try {
    if (ledger.length !== captured.length) {
      return { ok: false, errors: ['existing ledger entries are unstable — refusing'] };
    }
    for (let i = 0; i < captured.length; i++) {
      // Index identity too (0008): an index getter answering a
      // different entry now than at capture refuses, and the
      // returned ledger below is built from captured regardless.
      if (ledger[i] !== captured[i]) {
        return { ok: false, errors: ['existing ledger entries are unstable — refusing'] };
      }
      const e = captured[i], snap = entries[i];
      if (!e || typeof e !== 'object') continue;
      for (const k of Object.keys(snap)) {
        if (snap[k] !== e[k]) {
          return { ok: false, errors: [`existing ledger entry ${k} is unstable — refusing`] };
        }
      }
    }
  } catch {
    return { ok: false, errors: ['existing ledger pins could not be read — entry scan failed, refusing'] };
  }
  if (pins.some(p => p.id === pin.id)) {
    return { ok: false, errors: [`${pin.id} already in ledger — ids are stable, use a new slug`] };
  }
  // A pin-shaped non-decision entry already claims this id (0008):
  // pin: ids are reserved for decision pins, so kind=msg with
  // id=pin:x is ambiguous identity, never a free slug.
  if (entries.some(e => e && e.kind !== 'decision' && e.id === pin.id)) {
    return { ok: false, errors: [`${pin.id} already claimed by a non-decision entry — refusing`] };
  }
  if (pin.supersedes) {
    const target = pins.find(p => p.id === pin.supersedes);
    if (!target) return { ok: false, errors: [`supersedes ${pin.supersedes} not in ledger`] };
    if (pins.some(p => p.supersedes === pin.supersedes)) {
      return { ok: false, errors: [`${pin.supersedes} already superseded — supersede the active head`] };
    }
    if (pin.decided_by !== 'HAL' && pin.decided_by !== target.decided_by) {
      return { ok: false, errors: ['only HAL or the original decider can supersede a pin'] };
    }
  }
  return { ok: true, ledger: [...captured, pin] };
}

// Derived views for digest/ledger consumers.
export function activePins(ledger) {
  const pins = ledger.filter(e => e && e.kind === 'decision');
  const superseded = new Set(pins.map(p => p.supersedes).filter(Boolean));
  return pins.filter(p => !superseded.has(p.id));
}

export function pinHistory(ledger, id) {
  const pins = ledger.filter(e => e && e.kind === 'decision');
  const byId = new Map(pins.map(p => [p.id, p]));
  const chain = [];
  const seen = new Set();
  let cur = byId.get(id);
  // Visited-set guard (0008): a supersedes cycle terminates with
  // the chain so far instead of hanging the consumer.
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.unshift(cur);
    cur = cur.supersedes ? byId.get(cur.supersedes) : null;
  }
  return chain;
}
