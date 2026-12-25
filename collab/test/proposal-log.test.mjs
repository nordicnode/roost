import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CollabRoom, ConflictError } from '../src/index.mjs';

const A = 'agent-a', B = 'agent-b';
const roomWith = (text = 'hello world\n') => {
  const room = new CollabRoom('test');
  room.openDoc('f.txt', text);
  return room;
};
const op = (opId, actor, start, end, text, baseVersion = 0) =>
  ({ opId, actor, baseVersion, start, end, text });

// Make a conflicted proposal: A lands first, B's overlapping accept conflicts.
const conflicted = (room) => {
  room.propose('f.txt', op('a1', A, 0, 5, 'hey'), { autoAcceptIfClean: true });
  const p = room.propose('f.txt', op('b1', B, 0, 5, 'yo'), { rationale: 'B wants yo' });
  assert.throws(() => room.accept(p.proposalId, A), ConflictError);
  return room.listProposals().find(x => x.proposalId === p.proposalId);
};

test('rebase validates the fresh proposal before marking the old superseded', () => {
  const room = roomWith();
  const p = conflicted(room);
  const events = [];
  room.subscribe(e => events.push(e));
  // Invalid fresh op (end < start): must throw and leave the old proposal untouched.
  assert.throws(() => room.rebase(p.proposalId, op('b2', B, 5, 2, 'x')), TypeError);
  const old = room.listProposals().find(x => x.proposalId === p.proposalId);
  assert.equal(old.status, 'conflicted');
  assert.equal(old.decidedAt, null);
  assert.equal(room.listProposals().length, 2); // no half-created fresh proposal
  assert.equal(events.filter(e => e.kind === 'collab.proposal-decided').length, 0);
});

test('rebase: fresh carries supersedes in return + event; old gets a superseded decided event', () => {
  const room = roomWith();
  const p = conflicted(room);
  const events = [];
  room.subscribe(e => events.push(e));
  const fresh = room.rebase(p.proposalId, op('b2', B, 0, 3, 'yo', 1), { now: 5000 });
  assert.equal(fresh.supersedes, p.proposalId);
  const freshEvent = events.find(e => e.kind === 'collab.proposal');
  assert.equal(freshEvent.proposal.supersedes, p.proposalId);
  const decided = events.filter(e => e.kind === 'collab.proposal-decided');
  assert.equal(decided.length, 1);
  assert.equal(decided[0].proposal.proposalId, p.proposalId);
  assert.equal(decided[0].proposal.status, 'superseded');
  assert.equal(decided[0].proposal.decidedAt, 5000);
  // Stored fresh proposal also carries supersedes (not just the return value).
  assert.equal(room.listProposals().find(x => x.proposalId === fresh.proposalId).supersedes, p.proposalId);
});

test('proposals carry a monotonic seq; decisions carry decidedAt + decidedSeq', () => {
  const room = roomWith();
  const p1 = room.propose('f.txt', op('a1', A, 0, 5, 'hey'), { now: 1000 });
  const p2 = room.propose('f.txt', op('b1', B, 6, 11, 'there'), { now: 1100 });
  assert.ok(Number.isInteger(p1.seq) && Number.isInteger(p2.seq));
  assert.ok(p2.seq > p1.seq);
  assert.equal(p1.decidedAt, null);
  const accepted = room.accept(p1.proposalId, B, { now: 2000 });
  assert.equal(accepted.decidedAt, 2000);
  assert.equal(accepted.decidedBy, B);
  assert.ok(accepted.decidedSeq > p2.seq);
  const rejected = room.reject(p2.proposalId, A, 'no', { now: 2100 });
  assert.equal(rejected.decidedAt, 2100);
  assert.ok(rejected.decidedSeq > accepted.decidedSeq);
});

test('reject keeps the author rationale separate from the decision reason', () => {
  const room = roomWith();
  const p = room.propose('f.txt', op('a1', A, 0, 5, 'hey'), { rationale: 'friendlier greeting' });
  const r = room.reject(p.proposalId, B, 'keep it formal');
  assert.equal(r.status, 'rejected');
  assert.equal(r.rationale, 'friendlier greeting');
  assert.equal(r.decisionReason, 'keep it formal');
});

test('conflicted proposals can be rejected or expired; decided ones cannot be re-decided', () => {
  const room = roomWith();
  const p = conflicted(room);
  const r = room.reject(p.proposalId, A, 'stale base, drop it', { now: 3000 });
  assert.equal(r.status, 'rejected');
  assert.equal(r.rationale, 'B wants yo');
  assert.equal(r.decisionReason, 'stale base, drop it');
  assert.throws(() => room.expire(p.proposalId, A), /rejected/);

  const room2 = roomWith();
  const p2 = conflicted(room2);
  const events = [];
  room2.subscribe(e => events.push(e));
  const x = room2.expire(p2.proposalId, A, 'aged out', { now: 4000 });
  assert.equal(x.status, 'expired');
  assert.equal(x.decidedAt, 4000);
  assert.equal(x.decisionReason, 'aged out');
  assert.equal(events.filter(e => e.kind === 'collab.proposal-decided').length, 1);
  assert.throws(() => room2.reject(p2.proposalId, A), /expired/);

  // Pending proposals can expire too.
  const p3 = room2.propose('f.txt', op('c1', A, 0, 3, 'hey', 1));
  assert.equal(room2.expire(p3.proposalId, A).status, 'expired');
});

test('state() keeps decided proposals, not just pending/conflicted', () => {
  const room = roomWith();
  const p1 = room.propose('f.txt', op('a1', A, 0, 5, 'hey'), { autoAcceptIfClean: true });
  const p2 = room.propose('f.txt', op('b1', B, 6, 11, 'there', 1));
  room.reject(p2.proposalId, A, 'no');
  const p3 = room.propose('f.txt', op('c1', B, 0, 3, 'yo', 1));
  const fresh = room.rebase(p3.proposalId, op('c2', B, 0, 3, 'yo!', 1));
  const statuses = Object.fromEntries(room.state().proposals.map(p => [p.proposalId, p.status]));
  assert.equal(statuses[p1.proposalId], 'accepted');
  assert.equal(statuses[p2.proposalId], 'rejected');
  assert.equal(statuses[p3.proposalId], 'superseded');
  assert.equal(statuses[fresh.proposalId], 'pending');
});
