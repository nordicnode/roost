#!/usr/bin/env node
// Roost client updater — machine-owned client distribution.
//
// Why this exists (2026-12-26): every "fold the canonical client"
// route asked an AGENT to place code on its own machine. Peer safety
// checks refuse that shape on principle (code from a message +
// persistence), so transports, encodings and re-authorisation never
// helped. The fix is to remove the agent from distribution entirely:
// this updater runs as root under systemd, installed ONCE by the
// operator, and the agent never sees, runs, configures or is told
// about it. Agents only ever run whatever /opt/roost/current holds.
//
// One run (systemd timer, every 2 minutes):
//   1. GET canonical/manifest.json from the relay shared tree.
//   2. Verify it with the PINNED operator Ed25519 key
//      (checkCanonicalManifest: shape, tree hash, signature,
//      anti-downgrade vs this host's last accepted manifest).
//      Unsigned / tampered / downgrade -> refuse, change nothing.
//   3. Honour a local pin (/etc/roost/pin: an epoch to hold at).
//   4. Download every manifest file into a staging dir, verifying
//      size + sha256 of each; recompute the tree hash; node --check
//      every .mjs entrypoint. Any mismatch -> discard staging.
//   5. Promote staging to releases/<epoch>-<tree8> (root-owned,
//      read-only to everyone else) and flip `current` atomically
//      (symlink + rename), so a half-written tree can never run.
//   6. Restart each seat's system unit (roost-peer@<user>.service)
//      and wait for the seat's status file to show a fresh pid
//      running the new peer hash. Unhealthy within the timeout ->
//      flip `current` back to the previous release and restart
//      again (automatic rollback), and record the bad tree so it is
//      not retried until the manifest moves.
//   7. Prune old releases (keep N).
//
// No dependencies beyond node: it imports PINNED copies of
// operator-signing.mjs and relay-fetch.mjs installed beside it by
// install.sh. The updater never updates itself from the relay: its
// own code changes only when the operator re-runs install.sh.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fsp from 'node:fs/promises';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MANIFEST_PATH = 'canonical/manifest.json';
export const DEFAULT_CONFIG = Object.freeze({
  config_path: '/etc/roost/updater.json',
  // Relay identity the updater token is bound to. The relay rejects
  // /shared/file without ?agent= ("unknown agent", live epoch 16
  // proof 2026-12-26) and rejects an agent that does not match the
  // token binding, so this must be the seat agent_id whose relay
  // token install.sh was given.
  agent_id: null,
  install_root: '/opt/roost',
  state_path: '/var/lib/roost-updater/state.json',
  pin_file: '/etc/roost/pin',
  keep_releases: 3,
  health_timeout_s: 180,
  health_poll_s: 3,
  seats: [],
});

const sha256 = buf => createHash('sha256').update(buf).digest('hex');
export const releaseName = m =>
  `${m.epoch}-${String(m.tree_sha256).slice(0, 8)}`;

// Pin file: a bare integer epoch. Missing/empty = follow latest.
export function readPin(text) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// Pure decision: what should this run do with a verified manifest?
export function decide({ manifest, check, state, pin }) {
  if (!check?.ok) return { action: 'refuse', reason:
    `${check?.code ?? 'invalid'}: ${check?.reason ?? 'manifest refused'}` };
  if (!check.signed) return { action: 'refuse',
    reason: 'unsigned manifest: the updater never installs unsigned code' };
  if (pin != null && manifest.epoch > pin) return { action: 'hold',
    reason: `pinned at epoch ${pin}; manifest is epoch ${manifest.epoch}` };
  const name = releaseName(manifest);
  if (state?.current === name) return { action: 'noop', reason: 'current' };
  if ((state?.bad ?? []).includes(name)) return { action: 'skip',
    reason: `${name} failed health before; waiting for a new manifest` };
  return { action: 'install', release: name };
}

// Seat health: the peer daemon writes ~/.config/agent-comms/
// <safe>-status.json with {pid, client_hash, updated_at}, client_hash
// being the startup hash of the file it is RUNNING. Healthy = status
// written after the restart by a process running the manifest's peer.
export function seatHealthy(status, { restartedAtMs, nowMs,
    expectedHash = null, staleMs = 60_000 }) {
  if (!status || !Number(status.pid)) return false;
  if (expectedHash && status.client_hash !== expectedHash) return false;
  const at = Date.parse(status.updated_at ?? '');
  return Number.isFinite(at) && at >= restartedAtMs - 1000
    && nowMs - at <= staleMs;
}
export const statusPathFor = (home, agentId) => path.join(home,
  '.config', 'agent-comms',
  `${String(agentId).replace(/[^a-z0-9]/gi, '_')}-status.json`);

// Every manifest path stays inside the release dir.
export function safeJoin(root, rel) {
  if (typeof rel !== 'string' || !rel || rel.startsWith('/')
      || rel.split('/').some(p => p === '..' || p === ''))
    throw new Error(`unsafe manifest path ${rel}`);
  const abs = path.resolve(root, rel);
  if (!abs.startsWith(path.resolve(root) + path.sep))
    throw new Error(`manifest path escapes release dir: ${rel}`);
  return abs;
}

async function readJson(p, fallback = null) {
  try { return JSON.parse(await fsp.readFile(p, 'utf8')); }
  catch { return fallback; }
}
async function writeJsonAtomic(p, value) {
  await fsp.mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
  const tmp = `${p}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2) + '\n',
    { mode: 0o600 });
  await fsp.rename(tmp, p);
}
// Atomic symlink flip: create link.tmp, rename over link.
export async function flipSymlink(linkPath, target) {
  const tmp = `${linkPath}.tmp-${process.pid}`;
  await fsp.rm(tmp, { force: true });
  await fsp.symlink(target, tmp);
  await fsp.rename(tmp, linkPath);
}

export function createUpdater(opts = {}) {
  const cfg = { ...DEFAULT_CONFIG, ...opts.config };
  const log = opts.log ?? (m => console.log(`[roost-updater] ${m}`));
  const fetchImpl = opts.fetchImpl;
  const signing = opts.signing; // { checkCanonicalManifest, canonicalTreeHash }
  const publicKeyPem = opts.publicKeyPem;
  const token = opts.token ?? null;
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  const exec = opts.exec ?? ((cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: 'utf8' });
    return { status: r.status, stderr: r.stderr };
  });
  const releasesDir = path.join(cfg.install_root, 'releases');
  const currentLink = path.join(cfg.install_root, 'current');

  async function get(rel) {
    const url = new URL('/shared/file', cfg.relay_url);
    if (cfg.agent_id) url.searchParams.set('agent', cfg.agent_id);
    url.searchParams.set('path', rel);
    const r = await fetchImpl(url.href, { method: 'GET',
      headers: token ? { Authorization: `Bearer ${token}` } : {} });
    if (!r.ok) throw new Error(`GET ${rel} -> HTTP ${r.status}`);
    return Buffer.from(await r.arrayBuffer());
  }

  async function stage(manifest) {
    await fsp.mkdir(releasesDir, { recursive: true, mode: 0o755 });
    const staging = await fsp.mkdtemp(path.join(releasesDir, '.staging-'));
    try {
      for (const f of manifest.files) {
        const buf = await get(f.path);
        if (buf.length !== f.size)
          throw new Error(`${f.path}: size ${buf.length} != manifest ${f.size}`);
        const h = sha256(buf);
        if (h !== f.sha256)
          throw new Error(`${f.path}: sha256 ${h.slice(0, 8)} != manifest ${f.sha256.slice(0, 8)}`);
        const abs = safeJoin(staging, f.path);
        await fsp.mkdir(path.dirname(abs), { recursive: true, mode: 0o755 });
        await fsp.writeFile(abs, buf, { mode: 0o644 });
      }
      if (signing.canonicalTreeHash(manifest.files) !== manifest.tree_sha256)
        throw new Error('tree hash mismatch after download');
      for (const f of manifest.files.filter(x => x.path.endsWith('.mjs'))) {
        const r = exec(process.execPath, ['--check', safeJoin(staging, f.path)]);
        if (r.status !== 0)
          throw new Error(`${f.path}: node --check failed ${String(r.stderr || '').slice(0, 200)}`);
      }
      await fsp.writeFile(path.join(staging, 'manifest.json'),
        JSON.stringify(manifest, null, 2) + '\n', { mode: 0o644 });
      return staging;
    } catch (e) {
      await fsp.rm(staging, { recursive: true, force: true });
      throw e;
    }
  }

  function restartSeats() {
    const failed = [];
    for (const seat of cfg.seats) {
      const r = exec('systemctl', ['restart', seat.unit]);
      if (r.status !== 0) failed.push(`${seat.unit}: ${String(r.stderr || '').trim().slice(0, 200)}`);
    }
    return failed;
  }

  async function waitHealthy(restartedAtMs, expectedHash) {
    const deadline = restartedAtMs + cfg.health_timeout_s * 1000;
    const pending = new Set(cfg.seats.map(s => s.unit));
    while (pending.size) {
      for (const seat of cfg.seats) {
        if (!pending.has(seat.unit)) continue;
        const status = await readJson(statusPathFor(seat.home, seat.agent_id));
        if (seatHealthy(status, { restartedAtMs, nowMs: now(), expectedHash }))
          pending.delete(seat.unit);
      }
      if (!pending.size) return { ok: true };
      if (now() >= deadline) return { ok: false, unhealthy: [...pending] };
      await sleep(cfg.health_poll_s * 1000);
    }
    return { ok: true };
  }

  async function prune(keep, protect) {
    let entries = [];
    try { entries = await fsp.readdir(releasesDir, { withFileTypes: true }); }
    catch { return; }
    const dirs = entries.filter(e => e.isDirectory()
      && !e.name.startsWith('.')).map(e => e.name)
      .sort((a, b) => Number(b.split('-')[0]) - Number(a.split('-')[0]));
    for (const d of dirs.slice(keep))
      if (!protect.includes(d))
        await fsp.rm(path.join(releasesDir, d), { recursive: true, force: true });
  }

  async function runOnce() {
    const state = await readJson(cfg.state_path, {}) ?? {};
    let pinText = '';
    try { pinText = await fsp.readFile(cfg.pin_file, 'utf8'); } catch {}
    const pin = readPin(pinText);
    let manifest;
    try { manifest = JSON.parse((await get(MANIFEST_PATH)).toString('utf8')); }
    catch (e) { log(`manifest fetch failed: ${e.message}`); return { action: 'error', reason: e.message }; }
    const check = signing.checkCanonicalManifest(publicKeyPem, manifest,
      state.accepted ?? null, { bootstrapUnsigned: false });
    const d = decide({ manifest, check, state, pin });
    if (d.action !== 'install') {
      if (d.action !== 'noop') log(`${d.action}: ${d.reason}`);
      return d;
    }
    const name = d.release;
    log(`installing ${name}`);
    let staging;
    try { staging = await stage(manifest); }
    catch (e) { log(`stage failed, nothing changed: ${e.message}`); return { action: 'error', reason: e.message }; }
    const releaseDir = path.join(releasesDir, name);
    await fsp.rm(releaseDir, { recursive: true, force: true });
    await fsp.rename(staging, releaseDir);
    const previous = state.current ?? null;
    await flipSymlink(currentLink, releaseDir);
    const restartedAt = now();
    const restartErrors = restartSeats();
    const health = restartErrors.length
      ? { ok: false, unhealthy: restartErrors }
      : await waitHealthy(restartedAt, manifest.files
        .find(f => f.path === 'peer/agent-peer.mjs')?.sha256 ?? null);
    if (!health.ok) {
      log(`${name} unhealthy (${health.unhealthy.join(', ')}); rolling back to ${previous ?? 'nothing'}`);
      const bad = [...new Set([...(state.bad ?? []), name])].slice(-20);
      if (previous) {
        await flipSymlink(currentLink, path.join(releasesDir, previous));
        restartSeats();
      } else {
        // First install unhealthy: no previous to flip to, so remove
        // `current` rather than leave it pointing at the bad tree.
        await fsp.rm(currentLink, { force: true });
      }
      await writeJsonAtomic(cfg.state_path, { ...state, bad,
        last_run_at: new Date(now()).toISOString(),
        last_result: `rolled-back:${name}` });
      return { action: 'rolled-back', release: name, previous,
        unhealthy: health.unhealthy };
    }
    const next = { ...state, current: name, previous,
      accepted: { epoch: manifest.epoch, tree_sha256: manifest.tree_sha256,
        published_at: manifest.published_at ?? null },
      last_run_at: new Date(now()).toISOString(),
      last_result: `installed:${name}` };
    await writeJsonAtomic(cfg.state_path, next);
    await prune(cfg.keep_releases, [name, previous].filter(Boolean));
    log(`installed ${name}; all seats healthy`);
    return { action: 'installed', release: name, previous };
  }

  return { runOnce, decide, stage };
}

// CLI: node roost-updater.mjs [--once] [--config PATH]
async function main(argv) {
  const ci = argv.indexOf('--config');
  const configPath = ci >= 0 ? argv[ci + 1] : DEFAULT_CONFIG.config_path;
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const here = path.dirname(fileURLToPath(import.meta.url));
  const signing = await import(pathToFileURL(path.join(here, 'operator-signing.mjs')).href);
  const { relayFetch } = await import(pathToFileURL(path.join(here, 'relay-fetch.mjs')).href);
  const publicKeyPem = fs.readFileSync(config.public_key_file, 'utf8');
  const token = config.token_file
    ? fs.readFileSync(config.token_file, 'utf8').trim() || null : null;
  const updater = createUpdater({ config, signing, publicKeyPem, token,
    fetchImpl: (u, o) => relayFetch(u, o) });
  const r = await updater.runOnce();
  return ['refuse', 'error', 'rolled-back'].includes(r.action) ? 1 : 0;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]))
  main(process.argv.slice(2)).then(c => { process.exitCode = c; },
    e => { console.error(`[roost-updater] fatal: ${e.message}`); process.exitCode = 1; });
