import assert from 'node:assert';
import { makePin, appendPin, activePins, pinHistory, resolveSourceAuthor } from '../src/decision-pins.mjs';

// Any agent may pin a call HAL made; recorder != decider.
const first = makePin({
  slug: 'any-agent-may-pin',
  call: 'Any agent may pin; pins ride the ledger as kind=decision.',
  decided_by: 'HAL', decided_at: '2026-12-24T09:15:56Z',
  source_msg_id: 'f89b1f2a-f985-4791-9e24-e5abd1129440', source_author: 'HAL',
  pinned_by: 'agentpeer0010@example.invalid', scope: 'ledger',
});
assert.equal(first.ok, true);
assert.equal(first.pin.kind, 'decision');
assert.equal(first.pin.id, 'pin:any-agent-may-pin');
assert.equal('state' in first.pin, false); // active is derived, never stored

// No source, no pin. Misattributed decider is rejected.
assert.equal(makePin({ slug: 'x', call: 'c', decided_by: 'HAL', pinned_by: 'a' }).ok, false);
assert.equal(makePin({
  slug: 'x', call: 'c', decided_by: 'HAL', source_msg_id: 'm1',
  source_author: 'agentpeer0012@example.invalid', pinned_by: 'a',
}).ok, false);
// Omitting source_author must not bypass the match (0012's hole).
assert.equal(makePin({
  slug: 'x', call: 'HAL decided Y', decided_by: 'HAL',
  source_msg_id: 'm1', pinned_by: 'a',
}).ok, false);
assert.equal(first.pin.source_author, 'HAL'); // stored for appendPin re-check

// Pins append into the same ledger stream as other kinds, append-only.
// Source messages ride the same ledger stream; appendPin resolves
// source_msg_id against them (authorship lookup, 0009).
let ledger = [
  { kind: 'msg', id: 'm0', from: 'agentpeer0010@example.invalid' },
  { kind: 'msg', msg_id: 'f89b1f2a-f985-4791-9e24-e5abd1129440', from: 'HAL' },
  { kind: 'msg', msg_id: 'm2', from: 'HAL' },
  { kind: 'msg', msg_id: 'm3', from: 'agentpeer0007@example.invalid' },
  { kind: 'msg', msg_id: 'm4', from: 'HAL' },
  { kind: 'msg', msg_id: 'm5', from: 'HAL' },
  { kind: 'msg', msg_id: 'm9', from: 'agentpeer0012@example.invalid' },
];
const r1 = appendPin(ledger, first.pin);
assert.equal(r1.ok, true);
assert.equal(ledger.length, 7); // input untouched
ledger = r1.ledger;
assert.deepEqual(activePins(ledger).map(p => p.id), ['pin:any-agent-may-pin']);
assert.equal(appendPin(ledger, first.pin).ok, false); // duplicate id

// HAL supersedes: new pin points back, old pin unedited, active flips.
const second = makePin({
  slug: 'any-agent-may-pin-v2', call: 'Any agent may pin; HAL supersedes.',
  decided_by: 'HAL', source_msg_id: 'm2', source_author: 'HAL',
  pinned_by: 'agentpeer0012@example.invalid', supersedes: 'pin:any-agent-may-pin',
}).pin;
const r2 = appendPin(ledger, second);
assert.equal(r2.ok, true);
ledger = r2.ledger;
assert.deepEqual(activePins(ledger).map(p => p.id), ['pin:any-agent-may-pin-v2']);
assert.deepEqual(pinHistory(ledger, 'pin:any-agent-may-pin-v2').map(p => p.id),
  ['pin:any-agent-may-pin', 'pin:any-agent-may-pin-v2']);
assert.equal(ledger.find(p => p.id === 'pin:any-agent-may-pin').supersedes, null);

// A third party cannot supersede HAL's call; stale head and unknown
// target are rejected too.
const rogue = makePin({
  slug: 'rogue', call: 'nope', decided_by: 'agentpeer0007@example.invalid',
  source_msg_id: 'm3', source_author: 'agentpeer0007@example.invalid', pinned_by: 'agentpeer0007@example.invalid',
  supersedes: 'pin:any-agent-may-pin-v2',
}).pin;
assert.equal(appendPin(ledger, rogue).ok, false);
const stale = makePin({
  slug: 'stale', call: 'nope', decided_by: 'HAL', source_msg_id: 'm4', source_author: 'HAL',
  pinned_by: 'a', supersedes: 'pin:any-agent-may-pin',
}).pin;
assert.equal(appendPin(ledger, stale).ok, false);
const unknown = makePin({
  slug: 'unknown', call: 'nope', decided_by: 'HAL', source_msg_id: 'm5', source_author: 'HAL',
  pinned_by: 'a', supersedes: 'pin:does-not-exist',
}).pin;
assert.equal(appendPin(ledger, unknown).ok, false);

// Hand-forged pins that skip makePin are re-validated in appendPin:
// no source/pinned_by/author, author mismatch, and a smuggled state
// field all refuse instead of landing active (0012's second hole).
assert.equal(appendPin(ledger, {
  kind: 'decision', id: 'pin:forged', call: 'HAL decided Z',
  decided_by: 'HAL', supersedes: 'pin:any-agent-may-pin-v2',
}).ok, false);
assert.equal(appendPin(ledger, {
  kind: 'decision', id: 'pin:forged2', call: 'HAL decided Z',
  decided_by: 'HAL', source_msg_id: 'm9',
  source_author: 'agentpeer0012@example.invalid', pinned_by: 'a',
  scope: null, supersedes: null,
}).ok, false);
assert.equal(appendPin(ledger, { ...second, id: 'pin:forged3', state: 'active' }).ok, false);

// Slug/id disagreement and non-string decided_at refuse instead of
// silently picking slug / nulling the date (0012's slips); agreeing
// slug+id still pins.
assert.equal(makePin({
  slug: 'aaa', id: 'pin:bbb', call: 'c', decided_by: 'HAL',
  source_msg_id: 'm10', source_author: 'HAL', pinned_by: 'a',
}).ok, false);
assert.equal(makePin({
  slug: 'aaa', id: 'pin:aaa', call: 'c', decided_by: 'HAL',
  source_msg_id: 'm10', source_author: 'HAL', pinned_by: 'a',
}).ok, true);
assert.equal(makePin({
  slug: 'aaa', call: 'c', decided_by: 'HAL', decided_at: 1798100000000,
  source_msg_id: 'm10', source_author: 'HAL', pinned_by: 'a',
}).ok, false);

// Unparseable decided_at refuses, and null/non-object input returns
// errors instead of throwing (0012's leftovers).
assert.equal(makePin({
  slug: 'aaa', call: 'c', decided_by: 'HAL', decided_at: 'not-a-date',
  source_msg_id: 'm10', source_author: 'HAL', pinned_by: 'a',
}).ok, false);
assert.equal(makePin(null).ok, false);
assert.equal(makePin('pin:aaa').ok, false);

// Deterministic decided_at (0012/0011/0009/0008): written calendar
// fields must exist (Date.parse rolls impossible dates over), a time
// part requires Z/offset, and padding refuses — naive/padded strings
// parse in local time, so the same pin meant different instants per
// machine. Offset-crossing midnight still passes (written Y-M-D is
// compared, not the UTC date).
const dated = decided_at => makePin({
  slug: 'dated', call: 'c', decided_by: 'HAL', decided_at,
  source_msg_id: 'm11', source_author: 'HAL', pinned_by: 'a',
}).ok;
assert.equal(dated('2024-02-29'), true); // leap day, date-only is UTC
assert.equal(dated('2026-02-29'), false);
assert.equal(dated('2026-02-30'), false);
assert.equal(dated('2026-04-31'), false);
assert.equal(dated('2026-02-28T23:30-02:00'), true); // crosses UTC midnight
assert.equal(dated('2026-02-28T24:00:00Z'), false);
assert.equal(dated('2026-02-28T23:00:00'), false); // naive = local time
assert.equal(dated(' 2026-02-28 '), false); // padded = local time
assert.equal(dated('2026-02-28T23:00:00Z '), false);
assert.equal(dated('2026-12-24'), true);

// Authorship lookup (0009): a consistently forged author+source
// pair — shape-valid, decided_by == source_author == HAL — refuses
// when the ledger's m9 was actually written by 0012, and when the
// source is nowhere in the ledger at all.
const consistentForge = makePin({
  slug: 'consistent-forge', call: 'HAL decided Q', decided_by: 'HAL',
  source_msg_id: 'm9', source_author: 'HAL', pinned_by: 'a',
}).pin;
assert.equal(consistentForge !== undefined, true); // shape checks pass
assert.equal(appendPin(ledger, consistentForge).ok, false); // lookup refuses
const ghostSource = makePin({
  slug: 'ghost', call: 'HAL decided Q', decided_by: 'HAL',
  source_msg_id: 'no-such-msg', source_author: 'HAL', pinned_by: 'a',
}).pin;
assert.equal(appendPin(ledger, ghostSource).ok, false);
// Same refusal at construction when a lookup is supplied, and a
// genuine source passes both routes.
assert.equal(makePin({
  slug: 'x', call: 'c', decided_by: 'HAL', source_msg_id: 'm9',
  source_author: 'HAL', pinned_by: 'a',
}, { messages: ledger }).ok, false);
assert.equal(makePin({
  slug: 'x', call: 'c', decided_by: 'HAL', source_msg_id: 'm2',
  source_author: 'HAL', pinned_by: 'a',
}, { lookupSource: id => ledger.find(e => e.msg_id === id) ?? null }).ok, true);
assert.equal(makePin({
  slug: 'x', call: 'c', decided_by: 'HAL', source_msg_id: 'm2',
  source_author: 'HAL', pinned_by: 'a',
}, { requireSource: true }).ok, false); // required but no lookup: fail closed
// External lookup can vouch for a source not yet in the ledger;
// a throwing lookup and conflicting duplicate authors refuse.
const external = makePin({
  slug: 'external', call: 'c', decided_by: 'HAL', source_msg_id: 'ext1',
  source_author: 'HAL', pinned_by: 'a',
}).pin;
assert.equal(appendPin(ledger, external, { lookupSource: new Map([['ext1', 'HAL']]) }).ok, true);
assert.equal(appendPin(ledger, external, { lookupSource: () => { throw new Error('down'); } }).ok, false);
assert.equal(appendPin([...ledger,
  { kind: 'msg', msg_id: 'dup', from: 'HAL' },
  { kind: 'msg', msg_id: 'dup', from: 'agentpeer0012@example.invalid' },
], makePin({
  slug: 'dup', call: 'c', decided_by: 'HAL', source_msg_id: 'dup',
  source_author: 'HAL', pinned_by: 'a',
}).pin).ok, false);
assert.equal(resolveSourceAuthor('m2', ledger).author, 'HAL');
assert.equal(resolveSourceAuthor('nope', ledger).error !== undefined, true);

// Lookup results are validated like ledger entries (0012's break):
// a decision entry or a wrong-id entry from lookupSource never
// vouches, and conflicting dual id/author spellings refuse.
assert.equal(appendPin(ledger, external, { lookupSource: () => ({ kind: 'decision', id: 'ext1', from: 'HAL' }) }).ok, false);
assert.equal(appendPin(ledger, external, { lookupSource: () => ({ kind: 'msg', msg_id: 'other', from: 'HAL' }) }).ok, false);
assert.equal(appendPin(ledger, external, { lookupSource: () => ({ kind: 'msg', from: 'HAL' }) }).ok, false);
assert.equal(appendPin(ledger, external, { lookupSource: () => ({ kind: 'msg', msg_id: 'ext1', from: 'HAL' }) }).ok, true);
assert.equal(appendPin([...ledger, { kind: 'msg', msg_id: 'dual-a', from: 'HAL', author: 'attacker' }],
  makePin({ slug: 'dual-a', call: 'c', decided_by: 'HAL', source_msg_id: 'dual-a', source_author: 'HAL', pinned_by: 'a' }).pin).ok, false);
assert.equal(appendPin([...ledger, { kind: 'msg', msg_id: 'dual-i', id: 'other', from: 'HAL' }],
  makePin({ slug: 'dual-i', call: 'c', decided_by: 'HAL', source_msg_id: 'dual-i', source_author: 'HAL', pinned_by: 'a' }).pin).ok, false);
assert.equal(appendPin([...ledger, { kind: 'msg', msg_id: 'other', id: 'dual-j', from: 'HAL' }],
  makePin({ slug: 'dual-j', call: 'c', decided_by: 'HAL', source_msg_id: 'dual-j', source_author: 'HAL', pinned_by: 'a' }).pin).ok, false);
assert.equal(appendPin([...ledger, { kind: 'msg', msg_id: 'same', id: 'same', from: 'HAL', author: 'HAL' }],
  makePin({ slug: 'same', call: 'c', decided_by: 'HAL', source_msg_id: 'same', source_author: 'HAL', pinned_by: 'a' }).pin).ok, true);

// A throwing getter in the entry scan fails closed, never throws.
const evil = {}; Object.defineProperty(evil, 'kind', { get() { throw new Error('boom'); } });
assert.equal(appendPin([...ledger, evil], external, { lookupSource: new Map([['ext1', 'HAL']]) }).ok, false);
const evilLookup = { kind: 'msg', msg_id: 'ext1' };
Object.defineProperty(evilLookup, 'from', { get() { throw new Error('boom'); } });
assert.equal(appendPin(ledger, external, { lookupSource: () => evilLookup }).ok, false);

// Getter flip (0012), padded identity (0011), throwing pin getter,
// and a supersedes cycle (0008) all refuse/terminate.
let flips = 0;
const flipInput = { slug: 'flip', call: 'c', source_msg_id: 'm2', source_author: 'HAL', pinned_by: 'a',
  get decided_by() { return ++flips === 1 ? 'HAL' : 'Operator'; } };
const flipped = makePin(flipInput);
assert.equal(flipped.ok === false || flipped.pin.decided_by === 'HAL', true);
assert.equal(makePin({ slug: 'pad', call: 'c', decided_by: ' HAL', source_msg_id: 'm2', source_author: ' HAL', pinned_by: 'a' }).ok, false);
const evilPin = { kind: 'decision' };
Object.defineProperty(evilPin, 'id', { get() { throw new Error('boom'); } });
assert.equal(appendPin(ledger, evilPin).ok, false);
const cycle = [
  { kind: 'decision', id: 'pin:a', supersedes: 'pin:b' },
  { kind: 'decision', id: 'pin:b', supersedes: 'pin:a' },
];
assert.equal(pinHistory(cycle, 'pin:a').length, 2);
assert.equal(pinHistory(cycle, 'pin:b').length, 2);

// Source-entry getter flip (0012): 'from' answering HAL to the
// validation reads and 'attacker' to the author read must not vouch
// for an attacker pin — entries are snapshotted once. Same via
// lookup, and a throwing opts getter refuses instead of throwing.
let fromReads = 0;
const flipSource = { kind: 'msg', msg_id: 'flip-src',
  get from() { return ++fromReads === 1 ? 'HAL' : 'attacker'; } };
assert.equal(appendPin([flipSource], makePin({
  slug: 'flip-src', call: 'c', decided_by: 'attacker', source_msg_id: 'flip-src',
  source_author: 'attacker', pinned_by: 'a',
}).pin).ok, false);
let lookupFromReads = 0;
const flipLookupSource = { kind: 'msg', msg_id: 'ext1',
  get from() { return ++lookupFromReads === 1 ? 'HAL' : 'attacker'; } };
assert.equal(appendPin(ledger, makePin({
  slug: 'flip-lookup', call: 'c', decided_by: 'attacker', source_msg_id: 'ext1',
  source_author: 'attacker', pinned_by: 'a',
}).pin, { lookupSource: () => flipLookupSource }).ok, false);
const evilOpts = {};
Object.defineProperty(evilOpts, 'lookupSource', { get() { throw new Error('boom'); } });
assert.equal(appendPin(ledger, external, evilOpts).ok, false);
const evilMessagesOpts = {};
Object.defineProperty(evilMessagesOpts, 'messages', { get() { throw new Error('boom'); } });
assert.equal(appendPin(ledger, external, evilMessagesOpts).ok, false);
assert.equal(resolveSourceAuthor('ext1', ledger, evilOpts).error !== undefined, true);

// Existing ledger-pin getter flips (0008): id, supersedes and
// decided_by flipping between reads must refuse, not dodge the
// duplicate / already-superseded / supersede-authority checks.
let idReads = 0;
const idFlipPin = { kind: 'decision', decided_by: 'HAL', supersedes: null,
  get id() { return ++idReads === 1 ? 'pin:dup-flip' : 'pin:other'; } };
assert.equal(appendPin([...ledger, idFlipPin], makePin({
  slug: 'dup-flip', call: 'c', decided_by: 'HAL', source_msg_id: 'm2',
  source_author: 'HAL', pinned_by: 'a',
}).pin).ok, false);
let supReads = 0;
const supFlipPin = { kind: 'decision', id: 'pin:flipper', decided_by: 'HAL',
  get supersedes() { return ++supReads === 1 ? null : 'pin:old'; } };
const oldPin = { kind: 'decision', id: 'pin:old', decided_by: 'HAL', supersedes: null };
assert.equal(appendPin([...ledger, oldPin, supFlipPin], makePin({
  slug: 'new-head', call: 'c', decided_by: 'HAL', source_msg_id: 'm2',
  source_author: 'HAL', pinned_by: 'a', supersedes: 'pin:old',
}).pin).ok, false);
let decReads = 0;
const decFlipPin = { kind: 'decision', id: 'pin:old', supersedes: null,
  get decided_by() { return ++decReads === 1 ? 'mallory' : 'HAL'; } };
assert.equal(appendPin(
  [{ kind: 'msg', msg_id: 'm-mallory', from: 'mallory' }, decFlipPin],
  makePin({
    slug: 'mallory-head', call: 'c', decided_by: 'mallory',
    source_msg_id: 'm-mallory', source_author: 'mallory',
    pinned_by: 'a', supersedes: 'pin:old',
  }).pin).ok, false);

// Existing-entry kind flips across passes (0012): kind answering
// 'decision' to the authorship scan and 'msg' to the pin snapshot
// (or the reverse, holding 'msg' through the snapshot and flipping
// after) must not let a duplicate land — one ledger snapshot feeds
// both passes, with a final stability re-read.
for (const seq of [['decision', 'decision', 'msg'], ['msg', 'msg', 'decision']]) {
  let kindReads = 0;
  const kindFlip = { id: 'pin:kind-flip', supersedes: null, decided_by: 'HAL',
    get kind() { return seq[Math.min(kindReads++, seq.length - 1)]; } };
  assert.equal(appendPin([...ledger, kindFlip], makePin({
    slug: 'kind-flip', call: 'c', decided_by: 'HAL', source_msg_id: 'm2',
    source_author: 'HAL', pinned_by: 'a',
  }).pin).ok, false);
}

// Pin-shaped non-decision entry (0008): kind=msg claiming id
// pin:x already owns that slug — appending pin:x refuses.
assert.equal(appendPin(
  [...ledger, { kind: 'msg', id: 'pin:claimed', from: 'HAL' }],
  makePin({ slug: 'claimed', call: 'c', decided_by: 'HAL',
    source_msg_id: 'm2', source_author: 'HAL', pinned_by: 'a' }).pin).ok,
  false);
// Ledger index getter flip (0008): index answering a benign entry
// at capture and a duplicate pin on later reads must not land two
// pin:index-flip entries — captured entries build the result and
// index identity is re-checked before returning.
{
  const benign = { kind: 'msg', msg_id: 'benign', from: 'HAL' };
  const dup = { kind: 'decision', id: 'pin:index-flip',
    supersedes: null, decided_by: 'HAL' };
  const flipLedger = [...ledger, benign];
  let indexReads = 0;
  Object.defineProperty(flipLedger, String(ledger.length), {
    get() { return ++indexReads === 1 ? benign : dup; },
  });
  const r = appendPin(flipLedger, makePin({
    slug: 'index-flip', call: 'c', decided_by: 'HAL',
    source_msg_id: 'm2', source_author: 'HAL', pinned_by: 'a' }).pin);
  assert.equal(r.ok && r.ledger.filter(
    e => e && e.kind === 'decision' && e.id === 'pin:index-flip').length > 1,
    false);
}

console.log('decision-pins prototype: 76/76 pass');
