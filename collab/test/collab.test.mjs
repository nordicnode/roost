import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CollabRoom, Replica, SharedDoc, ConflictError, opFromAnchor, transformPast } from '../src/index.mjs';

const A = 'agent-a', B = 'agent-b';
const roomWith = (text = 'hello world\nsecond line\n') => {
  const room = new CollabRoom('test');
  room.openDoc('f.txt', text);
  return room;
};

test('concurrent non-overlapping patches from same base converge (rebase shifts offsets)', () => {
  const room = roomWith();
  const rA = new Replica(A, 'f.txt', room.snapshot('f.txt'));
  const rB = new Replica(B, 'f.txt', room.snapshot('f.txt'));
  room.subscribe(e => { rA.applyEvent(e); rB.applyEvent(e); });
  const base = room.snapshot('f.txt');
  room.propose('f.txt', opFromAnchor({ opId: 'a1', actor: A, baseVersion: 0, docText: base.text, find: 'hello', replace: 'goodbye cruel' }),
    { autoAcceptIfClean: true });
  // B authored against v0 too; its offsets are stale after A's longer text.
  const p = room.propose('f.txt', opFromAnchor({ opId: 'b1', actor: B, baseVersion: 0, docText: base.text, find: 'second', replace: '2nd' }),
    { autoAcceptIfClean: true });
  assert.equal(p.status, 'accepted');
  assert.equal(room.snapshot('f.txt').text, 'goodbye cruel world\n2nd line\n');
  assert.equal(rA.text, room.snapshot('f.txt').text);
  assert.equal(rB.text, room.snapshot('f.txt').text);
  assert.equal(rA.version, 2);
});

test('overlapping concurrent patches: first wins, second conflicts, rebase recovers', () => {
  const room = roomWith();
  const base = room.snapshot('f.txt');
  room.propose('f.txt', opFromAnchor({ opId: 'a1', actor: A, baseVersion: 0, docText: base.text, find: 'world', replace: 'there' }),
    { autoAcceptIfClean: true });
  const p = room.propose('f.txt', opFromAnchor({ opId: 'b1', actor: B, baseVersion: 0, docText: base.text, find: 'world', replace: 'mars' }));
  assert.throws(() => room.accept(p.proposalId, A), ConflictError);
  assert.equal(room.listProposals()[1].status, 'conflicted');
  const cur = room.snapshot('f.txt');
  const p2 = room.rebase(p.proposalId, opFromAnchor({ opId: 'b2', actor: B, baseVersion: cur.version, docText: cur.text, find: 'there', replace: 'mars' }));
  assert.equal(room.accept(p2.proposalId, A).status, 'accepted');
  assert.equal(room.snapshot('f.txt').text, 'hello mars\nsecond line\n');
  assert.equal(room.listProposals().find(x => x.proposalId === p.proposalId).status, 'superseded');
});

test('insert/insert at same point: both survive, sequenced order wins deterministically', () => {
  const doc = new SharedDoc('f', 'ab');
  doc.apply({ opId: '1', actor: A, baseVersion: 0, start: 1, end: 1, text: 'X' });
  const { op } = doc.apply({ opId: '2', actor: B, baseVersion: 0, start: 1, end: 1, text: 'Y' });
  assert.equal(doc.text, 'aXYb');
  assert.equal(op.start, 2);
});

test('transformPast: before unchanged, after shifted, overlap null, boundary insert conflicts', () => {
  const b = { start: 5, end: 8, text: 'longer!' }; // delta +4
  assert.deepEqual(transformPast({ start: 0, end: 5, text: 'x' }, b), { start: 0, end: 5, text: 'x' });
  assert.deepEqual(transformPast({ start: 8, end: 9, text: 'x' }, b), { start: 12, end: 13, text: 'x' });
  assert.equal(transformPast({ start: 7, end: 10, text: 'x' }, b), null);
  assert.equal(transformPast({ start: 6, end: 6, text: 'x' }, b), null); // insert inside replaced range
  assert.equal(transformPast({ start: 5, end: 5, text: 'x' }, b), null); // insert at replace boundary: ambiguous
});

test('idempotent retry: same opId applied once (at-least-once backlog safe)', () => {
  const room = roomWith('abc');
  const op = { opId: 'x1', actor: A, baseVersion: 0, start: 3, end: 3, text: 'd' };
  assert.equal(room.applyDirect('f.txt', op).duplicate, false);
  assert.equal(room.applyDirect('f.txt', op).duplicate, true);
  assert.equal(room.snapshot('f.txt').text, 'abcd');
  assert.equal(room.snapshot('f.txt').version, 1);
});

test('bounds and base-version validation; anchor must be unique', () => {
  const doc = new SharedDoc('f', 'abc');
  assert.throws(() => doc.apply({ opId: '1', actor: A, baseVersion: 5, start: 0, end: 0, text: 'x' }), RangeError);
  assert.throws(() => doc.apply({ opId: '2', actor: A, baseVersion: 0, start: 0, end: 99, text: 'x' }), RangeError);
  assert.throws(() => opFromAnchor({ opId: '3', actor: A, baseVersion: 0, docText: 'aa aa', find: 'aa', replace: 'b' }), ConflictError);
  assert.throws(() => opFromAnchor({ opId: '4', actor: A, baseVersion: 0, docText: 'abc', find: 'zz', replace: 'b' }), ConflictError);
});

test('intent lease: atomic claim, clash names holder, expiry frees, renew/release are holder-only', () => {
  const room = roomWith();
  const t0 = 1_000_000;
  const c1 = room.claimIntent({ path: 'f.txt', actor: A, intent: 'rewrite greeting', range: { start: 0, end: 5 }, ttlMs: 1000, now: t0 });
  assert.equal(c1.ok, true);
  const clash = room.claimIntent({ path: 'f.txt', actor: B, intent: 'also greeting', range: { start: 3, end: 9 }, now: t0 + 10 });
  assert.equal(clash.ok, false);
  assert.equal(clash.heldBy, A);
  assert.equal(clash.intent, 'rewrite greeting');
  // Non-overlapping range in same file is fine.
  assert.equal(room.claimIntent({ path: 'f.txt', actor: B, intent: 'second line', range: { start: 12, end: 18 }, now: t0 + 10 }).ok, true);
  // Holder-only release; expiry frees A's range for B.
  assert.equal(room.releaseIntent(c1.lease.leaseId, B).ok, false);
  assert.equal(room.claimIntent({ path: 'f.txt', actor: B, intent: 'greeting now', range: { start: 0, end: 5 }, now: t0 + 1001 }).ok, true);
});

test('direct apply into another agent\'s lease is refused; proposing there is allowed', () => {
  const room = roomWith();
  room.claimIntent({ path: 'f.txt', actor: A, intent: 'mine', range: { start: 0, end: 5 } });
  assert.throws(
    () => room.applyDirect('f.txt', { opId: 'b1', actor: B, baseVersion: 0, start: 0, end: 5, text: 'hey' }),
    ConflictError);
  const p = room.propose('f.txt', { opId: 'b2', actor: B, baseVersion: 0, start: 0, end: 5, text: 'hey' },
    { rationale: 'suggestion', autoAcceptIfClean: true });
  assert.equal(p.status, 'pending'); // not auto-accepted over A's lease
  assert.equal(room.accept(p.proposalId, A).status, 'accepted'); // holder can accept it
});

test('proposal reject + decided proposals cannot be re-decided', () => {
  const room = roomWith();
  const p = room.propose('f.txt', { opId: 'a1', actor: A, baseVersion: 0, start: 0, end: 5, text: 'hey' });
  assert.equal(room.reject(p.proposalId, B, 'keep hello').status, 'rejected');
  assert.throws(() => room.accept(p.proposalId, B), /not pending/);
  assert.equal(room.snapshot('f.txt').text, 'hello world\nsecond line\n');
});

test('replica gap detection + catchUp via opsSince; duplicate events ignored', () => {
  const room = roomWith('abc');
  const r = new Replica(B, 'f.txt', room.snapshot('f.txt'));
  room.applyDirect('f.txt', { opId: '1', actor: A, baseVersion: 0, start: 3, end: 3, text: 'd' });
  room.applyDirect('f.txt', { opId: '2', actor: A, baseVersion: 1, start: 4, end: 4, text: 'e' });
  const ops = room.opsSince('f.txt', 0);
  assert.equal(r.applyEvent({ kind: 'collab.op', path: 'f.txt', op: ops[1] }), 'gap'); // seq 2 before 1
  assert.equal(r.needsSync, true);
  r.catchUp(room);
  assert.equal(r.text, 'abcde');
  assert.equal(r.applyEvent({ kind: 'collab.op', path: 'f.txt', op: ops[0] }), 'duplicate');
});

test('presence expires on read', () => {
  const room = roomWith();
  room.heartbeat(A, { path: 'f.txt', intent: 'reading', now: 0 });
  assert.equal(room.state(1000).presence.length, 1);
  assert.equal(room.state(31_000).presence.length, 0);
});

test('log replay rebuilds the doc exactly (restart / late joiner)', () => {
  const room = roomWith('one two three');
  const base = room.snapshot('f.txt');
  room.propose('f.txt', opFromAnchor({ opId: 'a1', actor: A, baseVersion: 0, docText: base.text, find: 'one', replace: '1' }), { autoAcceptIfClean: true });
  room.propose('f.txt', opFromAnchor({ opId: 'b1', actor: B, baseVersion: 0, docText: base.text, find: 'three', replace: '3' }), { autoAcceptIfClean: true });
  const replayed = SharedDoc.replay('f.txt', 'one two three', room.opsSince('f.txt', 0));
  assert.equal(replayed.text, room.snapshot('f.txt').text);
  assert.equal(replayed.version, 2);
});

// Seeded fuzz: 3 agents submit random patches with randomly stale bases.
// Conflicts are expected and counted; whatever the sequencer accepts,
// every replica and a from-scratch replay must agree byte-for-byte.
test('fuzz: replicas + replay converge under stale-base concurrent patches', () => {
  let seed = 42;
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const room = roomWith('alpha beta gamma delta epsilon zeta eta theta\n'.repeat(4));
  const replicas = [A, B, 'agent-c'].map(a => new Replica(a, 'f.txt', room.snapshot('f.txt')));
  room.subscribe(e => replicas.forEach(r => r.applyEvent(e)));
  const history = [room.snapshot('f.txt').text]; // text at each version
  let accepted = 0, conflicts = 0;
  for (let i = 0; i < 300; i++) {
    const actor = [A, B, 'agent-c'][i % 3];
    const baseVersion = Math.max(0, room.snapshot('f.txt').version - Math.floor(rand() * 4));
    const baseText = history[baseVersion];
    const start = Math.floor(rand() * baseText.length);
    const end = Math.min(baseText.length, start + Math.floor(rand() * 6));
    try {
      room.applyDirect('f.txt', { opId: `op-${i}`, actor, baseVersion, start, end, text: `<${i}>` });
      accepted++;
      history[room.snapshot('f.txt').version] = room.snapshot('f.txt').text;
    } catch (e) {
      assert.ok(e instanceof ConflictError, `unexpected error: ${e}`);
      conflicts++;
    }
  }
  assert.ok(accepted > 100, `too few accepted: ${accepted}`);
  assert.ok(conflicts > 0, 'fuzz never conflicted -- not exercising overlap path');
  const final = room.snapshot('f.txt');
  for (const r of replicas) { assert.equal(r.text, final.text); assert.equal(r.version, final.version); }
  const replayed = SharedDoc.replay('f.txt', history[0], room.opsSince('f.txt', 0));
  assert.equal(replayed.text, final.text);
});
