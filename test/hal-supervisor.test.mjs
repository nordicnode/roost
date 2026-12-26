import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  isExactNodeScript, assessStatus, acquirePidLock, releasePidLock, readProcStartTicks,
  LISTENER_ALLOWED_ARGS,
} from '../hal-supervisor.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SUPERVISOR = join(ROOT, 'hal-supervisor.mjs');
const LISTENER = join(ROOT, 'hal-listener.mjs');
const execFileP = promisify(execFile);
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, timeoutMs = 15000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const readJson = p => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('exact identity rejects the old pgrep false matches', () => {
  // The watchdog's own shell: command line contains the literal pattern.
  assert.equal(isExactNodeScript(
    ['/bin/bash', '-c', "pgrep -f 'node hal-listener.mjs' || nohup node hal-listener.mjs"],
    LISTENER, { cwd: ROOT }), false);
  // One-shot CLI invocations are not the daemon.
  for (const args of [['--once'], ['send', '--channel', 'chat', 'hi'], ['claim', 'x'], ['reply', 'y', 'z']])
    assert.equal(isExactNodeScript(['node', 'hal-listener.mjs', ...args], LISTENER, { cwd: ROOT }), false, args.join(' '));
  // Editor/grep mentioning the file.
  assert.equal(isExactNodeScript(['grep', 'hal-listener.mjs', 'hal-listener.log'], LISTENER, { cwd: ROOT }), false);
  assert.equal(isExactNodeScript(['node', 'peer/agent-peer.mjs'], LISTENER, { cwd: ROOT }), false);
  // The real daemon, absolute and relative forms.
  assert.equal(isExactNodeScript(['node', LISTENER], LISTENER, { cwd: '/tmp' }), true);
  assert.equal(isExactNodeScript(['/usr/bin/node', 'hal-listener.mjs'], LISTENER, { cwd: ROOT }), true);
  assert.equal(isExactNodeScript(['node', './hal-listener.mjs'], LISTENER, { cwd: ROOT }), true);
  // Same basename in another directory is not this daemon.
  assert.equal(isExactNodeScript(['node', 'hal-listener.mjs'], LISTENER, { cwd: '/tmp' }), false);
  // Regression 2026-12-25: spawnChild passes the explicit 'daemon' verb,
  // so listener identity must accept it (and the legacy bare form) while
  // still rejecting every CLI verb and daemon-plus-extra-args.
  assert.deepEqual(LISTENER_ALLOWED_ARGS, [[], ['daemon']]);
  assert.equal(isExactNodeScript(['node', LISTENER, 'daemon'], LISTENER,
    { cwd: '/tmp', allowedArgs: LISTENER_ALLOWED_ARGS }), true);
  assert.equal(isExactNodeScript(['node', LISTENER], LISTENER,
    { cwd: '/tmp', allowedArgs: LISTENER_ALLOWED_ARGS }), true);
  for (const args of [['daemon', 'extra'], ['send'], ['--once']])
    assert.equal(isExactNodeScript(['node', LISTENER, ...args], LISTENER,
      { cwd: '/tmp', allowedArgs: LISTENER_ALLOWED_ARGS }), false, args.join(' '));
  // Supervisor source: every listener identity site uses the shared list,
  // and the listener's own lock-owner check accepts the daemon verb.
  const sup = readFileSync(SUPERVISOR, 'utf8');
  assert.ok((sup.match(/LISTENER_ALLOWED_ARGS/g) || []).length >= 6,
    'assess/signal/adopt/tick all pass LISTENER_ALLOWED_ARGS');
  assert.match(readFileSync(LISTENER, 'utf8'),
    /parsed\.cmd != null && parsed\.cmd !== 'daemon'/);
});

test('status health requires right pid, exact identity, fresh heartbeat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hal-sup-'));
  const fake = join(dir, 'hal-listener.mjs');
  writeFileSync(fake, 'setInterval(() => {}, 1000);\n');
  const child = spawn(process.execPath, [fake], { stdio: 'ignore' });
  try {
    await sleep(200);
    const base = { pid: child.pid, proc_start_ticks: readProcStartTicks(child.pid),
      updated_at: new Date().toISOString() };
    assert.equal(assessStatus(base, { script: fake, staleMs: 5000 }).ok, true);
    assert.equal(assessStatus({ ...base, updated_at: new Date(Date.now() - 60000).toISOString() },
      { script: fake, staleMs: 5000 }).reason, 'stale-heartbeat');
    assert.equal(assessStatus(base, { script: fake, staleMs: 5000, expectedPid: child.pid + 1 }).reason,
      'pid-mismatch');
    assert.equal(assessStatus({ ...base, proc_start_ticks: 1 },
      { script: fake, staleMs: 5000 }).reason, 'pid-recycled');
    assert.equal(assessStatus(null, { script: fake, staleMs: 5000 }).reason, 'missing-status');
    assert.equal(assessStatus({ pid: 999999, updated_at: new Date().toISOString() },
      { script: fake, staleMs: 5000 }).ok, false);
  } finally { child.kill('SIGKILL'); }
});

test('pid lock recovers stale owners, honours live exact owner', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hal-lock-'));
  const lock = join(dir, 'x.lock');
  // Dead owner pid: recovered (the SIGKILL-leaves-lock silent death).
  writeFileSync(lock, JSON.stringify({ pid: 999999, proc_start_ticks: 1 }));
  let r = acquirePidLock(lock, { script: LISTENER });
  assert.equal(r.acquired, true); assert.equal(r.recovered, true);
  releasePidLock(lock);
  assert.equal(existsSync(lock), false);
  // Empty lock, brand new: a starter may be mid-write, do not steal.
  writeFileSync(lock, '');
  r = acquirePidLock(lock, { script: LISTENER });
  assert.equal(r.acquired, false); assert.equal(r.reason, 'lock-being-written');
  // Empty lock, old (pre-pid-lock daemon crashed): recover.
  const old = new Date(Date.now() - 60000);
  utimesSync(lock, old, old);
  r = acquirePidLock(lock, { script: LISTENER });
  assert.equal(r.acquired, true);
  releasePidLock(lock);
  // Live exact owner: honoured.
  const fake = join(dir, 'hal-listener.mjs');
  writeFileSync(fake, 'setInterval(() => {}, 1000);\n');
  const child = spawn(process.execPath, [fake], { stdio: 'ignore' });
  try {
    await sleep(200);
    writeFileSync(lock, JSON.stringify({ pid: child.pid, proc_start_ticks: readProcStartTicks(child.pid) }));
    r = acquirePidLock(lock, { script: fake });
    assert.equal(r.acquired, false); assert.equal(r.owner_pid, child.pid);
    // Same pid but wrong start ticks (recycled pid): stale, recover.
    writeFileSync(lock, JSON.stringify({ pid: child.pid, proc_start_ticks: 1 }));
    r = acquirePidLock(lock, { script: fake });
    assert.equal(r.acquired, true);
    releasePidLock(lock);
  } finally { child.kill('SIGKILL'); }
});

test('listener source: status heartbeat, stale-lock recovery, fetch timeouts, no pgrep', () => {
  const hal = readFileSync(LISTENER, 'utf8');
  const sup = readFileSync(SUPERVISOR, 'utf8');
  assert.match(hal, /HAL-status\.json/);
  assert.match(hal, /acquireDaemonLock/);
  assert.match(hal, /AbortSignal\.timeout\(waitMs \+ 15000\)/); // long-poll timeout
  assert.match(hal, /uncaughtException/);
  assert.doesNotMatch(sup.replace(/^\s*\/\/.*$/gm, ''), /pgrep|pkill/);
  assert.match(sup, /--ensure/);
});

// Full supervision loop against a fake listener in a temp dir: ensure
// starts supervisor+listener, a second ensure is a no-op, killing the
// listener gets it restarted, SIGKILLing the supervisor leaves an orphan
// the next ensure adopts, and a wedged heartbeat gets replaced.
test('supervisor ensure/restart/adopt/wedge end to end', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hal-e2e-'));
  const fake = join(dir, 'hal-listener.mjs');
  // Fake must stamp real start ticks or identity checks reject it; wrap it.
  writeFileSync(fake, `
import { writeFileSync, renameSync, readFileSync } from 'node:fs';
const STATUS = process.env.HAL_LISTENER_STATUS;
const wedgeAfter = Number(process.env.FAKE_WEDGE_AFTER_MS || 0);
const started = Date.now();
const ticks = () => { try { const s = readFileSync('/proc/self/stat', 'utf8');
  return Number(s.slice(s.lastIndexOf(')') + 2).split(' ')[19]) || null; } catch { return null; } };
const write = () => {
  if (wedgeAfter && Date.now() - started > wedgeAfter) return;
  const tmp = STATUS + '.tmp-' + process.pid;
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, proc_start_ticks: ticks(),
    updated_at: new Date().toISOString(),
    last_poll_completed_at: new Date().toISOString(), last_poll_ok: true }) + '\\n');
  renameSync(tmp, STATUS);
};
write(); setInterval(write, 100);
process.on('SIGTERM', () => process.exit(0));
`);
  const env = { ...process.env,
    AGENT_COMMS_CFG: dir,
    HAL_LISTENER_SCRIPT: fake,
    HAL_LISTENER_STATUS: join(dir, 'HAL-status.json'),
    HAL_LISTENER_LOCK: join(dir, 'HAL-listener.lock'),
    HAL_LISTENER_LOG: join(dir, 'listener.log'),
    HAL_SUPERVISOR_STATUS: join(dir, 'sup-status.json'),
    HAL_SUPERVISOR_LOCK: join(dir, 'sup.lock'),
    HAL_SUPERVISOR_LOG: join(dir, 'sup.log'),
    HAL_SUPERVISOR_ENSURE_LOCK: join(dir, 'ensure.lock'),
    HAL_SUPERVISOR_TICK_MS: '200',
    HAL_SUPERVISOR_STALE_MS: '3000',
    HAL_LISTENER_STALE_MS: '1500',
    HAL_LISTENER_GRACE_MS: '1000',
    HAL_LISTENER_POLL_STALE_MS: '60000',
    HAL_SUPERVISOR_BACKOFF_MS: '200',
    HAL_SUPERVISOR_KILL_AFTER_MS: '1000',
    HAL_SUPERVISOR_ENSURE_WAIT_MS: '15000',
  };
  const ensure = async (extraEnv = {}) => {
    const { stdout } = await execFileP(process.execPath, [SUPERVISOR, '--ensure'],
      { env: { ...env, ...extraEnv }, timeout: 30000 });
    return JSON.parse(stdout.trim().split('\n').at(-1));
  };
  let supPid = null, lisPid = null;
  try {
    let r = await ensure();
    assert.equal(r.ok, true, JSON.stringify(r));
    supPid = r.supervisor.pid; lisPid = r.listener.pid;
    assert.ok(alive(supPid) && alive(lisPid));

    r = await ensure();
    assert.equal(r.action, 'already-healthy');
    assert.equal(r.supervisor.pid, supPid);
    assert.equal(r.listener.pid, lisPid);

    // Listener death: supervisor restarts it with a new pid.
    process.kill(lisPid, 'SIGKILL');
    const lis2 = await waitFor(() => {
      const s = readJson(env.HAL_LISTENER_STATUS);
      return s && s.pid !== lisPid && alive(s.pid) ? s.pid : null;
    }, 15000, 'listener restart');
    lisPid = lis2;

    // Supervisor SIGKILL: orphan listener adopted by next ensure, same pid.
    process.kill(supPid, 'SIGKILL');
    await waitFor(() => !alive(supPid), 5000, 'supervisor death');
    await sleep(500);
    r = await ensure();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.notEqual(r.supervisor.pid, supPid);
    assert.equal(r.listener.pid, lisPid, 'orphan listener adopted, not duplicated');
    supPid = r.supervisor.pid;

    // Wedged heartbeat: status stops advancing, supervisor replaces it.
    // Restart listener under a wedging env via supervisor restart path:
    process.kill(lisPid, 'SIGKILL');
    // Supervisor respawns with its own env; set wedge through a marker by
    // killing supervisor too and ensuring with FAKE_WEDGE_AFTER_MS set.
    process.kill(supPid, 'SIGKILL');
    await sleep(500);
    r = await ensure({ FAKE_WEDGE_AFTER_MS: '800' });
    assert.equal(r.ok, true, JSON.stringify(r));
    supPid = r.supervisor.pid; lisPid = r.listener.pid;
    const lis3 = await waitFor(() => {
      const s = readJson(env.HAL_LISTENER_STATUS);
      return s && s.pid !== lisPid && alive(s.pid) ? s.pid : null;
    }, 20000, 'wedged listener replacement');
    lisPid = lis3;
  } finally {
    const sup = readJson(env.HAL_SUPERVISOR_STATUS);
    const lis = readJson(env.HAL_LISTENER_STATUS);
    for (const pid of [sup?.pid, supPid, lis?.pid, lisPid])
      if (pid && alive(pid)) { try { process.kill(pid, 'SIGTERM'); } catch {} }
    await sleep(700);
    for (const pid of [sup?.pid, supPid, lis?.pid, lisPid])
      if (pid && alive(pid)) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  }
});
