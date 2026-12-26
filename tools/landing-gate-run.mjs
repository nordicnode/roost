#!/usr/bin/env node
// Landing-gate runner (runs on Operator's PC). Executes ONE test command
// inside the locked container built by src/landing-gate.mjs.
// Usage:
//   node tools/landing-gate-run.mjs --work <merged-tree> \
//     --allowed-root <dir> --image <image@sha256:...> \
//     --timeout-ms 300000 -- node --test test/
// Prints one JSON result line. Exit 0 = tests passed in container,
// 1 = tests failed/timed out, 2 = gate refused / infra error.
// The container is named so a timeout kills the container itself, not
// just the docker client (killing the client leaves tests running).
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { buildDockerArgs, GATE_LIMITS } from '../src/landing-gate.mjs';

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const flags = sep >= 0 ? argv.slice(0, sep) : argv;
const command = sep >= 0 ? argv.slice(sep + 1) : [];
const get = (name) => { const i = flags.indexOf(name); return i >= 0 ? flags[i + 1] : undefined; };

const containerName = `roost-gate-${randomUUID().slice(0, 8)}`;
const spec = {
  workDir: get('--work'),
  allowedRoots: [get('--allowed-root')].filter(Boolean),
  image: get('--image'),
  allowTag: flags.includes('--allow-tag'),
  name: containerName,
  command,
};
const timeoutMs = Math.max(1000,
  Math.min(Number(get('--timeout-ms')) || GATE_LIMITS.timeoutMs, GATE_LIMITS.timeoutMs));

// Host env for the docker CLI only, allowlisted. The container env is
// built from scratch in gateEnv(); nothing here reaches test code.
const hostEnv = {};
for (const k of ['PATH', 'HOME', 'XDG_RUNTIME_DIR', 'DOCKER_HOST', 'DOCKER_CONTEXT']) {
  if (process.env[k]) hostEnv[k] = process.env[k];
}

let args;
try { args = buildDockerArgs(spec); }
catch (e) {
  console.log(JSON.stringify({ ok: false, refused: true, error: e.message }));
  process.exit(2);
}

const started = Date.now();
let timedOut = false;
const child = spawn('docker', args, {
  env: hostEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '', err = '';
const cap = (s, chunk) => (s + chunk).slice(0, GATE_LIMITS.maxOutputBytes);
child.stdout.on('data', (c) => { out = cap(out, c); });
child.stderr.on('data', (c) => { err = cap(err, c); });

function killContainer() {
  // Whole-container kill; --rm then removes it. Best effort, bounded.
  try {
    spawnSync('docker', ['kill', containerName],
      { env: hostEnv, timeout: 10000, stdio: 'ignore' });
  } catch { /* container may already be gone */ }
}
const killer = setTimeout(() => {
  timedOut = true;
  killContainer();
  setTimeout(() => child.kill('SIGKILL'), 5000).unref();
}, timeoutMs);
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { killContainer(); child.kill('SIGKILL'); });
}
child.on('error', (e) => {
  clearTimeout(killer);
  console.log(JSON.stringify({ ok: false, error: `docker spawn failed: ${e.message}` }));
  process.exit(2);
});
child.on('close', (code, signal) => {
  clearTimeout(killer);
  const ok = code === 0 && !timedOut;
  console.log(JSON.stringify({
    ok, exitCode: code, signal, timedOut,
    durationMs: Date.now() - started, image: spec.image,
    container: containerName, limits: GATE_LIMITS,
    allowTag: spec.allowTag || undefined,
    stdoutTail: out.slice(-4000), stderrTail: err.slice(-4000),
  }));
  process.exit(ok ? 0 : 1);
});
