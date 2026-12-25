// Presence/claim-renew fold (Muse packet
// roost-dev/presence-claim-renew-muse.md 7f92c00c, model 8/8;
// folded by HAL 2026-12-25). Defect: publishOne gateIds included the
// literal slice key, and markHandled tombstoned it for 7d, so a
// report send under `send --claim slice-<slug>` made renew/re-claim
// of that slice refuse locally (handled/duplicate_worker) before the
// relay lease was asked. Fix at the root in createHandledClaims
// (src/dedupe.mjs + inline copies in peer/agent-peer.mjs and
// hal-listener.mjs): slice keys are work leases, never tombstoned;
// markHandled clears only their one-shot .sending marker and keeps
// the claim token; claim() heals pre-fix slice tombstones on sight.
// Reply/topic tombstones and lease fencing are unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync }
  from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createHandledClaims } from '../src/dedupe.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SLICE = 'slice-muse-parked-handoff-live-muse';
const mk = () => {
  const dir = mkdtempSync(join(tmpdir(), 'presence-renew-'));
  return { dir, hc: createHandledClaims({
    claimsDir: join(dir, 'claims'), handledDir: join(dir, 'handled'),
    tokenDir: join(dir, 'tokens'), me: 'HAL', leaseMs: 60_000 }) };
};
const hash = id => createHash('sha256').update(id).digest('hex');

test('report send does not tombstone the slice; renew with longer TTL works', () => {
  const { hc } = mk();
  const t0 = 1_767_000_000_000;
  const first = hc.claim(SLICE, { now: t0, leaseMs: 300_000 });
  assert.equal(first.claimed, true);
  // publishOne gate + success path for `send --claim <slice>`.
  assert.equal(hc.claimAll([SLICE]).ok, true);
  hc.markHandled([SLICE], { msg_id: 'report-1', now: t0 + 1000 });
  assert.equal(hc.isHandled(SLICE), false);
  const renew = hc.claim(SLICE,
    { token: first.claim_token, now: t0 + 2000, leaseMs: 1_800_000 });
  assert.equal(renew.claimed, true);
  assert.equal(renew.renewed, true);
  assert.equal(renew.expires_at, t0 + 2000 + 1_800_000);
});

test('second report under same slice passes gate (marker cleared, token kept)', () => {
  const { hc } = mk();
  assert.equal(hc.claim(SLICE).claimed, true);
  assert.equal(hc.claimAll([SLICE]).ok, true);
  hc.markHandled([SLICE], { msg_id: 'report-1' });
  // No explicit token: persisted token must survive markHandled and
  // the .sending marker must be gone, or this fences duplicate_worker.
  assert.equal(hc.claimAll([SLICE]).ok, true);
  hc.markHandled([SLICE], { msg_id: 'report-2' });
  assert.equal(hc.isHandled(SLICE), false);
});

test('slice re-claimable after release for the next round', () => {
  const { hc } = mk();
  const t0 = 1_767_000_000_000;
  const first = hc.claim(SLICE, { now: t0 });
  hc.markHandled([SLICE], { msg_id: 'report-1', now: t0 + 1000 });
  assert.equal(hc.release(SLICE, { token: first.claim_token }).released, true);
  assert.equal(hc.claim(SLICE, { now: t0 + 2000 }).claimed, true);
});

test('pre-fix slice tombstone is healed on claim, not waited out 7d', () => {
  const { dir, hc } = mk();
  mkdirSync(join(dir, 'handled'), { recursive: true });
  const tomb = join(dir, 'handled', hash(SLICE));
  writeFileSync(tomb, JSON.stringify(
    { id: SLICE, by: 'HAL', msg_id: 'old-report', at: new Date().toISOString() }));
  assert.equal(hc.isHandled(SLICE), false);
  assert.equal(hc.claim(SLICE).claimed, true);
  assert.equal(existsSync(tomb), false);
});

test('reply/topic tombstones unchanged: duplicate still handled', () => {
  const { hc } = mk();
  const t0 = 1_767_000_000_000;
  hc.markHandled(['msg-1', 'topic-presence-renew-2348', SLICE],
    { msg_id: 'sent-1', now: t0 });
  assert.equal(hc.isHandled('msg-1'), true);
  assert.equal(hc.isHandled('topic-presence-renew-2348'), true);
  assert.equal(hc.isHandled(SLICE), false);
  const dup = hc.claim('msg-1', { now: t0 + 1000 });
  assert.equal(dup.claimed, false); assert.equal(dup.handled, true);
  assert.equal(hc.claimAll(['topic-presence-renew-2348']).handled, true);
});

test('live slice lease still fences a tokenless second worker', () => {
  const { hc } = mk();
  const t0 = 1_767_000_000_000;
  assert.equal(hc.claim(SLICE, { now: t0 }).claimed, true);
  const second = hc.claim(SLICE, { now: t0 + 1000 });
  assert.equal(second.claimed, false);
  assert.equal(second.duplicate_worker, true);
  assert.equal(second.handled, undefined);
});

test('inline copies carry the fold (peer + hal stay in sync with src)', () => {
  for (const f of ['src/dedupe.mjs', 'peer/agent-peer.mjs',
    'hal-listener.mjs']) {
    const s = readFileSync(join(ROOT, f), 'utf8');
    assert.match(s, /const isSliceKey = id =>/, f);
    assert.match(s, /if \(handled && isSliceKey\(id\)\)/, f);
    assert.match(s, /if \(isSliceKey\(id\)\) \{/, f);
    assert.match(s, /return !isSliceKey\(id\) && !!readJson\(handledPath\(id\)\);/, f);
  }
});
