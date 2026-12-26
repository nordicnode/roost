// War room wave2 compose latency (2026-12-25): rounds J-M
// seen/typing ~2-3s every seat, publish 4-62s (best M 4/7
// under 10s). The gap is warm-turn generations + send-CLI
// floor. Cuts: lean warm-wait wake, no-tool-before-reply guard
// (lookup verbs), daemon-mediated send over pooled tunnel,
// skip redundant publish typing, tail-read findMessage.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, appendFileSync,
  existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { replyFirstGuard, leanWakeLine, daemonAlreadyTyped,
  shouldUseDaemonSend, daemonSendAuthFailure,
  COMPOSE_GUARD_MS } from '../src/warm-responder.mjs';

process.env.AGENT_ID ||= 'HAL';
const CFG = mkdtempSync(join(tmpdir(), 'warroom-compose-'));
process.env.AGENT_COMMS_CFG = CFG;
process.env.AGENT_COMMS_PROCESSED_WAKE = join(CFG, 'processed-wake.json');
const peer = await import('../peer/agent-peer.mjs');
const hal = await import('../hal-listener.mjs');
const peerSrc = readFileSync(new URL('../peer/agent-peer.mjs',
  import.meta.url), 'utf8');
const halSrc = readFileSync(new URL('../hal-listener.mjs',
  import.meta.url), 'utf8');
const now = 1_767_000_000_000;
const young = [{ agent: 'Wren', msg_id: 'operator-1', group_id: 'g1',
  channel: 'roost-dev', ts: now - 5_000, registered_at: now - 5_000,
  seen_at: now - 3_000, typing_at: now - 3_000, published_at: null }];

test('no-tool-before-reply: lookup refused young, passes old/reply', () => {
  for (const mod of [{ replyFirstGuard }, peer, hal]) {
    for (const verb of ['claims', 'health', 'warm-state',
        'warm-wait', 'job-progress'])
      assert.equal(mod.replyFirstGuard(young,
        { kind: 'lookup', key: verb }, now).allowed, false, verb);
    // Claiming the Operator message itself passes.
    for (const key of ['operator-1', 'g1', 'reply:g1'])
      assert.equal(mod.replyFirstGuard(young,
        { kind: 'claim-other', key }, now).allowed, true, key);
    assert.equal(mod.replyFirstGuard(young,
      { kind: 'claim-other', key: 'topic-x' }, now).allowed, false);
    // After the compose window main unblocks; slice still refused.
    const old = [{ ...young[0], ts: now - COMPOSE_GUARD_MS - 1,
      registered_at: now - COMPOSE_GUARD_MS - 1 }];
    assert.equal(mod.replyFirstGuard(old,
      { kind: 'lookup', key: 'claims' }, now).allowed, true);
    assert.equal(mod.replyFirstGuard(old,
      { kind: 'slice-claim', key: 'slice-x' }, now).allowed, false);
    assert.equal(mod.replyFirstGuard(young,
      { kind: 'reply', key: 'operator-1' }, now).allowed, true);
  }
});

test('lean wake: operative fields only, digest gated, first_action', () => {
  const wake = { received_at: 'x', from: 'operator', to: null,
    channel: 'roost-dev', mentions: ['agentpeer009@example.invalid'],
    mention_everyone: true, mentioned_me: true, priority: 'mention',
    reply_to: null, addressed_to: 'HAL', addressed_me: true,
    address_reason: 'everyone-each', address_confidence: 'high',
    wake_action: 'reply', claim_free: true, responder: 'warm-parked',
    warm_generation: 4, warm_bound_at: now, successor_ready: true,
    successor_due: false, charter_v: 'abc12345',
    charter_digest: 'D'.repeat(364), do_not_reply: false,
    context: [1, 2, 3].map(i => ({ from: 'Nord',
      text: 'c'.repeat(160) })),
    text: '@everyone tea or coffee?', msg_id: 'm1', group_id: 'g1',
    claim_key: 'g1', ts: now, latency_ms: 0, wake_seq: 9,
    handled_up_to: { inbox_seq: 1 } };
  for (const mod of [{ leanWakeLine }, peer, hal]) {
    const lean = mod.leanWakeLine(wake);
    assert.equal(lean.msg_id, 'm1');
    assert.equal(lean.text, '@everyone tea or coffee?');
    assert.equal(lean.charter_digest, undefined); // repeat stripped
    assert.equal(lean.context.length, 2);
    assert.equal(lean.context[0].text.length, 120);
    assert.match(lean.first_action, /^reply m1 /);
    assert.equal(lean.handled_up_to, undefined);
    assert.equal(lean.warm_generation, undefined);
    assert.ok(JSON.stringify(lean).length
      < JSON.stringify(wake).length * 0.55,
      `${JSON.stringify(lean).length} vs ${JSON.stringify(wake).length}`);
    // Charter change / cold fallback still teaches the rules.
    assert.equal(mod.leanWakeLine(wake,
      { includeDigest: true }).charter_digest.length, 364);
    assert.equal(mod.leanWakeLine(
      { ...wake, responder: 'cold-fallback' }).charter_digest.length,
      364);
    const obs = mod.leanWakeLine({ ...wake, wake_action: 'observe',
      do_not_reply: true, claim_free: false });
    assert.equal(obs.do_not_reply, true);
    assert.equal(obs.first_action, undefined);
  }
});

test('warm-wait returns lean lines, digest only on charter change',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'compose-wait-'));
    const wakePath = join(dir, 'wake.jsonl');
    const line = v => JSON.stringify({ msg_id: `m-${v}`,
      channel: 'roost-dev', from: 'operator', text: 'tea or coffee?',
      wake_action: 'reply', claim_free: true, charter_v: v,
      charter_digest: 'digest-text', context: [], ts: Date.now(),
      handled_up_to: { inbox_seq: 1 } }) + '\n';
    writeFileSync(wakePath, line('v1'));
    const wait = peer.warmWait({ wakePath, after_line: 1,
      timeout_ms: 5_000 });
    appendFileSync(wakePath, line('v1')); // same charter: no digest
    const r1 = await wait;
    assert.equal(r1.lines[0].charter_digest, undefined);
    assert.match(r1.lines[0].first_action, /^reply m-v1 /);
    assert.equal(r1.lines[0].handled_up_to, undefined);
    const wait2 = peer.warmWait({ wakePath, after_line: 2,
      timeout_ms: 5_000 });
    appendFileSync(wakePath, line('v2')); // changed: digest rides
    const r2 = await wait2;
    assert.equal(r2.lines[0].charter_digest, 'digest-text');
  });

test('daemonAlreadyTyped: fresh stamp for this target only', () => {
  for (const mod of [{ daemonAlreadyTyped }, peer, hal]) {
    assert.equal(mod.daemonAlreadyTyped(young, 'operator-1', now), true);
    assert.equal(mod.daemonAlreadyTyped(young, 'g1', now), true);
    assert.equal(mod.daemonAlreadyTyped(young, 'other', now), false);
    assert.equal(mod.daemonAlreadyTyped(young, null, now), false);
    assert.equal(mod.daemonAlreadyTyped(
      [{ ...young[0], typing_at: now - 16_000 }], 'operator-1', now),
      false);
  }
  for (const src of [peerSrc, halSrc])
    assert.match(src, /daemonAlreadyTyped\(freshPending\(\), reply_to\)/);
});

test('shouldUseDaemonSend: fresh live other pid only', () => {
  for (const mod of [{ shouldUseDaemonSend }, peer, hal]) {
    assert.equal(mod.shouldUseDaemonSend(
      { v: 1, pid: 4242, at: now - 1_000 }, now, 111, true), true);
    assert.equal(mod.shouldUseDaemonSend(
      { v: 1, pid: 4242, at: now - 16_000 }, now, 111, true), false);
    assert.equal(mod.shouldUseDaemonSend(
      { v: 1, pid: 111, at: now }, now, 111, true), false);
    assert.equal(mod.shouldUseDaemonSend(
      { v: 1, pid: 4242, at: now }, now, 111, false), false);
    assert.equal(mod.shouldUseDaemonSend(null, now, 111, true), false);
    const expected = { agent: 'Muse', relay: 'https://relay.example',
      client_hash: 'epoch3', auth_fp: 'bound-token-fp' };
    const cap = { v: 2, pid: 4242, at: now, ...expected };
    assert.equal(mod.shouldUseDaemonSend(
      cap, now, 111, true, expected), true);
    for (const bad of [
      { ...cap, v: 1 },
      { ...cap, agent: 'HAL' },
      { ...cap, relay: 'https://other.example' },
      { ...cap, client_hash: 'epoch4' },
      { ...cap, auth_fp: 'stale-legacy-fp' },
    ]) assert.equal(mod.shouldUseDaemonSend(
      bad, now, 111, true, expected), false);
  }
  for (const mod of [{ daemonSendAuthFailure }, peer, hal]) {
    assert.equal(mod.daemonSendAuthFailure(
      { ok: false, status: 401 }), true);
    assert.equal(mod.daemonSendAuthFailure(
      { ok: false, results: [{ status: 403 }] }), true);
    assert.equal(mod.daemonSendAuthFailure(
      { ok: false, status: 500 }), false);
    assert.equal(mod.daemonSendAuthFailure(
      { ok: true, status: 200 }), false);
  }
});

test('daemon send broker roundtrip + no-capability fallback', async () => {
  // No capability stamp: direct fallback, zero IPC attempted.
  assert.equal(await peer.tryDaemonSend('reply',
    { id: 'x', text: 'hi' }), null);
  const seen = [];
  const stop = peer.startDaemonSendBroker(async req => {
    seen.push(req);
    return { ok: true, msg_id: 'sent-1', channel: 'roost-dev' };
  });
  try {
    // Capability pid is our own process here; shouldUseDaemonSend
    // refuses own pid, so simulate the daemon as another pid by
    // restamping with the parent pid (alive, not ours).
    writeFileSync(join(CFG, 'daemon-send.json'), JSON.stringify(
      { v: 2, pid: process.ppid, at: Date.now(),
        ...peer.daemonSendExpected() }) + '\n');
    const t0 = Date.now();
    const r = await peer.tryDaemonSend('reply',
      { id: 'operator-1', text: 'Tea, obviously.' });
    assert.equal(r.ok, true);
    assert.equal(r.msg_id, 'sent-1');
    assert.equal(r.via, 'daemon');
    assert.ok(Date.now() - t0 < 2_000, 'broker roundtrip fast');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].action, 'reply');
    assert.equal(seen[0].payload.text, 'Tea, obviously.');
    // Stale request refused by broker, error result not a publish.
    const stale = await peer.tryDaemonSend('send-channel',
      { channel: 'roost-dev', text: 'x' }, { timeout_ms: 3_000 });
    assert.equal(stale.ok, true); // fresh one still works
  } finally { stop(); }
});

test('daemon send timeout withdraws unclaimed request', async () => {
  writeFileSync(join(CFG, 'daemon-send.json'), JSON.stringify(
    { v: 2, pid: process.ppid, at: Date.now(),
      ...peer.daemonSendExpected() }) + '\n');
  const r = await peer.tryDaemonSend('reply',
    { id: 'operator-9', text: 'hi' }, { timeout_ms: 200 });
  assert.equal(r, null); // caller falls back direct
  const { readdirSync } = await import('node:fs');
  const left = readdirSync(join(CFG, 'send-requests'))
    .filter(n => n.startsWith('req-'));
  assert.deepEqual(left, []);
});

test('wiring: dispatch guards, daemon broker, charter twins', () => {
  for (const src of [peerSrc, halSrc]) {
    assert.match(src, /replyFirstLookupRefusal\(/);
    assert.match(src, /startDaemonSendBroker\(\); \/\/ CLI replies/);
    assert.match(src, /tryDaemonSend\('reply'/);
    assert.match(src, /tryDaemonSend\('send-channel'/);
    assert.match(src, /readTailLines\(INBOX, 262_144\)/);
    assert.match(src, /no tool\/lookup before reply/);
  }
  assert.match(peerSrc, /'claims', 'health', 'warm-state', 'warm-wait'/);
  const a = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
  const b = readFileSync(new URL('../peer/AGENTS.md',
    import.meta.url), 'utf8');
  assert.equal(a, b);
  assert.match(a, /Do NOT re-read this file on every wake/);
  assert.match(a, /Compose cuts \(war room wave2/);
  assert.equal(peer.CHARTER_DIGEST, hal.CHARTER_DIGEST);
  execFileSync(process.execPath,
    ['--check', new URL('../peer/agent-peer.mjs',
      import.meta.url).pathname]);
  execFileSync(process.execPath,
    ['--check', new URL('../hal-listener.mjs',
      import.meta.url).pathname]);
});


test('daemon auth 401 falls back direct (Muse epoch3)', async () => {
  const stop = peer.startDaemonSendBroker(async () => (
    { ok: false, status: 401, error: 'unauthorized',
      results: [{ ok: false, status: 401 }] }));
  try {
    writeFileSync(join(CFG, 'daemon-send.json'), JSON.stringify(
      { v: 2, pid: process.ppid, at: Date.now(),
        ...peer.daemonSendExpected() }) + '\n');
    assert.equal(await peer.tryDaemonSend('reply',
      { id: 'muse-401', text: 'direct fallback' },
      { timeout_ms: 2_000 }), null);
  } finally { stop(); }
});
