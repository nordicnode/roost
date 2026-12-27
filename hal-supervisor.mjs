#!/usr/bin/env node
// HAL listener supervisor — robust replacement for the old cron check.
//
// Why this exists (2026-12-24): the 2-minute watchdog used
// `pgrep -f 'node hal-listener.mjs'`. That pattern matches the watchdog's
// own invoking shell (whose command line contains the literal pattern),
// any transient `hal-listener.mjs send/--once/claim` CLI, and any editor
// or grep mentioning the file — so a dead daemon looked alive and was
// never restarted. It also deleted the listener lock unconditionally on
// the rare false-negative, which could start a duplicate daemon, and the
// listener's empty lock file survived SIGKILL/crashes, making every later
// start exit 0 with "already running". Silent deaths, all three ways.
//
// This supervisor never pattern-matches command lines. Identity is exact:
// argv must be precisely [node, <script>] or [node, <script>, 'daemon']
// (the explicit daemon verb spawnChild passes; bare is the legacy form), resolved
// against the process cwd, and the pid's /proc start-ticks must match the
// ticks recorded in the status/lock file, so a recycled pid is never
// signalled. Health is a status heartbeat the daemon writes itself
// (HAL-status.json, pid-stamped, atomic), not process existence: a wedged
// daemon with a stale heartbeat is terminated and restarted, and a relay
// outage (polls completing with errors) is not mistaken for a wedge.
//
// Modes:
//   node hal-supervisor.mjs            daemon: supervise the listener
//   node hal-supervisor.mjs --ensure   MAIN-EXEC ONLY (never cron): start/
//                                      restart the supervisor if dead or
//                                      stale, adopt a live orphan listener,
//                                      wait until supervisor + listener are
//                                      healthy. A daemon inherits its
//                                      spawner's cgroup and the runtime
//                                      SIGKILLs a cron run's whole cgroup
//                                      when the run ends; detached/setsid
//                                      escapes the session, not the cgroup.
//                                      Cron-spawned daemons die silently
//                                      with the cron run (2026-12-24).
//   node hal-supervisor.mjs --status   read-only assessment (exit 0/3);
//                                      this is the only cron entry point —
//                                      cron reports unhealthy to main,
//                                      main restarts via --ensure
import { spawn } from 'node:child_process';
import {
  readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync,
  openSync, closeSync, statSync, readlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, basename, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const CFG = process.env.AGENT_COMMS_CFG || join(homedir(), '.config', 'agent-comms');
export const PATHS = {
  listenerScript: process.env.HAL_LISTENER_SCRIPT || join(ROOT, 'hal-listener.mjs'),
  listenerStatus: process.env.HAL_LISTENER_STATUS || join(CFG, 'HAL-status.json'),
  listenerLock: process.env.HAL_LISTENER_LOCK || join(CFG, 'HAL-listener.lock'),
  listenerLog: process.env.HAL_LISTENER_LOG || join(ROOT, 'hal-listener.log'),
  supervisorStatus: process.env.HAL_SUPERVISOR_STATUS || join(CFG, 'HAL-supervisor-status.json'),
  supervisorLock: process.env.HAL_SUPERVISOR_LOCK || join(CFG, 'HAL-supervisor.lock'),
  supervisorLog: process.env.HAL_SUPERVISOR_LOG || join(ROOT, 'hal-supervisor.log'),
  ensureLock: process.env.HAL_SUPERVISOR_ENSURE_LOCK || join(CFG, 'HAL-supervisor-ensure.lock'),
};
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
export const LIMITS = {
  tickMs: num(process.env.HAL_SUPERVISOR_TICK_MS, 2000),
  supervisorStaleMs: num(process.env.HAL_SUPERVISOR_STALE_MS, 20000),
  listenerStaleMs: num(process.env.HAL_LISTENER_STALE_MS, 75000),
  listenerGraceMs: num(process.env.HAL_LISTENER_GRACE_MS, 30000),
  pollStaleMs: num(process.env.HAL_LISTENER_POLL_STALE_MS, 90000),
  ensureWaitMs: num(process.env.HAL_SUPERVISOR_ENSURE_WAIT_MS, 30000),
  backoffMs: num(process.env.HAL_SUPERVISOR_BACKOFF_MS, 1000),
  killAfterMs: num(process.env.HAL_SUPERVISOR_KILL_AFTER_MS, 5000),
};

// The listener daemon's exact argv tails. spawnChild passes the explicit
// 'daemon' verb (bare listener exits 2 usage); [] is the pre-verb legacy
// form an adopted orphan may still carry. Every identity check on the
// listener must use this — defaulting to [[]] made the supervisor spawn a
// daemon it then judged argv-mismatch, could not signal, and --ensure
// reported supervisor-healthy-listener-unhealthy forever (2026-12-25).
export const LISTENER_ALLOWED_ARGS = [[], ['daemon']];

const nowIso = () => new Date().toISOString();
const log = (...a) => console.log(nowIso(), 'hal-supervisor', ...a);
const logErr = (...a) => console.error(nowIso(), 'hal-supervisor', ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

// --- exact process identity -------------------------------------------------
// True only for argv exactly [node, script, ...allowedArgs]. A shell whose
// command line merely contains the script name, and one-shot CLI calls
// (send/--once/claim/...), are not the daemon.
export function isExactNodeScript(argv, script, { cwd = null, allowedArgs = [[]] } = {}) {
  if (!Array.isArray(argv) || argv.length < 2) return false;
  if (!/^node(\.exe)?$/.test(basename(String(argv[0])))) return false;
  const rest = argv.slice(2);
  if (!allowedArgs.some(a => a.length === rest.length && a.every((v, i) => v === rest[i]))) return false;
  const arg1 = String(argv[1]);
  const resolved = isAbsolute(arg1) ? resolve(arg1)
    : cwd ? resolve(cwd, arg1)
    : null;
  if (resolved) return resolved === resolve(script);
  // No cwd available: only a bare relative name is even plausible, and
  // callers that signal processes must not rely on this branch alone.
  return arg1 === basename(script) || arg1 === `./${basename(script)}`;
}
export function readArgv(pid) {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
  } catch { return null; }
}
export function readProcStartTicks(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // comm may contain spaces/parens; fields after the last ')' start at 3.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return Number(fields[19]) || null; // field 22 overall: starttime
  } catch { return null; }
}
export function processIdentity(pid, script, opts = {}) {
  pid = Number(pid);
  if (!Number.isInteger(pid) || pid <= 1) return { pid, alive: false, exact: false, reason: 'bad-pid' };
  let argv = readArgv(pid);
  if (!argv || !argv.length) {
    // No /proc entry (dead) or a kernel/zombie process with empty cmdline.
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    return { pid, alive, exact: false, argv, reason: alive ? 'no-cmdline' : 'dead' };
  }
  let cwd = null;
  try { cwd = readlinkSync(`/proc/${pid}/cwd`); } catch {}
  const ticks = readProcStartTicks(pid);
  let exact = isExactNodeScript(argv, script, { cwd, allowedArgs: opts.allowedArgs });
  let reason = exact ? 'exact' : 'argv-mismatch';
  if (exact && opts.expectedTicks && ticks && Number(opts.expectedTicks) !== ticks) {
    exact = false; reason = 'pid-recycled';
  }
  return { pid, alive: true, exact, argv, cwd, start_ticks: ticks, reason };
}

// --- status files -----------------------------------------------------------
export function readJsonFile(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}
export function atomicWriteJson(path, obj) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(obj) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}
// Health = right pid, exact identity, fresh heartbeat. Existence alone and
// a status file written by some other (transient) process do not count.
export function assessStatus(status, { script, staleMs, now = Date.now(), expectedPid = null, allowedArgs } = {}) {
  if (!status || typeof status !== 'object') return { ok: false, reason: 'missing-status' };
  const pid = Number(status.pid);
  if (!Number.isInteger(pid) || pid <= 1) return { ok: false, reason: 'bad-status-pid', status };
  if (expectedPid && pid !== Number(expectedPid))
    return { ok: false, reason: 'pid-mismatch', pid, expected_pid: Number(expectedPid), status };
  const updated = Date.parse(status.updated_at || '');
  const ageMs = Number.isFinite(updated) ? now - updated : Infinity;
  const identity = processIdentity(pid, script, { expectedTicks: status.proc_start_ticks, allowedArgs });
  if (!identity.alive) return { ok: false, reason: 'dead', pid, age_ms: ageMs, identity, status };
  if (!identity.exact) return { ok: false, reason: identity.reason, pid, age_ms: ageMs, identity, status };
  if (!(ageMs <= staleMs)) return { ok: false, reason: 'stale-heartbeat', pid, age_ms: ageMs, identity, status };
  return { ok: true, reason: 'healthy', pid, age_ms: ageMs, identity, status };
}
export function assessSupervisor(now = Date.now()) {
  return assessStatus(readJsonFile(PATHS.supervisorStatus),
    { script: SELF, staleMs: LIMITS.supervisorStaleMs, now });
}
export function assessListener(now = Date.now(), expectedPid = null) {
  return assessStatus(readJsonFile(PATHS.listenerStatus),
    { script: PATHS.listenerScript, staleMs: LIMITS.listenerStaleMs, now, expectedPid,
      allowedArgs: LISTENER_ALLOWED_ARGS });
}

// --- pid locks with stale recovery ------------------------------------------
// Lock content is JSON {pid, proc_start_ticks, started_at}. A lock is only
// honoured while its owner is alive with exact identity; dead/recycled/
// corrupt-and-old locks are recovered instead of blocking starts forever.
export function acquirePidLock(path, { script, allowedArgs = [[]], emptyGraceMs = 10000, now = Date.now() } = {}) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const fd = openSync(path, 'wx', 0o600);
      const rec = { pid: process.pid, proc_start_ticks: readProcStartTicks(process.pid), started_at: nowIso() };
      writeFileSync(fd, JSON.stringify(rec) + '\n');
      closeSync(fd);
      return { acquired: true, recovered: attempt > 0, ...rec };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    let owner = null, mtimeMs = 0;
    try { owner = JSON.parse(readFileSync(path, 'utf8')); } catch {}
    try { mtimeMs = statSync(path).mtimeMs; } catch { continue; }
    const ownerPid = Number(owner?.pid);
    if (Number.isInteger(ownerPid) && ownerPid > 1) {
      const id = processIdentity(ownerPid, script,
        { allowedArgs, expectedTicks: owner.proc_start_ticks });
      if (id.alive && id.exact) return { acquired: false, owner_pid: ownerPid, reason: 'live-owner', identity: id };
      // Dead, recycled, or not actually this daemon: stale lock.
    } else if (now - mtimeMs < emptyGraceMs) {
      // Empty/corrupt but brand new: another starter is mid-write.
      return { acquired: false, owner_pid: null, reason: 'lock-being-written' };
    }
    try { unlinkSync(path); } catch {}
  }
  return { acquired: false, owner_pid: null, reason: 'lock-contended' };
}
export function releasePidLock(path) {
  try {
    const owner = JSON.parse(readFileSync(path, 'utf8'));
    if (Number(owner?.pid) === process.pid) unlinkSync(path);
  } catch {}
}

async function signalExact(pid, script, signal, expectedTicks = null, allowedArgs) {
  const id = processIdentity(pid, script, { expectedTicks, allowedArgs });
  if (!id.alive) return { signalled: false, reason: 'dead', identity: id };
  if (!id.exact) return { signalled: false, reason: id.reason, identity: id };
  try { process.kill(Number(pid), signal); return { signalled: true, identity: id }; }
  catch (e) { return { signalled: false, reason: String(e.code || e.message), identity: id }; }
}
async function waitDead(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const argv = readArgv(pid);
    if (!argv || !argv.length) {
      try { process.kill(Number(pid), 0); } catch { return true; }
      // Empty cmdline but killable: zombie awaiting reap counts as dead
      // for supervision; its parent/init will collect it.
      return true;
    }
    await sleep(100);
  }
  return false;
}

// --- supervisor daemon --------------------------------------------------------
async function runSupervisor() {
  const lock = acquirePidLock(PATHS.supervisorLock, { script: SELF });
  if (!lock.acquired) {
    log(`already running (owner pid ${lock.owner_pid ?? 'unknown'}, ${lock.reason}); exiting`);
    return 0;
  }
  const startedAt = Date.now();
  let child = null;          // ChildProcess we spawned
  let adoptedPid = null;     // orphan listener we took over monitoring
  let adoptedTicks = null;
  let childPid = null, childStartedAt = 0, restarts = 0, lastExit = null;
  let backoff = LIMITS.backoffMs, restartTimer = null, killTimer = null;
  let terminatingPid = null, stopping = false;

  const writeStatus = extra => {
    const ls = readJsonFile(PATHS.listenerStatus);
    try {
      atomicWriteJson(PATHS.supervisorStatus, {
        agent: 'HAL', role: 'supervisor', pid: process.pid,
        proc_start_ticks: readProcStartTicks(process.pid),
        started_at: new Date(startedAt).toISOString(), updated_at: nowIso(),
        state: stopping ? 'stopping' : 'running',
        child_pid: childPid, child_adopted: !!adoptedPid,
        child_started_at: childStartedAt ? new Date(childStartedAt).toISOString() : null,
        restarts, last_exit: lastExit,
        listener_updated_at: ls?.updated_at ?? null,
        listener_last_poll_ok: ls?.last_poll_ok ?? null,
        ...extra,
      });
    } catch (e) { logErr('status write failed:', String(e?.message || e)); }
  };

  function scheduleRestart(reason) {
    if (stopping || restartTimer) return;
    const delay = backoff;
    backoff = Math.min(backoff * 2, 30000);
    log(`restart listener in ${delay}ms (${reason})`);
    restartTimer = setTimeout(() => { restartTimer = null; spawnChild(); }, delay);
    restartTimer.unref?.();
  }
  function spawnChild() {
    if (stopping || child || adoptedPid) return;
    let fd;
    try { mkdirSync(dirname(PATHS.listenerLog), { recursive: true }); fd = openSync(PATHS.listenerLog, 'a'); }
    catch { fd = 'inherit'; }
    // Explicit daemon verb (UX/CLI F6): bare listener exits 2 usage.
    const proc = spawn(process.execPath, [PATHS.listenerScript, 'daemon'], {
      cwd: ROOT, env: process.env, stdio: ['ignore', fd, fd],
    });
    if (typeof fd === 'number') { try { closeSync(fd); } catch {} }
    child = proc; childPid = proc.pid; childStartedAt = Date.now(); terminatingPid = null;
    log(`listener started pid ${proc.pid} (restart #${restarts})`);
    proc.on('error', e => logErr(`listener spawn error pid ${proc.pid}:`, String(e?.message || e)));
    proc.on('exit', (code, sig) => {
      const ranMs = Date.now() - childStartedAt;
      lastExit = { pid: proc.pid, code, signal: sig, at: nowIso(), ran_ms: ranMs };
      log(`listener exited pid ${proc.pid} code=${code} sig=${sig} ran=${Math.round(ranMs / 1000)}s`);
      if (child === proc) { child = null; childPid = null; }
      if (killTimer) { clearTimeout(killTimer); killTimer = null; }
      terminatingPid = null;
      if (ranMs > 60000) backoff = LIMITS.backoffMs;
      restarts++;
      writeStatus();
      scheduleRestart(`exit code=${code} sig=${sig}`);
    });
    writeStatus();
  }
  async function terminateChild(reason) {
    const pid = childPid;
    if (!pid || terminatingPid === pid) return;
    terminatingPid = pid;
    const ls = readJsonFile(PATHS.listenerStatus);
    const ticks = adoptedPid === pid ? adoptedTicks
      : (Number(ls?.pid) === pid ? ls.proc_start_ticks : null);
    log(`terminating listener pid ${pid}: ${reason}`);
    const r = await signalExact(pid, PATHS.listenerScript, 'SIGTERM', ticks, LISTENER_ALLOWED_ARGS);
    if (!r.signalled) logErr(`SIGTERM not sent to ${pid}: ${r.reason}`);
    if (killTimer) clearTimeout(killTimer);
    killTimer = setTimeout(async () => {
      // Capture pid: never SIGKILL whatever child replaced the victim.
      if (childPid !== pid && adoptedPid !== pid) return;
      const k = await signalExact(pid, PATHS.listenerScript, 'SIGKILL', ticks, LISTENER_ALLOWED_ARGS);
      log(k.signalled ? `SIGKILL listener pid ${pid} (ignored SIGTERM)` : `SIGKILL skipped for ${pid}: ${k.reason}`);
    }, LIMITS.killAfterMs);
    killTimer.unref?.();
  }
  function adoptExisting() {
    const candidates = [];
    const ls = readJsonFile(PATHS.listenerStatus);
    if (ls?.pid) candidates.push({ pid: Number(ls.pid), ticks: ls.proc_start_ticks, from: 'status' });
    const lk = readJsonFile(PATHS.listenerLock);
    if (lk?.pid && Number(lk.pid) !== Number(ls?.pid))
      candidates.push({ pid: Number(lk.pid), ticks: lk.proc_start_ticks, from: 'lock' });
    for (const c of candidates) {
      const id = processIdentity(c.pid, PATHS.listenerScript,
        { expectedTicks: c.ticks, allowedArgs: LISTENER_ALLOWED_ARGS });
      if (!id.alive || !id.exact) continue;
      adoptedPid = c.pid; adoptedTicks = c.ticks || id.start_ticks;
      childPid = c.pid; childStartedAt = Date.now();
      const a = assessListener(Date.now(), c.pid);
      log(`adopted orphan listener pid ${c.pid} via ${c.from} (heartbeat ${a.reason})`);
      if (!a.ok) {
        // Legacy daemon with no status heartbeat, or already wedged:
        // replace it with a supervised current listener rather than
        // trusting process existence.
        terminateChild(`adopted listener heartbeat ${a.reason}`);
      }
      return true;
    }
    return false;
  }
  function tick() {
    const now = Date.now();
    if (adoptedPid) {
      const id = processIdentity(adoptedPid, PATHS.listenerScript,
        { expectedTicks: adoptedTicks, allowedArgs: LISTENER_ALLOWED_ARGS });
      if (!id.alive || !id.exact) {
        log(`adopted listener pid ${adoptedPid} gone (${id.reason})`);
        lastExit = { pid: adoptedPid, code: null, signal: null, at: nowIso(), adopted: true };
        adoptedPid = null; adoptedTicks = null; childPid = null; terminatingPid = null;
        if (killTimer) { clearTimeout(killTimer); killTimer = null; }
        restarts++;
        scheduleRestart('adopted listener exited');
      }
    }
    if ((child || adoptedPid) && childPid && now - childStartedAt > LIMITS.listenerGraceMs) {
      const a = assessListener(now, childPid);
      if (!a.ok) terminateChild(`heartbeat ${a.reason} age=${Math.round((a.age_ms ?? 0) / 1000)}s`);
      else {
        const ls = a.status;
        const pollDone = Date.parse(ls?.last_poll_completed_at || '');
        if (Number.isFinite(pollDone) && now - pollDone > LIMITS.pollStaleMs
            && now - childStartedAt > LIMITS.pollStaleMs)
          terminateChild(`poll not completing for ${Math.round((now - pollDone) / 1000)}s`);
      }
    }
    writeStatus();
  }

  const shutdown = async (signal, code = 0) => {
    if (stopping) return;
    stopping = true;
    log(`supervisor stopping (${signal})`);
    if (restartTimer) clearTimeout(restartTimer);
    if (childPid) await terminateChild(`supervisor ${signal}`);
    const pid = childPid;
    if (pid) await waitDead(pid, LIMITS.killAfterMs + 2000);
    writeStatus({ state: 'stopped' });
    releasePidLock(PATHS.supervisorLock);
    process.exit(code);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('uncaughtException', e => { logErr('uncaught:', e?.stack || String(e)); shutdown('uncaughtException', 1); });
  process.on('unhandledRejection', e => { logErr('unhandled rejection:', e?.stack || String(e)); shutdown('unhandledRejection', 1); });

  log(`supervisor started pid ${process.pid}, listener ${PATHS.listenerScript}`);
  if (!adoptExisting()) spawnChild();
  writeStatus();
  setInterval(tick, LIMITS.tickMs);
  return null; // daemon: stay alive on the interval
}

// --- --ensure (main-exec only; cron runs --status and reports) --------------
async function waitHealthy(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let sup, lis;
  for (;;) {
    sup = assessSupervisor(); lis = assessListener();
    if (sup.ok && lis.ok) return { ok: true, supervisor: sup, listener: lis };
    if (Date.now() >= deadline) return { ok: false, supervisor: sup, listener: lis };
    await sleep(250);
  }
}
const brief = a => a ? { ok: a.ok, reason: a.reason, pid: a.pid ?? null,
  age_ms: Number.isFinite(a.age_ms) ? Math.round(a.age_ms) : null } : null;

async function ensure() {
  const lock = acquirePidLock(PATHS.ensureLock,
    { script: SELF, allowedArgs: [['--ensure']], emptyGraceMs: 30000 });
  if (!lock.acquired) {
    // Another ensure is already doing this; wait for its result.
    const w = await waitHealthy(LIMITS.ensureWaitMs);
    console.log(JSON.stringify({ ok: w.ok, action: 'concurrent-ensure',
      supervisor: brief(w.supervisor), listener: brief(w.listener) }));
    return w.ok ? 0 : 1;
  }
  try {
    let sup = assessSupervisor();
    if (sup.ok) {
      const w = await waitHealthy(Math.min(LIMITS.ensureWaitMs, 20000));
      console.log(JSON.stringify({ ok: w.ok, action: w.ok ? 'already-healthy' : 'supervisor-healthy-listener-unhealthy',
        supervisor: brief(w.supervisor), listener: brief(w.listener) }));
      return w.ok ? 0 : 1;
    }
    // Supervisor dead or stale-heartbeat. Only signal it if identity is
    // exact (a recycled pid belonging to someone else is left alone; the
    // daemon lock recovery in the new supervisor handles the stale files).
    let action = 'started-supervisor';
    if (sup.identity?.alive && sup.identity?.exact) {
      action = 'restarted-stale-supervisor';
      const ticks = sup.status?.proc_start_ticks;
      await signalExact(sup.pid, SELF, 'SIGTERM', ticks);
      if (!await waitDead(sup.pid, LIMITS.killAfterMs)) {
        await signalExact(sup.pid, SELF, 'SIGKILL', ticks);
        await waitDead(sup.pid, 3000);
      }
    }
    mkdirSync(dirname(PATHS.supervisorLog), { recursive: true });
    const fd = openSync(PATHS.supervisorLog, 'a');
    const proc = spawn(process.execPath, [SELF], {
      cwd: ROOT, env: process.env, detached: true, stdio: ['ignore', fd, fd],
    });
    closeSync(fd);
    proc.unref();
    const w = await waitHealthy(LIMITS.ensureWaitMs);
    console.log(JSON.stringify({ ok: w.ok, action, spawned_supervisor_pid: proc.pid,
      supervisor: brief(w.supervisor), listener: brief(w.listener),
      ...(w.ok ? {} : { supervisor_log: PATHS.supervisorLog, listener_log: PATHS.listenerLog }) }));
    return w.ok ? 0 : 1;
  } finally {
    releasePidLock(PATHS.ensureLock);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = process.argv[2];
  if (arg === '--status') {
    const sup = assessSupervisor(), lis = assessListener();
    // Warm visibility (read-only; exit code stays daemon health):
    // both roles, so a dead ops worker is never invisible. The
    // re-park trigger is `hal-listener.mjs warm-state --role all`
    // (exit 3 = main spawns the listed next generations).
    const warmRole = f => { try {
      const w = JSON.parse(readFileSync(join(CFG, f), 'utf8'));
      const stale = Date.now() - (Number(w.refreshed_at) || 0) > 180_000;
      const bound = Number(w.bound_at) > 0
        && Date.now() >= Number(w.bound_at);
      return { state: stale || bound ? 'cold' : 'warm',
        generation: Number(w.generation) || null,
        successor_ready: w.successor_ready === true };
    } catch { return { state: 'cold', generation: null,
      successor_ready: false }; } };
    const warm = { chat: warmRole('warm-responder.json'),
      ops: warmRole('warm-responder-ops.json') };
    warm.repark_needed = ['chat', 'ops']
      .filter(r => warm[r].state === 'cold');
    console.log(JSON.stringify({ ok: sup.ok && lis.ok,
      supervisor: brief(sup), listener: brief(lis), warm }));
    process.exit(sup.ok && lis.ok ? 0 : 3);
  } else if (arg === '--ensure') {
    process.exit(await ensure());
  } else if (!arg) {
    const code = await runSupervisor();
    if (code !== null) process.exit(code);
  } else {
    console.error('usage: hal-supervisor.mjs [--ensure|--status]');
    process.exit(2);
  }
}
