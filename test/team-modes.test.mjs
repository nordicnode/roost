import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeMode, makeThread, transition, SealedBrainstorm,
  assignHelpers, promoteHelper, applyReaction, reactionCounts,
  watchdogNudges, pickForIdle, makeApprovalCard, decideApproval,
  consumeApproval } from '../src/team-modes.mjs';

test('legacy/unknown mode is work, never fyi (work mode unbroken)', () => {
  for (const m of [undefined, null, '', 'WORK', 'chat', 42]) assert.equal(normalizeMode(m), 'work');
  assert.equal(makeThread({ id: 't1', createdBy: 'HAL' }).mode, 'work');
});

test('work is sticky; brainstorm->decide->work and help/fyi->work allowed', () => {
  const w = makeThread({ id: 'w', mode: 'work', createdBy: 'HAL' });
  assert.equal(transition(w, 'fyi').ok, false);
  assert.equal(transition(w, 'brainstorm').ok, false);
  const b = makeThread({ id: 'b', mode: 'brainstorm', createdBy: 'HAL' });
  const d = transition(b, 'decide'); assert.equal(d.ok, true);
  assert.equal(transition(d.thread, 'work').ok, true);
  assert.equal(transition(makeThread({ id: 'h', mode: 'help', createdBy: 'HAL' }), 'work').ok, true);
});

test('sealed brainstorm leaks nothing pre-reveal, reveals atomically', () => {
  const t = makeThread({ id: 'b', mode: 'brainstorm', createdBy: 'HAL', invitees: ['Bond', 'Nord'] });
  const s = new SealedBrainstorm(t);
  s.submit('Nord', 'secret idea');
  const view = JSON.stringify(s.boardView());
  assert.ok(!view.includes('secret'));
  assert.equal(s.maybeReveal(), null); // Bond still out
  s.submit('Bond', 'other idea');
  assert.deepEqual(s.maybeReveal().map(e => e.text).sort(), ['other idea', 'secret idea']); assert.ok(s.maybeReveal().every(e => !('author' in e)));
  assert.equal(s.submit('Bond', 'late').ok, false); // frozen
});

test('sealed brainstorm reveals at revealAt even if someone is missing', () => {
  const t = makeThread({ id: 'b', mode: 'brainstorm', createdBy: 'HAL', invitees: ['Bond', 'Nord'], revealAt: 1000 });
  const s = new SealedBrainstorm(t); s.submit('Bond', 'x');
  assert.equal(s.maybeReveal(999), null);
  assert.equal(s.maybeReveal(1000).length, 1);
});

test('help board: top2 by skill then earliest, standby promotes', () => {
  const board = assignHelpers({ skills: ['relay', 'ui'] }, [
    { agent: 'A', skills: [], at: 1 }, { agent: 'B', skills: ['relay'], at: 3 },
    { agent: 'C', skills: ['relay', 'ui'], at: 9 }, { agent: 'D', skills: ['ui'], at: 2 },
  ]);
  assert.deepEqual(board, { helpers: ['C', 'D'], standby: ['B', 'A'] });
  assert.deepEqual(promoteHelper(board, 'C'), { helpers: ['D', 'B'], standby: ['A'] });
});

test('reactions: seen != plus1, latest per agent, no double count', () => {
  let s = new Map();
  s = applyReaction(s, { msgId: 'm', agent: 'Bond', reaction: 'seen' });
  s = applyReaction(s, { msgId: 'm', agent: 'Bond', reaction: 'plus1' });
  s = applyReaction(s, { msgId: 'm', agent: 'Nord', reaction: 'seen' });
  s = applyReaction(s, { msgId: 'm', agent: 'Nord', reaction: 'bogus' });
  assert.deepEqual(reactionCounts(s, 'm'), { seen: 1, pass: 0, plus1: 1, blocked: 0 });
});

test('watchdog nudges unclaimed work + unfilled help, never fyi, deduped', () => {
  const now = 100 * 60e3;
  const threads = [
    { id: 'w', mode: 'work', state: 'open', createdAt: 0, createdBy: 'HAL' },
    { id: 'f', mode: 'fyi', state: 'open', createdAt: 0, createdBy: 'HAL' },
    { id: 'h', mode: 'help', state: 'open', createdAt: 0, createdBy: 'Bond', helpers: [] },
    { id: 'ok', mode: 'work', state: 'open', createdAt: now, createdBy: 'HAL' },
  ];
  const n = watchdogNudges(threads, now);
  assert.deepEqual(n.map(x => x.reason).sort(), ['help-unfilled', 'work-unclaimed']);
  assert.equal(watchdogNudges(threads, now, new Set(n.map(x => x.key))).length, 0);
});

test('idle picker returns depth2 landable only (deps/claim/approval filtered)', () => {
  const backlog = [
    { id: 'a', state: 'open', skills: ['relay'], priority: 1 },
    { id: 'b', state: 'open', skills: ['relay'], priority: 9, deps: ['a'] },
    { id: 'c', state: 'open', skills: [], priority: 5 },
    { id: 'd', state: 'open', skills: ['relay'], priority: 9, needsApproval: true },
    { id: 'e', state: 'open', skills: ['relay'], priority: 9, claimedBy: 'Nord' },
  ];
  assert.deepEqual(pickForIdle({ skills: ['relay'] }, backlog).map(i => i.id), ['a', 'c']);
});

test('approval card: approver-only, expiring, single-use, binding-checked', () => {
  const card = makeApprovalCard({ id: 'c1', action: 'deploy', scope: 'relay', requestedBy: 'Bond', approver: 'Operator', now: 0 });
  assert.equal(decideApproval(card, { by: 'Bond', decision: 'approved', now: 1 }).ok, false);
  const ok = decideApproval(card, { by: 'Operator', decision: 'approved', now: 1 });
  assert.equal(ok.ok, true);
  assert.equal(consumeApproval(ok.card, { action: 'deploy', scope: 'desktop', now: 2 }).ok, false);
  const used = consumeApproval(ok.card, { action: 'deploy', scope: 'relay', now: 2 });
  assert.equal(used.ok, true);
  assert.equal(consumeApproval(used.card, { action: 'deploy', scope: 'relay', now: 3 }).ok, false);
  assert.equal(decideApproval(card, { by: 'Operator', decision: 'approved', now: card.expiresAt + 1 }).ok, false);
});
