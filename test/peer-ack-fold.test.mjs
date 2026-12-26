// Peer fold (2026-12-24): Wren ack-in-daemon + claim_free and
// Muse/HAL seen-ack queue + charter digest in canonical peer.
// Source assertions: importing agent-peer.mjs starts the daemon.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const src = readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');

test('peer fold: syntax clean, client label preserved', () => {
  execFileSync(process.execPath,
    ['--check', new URL('../peer/agent-peer.mjs', import.meta.url).pathname]);
  assert.match(src, /client: 'local'/);
  assert.doesNotMatch(src, /seenTargets|seenPosts/);
});

test('peer fold: ack queued in-loop, flushed before wake', () => {
  const loop = src.indexOf('queueDaemonAck(m)');
  const flush = src.indexOf('flushDaemonAck(); // seen ack initiated');
  const queue = src.indexOf('for (const m of wake) if (queueWake');
  assert.ok(loop > 0 && flush > loop && queue > flush);
  assert.match(src, /ackWakeInDaemon\(line\)/);
  assert.match(src, /claim_free: claimFreeFor\(a\)/);
  assert.match(src, /charter_digest: CHARTER_DIGEST/);
});

test('peer fold: decide rules present', () => {
  for (const s of ['claim-first-worker-decides', 'typing_only',
    'AGENT_COMMS_ACK_IN_DAEMON', 'ack-claims.jsonl',
    'named assignments wake'])
    assert.ok(src.includes(s), s);
});

// Muse decideAck d57f2f0f fold (2026-12-24, Nord flag): behavioral
// tests over the extracted pure functions — importing the peer
// starts its daemon, so slice decideAckInDaemon/ackInDaemon/
// claimFreeFor out of source and eval them with a stub ME. The
// extracted ackWakeInDaemon body is never called.
const ME = 'agentpeer008@example.invalid';
function extract(startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  const end = src.indexOf(endMarker, start);
  assert.ok(start > 0 && end > start, startMarker);
  return src.slice(start, end).replace(/^export /gm, '');
}
const { decideAckInDaemon, ackInDaemon, claimFreeFor } = new Function('ME',
  extract('export function decideAckInDaemon', '// Seen-ack queue')
  + extract('export function claimFreeFor', 'export const CHARTER_DIGEST')
  + '\nreturn { decideAckInDaemon, ackInDaemon, claimFreeFor };')(ME);
const NOW = 1_798_000_000_000;
const wake = extra => ({ from: 'operator', channel: 'roost-dev',
  msg_id: 'm1', group_id: 'g1', claim_key: 'g1', ts: NOW,
  text: 'status please', ...extra });

test('claimFreeFor: sole-addressed reply only, never null/room/multi', () => {
  assert.equal(claimFreeFor({ wake_action: 'reply', addressed_to: ME }), true);
  assert.equal(claimFreeFor({ wake_action: 'reply', addressed_to: [ME] }), true);
  // Nord flag: addressed_to null used to fire claim_free.
  assert.equal(claimFreeFor({ wake_action: 'reply', addressed_to: null }), false);
  assert.equal(claimFreeFor({ wake_action: 'reply' }), false);
  assert.equal(claimFreeFor({ wake_action: 'reply', addressed_to: 'room' }), false);
  assert.equal(claimFreeFor({ wake_action: 'reply',
    addressed_to: [ME, 'HAL'] }), false);
  assert.equal(claimFreeFor({ wake_action: 'reply', addressed_to: 'HAL' }), false);
  assert.equal(claimFreeFor({ wake_action: 'observe', addressed_to: ME }), false);
  assert.equal(claimFreeFor({ wake_action: 'claim-first', addressed_to: ME }), false);
});

test('decideAck: claim_free+addressed = no machine claim/typing', async () => {
  const w = wake({ wake_action: 'reply', claim_free: true,
    addressed_to: ME, addressed_me: true });
  assert.deepEqual(decideAckInDaemon(w, { me: ME, now: NOW }),
    { ack: false, reason: 'claim-free-reply' });
  let claims = 0, typings = 0, records = 0;
  const r = await ackInDaemon(w, { me: ME, now: () => NOW,
    claimFn: async () => { claims++; },
    typingFn: async () => { typings++; },
    record: () => { records++; } });
  assert.equal(r.ack, false);
  assert.equal(r.reason, 'claim-free-reply');
  assert.equal(claims + typings + records, 0,
    'worker replies direct; daemon claims/types/records nothing');
});

test('decideAck: observe claim_free stays silent', async () => {
  for (const extra of [
    { wake_action: 'observe', claim_free: true, addressed_to: 'HAL' },
    { wake_action: 'observe', claim_free: true, addressed_to: ME,
      addressed_me: true, do_not_reply: true },
  ]) {
    const w = wake(extra);
    assert.deepEqual(decideAckInDaemon(w, { me: ME, now: NOW }),
      { ack: false, reason: 'observe-claim-free' });
    let calls = 0;
    const r = await ackInDaemon(w, { me: ME, now: () => NOW,
      claimFn: async () => { calls++; },
      typingFn: async () => { calls++; } });
    assert.equal(r.ack, false);
    assert.equal(calls, 0);
  }
  assert.equal(decideAckInDaemon(wake({ wake_action: 'observe',
    claim_free: false, addressed_to: 'HAL' }), { me: ME, now: NOW }).reason,
  'observe');
});

test('decideAck: null/other-addressed reply never machine-acks', () => {
  for (const addressed_to of [null, 'room', 'HAL', ['HAL']]) {
    assert.deepEqual(decideAckInDaemon(wake({ wake_action: 'reply',
      claim_free: false, addressed_to }), { me: ME, now: NOW }),
    { ack: false, reason: 'not-addressed' }, String(addressed_to));
  }
});

test('decideAck: arbitration cases still machine-ack', async () => {
  // Multi-addressee: typing-only, no machine claim on shared key.
  const multi = wake({ wake_action: 'reply', claim_free: false,
    addressed_to: [ME, 'HAL'], addressed_me: true });
  const plan = decideAckInDaemon(multi, { me: ME, now: NOW });
  assert.equal(plan.ack, true);
  assert.equal(plan.typing_only, true);
  let claims = 0, typings = 0;
  const r = await ackInDaemon(multi, { me: ME, now: () => NOW,
    claimFn: async () => { claims++; return { claimed: true }; },
    typingFn: async ch => { typings++; return ch; } });
  assert.equal(r.ack, true);
  assert.equal(claims, 0);
  assert.equal(typings, 1);
  // Named claim-first override: machine claim+typing as before.
  const named = wake({ wake_action: 'claim-first', claim_free: false,
    addressed_to: ME, mentioned_me: true });
  assert.equal(decideAckInDaemon(named, { me: ME, now: NOW }).ack, true);
  // Unaddressed claim-first / @everyone: worker decides.
  assert.equal(decideAckInDaemon(wake({ wake_action: 'claim-first',
    claim_free: false, addressed_to: 'room' }), { me: ME, now: NOW }).reason,
  'claim-first-worker-decides');
  // Stale/bench/own guards unchanged.
  assert.equal(decideAckInDaemon(wake({ wake_action: 'reply',
    claim_free: false, addressed_to: ME, ts: NOW - 11 * 60_000 }),
  { me: ME, now: NOW }).reason, 'stale');
  assert.equal(decideAckInDaemon(wake({ wake_action: 'reply',
    claim_free: false, addressed_to: ME, text: 'latency probe' }),
  { me: ME, now: NOW }).reason, 'bench');
  assert.equal(decideAckInDaemon(wake({ from: ME, wake_action: 'reply',
    claim_free: true, addressed_to: ME }), { me: ME, now: NOW }).reason,
  'own-message');
});

test('peer fold: digest tells worker direct reply, no send --claim', () => {
  assert.match(src, /no claim\/typing call, no send --claim/);
  assert.doesNotMatch(src, /daemon ack claims\+typing/);
});
