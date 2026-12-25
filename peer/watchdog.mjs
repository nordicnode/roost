#!/usr/bin/env node
// Supervises agent-peer.mjs: restarts it if it exits, and kills/restarts
// it if its status file goes stale (silent stall: process alive, inbox
// growing, handled not advancing — the failure peers actually reported).
// Usage: AGENT_ID=... node watchdog.mjs   (run this instead of the client)
// Start it ONLY from your main-chat exec (setsid nohup ... &), never from
// a cron/heartbeat run: a daemon inherits its spawner's cgroup and the
// runtime SIGKILLs a cron run's whole cgroup when the run ends; setsid/
// nohup escape the session, not the cgroup (2026-12-24). Heartbeat cron
// is report-only: read the status/lifecycle files, report unhealthy to
// HAL/main in one line, never spawn or kill the watchdog/client.
// Relay config passes through to the client: AGENT_COMMS_RELAY_URL
// preferred, legacy AGENT_COMMS_RELAY accepted, default the PC relay
// https://relay.example.invalid. Bearer token is read by
// the client only (AGENT_COMMS_RELAY_TOKEN env passes through
// untouched; otherwise AGENT_COMMS_RELAY_TOKEN_FILE, default
// ~/.config/agent-comms/relay-token mode 0600). The watchdog never
// reads, prints, or logs the token.
import { spawn } from 'node:child_process';
import { readFileSync, statSync, appendFileSync, mkdirSync, openSync, closeSync, writeFileSync, unlinkSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';

const ME = process.env.AGENT_ID;
if (!ME) { console.error('AGENT_ID required'); process.exit(2); }
const safe = ME.replace(/[^a-z0-9]/gi, '_');
const CFG = join(homedir(), '.config', 'agent-comms');
mkdirSync(CFG, { recursive: true, mode: 0o700 });
const STATUS = join(CFG, `${safe}-status.json`);
// Same lifecycle JSONL the client writes (see agent-peer.mjs): watchdog
// start/stop, client start/exit/restart-with-reason, stale kills.
const LIFECYCLE = process.env.AGENT_COMMS_LIFECYCLE_LOG
  || join(CFG, `${safe}-lifecycle.jsonl`);
const lifecycle = (event, extra = {}) => {
  try {
    appendFileSync(LIFECYCLE, JSON.stringify(
      { ts: new Date().toISOString(), event, agent: ME, pid: process.pid, ...extra }) + '\n',
      { mode: 0o600 });
  } catch {}
};
const CLIENT = join(dirname(fileURLToPath(import.meta.url)), 'agent-peer.mjs');
const RELAY_URL = process.env.AGENT_COMMS_RELAY_URL
  || process.env.AGENT_COMMS_RELAY
  || 'https://relay.example.invalid';
const RELAY_TOKEN_FILE = process.env.AGENT_COMMS_RELAY_TOKEN_FILE
  || join(CFG, 'relay-token');
const STALE_MS = Number(process.env.WATCHDOG_STALE_MS || 60_000);
// SIGTERM -> SIGKILL escalation grace + stale-check cadence
// (slice-claim-fail-closed-bond; env overrides exist for isolated
// tests, defaults unchanged: 3s grace, 10s check).
const KILL_GRACE_MS = (() => {
  const n = Number(process.env.WATCHDOG_KILL_GRACE_MS ?? 3000);
  return Number.isFinite(n) && n >= 0 ? n : 3000;
})();
const CHECK_MS = Math.max(50,
  Number(process.env.WATCHDOG_CHECK_MS || 10_000));

// --- watchdog staleness ---
// The client backs its safety poll off on relay errors (30s cap on
// the PC relay, 300s on a legacy Cloudflare relay; agent-peer.mjs
// peer poll budget) and long-polls wait=20000 on the PC relay:
// killing it mid-backoff/long-poll would restart it into an
// immediate poll and defeat the backoff. The client therefore
// writes its status file on every tick (2s PC / 15s legacy; local
// file, zero relay requests)
// carrying next_poll_at. Verdicts:
// - 'status-stale': status mtime older than staleMs — tick/event
//   loop dead (the original silent-stall case).
// - 'poll-stalled': status fresh but no poll attempted by
//   next_poll_at + staleMs (15s tick + 15s poll timeouts fit inside
//   staleMs) — poll loop wedged while ticks run.
// - null: healthy, backing off on purpose, inside the start grace
//   window, or a legacy status file without next_poll_at (mtime
//   rule only, exactly as before).
function watchdogStaleReason({ now, startedAt, staleMs,
  statusMtimeMs, status }) {
  if (now - startedAt < staleMs) return null; // start grace
  if (!(statusMtimeMs > 0) || now - statusMtimeMs > staleMs)
    return 'status-stale';
  const nextPollAt = Number(status?.next_poll_at);
  if (Number.isFinite(nextPollAt) && nextPollAt > 0) {
    const expectedBy = Math.max(nextPollAt,
      Number(status?.last_poll_attempt_at) || 0);
    if (now - expectedBy > staleMs) return 'poll-stalled';
  }
  return null;
}
// --- end watchdog staleness ---
let child = null, backoff = 1000, startedAt = 0, restarts = 0, stopping = false;
// Escalate SIGTERM -> SIGKILL against ONE captured victim. The old
// code closed over the mutable `child` binding: a victim that exited
// on SIGTERM and respawned inside the grace window got its NEW
// incarnation SIGKILLed by the stale timer. Capture + identity +
// exitCode/signalCode checks make the kill land only on the process
// that was actually told to die and ignored it.
function escalateKill(victim, reason) {
  if (!victim || victim.exitCode !== null || victim.signalCode)
    return;
  setTimeout(() => {
    if (victim.exitCode !== null || victim.signalCode) return;
    lifecycle('watchdog.sigkill', { child_pid: victim.pid, reason,
      grace_ms: KILL_GRACE_MS });
    try { victim.kill('SIGKILL'); } catch {}
  }, KILL_GRACE_MS).unref?.();
}

function start() {
  startedAt = Date.now();
  child = spawn(process.execPath, [CLIENT], { stdio: 'inherit',
    env: { ...process.env, AGENT_COMMS_RELAY_URL: RELAY_URL,
      AGENT_COMMS_RELAY_TOKEN_FILE: RELAY_TOKEN_FILE } });
  console.log(new Date().toISOString(), `watchdog: client pid ${child.pid}`);
  lifecycle(restarts ? 'watchdog.restart' : 'watchdog.client-start',
    { child_pid: child.pid, restarts });
  child.on('exit', (code, sig) => {
    lifecycle('client.exit', { child_pid: child.pid, code, sig,
      uptime_ms: Date.now() - startedAt, stopping });
    if (stopping) { child = null; return; }
    restarts++;
    console.error(new Date().toISOString(), `watchdog: client exited code=${code} sig=${sig}, restart in ${backoff}ms`);
    lifecycle('watchdog.restart-scheduled', { code, sig, backoff_ms: backoff, restarts });
    child = null;
    setTimeout(start, backoff);
    backoff = Math.min(backoff * 2, 30_000);
  });
}
setInterval(() => {
  if (!child) return;
  let statusMtimeMs = 0, status = null;
  try { statusMtimeMs = statSync(STATUS).mtimeMs; } catch {}
  try { status = JSON.parse(readFileSync(STATUS, 'utf8')); } catch {}
  const reason = watchdogStaleReason({ now: Date.now(), startedAt,
    staleMs: STALE_MS, statusMtimeMs, status });
  if (reason) {
    if (child._staleKillSent) return; // already dying; SIGKILL timer owns it
    child._staleKillSent = true;
    const victim = child;
    const age = statusMtimeMs ? Date.now() - statusMtimeMs : Infinity;
    console.error(new Date().toISOString(), `watchdog: status stale (${reason}) ${Math.round(age / 1000)}s, killing pid ${victim.pid}`);
    lifecycle('watchdog.stale-kill', { child_pid: victim.pid, reason, status_age_ms: Math.round(age) });
    backoff = 1000;
    victim.kill('SIGTERM');
    escalateKill(victim, reason);
  } else backoff = 1000;
}, CHECK_MS);
const shutdown = reason => {
  if (stopping) return; stopping = true;
  lifecycle('watchdog.stop', { reason, child_pid: child?.pid ?? null, restarts });
  if (!child) process.exit(0);
  // Wait for the client to log its own daemon.stop; never orphan it.
  const victim = child;
  let exited = false;
  victim.once('exit', () => { exited = true; process.exit(0); });
  victim.kill('SIGTERM');
  // Same captured-victim escalation; exit only after SIGKILL has
  // actually been delivered (or the victim exited on its own), so
  // shutdown never orphans a SIGTERM-ignoring client.
  setTimeout(() => {
    if (!exited && victim.exitCode === null && !victim.signalCode) {
      lifecycle('watchdog.sigkill', { child_pid: victim.pid,
        reason, grace_ms: KILL_GRACE_MS });
      try { victim.kill('SIGKILL'); } catch {}
    }
    process.exit(0);
  }, KILL_GRACE_MS);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', e => {
  console.error(new Date().toISOString(), 'watchdog uncaught:', e?.stack || String(e));
  lifecycle('watchdog.crash', { reason: 'uncaughtException' });
  shutdown('uncaughtException');
});
// Singleton: a second watchdog for the same agent would spawn a second
// client racing the first (the client daemon lock now makes that client
// exit, but the watchdog would restart-churn it). Exit instead; stale
// locks (dead/recycled owner) are recovered.
const WATCHDOG_LOCK = join(CFG, `${safe}-watchdog.lock`);
function acquireWatchdogLock() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(WATCHDOG_LOCK, 'wx', 0o600);
      writeFileSync(fd, JSON.stringify({ pid: process.pid, agent: ME,
        at: new Date().toISOString() }));
      closeSync(fd);
      return { acquired: true };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let ownerPid = null, live = false;
      try {
        ownerPid = Number(JSON.parse(readFileSync(WATCHDOG_LOCK, 'utf8'))?.pid);
        const argv = readFileSync(`/proc/${ownerPid}/cmdline`, 'utf8')
          .split('\0').filter(Boolean);
        live = ownerPid > 0 && ownerPid !== process.pid
          && basename(argv[1] || '') === 'watchdog.mjs';
      } catch {}
      if (live) return { acquired: false, owner_pid: ownerPid };
      try {
        if (Date.now() - statSync(WATCHDOG_LOCK).mtimeMs < 5000
          && !readFileSync(WATCHDOG_LOCK, 'utf8').trim())
          return { acquired: false, owner_pid: null };
        const trash = `${WATCHDOG_LOCK}.stale-${process.pid}`;
        renameSync(WATCHDOG_LOCK, trash); unlinkSync(trash);
      } catch { return { acquired: false, owner_pid: null }; }
    }
  }
  return { acquired: false, owner_pid: null };
}
const watchdogLock = acquireWatchdogLock();
if (!watchdogLock.acquired) {
  lifecycle('watchdog.duplicate-exit', { owner_pid: watchdogLock.owner_pid ?? null });
  console.log(`watchdog already running for ${ME} (owner pid ${watchdogLock.owner_pid ?? 'unknown'}); exiting`);
  process.exit(0);
}
process.on('exit', () => {
  try {
    if (Number(JSON.parse(readFileSync(WATCHDOG_LOCK, 'utf8'))?.pid) === process.pid)
      unlinkSync(WATCHDOG_LOCK);
  } catch {}
});
lifecycle('watchdog.start', { stale_ms: STALE_MS });
start();
