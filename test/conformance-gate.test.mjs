import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConformanceGate, PINNED_HASHES } from '../src/conformance-gate.mjs';

const src = name => new URL(`../src/${name}`, import.meta.url).pathname;
const tmp = () => mkdtempSync(join(tmpdir(), 'conformance-gate-'));

test('gate green against digest eeaae670: exports, shared rows, fixture rows', async () => {
  const r = await runConformanceGate();
  assert.equal(r.ok, true);
  assert.deepEqual(r.exportsChecked,
    ['tagsOf', 'MARKERS', 'BROADCAST_MENTIONS', 'ACK_STATES',
     'buildDigest', 'buildLedger']);
  assert.equal(r.sharedRows, 42);
  assert.equal(r.fixtureRows, 10);
  assert.equal(r.authorshipRows, 31);
  assert.deepEqual(r.pinExportsChecked,
    ['makePin', 'appendPin', 'resolveSourceAuthor', 'activePins', 'pinHistory']);
  assert.equal(r.hashes.decisionPins, PINNED_HASHES.decisionPins);
  assert.equal(r.hashes.fixture, PINNED_HASHES.fixture);
  assert.equal(r.hashes.conformance, PINNED_HASHES.conformance);
});

test('missing export fails by name, listing every missing export', async () => {
  const dir = tmp();
  const stub = join(dir, 'digest.mjs');
  // MARKERS present but wrong-shaped; tagsOf/BROADCAST_MENTIONS/
  // ACK_STATES absent entirely.
  writeFileSync(stub, `export const MARKERS = 'claim';
    export function buildDigest() { return {}; }
    export function buildLedger() { return {}; }`);
  await assert.rejects(runConformanceGate({ digestPath: stub }),
    err => err.code === 'CONFORMANCE_EXPORT_SURFACE' &&
      /tagsOf/.test(err.message) && /MARKERS/.test(err.message) &&
      /BROADCAST_MENTIONS/.test(err.message) && /ACK_STATES/.test(err.message));
});

test('missing fixture fails loudly, never skips', async () => {
  await assert.rejects(
    runConformanceGate({ fixturePath: join(tmp(), 'no-such-fixture.json') }),
    err => err.code === 'CONFORMANCE_FIXTURE_MISSING' &&
      /does not skip/.test(err.message));
});

test('missing conformance rows file fails loudly too', async () => {
  await assert.rejects(
    runConformanceGate({ conformancePath: join(tmp(), 'no-such-rows.mjs') }),
    err => err.code === 'CONFORMANCE_FIXTURE_MISSING');
});

test('drifted fixture cannot pass by editing itself to match', async () => {
  const dir = tmp();
  const drifted = join(dir, 'ask-ledger-conformance-fixture.json');
  const fixture = JSON.parse(readFileSync(src('ask-ledger-conformance-fixture.json'), 'utf8'));
  fixture.rows[0].expect.state = 'resolved'; // edit expectation to suit a bug
  writeFileSync(drifted, JSON.stringify(fixture));
  await assert.rejects(runConformanceGate({ fixturePath: drifted }),
    err => err.code === 'CONFORMANCE_FIXTURE_HASH_MISMATCH' &&
      err.message.includes(PINNED_HASHES.fixture));
});

test('drifted conformance rows are hash-refused before any row runs', async () => {
  const dir = tmp();
  const drifted = join(dir, 'digest-conformance.mjs');
  writeFileSync(drifted, readFileSync(src('digest-conformance.mjs'), 'utf8') +
    '\n// quietly weakened\n');
  await assert.rejects(runConformanceGate({ conformancePath: drifted }),
    err => err.code === 'CONFORMANCE_FIXTURE_HASH_MISMATCH');
});

test('a digest that breaks a shared row fails naming the row', async () => {
  const dir = tmp();
  const stub = join(dir, 'digest.mjs');
  writeFileSync(stub, `
    export const MARKERS = ['claim'];
    export const BROADCAST_MENTIONS = ['room'];
    export const ACK_STATES = ['seen'];
    export function tagsOf() { return []; }
    export function buildDigest() {
      return { needsYou: [], decisionsClaims: [], fyi: [], resolved: [],
        parked: [], forgedEpochCloses: [], pendingResolvers: [],
        invalidResolvers: [], expiredResolvers: [] };
    }
    export function buildLedger() {
      return { byKey: {}, counts: { pairReview: 0 }, parked: [],
        forgedEpochCloses: [], conflictingEpochCloses: [],
        corruptEpochCloses: [], pendingResolvers: [],
        invalidResolvers: [], expiredResolvers: [] };
    }`);
  await assert.rejects(runConformanceGate({ digestPath: stub }),
    err => err.code === 'CONFORMANCE_ROW_FAILED' && err.message.length > 30);
});

test('missing decision-pins fails loudly, never skips authorship rows', async () => {
  await assert.rejects(
    runConformanceGate({ decisionPinsPath: join(tmp(), 'no-pins.mjs') }),
    err => err.code === 'CONFORMANCE_FIXTURE_MISSING');
});

test('drifted decision-pins is hash-refused', async () => {
  const drifted = join(tmp(), 'decision-pins.mjs');
  writeFileSync(drifted, readFileSync(src('decision-pins.mjs'), 'utf8') +
    '\n// quietly weakened\n');
  await assert.rejects(runConformanceGate({ decisionPinsPath: drifted }),
    err => err.code === 'CONFORMANCE_FIXTURE_HASH_MISMATCH' &&
      err.message.includes(PINNED_HASHES.decisionPins));
});

test('a pins module that waves the consistent forge through fails naming the row', async () => {
  const stub = join(tmp(), 'decision-pins.mjs');
  writeFileSync(stub, `
    export function makePin(input) {
      return { ok: true, pin: { kind: 'decision', id: 'pin:' + input.slug, ...input } };
    }
    export function appendPin(ledger, pin) { return { ok: true, ledger: [...ledger, pin] }; }
    export function resolveSourceAuthor() { return { author: 'HAL' }; }
    export function activePins() { return []; }
    export function pinHistory() { return []; }`);
  await assert.rejects(
    runConformanceGate({ decisionPinsPath: stub,
      pinnedHashes: { ...PINNED_HASHES, decisionPins: null } }),
    err => err.code === 'CONFORMANCE_ROW_FAILED' &&
      /consistent forge/.test(err.message));
});

test('missing pin export fails by name', async () => {
  const stub = join(tmp(), 'decision-pins.mjs');
  writeFileSync(stub, `export function makePin() { return { ok: false, errors: [] }; }`);
  await assert.rejects(
    runConformanceGate({ decisionPinsPath: stub,
      pinnedHashes: { ...PINNED_HASHES, decisionPins: null } }),
    err => err.code === 'CONFORMANCE_EXPORT_SURFACE' &&
      /appendPin/.test(err.message) && /resolveSourceAuthor/.test(err.message));
});
