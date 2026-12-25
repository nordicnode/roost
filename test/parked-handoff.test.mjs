import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identityGate, handoffDue, buildSummary, validateSummary, transferAllowed } from '../src/parked-handoff.mjs';

const NOW = 1_798_200_000_000;
const base = { agent: 'HAL', generation: 3, startedAt: NOW, contextTokensEst: 0, messagesHandled: 0, inFlightReply: false, unackedHandledIds: [] };
const identityOk = { perAgentTokensLive: true, identityBoundOnPublish: true, impersonationRejected: true };

test('identity gate refuses auto-inject until binding is live', () => {
  assert.equal(identityGate({}).autoInjectAllowed, false);
  assert.equal(identityGate({ perAgentTokensLive: true }).missing.length, 2);
  assert.equal(identityGate(identityOk).autoInjectAllowed, true);
});

test('triggers: 1M window — prepare 700k, due 800k, only at safe boundary', () => {
  // 120k (old cap) is now nowhere near a trigger.
  assert.equal(handoffDue({ ...base, contextTokensEst: 120_000 }, NOW).prepare, false);
  assert.equal(handoffDue({ ...base, contextTokensEst: 699_999 }, NOW).prepare, false);
  assert.equal(handoffDue({ ...base, contextTokensEst: 700_000 }, NOW).prepare, true);
  assert.equal(handoffDue({ ...base, contextTokensEst: 700_000 }, NOW).due, false);
  assert.equal(handoffDue({ ...base, contextTokensEst: 800_000 }, NOW).due, true);
  assert.deepEqual(handoffDue({ ...base, contextTokensEst: 800_000 }, NOW).reasons, ['context>=800k']);
  assert.equal(handoffDue({ ...base, messagesHandled: 2_000 }, NOW).due, true);
  const blocked = handoffDue({ ...base, messagesHandled: 2_000, inFlightReply: true }, NOW);
  assert.equal(blocked.due, false);
  assert.equal(blocked.blockedBy, 'in-flight reply');
  assert.equal(handoffDue({ ...base, startedAt: NOW - 25 * 3600_000 }, NOW).due, true);
  assert.equal(handoffDue({ ...base, startedAt: NOW - 5 * 3600_000 }, NOW).due, false);
});

test('quality degradation triggers early at any context size', () => {
  const small = { ...base, contextTokensEst: 50_000 };
  // Soft signals: draft summary, do not hand off yet.
  const soft = handoffDue({ ...small, quality: { duplicateReplies: 1 } }, NOW);
  assert.equal(soft.prepare, true);
  assert.equal(soft.due, false);
  // Hard signals: hand off now despite tiny context.
  for (const quality of [
    { duplicateReplies: 2 },
    { addressingErrors: 3 },
    { consecutiveToolErrors: 5 },
    { compactionWarnings: 1 },
    { selfReportedDegraded: true },
    { latencyP90Ms: 90_000, latencyBaselineP90Ms: 20_000 },
  ]) {
    assert.equal(handoffDue({ ...small, quality }, NOW).due, true, JSON.stringify(quality));
  }
  // Latency ratio alone under the 30s floor does not trigger.
  assert.equal(handoffDue({ ...small, quality: { latencyP90Ms: 8_000, latencyBaselineP90Ms: 2_000 } }, NOW).due, false);
  // Hard quality still respects safe boundary.
  const blocked = handoffDue({ ...small, quality: { duplicateReplies: 2 }, unackedHandledIds: ['m9'] }, NOW);
  assert.equal(blocked.due, false);
  assert.equal(blocked.blockedBy, 'unacked handled messages');
});

test('summary is structured, capped, secret-refusing, generation-fenced', () => {
  const s = buildSummary({ ...base, lastAckedMsgId: 'm1', lastAckedSeq: 42, notes: 'x'.repeat(5000) }, NOW);
  assert.equal(s.notes.length, 2000);
  assert.equal(validateSummary(s, { agent: 'HAL', generation: 3 }).ok, true);
  assert.equal(validateSummary(s, { agent: 'HAL', generation: 2 }).ok, false);
  const poisoned = { ...s, notes: 'bearer abcdefghijklmnopqrstuvwxyz' };
  assert.equal(validateSummary(poisoned, {}).ok, false);
});

test('transfer requires identity + shadow verify + gen+1 + safe boundary', () => {
  const summary = buildSummary({ ...base, lastAckedMsgId: 'm1' }, NOW);
  const args = { oldGen: base, newGen: { generation: 4 }, summary, shadowVerified: true, identity: identityOk };
  assert.equal(transferAllowed(args).ok, true);
  assert.equal(transferAllowed({ ...args, identity: {} }).ok, false);
  assert.equal(transferAllowed({ ...args, shadowVerified: false }).ok, false);
  assert.equal(transferAllowed({ ...args, newGen: { generation: 5 } }).ok, false);
  assert.equal(transferAllowed({ ...args, oldGen: { ...base, inFlightReply: true } }).ok, false);
});
