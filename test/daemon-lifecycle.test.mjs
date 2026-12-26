// Daemon lifecycle log (009/0012): start/stop/restart with reason in
// ~/.config/agent-comms/<agent>-lifecycle.jsonl, so "did it die or
// restart?" is answerable after the fact. Spawns the real peer daemon
// and watchdog against a dead relay in a temp HOME.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(fn, label, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = fn();
    if (v) return v;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}
const events = file => existsSync(file)
  ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
  : [];
const envFor = home => ({ ...process.env, HOME: home,
  AGENT_ID: 'agentpeer008@example.invalid',
  AGENT_COMMS_RELAY: 'http://127.0.0.1:9' }); // dead relay: daemon still starts/stops
const lifecycleFile = home =>
  join(home, '.config', 'agent-comms', 'agentpeer008_example_invalid-lifecycle.jsonl');

test('peer daemon logs daemon.start and daemon.stop with reason', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lifecycle-peer-'));
  const file = lifecycleFile(home);
  const child = spawn(process.execPath, [join(ROOT, 'peer/agent-peer.mjs'), 'daemon'],
    { env: envFor(home), stdio: 'ignore' });
  try {
    const start = await waitFor(
      () => events(file).find(e => e.event === 'daemon.start'), 'daemon.start');
    assert.equal(start.agent, 'agentpeer008@example.invalid');
    assert.equal(start.pid, child.pid);
    assert.ok(start.ts && start.key_fp);
    child.kill('SIGTERM');
    const stop = await waitFor(
      () => events(file).find(e => e.event === 'daemon.stop'), 'daemon.stop');
    assert.equal(stop.reason, 'SIGTERM');
    assert.equal(stop.pid, child.pid);
    await waitFor(() => child.exitCode !== null, 'peer exit');
    assert.equal(child.exitCode, 0);
  } finally { try { child.kill('SIGKILL'); } catch {} }
});

test('watchdog logs start, client start/exit, and stop without orphaning', async () => {
  const home = mkdtempSync(join(tmpdir(), 'lifecycle-wd-'));
  const file = lifecycleFile(home);
  const child = spawn(process.execPath, [join(ROOT, 'peer/watchdog.mjs')],
    { env: envFor(home), stdio: 'ignore' });
  try {
    await waitFor(() => events(file).find(e => e.event === 'watchdog.start'),
      'watchdog.start');
    const clientStart = await waitFor(
      () => events(file).find(e => e.event === 'watchdog.client-start'),
      'watchdog.client-start');
    assert.ok(clientStart.child_pid > 0);
    await waitFor(() => events(file).find(e => e.event === 'daemon.start'),
      'daemon.start under watchdog');
    child.kill('SIGTERM');
    await waitFor(() => child.exitCode !== null, 'watchdog exit');
    assert.equal(child.exitCode, 0);
    const evs = events(file);
    const stop = evs.find(e => e.event === 'watchdog.stop');
    assert.equal(stop.reason, 'SIGTERM');
    assert.equal(stop.child_pid, clientStart.child_pid);
    // Client got its SIGTERM and logged its own stop before watchdog exited.
    const daemonStop = evs.find(e => e.event === 'daemon.stop');
    assert.equal(daemonStop.reason, 'SIGTERM');
    assert.equal(daemonStop.pid, clientStart.child_pid);
    assert.ok(evs.find(e => e.event === 'client.exit'));
    // No restart was scheduled for a deliberate shutdown.
    assert.equal(evs.some(e => e.event === 'watchdog.restart-scheduled'), false);
  } finally { try { child.kill('SIGKILL'); } catch {} }
});
