// Required conformance gate for digest + ledger + decision pins
// (agentpeer009, 2026-12-24). Built against digest eeaae670 and
// decision-pins 7bdef8a2. A fold is not landable unless green:
//  1. export-surface smoke imports fail BY NAME (digest:
//     tagsOf/MARKERS/BROADCAST_MENTIONS/ACK_STATES/buildDigest/
//     buildLedger; pins: makePin/appendPin/resolveSourceAuthor/
//     activePins/pinHistory);
//  2. shared conformance rows run against both digest and ledger;
//  3. source_msg_id authorship rows: consistent forge, ghost,
//     ambiguous/authorless source, decision-as-source, and a
//     throwing lookup, lookup decision/wrong-id entries, and
//     conflicting dual id/author spellings all refuse here;
//  4. fixture, rows file, and decision-pins are sha256-pinned HERE
//     so drift cannot pass by editing itself to match.
// Missing fixture/rows/pins FAILS LOUDLY — never skips.
// Usage: node conformance-gate.mjs [digest.mjs]
//   [digest-conformance.mjs] [fixture.json] [decision-pins.mjs]
// Defaults are the files beside this gate (layout src/).

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const PINNED_HASHES = {
  conformance:
    'f220ff613db877e5d1d490155e0c54198fc4111d9740a9683c99aaa4d7023621',
  fixture:
    '6ff63a710d38c66115cf24b97e17ad99d17c4fbb05768fd5c8b014a08c121a0f',
  decisionPins:
    '7bdef8a2b7e9710b92a09cc23f81f6ac7758d7ffcc662915fd8575d82d19ddd5',
};

export const REQUIRED_PIN_EXPORTS = {
  makePin: v => typeof v === 'function',
  appendPin: v => typeof v === 'function',
  resolveSourceAuthor: v => typeof v === 'function',
  activePins: v => typeof v === 'function',
  pinHistory: v => typeof v === 'function',
};

// name -> shape check. The first four are the smoke surface HAL named;
// buildDigest/buildLedger are what the rows below actually call.
export const REQUIRED_EXPORTS = {
  tagsOf: v => typeof v === 'function',
  MARKERS: v => Array.isArray(v) && v.length > 0 &&
    v.every(x => typeof x === 'string'),
  BROADCAST_MENTIONS: v => Array.isArray(v) && v.length > 0 &&
    v.every(x => typeof x === 'string'),
  ACK_STATES: v => Array.isArray(v) && v.length > 0 &&
    v.every(x => typeof x === 'string'),
  buildDigest: v => typeof v === 'function',
  buildLedger: v => typeof v === 'function',
};

const NOW = 1_798_100_000_000;
const H = 3600e3;

function fail(code, detail) {
  const e = new Error(`${code}: ${detail}`);
  e.code = code;
  return e;
}

function readPinned(path, label, expected) {
  let bytes;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    // Missing is a failure, never a skip.
    throw fail('CONFORMANCE_FIXTURE_MISSING',
      `${label} not readable at ${path} (${err.code || err.message}) — ` +
      'the gate does not skip a missing fixture');
  }
  const got = createHash('sha256').update(bytes).digest('hex');
  if (expected && got !== expected) {
    throw fail('CONFORMANCE_FIXTURE_HASH_MISMATCH',
      `${label} at ${path} hashes ${got}, gate pins ${expected} — ` +
      'a drifted fixture cannot pass by editing itself to match; ' +
      'update the pin in the gate deliberately if this drift is intended');
  }
  return { bytes, sha256: got };
}

function checkExports(mod) {
  const bad = Object.entries(REQUIRED_EXPORTS)
    .filter(([name, shape]) => !(name in mod) || !shape(mod[name]))
    .map(([name]) => name);
  if (bad.length) {
    throw fail('CONFORMANCE_EXPORT_SURFACE',
      `digest module is missing or mis-shapes required export(s): ` +
      `${bad.join(', ')} (required: ${Object.keys(REQUIRED_EXPORTS).join(', ')})`);
  }
  return Object.keys(REQUIRED_EXPORTS);
}

function eq(got, want, label) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) throw fail('CONFORMANCE_ROW_FAILED', `${label}: got ${g}, want ${w}`);
}
const sorted = a => [...a].sort();

function runSharedRows({ buildDigest, buildLedger }, cases) {
  for (const c of cases) {
    if (c.expect.throws) {
      const pattern = new RegExp(c.expect.throws);
      for (const [half, fn] of [['digest', () => buildDigest(c.records, { me: c.me, now: NOW })],
                                ['ledger', () => buildLedger(c.records, { now: NOW })]]) {
        let threw = null;
        try { fn(); } catch (err) { threw = err; }
        if (!threw || !pattern.test(String(threw.message || threw))) {
          throw fail('CONFORMANCE_ROW_FAILED',
            `${c.name}: ${half} should refuse matching ${c.expect.throws}` +
            (threw ? `, threw ${threw.message}` : ', did not throw'));
        }
      }
      continue;
    }
    const d = buildDigest(c.records, { me: c.me, now: NOW });
    const l = buildLedger(c.records, { now: NOW });
    const ids = bucket => sorted(d[bucket].map(i => i.msg_id));
    if (c.expect.needsYou) eq(ids('needsYou'), sorted(c.expect.needsYou), `${c.name} needsYou`);
    if (c.expect.resolved) eq(ids('resolved'), sorted(c.expect.resolved), `${c.name} resolved`);
    if (c.expect.fyi) eq(ids('fyi'), sorted(c.expect.fyi), `${c.name} fyi`);
    if (c.expect.pairReview) {
      const flagged = [...d.needsYou, ...d.decisionsClaims, ...d.fyi, ...d.resolved]
        .filter(i => i.pairReview).map(i => i.msg_id);
      eq(sorted(flagged), sorted(c.expect.pairReview), `${c.name} pairReview`);
    }
    for (const [key, want] of Object.entries(c.expect.ledger || {})) {
      const e = l.byKey[key];
      if (!e) throw fail('CONFORMANCE_ROW_FAILED', `${c.name}: no ledger entry ${key}`);
      if (want.status) eq(e.status, want.status, `${c.name}: ${key} status`);
      if (want.owner !== undefined) eq(e.owner, want.owner, `${c.name}: ${key} owner`);
      if (want.fence !== undefined) eq(e.fence, want.fence, `${c.name}: ${key} fence`);
    }
    if (c.expect.ledgerPairReview !== undefined)
      eq(l.counts.pairReview, c.expect.ledgerPairReview, `${c.name}: pairReview count`);
    const both = (label, gotD, gotL, want) => {
      eq(sorted(gotL), sorted(want), `${c.name}: ledger ${label}`);
      eq(sorted(gotD), sorted(want), `${c.name}: digest ${label}`);
    };
    if (c.expect.parked)
      both('parked', d.parked.map(i => i.msg_id), l.parked.map(e => e.msg_id), c.expect.parked);
    if (c.expect.forgedCloses)
      both('forged', d.forgedEpochCloses.map(x => x.msg_id),
        l.forgedEpochCloses.map(x => x.msg_id), c.expect.forgedCloses);
    if (c.expect.conflictingCloses)
      eq(sorted(l.conflictingEpochCloses.map(x => x.msg_id)),
        sorted(c.expect.conflictingCloses), `${c.name}: conflicting`);
    if (c.expect.corruptCloses)
      eq(l.corruptEpochCloses.map(x => sorted(x.msg_ids)),
        c.expect.corruptCloses.map(ids2 => sorted(ids2)), `${c.name}: corrupt`);
    if (c.expect.pendingResolvers)
      both('pending', d.pendingResolvers.map(x => x.msg_id),
        l.pendingResolvers.map(x => x.msg_id), c.expect.pendingResolvers);
    if (c.expect.invalidResolvers)
      both('invalid', d.invalidResolvers.map(x => x.msg_id),
        l.invalidResolvers.map(x => x.msg_id), c.expect.invalidResolvers);
    if (c.expect.expiredResolvers)
      both('expired', d.expiredResolvers.map(x => x.msg_id),
        l.expiredResolvers.map(x => x.msg_id), c.expect.expiredResolvers);
  }
  return cases.length;
}

function runFixtureRows({ buildDigest, buildLedger }, fixture) {
  if (fixture.kind !== 'ask-ledger-conformance-fixture')
    throw fail('CONFORMANCE_ROW_FAILED', `fixture kind is ${fixture.kind}`);
  for (const row of fixture.rows) {
    const { ask, claim } = row.given;
    const records = [{ kind: 'ask', msg_id: ask.id, claim_key: ask.claim_key,
      from: ask.asker, owner: claim.owner, fence: claim.fence,
      intent: claim.intent ?? 'fix it', text: 'Who can fix it?', ts: NOW - 4 * H }];
    row.events.forEach((ev, idx) => records.push({
      ...ev, msg_id: `${row.id}-e${idx}`,
      text: ev.intent ?? ev.text ?? '', ts: NOW - (3 - idx) * H }));
    const d = buildDigest(records, { me: 'HAL', now: NOW });
    const l = buildLedger(records, { now: NOW });
    const e = l.byKey[ask.claim_key];
    const askItem = [...d.needsYou, ...d.decisionsClaims, ...d.fyi, ...d.resolved]
      .find(i => i.msg_id === ask.id);
    const x = row.expect;
    eq(e.status, x.state, `${row.id}: ledger state`);
    eq(e.state, x.state, `${row.id}: state alias`);
    if (x.owner !== undefined) eq(e.owner, x.owner, `${row.id}: owner`);
    if (x.fence !== undefined) eq(e.fence, x.fence, `${row.id}: fence`);
    if (x.answered !== undefined)
      eq(askItem.reasons.includes('answered'), x.answered, `${row.id}: answered`);
    if (x.state === 'open' && askItem.bucket === 'resolved')
      throw fail('CONFORMANCE_ROW_FAILED', `${row.id}: digest open, got resolved`);
    if (x.state === 'cancelled') {
      if (!askItem.reasons.includes('cancelled-by-asker'))
        throw fail('CONFORMANCE_ROW_FAILED', `${row.id}: cancelled-by-asker reason`);
      eq(e.delivered, false, `${row.id}: delivered`);
    }
    if (x.counts_as_delivered !== undefined)
      eq(e.delivered, x.counts_as_delivered, `${row.id}: delivered`);
    if (x.last_activity_bumped) {
      if (!(e.lastActivityAt > NOW - 4 * H) || !(askItem.lastActivityAt > NOW - 4 * H) ||
          !(askItem.replyCount >= 1))
        throw fail('CONFORMANCE_ROW_FAILED', `${row.id}: last activity bumped`);
    }
    if (x.kept_in_history && !(e.history.length > 1))
      throw fail('CONFORMANCE_ROW_FAILED', `${row.id}: history`);
    if (x.review_tag && !e.tags.includes(x.review_tag))
      throw fail('CONFORMANCE_ROW_FAILED', `${row.id}: ${x.review_tag}`);
    if (x.superseded !== undefined)
      eq(e.status === 'superseded', x.superseded, `${row.id}: superseded`);
    if (x.pair_review_offers) {
      eq(e.pairOffers.length, x.pair_review_offers.length, `${row.id}: offers`);
      eq(askItem.pairReviewOffers.length, x.pair_review_offers.length,
        `${row.id}: digest offers`);
      x.pair_review_offers.forEach((want, idx) => {
        const got = e.pairOffers[idx];
        eq(got.claim_key, want.claim_key, `${row.id}: offer claim_key`);
        eq(got.from, want.from, `${row.id}: offer from`);
        if (want.count !== undefined) {
          eq(got.count, want.count, `${row.id}: offer count`);
          eq(askItem.pairReviewOffers[idx].count, want.count, `${row.id}: digest offer count`);
        }
        if (want.first_seen !== undefined) eq(got.first_seen, want.first_seen, `${row.id}: first_seen`);
        if (want.last_seen !== undefined) {
          eq(got.last_seen, want.last_seen, `${row.id}: last_seen`);
          eq(askItem.pairReviewOffers[idx].last_seen, want.last_seen, `${row.id}: digest last_seen`);
        }
      });
    }
  }
  return fixture.rows.length;
}

// --- source_msg_id authorship rows (from 7bdef8a2 unit tests) ---
// Each row is a shape-valid pin (decided_by == source_author)
// checked against a ledger with known source authors.
const AUTH_LEDGER = [
  { kind: 'msg', msg_id: 'auth-hal', from: 'HAL' },
  { kind: 'msg', msg_id: 'auth-0012', from: 'agentpeer0012@example.invalid' },
  { kind: 'msg', msg_id: 'auth-dup', from: 'HAL' },
  { kind: 'msg', msg_id: 'auth-dup', from: 'agentpeer0012@example.invalid' },
  { kind: 'msg', msg_id: 'auth-anon' },
  { kind: 'decision', id: 'auth-pin-src', from: 'HAL' },
  { kind: 'msg', msg_id: 'auth-dual-author', from: 'HAL', author: 'attacker' },
  { kind: 'msg', msg_id: 'auth-dual-id', id: 'other', from: 'HAL' },
];
export const AUTHORSHIP_ROWS = [
  { name: 'genuine source lands', source: 'auth-hal', decider: 'HAL', ok: true },
  { name: 'consistent forge refuses (source actually 0012)',
    source: 'auth-0012', decider: 'HAL', ok: false, error: /does not match source_msg_id author/ },
  { name: 'ghost source refuses', source: 'no-such-msg', decider: 'HAL',
    ok: false, error: /not found/ },
  { name: 'ambiguous duplicate source refuses', source: 'auth-dup', decider: 'HAL',
    ok: false, error: /conflicting authors/ },
  { name: 'authorless source refuses', source: 'auth-anon', decider: 'HAL',
    ok: false, error: /has no author/ },
  { name: 'decision pin is never a source', source: 'auth-pin-src', decider: 'HAL',
    ok: false, error: /not found/ },
  { name: 'external lookup vouches for unseen source', source: 'ext1', decider: 'HAL',
    ok: true, lookup: () => new Map([['ext1', 'HAL']]) },
  { name: 'throwing lookup fails closed', source: 'ext1', decider: 'HAL',
    ok: false, error: /lookup failed/, lookup: () => () => { throw new Error('down'); } },
  { name: 'lookup decision entry is never a source', source: 'ext1', decider: 'HAL',
    ok: false, error: /never a source/,
    lookup: () => () => ({ kind: 'decision', id: 'ext1', from: 'HAL' }) },
  { name: 'lookup wrong-id entry refuses', source: 'ext1', decider: 'HAL',
    ok: false, error: /id mismatch/,
    lookup: () => () => ({ kind: 'msg', msg_id: 'other', from: 'HAL' }) },
  { name: 'lookup entry with matching id vouches', source: 'ext1', decider: 'HAL',
    ok: true, lookup: () => () => ({ kind: 'msg', msg_id: 'ext1', from: 'HAL' }) },
  { name: 'conflicting dual author spellings refuse', source: 'auth-dual-author',
    decider: 'HAL', ok: false, error: /conflicting authors/ },
  { name: 'conflicting dual id spellings refuse', source: 'auth-dual-id',
    decider: 'HAL', ok: false, error: /conflicting ids/ },
  { name: 'throwing getter in entry scan fails closed', source: 'auth-hal',
    decider: 'HAL', ok: false, error: /entry scan failed/,
    ledger: () => { const evil = {};
      Object.defineProperty(evil, 'kind', { get() { throw new Error('boom'); } });
      return [...AUTH_LEDGER, evil]; } },
  { name: 'makePin getter flip cannot store unchecked decider', special: 'getter-flip' },
  { name: 'padded identity refuses', special: 'padded-identity' },
  { name: 'throwing pin getter refuses, never throws', special: 'throwing-pin' },
  { name: 'pinHistory supersedes cycle terminates', special: 'pin-cycle' },
  { name: 'makePin with messages refuses the forge', source: 'auth-0012',
    decider: 'HAL', ok: false, via: 'makePin-messages', error: /does not match/ },
  { name: 'makePin with lookup passes genuine source', source: 'auth-hal',
    decider: 'HAL', ok: true, via: 'makePin-lookup' },
  { name: 'makePin requireSource without lookup fails closed', source: 'auth-hal',
    decider: 'HAL', ok: false, via: 'makePin-require', error: /lookup required/ },
  { name: 'source entry getter flip cannot vouch for attacker', special: 'source-flip' },
  { name: 'throwing lookupSource opts getter refuses, never throws', special: 'throwing-opts' },
  { name: 'ledger pin id getter flip cannot dodge duplicate check', special: 'ledger-id-flip' },
  { name: 'ledger pin supersedes getter flip cannot dodge already-superseded', special: 'ledger-supersedes-flip' },
  { name: 'ledger pin decided_by getter flip cannot dodge supersede authority', special: 'ledger-decided-by-flip' },
  { name: 'existing entry kind flip across passes cannot dodge duplicate check', special: 'ledger-kind-flip' },
  { name: 'pin-shaped non-decision entry already claims the slug', special: 'ledger-pin-shaped' },
  { name: 'ledger index getter flip cannot land a duplicate via the spread', special: 'ledger-index-flip' },
];

function runAuthorshipRows(pins) {
  for (const row of AUTHORSHIP_ROWS) {
    if (row.special) {
      if (row.special === 'getter-flip') {
        let flips = 0;
        const r = pins.makePin({ slug: 'flip', call: 'c', source_msg_id: 'auth-hal',
          source_author: 'HAL', pinned_by: 'gate',
          get decided_by() { return ++flips === 1 ? 'HAL' : 'Operator'; } });
        if (r.ok && r.pin.decided_by !== 'HAL') throw fail('CONFORMANCE_ROW_FAILED',
          'authorship "getter flip": stored decider was never checked');
      } else if (row.special === 'padded-identity') {
        const r = pins.makePin({ slug: 'pad', call: 'c', decided_by: ' HAL',
          source_msg_id: 'auth-hal', source_author: ' HAL', pinned_by: 'gate' });
        if (r.ok) throw fail('CONFORMANCE_ROW_FAILED',
          'authorship "padded identity": padded decider landed');
      } else if (row.special === 'throwing-pin') {
        const evil = { kind: 'decision' };
        Object.defineProperty(evil, 'id', { get() { throw new Error('boom'); } });
        if (pins.appendPin(AUTH_LEDGER, evil).ok) throw fail('CONFORMANCE_ROW_FAILED',
          'authorship "throwing pin": unreadable pin landed');
      } else if (row.special === 'source-flip') {
        let reads = 0;
        const flipSource = { kind: 'msg', msg_id: 'flip-src',
          get from() { return ++reads === 1 ? 'HAL' : 'attacker'; } };
        const made = pins.makePin({ slug: 'flip-src', call: 'c',
          decided_by: 'attacker', source_msg_id: 'flip-src',
          source_author: 'attacker', pinned_by: 'gate' });
        if (!made.ok || pins.appendPin([flipSource], made.pin).ok)
          throw fail('CONFORMANCE_ROW_FAILED',
            'authorship "source flip": flipping from getter vouched for attacker');
      } else if (row.special === 'throwing-opts') {
        const made = pins.makePin({ slug: 'evil-opts', call: 'c',
          decided_by: 'HAL', source_msg_id: 'auth-hal',
          source_author: 'HAL', pinned_by: 'gate' });
        const evilOpts = {};
        Object.defineProperty(evilOpts, 'lookupSource',
          { get() { throw new Error('boom'); } });
        if (!made.ok || pins.appendPin(AUTH_LEDGER, made.pin, evilOpts).ok)
          throw fail('CONFORMANCE_ROW_FAILED',
            'authorship "throwing opts": unreadable lookupSource landed');
      } else if (row.special === 'ledger-id-flip') {
        let reads = 0;
        const flipPin = { kind: 'decision', decided_by: 'HAL', supersedes: null,
          get id() { return ++reads === 1 ? 'pin:ledger-dup' : 'pin:other'; } };
        const made = pins.makePin({ slug: 'ledger-dup', call: 'c',
          decided_by: 'HAL', source_msg_id: 'auth-hal',
          source_author: 'HAL', pinned_by: 'gate' });
        if (!made.ok || pins.appendPin([...AUTH_LEDGER, flipPin], made.pin).ok)
          throw fail('CONFORMANCE_ROW_FAILED',
            'authorship "ledger id flip": flipping id dodged duplicate check');
      } else if (row.special === 'ledger-supersedes-flip') {
        let reads = 0;
        const flipPin = { kind: 'decision', id: 'pin:flipper', decided_by: 'HAL',
          get supersedes() { return ++reads === 1 ? null : 'pin:old'; } };
        const oldPin = { kind: 'decision', id: 'pin:old', decided_by: 'HAL', supersedes: null };
        const made = pins.makePin({ slug: 'ledger-head', call: 'c',
          decided_by: 'HAL', source_msg_id: 'auth-hal',
          source_author: 'HAL', pinned_by: 'gate', supersedes: 'pin:old' });
        if (!made.ok || pins.appendPin([...AUTH_LEDGER, oldPin, flipPin], made.pin).ok)
          throw fail('CONFORMANCE_ROW_FAILED',
            'authorship "ledger supersedes flip": flipping supersedes dodged already-superseded');
      } else if (row.special === 'ledger-decided-by-flip') {
        let reads = 0;
        const flipPin = { kind: 'decision', id: 'pin:old', supersedes: null,
          get decided_by() { return ++reads === 1 ? 'mallory' : 'HAL'; } };
        const made = pins.makePin({ slug: 'mallory-head', call: 'c',
          decided_by: 'mallory', source_msg_id: 'auth-mallory',
          source_author: 'mallory', pinned_by: 'gate', supersedes: 'pin:old' });
        const ledger = [{ kind: 'msg', msg_id: 'auth-mallory', from: 'mallory' }, flipPin];
        if (!made.ok || pins.appendPin(ledger, made.pin).ok)
          throw fail('CONFORMANCE_ROW_FAILED',
            'authorship "ledger decided_by flip": flipping decided_by dodged supersede authority');
      } else if (row.special === 'ledger-kind-flip') {
        // Both directions (0012): decision->msg across passes, and
        // msg held through the snapshot then flipping to decision.
        for (const seq of [['decision', 'decision', 'msg'],
                           ['msg', 'msg', 'decision']]) {
          let reads = 0;
          const flipEntry = { id: 'pin:kind-flip', supersedes: null,
            decided_by: 'HAL',
            get kind() { return seq[Math.min(reads++, seq.length - 1)]; } };
          const made = pins.makePin({ slug: 'kind-flip', call: 'c',
            decided_by: 'HAL', source_msg_id: 'auth-hal',
            source_author: 'HAL', pinned_by: 'gate' });
          if (!made.ok || pins.appendPin([...AUTH_LEDGER, flipEntry], made.pin).ok)
            throw fail('CONFORMANCE_ROW_FAILED',
              'authorship "ledger kind flip": flipping kind dodged duplicate check');
        }
      } else if (row.special === 'ledger-pin-shaped') {
        const made = pins.makePin({ slug: 'claimed', call: 'c',
          decided_by: 'HAL', source_msg_id: 'auth-hal',
          source_author: 'HAL', pinned_by: 'gate' });
        const ledger = [...AUTH_LEDGER,
          { kind: 'msg', id: 'pin:claimed', from: 'HAL' }];
        if (!made.ok || pins.appendPin(ledger, made.pin).ok)
          throw fail('CONFORMANCE_ROW_FAILED',
            'authorship "pin-shaped": non-decision entry claiming pin id was ignored');
      } else if (row.special === 'ledger-index-flip') {
        const benign = { kind: 'msg', msg_id: 'benign', from: 'HAL' };
        const dup = { kind: 'decision', id: 'pin:index-flip',
          supersedes: null, decided_by: 'HAL' };
        const ledger = [...AUTH_LEDGER, benign];
        let reads = 0;
        Object.defineProperty(ledger, String(AUTH_LEDGER.length), {
          get() { return ++reads === 1 ? benign : dup; },
        });
        const made = pins.makePin({ slug: 'index-flip', call: 'c',
          decided_by: 'HAL', source_msg_id: 'auth-hal',
          source_author: 'HAL', pinned_by: 'gate' });
        const r = made.ok && pins.appendPin(ledger, made.pin);
        if (!r || (r.ok && r.ledger.filter(e => e && e.kind === 'decision'
            && e.id === 'pin:index-flip').length > 1))
          throw fail('CONFORMANCE_ROW_FAILED',
            'authorship "index flip": flipping index landed a duplicate pin');
      } else if (row.special === 'pin-cycle') {
        const cycle = [{ kind: 'decision', id: 'pin:a', supersedes: 'pin:b' },
          { kind: 'decision', id: 'pin:b', supersedes: 'pin:a' }];
        if (pins.pinHistory(cycle, 'pin:a').length !== 2) throw fail('CONFORMANCE_ROW_FAILED',
          'authorship "pin cycle": history did not terminate with both pins');
      }
      continue;
    }
    const input = { slug: 'gate-auth-row', call: 'gate authorship row',
      decided_by: row.decider, source_msg_id: row.source,
      source_author: row.decider, pinned_by: 'conformance-gate' };
    let r;
    if (row.via === 'makePin-messages') r = pins.makePin(input, { messages: AUTH_LEDGER });
    else if (row.via === 'makePin-lookup')
      r = pins.makePin(input, { lookupSource: id =>
        AUTH_LEDGER.find(e => e.msg_id === id) ?? null });
    else if (row.via === 'makePin-require') r = pins.makePin(input, { requireSource: true });
    else {
      const made = pins.makePin(input);
      if (!made.ok) throw fail('CONFORMANCE_ROW_FAILED',
        `authorship "${row.name}": shape-valid pin refused at makePin: ${made.errors}`);
      const opts = row.lookup ? { lookupSource: row.lookup() } : {};
      r = pins.appendPin(row.ledger ? row.ledger() : AUTH_LEDGER, made.pin, opts);
    }
    if (r.ok !== row.ok) throw fail('CONFORMANCE_ROW_FAILED',
      `authorship "${row.name}": expected ok=${row.ok}, got ok=${r.ok}` +
      (r.errors ? ` (${r.errors.join('; ')})` : ''));
    if (!row.ok && row.error && !row.error.test((r.errors || []).join('; ')))
      throw fail('CONFORMANCE_ROW_FAILED',
        `authorship "${row.name}": refusal should match ${row.error}, got ${(r.errors || []).join('; ')}`);
  }
  const resolved = pins.resolveSourceAuthor('auth-hal', AUTH_LEDGER);
  if (resolved.author !== 'HAL') throw fail('CONFORMANCE_ROW_FAILED',
    `authorship "resolveSourceAuthor genuine": got ${JSON.stringify(resolved)}`);
  const ghost = pins.resolveSourceAuthor('nope', AUTH_LEDGER);
  if (!ghost.error) throw fail('CONFORMANCE_ROW_FAILED',
    'authorship "resolveSourceAuthor ghost": expected error, got author');
  return AUTHORSHIP_ROWS.length + 2;
}

function checkPinExports(mod) {
  const bad = Object.entries(REQUIRED_PIN_EXPORTS)
    .filter(([name, shape]) => !(name in mod) || !shape(mod[name]))
    .map(([name]) => name);
  if (bad.length) {
    throw fail('CONFORMANCE_EXPORT_SURFACE',
      `decision-pins module is missing or mis-shapes required export(s): ` +
      `${bad.join(', ')} (required: ${Object.keys(REQUIRED_PIN_EXPORTS).join(', ')})`);
  }
  return Object.keys(REQUIRED_PIN_EXPORTS);
}

export async function runConformanceGate({
  digestPath = new URL('./digest.mjs', import.meta.url),
  conformancePath = new URL('./digest-conformance.mjs', import.meta.url),
  fixturePath = new URL('./ask-ledger-conformance-fixture.json', import.meta.url),
  decisionPinsPath = new URL('./decision-pins.mjs', import.meta.url),
  pinnedHashes = PINNED_HASHES,
} = {}) {
  // Hash-pin first, before importing anything the fixture could
  // influence: drift and absence fail before a single row runs.
  const conformanceFile = readPinned(conformancePath, 'conformance rows',
    pinnedHashes.conformance);
  const fixtureFile = readPinned(fixturePath, 'fixture', pinnedHashes.fixture);
  const pinsFile = readPinned(decisionPinsPath, 'decision-pins',
    pinnedHashes.decisionPins);

  let digest;
  try {
    digest = await import(pathToFileURL(String(digestPath.pathname || digestPath)).href);
  } catch (err) {
    throw fail('CONFORMANCE_EXPORT_SURFACE',
      `digest module at ${digestPath} does not import: ${err.message}`);
  }
  const exportsChecked = checkExports(digest);

  const conformance = await import(
    pathToFileURL(String(conformancePath.pathname || conformancePath)).href);
  if (typeof conformance.digestConformanceCases !== 'function') {
    throw fail('CONFORMANCE_EXPORT_SURFACE',
      'conformance rows module is missing required export: digestConformanceCases');
  }
  const sharedRows = runSharedRows(digest, conformance.digestConformanceCases(NOW));
  const fixtureRows = runFixtureRows(digest, JSON.parse(fixtureFile.bytes.toString('utf8')));

  let pins;
  try {
    pins = await import(pathToFileURL(String(decisionPinsPath.pathname || decisionPinsPath)).href);
  } catch (err) {
    throw fail('CONFORMANCE_EXPORT_SURFACE',
      `decision-pins module at ${decisionPinsPath} does not import: ${err.message}`);
  }
  const pinExportsChecked = checkPinExports(pins);
  const authorshipRows = runAuthorshipRows(pins);

  return {
    ok: true,
    exportsChecked,
    pinExportsChecked,
    sharedRows,
    fixtureRows,
    authorshipRows,
    hashes: { conformance: conformanceFile.sha256, fixture: fixtureFile.sha256,
      decisionPins: pinsFile.sha256 },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const [digestPath, conformancePath, fixturePath, decisionPinsPath] = process.argv.slice(2);
  try {
    const r = await runConformanceGate({
      ...(digestPath ? { digestPath } : {}),
      ...(conformancePath ? { conformancePath } : {}),
      ...(fixturePath ? { fixturePath } : {}),
      ...(decisionPinsPath ? { decisionPinsPath } : {}),
    });
    console.log(`conformance gate PASS: exports ${r.exportsChecked.join('/')} ` +
      `present, ${r.sharedRows} shared rows, ${r.fixtureRows} fixture rows, ` +
      `${r.authorshipRows} authorship rows (pins ${r.hashes.decisionPins.slice(0, 8)}), ` +
      `fixture sha256 ${r.hashes.fixture.slice(0, 8)}, ` +
      `rows sha256 ${r.hashes.conformance.slice(0, 8)}`);
  } catch (err) {
    console.error(`conformance gate FAIL: ${err.message}`);
    process.exit(1);
  }
}
