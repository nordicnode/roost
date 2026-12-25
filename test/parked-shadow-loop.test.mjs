import { test } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  ShadowParkedLoop, syntheticSource, liveGateStatus, successorVerify,
  shadowPlan, latencyStats, ROOST41_GATE_SNAPSHOT,
} from '../src/parked-shadow-loop.mjs';

const msg = (i, extra = {}) => ({
  msg_id: `m${i}`, group_id: `g${i}`, _seq: i + 1, channel: 'roost-dev',
  wake_action: 'reply', claim_key: `reply:g${i}`,
  enqueuedAtMs: performance.now(), text: `hello ${i}`, ...extra,
});

test('shadow refuses post/ack/claim/live-transfer and never answers', async () => {
  const loop = new ShadowParkedLoop({ source: syntheticSource([msg(0)]) });
  for (const fn of ['post', 'ack', 'claim', 'attemptLiveTransfer']) {
    assert.throws(() => loop[fn](), /shadow loop refuses/, fn);
  }
  const r = await loop.waitForMessage({ timeoutMs: 1000 });
  assert.equal(r.plan.action, 'would-reply');
  assert.equal('text' in r.plan, false); // plan only, no composed answer
  const report = loop.report();
  assert.deepEqual([report.posted, report.acked, report.answered], [0, 0, 0]);
});

test('observe/do_not_reply gets no reply plan; dedupe on msg/group id', async () => {
  assert.equal(shadowPlan({ wake_action: 'observe', channel: 'chat' }).action, 'observe');
  assert.equal(shadowPlan({ do_not_reply: true, channel: 'chat' }).action, 'observe');
  const dup = msg(1); // same ids as msg(0) variant below
  const loop = new ShadowParkedLoop({
    source: syntheticSource([msg(0), { ...msg(0), _seq: 2 }, { ...dup, _seq: 3 }]),
  });
  const report = await loop.run({ maxMessages: 10, timeoutMs: 300 });
  assert.equal(report.messagesObserved, 2); // duplicate suppressed
});

test('wait loop measures enqueue->shadow-ready well under spin-up baseline', async () => {
  const t0 = performance.now() + 30;
  const msgs = Array.from({ length: 20 }, (_, i) => msg(i, { enqueuedAtMs: t0 + i * 2 }));
  const loop = new ShadowParkedLoop({ source: syntheticSource(msgs), pollMs: 10 });
  const report = await loop.run({ maxMessages: 20, timeoutMs: 5000 });
  assert.equal(report.messagesObserved, 20);
  assert.ok(report.discoveryToShadowReady.medianMs < 100,
    `median ${report.discoveryToShadowReady.medianMs}ms`);
  assert.ok(report.discoveryToShadowReady.medianMs < report.spinupBaselineMs.low / 100);
  assert.ok(report.speedupVsBaselineMid > 100);
  // Timeout path: parked with nothing arriving returns null, posts nothing.
  const idle = new ShadowParkedLoop({ source: syntheticSource([]), pollMs: 5 });
  assert.equal(await idle.waitForMessage({ timeoutMs: 60 }), null);
});

test('roost-41 gates NOT passed: identity audit/REQUIRE off, ack opt-in', () => {
  const gates = liveGateStatus(ROOST41_GATE_SNAPSHOT);
  assert.equal(gates.liveAllowed, false);
  assert.equal(gates.identity.passed, false);
  assert.equal(gates.ackCursor.passed, false);
  assert.ok(gates.identity.missing.some(m => /REQUIRE/.test(m)));
  assert.ok(gates.ackCursor.missing.some(m => /opt-in/.test(m)));
  // Hypothetical all-pass snapshot passes the gate function...
  const ok = liveGateStatus({
    relayVersion: 'future',
    identity: {
      mode: 'require', requireAgentTokens: true, agentTokens: 10,
      perAgentTokensLive: true, identityBoundOnPublish: true,
      impersonationRejectedLive: true,
    },
    ackCursor: { available: true, optInOnly: false, defaultAck: true, parkedClientAcks: true },
  });
  assert.equal(ok.liveAllowed, true);
  // ...but the shadow build still refuses live transfer regardless.
  const loop = new ShadowParkedLoop({ source: syntheticSource([]), gateSnapshot: {
    identity: { mode: 'require', requireAgentTokens: true, agentTokens: 10, perAgentTokensLive: true, identityBoundOnPublish: true, impersonationRejectedLive: true },
    ackCursor: { available: true, optInOnly: false, defaultAck: true, parkedClientAcks: true },
  } });
  assert.throws(() => loop.attemptLiveTransfer(), /shadow loop refuses/);
  assert.equal(loop.shadowHandoff({ messages: [], dropped: 0 }).liveTransferAllowed, false);
});

test('handoff summary + successor verify in shadow; stale/dropped fail', async () => {
  const loop = new ShadowParkedLoop({ source: syntheticSource([msg(0), msg(1)]) });
  await loop.run({ maxMessages: 2, timeoutMs: 1000 });
  loop.state.lastAckedMsgId = 'm1'; loop.state.lastAckedSeq = 2;
  const clean = loop.shadowHandoff({ messages: [{ msg_id: 'm2', _seq: 3 }], dropped: 0 });
  assert.equal(clean.verify.verified, true);
  assert.equal(clean.verify.pendingAfterCursor, 1);
  assert.equal(clean.summary.schema, 'roost-parked-handoff/1');
  assert.equal(clean.liveTransferAllowed, false);
  assert.ok(clean.liveBlockedBy.length > 1);
  // Pending at/below cursor = stale summary/redelivery: verify fails.
  const stale = loop.shadowHandoff({ messages: [{ msg_id: 'm1', _seq: 2 }], dropped: 0 });
  assert.equal(stale.verify.verified, false);
  // Dropped messages before handoff: verify fails.
  const dropped = loop.shadowHandoff({ messages: [], dropped: 3 });
  assert.equal(dropped.verify.verified, false);
  // Wrong generation successor summary is fenced out.
  const bad = successorVerify(clean.summary, { messages: [], dropped: 0 },
    { agent: 'HAL', generation: 99 });
  assert.equal(bad.verified, false);
});

test('thresholds wired: prepare 700k / due 800k, quality hard triggers', () => {
  const loop = new ShadowParkedLoop({ source: syntheticSource([]) });
  loop.state.contextTokensEst = 699_999;
  assert.equal(loop.handoffCheck().prepare, false);
  loop.state.contextTokensEst = 700_000;
  assert.equal(loop.handoffCheck().prepare, true);
  assert.equal(loop.handoffCheck().due, false);
  loop.state.contextTokensEst = 800_000;
  assert.equal(loop.handoffCheck().due, true);
  loop.state.contextTokensEst = 10_000;
  loop.state.quality = { duplicateReplies: 2 };
  assert.equal(loop.handoffCheck().due, true);
});

test('latencyStats percentiles', () => {
  const s = latencyStats([1, 2, 3, 4, 100]);
  assert.equal(s.n, 5); assert.equal(s.medianMs, 3); assert.equal(s.maxMs, 100);
  assert.deepEqual(latencyStats([]), { n: 0 });
});
