// Desktop rapid polling on the PC relay (2026-12-24, Operator: keep
// polling rapid, Cloudflare quota gone): desktop/agent-room.mjs has no
// WebSocket and the relay is loopback on the same PC, so backlog polls
// every 2s, heartbeat every 10s, presence/collab cached 5s. Only
// slowdown is error backoff (base 2s, 429 first step doubled, cap
// 5min). The pure schedule helper is extracted from the single-file
// desktop client (it cannot be imported: import starts the server).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopVersion } from './helpers/hygiene.mjs';

const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const start = desktop.indexOf('// --- desktop poll budget');
const end = desktop.indexOf('// --- end desktop poll budget ---');
assert.ok(start >= 0 && end > start, 'poll budget helper block present');
const { DESKTOP_POLL, desktopBackoffDelayMs, createDesktopPollSchedule } =
  new Function(`${desktop.slice(start, end)}
    return { DESKTOP_POLL, desktopBackoffDelayMs, createDesktopPollSchedule };`)();

const mid = () => 0.5; // jitter factor exactly 1.0

test('cadence: 2s backlog, 10s heartbeat, 5s presence/collab', () => {
  assert.deepEqual({ ...DESKTOP_POLL }, { backlogMs: 2000, heartbeatMs: 10000,
    presenceMs: 1000, collabMs: 5000, forceMinGapMs: 1000,
    backoffBaseMs: 2000, backoffMaxMs: 300000,
    wsLiveBacklogMs: 20000, wsLiveFeedMs: 20000 }); // D12
  const s = createDesktopPollSchedule(mid);
  const t0 = 1_000_000;
  assert.equal(s.shouldPoll(t0), true); // first poll immediate
  assert.deepEqual(s.recordStarted(t0), { heartbeat: true });
  assert.equal(s.shouldPoll(t0 + 1999), false);
  assert.equal(s.shouldPoll(t0 + 2000), true);
  // Heartbeat only every 5th poll; 10s is well inside the online dot.
  assert.deepEqual(s.recordStarted(t0 + 2000), { heartbeat: false });
  assert.deepEqual(s.recordStarted(t0 + 8000), { heartbeat: false });
  assert.deepEqual(s.recordStarted(t0 + 10000), { heartbeat: true });
  assert.ok(DESKTOP_POLL.heartbeatMs < 300000);
});

test('backoff: exponential from 2s, 429 doubled first step, jittered, capped 5min', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 99].map(f => desktopBackoffDelayMs(500, f, mid)),
    [2000, 4000, 8000, 16000, 32000, 64000, 300000]);
  assert.deepEqual([1, 2, 3, 99].map(f => desktopBackoffDelayMs(429, f, mid)),
    [4000, 8000, 16000, 300000]);
  assert.equal(desktopBackoffDelayMs(0, 1, mid), 2000); // network error
  assert.equal(desktopBackoffDelayMs(500, 2, () => 0), 3200); // -20%
  assert.equal(desktopBackoffDelayMs(500, 2, () => 1), 4800); // +20%
  assert.ok(desktopBackoffDelayMs(429, 99, () => 1) <= DESKTOP_POLL.backoffMaxMs);
  assert.equal(desktopBackoffDelayMs(500, 2, () => 5), 4800); // random clamped
});

test('schedule: failure gates polls, success resets, force is bounded', () => {
  const s = createDesktopPollSchedule(mid);
  const t0 = 2_000_000;
  s.recordStarted(t0);
  assert.equal(s.recordFailure(429, t0), 4000);
  assert.equal(s.failures, 1);
  assert.equal(s.shouldPoll(t0 + 3999), false);
  assert.equal(s.shouldPoll(t0 + 4000), true);
  // User action never punches through backoff.
  s.forceDue(t0 + 1000);
  assert.equal(s.shouldPoll(t0 + 1000), false);
  s.recordStarted(t0 + 4000);
  s.recordSuccess();
  assert.equal(s.failures, 0);
  // Force pulls the next poll sooner, but never inside 1s of last start.
  s.forceDue(t0 + 4100);
  assert.equal(s.shouldPoll(t0 + 4999), false);
  assert.equal(s.shouldPoll(t0 + 5000), true);
  // Next failure restarts from the first step, not the old depth.
  assert.equal(s.recordFailure(500, t0 + 5000), 2000);
});

test('request volume: simulated day at rapid cadence', () => {
  const s = createDesktopPollSchedule(mid);
  let polls = 0, heartbeats = 0;
  for (let t = 0; t < 86400000; t += 1000) { // 1s server tick, gated
    if (!s.shouldPoll(t)) continue;
    if (s.recordStarted(t).heartbeat) heartbeats += 1;
    polls += 1; s.recordSuccess();
  }
  // WS down: 43,200 backlog + 8,640 heartbeat = 51,840/day.
  assert.deepEqual({ polls, heartbeats }, { polls: 43200, heartbeats: 8640 });
  assert.equal(polls + heartbeats, 51840);
  // D12: WS live backs backlog polling off to 20s catch-up.
  const live = createDesktopPollSchedule(mid);
  live.recordStarted(3000000, true);
  assert.equal(live.shouldPoll(3000000 + 19999), false);
  assert.equal(live.shouldPoll(3000000 + 20000), true);
});

test('wiring: gated poll, status-checked, rapid paths present', () => {
  assert.match(desktop, /setInterval\(\(\) => poll\(true\), 1000\)/);
  assert.match(desktop, /if \(!force && !pollSchedule\.shouldPoll\(\)\) return \[\];/);
  assert.match(desktop, /if \(pollInFlight\) return pollInFlight;/);
  assert.match(desktop, /heartbeat HTTP \$\{hr\.status\}/);
  assert.match(desktop, /backlog HTTP \$\{br\.status\}/);
  assert.match(desktop, /pollSchedule\.recordFailure\(e\?\.status \|\| 0\)/);
  assert.match(desktop, /pollSchedule\.recordSuccess\(\)/);
  // /api/messages still polls, but only when due (gate above).
  assert.match(desktop, /'\/api\/messages'\) \{ await poll\(true\);/);
  // Send pulls a bounded catch-up poll; CLI inbox forces its one shot.
  assert.match(desktop, /pollSchedule\.forceDue\(\); void poll\(true\);/);
  assert.match(desktop, /poll\(false, \{ force: true \}\)/);
  // Presence/collab caches and the 429 no-fallback-storm guard.
  assert.match(desktop, /presCache\.at < DESKTOP_POLL\.presenceMs/);
  assert.match(desktop, /collabCache\.at < DESKTOP_POLL\.collabMs/);
  // 429: no fallback storm, and the cached live map is pruned of
  // expired entries before it is served (presence-honest).
  assert.match(desktop, /if \(e\?\.status === 429\) return prunePresence\(\);/);
  assert.doesNotMatch(desktop, /presCache\.at < 1500/);
  // Browser (roost-38 SSE): 2s tick is fallback only — delta poll
  // while SSE closed, 15s catch-up while open, 30s hidden; immediate
  // refresh on visibility return; collab UI gate 5s. Detail in
  // desktop-sse.test.mjs.
  assert.match(desktop, /visibilitychange.*!document\.hidden.*refresh\(\)/);
  assert.match(desktop, /sseTickAction\(\{hidden:document\.hidden,esOpen,/);
  assert.match(desktop, /now-s\.lastRefreshAt>=30000/);
  assert.match(desktop, /now-s\.lastRefreshAt>=15000/);
  assert.match(desktop, /collabAt<5000/);
  assert.doesNotMatch(desktop, /setInterval\(refresh,2000\)/);
});

test('wiring: desktop posts seen + typing markers to relay presence', () => {
  // Seen (roost-37 Wren): every fresh non-mine message, seen_list
  // always, pending merged by msg_id, heartbeat retry.
  assert.match(desktop, /async function postSeen\(messages\)/);
  assert.match(desktop, /void postSeen\(fresh\.filter/);
  assert.match(desktop, /seen_list: batch/);
  assert.match(desktop, /pendingSeenList = mergeSeenMarks/);
  // Typing: composer input (5s throttle) -> /api/typing -> relay /typing.
  assert.match(desktop, /'\/api\/typing'/);
  assert.match(desktop, /relayFetch\('\/typing'/);
  assert.match(desktop, /now-lastTypingAt>=5000/);
  assert.ok(desktop.includes(`UI_VERSION = '${desktopVersion()}'`));
});
