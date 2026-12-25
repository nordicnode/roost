// Lease shift / rebase-then-check (Lark patch 770a3c01, folded
// 2026-12-24 with rebase-before-fence): leases live in
// current-document coordinates, so sequenced ops shift them and
// clash/fence checks run on the op's rebased range, never raw
// base-version offsets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CollabRoom, SharedDoc, ConflictError,
  transformRangePastOp, PRESENCE_STATUSES,
} from '../src/index.mjs';

const A = 'agent-a', B = 'agent-b', C = 'agent-c', D = 'agent-d';
const roomWith = (text = '0123456789ABCDEFGHIJ') => {
  const r = new CollabRoom('t');
  r.openDoc('f.txt', text);
  return r;
};
const leaseOf = (r, actor, now = Date.now()) =>
  r.leases.list('f.txt', now).find(l => l.actor === actor) ?? null;

test('exports: transformRangePastOp added, PRESENCE_STATUSES preserved', () => {
  assert.equal(typeof transformRangePastOp, 'function');
  assert.ok(PRESENCE_STATUSES.has('editing'));
});

test('transformRangePastOp boundaries', () => {
  const lease = { start: 10, end: 15 };
  // Insert at lease.start shifts; insert at lease.end does not.
  assert.deepEqual(transformRangePastOp(lease, { start: 10, end: 10, text: '>>>' }),
    { start: 13, end: 18 });
  assert.deepEqual(transformRangePastOp(lease, { start: 15, end: 15, text: '>>>' }),
    { start: 10, end: 15 });
  // Op wholly before / after.
  assert.deepEqual(transformRangePastOp(lease, { start: 0, end: 5, text: 'x' }),
    { start: 6, end: 11 });
  assert.deepEqual(transformRangePastOp(lease, { start: 16, end: 20, text: 'x' }),
    { start: 10, end: 15 });
  // Op inside: end moves by delta, lease covers the edit.
  assert.deepEqual(transformRangePastOp(lease, { start: 11, end: 13, text: 'longer' }),
    { start: 10, end: 19 });
  // Partial overlaps shrink to the surviving text (even at delta 0).
  assert.deepEqual(transformRangePastOp(lease, { start: 5, end: 12, text: 'XX' }),
    { start: 7, end: 10 });
  assert.deepEqual(transformRangePastOp(lease, { start: 13, end: 20, text: 'XXXXXXX' }),
    { start: 10, end: 13 });
  assert.deepEqual(transformRangePastOp(lease, { start: 5, end: 12, text: '1234567' }),
    { start: 12, end: 15 });
  // Wholly swallowed: dropped, not left guarding unrelated text.
  assert.equal(transformRangePastOp(lease, { start: 0, end: 20, text: 'x' }), null);
  assert.equal(transformRangePastOp(lease, { start: 10, end: 15, text: 'same!' })?.end, 15);
  // Whole-file lease marker passes through as null (caller keeps it).
  assert.equal(transformRangePastOp(null, { start: 0, end: 0, text: 'x' }), null);
});

test('SharedDoc.rebase shifts without applying; duplicate returns prior; overlap conflicts', () => {
  const doc = new SharedDoc('f', '0123456789');
  doc.apply({ opId: '1', actor: A, baseVersion: 0, start: 0, end: 0, text: '>>>>>' });
  const rebased = doc.rebase({ opId: '2', actor: B, baseVersion: 0, start: 7, end: 10, text: 'ZZZ' });
  assert.deepEqual([rebased.start, rebased.end], [12, 15]);
  assert.equal(doc.version, 1); // not applied
  assert.equal(doc.text, '>>>>>0123456789');
  const prior = doc.rebase({ opId: '1', actor: A, baseVersion: 0, start: 0, end: 0, text: '>>>>>' });
  assert.equal(prior.seq, 1);
  const doc2 = new SharedDoc('g', '0123456789');
  doc2.apply({ opId: '1', actor: A, baseVersion: 0, start: 0, end: 5, text: 'XXXXX' });
  assert.throws(
    () => doc2.rebase({ opId: '3', actor: B, baseVersion: 0, start: 2, end: 2, text: 'x' }),
    ConflictError); // insert inside a sequenced replace overlaps it
});

test('shift-follows-text: insert before a lease moves it onto the same text', () => {
  const r = roomWith();
  const events = []; r.subscribe(e => events.push(e));
  r.claimIntent({ path: 'f.txt', actor: B, intent: 'letters', range: { start: 10, end: 15 }, now: 0 });
  r.applyDirect('f.txt', { opId: 'a1', actor: A, baseVersion: 0, start: 0, end: 0, text: '>>>>>' }, { now: 10 });
  const lease = leaseOf(r, B, 20);
  assert.deepEqual(lease.range, { start: 15, end: 20 });
  assert.equal(r.snapshot('f.txt').text.slice(lease.range.start, lease.range.end), 'ABCDE');
  const ev = events.find(e => e.kind === 'collab.lease' && e.shiftedBy === 'a1');
  assert.ok(ev); assert.deepEqual(ev.lease.range, { start: 15, end: 20 });
});

test('rebase-into-lease refused: stale op landing in a shifted lease clashes', () => {
  const r = roomWith('0123456789');
  r.claimIntent({ path: 'f.txt', actor: B, intent: 'tail', range: { start: 7, end: 10 }, now: 0 });
  r.applyDirect('f.txt', { opId: 'a1', actor: A, baseVersion: 0, start: 0, end: 0, text: '>>>>>' }, { now: 10 });
  assert.deepEqual(leaseOf(r, B, 20).range, { start: 12, end: 15 });
  // Raw 7-10 does not touch the current lease (12-15); rebased it does.
  assert.throws(
    () => r.applyDirect('f.txt',
      { opId: 'a2', actor: A, baseVersion: 0, start: 7, end: 10, text: 'ZZZ' }, { now: 20 }),
    e => e instanceof ConflictError && e.detail.heldBy === B);
  assert.equal(r.snapshot('f.txt').version, 1);
});

test('rebase-away applies: raw overlap with a current lease is not a clash', () => {
  const r = roomWith('0123456789');
  r.applyDirect('f.txt', { opId: 'a1', actor: A, baseVersion: 0, start: 0, end: 0, text: '>>>>>' }, { now: 0 });
  // B leases 7-10 in CURRENT (v1) coordinates.
  r.claimIntent({ path: 'f.txt', actor: B, intent: 'mid', range: { start: 7, end: 10 }, now: 10 });
  // A's stale v0 op on 7-10 rebases to 12-15, clear of B's lease.
  const { op } = r.applyDirect('f.txt',
    { opId: 'a2', actor: A, baseVersion: 0, start: 7, end: 10, text: 'ZZZ' }, { now: 20 });
  assert.deepEqual([op.start, op.end], [12, 15]);
  assert.equal(r.snapshot('f.txt').text, '>>>>>0123456ZZZ');
  assert.deepEqual(leaseOf(r, B, 30).range, { start: 7, end: 10 });
});

test('autoAccept: rebase-into-lease and intervening-overlap stay pending', () => {
  const r = roomWith('0123456789');
  r.claimIntent({ path: 'f.txt', actor: B, intent: 'tail', range: { start: 7, end: 10 }, now: 0 });
  r.applyDirect('f.txt', { opId: 'a1', actor: A, baseVersion: 0, start: 0, end: 0, text: '>>>>>' }, { now: 10 });
  const into = r.propose('f.txt',
    { opId: 'a2', actor: A, baseVersion: 0, start: 7, end: 10, text: 'ZZZ' },
    { autoAcceptIfClean: true, now: 20 });
  assert.equal(into.status, 'pending');
  assert.equal(r.snapshot('f.txt').version, 1);
  // Overlap with an intervening replace: not clean, stays pending
  // for the author/reviewer rather than auto-accepting or vanishing.
  const r2 = roomWith('0123456789');
  r2.applyDirect('f.txt',
    { opId: 'x1', actor: A, baseVersion: 0, start: 0, end: 5, text: 'XXXXX' }, { now: 0 });
  const overlap = r2.propose('f.txt',
    { opId: 'x2', actor: B, baseVersion: 0, start: 2, end: 4, text: 'yy' },
    { autoAcceptIfClean: true, now: 10 });
  assert.equal(overlap.status, 'pending');
  assert.equal(r2.snapshot('f.txt').version, 1);
  // Clean stale-base proposal still auto-accepts (rebased clear of lease).
  const clean = r.propose('f.txt',
    { opId: 'a4', actor: A, baseVersion: 0, start: 0, end: 2, text: 'ab' },
    { autoAcceptIfClean: true, now: 20 });
  assert.equal(clean.status, 'accepted');
  assert.equal(r.snapshot('f.txt').text, '>>>>>ab23456789');
});

test('own-lease grow on edit inside it; duplicate retry does not double-shift', () => {
  const r = roomWith('hello world\n');
  const claim = r.claimIntent(
    { path: 'f.txt', actor: A, intent: 'greeting', range: { start: 0, end: 5 }, now: 0 });
  const op = { opId: 'a1', actor: A, baseVersion: 0, start: 0, end: 5,
               text: 'goodbye cruel', leaseId: claim.lease.leaseId, epoch: claim.lease.epoch };
  assert.equal(r.applyDirect('f.txt', op, { now: 10 }).duplicate, false);
  assert.deepEqual(leaseOf(r, A, 20).range, { start: 0, end: 13 });
  assert.equal(r.applyDirect('f.txt', op, { now: 20 }).duplicate, true);
  assert.deepEqual(leaseOf(r, A, 30).range, { start: 0, end: 13 });
  assert.equal(r.snapshot('f.txt').version, 1);
});

test('duplicate retry is not fenced by a newer lease and trays nothing', () => {
  const r = roomWith('hello world\n');
  const c1 = r.claimIntent(
    { path: 'f.txt', actor: A, range: { start: 0, end: 5 }, ttlMs: 1000, now: 0 });
  const op = { opId: 'a1', actor: A, baseVersion: 0, start: 0, end: 5, text: 'hey',
               leaseId: c1.lease.leaseId, epoch: c1.lease.epoch };
  r.applyDirect('f.txt', op, { now: 10 });
  // Lease expires, B takes the (shifted) range; A's at-least-once
  // retry of the already-landed op must return duplicate, not tray.
  r.claimIntent({ path: 'f.txt', actor: B, range: { start: 0, end: 3 }, ttlMs: 5000, now: 2000 });
  assert.equal(r.applyDirect('f.txt', op, { now: 2100 }).duplicate, true);
  assert.equal(r.listProposals('f.txt').length, 0);
  assert.equal(r.snapshot('f.txt').version, 1);
  assert.deepEqual(leaseOf(r, B, 2100).range, { start: 0, end: 3 });
});

test('partial overlap shrinks lease to surviving text (accept override)', () => {
  const r = roomWith();
  const events = []; r.subscribe(e => events.push(e));
  r.claimIntent({ path: 'f.txt', actor: B, intent: 'mid', range: { start: 5, end: 15 }, now: 0 });
  const p = r.propose('f.txt',
    { opId: 'a1', actor: A, baseVersion: 0, start: 0, end: 8, text: 'X' }, { now: 10 });
  assert.equal(r.accept(p.proposalId, A, { now: 20 }).status, 'accepted');
  const lease = leaseOf(r, B, 30);
  assert.deepEqual(lease.range, { start: 1, end: 8 });
  assert.equal(r.snapshot('f.txt').text.slice(1, 8), '89ABCDE'); // original 8-15
  assert.ok(events.some(e => e.kind === 'collab.lease' && e.shiftedBy === 'a1'));
});

test('swallowed lease is dropped with a lease-released event', () => {
  const r = roomWith();
  const events = []; r.subscribe(e => events.push(e));
  r.claimIntent({ path: 'f.txt', actor: B, intent: 'mid', range: { start: 5, end: 10 }, now: 0 });
  const p = r.propose('f.txt',
    { opId: 'a1', actor: A, baseVersion: 0, start: 0, end: 20, text: 'x' }, { now: 10 });
  r.accept(p.proposalId, A, { now: 20 });
  assert.equal(leaseOf(r, B, 30), null);
  const ev = events.find(e => e.kind === 'collab.lease-released' && e.shiftedBy === 'a1');
  assert.ok(ev); assert.equal(ev.lease.dropped, true); assert.equal(ev.actor, B);
});

test('whole-file lease untouched by sequenced ops', () => {
  const r = roomWith();
  r.claimIntent({ path: 'f.txt', actor: B, intent: 'all', range: null, now: 0 });
  const p = r.propose('f.txt',
    { opId: 'a1', actor: A, baseVersion: 0, start: 0, end: 0, text: '>>' }, { now: 10 });
  r.accept(p.proposalId, A, { now: 20 });
  const lease = leaseOf(r, B, 30);
  assert.ok(lease); assert.equal(lease.range, null);
});

test('accept shifts leases and presence together (presence-refresh preserved)', () => {
  const r = roomWith();
  r.claimIntent({ path: 'f.txt', actor: B, intent: 'letters', range: { start: 10, end: 15 }, now: 0 });
  r.heartbeat(B, { path: 'f.txt', status: 'editing', intent: 'letters',
                   range: { start: 10, end: 15 }, rangeVersion: 0, now: 0 });
  const p = r.propose('f.txt',
    { opId: 'a1', actor: A, baseVersion: 0, start: 0, end: 0, text: '>>>>>' }, { now: 10 });
  r.accept(p.proposalId, A, { now: 1000 });
  assert.deepEqual(leaseOf(r, B, 1000).range, { start: 15, end: 20 });
  const presence = r.state(1000).presence.find(e => e.actor === B);
  assert.deepEqual(presence.range, { start: 15, end: 20 });
  assert.equal(presence.rangeVersion, 1);
  assert.equal(presence.rangeStale, false);
});

// Fence winner naming on rebased coordinates: A's stale lease (epoch 1)
// expired, a prefix landed (v1), then B leased the rebased target
// (12-15, epoch 2) and D leased the raw target (7-10, epoch 3). A
// stale v0 write on 7-10 presenting epoch 1 must name B, not D.
const fenceSetup = () => {
  const r = roomWith();
  const c1 = r.claimIntent(
    { path: 'f.txt', actor: A, range: { start: 0, end: 5 }, ttlMs: 1000, now: 0 });
  r.applyDirect('f.txt',
    { opId: 'c1', actor: C, baseVersion: 0, start: 0, end: 0, text: '>>>>>' }, { now: 2000 });
  const b = r.claimIntent(
    { path: 'f.txt', actor: B, range: { start: 12, end: 15 }, ttlMs: 5000, now: 2000 });
  const d = r.claimIntent(
    { path: 'f.txt', actor: D, range: { start: 7, end: 10 }, ttlMs: 5000, now: 2000 });
  return { r, c1, b, d };
};

test('applyDirect fence check rebases first: winner is the rebased-range holder', () => {
  const { r, c1, b, d } = fenceSetup();
  assert.equal(b.lease.epoch, 2); assert.equal(d.lease.epoch, 3);
  let err;
  try {
    r.applyDirect('f.txt',
      { opId: 'a-stale', actor: A, baseVersion: 0, start: 7, end: 10, text: 'ZZZ',
        leaseId: c1.lease.leaseId, epoch: c1.lease.epoch }, { now: 2100 });
  } catch (e) { err = e; }
  assert.ok(err instanceof ConflictError);
  assert.equal(err.detail.reason, 'epoch-mismatch');
  assert.equal(err.detail.trayed, true);
  assert.equal(err.detail.winningHolder, B); // rebased 12-15, not raw 7-10 (D)
  assert.equal(err.detail.winningEpoch, 2);
  assert.equal(r.snapshot('f.txt').version, 1); // doc untouched, work trayed
  assert.equal(r.listProposals('f.txt').length, 1);
});

test('accept fence check rebases first: winner is the rebased-range holder', () => {
  const { r, c1 } = fenceSetup();
  const p = r.propose('f.txt',
    { opId: 'a-prop', actor: A, baseVersion: 0, start: 7, end: 10, text: 'ZZZ',
      leaseId: c1.lease.leaseId, epoch: c1.lease.epoch }, { now: 2050 });
  let err;
  try { r.accept(p.proposalId, A, { now: 2100 }); } catch (e) { err = e; }
  assert.ok(err instanceof ConflictError);
  assert.equal(err.detail.reason, 'epoch-mismatch');
  assert.equal(err.detail.winningHolder, B);
  assert.equal(err.detail.winningEpoch, 2);
  const got = r.listProposals('f.txt').find(x => x.proposalId === p.proposalId);
  assert.equal(got.status, 'conflicted');
  assert.equal(got.conflict.winningHolder, B);
});

test('fenced write that also overlaps an intervening op still trays intact', () => {
  const r = roomWith('0123456789');
  const c1 = r.claimIntent(
    { path: 'f.txt', actor: A, range: { start: 0, end: 5 }, ttlMs: 1000, now: 0 });
  // Intervening replace overlaps A's stale op; B then takes the range.
  r.applyDirect('f.txt',
    { opId: 'c1', actor: C, baseVersion: 0, start: 0, end: 5, text: 'XXXXX' }, { now: 2000 });
  r.claimIntent({ path: 'f.txt', actor: B, range: { start: 0, end: 5 }, ttlMs: 5000, now: 2000 });
  let err;
  try {
    r.applyDirect('f.txt',
      { opId: 'a-stale', actor: A, baseVersion: 0, start: 2, end: 4, text: 'yy',
        leaseId: c1.lease.leaseId, epoch: c1.lease.epoch }, { now: 2100 });
  } catch (e) { err = e; }
  assert.ok(err instanceof ConflictError);
  assert.equal(err.detail.reason, 'epoch-mismatch');
  assert.equal(err.detail.trayed, true);
  assert.equal(r.listProposals('f.txt').length, 1);
  // Same overlap without a presented lease: plain overlap conflict, no tray.
  assert.throws(() => r.applyDirect('f.txt',
    { opId: 'a-plain', actor: A, baseVersion: 0, start: 2, end: 4, text: 'yy' }, { now: 2100 }),
    e => e instanceof ConflictError && e.detail?.conflictsWith === 'c1');
  assert.equal(r.listProposals('f.txt').length, 1);
});
