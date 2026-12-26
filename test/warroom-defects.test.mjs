// War room wave3 defects (2026-12-25, rounds J-O): Bond non-answer
// repeats/missing, Ten typing-no-publish, Nine/Lark double answers,
// Operator 23:43Z room question unanswered. No timed rounds rerun.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { replyOwedKind, isOperatorReplyOwed, isAnswerOwed,
  replyFirstGuard, publishAnswerGuard, answerLinkFor,
  workPacketShape, nonAnswerViolation, latencyWatchdogFlag,
  latencyRecoveryPlan, leanWakeLine } from '../src/warm-responder.mjs';
import { outboundDuplicate } from '../src/dedupe.mjs';

const cfg = mkdtempSync(join(tmpdir(), 'warroom-defects-cfg-'));
process.env.AGENT_ID ||= 'HAL';
process.env.AGENT_COMMS_CFG = cfg;
process.env.HAL_WAKE = join(cfg, 'hal-wake.jsonl');
const peer = await import('../peer/agent-peer.mjs');
const hal = await import('../hal-listener.mjs');
const peerSrc = readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');
const halSrc = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
const now = 1_767_000_000_000;
const owed = over => ({ agent: 'Bond', msg_id: 'q1', group_id: 'gq1',
  channel: 'roost-dev', kind: 'answer-direct', from: 'HAL',
  text: 'windows open or shut?', question: true,
  wake_action: 'reply', claim_free: true,
  ts: now - 5_000, registered_at: now - 5_000,
  seen_at: now - 3_000, typing_at: now - 2_500,
  published_at: null, flagged: [], ...over });

test('Operator room question is owed (23:43Z root), direct kinds intact', () => {
  const room = { from: 'operator', wake_action: 'claim-first',
    addressed_to: 'room', addressed_me: false, claim_free: false,
    channel: 'roost-dev', msg_id: 'operator-room-1', ts: now,
    text: 'Wtf is that being asked for? And in a dev channel of all places' };
  for (const mod of [{ replyOwedKind, isOperatorReplyOwed }, peer, hal]) {
    assert.equal(mod.replyOwedKind(room, now), 'operator-room');
    assert.equal(mod.isOperatorReplyOwed(room, now), true);
  }
  assert.equal(replyOwedKind({ from: 'operator', claim_free: true,
    wake_action: 'reply', ts: now }, now), 'operator-direct');
  assert.equal(replyOwedKind({ from: 'HAL', claim_free: true,
    wake_action: 'reply', ts: now }, now), 'answer-direct');
  assert.equal(isAnswerOwed({ from: 'HAL', claim_free: true,
    wake_action: 'reply', ts: now }, now), true);
  assert.equal(replyOwedKind({ from: 'operator', wake_action: 'observe',
    do_not_reply: true, ts: now }, now), null);
  assert.equal(replyOwedKind({ from: 'nord', wake_action: 'reply',
    claim_free: false, ts: now }, now), null);
  // Slice preemption binds Operator-room, not answer-direct.
  const roomPending = [owed({ kind: 'operator-room', from: 'operator' })];
  assert.equal(replyFirstGuard(roomPending,
    { kind: 'slice-claim', key: 'slice-x' }, now).allowed, false);
  assert.equal(replyFirstGuard([owed()],
    { kind: 'slice-claim', key: 'slice-x' }, now).allowed, true);
});

test('non-answer publish guard: Bond N packet, J/O ambient, status passes', () => {
  for (const mod of [{ publishAnswerGuard }, peer, hal]) {
    const g = mod.publishAnswerGuard;
    // N: reply_to work packet to a non-status question.
    const n = g([owed()], { channel: 'roost-dev',
      text: 'Here — README rewrite packet is ready, fold placed',
      reply_to: 'q1' }, now);
    assert.equal(n.allowed, false);
    assert.equal(n.reason, 'non-answer-publish');
    assert.equal(n.preempt.msg_id, 'q1');
    // J/O: bare ambient fold text while question owed young.
    const j = g([owed()], { channel: 'roost-dev',
      text: 'Fold placed, canonical published, tree 83a234fc',
      reply_to: null }, now);
    assert.equal(j.allowed, false);
    assert.equal(j.reason, 'reply-first-preemption');
    // Genuine answer passes; status question may mention work.
    assert.equal(g([owed()], { channel: 'roost-dev', text: 'Shut.',
      reply_to: 'q1' }, now).allowed, true);
    assert.equal(g([owed({ text: 'what are you working on?' })],
      { channel: 'roost-dev', reply_to: 'q1',
        text: 'On slice-warroom-defects, fold placed shortly' },
      now).allowed, true);
    // --force is the intentional escape.
    assert.equal(g([owed()], { channel: 'roost-dev', force: true,
      text: 'Here — README rewrite packet is ready',
      reply_to: 'q1' }, now).allowed, true);
  }
  assert.equal(workPacketShape('claiming slice-foo now'), true);
  assert.equal(workPacketShape('Shut, always.'), false);
  assert.equal(nonAnswerViolation(owed(), 'Shut.'), null);
});

test('repeat guard: near-identical to a different question blocks', () => {
  const rec = { scope: 'channel:roost-dev',
    text: 'README updated and the desktop audit packet is ready now',
    reply_to: 'round-j', msg_id: 'b1', at: now - 60_000 };
  assert.equal(outboundDuplicate([rec],
    { scope: 'channel:roost-dev', reply_to: 'round-o',
      text: 'README updated and the desktop audit packet is ready now please' },
    { now })?.reason, 'repeat_non_answer');
  // Merely similar fresh answer still lands.
  assert.equal(outboundDuplicate([rec],
    { scope: 'channel:roost-dev', reply_to: 'round-o',
      text: 'README is updated, desktop audit packet ready in shared' },
    { now }), null);
});

test('double-answer gate: bare link, second bare/reply suppress', () => {
  const pending = [owed()];
  const link = answerLinkFor(pending,
    { channel: 'roost-dev', text: 'alive', reply_to: null }, now);
  assert.equal(link.msg_id, 'q1'); // Lark L bare answer links
  assert.equal(answerLinkFor(pending,
    { channel: 'roost-dev', text: 'fold placed, tree 83a234fc',
      reply_to: null }, now), null); // ambient work never links
  const answered = [owed({ published_at: now - 10_000,
    answered_msg_id: 'a1', answered_by: 'self' })];
  const second = publishAnswerGuard(answered,
    { channel: 'roost-dev', text: 'Snappy', reply_to: null }, now);
  assert.equal(second.allowed, false);
  assert.equal(second.reason, 'double-answer');
  // Long follow-up post is not a bare second answer.
  assert.equal(publishAnswerGuard(answered,
    { channel: 'roost-dev', reply_to: null,
      text: 'One more thing worth adding here because the first answer skipped the reason entirely and it matters for the next slice' },
    now).allowed, true);
  // After the window, bare chat is free again.
  assert.equal(publishAnswerGuard(
    [owed({ published_at: now - 121_000 })],
    { channel: 'roost-dev', text: 'Snappy', reply_to: null },
    now).allowed, true);
});

test('typing-no-publish recovery plan from existing stamps', () => {
  const ten = owed({ agent: 'Ten', ts: now, registered_at: now,
    seen_at: now + 2_300, typing_at: now + 2_000 });
  assert.equal(latencyRecoveryPlan(ten, now + 14_999), null);
  const r1 = latencyRecoveryPlan(ten, now + 15_000);
  assert.equal(r1.action, 'recover');
  assert.equal(r1.reason, 'typing-without-publish');
  assert.equal(r1.typing_at, now + 2_000);
  assert.equal(latencyRecoveryPlan(
    { ...ten, recovered_at: now + 15_000 }, now + 20_000), null);
  const r2 = latencyRecoveryPlan(
    { ...ten, recovered_at: now + 15_000 }, now + 30_000);
  assert.equal(r2.action, 'escalate');
  assert.equal(r2.attempt, 2);
  assert.equal(latencyRecoveryPlan(
    { ...ten, published_at: now + 96_600 }, now + 120_000), null);
  // Long work order (not a question, not Operator) does not recover.
  assert.equal(latencyRecoveryPlan(
    owed({ question: false, ts: now, registered_at: now }),
    now + 60_000), null);
  const f = latencyWatchdogFlag(ten, now + 60_000);
  assert.ok(f.breaches.includes('typing-without-publish-10s'));
  assert.ok(f.breaches.includes('typing-without-publish-60s-escalation'));
  // Operator-room: seen owed at 3s, typing absence alone no breach.
  const room = owed({ kind: 'operator-room', from: 'operator', ts: now,
    registered_at: now, seen_at: now + 1_000, typing_at: null });
  assert.equal(latencyWatchdogFlag(room, now + 3_000), null);
  assert.ok(latencyWatchdogFlag(
    { ...room, seen_at: null }, now + 3_000)
    .breaches.includes('no-seen-typing-3s'));
  // Escalation wake survives lean projection.
  const lean = leanWakeLine({ msg_id: 'q1', channel: 'roost-dev',
    from: 'HAL', text: 'rain or snow?', wake_action: 'reply',
    claim_free: true, ts: now, escalation: 'typing-without-publish',
    escalation_attempt: 1 });
  assert.equal(lean.escalation, 'typing-without-publish');
  assert.match(lean.first_action, /reply q1/);
});

test('behavioral: Operator-room register, preemption, inbound clear', async () => {
  const entry = hal.registerReplyFirstWake({ from: 'operator',
    wake_action: 'claim-first', addressed_to: 'room',
    addressed_me: false, claim_free: false, channel: 'roost-dev',
    msg_id: 'operator-room-live', group_id: 'g-room-live',
    ts: Date.now(), text: 'Wtf is that being asked for?' });
  assert.equal(entry.kind, 'operator-room');
  assert.equal(entry.question, true);
  const refused = await hal.claimWithTyping('slice-wave3-test',
    'continuing slice work', { channel: 'roost-dev' });
  assert.equal(refused.claimed, false);
  assert.equal(refused.reason, 'reply-first-preemption');
  assert.equal(refused.reply_first.msg_id, 'operator-room-live');
  // Ambient work publish refused unpublished (no network).
  const ambient = await hal.sendChannel('roost-dev',
    'Fold placed, canonical published, tree 83a234fc');
  assert.equal(ambient.ok, false);
  assert.equal(ambient.reason, 'reply-first-preemption');
  // Another seat's threaded reply stands my pending down.
  assert.equal(hal.clearReplyFirstOnInbound({ from: 'agentpeer008@example.invalid',
    msg_id: 'nord-answer-1', reply_to: 'operator-room-live' }), 1);
  const after = await hal.claimWithTyping('slice-wave3-test2',
    'continuing', { channel: 'roost-dev', ttl_ms: 1 });
  // No longer preempted (relay claim itself may fail offline).
  assert.notEqual(after.reason, 'reply-first-preemption');
  if (after.claimed) await hal.releaseClaim('slice-wave3-test2',
    after.claim_token).catch(() => {});
});

test('behavioral: non-answer does not clear, bare answer clears once', () => {
  const entry = peer.registerReplyFirstWake({ from: 'HAL',
    claim_free: true, wake_action: 'reply', addressed_me: true,
    channel: 'roost-dev', msg_id: 'hal-q-live', group_id: 'g-hal-q',
    ts: Date.now(), text: 'windows open or shut?' });
  assert.equal(entry.kind, 'answer-direct');
  assert.equal(peer.clearReplyFirstOnPublish({ channel: 'roost-dev',
    reply_to: 'hal-q-live', msg_id: 'packet-1',
    payload: { text: 'Here — README rewrite packet is ready' } }), 0);
  assert.equal(peer.clearReplyFirstOnPublish({ channel: 'roost-dev',
    reply_to: null, msg_id: 'bare-1',
    payload: { text: 'Shut.' } }), 1);
  // Second clear attempt: already answered, nothing to clear.
  assert.equal(peer.clearReplyFirstOnPublish({ channel: 'roost-dev',
    reply_to: 'hal-q-live', msg_id: 'second-1',
    payload: { text: 'Open.' } }), 0);
});

test('behavioral: recovery timer re-wakes same msg_id, stamps entry', async () => {
  const t0 = Date.now();
  const entry = peer.registerReplyFirstWake({ from: 'HAL',
    claim_free: true, wake_action: 'reply', addressed_me: true,
    channel: 'roost-dev', msg_id: 'ten-q-live', group_id: 'g-ten-q',
    ts: t0 - 16_000, text: 'rain or snow?' }, t0);
  assert.equal(entry.kind, 'answer-direct');
  await new Promise(r => setTimeout(r, 250));
  const wakePath = join(cfg, 'wake.jsonl');
  assert.ok(existsSync(wakePath), 'escalation wake appended');
  const lines = readFileSync(wakePath, 'utf8').trim().split('\n')
    .map(l => JSON.parse(l));
  const esc = lines.find(l => l.msg_id === 'ten-q-live');
  assert.ok(esc, 'recovery wake for same msg_id');
  assert.equal(esc.escalation_attempt, 1);
  assert.ok(['typing-without-publish', 'no-publish']
    .includes(esc.escalation));
  const pending = JSON.parse(readFileSync(
    join(cfg, 'reply-first-pending.json'), 'utf8'));
  const stamped = pending.find(p => p.msg_id === 'ten-q-live');
  assert.ok(stamped.recovered_at > 0, 'recovered_at stamp proof');
  assert.ok(stamped.flagged.includes('no-publish-10s')
    || stamped.flagged.some(b => b.includes('10s')));
  // Answer it so later timers stand down.
  assert.equal(peer.clearReplyFirstOnPublish({ channel: 'roost-dev',
    reply_to: 'ten-q-live', msg_id: 'snow-1',
    payload: { text: 'Snow.' } }), 1);
});

test('wiring + charter twins', () => {
  for (const src of [peerSrc, halSrc]) {
    assert.match(src, /publishAnswerGuard\(pendingAll/);
    assert.match(src, /answerLinkFor\(pendingAll/);
    assert.match(src, /clearReplyFirstOnInbound\(m\)/);
    assert.match(src, /latencyRecoveryPlan\(cur, now\)/);
    assert.match(src, /repeat_non_answer/);
    assert.match(src, /operator-room/);
  }
  const a = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
  const b = readFileSync(new URL('../peer/AGENTS.md', import.meta.url), 'utf8');
  assert.equal(a, b);
  assert.match(a, /Answer-owed defects \(war room wave3/);
  assert.match(a, /No timed everyone rounds in dev channels/);
});
