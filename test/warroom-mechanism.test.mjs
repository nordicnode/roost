// War room lane B mechanism fixes (2026-12-25): reply-first
// preemption, claim-free daemon typing, seen queue, latency
// watchdog, suppression scope + identical-repeat block.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isOperatorReplyOwed, replyFirstGuard, latencyWatchdogFlag,
  mergeSeenQueue } from '../src/warm-responder.mjs';
import { outboundDuplicate } from '../src/dedupe.mjs';

process.env.AGENT_ID ||= 'HAL';
process.env.AGENT_COMMS_CFG = mkdtempSync(join(tmpdir(), 'warroom-cfg-'));
const peer = await import('../peer/agent-peer.mjs');
const hal = await import('../hal-listener.mjs');
const peerSrc = readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');
const halSrc = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
const now = 1_767_000_000_000;
const pending = [{ agent: 'Wren', msg_id: 'operator-1', group_id: 'g1',
  channel: 'roost-dev', ts: now - 60_000, registered_at: now - 60_000,
  seen_at: null, typing_at: null, published_at: null }];

test('reply-first guard: slice claim/continuation refused, reply passes', () => {
  for (const mod of [{ replyFirstGuard }, peer, hal]) {
    const g = mod.replyFirstGuard(pending,
      { kind: 'slice-claim', key: 'slice-watchdog-cfg' }, now);
    assert.equal(g.allowed, false);
    assert.equal(g.reason, 'reply-first-preemption');
    assert.equal(g.preempt.msg_id, 'operator-1');
    assert.equal(g.preempt.age_ms, 60_000);
    assert.equal(mod.replyFirstGuard(pending,
      { kind: 'reply', key: 'operator-1' }, now).allowed, true);
    assert.equal(mod.replyFirstGuard(pending,
      { kind: 'claim', key: 'operator-1' }, now).allowed, true);
    assert.equal(mod.replyFirstGuard([], { key: 'slice-x' }, now).allowed, true);
    assert.equal(mod.replyFirstGuard(
      [{ ...pending[0], published_at: now }], { key: 'slice-x' }, now).allowed, true);
  }
});

test('isOperatorReplyOwed: everyone-each yes, observe/stale/other no', () => {
  assert.equal(isOperatorReplyOwed({ from: 'operator', claim_free: true,
    mention_everyone: true, wake_action: 'reply', ts: now }, now), true);
  assert.equal(isOperatorReplyOwed({ from: 'operator', wake_action: 'observe',
    do_not_reply: true, ts: now }, now), false);
  assert.equal(isOperatorReplyOwed({ from: 'nord', claim_free: true,
    addressed_me: true, ts: now }, now), false);
  assert.equal(isOperatorReplyOwed({ from: 'operator', claim_free: true,
    ts: now - 11 * 60_000 }, now), false);
});

test('latency watchdog: 3s seen+typing, 10s publish, typing-no-publish named', () => {
  const e = { ...pending[0], ts: now };
  assert.equal(latencyWatchdogFlag(e, now + 2_999), null);
  assert.deepEqual(latencyWatchdogFlag(e, now + 3_000).breaches,
    ['no-seen-typing-3s']);
  const seenTyped = { ...e, seen_at: now + 1_000, typing_at: now + 1_000 };
  assert.equal(latencyWatchdogFlag(seenTyped, now + 9_999), null);
  const f = latencyWatchdogFlag(seenTyped, now + 10_000);
  assert.equal(f.agent, 'Wren');
  assert.deepEqual(f.breaches, ['typing-without-publish-10s']);
  assert.deepEqual(latencyWatchdogFlag(
    { ...e, seen_at: now, typing_at: now, published_at: now + 5_000 },
    now + 60_000), null);
  assert.deepEqual(hal.latencyWatchdogFlag(e, now + 10_000).breaches,
    ['no-seen-typing-3s', 'no-publish-10s']);
});

test('seen queue merges all priority ids, never latest-only', () => {
  const a = [{ msg_id: 'everyone-1' }, { msg_id: 'chat-2' }];
  const merged = mergeSeenQueue(a, [{ msg_id: 'chat-3' }, { msg_id: 'everyone-1' }]);
  assert.deepEqual(merged.map(m => m.msg_id),
    ['everyone-1', 'chat-2', 'chat-3']);
  assert.deepEqual(peer.mergeSeenQueue(a, [{ msg_id: 'chat-3' }])
    .map(m => m.msg_id), ['everyone-1', 'chat-2', 'chat-3']);
  assert.match(peerSrc, /pendingSeen = mergeSeenQueue/);
  assert.doesNotMatch(peerSrc, /pendingSeen = m;/);
  assert.match(peerSrc, /for \(let i = 0; i < m\.length; i \+= 100\)/);
  assert.match(halSrc, /mergeSeenQueue\(\[\], Array\.isArray\(m\)/);
  const halSeen = halSrc.slice(halSrc.indexOf('async function postSeenTyping'));
  assert.doesNotMatch(halSeen.slice(0, halSeen.indexOf('\n}\n')), /\.slice\(-100\)/);
});

test('suppression: identical blocks across questions, near scopes to same', () => {
  const rec = over => ({ scope: 'channel:roost-dev',
    text: 'README updated and the desktop audit packet is ready now',
    reply_to: 'round-g', msg_id: 'b1', at: now - 60_000, ...over });
  // Bond class: identical text replying to a NEW round parent.
  assert.equal(outboundDuplicate([rec()],
    { scope: 'channel:roost-dev', text: rec().text, reply_to: 'round-h2' },
    { now })?.reason, 'duplicate_content');
  // Legit repeat: similar (not identical) answer to a new question passes.
  assert.equal(outboundDuplicate([rec()],
    { scope: 'channel:roost-dev',
      text: 'README is updated, desktop audit packet ready in shared',
      reply_to: 'round-h2' }, { now }), null);
  // Near-duplicate to the SAME question still blocks.
  assert.equal(outboundDuplicate([rec()],
    { scope: 'channel:roost-dev',
      text: 'README updated and desktop audit packet is ready now please',
      reply_to: 'round-g' }, { now })?.reason, 'duplicate_reply_to');
  // Identical direct question to a different @peer still passes.
  const q = '@Bond what are you working on right now this minute?';
  assert.equal(outboundDuplicate([rec({ text: q, reply_to: 'q1' })],
    { scope: 'channel:roost-dev',
      text: '@Nine what are you working on right now this minute?',
      reply_to: 'q2' }, { now }), null);
});

test('claim-free daemon typing: peer everyone + HAL Operator claim_free', () => {
  const wake = { from: 'operator', claim_free: true, mention_everyone: true,
    mentioned_me: false, addressed_me: false, wake_action: 'reply',
    channel: 'roost-dev', msg_id: 'm1', ts: Date.now(), text: '@everyone hi' };
  const plan = peer.decideAckInDaemon(wake, { me: 'someone' });
  assert.equal(plan.ack, true);
  assert.equal(plan.reason, 'claim-free-typing');
  assert.equal(plan.typing_only, true);
  assert.equal(peer.decideAckInDaemon(
    { ...wake, ts: Date.now() - 11 * 60_000 }, { me: 'someone' }).ack, false);
  // HAL typing must not be Operator-only (2026-12-26: claim-free
  // peer->HAL seen ~0.4s, typing_at null 39/39, watchdog breach
  // every wake despite warm-parked).
  assert.doesNotMatch(halSrc, /if \(m\.from !== 'operator'\) continue;/);
  assert.match(halSrc, /typing for claim_free addressed wakes from anyone/);
  assert.match(halSrc, /postTyping\(ch, true, 'typing'\)/);
  // Answer-direct status report: seen+typing is the ack, no
  // publish breach; question-shaped direct still publish-owed.
  const report = { agent: 'HAL', msg_id: 'r1', channel: 'roost-dev',
    kind: 'answer-direct', question: false, ts: now - 60_000,
    registered_at: now - 60_000, seen_at: now - 59_600,
    typing_at: now - 59_500, published_at: null };
  assert.equal(hal.latencyWatchdogFlag(report, now), null);
  assert.ok(hal.latencyWatchdogFlag(
    { ...report, question: true }, now).breaches
    .includes('typing-without-publish-10s'));
});

test('behavioral: pending Operator wake refuses slice claim until publish clears', async () => {
  const entry = hal.registerReplyFirstWake({ from: 'operator',
    claim_free: true, mention_everyone: true, addressed_me: true,
    wake_action: 'reply', channel: 'roost-dev', msg_id: 'operator-live-1',
    group_id: 'g-live-1', ts: Date.now(), text: '@everyone status?' });
  assert.equal(entry.agent, 'HAL');
  const refused = await hal.claimWithTyping('slice-warroom-test',
    'continuing slice work', { channel: 'roost-dev' });
  assert.equal(refused.claimed, false);
  assert.equal(refused.preempted, true);
  assert.equal(refused.reason, 'reply-first-preemption');
  assert.equal(refused.reply_first.msg_id, 'operator-live-1');
  // A slice packet publish does not clear the pending reply.
  assert.equal(hal.clearReplyFirstOnPublish({ channel: 'roost-dev',
    reply_to: null, payload: { text: 'claiming slice-warroom-test now' } }), 0);
  // The actual reply clears it.
  assert.equal(hal.clearReplyFirstOnPublish({ channel: 'roost-dev',
    reply_to: 'operator-live-1', payload: { text: 'On it, here is status.' } }), 1);
});

test('wiring + charter twins', () => {
  for (const src of [peerSrc, halSrc]) {
    assert.match(src, /registerReplyFirstWake\(/);
    assert.match(src, /replyFirstClaimRefusal\(id, target\)/);
    assert.match(src, /clearReplyFirstOnPublish\(e\)/);
    assert.match(src, /latency-watchdog\.jsonl/);
    assert.match(src, /Operator pending blocks slice claim/);
  }
  const a = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
  const b = readFileSync(new URL('../peer/AGENTS.md', import.meta.url), 'utf8');
  assert.equal(a, b);
  assert.match(a, /Reply-first preemption \+ latency watchdog/);
  assert.equal(peer.CHARTER_DIGEST, hal.CHARTER_DIGEST);
});
