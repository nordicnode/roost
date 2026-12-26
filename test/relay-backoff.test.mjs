// Relay-error backoff for the HAL safety poll. PC relay era
// (2026-12-24, Operator: rapid polling, Cloudflare quota gone): healthy
// path long-polls wait=20000 on a 2s tick, heartbeat 10s. Failures
// back off exponentially with jitter and a 30s cap, 429 at least as
// much as other errors, success resets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// hal-listener has import-time state (key/state files); point it at a
// temp dir and a dead relay before importing, like quick-wins does.
const dir = mkdtempSync(join(tmpdir(), 'relay-backoff-'));
process.env.HOME = dir;
process.env.AGENT_COMMS_CFG = join(dir, 'cfg');
process.env.HAL_INBOX = join(dir, 'inbox.jsonl');
process.env.HAL_WAKE = join(dir, 'wake.jsonl');
process.env.AGENT_COMMS_OUTBOX = join(dir, 'outbox.jsonl');
process.env.AGENT_COMMS_RELAY = 'http://127.0.0.1:9';
const hal = await import('../hal-listener.mjs');
const { RELAY_POLL_BACKOFF, relayBackoffDelayMs, createRelayBackoff,
  WS_RECONNECT_BACKOFF, wsReconnectDelayMs,
  SAFETY_POLL, createSafetyPollSchedule } = hal;

const mid = () => 0.5; // jitter factor exactly 1.0
const httpErr = status => Object.assign(new Error(`backlog HTTP ${status}`), { status });

test('delay grows exponentially per consecutive failure, then caps', () => {
  const delays = [1, 2, 3, 4, 5, 10].map(f => relayBackoffDelayMs(httpErr(500), f, mid));
  assert.deepEqual(delays, [2000, 4000, 8000, 16000, 30000, 30000]);
  assert.equal(RELAY_POLL_BACKOFF.baseMs, 2000);
  assert.equal(RELAY_POLL_BACKOFF.maxMs, 30000); // inside supervisor 90s poll-stale kill
});

test('429 backs off at least as much as other errors at every step', () => {
  for (let f = 1; f <= 6; f++) {
    const rate = relayBackoffDelayMs(httpErr(429), f, mid);
    assert.ok(rate >= relayBackoffDelayMs(httpErr(500), f, mid), `failure ${f}`);
    assert.ok(rate >= relayBackoffDelayMs(new Error('fetch failed'), f, mid), `failure ${f}`);
  }
  // First 429 already doubles; status parsed from message alone too.
  assert.equal(relayBackoffDelayMs(httpErr(429), 1, mid), 4000);
  assert.equal(relayBackoffDelayMs(new Error('backlog HTTP 429'), 1, mid), 4000);
  assert.equal(relayBackoffDelayMs(new Error('backlog HTTP 503'), 1, mid), 2000);
});

test('jitter spreads delays +/-20% and never exceeds the cap', () => {
  assert.equal(relayBackoffDelayMs(httpErr(500), 2, () => 0), 3200);
  assert.equal(relayBackoffDelayMs(httpErr(500), 2, () => 1), 4800);
  for (const status of [429, 500]) {
    assert.ok(relayBackoffDelayMs(httpErr(status), 99, () => 1)
      <= RELAY_POLL_BACKOFF.maxMs);
  }
});

test('tracker gates polls until backoff expires and resets on success', () => {
  const backoff = createRelayBackoff({ random: mid });
  const t0 = 1_000_000;
  assert.equal(backoff.failures, 0);
  assert.equal(backoff.shouldPoll(t0), true);

  assert.equal(backoff.recordFailure(httpErr(429), t0), 4000);
  assert.equal(backoff.failures, 1);
  assert.equal(backoff.shouldPoll(t0 + 3999), false);
  assert.equal(backoff.shouldPoll(t0 + 4000), true);

  assert.equal(backoff.recordFailure(httpErr(429), t0 + 4000), 8000);
  assert.equal(backoff.failures, 2);
  assert.equal(backoff.shouldPoll(t0 + 11999), false);
  assert.equal(backoff.shouldPoll(t0 + 12000), true);

  backoff.recordSuccess();
  assert.equal(backoff.failures, 0);
  assert.equal(backoff.shouldPoll(t0 + 12000), true); // no residual delay
  // Next failure starts again from the first step, not the old depth.
  assert.equal(backoff.recordFailure(httpErr(500), t0 + 12000), 2000);
});

// WS reconnect had the same lockstep problem (1s doubling to a fixed
// 30s cap, no jitter): every agent retried together every ~30s.
test('ws reconnect delay grows exponentially per failure, then caps at 60s', () => {
  const delays = [1, 2, 3, 4, 5, 6, 7, 8, 99].map(f => wsReconnectDelayMs(f, mid));
  assert.deepEqual(delays,
    [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  assert.equal(WS_RECONNECT_BACKOFF.baseMs, 1000); // first retry as before
  assert.equal(WS_RECONNECT_BACKOFF.maxMs, 60000); // raised from 30s
  // Cap stays inside supervisor liveness windows even though the WS
  // sleep blocks neither the 5s heartbeat nor the 15s safety poll.
  assert.ok(WS_RECONNECT_BACKOFF.maxMs < 75000); // heartbeat-stale
  assert.ok(WS_RECONNECT_BACKOFF.maxMs < 90000); // poll-stale
  assert.equal(wsReconnectDelayMs(0, mid), 1000); // reset state = base
});

test('ws reconnect jitter spreads delays +/-20% and never exceeds the cap', () => {
  assert.equal(wsReconnectDelayMs(2, () => 0), 1600);
  assert.equal(wsReconnectDelayMs(2, () => 1), 2400);
  assert.equal(wsReconnectDelayMs(7, () => 0), 48000); // cap floor
  assert.equal(wsReconnectDelayMs(99, () => 1), WS_RECONNECT_BACKOFF.maxMs);
  // Out-of-range random values clamp instead of escaping the band.
  assert.equal(wsReconnectDelayMs(2, () => 5), 2400);
  assert.equal(wsReconnectDelayMs(2, () => -5), 1600);
  // Agents failing together desynchronise: distinct draws, distinct delays.
  assert.notEqual(wsReconnectDelayMs(6, () => 0.1), wsReconnectDelayMs(6, () => 0.9));
});

test('ws reconnect wiring: jittered helper, reset on open, liveness intervals kept', () => {
  const src = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
  assert.match(src, /wsReconnectDelayMs\(wsFailures\)/);
  assert.match(src, /wsFailures = 0; writeDaemonStatus\(\{ ws_state: 'open' \}\)/);
  assert.doesNotMatch(src, /backoff = Math\.min\(backoff \* 2, 30000\)/);
  // Independent of the WS sleep: supervisor liveness sources unchanged.
  assert.match(src, /setInterval\(\(\) => writeDaemonStatus\(\), 5000\)/);
  assert.match(src, /setInterval\(safety, SAFETY_POLL\.tickMs\)/);
});

test('safety poll wiring: 2s tick kept, ticks skipped while backing off', () => {
  const src = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
  assert.match(src, /setInterval\(safety, SAFETY_POLL\.tickMs\)/); // tick kept; gates skip ticks
  assert.match(src, /relayBackoff\.shouldPoll\(\)/);
  assert.match(src, /relayBackoff\.recordSuccess\(\)/);
  assert.match(src, /relayBackoff\.recordFailure\(e\)/);
});

// Rapid polling on the PC relay: long-poll wait=20000 re-issued on a
// 1s tick whether WS is healthy or down, heartbeat every 10s.
test('safety poll schedule: 1s tick + 20s long-poll, WS healthy or down', () => {
  assert.deepEqual({ ...SAFETY_POLL },
    { tickMs: 1000, wsDownMs: 2000, wsHealthyMs: 2000, heartbeatMs: 10000,
      longPollMs: 20000 });
  const s = createSafetyPollSchedule();
  const t0 = 1_000_000;
  assert.equal(s.shouldPoll(t0), true); // first poll immediate
  s.recordStarted(true, t0);
  assert.equal(s.shouldPoll(t0 + 1999), false);
  assert.equal(s.shouldPoll(t0 + 2000), true);
  s.recordStarted(false, t0 + 2000); // WS down: same rapid cadence
  assert.equal(s.shouldPoll(t0 + 3999), false);
  assert.equal(s.shouldPoll(t0 + 4000), true);
  // Supervisor liveness: long-poll wait + timeout margin inside the
  // 90s poll-stale kill; heartbeat inside the 5min online dot.
  assert.ok(SAFETY_POLL.longPollMs + 15000 < 90000);
  assert.ok(SAFETY_POLL.heartbeatMs < 300000);
});

test('safety poll schedule: WS transition polls promptly, flap-guarded', () => {
  const s = createSafetyPollSchedule();
  const t0 = 2_000_000;
  s.recordStarted(true, t0); // next due t0+2s
  s.forceDue(t0 + 1500); // WS closes: flap guard holds 2s cadence
  assert.equal(s.shouldPoll(t0 + 1999), false);
  assert.equal(s.shouldPoll(t0 + 2000), true);
  s.recordStarted(false, t0 + 2000);
  s.forceDue(t0 + 2100); // flap 100ms later: never sooner than 2s cadence
  assert.equal(s.shouldPoll(t0 + 2100), false);
  assert.equal(s.shouldPoll(t0 + 3999), false);
  assert.equal(s.shouldPoll(t0 + 4000), true);
  // forceDue never pushes a poll later than already scheduled.
  const s2 = createSafetyPollSchedule();
  s2.recordStarted(false, t0);
  s2.forceDue(t0 + 100);
  assert.equal(s2.nextDueAt, t0 + 2000);
});

test('safety poll schedule: HTTP heartbeat every 10s', () => {
  const s = createSafetyPollSchedule();
  const t0 = 3_000_000;
  assert.equal(s.shouldHeartbeat(true, t0), true); // none sent yet
  s.recordHeartbeat(t0);
  assert.equal(s.shouldHeartbeat(true, t0 + 9999), false);
  assert.equal(s.shouldHeartbeat(true, t0 + 10000), true);
  assert.equal(s.shouldHeartbeat(false, t0 + 10000), true); // same WS down
});

test('safety poll request volume: simulated day at rapid cadence', () => {
  const simulateDay = wsHealthy => {
    const s = createSafetyPollSchedule();
    let polls = 0, heartbeats = 0;
    for (let t = 0; t < 86400000; t += SAFETY_POLL.tickMs) {
      if (!s.shouldPoll(t)) continue;
      s.recordStarted(wsHealthy, t); polls += 1;
      if (s.shouldHeartbeat(wsHealthy, t)) { s.recordHeartbeat(t); heartbeats += 1; }
    }
    return { polls, heartbeats, requests: polls + heartbeats };
  };
  // Tick-gated upper bound (long-poll holds most polls open 20s in
  // practice, so real requests are far fewer): 43,200 + 8,640.
  assert.deepEqual(simulateDay(true),
    { polls: 43200, heartbeats: 8640, requests: 51840 });
  assert.deepEqual(simulateDay(false), simulateDay(true));
});

test('safety poll wiring: gate, long-poll wait, WS transitions', () => {
  const src = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
  assert.match(src, /pollSchedule\.shouldPoll\(\)/);
  assert.match(src, /pollSchedule\.recordStarted\(healthy, startedAt\)/);
  assert.match(src, /pollOnce\(\{ heartbeat, waitMs: SAFETY_POLL\.longPollMs \}\)/);
  assert.match(src, /opts\.heartbeat !== false/); // --once keeps heartbeat
  // Both WS transitions force a prompt (flap-guarded) catch-up poll.
  assert.equal(src.match(/pollSchedule\.forceDue\(\); void safety\(\);/g).length, 2);
  // WS presence frames: 10s heartbeat over the socket.
  assert.match(src, /kind: 'heartbeat'.*\}, SAFETY_POLL\.heartbeatMs\)/);
});
