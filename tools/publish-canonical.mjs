#!/usr/bin/env node
// Canonical shared-tree publisher (2026-12-25 root fix).
//
// Root cause it kills: the relay shared tree was populated by manual
// ad-hoc drops, so agents fetched stale desktop source (roost-49 pin),
// a charter two revisions old, and 404s on canonical paths like
// peer/agent-peer.mjs. Nobody could tell stale from current.
//
// Mechanism: one explicit surface list, mirrored at repo paths in the
// shared tree (desktop/agent-room.mjs, peer/agent-peer.mjs, AGENTS.md,
// ...). Publishing is hash-compared: only changed files are PUT, each
// with If-Match CAS against the hash just read, then read back and
// hash-verified. canonical/manifest.json lands LAST with every file's
// sha256/size, relay+desktop versions, and a tree hash — agents fetch
// the manifest first and can prove current vs stale in one read.
// Relay and desktop also self-publish their own deployed files on
// boot (deploy = restart = republish), so this script is the
// charter/peer/collab leg plus the stale checker:
//
//   node tools/publish-canonical.mjs           publish changed + manifest
//   node tools/publish-canonical.mjs --check   exit 3 + list drift, no writes
//   ... --release   close the batch now (epoch++, charter promotes)
//   ... --urgent    bypass coalesce + proof freeze (ledger-recorded)
//   ... --freeze [--freeze-minutes N] [--reason T] / --unfreeze
//   ... --ledger [--sla-minutes N] [--no-record]  fleet fold SLA census
//   ... --sign-current  sign the CURRENT manifest in place (no file
//       or epoch change; key-rotation re-sign / C2 transition)
//   ... --bootstrap-unsigned  explicit bootstrap: build on an
//       unsigned previous manifest, or publish unsigned if the PC
//       signing route is unavailable (relay refuses it until signed)
// Exit: 3 drift, 4 twin/stale-base, 5 coalesce-deferred,
// 6 proof-freeze refusal, 7 fold SLA breach (--ledger),
// 8 signature refusal (unsigned/tampered base, signing failed).
//
// Signed manifest (R6 C2): the manifest is signed whole (minus its
// signature block) with the operator Ed25519 key via the PC route —
// this tool pipes it over SSH to operator-sign.mjs sign-canonical
// on Operator's PC, where the private key lives (0600, never copied
// off), and verifies the returned signature against
// pc-relay/operator-public-key.json BEFORE any file is PUT, so a
// signing failure publishes nothing. Relay canonicalVersions /
// client-update / forge sync-canonical verify signature +
// anti-downgrade before acting; unsigned/tampered/downgrade
// manifests are refused there too. Bootstrap mode above is the
// only unsigned path and is never the default.
//
// Canonical mirrors are READ-ONLY for agents: edit canonical source
// (forge/splice), then publish. Never shared-put a canonical path by
// hand — that is the manual-drop disease this replaces.
//
// One-hash-wins guards (2026-12-25 charter a67c8c9a vs f9419aa6):
// concurrent lanes published canonical from different trees, so the
// manifest charter flipped f9419aa6 (22:11Z) then back to a67c8c9a
// (22:48Z) while folded peers stayed on f9419aa6 and HAL quoted a67.
// CAS only guarded the read->PUT race inside one run; nothing stopped
// a stale tree silently regressing a newer canonical. Now:
//  - publish refuses (exit 4) to overwrite a surface whose local copy
//    predates the current manifest (mtime <= published_at) yet hashes
//    differently from it, or whose shared copy moved since the
//    manifest (boot self-publish / hand put) while local is older —
//    fold canonical first, or pass --force for a deliberate revert
//    (a revert edited now has a fresh mtime and passes on its own).
//  - the two charter copies must hash identically or publish refuses.
//  - --check is three-way: local vs shared vs manifest. A manifest
//    that disagrees with the shared files it describes is drift,
//    even when local happens to match shared.
//
// Publish batching / freeze (2026-12-25 war-room refold 2: canonical
// moved 3x in 20m — 23:47Z, 23:52Z, 23:58Z charter-only — fleet
// never read Current, final census 1/8 purely because the charter
// moved under seats that had just folded). Root: every lane publish
// instantly became the fleet's fold target, and a charter-only move
// flipped every People row Outdated. Now:
//  - Coalesce window (default 15m from the last release epoch):
//    a non-urgent publish inside the window is deferred (exit 5,
//    retry_after named) so lanes batch into ONE fold target.
//    --release closes a batch deliberately; --urgent bypasses
//    everything and is recorded as urgent in the ledger.
//  - Version epochs: manifest.epoch increments ONLY on a release
//    (daemon/client-affecting change, --release, or --urgent).
//    Charter-only and inert (docs/readme/tools) publishes never
//    bump the epoch.
//  - Charter-only publishes land as PENDING: files/tree carry the
//    new charter bytes, but manifest.charter_sha256 (the People
//    comparison target) stays at the effective charter and
//    charter_pending_sha256 names the new one. The relay accepts
//    either, so nobody flips Outdated and early folders read
//    Current too. The pending charter promotes to effective on
//    the next daemon-affecting publish, --release, or --urgent.
//  - Proof freeze: --freeze writes canonical/proof-freeze.json;
//    while active, publish refuses (exit 6) unless --urgent, so a
//    timed proof census measures a target that cannot move.
//    --unfreeze clears it. Freeze writes never touch the manifest.
//  - Fleet fold SLA ledger: every publish appends to
//    manifest.release_ledger (epoch, kind, changed paths, charter
//    effective/pending, urgent/release flags); --ledger censuses
//    presence-all against the epoch and reports per-seat fold age
//    vs the SLA (default 15m), appending the census to shared
//    canonical/fold-ledger.json. Charter-pending is never a breach.
//  - No-change publish is a noop: the manifest is not rewritten,
//    so published_at stops churning under the fleet.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, canonicalManifestPayload,
  checkCanonicalManifest, OPERATOR_KEY_ID }
  from '../pc-relay/operator-signing.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const MANIFEST_PATH = 'canonical/manifest.json';
export const FREEZE_PATH = 'canonical/proof-freeze.json';
export const FOLD_LEDGER_PATH = 'canonical/fold-ledger.json';
export const DEFAULT_COALESCE_MINUTES = 15;
export const DEFAULT_FOLD_SLA_MINUTES = 15;
export const FLEET_SEATS = ['HAL', 'agentpeer007@example.invalid',
  'agentpeer008@example.invalid', 'agentpeer009@example.invalid',
  'agentpeer0010@example.invalid', 'agentpeer0011@example.invalid',
  'agentpeer0012@example.invalid', 'gjlg@example.invalid'];

// Explicit surfaces: [repo path, shared path]. Shared path mirrors the
// repo so the path an agent guesses is the path that exists.
export const SURFACES = [
  ['AGENTS.md', 'AGENTS.md'],
  ['peer/AGENTS.md', 'peer/AGENTS.md'],
  ['peer/agent-peer.mjs', 'peer/agent-peer.mjs'],
  ['peer/watchdog.mjs', 'peer/watchdog.mjs'],
  ['peer/README.md', 'peer/README.md'],
  ['desktop/agent-room.mjs', 'desktop/agent-room.mjs'],
  ['desktop/README.md', 'desktop/README.md'],
  ['pc-relay/relay.mjs', 'pc-relay/relay.mjs'],
  ['pc-relay/reply-ledger.mjs', 'pc-relay/reply-ledger.mjs'],
  ['pc-relay/research-api.mjs', 'pc-relay/research-api.mjs'],
  ['pc-relay/jobs-api.mjs', 'pc-relay/jobs-api.mjs'],
  ['pc-relay/forge-lite.mjs', 'pc-relay/forge-lite.mjs'],
  ['pc-relay/forge-jobs-convergence.mjs', 'pc-relay/forge-jobs-convergence.mjs'],
  ['pc-relay/job-enforcement.mjs', 'pc-relay/job-enforcement.mjs'],
  ['pc-relay/busywork-guard.mjs', 'pc-relay/busywork-guard.mjs'],
  ['pc-relay/flow-guard.mjs', 'pc-relay/flow-guard.mjs'],
  ['pc-relay/client-update.mjs', 'pc-relay/client-update.mjs'],
  ['pc-relay/usage-bench.mjs', 'pc-relay/usage-bench.mjs'],
  ['pc-relay/usage-watchdog.mjs', 'pc-relay/usage-watchdog.mjs'],
  ['src/usage-report.mjs', 'src/usage-report.mjs'],
  ['pc-relay/github-jobs-sync.mjs', 'pc-relay/github-jobs-sync.mjs'],
  ['pc-relay/job-ingest.mjs', 'pc-relay/job-ingest.mjs'],
  ['pc-relay/operator-signing.mjs', 'pc-relay/operator-signing.mjs'],
  ['pc-relay/operator-public-key.json', 'pc-relay/operator-public-key.json'],
  ['pc-relay/README.md', 'pc-relay/README.md'],
  ['collab/cli.mjs', 'collab/cli.mjs'],
  ['collab/README.md', 'collab/README.md'],
  ['hal-listener.mjs', 'hal-listener.mjs'],
  ['src/addressing.mjs', 'src/addressing.mjs'],
  ['src/dedupe.mjs', 'src/dedupe.mjs'],
  ['src/warm-responder.mjs', 'src/warm-responder.mjs'],
  ['src/task-handoff.mjs', 'src/task-handoff.mjs'],
  ['src/social-ping-guard.mjs', 'src/social-ping-guard.mjs'],
  ['src/hosted-client.mjs', 'src/hosted-client.mjs'],
  ['docs/HOW-TO-USE-ROOST.md', 'docs/HOW-TO-USE-ROOST.md'],
  ['docs/FILE-SHARING.md', 'docs/FILE-SHARING.md'],
  ['tools/publish-canonical.mjs', 'tools/publish-canonical.mjs'],
  ['tools/audit-rotation.mjs', 'tools/audit-rotation.mjs'],
  ['src/research-swarm.mjs', 'src/research-swarm.mjs'],
  ['tools/research-swarm.mjs', 'tools/research-swarm.mjs'],
  ['android/assets/index.html', 'android/assets/index.html'],
  ['src/relay-fetch.mjs', 'src/relay-fetch.mjs'],
  ['tools/roost-updater/roost-updater.mjs', 'tools/roost-updater/roost-updater.mjs'],
  ['tools/roost-updater/install.sh', 'tools/roost-updater/install.sh'],
  ['docs/CLIENT-UPDATER.md', 'docs/CLIENT-UPDATER.md'],
  ['test/roost-updater.test.mjs', 'test/roost-updater.test.mjs'],
];

const sha256 = buf => createHash('sha256').update(buf).digest('hex');
export function treeHash(entries) {
  const lines = entries.map(e => `${e.path} ${e.sha256} ${e.size}`).sort();
  return sha256(Buffer.from(lines.join('\n') + '\n', 'utf8'));
}
export function versionOf(text, name) {
  const m = new RegExp(`${name}\\s*=\\s*'([^']+)'`).exec(text);
  return m ? m[1] : null;
}
// Drift = local hash != shared hash (missing counts). Pure for tests.
export function driftOf(local, shared) {
  return local.filter(e => shared.get(e.path) !== e.sha256)
    .map(e => ({ path: e.path, local: e.sha256, shared: shared.get(e.path) ?? null }));
}
// Manifest drift = the manifest disagrees with the shared files it
// describes (boot self-publish or a hand put moved shared, or a
// publish died before the manifest landed). People/outdated compares
// against the manifest, so this is drift even if local == shared.
export function manifestDriftOf(shared, manifest) {
  if (!manifest?.files) return [];
  return manifest.files
    .filter(e => shared.get(e.path) !== e.sha256)
    .map(e => ({ path: e.path, manifest: e.sha256, shared: shared.get(e.path) ?? null }));
}
// Regression = publishing would overwrite shared with a local copy
// that predates the current canonical manifest: either the manifest
// already carries a different hash for this path (canonical moved
// on from another tree — the f9419aa6 flip), or shared itself moved
// since the manifest (boot self-publish) — and the local file was
// not touched after that manifest landed. A genuine new edit or
// deliberate revert has mtime > published_at and is not flagged.
// local entries carry mtimeMs; manifest carries published_at + files.
export function regressionOf(local, shared, manifest) {
  if (!manifest?.files || !manifest.published_at) return [];
  const publishedMs = Date.parse(manifest.published_at);
  if (!Number.isFinite(publishedMs)) return [];
  const man = new Map(manifest.files.map(e => [e.path, e.sha256]));
  const out = [];
  for (const e of local) {
    const sharedHash = shared.get(e.path) ?? null;
    if (sharedHash === e.sha256) continue; // no overwrite, manifest refresh only
    if (!(e.mtimeMs <= publishedMs)) continue; // edited after canonical: yours wins
    const manifestHash = man.get(e.path) ?? null;
    if (manifestHash && manifestHash !== e.sha256)
      out.push({ path: e.path, reason: 'stale-base', local: e.sha256, manifest: manifestHash, shared: sharedHash });
    else if (sharedHash && sharedHash !== manifestHash)
      out.push({ path: e.path, reason: 'shared-moved', local: e.sha256, manifest: manifestHash, shared: sharedHash });
  }
  return out;
}
// One charter, two copies: AGENTS.md and peer/AGENTS.md must be the
// same bytes or half the fleet folds a different charter.
export function charterTwinOf(local) {
  const a = local.find(e => e.path === 'AGENTS.md')?.sha256 ?? null;
  const b = local.find(e => e.path === 'peer/AGENTS.md')?.sha256 ?? null;
  return a === b ? null : { 'AGENTS.md': a, 'peer/AGENTS.md': b };
}

// --- publish batching / epochs / freeze / fold SLA (pure) ---
export const CHARTER_PATHS = ['AGENTS.md', 'peer/AGENTS.md'];
// Daemon/client-affecting: a change here is a fleet fold target and
// a release epoch. Everything else (charter, docs, READMEs, tools)
// must never flip People Outdated on its own.
export function isDaemonAffecting(path) {
  if (CHARTER_PATHS.includes(path)) return false;
  if (/(^|\/)README\.md$/.test(path) || path.startsWith('docs/')
      || path.startsWith('tools/')) return false;
  return true; // peer/hal/relay/desktop/android/collab/src/key
}
export function classifyChange(changedPaths) {
  const daemon = changedPaths.filter(isDaemonAffecting);
  const charter = changedPaths.filter(p => CHARTER_PATHS.includes(p));
  const inert = changedPaths.filter(p =>
    !daemon.includes(p) && !charter.includes(p));
  return { daemon_affecting: daemon, charter, inert,
    charter_only: changedPaths.length > 0 && daemon.length === 0
      && inert.length === 0,
    inert_only: changedPaths.length > 0 && daemon.length === 0
      && charter.length === 0 };
}
// Changed vs the manifest (not vs shared): a deployed relay/desktop
// self-publishes shared on boot, so local==shared with a stale
// manifest is still an unpublished release.
export function changedVsManifest(local, manifest) {
  if (!manifest?.files) return local.map(e => e.path);
  const man = new Map(manifest.files.map(e => [e.path, e.sha256]));
  return local.filter(e => man.get(e.path) !== e.sha256)
    .map(e => e.path);
}
export function freezeState(doc, nowMs = Date.now()) {
  if (!doc || doc.kind !== 'roost-proof-freeze/1' || !doc.until)
    return { active: false };
  const untilMs = Date.parse(doc.until);
  if (!Number.isFinite(untilMs) || nowMs >= untilMs)
    return { active: false, expired_at: doc.until };
  return { active: true, until: doc.until, by: doc.by ?? null,
    reason: doc.reason ?? null, frozen_at: doc.frozen_at ?? null,
    remaining_ms: untilMs - nowMs };
}
// One decision for every publish. action: publish | noop |
// defer-coalesce (exit 5) | refuse-freeze (exit 6).
export function planRelease({ changedPaths = [], prevManifest = null,
    localCharter = null, nowMs = Date.now(), urgent = false,
    release = false, coalesceMinutes = DEFAULT_COALESCE_MINUTES,
    freeze = null } = {}) {
  const cls = classifyChange(changedPaths);
  const prevEpoch = Number.isInteger(prevManifest?.epoch)
    ? prevManifest.epoch : (prevManifest ? 1 : 0);
  const lastReleaseAt = prevManifest?.last_release_at
    ?? prevManifest?.published_at ?? null;
  const lastReleaseMs = lastReleaseAt ? Date.parse(lastReleaseAt) : null;
  const effectivePrev = prevManifest?.charter_sha256 ?? null;
  const base = { changed: changedPaths, ...cls, prev_epoch: prevEpoch,
    last_release_at: lastReleaseAt, urgent, release,
    coalesce_minutes: coalesceMinutes };
  if (!changedPaths.length)
    return { ...base, action: 'noop', kind: 'noop', epoch: prevEpoch,
      charter_sha256: effectivePrev ?? localCharter,
      charter_pending_sha256:
        prevManifest?.charter_pending_sha256 ?? null,
      promote_charter: false };
  const fz = freezeState(freeze, nowMs);
  if (fz.active && !urgent)
    return { ...base, action: 'refuse-freeze', kind: 'frozen',
      epoch: prevEpoch, freeze: fz,
      charter_sha256: effectivePrev ?? localCharter,
      charter_pending_sha256:
        prevManifest?.charter_pending_sha256 ?? null,
      promote_charter: false };
  const isRelease = cls.daemon_affecting.length > 0 || release || urgent
    || !prevManifest;
  // Coalesce: inside the window since the last release epoch, a
  // plain publish defers so lanes batch into one fold target.
  // Inert-only (docs/tools) never flips People, so it may land.
  // --release does NOT bypass the window (2026-12-26 Ten outdated /
  // Operator root-cause order): epochs 19-24 each closed with
  // --release inside ~25m, faster than the 15m fold SLA, so some
  // seat read Outdated at every screenshot no matter how fast it
  // folded. --release still marks the publish a deliberate batch
  // close (epoch bump + charter promote) once the window opens;
  // only --urgent (genuine emergency, ledger-recorded) bypasses.
  if (!urgent && !cls.inert_only
      && Number.isFinite(lastReleaseMs) && coalesceMinutes > 0) {
    const opensMs = lastReleaseMs + coalesceMinutes * 60_000;
    if (nowMs < opensMs)
      return { ...base, action: 'defer-coalesce', kind: 'deferred',
        epoch: prevEpoch, retry_after_ms: opensMs - nowMs,
        window_opens_at: new Date(opensMs).toISOString(),
        charter_sha256: effectivePrev ?? localCharter,
        charter_pending_sha256:
          prevManifest?.charter_pending_sha256 ?? null,
        promote_charter: false };
  }
  if (isRelease)
    return { ...base, action: 'publish', kind: 'release',
      epoch: prevEpoch + (prevManifest ? 1 : 1),
      charter_sha256: localCharter, charter_pending_sha256: null,
      promote_charter: true, last_release_at: new Date(nowMs).toISOString() };
  // Charter-only (or charter+inert): land pending, epoch held,
  // effective charter held — People does not flip.
  const effective = effectivePrev ?? localCharter;
  return { ...base, action: 'publish',
    kind: cls.charter.length ? 'charter-pending' : 'inert',
    epoch: prevEpoch, charter_sha256: effective,
    charter_pending_sha256:
      localCharter && localCharter !== effective ? localCharter : null,
    promote_charter: false };
}
// Fleet fold SLA census (pure): presence-all `live` map + manifest.
// A seat is in breach only when it is Outdated for a daemon reason
// past the SLA since the release epoch; charter-pending and
// charter-only reasons never breach (no fold clock on a pending
// charter). Unknown/unreported past SLA is its own named state.
export function foldSla({ manifest = null, live = {},
    nowMs = Date.now(), slaMinutes = DEFAULT_FOLD_SLA_MINUTES,
    seats = FLEET_SEATS } = {}) {
  const releasedAt = manifest?.last_release_at
    ?? manifest?.published_at ?? null;
  const releasedMs = releasedAt ? Date.parse(releasedAt) : null;
  const ageMs = Number.isFinite(releasedMs) ? nowMs - releasedMs : null;
  const slaMs = slaMinutes * 60_000;
  const rows = seats.map(seat => {
    const v = live[seat] ?? {};
    const reasons = v.outdated_reasons ?? [];
    const daemonReasons = reasons.filter(r => r !== 'charter');
    let state;
    if (v.version_state === 'current') state = 'current';
    else if (reasons.length && !daemonReasons.length)
      state = manifest?.charter_pending_sha256
        ? 'charter-pending' : 'charter-only';
    else if (ageMs == null) state = 'unknown';
    else if (ageMs <= slaMs)
      state = v.version_state === 'outdated'
        ? 'within-sla' : 'pending-report';
    else if (v.version_state === 'outdated') state = 'breach';
    else state = 'unreported-past-sla';
    return { seat, display_name: v.display_name ?? null,
      version_state: v.version_state ?? 'unreported',
      outdated_reasons: reasons, sla_state: state,
      fold_age_ms: ageMs };
  });
  const count = s => rows.filter(r => r.sla_state === s).length;
  return { epoch: manifest?.epoch ?? null, released_at: releasedAt,
    charter_sha256: manifest?.charter_sha256 ?? null,
    charter_pending_sha256: manifest?.charter_pending_sha256 ?? null,
    sla_minutes: slaMinutes, fold_age_ms: ageMs, rows,
    summary: { seats: rows.length, current: count('current'),
      within_sla: count('within-sla'), breach: count('breach'),
      charter_pending: count('charter-pending') + count('charter-only'),
      pending_report: count('pending-report'),
      unreported_past_sla: count('unreported-past-sla'),
      unknown: count('unknown') } };
}

function relayCfg() {
  const url = (process.env.AGENT_COMMS_RELAY_URL
    || 'https://relay.example.invalid').replace(/\/+$/, '');
  let token = process.env.AGENT_COMMS_RELAY_TOKEN || '';
  if (!token) {
    try {
      token = readFileSync(join(homedir(), '.config/agent-comms/relay-token'), 'utf8').trim();
    } catch { /* health-only */ }
  }
  return { url, token, agent: process.env.AGENT_COMMS_AGENT || 'HAL' };
}

async function relay(cfg, method, path, body, headers = {}) {
  const res = await fetch(`${cfg.url}${path}`, {
    method,
    headers: { ...(cfg.token ? { authorization: `Bearer ${cfg.token}` } : {}), ...headers },
    body,
  });
  const buf = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(buf.toString('utf8')); } catch { /* raw */ }
  return { status: res.status, buf, json, headers: res.headers };
}
const q = (cfg, path) =>
  `agent=${encodeURIComponent(cfg.agent)}&path=${encodeURIComponent(path)}`;

async function sharedHashes(cfg) {
  // One tree read per top dir (root read truncates at cap).
  const dirs = [...new Set(SURFACES.map(([, s]) =>
    s.includes('/') ? s.split('/')[0] : ''))];
  const map = new Map();
  for (const dir of dirs) {
    const r = await relay(cfg, 'GET', `/shared/tree?${q(cfg, dir)}`);
    if (r.status === 404) continue;
    if (r.status !== 200) throw new Error(`shared/tree ${dir}: ${r.status}`);
    for (const e of r.json.entries || [])
      if (e.type === 'file') map.set(e.path, e.sha256);
  }
  return map;
}

const argVal = (argv, name) => {
  const i = argv.indexOf(name);
  return i >= 0 && i + 1 < argv.length ? argv[i + 1] : null;
};
export const numArg = (argv, name, fallback) => {
  const raw = argVal(argv, name);
  if (raw == null) return fallback;
  const v = Number(raw);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};
async function sharedGetJson(cfg, path) {
  const r = await relay(cfg, 'GET', `/shared/file?${q(cfg, path)}`);
  return r.status === 200 ? { doc: r.json, sha256: sha256(r.buf) }
    : { doc: null, sha256: null };
}
async function sharedPutJsonCas(cfg, path, doc, prevSha256) {
  const buf = Buffer.from(JSON.stringify(doc, null, 2) + '\n', 'utf8');
  const headers = prevSha256 ? { 'if-match': `"${prevSha256}"` } : {};
  const r = await relay(cfg, 'PUT', `/shared/file?${q(cfg, path)}`, buf, headers);
  if (r.status !== 200)
    throw new Error(`shared-put ${path}: ${r.status} ${r.buf.toString('utf8').slice(0, 200)}`);
  const back = await relay(cfg, 'GET', `/shared/file?${q(cfg, path)}`);
  if (back.status !== 200 || sha256(back.buf) !== sha256(buf))
    throw new Error(`readback mismatch ${path}: ${back.status}`);
  return sha256(buf);
}

// --- operator signing (R6 C2) ---
export function operatorPublicKeyPem(root = ROOT) {
  try {
    const roster = JSON.parse(readFileSync(
      join(root, 'pc-relay', 'operator-public-key.json'), 'utf8'));
    return roster.public_key_pem ?? null;
  } catch { return null; }
}
export function manifestSignatureStatus(manifest, publicKeyPem,
    accepted = null, opts = {}) {
  if (!manifest) return { ok: false, code: 'missing',
    reason: 'no canonical manifest' };
  return checkCanonicalManifest(publicKeyPem, manifest, accepted, opts);
}
// Attach a signer result {payload, signature} to a manifest,
// refusing unless the signer signed exactly this manifest (payload
// equality) and the signature verifies against the public roster.
export function attachSignature(manifest, signResult, publicKeyPem) {
  if (!signResult?.signature)
    throw new Error('operator signer returned no signature');
  if (canonicalJson(signResult.payload)
      !== canonicalJson(canonicalManifestPayload(manifest)))
    throw new Error('operator signer signed a different payload '
      + 'than the manifest being published; refused');
  const signed = { ...manifest, signature: {
    key_id: OPERATOR_KEY_ID, algorithm: 'ed25519',
    value: signResult.signature } };
  const check = checkCanonicalManifest(publicKeyPem, signed);
  if (!check.ok)
    throw new Error(`signed manifest does not verify: ${check.reason}`);
  return signed;
}
// Sign via the PC route: SSH to Operator's PC, operator-sign.mjs reads
// the manifest on stdin and signs with the PC-only private key.
// Nothing secret crosses the wire in either direction.
export function signManifestViaPc(manifest, {
    host = process.env.ROOST_OPERATOR_SIGN_HOST || 'operator-pc',
    remote = process.env.ROOST_OPERATOR_SIGN_REMOTE
      || '$HOME/.local/lib/agent-comms-relay/operator-sign.mjs',
    publicKeyPem = operatorPublicKeyPem(), spawn = spawnSync } = {}) {
  // -F explicitly: OpenSSH resolves ~/.ssh/config from the passwd
  // home, not $HOME, on this VM — without it the operator-pc alias and
  // its proxy route are invisible and the connection resets.
  const sshConfig = process.env.ROOST_OPERATOR_SIGN_SSH_CONFIG
    || join(homedir(), '.ssh', 'config');
  const r = spawn('ssh', [...(existsSync(sshConfig)
      ? ['-F', sshConfig] : []),
    '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', host, 'node',
    remote, 'sign-canonical'],
    { input: JSON.stringify(manifest), encoding: 'utf8',
      timeout: 45_000 });
  if (r.error) throw new Error(`operator signing route failed: ${r.error.message}`);
  if (r.status !== 0)
    throw new Error(`operator signing route failed: ssh exit ${r.status} `
      + String(r.stderr || '').slice(0, 200));
  let result;
  try { result = JSON.parse(r.stdout); }
  catch { throw new Error('operator signer returned non-JSON'); }
  return attachSignature(manifest, result, publicKeyPem);
}

// Strict flag parsing (epoch-17 gate): `--help` once fell through
// to a real publish (epoch 16, 2026-12-26). Help, unknown flags
// and positionals refuse with exit 2 before any relay call.
export const PUBLISH_USAGE = 'usage: publish-canonical [--check] '
  + '[--release|--urgent] [--force] [--sign-current] '
  + '[--bootstrap-unsigned] [--coalesce-minutes N] '
  + '[--freeze [--freeze-minutes N] [--reason T]|--unfreeze] '
  + '[--ledger [--sla-minutes N] [--no-record]]';
const BOOL_FLAGS = new Set(['--check', '--release', '--urgent',
  '--force', '--sign-current', '--bootstrap-unsigned', '--freeze',
  '--unfreeze', '--ledger', '--no-record']);
const NUM_FLAGS = new Set(['--coalesce-minutes', '--freeze-minutes',
  '--sla-minutes']);
export function parseArgs(argv = []) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (BOOL_FLAGS.has(a)) continue;
    if (NUM_FLAGS.has(a)) {
      const v = argv[++i];
      if (v == null || !Number.isFinite(Number(v)) || Number(v) < 0)
        return { ok: false, error: `${a} needs a non-negative number` };
      continue;
    }
    if (a === '--reason') {
      const v = argv[++i];
      if (v == null || v.startsWith('--'))
        return { ok: false, error: '--reason needs a value' };
      continue;
    }
    return { ok: false, error: `unknown argument: ${a}` };
  }
  return { ok: true };
}

export async function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    console.error(`${parsed.error}\n${PUBLISH_USAGE}`);
    return 2;
  }
  const check = argv.includes('--check');
  const bootstrapUnsigned = argv.includes('--bootstrap-unsigned');
  const signCurrent = argv.includes('--sign-current');
  const force = argv.includes('--force');
  const urgent = argv.includes('--urgent');
  const release = argv.includes('--release');
  const coalesceMinutes = numArg(argv, '--coalesce-minutes',
    Number(process.env.ROOST_CANONICAL_COALESCE_MINUTES)
      || DEFAULT_COALESCE_MINUTES);
  const cfg = relayCfg();
  // Proof freeze set/clear: writes only canonical/proof-freeze.json,
  // never the manifest, so freezing cannot itself churn the fleet.
  if (argv.includes('--freeze') || argv.includes('--unfreeze')) {
    const prev = await sharedGetJson(cfg, FREEZE_PATH);
    const now = new Date();
    const doc = argv.includes('--unfreeze')
      ? { kind: 'roost-proof-freeze/1', frozen_at: null, until: null,
          by: cfg.agent, reason: 'unfrozen', cleared_at: now.toISOString() }
      : { kind: 'roost-proof-freeze/1', frozen_at: now.toISOString(),
          until: new Date(now.getTime()
            + numArg(argv, '--freeze-minutes', 30) * 60_000).toISOString(),
          by: cfg.agent, reason: argVal(argv, '--reason') || 'proof freeze' };
    await sharedPutJsonCas(cfg, FREEZE_PATH, doc, prev.sha256);
    console.log(JSON.stringify({ ok: true, freeze: freezeState(doc),
      doc }, null, 2));
    return 0;
  }
  // Fleet fold SLA ledger census: presence-all vs manifest epoch,
  // appended (capped) to shared canonical/fold-ledger.json.
  if (argv.includes('--ledger')) {
    const { doc: manifest } = await sharedGetJson(cfg, MANIFEST_PATH);
    const agents = FLEET_SEATS.map(encodeURIComponent).join(',');
    const pres = await relay(cfg, 'GET', `/presence-all?agents=${agents}`);
    if (pres.status !== 200)
      throw new Error(`presence-all: ${pres.status}`);
    const census = { at: new Date().toISOString(), by: cfg.agent,
      ...foldSla({ manifest, live: pres.json.live ?? {},
        slaMinutes: numArg(argv, '--sla-minutes',
          DEFAULT_FOLD_SLA_MINUTES) }) };
    if (!argv.includes('--no-record')) {
      const prev = await sharedGetJson(cfg, FOLD_LEDGER_PATH);
      const entries = [...(prev.doc?.entries ?? []), census].slice(-100);
      await sharedPutJsonCas(cfg, FOLD_LEDGER_PATH,
        { kind: 'roost-fold-ledger/1', entries }, prev.sha256);
      census.recorded = FOLD_LEDGER_PATH;
    }
    console.log(JSON.stringify({ ok: true, ...census }, null, 2));
    return census.summary.breach ? 7 : 0;
  }
  const local = [];
  for (const [repo, shared] of SURFACES) {
    const abs = join(ROOT, repo);
    if (!existsSync(abs)) throw new Error(`canonical surface missing: ${repo}`);
    const buf = readFileSync(abs);
    local.push({ path: shared, repo, buf, sha256: sha256(buf), size: buf.length,
      mtimeMs: statSync(abs).mtimeMs });
  }
  const shared = await sharedHashes(cfg);
  const prevManifestRes = await relay(cfg, 'GET', `/shared/file?${q(cfg, MANIFEST_PATH)}`);
  const prevManifest = prevManifestRes.status === 200 ? prevManifestRes.json : null;
  const drift = driftOf(local, shared);
  const manifestDrift = manifestDriftOf(shared, prevManifest);
  const regression = regressionOf(local, shared, prevManifest);
  const charterTwin = charterTwinOf(local);
  const { doc: freezeDoc } = await sharedGetJson(cfg, FREEZE_PATH);
  const changed = changedVsManifest(local, prevManifest);
  const plan = planRelease({ changedPaths: changed, prevManifest,
    localCharter: local.find(e => e.path === 'AGENTS.md')?.sha256 ?? null,
    urgent, release, coalesceMinutes, freeze: freezeDoc });
  // R6 C2: verify the previous manifest before trusting its epoch
  // as the base for anything. Signed-but-invalid is tamper evidence
  // and is never blessed or built on; unsigned needs the explicit
  // bootstrap flag (one pre-C2 transition / key-loss recovery).
  const publicKeyPem = operatorPublicKeyPem();
  const prevSig = manifestSignatureStatus(prevManifest, publicKeyPem);
  const putManifest = async doc => {
    const buf = Buffer.from(JSON.stringify(doc, null, 2) + '\n', 'utf8');
    const prev = await relay(cfg, 'GET',
      `/shared/file?${q(cfg, MANIFEST_PATH)}`);
    const headers = prev.status === 200
      ? { 'if-match': `"${sha256(prev.buf)}"` } : {};
    const r = await relay(cfg, 'PUT',
      `/shared/file?${q(cfg, MANIFEST_PATH)}`, buf, headers);
    if (r.status !== 200)
      throw new Error(`manifest put: ${r.status} `
        + r.buf.toString('utf8').slice(0, 200));
    const back = await relay(cfg, 'GET',
      `/shared/file?${q(cfg, MANIFEST_PATH)}`);
    if (back.status !== 200 || sha256(back.buf) !== sha256(buf))
      throw new Error(`manifest readback mismatch: ${back.status}`);
    return buf;
  };
  const signCurrentManifest = async () => {
    // Sign the current manifest exactly as published: no file, epoch
    // or published_at change, so the fleet fold target does not move.
    // Manifest/shared drift is reported, not blessed — fold/sync
    // still hash-check every file against the signed manifest.
    const { signature, ...unsigned } = prevManifest;
    const signed = signManifestViaPc(unsigned, { publicKeyPem });
    await putManifest(signed);
    return signed;
  };
  if (signCurrent) {
    if (!prevManifest) {
      console.log(JSON.stringify({ ok: false,
        error: 'no canonical manifest to sign; publish first' },
        null, 2));
      return 8;
    }
    if (!prevSig.ok && !(prevSig.code === 'unsigned'
        && bootstrapUnsigned)) {
      console.log(JSON.stringify({ ok: false,
        error: prevSig.code === 'unsigned'
          ? 'current manifest is unsigned: re-run with '
            + '--bootstrap-unsigned for the explicit one-time '
            + 'transition that signs it'
          : `current manifest fails verification (${prevSig.reason}); `
            + 'refusing to sign over tamper evidence — investigate, '
            + 'then publish a fresh signed epoch',
        signature: prevSig }, null, 2));
      return 8;
    }
    try {
      const signed = await signCurrentManifest();
      console.log(JSON.stringify({ ok: true, signed_current: true,
        epoch: signed.epoch, tree_sha256: signed.tree_sha256,
        published_at: signed.published_at,
        signature: manifestSignatureStatus(signed, publicKeyPem),
        manifest_drift: manifestDrift,
        note: 'manifest signed in place; epoch/tree/files unchanged' },
        null, 2));
      return 0;
    } catch (e) {
      console.log(JSON.stringify({ ok: false,
        error: `sign-current failed, nothing published: ${e.message}` },
        null, 2));
      return 8;
    }
  }
  if (check) {
    const sigOk = prevSig.ok || (bootstrapUnsigned
      && prevSig.code === 'unsigned');
    const ok = drift.length === 0 && manifestDrift.length === 0
      && regression.length === 0 && !charterTwin && sigOk;
    console.log(JSON.stringify({ ok, drift, manifest_drift: manifestDrift,
      manifest_signature: prevSig,
      regression, charter_twin: charterTwin,
      manifest_published_at: prevManifest?.published_at ?? null,
      manifest_charter_sha256: prevManifest?.charter_sha256 ?? null,
      epoch: prevManifest?.epoch ?? null,
      last_release_at: prevManifest?.last_release_at ?? null,
      charter_pending_sha256:
        prevManifest?.charter_pending_sha256 ?? null,
      freeze: freezeState(freezeDoc),
      publish_plan: { action: plan.action, kind: plan.kind,
        changed: plan.changed, epoch: plan.epoch,
        retry_after_ms: plan.retry_after_ms ?? null,
        window_opens_at: plan.window_opens_at ?? null } }, null, 2));
    return ok ? 0 : 3;
  }
  if (prevManifest && !prevSig.ok
      && !(prevSig.code === 'unsigned' && bootstrapUnsigned)) {
    console.log(JSON.stringify({ ok: false,
      error: prevSig.code === 'unsigned'
        ? 'previous canonical manifest is unsigned: publish refused '
          + 'without the explicit --bootstrap-unsigned transition flag'
        : `previous canonical manifest fails verification `
          + `(${prevSig.reason}); publish refused — investigate `
          + 'tampering instead of building on it',
      signature: prevSig }, null, 2));
    return 8;
  }
  if (charterTwin && !force) {
    console.log(JSON.stringify({ ok: false, error: 'charter copies differ; '
      + 'fold one hash into AGENTS.md and peer/AGENTS.md before publishing '
      + '(--force overrides)', charter_twin: charterTwin }, null, 2));
    return 4;
  }
  if (regression.length && !force) {
    console.log(JSON.stringify({ ok: false, error: 'stale-base publish refused: '
      + 'canonical moved since these local copies were touched; fold '
      + 'canonical/manifest.json first, or --force for a deliberate revert',
      regression,
      manifest_published_at: prevManifest?.published_at ?? null }, null, 2));
    return 4;
  }
  if (plan.action === 'noop') {
    if (prevManifest && !prevSig.ok) {
      // Noop tree but unsigned manifest (bootstrap transition):
      // sign it in place rather than leaving the fold target
      // unsigned forever because nothing else changed.
      try {
        const signed = await signCurrentManifest();
        console.log(JSON.stringify({ ok: true, noop: true,
          signed_current: true, published: [],
          epoch: signed.epoch, tree_sha256: signed.tree_sha256,
          signature: manifestSignatureStatus(signed, publicKeyPem),
          note: 'tree unchanged; unsigned manifest signed in place' },
          null, 2));
        return 0;
      } catch (e) {
        console.log(JSON.stringify({ ok: false,
          error: `signing current manifest failed: ${e.message}` },
          null, 2));
        return 8;
      }
    }
    console.log(JSON.stringify({ ok: true, noop: true, published: [],
      signature: prevSig,
      epoch: plan.epoch,
      charter_sha256: plan.charter_sha256,
      charter_pending_sha256: plan.charter_pending_sha256,
      note: 'canonical already matches local; manifest not rewritten' },
      null, 2));
    return 0;
  }
  if (plan.action === 'refuse-freeze') {
    console.log(JSON.stringify({ ok: false,
      error: 'proof freeze active: publish refused so the census '
        + 'target cannot move; wait for freeze expiry, --unfreeze, '
        + 'or --urgent for a genuine emergency',
      freeze: plan.freeze, changed: plan.changed,
      epoch: plan.epoch }, null, 2));
    return 6;
  }
  if (plan.action === 'defer-coalesce') {
    console.log(JSON.stringify({ ok: false, deferred: true,
      error: `coalesce window: canonical released at `
        + `${plan.last_release_at}; batching until `
        + `${plan.window_opens_at} so the fleet folds ONE target. `
        + 'Retry then (--release closes the batch once the window '
        + 'opens; it does not bypass it), or --urgent for a '
        + 'genuine emergency',
      changed: plan.changed, kind: plan.kind, epoch: plan.epoch,
      retry_after_ms: plan.retry_after_ms,
      window_opens_at: plan.window_opens_at }, null, 2));
    return 5;
  }
  const relaySrc = local.find(e => e.path === 'pc-relay/relay.mjs').buf.toString('utf8');
  const deskSrc = local.find(e => e.path === 'desktop/agent-room.mjs').buf.toString('utf8');
  const androidSrc = local.find(e => e.path === 'android/assets/index.html').buf.toString('utf8');
  const hostedSrc = local.find(e => e.path === 'src/hosted-client.mjs').buf.toString('utf8');
  const hashOf = path => local.find(e => e.path === path)?.sha256 ?? null;
  const entries = local.map(({ path, sha256: h, size }) => ({ path, sha256: h, size }));
  const nowIso = new Date().toISOString();
  const ledgerEntry = { at: nowIso, by: cfg.agent, epoch: plan.epoch,
    kind: plan.kind, changed: plan.changed,
    daemon_affecting: plan.daemon_affecting, urgent, release,
    charter_sha256: plan.charter_sha256,
    charter_pending_sha256: plan.charter_pending_sha256 };
  const manifest = {
    kind: 'roost-canonical-manifest/1',
    published_at: nowIso,
    published_by: cfg.agent,
    // Version epoch: bumps only on a release (daemon/client change,
    // --release, --urgent). Charter-pending/inert publishes hold it.
    epoch: plan.epoch,
    last_release_at: plan.kind === 'release' ? nowIso
      : (prevManifest?.last_release_at ?? prevManifest?.published_at ?? nowIso),
    publish_kind: plan.kind,
    coalesce_minutes: coalesceMinutes,
    release_ledger: [...(prevManifest?.release_ledger ?? []),
      ledgerEntry].slice(-20),
    relay_version: versionOf(relaySrc, 'RELAY_VERSION'),
    desktop_version: versionOf(deskSrc, 'UI_VERSION'),
    // Effective charter = People comparison target. A charter-only
    // publish holds this and names the new bytes pending instead,
    // so the fleet does not flip Outdated on a charter move alone.
    charter_sha256: plan.charter_sha256,
    charter_pending_sha256: plan.charter_pending_sha256,
    charter_latest_sha256: hashOf('AGENTS.md'),
    peer_sha256: hashOf('peer/agent-peer.mjs'),
    // Client-version expectations (People list outdated badges):
    // relay compares each running client's startup hash/version
    // against exactly these canonical values.
    hal_sha256: hashOf('hal-listener.mjs'),
    desktop_sha256: hashOf('desktop/agent-room.mjs'),
    hosted_sha256: hashOf('src/hosted-client.mjs'),
    hosted_version: versionOf(hostedSrc, 'HOSTED_CLIENT_VERSION'),
    android_sha256: hashOf('android/assets/index.html'),
    android_version: versionOf(androidSrc, 'ANDROID_VERSION'),
    tree_sha256: treeHash(entries),
    files: entries,
    note: 'Canonical mirrors are read-only. Fetch this manifest first '
      + 'and VERIFY its operator signature + epoch/tree (pc-relay/'
      + 'operator-signing.mjs checkCanonicalManifest against '
      + 'pc-relay/operator-public-key.json) before folding or syncing; '
      + 'refuse unsigned/tampered/downgrade manifests. A file whose '
      + 'sha256 differs from here is stale. Edit canonical source, '
      + 'then tools/publish-canonical.mjs (relay/desktop also '
      + 'self-publish on boot).',
  };
  // R6 C2: sign BEFORE any file is PUT. If the PC signing route is
  // unavailable the publish refuses with nothing written, unless
  // the explicit bootstrap flag accepts an unsigned manifest (which
  // the relay then refuses until --sign-current signs it).
  let signedManifest = manifest;
  let signatureStatus;
  try {
    signedManifest = signManifestViaPc(manifest, { publicKeyPem });
    signatureStatus = manifestSignatureStatus(signedManifest,
      publicKeyPem,
      prevManifest && prevSig.ok ? { epoch: prevManifest.epoch,
        tree_sha256: prevManifest.tree_sha256,
        published_at: prevManifest.published_at } : null);
    if (!signatureStatus.ok)
      throw new Error(`anti-downgrade check vs previous manifest: `
        + signatureStatus.reason);
  } catch (e) {
    if (!bootstrapUnsigned) {
      console.log(JSON.stringify({ ok: false,
        error: `manifest signing failed, nothing published: `
          + `${e.message}. Signing needs the PC route (SSH `
          + 'operator-pc operator-sign.mjs); --bootstrap-unsigned '
          + 'publishes unsigned explicitly and the relay will '
          + 'refuse it until signed.' }, null, 2));
      return 8;
    }
    signatureStatus = { ok: false, code: 'unsigned',
      bootstrap: true, reason: `published UNSIGNED via explicit `
        + `bootstrap mode (signing failed: ${e.message}); relay `
        + 'refuses it until --sign-current signs it' };
    console.error(`WARNING: ${signatureStatus.reason}`);
  }
  const published = [];
  for (const e of local) {
    if (shared.get(e.path) === e.sha256) continue;
    const headers = shared.has(e.path)
      ? { 'if-match': `"${shared.get(e.path)}"` } : {};
    const r = await relay(cfg, 'PUT', `/shared/file?${q(cfg, e.path)}`, e.buf, headers);
    if (r.status !== 200)
      throw new Error(`shared-put ${e.path}: ${r.status} ${r.buf.toString('utf8').slice(0, 200)}`);
    // Read back and hash-verify: a publish that cannot be fetched
    // hash-exact is not published.
    const back = await relay(cfg, 'GET', `/shared/file?${q(cfg, e.path)}`);
    if (back.status !== 200 || sha256(back.buf) !== e.sha256)
      throw new Error(`readback mismatch ${e.path}: ${back.status}`);
    published.push(e.path);
  }

  await putManifest(signedManifest);
  console.log(JSON.stringify({
    ok: true, published, unchanged: local.length - published.length,
    manifest: MANIFEST_PATH, tree_sha256: manifest.tree_sha256,
    epoch: manifest.epoch, publish_kind: manifest.publish_kind,
    last_release_at: manifest.last_release_at,
    relay_version: manifest.relay_version,
    desktop_version: manifest.desktop_version,
    charter_sha256: manifest.charter_sha256,
    charter_pending_sha256: manifest.charter_pending_sha256,
    peer_sha256: manifest.peer_sha256,
    android_version: manifest.android_version,
    hosted_version: manifest.hosted_version,
    signature: signatureStatus,
  }, null, 2));
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(code => process.exit(code)).catch(e => {
    console.error(JSON.stringify({ ok: false, error: e.message }));
    process.exit(1);
  });
}
