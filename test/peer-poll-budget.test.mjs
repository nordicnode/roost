// Peer request-budget port (2026-12-24 Cloudflare 429 / error 1027
// outage; HAL-side SAFETY_POLL / RELAY_POLL_BACKOFF landed 05:35 PST,
// this is the peer/agent-peer.mjs equivalent for the morning package
// republish). Before: heartbeat POST + backlog GET every 15s even
// with WS healthy (11,520 req/day/agent, 80,640/day x7 peers vs the
// 100k/day Workers free cap), a 429 backlog body parsed as an empty
// inbox so the poll never backed off, WS reconnect 1s -> 30s cap no
// jitter (~2,884 attempts/day/agent in an outage), seen/typing one
// heartbeat POST per priority message. Helpers are extracted from
// the single-file clients (importing them starts the daemon/watchdog).
// Peer poll cadence. PC relay era (2026-12-24, Operator: keep polling
// rapid, Cloudflare quota gone): 2s tick, backlog long-poll
// wait=20000, 30s safety cadence WS-healthy / 2s WS-down, heartbeat
// 10s, seen/typing 5s, error backoff 1s doubling to 30s cap (429
// never inside 30s), WS reconnect 1s -> 30s. An explicitly configured
// legacy Cloudflare relay keeps the conservative outage budget in
// code; the extracted defaults here are the rapid PC values. Helpers
// are extracted from the single-file clients (importing them starts
// the daemon/watchdog).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const peer = readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');
const watchdog = readFileSync(new URL('../peer/watchdog.mjs', import.meta.url), 'utf8');
const extract = (src, startMark, endMark, names) => {
  const start = src.indexOf(startMark), end = src.indexOf(endMark);
  assert.ok(start >= 0 && end > start, `${startMark} block present`);
  return new Function(`${src.slice(start, end)}\nreturn { ${names} };`)();
};
const { PEER_POLL, peerBackoffDelayMs, createPeerRelayBackoff,
  createPeerSafetyPollSchedule, peerWsReconnectDelayMs,
  createSeenTypingGate } = extract(peer, '// --- peer poll budget',
  '// --- end peer poll budget ---',
  'PEER_POLL, peerBackoffDelayMs, createPeerRelayBackoff, '
  + 'createPeerSafetyPollSchedule, peerWsReconnectDelayMs, createSeenTypingGate');
const { watchdogStaleReason } = extract(watchdog,
  '// --- watchdog staleness', '// --- end watchdog staleness ---',
  'watchdogStaleReason');

const mid = () => 0.5; // jitter factor exactly 1.0
const httpErr = status => Object.assign(new Error(`backlog HTTP ${status}`), { status });

test('poll backoff: exponential 1s, 429 floor 30s, jittered, cap 30s', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 99].map(f => peerBackoffDelayMs(httpErr(500), f, mid)),
    [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  // 429 never retries inside 30s at any depth; status from message too.
  assert.deepEqual([1, 2, 3, 99].map(f => peerBackoffDelayMs(httpErr(429), f, mid)),
    [30000, 30000, 30000, 30000]);
  assert.equal(peerBackoffDelayMs(new Error('heartbeat HTTP 429'), 1, mid), 30000);
  assert.equal(peerBackoffDelayMs(new Error('fetch failed'), 1, mid), 1000);
  for (let f = 1; f <= 6; f++)
    assert.ok(peerBackoffDelayMs(httpErr(429), f, mid)
      >= peerBackoffDelayMs(httpErr(503), f, mid), `failure ${f}`);
  // +/-20% jitter, clamped random, never above cap.
  assert.equal(peerBackoffDelayMs(httpErr(500), 2, () => 0), 1600);
  assert.equal(peerBackoffDelayMs(httpErr(500), 2, () => 1), 2400);
  assert.equal(peerBackoffDelayMs(httpErr(429), 99, () => 1), PEER_POLL.backoffMaxMs);
  // 429 first step is at least 30s even at the bottom of the jitter band.
  assert.equal(peerBackoffDelayMs(httpErr(429), 1, () => 0), 30000);
  assert.ok(peerBackoffDelayMs(httpErr(429), 1, () => 0.25) >= 30000);
  assert.equal(peerBackoffDelayMs(httpErr(500), 2, () => 5), 2400);
  assert.notEqual(peerBackoffDelayMs(httpErr(500), 4, () => 0.1),
    peerBackoffDelayMs(httpErr(500), 4, () => 0.9)); // peers desynchronise
});

test('backoff tracker gates, resets on success, seeds from persisted state', () => {
  const b = createPeerRelayBackoff({ random: mid });
  const t0 = 1_000_000;
  assert.equal(b.shouldPoll(t0), true);
  assert.equal(b.recordFailure(httpErr(429), t0), 30000);
  assert.equal(b.shouldPoll(t0 + 29999), false);
  assert.equal(b.shouldPoll(t0 + 30000), true);
  assert.equal(b.recordFailure(httpErr(429), t0 + 30000), 30000); // 429 floor/cap
  b.recordSuccess();
  assert.equal(b.failures, 0);
  assert.equal(b.shouldPoll(t0 + 30000), true);
  assert.equal(b.recordFailure(httpErr(500), t0 + 30000), 1000); // restarts low

  // Restart / cron --once seed: persisted backoff still gates polling
  // and the failure count continues instead of resetting to step 1.
  const seeded = createPeerRelayBackoff({ random: mid, now: () => t0,
    initial: { failures: 3, nextPollAt: t0 + 20000 } });
  assert.equal(seeded.failures, 3);
  assert.equal(seeded.shouldPoll(t0 + 19999), false);
  assert.equal(seeded.recordFailure(httpErr(429), t0 + 20000), 30000);
  // Corrupt / clock-jumped persisted state can never suppress polling
  // beyond one cap window, and a past deadline clears the count.
  const clamped = createPeerRelayBackoff({ now: () => t0,
    initial: { failures: 9, nextPollAt: t0 + 86400000 } });
  assert.equal(clamped.nextPollAt, t0 + PEER_POLL.backoffMaxMs);
  const cleared = createPeerRelayBackoff({ now: () => t0,
    initial: { failures: 9, nextPollAt: 0 } });
  assert.equal(cleared.failures, 0);
  assert.equal(cleared.shouldPoll(t0), true);
});

test('safety schedule: 20s WS-healthy (=long-poll wait), 2s WS-down, heartbeat 10s', () => {
  assert.deepEqual({ ...PEER_POLL }, { tickMs: 1000, wsDownMs: 2000,
    wsHealthyMs: 20000, heartbeatMs: 10000, wsHeartbeatMs: 10000,
    longPollWaitMs: 20000, backoffBaseMs: 1000,
    backoffMaxMs: 30000, jitterRatio: 0.2, wsReconnectBaseMs: 1000,
    wsReconnectMaxMs: 30000, seenTypingMinMs: 5000 });
  const s = createPeerSafetyPollSchedule();
  const t0 = 2_000_000;
  assert.equal(s.shouldPoll(t0), true); // first poll immediate
  s.recordStarted(true, t0);
  assert.equal(s.shouldPoll(t0 + 19999), false);
  assert.equal(s.shouldPoll(t0 + 20000), true); // long-poll expiry: re-issue, no gap
  s.recordStarted(false, t0 + 20000); // WS dropped: rapid 2s cadence
  assert.equal(s.shouldPoll(t0 + 21999), false);
  assert.equal(s.shouldPoll(t0 + 22000), true);
  // HTTP heartbeat every 10s WS-healthy; every poll WS-down.
  assert.equal(s.shouldHeartbeat(true, t0), true);
  s.recordHeartbeat(t0);
  assert.equal(s.shouldHeartbeat(true, t0 + 9999), false);
  assert.equal(s.shouldHeartbeat(true, t0 + 10000), true);
  assert.equal(s.shouldHeartbeat(false, t0 + 1000), true);
  assert.ok(PEER_POLL.heartbeatMs < 300000);
});

test('safety schedule: WS transition polls promptly, flap-guarded at 2s', () => {
  const s = createPeerSafetyPollSchedule();
  const t0 = 3_000_000;
  s.recordStarted(true, t0); // healthy, next due t0+20s
  s.forceDue(t0 + 10000); // WS closes: due now
  assert.equal(s.shouldPoll(t0 + 10000), true);
  s.recordStarted(false, t0 + 10000);
  s.forceDue(t0 + 10100); // flap: never inside 2s cadence
  assert.equal(s.shouldPoll(t0 + 10100), false);
  assert.equal(s.shouldPoll(t0 + 12000), true);
  const s2 = createPeerSafetyPollSchedule();
  s2.recordStarted(false, t0);
  s2.forceDue(t0 + 100); // forceDue never pushes a poll later
  assert.equal(s2.nextDueAt, t0 + 2000);
});

test('ws reconnect: 1s doubling, jittered, 30s cap on PC relay', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 99].map(f => peerWsReconnectDelayMs(f, mid)),
    [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000, 30000]);
  assert.equal(peerWsReconnectDelayMs(2, () => 0), 1600);
  assert.equal(peerWsReconnectDelayMs(2, () => 1), 2400);
  assert.equal(peerWsReconnectDelayMs(99, () => 1), PEER_POLL.wsReconnectMaxMs);
  assert.equal(peerWsReconnectDelayMs(0, mid), 1000); // reset state = base
});

test('seen/typing gate: one post per 5s, 429 defers to 60s', () => {
  const g = createSeenTypingGate({ now: () => 0 });
  const t0 = 4_000_000;
  assert.equal(g.acquire(t0), true);
  assert.equal(g.acquire(t0 + 4999), false);
  assert.equal(g.acquire(t0 + 5000), true);
  g.recordRateLimited(t0 + 5000);
  assert.equal(g.acquire(t0 + 64999), false);
  assert.equal(g.acquire(t0 + 65000), true);
  // Urgent (reply/claim-first seen-ack): bypasses the 5s cosmetic
  // interval, never a 429 deferral.
  const u = createSeenTypingGate({ now: () => 0 });
  assert.equal(u.acquire(t0), true);
  assert.equal(u.acquireUrgent(t0 + 1), true); // immediate ack
  u.recordRateLimited(t0 + 1);
  assert.equal(u.acquireUrgent(t0 + 59999), false);
  assert.equal(u.acquireUrgent(t0 + 60001), true);
});

test('request volume: simulated day at rapid cadence', () => {
  const simulateDay = wsHealthy => {
    const s = createPeerSafetyPollSchedule();
    let polls = 0, heartbeats = 0;
    for (let t = 0; t < 86400000; t += PEER_POLL.tickMs) {
      if (!s.shouldPoll(t)) continue;
      s.recordStarted(wsHealthy, t); polls += 1;
      if (s.shouldHeartbeat(wsHealthy, t)) { s.recordHeartbeat(t); heartbeats += 1; }
    }
    return { polls, heartbeats, requests: polls + heartbeats };
  };
  // Tick-gated upper bounds; the 20s long-poll holds most polls open
  // in practice, so real request counts are far lower. No quota on
  // the PC relay (Operator: keep polling rapid).
  assert.deepEqual(simulateDay(true),
    { polls: 4320, heartbeats: 4320, requests: 8640 });
  assert.deepEqual(simulateDay(false),
    { polls: 43200, heartbeats: 43200, requests: 86400 });
});

test('request volume: simulated 429 outage day, poll + WS reconnect', () => {
  // Every poll attempt 429s on the heartbeat, which short-circuits
  // the backlog GET: exactly 1 request per attempt. 2s tick gates,
  // 429 floor holds retries to one per 30s.
  const b = createPeerRelayBackoff({ random: mid });
  let pollAttempts = 0;
  for (let t = 0; t < 86400000; t += PEER_POLL.tickMs) {
    if (!b.shouldPoll(t)) continue;
    pollAttempts += 1;
    b.recordFailure(httpErr(429), t);
  }
  assert.equal(pollAttempts, 2880); // one per 30s 429 floor
  // WS reconnect attempts against the capped relay (mid jitter).
  let wsAttempts = 0, failures = 0;
  for (let t = 0; t < 86400000;) {
    wsAttempts += 1; failures += 1;
    t += peerWsReconnectDelayMs(failures, mid);
  }
  assert.equal(wsAttempts, 2884); // 30s cap, jittered
  assert.equal(pollAttempts + wsAttempts, 5764);
});

test('watchdog: backoff is not a stall, dead tick / wedged poll are', () => {
  const staleMs = 60000, startedAt = 0;
  const base = { staleMs, startedAt };
  // Backing off on purpose: status written every tick (fresh mtime),
  // next_poll_at 300s out — no kill at any point in the window.
  for (const now of [120000, 300000, 419000]) {
    assert.equal(watchdogStaleReason({ ...base, now,
      statusMtimeMs: now - 15000,
      status: { next_poll_at: 420000, last_poll_attempt_at: 120000 } }), null);
  }
  // Poll overdue past its own next_poll_at + staleMs: wedged loop.
  assert.equal(watchdogStaleReason({ ...base, now: 420000 + 60001,
    statusMtimeMs: 420000 + 60001 - 15000,
    status: { next_poll_at: 420000, last_poll_attempt_at: 120000 } }),
    'poll-stalled');
  // Tick/event loop dead: stale mtime regardless of next_poll_at.
  assert.equal(watchdogStaleReason({ ...base, now: 500000,
    statusMtimeMs: 500000 - 60001,
    status: { next_poll_at: 900000 } }), 'status-stale');
  assert.equal(watchdogStaleReason({ ...base, now: 500000,
    statusMtimeMs: 0, status: null }), 'status-stale');
  // Start grace and legacy status (no next_poll_at): mtime rule only.
  assert.equal(watchdogStaleReason({ ...base, now: 30000,
    statusMtimeMs: 0, status: null }), null);
  assert.equal(watchdogStaleReason({ ...base, now: 500000,
    statusMtimeMs: 499000, status: { mode: 'ws' } }), null);
  // Healthy WS cadence: next due 60s out, attempt just made.
  assert.equal(watchdogStaleReason({ ...base, now: 500000,
    statusMtimeMs: 499000,
    status: { next_poll_at: 545000, last_poll_attempt_at: 485000 } }), null);
});

test('wiring: status-checked poll, gates, status tick, WS transitions', () => {
  // 429 body never parses as success; heartbeat 429 skips backlog GET.
  assert.match(peer, /if \(hr\.status === 429\) throw Object\.assign/);
  assert.match(peer, /if \(!res\.ok\) throw Object\.assign\(new Error\(`backlog HTTP \$\{res\.status\}`\)/);
  assert.match(peer, /Array\.isArray\(r\?\.messages\)/);
  assert.match(peer, /opts\.heartbeat !== false/); // --once keeps heartbeat
  assert.doesNotMatch(peer, /await \(await fetch\(`\$\{RELAY\}\/backlog/);
  // Daemon gates: backoff + schedule, tick kept, status every tick.
  assert.match(peer, /setInterval\(safety, PEER_POLL\.tickMs\)/);
  assert.match(peer, /relayBackoff\.shouldPoll\(\)/);
  assert.match(peer, /pollSchedule\.shouldPoll\(\)/);
  assert.match(peer, /waitMs: PEER_POLL\.longPollWaitMs/);
  assert.match(peer, /relayBackoff\.recordSuccess\(\); syncPersistedBackoff/);
  assert.match(peer, /relayBackoff\.recordFailure\(e\)/);
  assert.match(peer, /next_poll_at: Math\.max\(relayBackoff\.nextPollAt/);
  assert.match(peer, /if \(safetyRunning\) return;/);
  // Persisted backoff shared by daemon restart and cron --once.
  assert.match(peer, /relay_next_poll_at: state\.relay_next_poll_at \|\| 0/);
  assert.match(peer, /skipped: 'relay-backoff'/);
  // WS: jittered helper, reset on open, prompt catch-up both ways,
  // heartbeat frame at PEER_POLL.wsHeartbeatMs, old lockstep loop gone.
  assert.match(peer, /peerWsReconnectDelayMs\(wsFailures\)/);
  assert.match(peer, /wsFailures = 0; wsHealthy = true;/);
  assert.equal(peer.match(/pollSchedule\.forceDue\(\); void safety\(\);/g).length, 2);
  assert.match(peer, /kind: 'heartbeat'.*\}, PEER_POLL\.wsHeartbeatMs\)/);
  assert.doesNotMatch(peer, /backoff = Math\.min\(backoff \* 2, 30000\)/);
  // Watchdog uses the verdict helper and keeps the stale-kill path.
  assert.match(watchdog, /watchdogStaleReason\(\{ now: Date\.now\(\), startedAt,/);
  assert.match(watchdog, /watchdog\.stale-kill/);
});

test('wiring: send/claim/seen paths budgeted, never delayed by poll backoff', () => {
  // Send: max one retry, 5xx/network only, 429 returns immediately;
  // the publish path never consults the poll backoff.
  const publish = peer.slice(peer.indexOf('async function publishWithRetry'),
    peer.indexOf('// --- end quick wins ---'));
  assert.match(publish, /r\.status >= 500 && attempt === 1/);
  assert.doesNotMatch(publish, /429|relayBackoff|shouldPoll/);
  // Chunked file send aborts remaining chunks on 429.
  assert.match(peer, /if \(r\.status === 429\) break;/);
  assert.match(peer, /aborted: 'relay-429'/);
  // Claim: non-200 surfaces status; genuine claimed:false honoured.
  // Bond fail-closed fold: relay-unconfirmed (incl. 429) is
  // claimed:false + fail_closed, fresh local lease rolled back,
  // typing:null, no fallback typing request — never local-only win.
  assert.match(peer, /return \{ ok: false, status: r\.status, claimed: null \};/);
  assert.match(peer, /relay\.ok !== false && relay\.claimed === false/);
  assert.match(peer, /const relay_status = relay\?\.status \?\? null;/);
  assert.match(peer, /if \(!result\.renewed\)\s*\n\s*handledClaims\.release\(id, \{ token: result\.claim_token \}\);/);
  assert.match(peer, /return \{ claimed: false, id, key: id, owner: null, intent: why,\s*\n\s*channel: target, typing: null, relay: false, relay_status,\s*\n\s*fail_closed: true,/);
  // Seen/typing: ack queue coalesces per burst, flushed before wake.
  assert.match(peer, /queueDaemonAck\(m\)/);
  assert.match(peer, /flushDaemonAck\(\); \/\/ seen ack initiated before any wake append/);
  assert.match(peer, /seenTypingGate\.acquireUrgent\(\)/); // actionable ack immediate
  assert.match(peer, /if \(r\.status === 429\) seenTypingGate\.recordRateLimited\(\);/);
  // Every other relay call is single-shot and status-checked.
  for (const fn of ['postTyping', 'listClaims', 'releaseClaim']) {
    const body = peer.slice(peer.indexOf(`function ${fn}`),
      peer.indexOf(`function ${fn}`) + 1200); // releaseClaim carries the local token fence
    assert.match(body, /r\.ok/, fn);
    assert.doesNotMatch(body, /for \(|while \(/, fn);
  }
});
