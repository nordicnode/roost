// Landing gate: run agent-written tests on Operator's PC ONLY inside a
// locked-down container. Operator approved 2026-12-24: no network, no
// secrets, agent code never runs on the host directly.
//
// Safety invariants (fail closed — any violation refuses the run):
//  - image pinned by sha256 digest (tag-only refused unless explicit
//    allowTag, recorded in the result for audit)
//  - --network none, --read-only rootfs, --cap-drop ALL,
//    no-new-privileges, non-root user, pids/memory/cpu caps, timeout
//  - environment is built from scratch (allowlist), never inherited:
//    no tokens, no HOME of the host user, no proxy vars
//  - only the merged-tree work dir is mounted, at /work; it must live
//    under an allowed root and contain no secret-shaped files
//  - one landing at a time (queue); conflicting landings refused,
//    never auto-merged
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';

export const GATE_LIMITS = Object.freeze({
  memory: '1g', cpus: '1.5', pidsLimit: 128,
  timeoutMs: 5 * 60 * 1000, maxOutputBytes: 256 * 1024,
  tmpfsSize: '256m',
});

const SECRET_NAME = /(^|\/)(\.env(\..*)?|.*token.*|.*secret.*|.*credential.*|id_rsa.*|id_ed25519.*|.*\.pem|.*\.key|.*\.p12|.*\.pfx|.*\.keystore|\.npmrc|\.netrc|\.ssh|\.aws|\.gnupg|auth\.json)$/i;

// Fail-closed tree scan: unreadable dirs, excessive depth, and symlinks
// escaping the tree are errors, never silently skipped. node_modules and
// .git are scanned for secret-shaped names at their top level only (a
// merged tree should not carry either; deep-scanning them is unbounded).
export function scanWorkTree(root) {
  const files = [], errors = [];
  const walk = (dir, depth) => {
    if (depth > 12) { errors.push(`tree too deep at ${dir}`); return; }
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); }
    catch { errors.push(`unreadable directory ${dir}`); return; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (SECRET_NAME.test(p)) { files.push(p); continue; }
      if (e.isSymbolicLink()) {
        let target;
        try { target = readlinkSync(p); } catch { errors.push(`unreadable symlink ${p}`); continue; }
        const resolved = isAbsolute(target) ? resolve(target) : resolve(dir, target);
        if (isAbsolute(target) || !(resolved === root || resolved.startsWith(root + sep))) {
          errors.push(`symlink escapes tree: ${p} -> ${target}`);
        }
        continue;
      }
      if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git') walk(p, depth + 1);
      else if (e.isDirectory()) {
        // top-level name check inside node_modules/.git, no deep walk
        try {
          for (const inner of readdirSync(p)) {
            if (SECRET_NAME.test(join(p, inner))) files.push(join(p, inner));
          }
        } catch { errors.push(`unreadable directory ${p}`); }
      }
    }
  };
  walk(root, 0);
  return { files, errors };
}

export function findSecretFiles(dir) {
  return scanWorkTree(dir).files;
}

export function validateGateSpec(spec = {}) {
  const errors = [];
  const { image, workDir, allowedRoots = [], command, allowTag = false, name } = spec;
  if (name !== undefined && !/^roost-gate-[a-z0-9][a-z0-9-]{0,60}$/.test(name)) {
    errors.push('container name must match roost-gate-<slug>');
  }
  if (!image || typeof image !== 'string') errors.push('image required');
  else if (!/@sha256:[0-9a-f]{64}$/.test(image) && !allowTag) {
    errors.push('image must be pinned by sha256 digest (allowTag for proof only)');
  }
  if (!Array.isArray(command) || command.length === 0 ||
      command.some((c) => typeof c !== 'string' || c.length === 0 || c.includes('\0'))) {
    errors.push('command must be a non-empty argv array');
  }
  let realWork = null;
  if (!workDir) errors.push('workDir required');
  else if (!existsSync(workDir)) errors.push('workDir does not exist');
  else {
    realWork = realpathSync(workDir);
    if (!lstatSync(realWork).isDirectory()) errors.push('workDir is not a directory');
    const roots = [];
    for (const r of allowedRoots) {
      try { roots.push(realpathSync(r)); }
      catch { errors.push(`allowed root does not exist: ${r}`); }
    }
    if (allowedRoots.length === 0) errors.push('allowedRoots required (fail closed)');
    else if (roots.length && !roots.some((r) => realWork === r || realWork.startsWith(r + sep))) {
      errors.push('workDir outside allowed roots');
    }
    const scan = scanWorkTree(realWork);
    if (scan.files.length) errors.push(`secret-shaped files in workDir: ${scan.files.slice(0, 5).join(', ')}`);
    errors.push(...scan.errors.slice(0, 5));
  }
  return { ok: errors.length === 0, errors, realWork };
}

// Environment from scratch. Nothing inherited, ever.
export function gateEnv() {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/tmp',
    TMPDIR: '/tmp',
    CI: '1',
    NODE_OPTIONS: '--max-old-space-size=768',
    npm_config_cache: '/tmp/npm-cache',
    npm_config_update_notifier: 'false',
  };
}

export function buildDockerArgs(spec) {
  const v = validateGateSpec(spec);
  if (!v.ok) throw new Error(`landing gate refused: ${v.errors.join('; ')}`);
  const env = gateEnv();
  const args = [
    'run', '--rm',
    // Image must already be on the PC, pinned by digest: never pull at
    // gate time (no host network use, no supply-chain surprise).
    '--pull', 'never',
    '--log-driver', 'none',
    '--init',
    ...(spec.name ? ['--name', spec.name] : []),
    '--network', 'none',
    '--read-only',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true',
    '--user', '65534:65534',
    '--pids-limit', String(GATE_LIMITS.pidsLimit),
    '--memory', GATE_LIMITS.memory,
    '--memory-swap', GATE_LIMITS.memory,
    '--cpus', GATE_LIMITS.cpus,
    '--ipc', 'none',
    '--ulimit', 'nofile=1024:1024',
    '--ulimit', 'nproc=128:128',
    '--tmpfs', `/tmp:rw,noexec,nosuid,nodev,size=${GATE_LIMITS.tmpfsSize},uid=65534,gid=65534,mode=700`,
    // Merged tree mounted READ-ONLY at /src; tests run on a tmpfs copy
    // at /work (uid-owned, else nobody cannot write — proven on PC).
    // Host tree can never be modified by agent test code.
    '--tmpfs', `/work:rw,nosuid,nodev,size=1g,uid=65534,gid=65534,mode=700`,
    '-v', `${v.realWork}:/src:ro`,
    '-w', '/work',
    '--hostname', 'landing-gate',
    '--label', 'roost.landing-gate=1',
  ];
  for (const [k, val] of Object.entries(env)) args.push('-e', `${k}=${val}`);
  args.push(spec.image, 'sh', '-c',
    // cp -Rp, not -a: busybox -a preserves ownership, which nobody
    // cannot do, and its non-zero exit would block exec (proven live
    // on PC hostile proof 2026-12-24). -p keeps modes incl. +x.
    'cp -Rp /src/. /work/ && exec "$@"', 'landing-gate', ...spec.command);
  return args;
}

// One-at-a-time landing queue. A landing whose declared paths overlap
// an in-flight or queued landing is refused, not merged.
export class LandingQueue {
  constructor(runGate) { this.runGate = runGate; this.queue = []; this.active = null; }
  pathsOverlap(a = [], b = []) {
    return a.some((p) => b.some((q) => p === q || p.startsWith(q + '/') || q.startsWith(p + '/')));
  }
  async submit(landing) {
    if (!landing?.id) return { ok: false, refused: 'no-id' };
    if (!Array.isArray(landing.paths) || landing.paths.length === 0) {
      return { ok: false, refused: 'no-declared-paths', id: landing.id };
    }
    const others = [this.active, ...this.queue].filter(Boolean);
    if (others.some((o) => o.id === landing.id)) {
      return { ok: false, refused: 'duplicate-id', id: landing.id };
    }
    const clash = others.find((o) => this.pathsOverlap(landing.paths, o.paths));
    if (clash) return { ok: false, refused: 'path-conflict', with: clash.id };
    const entry = { ...landing, state: 'queued' };
    entry.verdict = new Promise((res) => { entry.resolve = res; });
    this.queue.push(entry);
    if (!this.active) this.#drain();
    // Caller always gets its own verdict, even queued behind another
    // landing — never a bare "queued" that loses the result.
    return entry.verdict;
  }
  async #drain() {
    while (this.queue.length) {
      const entry = this.queue.shift();
      this.active = entry; entry.state = 'running';
      try { entry.result = await this.runGate(entry); }
      catch (e) { entry.result = { ok: false, error: String(e?.message ?? e) }; }
      entry.state = 'done'; this.active = null;
      entry.resolve(entry.result);
    }
  }
}
