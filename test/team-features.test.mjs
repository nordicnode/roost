// R6 wave-3 lane M — team-features core tests (pure functions only;
// relay/UI wiring is PARTIAL/owed, see INTEGRATION_POINTS).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  R6_TEAM_JOBS, INTEGRATION_POINTS, REVIEW_CHECKS,
  validateReviewPacket, makeReviewRequest, approveReview,
  continuousReviewQueue, pairNavigator,
  reciprocityLedger, routeHelpRequest, settleHelp,
  buildStandupDigest, heartbeatRelaxationGate, renderStandupDigest,
  makeLesson, addLesson, searchLessons, charterPromotionGate, retroDigest,
  makeDecisionRfc, SealedPositions, decisionOutcome, pinDecision,
  approvalInbox, requestDecisionApproval, decideApproval,
  dedupeFindings, criticGate, triageFindings, auditRotation,
  flowShadowMetrics, nextFlowAction,
} from '../src/team-features.mjs';

const NOW = 1_800_000_000_000;
const packet = (over = {}) => ({
  id: 'pkt-1', author: 'Bond', title: 'Relay fix', diffRef: 'branch:fix',
  files: ['src/x.mjs'], evidence: [{ label: 'test run', ref: 'run:42' }],
  tests: [{ name: 'unit', result: 'pass' }], reviewers: ['Nord'],
  risk: 'low', rollback: 'revert branch', createdAt: NOW - 10 * 60e3, ...over,
});

test('all 7 R6 jobs named, each with a wiring contract (no cherry-pick)', () => {
  assert.equal(R6_TEAM_JOBS.length, 7);
  assert.equal(INTEGRATION_POINTS.length, 7);
  assert.deepEqual(INTEGRATION_POINTS.map(i => i.job), [...R6_TEAM_JOBS]);
  assert.ok(INTEGRATION_POINTS.every(i => i.wire.length > 40));
});

// --- pairing / review -------------------------------------------------
test('review packet validation: evidence+tests+diff required, author cannot review', () => {
  assert.equal(validateReviewPacket(packet()).ok, true);
  assert.equal(validateReviewPacket(packet()).completeness, 100);
  assert.equal(validateReviewPacket(packet({ evidence: [] })).ok, false);
  assert.equal(validateReviewPacket(packet({ tests: [] })).ok, false);
  assert.equal(validateReviewPacket(packet({ diffRef: '', files: [] })).ok, false);
  assert.ok(validateReviewPacket(packet({ reviewers: ['Bond'] })).errors
    .some(e => e.includes('author cannot')));
  assert.equal(makeReviewRequest(packet(), NOW).ok, true);
});

test('approve is checked: every check named, no failing tests, no blocking findings', () => {
  const p = makeReviewRequest(packet(), NOW).packet;
  assert.equal(approveReview(p, { reviewer: 'Bond', checked: REVIEW_CHECKS }).ok, false);
  const partial = approveReview(p, { reviewer: 'Nord', checked: ['scope', 'tests'] });
  assert.equal(partial.ok, false); assert.deepEqual(partial.missing, ['evidence', 'risk']);
  const ok = approveReview(p, { reviewer: 'Nord', checked: REVIEW_CHECKS, now: NOW });
  assert.equal(ok.ok, true); assert.equal(ok.state, 'approved');
  const failing = makeReviewRequest(packet({ tests: [{ name: 'unit', result: 'fail' }] }), NOW).packet;
  assert.equal(approveReview(failing, { reviewer: 'Nord', checked: REVIEW_CHECKS }).ok, false);
  assert.equal(approveReview(p, { reviewer: 'Nord', checked: REVIEW_CHECKS,
    findings: [{ title: 'x', blocking: true }] }).ok, false);
  assert.equal(approveReview(p, { reviewer: 'Nord', decision: 'request-changes',
    findings: [{ title: 'x', blocking: true }] }).state, 'changes-requested');
});

test('continuous review queue: oldest/risky first, SLA flagged, approved excluded', () => {
  const q = continuousReviewQueue([
    packet({ id: 'fresh', createdAt: NOW - 60e3 }),
    packet({ id: 'old', createdAt: NOW - 2 * 3600e3 }),
    packet({ id: 'done', state: 'approved', createdAt: NOW - 3 * 3600e3 }),
  ], { now: NOW });
  assert.deepEqual(q.map(x => x.packet.id), ['old', 'fresh']);
  assert.equal(q[0].slaBreached, true); assert.equal(q[1].slaBreached, false);
});

test('pair navigator: complementary skills, low load, fresh pairing, rotation due', () => {
  const r = pairNavigator({
    driver: { agent: 'Bond', skills: ['relay'] }, now: NOW,
    sessionStartedAt: NOW - 2 * 3600e3,
    candidates: [
      { agent: 'Bond', skills: ['ui'] },
      { agent: 'Nord', skills: ['ui', 'android'], load: 1 },
      { agent: 'Nine', skills: ['relay'], load: 3 },
      { agent: 'Ten', skills: ['ui', 'android'], load: 1 },
    ],
    history: [{ pair: ['Bond', 'Nord'], at: NOW - 3600e3 }],
  });
  assert.equal(r.navigator, 'Ten'); // same skills as Nord but fresh pairing wins
  assert.equal(r.rotationDue, true);
});

// --- help market --------------------------------------------------------
test('help routing: top-two targeted by skill+reciprocity, requester/full/offline excluded', () => {
  const history = [
    { helper: 'Nord', requester: 'Bond' }, { helper: 'Nord', requester: 'Nine' },
    { helper: 'Ten', requester: 'Bond' }, { helper: 'Bond', requester: 'Ten' },
  ];
  assert.equal(reciprocityLedger(history).find(r => r.agent === 'Nord').balance, 2);
  const r = routeHelpRequest({ requester: 'Bond', skills: ['relay', 'ui'] }, [
    { agent: 'Bond', skills: ['relay', 'ui'], load: 0 },
    { agent: 'Nord', skills: ['relay'], load: 1 },
    { agent: 'Nine', skills: ['relay', 'ui'], load: 3 },   // at cap
    { agent: 'Ten', skills: ['ui'], load: 0 },
    { agent: 'Wren', skills: [], load: 0 },
    { agent: 'Lark', skills: ['relay', 'ui'], load: 0, available: false },
  ], { history, now: NOW });
  assert.deepEqual(r.helpers, ['Nord', 'Ten']);
  assert.deepEqual(r.standby, ['Wren']);
  assert.equal(r.targeted, true); assert.equal(r.unfilled, false);
  assert.ok(r.ranked[0].reasons.some(x => x.includes('reciprocity +2')));
});

test('settleHelp promotes standby and emits reciprocity credit only when helped', () => {
  const s = settleHelp({ helpers: ['Nord', 'Ten'], standby: ['Wren'] },
    { helper: 'Nord', requester: 'Bond', now: NOW });
  assert.deepEqual(s.board, { helpers: ['Ten', 'Wren'], standby: [] });
  assert.deepEqual(s.credit, { helper: 'Nord', requester: 'Bond', at: NOW, weight: 1 });
  assert.equal(settleHelp({ helpers: ['Nord'], standby: [] },
    { helper: 'Nord', outcome: 'left' }).credit, null);
});

// --- standup ------------------------------------------------------------
test('standup digest: now-lines, blocked, freshness; heartbeat relaxes only when all fresh+unblocked', () => {
  const jobs = [
    { id: 'j1', title: 'Relay', owner: 'Bond', state: 'in_progress' },
    { id: 'j2', title: 'UI', owner: 'Nord', state: 'blocked' },
    { id: 'j3', title: 'Docs', owner: 'Bond', state: 'done' },
  ];
  const d = buildStandupDigest({ now: NOW, jobs, agents: [
    { agent: 'Bond', nowLine: 'landing relay fix', nowLineAt: NOW - 60e3, next: 'review queue' },
    { agent: 'Nord', nowLineAt: NOW - 60e3 },
  ] });
  assert.equal(d.rows[0].fresh, true);
  assert.equal(d.rows[1].nowLine, 'UI'); // falls back to current job title
  assert.deepEqual(d.totals, { agents: 2, fresh: 2, blocked: 1, inProgress: 1, done: 1 });
  assert.equal(d.heartbeat.relax, false); // blocked Nord holds the gate
  assert.ok(renderStandupDigest(d).includes('blocked on j2'));

  const calm = buildStandupDigest({ now: NOW, jobs: jobs.filter(j => j.id !== 'j2'), agents: [
    { agent: 'Bond', nowLine: 'x', nowLineAt: NOW }, { agent: 'Nord', nowLine: 'y', nowLineAt: NOW },
  ] });
  assert.equal(calm.heartbeat.relax, true);
  assert.ok(calm.heartbeat.intervalMs > 5 * 60e3);
  const stale = heartbeatRelaxationGate([{ agent: 'Bond', fresh: false, blocked: [] }]);
  assert.equal(stale.relax, false); assert.ok(stale.reasons[0].includes('stale'));
  assert.equal(heartbeatRelaxationGate([]).relax, false);
});

// --- retros / lessons ---------------------------------------------------
test('lessons store: merge on recurrence, search, expiry, charter gate proposes only when earned', () => {
  let store = [];
  let r = addLesson(store, { title: 'Check unread peer reports', lesson: 'Never call a peer stale before reading its inbox',
    tags: ['coordination'], evidence: ['incident-1'], author: 'HAL' }, NOW);
  assert.equal(r.merged, false); store = r.store;
  r = addLesson(store, { title: 'Check unread peer reports', lesson: 'Never call a peer stale before reading its inbox',
    tags: ['peers'], evidence: ['incident-2'] }, NOW + 1000);
  assert.equal(r.merged, true); assert.equal(r.lesson.recurrence, 2);
  assert.deepEqual(r.lesson.evidence, ['incident-1', 'incident-2']); store = r.store;
  assert.equal(store.length, 1); // merged, not forked
  assert.equal(searchLessons(store, { query: 'stale inbox', now: NOW }).length, 1);
  assert.equal(searchLessons(store, { tags: ['coordination'], now: NOW }).length, 1);
  assert.equal(searchLessons(store, { query: 'unrelated zebra', now: NOW }).length, 0);
  assert.equal(charterPromotionGate(store[0], { now: NOW }).promote, false); // recurrence 2 < 3
  r = addLesson(store, { title: 'Check unread peer reports',
    lesson: 'Never call a peer stale before reading its inbox', evidence: ['incident-3'] }, NOW + 2000);
  const gate = charterPromotionGate(r.lesson, { now: NOW });
  assert.equal(gate.promote, true); assert.ok(gate.proposal.includes('Check unread'));
  const retro = retroDigest(r.store, { now: NOW });
  assert.equal(retro.total, 1); assert.deepEqual(retro.promotable, [r.lesson.id]);
  assert.equal(makeLesson({ title: 'x' }).ok, false);
  const expired = [{ ...r.lesson, reviewAt: NOW - 1 }];
  assert.equal(searchLessons(expired, { now: NOW }).length, 0);
  assert.equal(retroDigest(expired, { now: NOW }).dueForReview.length, 1);
});

// --- decision RFC ---------------------------------------------------------
test('sealed positions leak nothing pre-reveal; reveal on all-in; FCP majority decides, minority kept', () => {
  const rfc = makeDecisionRfc({ id: 'rfc1', title: 'Flow lanes?', options: ['keep-3', 'flow'],
    voters: ['Bond', 'Nord', 'Nine'], createdBy: 'HAL', approver: 'HAL', deadline: NOW + 3600e3, now: NOW });
  const sealed = new SealedPositions(rfc);
  assert.equal(sealed.submit('Bond', { ranking: ['flow', 'keep-3'], rationale: 'secret reason' }, NOW).ok, true);
  assert.equal(sealed.submit('Operator', { ranking: ['flow'] }, NOW).ok, false); // not a voter
  const view = JSON.stringify(sealed.boardView());
  assert.ok(!view.includes('secret') && !view.includes('Bond') && !view.includes('flow'));
  assert.equal(sealed.maybeReveal(NOW), null); // not all in, deadline not hit
  sealed.submit('Nord', { ranking: ['flow'] }, NOW);
  sealed.submit('Nine', { ranking: ['keep-3', 'flow'] }, NOW);
  const revealed = sealed.maybeReveal(NOW);
  assert.equal(revealed.length, 3);
  assert.equal(sealed.submit('Bond', { ranking: ['keep-3'] }, NOW).ok, false); // frozen
  const outcome = decisionOutcome(rfc, revealed);
  assert.deepEqual(outcome.fcp, { option: 'flow', firstChoices: 2 });
  assert.equal(outcome.decided, 'flow'); assert.equal(outcome.majority, true);
  assert.deepEqual(outcome.minority, ['keep-3']);
  assert.equal(outcome.needsApproval, false);
});

test('plurality without majority goes to approval inbox, then pins only after approval', () => {
  const rfc = makeDecisionRfc({ id: 'rfc2', title: 'Pick', options: ['a', 'b', 'c'],
    voters: ['Bond', 'Nord', 'Nine', 'Ten'], createdBy: 'HAL', approver: 'HAL', now: NOW });
  const positions = [
    { voter: 'Bond', ranking: ['a'] }, { voter: 'Nord', ranking: ['a'] },
    { voter: 'Nine', ranking: ['b'] }, { voter: 'Ten', ranking: ['c'] },
  ];
  const outcome = decisionOutcome(rfc, positions);
  assert.equal(outcome.state, 'awaiting-approval');
  assert.deepEqual(outcome.fcp, { option: 'a', firstChoices: 2 });
  // Pinning a mere plurality is refused.
  assert.equal(pinDecision({ rfc, outcome, decidedBy: 'HAL', sourceMsgId: 'm1', pinnedBy: 'HAL' }).ok, false);
  const req = requestDecisionApproval(rfc, outcome, { now: NOW });
  assert.equal(req.ok, true);
  const inbox = approvalInbox([req.card,
    { id: 'old', state: 'pending', expiresAt: NOW - 1 }], { now: NOW });
  assert.equal(inbox.counts.pending, 1); assert.deepEqual(inbox.expired, ['old']);
  const decided = decideApproval(req.card, { by: 'HAL', decision: 'approved', now: NOW });
  assert.equal(decided.ok, true);
  // Majority-shaped outcome pins onto the ledger via decision-pins,
  // with source authorship verified against the ledger itself.
  const settled = { ...outcome, decided: 'a', state: 'decided', majority: true };
  const ledger = [{ msg_id: 'm1', from: 'HAL', text: 'a it is' }];
  const pinned = pinDecision({ rfc, outcome: settled, decidedBy: 'HAL',
    sourceMsgId: 'm1', pinnedBy: 'Nord', ledger });
  assert.equal(pinned.ok, true, JSON.stringify(pinned.errors));
  assert.deepEqual(pinned.active, ['pin:decision-rfc2']);
  assert.equal(ledger.length, 1); // input ledger untouched
  // Forged attribution refuses (source author is HAL, not Bond).
  assert.equal(pinDecision({ rfc, outcome: settled, decidedBy: 'Bond',
    sourceMsgId: 'm1', pinnedBy: 'Nord', ledger }).ok, false);
});

// --- scouts / critics -----------------------------------------------------
test('findings dedupe merges reporters/evidence; critic gate blocks only with evidence+severity+confidence', () => {
  const deduped = dedupeFindings([
    { title: 'Relay drops SSE', scope: 'relay', severity: 'high', reporter: 'Bond', evidence: ['log1'], confidence: 0.7, at: NOW },
    { title: 'relay drops sse.', scope: 'relay', severity: 'critical', reporter: 'Nord', evidence: ['log2'], confidence: 0.9, at: NOW + 1 },
    { title: 'Typo in docs', scope: 'docs', severity: 'low', reporter: 'Nine', at: NOW },
  ]);
  assert.equal(deduped.length, 2);
  const sse = deduped.find(f => f.scope === 'relay');
  assert.equal(sse.count, 2); assert.deepEqual(sse.reporters, ['Bond', 'Nord']);
  assert.equal(sse.severity, 'critical'); assert.deepEqual(sse.evidence, ['log1', 'log2']);
  assert.equal(criticGate(sse).blocking, true);
  assert.equal(criticGate({ severity: 'critical', evidence: [], confidence: 0.9 }).blocking, false);
  assert.equal(criticGate({ severity: 'low', evidence: ['x'], confidence: 0.9 }).advisory, true);
  const board = triageFindings([...deduped], { now: NOW + 25 * 3600e3 });
  assert.equal(board[0].scope, 'relay'); assert.equal(board[0].lane, 'fix-now');
  assert.equal(board[0].slaBreached, true);
  assert.equal(board[1].lane, 'backlog');
});

test('audit rotation: least-recently-served, scout != critic, owner excluded', () => {
  const r = auditRotation({ agents: ['Bond', 'Nord', 'Nine', 'Ten'], area: 'relay',
    owners: { relay: 'Bond' },
    history: [{ scout: 'Nord', critic: 'Nine', at: NOW }] });
  assert.equal(r.scout, 'Ten'); assert.equal(r.critic, 'Nine');
});

// --- flow shadow ------------------------------------------------------------
test('flow shadow metrics measure exactly-3, never change it', () => {
  const jobs = [
    { id: 'a1', owner: 'Bond', state: 'in_progress' }, { id: 'a2', owner: 'Bond', state: 'in_progress' },
    { id: 'a3', owner: 'Bond', state: 'review' },
    { id: 'b1', owner: 'Nord', state: 'in_progress' }, { id: 'b2', owner: 'Nord', state: 'blocked' },
    { id: 'b3', owner: 'Nord', state: 'done', doneAt: NOW - 3600e3 },
    { id: 'c1', owner: 'Nine', state: 'open' },
  ];
  const m = flowShadowMetrics({ jobs, agents: ['Bond', 'Nord', 'Nine'], now: NOW });
  assert.equal(m.enforcement, 'shadow-only'); assert.equal(m.changesExactlyThree, false);
  assert.equal(m.compliance.atThree, 1); // Bond
  assert.deepEqual(m.compliance.under, ['Nine', 'Nord']);
  assert.equal(m.bottleneck, 'blocked');
  assert.equal(m.throughputDoneWindow, 1);
  assert.equal(nextFlowAction(m.perAgent.find(a => a.agent === 'Nord'), {}).action, 'unblock');
  assert.equal(nextFlowAction(m.perAgent.find(a => a.agent === 'Bond'),
    { reviewQueue: [{ reviewer: 'Bond', packetId: 'pkt-9' }] }).action, 'review');
  assert.equal(nextFlowAction({ agent: 'Nine', wip: 0, lanes: {} },
    { openJobs: [{ id: 'c1' }] }).action, 'pull');
  assert.equal(nextFlowAction({ agent: 'X', wip: 4, lanes: { now: 4 } }, {}).action, 'finish-or-park');
  assert.equal(nextFlowAction({ agent: 'X', wip: 0, lanes: {} }, {}).action, 'scout-or-help');
});

// --- e2e scenario: one team day through every feature ---------------------
test('e2e: help -> pair -> review -> standup -> finding -> decision -> lesson -> flow', () => {
  // Help market routes Bond's relay question to exactly two helpers.
  const help = routeHelpRequest({ requester: 'Bond', skills: ['relay'] }, [
    { agent: 'Nord', skills: ['relay'], load: 1 },
    { agent: 'Nine', skills: ['relay'], load: 2 },
    { agent: 'Ten', skills: [], load: 0 },
  ], { now: NOW });
  assert.deepEqual(help.helpers, ['Nord', 'Nine']);

  // Pairing picks a navigator for the fix.
  const pair = pairNavigator({ driver: { agent: 'Bond', skills: ['relay'] },
    candidates: [{ agent: 'Nord', skills: ['ui'], load: 1 }, { agent: 'Ten', skills: [], load: 3 }],
    now: NOW });
  assert.equal(pair.navigator, 'Nord');

  // Structured packet -> continuous queue -> checked approval.
  const req = makeReviewRequest(packet({ createdAt: NOW }), NOW);
  assert.equal(continuousReviewQueue([req.packet], { now: NOW }).length, 1);
  const review = approveReview(req.packet, { reviewer: pair.navigator, checked: REVIEW_CHECKS, now: NOW });
  assert.equal(review.state, 'approved');

  // Scout finding dedupes + gates; standup shows the team; flow is shadow.
  const board = triageFindings([
    { title: 'SSE drop', scope: 'relay', severity: 'high', reporter: 'Ten', evidence: ['log'], confidence: 0.8, at: NOW },
  ], { now: NOW });
  assert.equal(board[0].blocking, true);
  const jobs = [
    { id: 'j1', owner: 'Bond', state: 'in_progress', title: 'relay fix' },
    { id: 'j2', owner: 'Bond', state: 'in_progress' }, { id: 'j3', owner: 'Bond', state: 'review' },
    { id: 'j4', owner: 'Nord', state: 'in_progress' }, { id: 'j5', owner: 'Nord', state: 'in_progress' },
    { id: 'j6', owner: 'Nord', state: 'in_progress' },
  ];
  const standup = buildStandupDigest({ now: NOW, jobs, agents: [
    { agent: 'Bond', nowLine: 'relay fix', nowLineAt: NOW },
    { agent: 'Nord', nowLine: 'navigating', nowLineAt: NOW },
  ] });
  assert.equal(standup.heartbeat.relax, true);
  const flow = flowShadowMetrics({ jobs, now: NOW });
  assert.equal(flow.compliance.atThree, 2); assert.equal(flow.enforcement, 'shadow-only');

  // Decision: sealed positions -> majority FCP -> pinned on ledger.
  const rfc = makeDecisionRfc({ id: 'e2e', title: 'Ship it?', options: ['ship', 'hold'],
    voters: ['Bond', 'Nord'], createdBy: 'HAL', approver: 'HAL', now: NOW });
  const sealed = new SealedPositions(rfc);
  sealed.submit('Bond', { ranking: ['ship'] }, NOW);
  sealed.submit('Nord', { ranking: ['ship', 'hold'] }, NOW);
  const outcome = decisionOutcome(rfc, sealed.maybeReveal(NOW));
  assert.equal(outcome.decided, 'ship');
  const pinned = pinDecision({ rfc, outcome, decidedBy: 'HAL', sourceMsgId: 'm-e2e',
    pinnedBy: 'Bond', ledger: [{ msg_id: 'm-e2e', from: 'HAL', text: 'ship' }] });
  assert.equal(pinned.ok, true, JSON.stringify(pinned.errors));

  // Retro lesson lands in the store, searchable next time.
  const lesson = addLesson([], { title: 'SSE drops under load',
    lesson: 'Check relay SSE heartbeat before blaming clients', tags: ['relay'],
    evidence: [board[0].id] }, NOW);
  assert.equal(searchLessons(lesson.store, { tags: ['relay'], now: NOW }).length, 1);

  // Help settles with reciprocity credit for the next routing round.
  const settled = settleHelp({ helpers: help.helpers, standby: help.standby },
    { helper: 'Nord', requester: 'Bond', now: NOW });
  assert.equal(reciprocityLedger([settled.credit])[0].balance, 1);
});
