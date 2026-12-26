// Forge-lite (Operator 2026-12-25 11:47 PST: "do the forge-lite thing").
// Relay-local bare git repo, branch per task, board-ledger scopes,
// push checks (identity/signature/scope/fencing/secrets), one-at-a-time
// landing queue with conflict refusal + merged-tree tests, format-patch
// lane, diff/PR-style review. Only the landing bot writes main.
// Yjs/collab stays for docs; code moves through here.
//
// Security posture: fail closed. Agent code is never executed by forge
// except the operator-configured merged-tree test command, run with a
// stripped environment in the merged worktree. Production should point
// that command at the landing-gate container (src/landing-gate.mjs);
// until wired, testCommand is operator config, never agent-supplied.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';

const SECRET_NAME = /(^|\/)(\.env(\..*)?|.*token.*|.*secret.*|.*credential.*|id_rsa.*|id_ed25519.*|.*\.pem|.*\.key|.*\.p12|.*\.pfx|\.npmrc|\.netrc|\.ssh|\.aws|\.gnupg|auth\.json)$/i;
const SECRET_CONTENT = /(-----BEGIN [A-Z ]*PRIVATE KEY-----|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})/;
export const slugify = s => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'task';
export function globMatch(glob, file) {
  const g = String(glob).trim().replace(/^\.\//, '');
  const f = String(file).replace(/^\.\//, '');
  if (!g) return false;
  if (g.endsWith('/**')) return f === g.slice(0, -3) || f.startsWith(g.slice(0, -2));
  if (!g.includes('*')) return f === g || f.startsWith(g.replace(/\/?$/, '/'));
  const re = new RegExp('^' + g.split('**').map(part =>
    part.split('*').map(x => x.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('[^/]*')
  ).join('.*') + '$');
  return re.test(f);
}
export const inScope = (scopes, file) => (scopes || []).some(g => globMatch(g, file));

// Scope normalization (audit lane D): one canonical spelling per
// scope so immutability compares meaning, not punctuation. Bare
// directory names ('peer', './peer/', 'peer/') become 'peer/**';
// file scopes keep their name ('AGENTS.md', 'pc-relay/relay.mjs');
// duplicates collapse. Whole-tree scopes ('**', '*', './**',
// '**/*', '*/**') are refused however spelled: declare concrete
// paths/globs. Absolute/'..' scopes are refused too.
const BROAD_SCOPES = new Set(['**', '*', '**/*', '**/**', '*/**']);
export function normalizeScopes(scopes) {
  if (!Array.isArray(scopes) || !scopes.length
      || scopes.some(x => typeof x !== 'string' || !x.trim()))
    return { ok: false,
      error: 'declared scope globs required (non-empty array)' };
  const out = [];
  for (let raw of scopes) {
    let g = raw.trim().replace(/\\/g, '/');
    while (g.startsWith('./')) g = g.slice(2);
    g = g.replace(/\/+$/, '');
    if (!g || g.startsWith('/') || g.split('/').includes('..'))
      return { ok: false, error: `invalid scope: ${raw}` };
    if (BROAD_SCOPES.has(g))
      return { ok: false,
        error: 'scope too broad: declare concrete paths/globs, not **' };
    if (!g.includes('*') && !g.split('/').at(-1).includes('.'))
      g = `${g}/**`;
    if (!out.includes(g)) out.push(g);
  }
  return { ok: true, scopes: out };
}

// Canonical Roost surfaces mirrored into forge main by syncCanonical.
// Mirror of SURFACES repo paths in tools/publish-canonical.mjs (the
// shared-tree publisher); test/forge-canonical-sync.test.mjs pins the
// two lists equal so they cannot drift. Forge main was seed README +
// proof files only, disconnected from canonical source, so claimed
// branches had no real files to patch (Operator screenshot 2026-12-25
// 16:25 PST: 8 branches, 5 working, all "no files submitted").
export const CANONICAL_SURFACES = [
  'AGENTS.md', 'peer/AGENTS.md', 'peer/agent-peer.mjs',
  'peer/watchdog.mjs', 'peer/README.md', 'desktop/agent-room.mjs',
  'desktop/README.md', 'pc-relay/relay.mjs',
  'pc-relay/reply-ledger.mjs', 'pc-relay/research-api.mjs',
  'pc-relay/jobs-api.mjs', 'pc-relay/forge-lite.mjs',
  'pc-relay/forge-jobs-convergence.mjs',
  'pc-relay/job-enforcement.mjs', 'pc-relay/client-update.mjs',
  'pc-relay/usage-bench.mjs', 'pc-relay/usage-watchdog.mjs',
  'src/usage-report.mjs',
  'pc-relay/github-jobs-sync.mjs',
  'pc-relay/job-ingest.mjs',
  'pc-relay/operator-signing.mjs', 'pc-relay/operator-public-key.json',
  'pc-relay/README.md', 'collab/cli.mjs', 'collab/README.md',
  'hal-listener.mjs', 'src/addressing.mjs', 'src/dedupe.mjs',
  'src/warm-responder.mjs', 'src/task-handoff.mjs',
  'src/social-ping-guard.mjs', 'src/hosted-client.mjs',
  'docs/HOW-TO-USE-ROOST.md', 'docs/FILE-SHARING.md',
  'tools/publish-canonical.mjs', 'tools/audit-rotation.mjs',
  'src/research-swarm.mjs', 'tools/research-swarm.mjs',
  'android/assets/index.html',
];

// Deadline enforcement (Operator 2026-12-25: forge had 1 diff, nearly
// all branches empty/idle, barely landed). Every claimed entry
// carries diff_deadline (claim/rebase/reclaim -> first diff),
// review_deadline (submit -> verdict), land_deadline (approve ->
// landed). Defaults 30m/15m/15m; operator-configurable via
// createForge({deadlines}) / relay env FORGE_*_DEADLINE_MS.
export const FORGE_DEADLINES = Object.freeze({
  diff_ms: 30 * 60e3, review_ms: 15 * 60e3, land_ms: 15 * 60e3 });
const posMs = (v, dflt) => Number.isFinite(Number(v)) && Number(v) > 0
  ? Math.round(Number(v)) : dflt;
// Counts visible everywhere (forge status, ledger, clients,
// desktop header): one summary shape, computed from entry views
// (is_empty/overdue_kind already resolved against git by view()).
export function forgeSummary(entries = [], landed = [], t = Date.now()) {
  const byState = {}, emptyBy = {}, landedBy = {};
  const isEmpty = e => ['claimed', 'conflict'].includes(e.state)
    && (e.is_empty ?? e.empty
      ?? (!(e.files || []).length && e.head_sha === e.base_sha));
  let empty = 0, overdue = 0, filesSubmitted = 0, oldestEmpty = null;
  let reviewAssigned = 0, reviewUnassigned = 0;
  for (const e of entries) {
    byState[e.state] = (byState[e.state] || 0) + 1;
    if (e.overdue || e.overdue_kind) overdue++;
    if (e.state === 'review') {
      if (e.assigned_reviewer && e.assigned_reviewer !== 'Operator'
          && e.assigned_reviewer !== e.agent) reviewAssigned++;
      else reviewUnassigned++;
    }
    if (!['released', 'expired'].includes(e.state))
      filesSubmitted += (e.files || []).length;
    if (isEmpty(e)) {
      empty++; emptyBy[e.agent] = (emptyBy[e.agent] || 0) + 1;
      const since = e.claimed_at ?? e.created_at ?? t;
      if (!oldestEmpty || since < oldestEmpty.since)
        oldestEmpty = { since, job_id: e.job_id, agent: e.agent };
    }
  }
  // Landed truth is the landed log union landed entries (a landed
  // entry later reclaimed must not erase the landing from counts).
  const landedKeys = new Set();
  for (const l of landed || []) {
    const k = `${l.job_id}:${l.sha || l.landed_sha || ''}`;
    if (landedKeys.has(k)) continue; landedKeys.add(k);
    const agent = l.agent
      || entries.find(e => e.job_id === l.job_id)?.agent || '(unknown)';
    landedBy[agent] = (landedBy[agent] || 0) + 1;
  }
  for (const e of entries) {
    if (e.state !== 'landed') continue;
    const k = `${e.job_id}:${e.landed_sha || ''}`;
    if (landedKeys.has(k)) continue; landedKeys.add(k);
    landedBy[e.agent] = (landedBy[e.agent] || 0) + 1;
  }
  return { total: entries.length, by_state: byState,
    claimed: byState.claimed || 0, conflict: byState.conflict || 0,
    empty, overdue, review: byState.review || 0,
    review_assigned: reviewAssigned,
    review_unassigned: reviewUnassigned,
    approved: (byState.approved || 0) + (byState.queued || 0),
    queued: byState.queued || 0, landed: landedKeys.size,
    released: byState.released || 0, expired: byState.expired || 0,
    files_submitted: filesSubmitted, landed_by_agent: landedBy,
    empty_by_agent: emptyBy,
    oldest_empty_age_ms: oldestEmpty
      ? Math.max(0, t - oldestEmpty.since) : 0,
    oldest_empty_job_id: oldestEmpty?.job_id || null,
    oldest_empty_agent: oldestEmpty?.agent || null };
}

// Agent review assignment (Operator 2026-12-25: "needs review" read as
// for him/HAL; he does nothing, agents handle). Submit auto-assigns
// the least-loaded non-author AGENT reviewer: Operator is never in the
// pool, HAL only when no peer is available. Load = review entries
// already assigned to that agent; ties break by pool order so the
// choice is deterministic and sequential submits spread the load.
export const FORGE_REVIEWER_POOL = Object.freeze(
  ['Bond', 'Nord', 'Nine', 'Ten', 'Wren', 'Muse', 'Lark', 'HAL']);
export function pickForgeReviewer({ pool = FORGE_REVIEWER_POOL,
    author = null, entries = [], exclude = null } = {}) {
  const clean = [...new Set((pool || []).map(x => String(x || '').trim()))]
    .filter(r => r && r !== author && r !== exclude
      && r !== 'Operator' && r.toLowerCase() !== 'operator');
  const peers = clean.filter(r => r !== 'HAL');
  const candidates = peers.length ? peers : clean;
  if (!candidates.length) return null;
  const load = r => (entries || []).filter(x => x.state === 'review'
    && x.assigned_reviewer === r).length;
  return candidates.slice().sort((a, b) => load(a) - load(b)
    || candidates.indexOf(a) - candidates.indexOf(b))[0];
}
export const isAgentReviewer = (r, author) => !!r && r !== author
  && r !== 'Operator' && String(r).toLowerCase() !== 'operator';
export const FORGE_SMOKE_TEST = ['node', '-e',
  "const fs=require('fs');const walk=d=>fs.readdirSync(d,{withFileTypes:true}).flatMap(e=>e.name==='.git'?[]:e.isDirectory()?walk(d+'/'+e.name):[d+'/'+e.name]);const bad=walk('.').filter(f=>{const b=f.split('/').pop().toLowerCase();return b==='.env'||b.includes('token')||b.includes('secret')||b==='id_rsa'||b==='id_ed25519'||b.endsWith('.pem')||b.endsWith('.key')});if(bad.length){console.error('secret-shaped in merged tree',bad);process.exit(1)}console.log('forge merged-tree smoke ok')"];
export function createForge({ root, testCommand = FORGE_SMOKE_TEST,
    requireSigned = true, now = () => Date.now(), deadlines = {},
    statusCacheMs = 1000, signingKeyFor: signingKeyOverride = null } = {}) {
  const DL = { diff_ms: posMs(deadlines.diff_ms ?? deadlines.diffMs, FORGE_DEADLINES.diff_ms),
    review_ms: posMs(deadlines.review_ms ?? deadlines.reviewMs, FORGE_DEADLINES.review_ms),
    land_ms: posMs(deadlines.land_ms ?? deadlines.landMs, FORGE_DEADLINES.land_ms) };
  if (!root) throw new Error('forge root required');
  const bare = path.join(root, 'forge.git');
  const worktrees = path.join(root, 'worktrees');
  const statePath = path.join(root, 'forge-state.json');
  fs.mkdirSync(worktrees, { recursive: true, mode: 0o700 });
  const git = (args, opts = {}) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, ...opts }).trim();
  const gitBare = (args, opts = {}) => git(['--git-dir', bare, ...args], opts);
  const tryGit = (args, opts = {}) => { try { return git(args, opts); } catch { return null; } };

  let state = { version: 1, entries: {}, queue: [], landed: [] };
  if (fs.existsSync(statePath)) {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (!parsed || typeof parsed.entries !== 'object') throw new Error('forge state corrupt: refusing to start empty');
    state = parsed;
  }
  // Status cache (R6): status() ran git per claimed entry plus
  // ensureRepo/allowed-signers on every poll, on the relay thread.
  // Cached for statusCacheMs (default 1s), invalidated by every
  // persist() (all forge mutations persist), clone-on-return so
  // callers cannot mutate the cached copy. External worktree
  // commits not made through forge can stale is_empty/main_sha by
  // at most the TTL; status({fresh:true}) bypasses.
  let statusCache = null;
  function persist() {
    statusCache = null;
    const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try { fs.writeFileSync(fd, JSON.stringify(state, null, 1)); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, statePath);
  }
  // Async-land crash recovery: an entry left queued+landing_async
  // with no landing lock was interrupted mid-test (relay restart);
  // return it to approved for a fresh land attempt, never stuck.
  if (!fs.existsSync(path.join(root, '.landing.lock'))) {
    let recovered = false;
    for (const e of Object.values(state.entries)) {
      if (e.state === 'queued' && e.landing_async) {
        e.state = 'approved'; delete e.landing_async;
        e.history = e.history || [];
        e.history.push({ at: now(), event: 'land_async_interrupted',
          note: 'async landing interrupted (restart); back to approved' });
        recovered = true;
      }
    }
    if (recovered) { try { persist(); } catch {} }
  }
  function ensureRepo(seedFiles = { 'README.md': '# Roost forge-lite\n\nBranch per task. Only the landing bot writes main.\n' }) {
    if (!fs.existsSync(path.join(bare, 'HEAD'))) {
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      git(['init', '--bare', '-b', 'main', bare]);
    }
    if (!tryGit(['--git-dir', bare, 'rev-parse', '--verify', 'refs/heads/main'])) {
      const seed = path.join(root, '.seed');
      fs.rmSync(seed, { recursive: true, force: true });
      git(['init', '-b', 'main', seed]);
      for (const [rel, content] of Object.entries(seedFiles)) {
        const p = path.join(seed, rel);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, content);
      }
      git(['-C', seed, 'add', '-A']);
      git(['-C', seed, '-c', 'user.name=Roost Landing Bot', '-c', 'user.email=landing-bot@roost.invalid', 'commit', '-m', 'forge-lite: seed main']);
      git(['-C', seed, 'push', bare, 'main']);
      fs.rmSync(seed, { recursive: true, force: true });
    }
    // Server-side guard: pre-receive hook refuses direct main writes
    // unless FORGE_LANDING_BOT=1 (set only by land()).
    const hook = path.join(bare, 'hooks', 'pre-receive');
    fs.writeFileSync(hook, `#!/bin/sh
while read old new ref; do
  if [ "$ref" = "refs/heads/main" ] && [ "$FORGE_LANDING_BOT" != "1" ]; then
    echo "forge-lite: only the landing bot writes main" >&2; exit 1
  fi
  case "$ref" in refs/heads/agents/*|refs/heads/main) ;; *)
    echo "forge-lite: ref not allowed: $ref" >&2; exit 1;; esac
done
exit 0
`, { mode: 0o755 });
    return { bare, main_sha: mainSha() };
  }
  const mainSha = () => gitBare(['rev-parse', 'refs/heads/main']);
  const entry = jobId => state.entries[jobId] || null;
  const err = (status, error, extra = {}) => ({ status, json: { ok: false, error, ...extra } });
  const ok = (status, json) => ({ status, json: { ok: true, ...json } });
  const lastEventAt = (e, events) => {
    const hits = (e.history || []).filter(h => events.includes(h.event));
    return hits.length ? Math.max(...hits.map(h => h.at || 0)) : null;
  };
  // Legacy entries (claimed before deadlines existed) backfill from
  // their last claim/rebase/submit/approve history, so a branch
  // empty for hours is honestly overdue on first status/sweep after
  // deploy, not granted a fresh 30m for having been idle.
  function ensureDeadlines(e) {
    if (!e) return false;
    let changed = false;
    if (['claimed', 'conflict'].includes(e.state) && !e.diff_deadline) {
      const start = e.claimed_at || lastEventAt(e,
        ['claimed', 'rebased_onto_main', 'rebased_onto_canonical_main',
         'review_changes', 'conflict']) || e.created_at || now();
      e.claimed_at = e.claimed_at || start;
      e.diff_deadline = start + DL.diff_ms; changed = true;
    }
    if (e.state === 'review' && !e.review_deadline) {
      const start = e.submitted_at || lastEventAt(e, ['submitted'])
        || e.updated_at || e.created_at || now();
      e.submitted_at = e.submitted_at || start;
      e.review_deadline = start + DL.review_ms; changed = true;
    }
    if (['approved', 'queued'].includes(e.state) && !e.land_deadline) {
      const start = e.approved_at || lastEventAt(e, ['review_approve'])
        || e.updated_at || e.created_at || now();
      e.approved_at = e.approved_at || start;
      e.land_deadline = start + DL.land_ms; changed = true;
    }
    return changed;
  }
  function overdueKind(e, t = now()) {
    ensureDeadlines(e);
    if (['claimed', 'conflict'].includes(e.state)
        && e.diff_deadline && t > e.diff_deadline) return 'diff';
    if (e.state === 'review' && e.review_deadline
        && t > e.review_deadline) return 'review';
    if (['approved', 'queued'].includes(e.state) && e.land_deadline
        && t > e.land_deadline) return 'land';
    return null;
  }
  function entryEmpty(e) {
    if (!['claimed', 'conflict'].includes(e.state)) return false;
    try { return emptyBranch(e).empty; }
    catch { return !(e.files || []).length
      && e.head_sha === e.base_sha; }
  }
  // Fresh diff window: claim/reclaim/rebase/changes/conflict.
  // Same-agent fence-refresh re-claim deliberately does NOT call
  // this — re-claiming an empty branch must not reset its clock.
  function setDiffDeadline(e, at = now()) {
    e.claimed_at = at; e.diff_deadline = at + DL.diff_ms;
    e.review_deadline = null; e.land_deadline = null;
    e.overdue_escalated_for = null; e.overdue_since = null;
    return e.diff_deadline;
  }
  const view = e => { if (!e) return e; ensureDeadlines(e);
    const { fence_hash, ...rest } = e;
    const kind = overdueKind(e);
    return { ...rest, worktree: undefined,
      worktree_path: e.worktree || null, is_empty: entryEmpty(e),
      overdue: !!kind, overdue_kind: kind }; };

  function claim({ jobId, agent, scopes: rawScopes = [], epoch = 1, title = '' } = {}) {
    ensureRepo();
    if (!jobId || !agent) return err(400, 'jobId and agent required');
    const norm = normalizeScopes(rawScopes);
    if (!norm.ok) return err(400, norm.error);
    const scopes = norm.scopes;
    const existing = entry(jobId);
    // Released/landed entries are history, not a hold: re-claim
    // (same or new agent) starts fresh below. Immutability and the
    // held-by refusal apply only to live states.
    let fresh = !existing
      || ['released', 'landed', 'expired'].includes(existing.state);
    // Reassign path: another agent claiming a job whose forge entry
    // is past its diff deadline with no diff (ledger already
    // released/reassigned it cap-checked) expires the empty branch
    // here instead of 409ing on the idle holder forever. Work with
    // commits or a dirty worktree is never expired under its author.
    if (existing && !fresh && existing.agent !== agent
        && ['claimed', 'conflict'].includes(existing.state)
        && overdueKind(existing) === 'diff'
        && entryEmpty(existing) && !worktreeDirty(existing)) {
      expireEntry(existing, { by: agent,
        reason: 'diff_deadline_expired_on_reclaim' });
      fresh = true;
    }
    if (existing && !fresh && existing.agent !== agent)
      return err(409, `job already held by ${existing.agent}`, { entry: view(existing) });
    if (existing && !fresh && existing.agent === agent) {
      const prev = normalizeScopes(existing.scopes);
      const same = prev.ok
        && JSON.stringify([...prev.scopes].sort())
          === JSON.stringify([...scopes].sort());
      if (!same)
        return err(409, 'scope immutable while claimed: HAL re-scope bumps epoch and invalidates branch');
    }
    const agentSlug = slugify(agent);
    const branch = `agents/${agentSlug}/${slugify(jobId.replace(/^job-/, ''))}`;
    const base = mainSha();
    const wt = path.join(worktrees, `${agentSlug}-${slugify(jobId)}`);
    if (fresh && existing && fs.existsSync(wt)
        && tryGit(['-C', wt, 'status', '--porcelain']))
      return err(409, 'previous worktree has uncommitted changes preserved on disk; clean it up before re-claiming fresh',
        { entry: view(existing), worktree_path: wt });
    if (!fs.existsSync(wt)) {
      const branchExists = tryGit(['--git-dir', bare, 'rev-parse', '--verify', `refs/heads/${branch}`]);
      gitBare(['worktree', 'add', ...(branchExists ? [] : ['-b', branch]), wt, branchExists ? branch : base]);
    }
    if (fresh && existing) {
      // Fresh stint: branch/worktree reset onto current main so no
      // stale base/head/reviews/landed_sha leaks into the new claim
      // (old commits stay reachable via reflog + history record).
      if (tryGit(['-C', wt, 'symbolic-ref', '--short', 'HEAD']) !== branch)
        return err(409, 'previous worktree is on another branch; clean it up before re-claiming fresh',
          { entry: view(existing), worktree_path: wt });
      git(['-C', wt, 'reset', '--hard', base]);
      git(['-C', wt, 'clean', '-fd']);
    }
    const e = existing && !fresh ? existing : {
      job_id: jobId, title, agent, branch, base_sha: base, epoch,
      scopes, state: 'claimed', head_sha: base, reviews: [], files: [],
      last_error: null, claimed_at: now(),
      diff_deadline: now() + DL.diff_ms, review_deadline: null,
      land_deadline: null, submitted_at: null, approved_at: null,
      assigned_reviewer: null, expired_at: null, expiry_reason: null,
      review_escalations: 0,
      created_at: existing?.created_at || now(),
      history: existing ? [...existing.history] : [],
      ...(existing ? { reclaimed_from: { agent: existing.agent,
        state: existing.state, base_sha: existing.base_sha,
        head_sha: existing.head_sha,
        landed_sha: existing.landed_sha || null } } : {}),
    };
    // Re-claim self-heal: an empty claimed branch stranded on an old
    // main (canonical sync, or any landing since claim) moves onto
    // current main instead of patching against files that are not
    // there. Commits or a dirty worktree are never rewritten.
    let rebased = null;
    if (existing && existing.agent === agent
        && ['claimed', 'conflict'].includes(existing.state)
        && existing.base_sha && existing.base_sha !== base
        && emptyBranch(existing).empty && !worktreeDirty(existing)
        && worktreeBranchOk(existing)) {
      rebaseEmpty(existing, base);
      rebased = { from_base: existing.base_sha, to_base: base };
      existing.base_sha = base; existing.head_sha = base;
      existing.files = []; existing.reviews = [];
      setDiffDeadline(existing);
      existing.history.push({ at: now(), event: 'rebased_onto_main',
        by: agent, ...rebased, diff_deadline: existing.diff_deadline });
    }
    // Epoch never decreases: syncCanonical bumps it when it rebases a
    // branch, and a re-claim carrying the older lease epoch must not
    // resurrect the superseded fence generation. The response entry
    // carries the effective epoch for the client to store.
    e.epoch = Math.max(Number(epoch) || 1, existing?.epoch || 0);
    e.scopes = scopes; e.worktree = wt; e.last_error = null;
    if (!fresh) ensureDeadlines(e); // fence refresh keeps the clock
    const fenceToken = crypto.randomBytes(16).toString('hex');
    e.fence_hash = crypto.createHash('sha256').update(fenceToken).digest('hex');
    e.history.push({ at: now(), event: 'claimed', by: agent, base_sha: e.base_sha, epoch: e.epoch, scopes, diff_deadline: e.diff_deadline });
    state.entries[jobId] = e; persist();
    return ok(201, { entry: view(e), branch, base_sha: e.base_sha,
      deadlines: DL,
      ...(rebased ? { rebased } : {}),
      worktree_path: wt, fence_token: fenceToken,
      instructions: `remote peers: job-push <id> <patchfile> "msg" (POST /forge/${jobId}/push-patch) applies+commits signed in the PC worktree ${wt} on ${branch}; then job-submit; non-author review; landing bot merges main` });
  }

  const branchHead = e =>
    tryGit(['--git-dir', bare, 'rev-parse', '--verify', `refs/heads/${e.branch}`]);
  // Empty = no commits beyond base_sha. Only empty branches may be
  // moved onto a newer main mechanically; anything with commits is
  // the author's to rebase/resubmit (never rewritten under them).
  function emptyBranch(e) {
    const head = branchHead(e);
    if (!head) return { head: null, commits: null, empty: false };
    const commits = gitBare(['rev-list', `${e.base_sha}..${head}`])
      .split('\n').filter(Boolean).length;
    return { head, commits, empty: commits === 0 };
  }
  const worktreeDirty = e => !!(e.worktree && fs.existsSync(e.worktree)
    && tryGit(['-C', e.worktree, 'status', '--porcelain']));
  const worktreeBranchOk = e => !(e.worktree && fs.existsSync(e.worktree))
    || tryGit(['-C', e.worktree, 'symbolic-ref', '--short', 'HEAD']) === e.branch;
  function rebaseEmpty(e, target) {
    if (e.worktree && fs.existsSync(e.worktree))
      git(['-C', e.worktree, 'reset', '--hard', target]);
    else gitBare(['update-ref', `refs/heads/${e.branch}`, target, branchHead(e)]);
  }
  // Rename/symlink/gitlink gates (R6): every scope check runs on
  // --no-renames raw entries, so a rename is a delete of the old
  // path PLUS an add of the new path and BOTH sides must be in
  // scope (rename detection previously showed only the destination,
  // letting an in-scope destination delete an out-of-scope source).
  // Symlink (120000) and gitlink/submodule (160000) modes are
  // refused on either side of any entry: forge carries regular
  // files only, never a link out of the tree or a nested repo pin.
  const FORBIDDEN_MODES = new Set(['120000', '160000']);
  function parseRawDiff(out) {
    // `git diff --raw -z --no-renames`: ":100644 100644 abc def M\0path\0"
    const entries = [], parts = String(out || '').split('\0');
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const m = parts[i].match(/^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([A-Z])$/);
      if (m) entries.push({ oldMode: m[1], newMode: m[2],
        status: m[3], path: parts[i + 1] });
    }
    return entries;
  }
  function changedEntries(base, head) {
    return parseRawDiff(tryGit(['--git-dir', bare, 'diff', '--raw',
      '-z', '--no-renames', `${base}..${head}`]) || '');
  }
  const entryFiles = entries => [...new Set(entries.map(x => x.path))];
  const forbiddenModeEntries = entries => entries.filter(x =>
    FORBIDDEN_MODES.has(x.oldMode) || FORBIDDEN_MODES.has(x.newMode));
  function changedFiles(base, head) {
    return entryFiles(changedEntries(base, head));
  }
  function commitSigned(sha) {
    const raw = gitBare(['cat-file', 'commit', sha]);
    return /^gpgsig /m.test(raw) || /^gpgsig-sha256 /m.test(raw);
  }
  // Push/submit refusals persist on the entry (last_error +
  // history) so forge-status and the job ledger show why the last
  // attempt failed instead of a silent no-op; success clears it.
  // Only the owner's own refusals persist — an identity-mismatch
  // probe must not scribble on someone else's entry.
  function refuse(e, status, error, extra = {}, event = 'refused') {
    if (e) {
      e.last_error = { at: now(), event, status, error,
        ...(extra.files ? { files: extra.files } : {}) };
      e.updated_at = now();
      e.history.push({ at: now(), event: `${event}_refused`,
        by: e.agent, status, error });
      persist();
    }
    return err(status, error, { ...extra,
      ...(e ? { entry: view(e) } : {}) });
  }
  // Push validation — the server-side gate, callable from a hook or API.
  function validatePush({ jobId, agent, epoch, fenceToken, ref, newSha } = {}) {
    ensureRepo();
    if (ref === 'refs/heads/main' && agent !== 'landing-bot')
      return err(403, 'only the landing bot writes main');
    const e = entry(jobId);
    if (!e) return err(404, 'no forge entry for job (claim first)');
    if (e.agent !== agent) return err(403, `identity mismatch: branch held by ${e.agent}`);
    const bad = (status, error, extra) =>
      refuse(e, status, error, extra, 'submit');
    if (Number(epoch) !== Number(e.epoch))
      return bad(409, 'stale fencing epoch: lease superseded, re-claim before pushing', { epoch: e.epoch });
    if (e.fence_hash) {
      const got = fenceToken ? crypto.createHash('sha256').update(String(fenceToken)).digest('hex') : '';
      if (!got || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(e.fence_hash)))
        return bad(409, 'fencing token required/mismatch: zombie or superseded claim cannot push');
    }
    const head = newSha || tryGit(['--git-dir', bare, 'rev-parse', `refs/heads/${e.branch}`]);
    if (!head) return bad(404, 'branch head not found');
    const entries = changedEntries(e.base_sha, head);
    const files = entryFiles(entries);
    if (!files.length) return bad(400, 'no changes vs base_sha');
    const badModes = forbiddenModeEntries(entries);
    if (badModes.length) return bad(403,
      'symlink/gitlink modes (120000/160000) refused',
      { files: entryFiles(badModes),
        modes: badModes.map(x => ({ path: x.path, status: x.status,
          old_mode: x.oldMode, new_mode: x.newMode })) });
    const out = files.filter(f => !inScope(e.scopes, f));
    if (out.length) return bad(403, 'out-of-scope files refused', { files: out, scopes: e.scopes });
    const secretNames = files.filter(f => SECRET_NAME.test(f));
    if (secretNames.length) return bad(403, 'secret-shaped files refused', { files: secretNames });
    const diff = gitBare(['diff', '--no-renames', `${e.base_sha}..${head}`]);
    if (SECRET_CONTENT.test(diff)) return bad(403, 'secret-shaped content refused');
    const commits = gitBare(['rev-list', `${e.base_sha}..${head}`]).split('\n').filter(Boolean);
    if (requireSigned) {
      const unsigned = commits.filter(c => !commitSigned(c));
      if (unsigned.length) return bad(403, 'unsigned commits refused', { commits: unsigned });
    }
    return ok(200, { head_sha: head, files, commits });
  }

  // Per-agent relay-side SSH signing keys (push-patch lane): peers
  // are remote and cannot write the PC worktree, so the relay
  // applies their patch and commits signed with a key it generates
  // per agent under <root>/keys (0600, never leaves the PC). This
  // proves "relay applied this for the bound identity + fence", not
  // peer-held-key custody — allowed-signers export makes the roster
  // auditable; presence-only signature check stays until roster
  // enforcement lands.
  const keysDir = path.join(root, 'keys');
  function signingKeyFor(agent) {
    fs.mkdirSync(keysDir, { recursive: true, mode: 0o700 });
    const slug = slugify(agent);
    const key = path.join(keysDir, slug);
    if (!fs.existsSync(key)) {
      execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-q',
        '-C', `${slug}@roost.invalid`, '-f', key]);
      fs.chmodSync(key, 0o600);
    }
    const pub = fs.readFileSync(`${key}.pub`, 'utf8').trim();
    // Rebuild allowed_signers from every generated public key.
    const lines = fs.readdirSync(keysDir).filter(f => f.endsWith('.pub'))
      .sort().map(f => `${f.slice(0, -4)}@roost.invalid `
        + fs.readFileSync(path.join(keysDir, f), 'utf8').trim());
    fs.writeFileSync(path.join(root, 'allowed_signers'),
      lines.join('\n') + '\n', { mode: 0o644 });
    return { key, pub, email: `${slug}@roost.invalid` };
  }
  // Operator/test seam only (same trust as testCommand, never
  // agent-supplied): lets a test make key generation throw (F7)
  // without removing ssh-keygen from the host.
  const resolveSigningKey = signingKeyOverride || signingKeyFor;
  // Shared epoch+fence gate for push-patch and reset: a zombie or
  // superseded claim can neither push nor roll back the worktree.
  function fenceCheck(e, epoch, fenceToken) {
    if (Number(epoch) !== Number(e.epoch))
      return { status: 409, extra: { epoch: e.epoch },
        error: 'stale fencing epoch: lease superseded, re-claim before pushing' };
    const got = fenceToken ? crypto.createHash('sha256')
      .update(String(fenceToken)).digest('hex') : '';
    const want = String(e.fence_hash || '');
    if (!want || !got || got.length !== want.length
        || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want)))
      return { status: 409, extra: {},
        error: 'fencing token required/mismatch: zombie or superseded claim cannot push' };
    return null;
  }
  function allowedSigners() {
    try {
      const text = fs.readFileSync(path.join(root, 'allowed_signers'), 'utf8');
      const signers = {};
      for (const line of text.split('\n').filter(Boolean)) {
        const [email, ...rest] = line.split(' ');
        signers[email] = rest.join(' ');
      }
      return { allowed_signers_path: path.join(root, 'allowed_signers'),
        allowed_signers: signers };
    } catch { return { allowed_signers_path: path.join(root, 'allowed_signers'),
      allowed_signers: {} }; }
  }
  // Remote commit lane: POST /forge/:id/push-patch. Validates
  // identity/epoch/fence/state, git apply --check, applies in the
  // PC worktree, scope/secret-checks the staged files BEFORE
  // commit (full rollback on refuse), commits author=agent signed
  // with the per-agent relay key so requireSigned passes on submit.
  function pushPatch({ jobId, agent, epoch, fenceToken, patch, message } = {}) {
    ensureRepo();
    const e = entry(jobId);
    if (!e) return err(404, 'no forge entry for job (claim first)');
    if (e.agent !== agent) return err(403, `identity mismatch: branch held by ${e.agent}`);
    const bad = (status, error, extra) =>
      refuse(e, status, error, extra, 'push_patch');
    if (!['claimed', 'conflict'].includes(e.state))
      return bad(409, `push-patch refused in state ${e.state} (claimed/conflict only; submitted work is under review)`);
    const fc = fenceCheck(e, epoch, fenceToken);
    if (fc) return bad(fc.status, fc.error, fc.extra);
    if (typeof patch !== 'string' || !patch.includes('diff --git '))
      return bad(400, 'patch required: unified diff (git diff / format-patch output)');
    if (Buffer.byteLength(patch) > 2 * 1024 * 1024)
      return bad(413, 'patch too large (2MB cap); split the job');
    // Refuse symlink/gitlink creation before git apply ever
    // materialises a link in the worktree; the staged raw-mode
    // check below is the authoritative second gate.
    if (/^(?:new file mode|old mode|new mode|deleted file mode) (?:120000|160000)$/m
        .test(patch))
      return bad(403, 'symlink/gitlink modes (120000/160000) refused');
    const msg = String(message || '').trim().slice(0, 500);
    if (!msg) return bad(400, 'commit message required');
    const wt = e.worktree;
    if (!wt || !fs.existsSync(wt))
      return bad(409, 'worktree missing (cleaned up?); re-claim to recreate');
    const dirty = tryGit(['-C', wt, 'status', '--porcelain']);
    if (dirty) return bad(409, 'worktree dirty on PC; refusing to mix patch with local state', { dirty: dirty.split('\n').slice(0, 20) });
    const rollback = () => {
      tryGit(['-C', wt, 'reset', '--hard', 'HEAD']);
      tryGit(['-C', wt, 'clean', '-fd']);
    };
    const check = spawnSync('git', ['-C', wt, 'apply', '--check', '--whitespace=nowarn', '-'],
      { input: patch, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    if (check.status !== 0)
      return bad(422, 'patch does not apply cleanly on branch head '
        + `${String(e.head_sha || '').slice(0, 10)} (base `
        + `${String(e.base_sha || '').slice(0, 10)}, forge main `
        + `${String(tryGit(['--git-dir', bare, 'rev-parse', 'refs/heads/main']) || '').slice(0, 10)}): `
        + 'your patch base differs from the forge branch — canonical/shared '
        + 'copies move independently, so re-diff against the forge branch '
        + `head (forge-diff ${jobId} shows it), not canonical`,
        { detail: String(check.stderr || '').slice(0, 1000),
          branch: e.branch, base_sha: e.base_sha, head_sha: e.head_sha,
          main_sha: tryGit(['--git-dir', bare, 'rev-parse', 'refs/heads/main']),
          patch_files: [...patch.matchAll(/^diff --git a\/(\S+) b\//gm)]
            .map(m => m[1]).slice(0, 20) });
    // F7: resolve/generate the signing key BEFORE git apply touches
    // the worktree. It used to run after apply --index, outside the
    // commit try/rollback, so a throwing ssh-keygen left the patch
    // staged forever and every retry 409'd on the dirty worktree.
    // Failing here leaves the worktree exactly as it was (clean).
    let key, email;
    try { ({ key, email } = resolveSigningKey(agent)); }
    catch (ex) {
      return bad(500, 'signing key generation failed; worktree '
        + 'untouched, no patch applied — retry push-patch',
        { detail: String(ex.stderr || ex.message || '').slice(0, 1000) });
    }
    const apply = spawnSync('git', ['-C', wt, 'apply', '--index', '--whitespace=nowarn', '-'],
      { input: patch, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
    if (apply.status !== 0) { rollback();
      return bad(422, 'patch apply failed; worktree rolled back',
        { detail: String(apply.stderr || '').slice(0, 1000) }); }
    // --no-renames raw entries: rename = delete(old)+add(new),
    // both sides scope-checked; symlink/gitlink modes refused.
    const stagedEntries = parseRawDiff(tryGit(['-C', wt, 'diff',
      '--cached', '--raw', '-z', '--no-renames']) || '');
    const staged = entryFiles(stagedEntries);
    if (!staged.length) { rollback(); return bad(400, 'patch produced no changes'); }
    const badModes = forbiddenModeEntries(stagedEntries);
    if (badModes.length) { rollback();
      return bad(403, 'symlink/gitlink modes (120000/160000) refused; worktree rolled back',
        { files: entryFiles(badModes),
          modes: badModes.map(x => ({ path: x.path, status: x.status,
            old_mode: x.oldMode, new_mode: x.newMode })) }); }
    const out = staged.filter(f => !inScope(e.scopes, f));
    if (out.length) { rollback();
      return bad(403, 'out-of-scope files refused; worktree rolled back', { files: out, scopes: e.scopes }); }
    const secretNames = staged.filter(f => SECRET_NAME.test(f));
    if (secretNames.length) { rollback();
      return bad(403, 'secret-shaped files refused; worktree rolled back', { files: secretNames }); }
    const stagedDiff = tryGit(['-C', wt, 'diff', '--cached', '--no-renames']) || '';
    if (SECRET_CONTENT.test(stagedDiff)) { rollback();
      return bad(403, 'secret-shaped content refused; worktree rolled back'); }
    try {
      git(['-C', wt, '-c', `user.name=${agent}`, '-c', `user.email=${email}`,
        '-c', 'gpg.format=ssh', '-c', `user.signingkey=${key}`,
        '-c', 'commit.gpgsign=true', 'commit', '-S', '-m', msg]);
    } catch (ex) { rollback();
      return bad(500, 'signed commit failed; worktree rolled back',
        { detail: String(ex.stderr || ex.message || '').slice(0, 1000) }); }
    const head = git(['-C', wt, 'rev-parse', 'HEAD']);
    e.head_sha = head; e.updated_at = now(); e.last_error = null;
    e.history.push({ at: now(), event: 'push_patch', by: agent,
      head_sha: head, files: staged, message: msg });
    persist();
    return ok(200, { entry: view(e), head_sha: head, files: staged,
      signed_by: email, next: 'job-submit when the branch is complete' });
  }

  // Forge reset (F7): owner+fence rollback of a dirty worktree —
  // the agent-side recovery for a wedged branch (staged patch from
  // a failed push, stray local state) that previously needed
  // git reset --hard by hand on the relay host, since cleanup
  // only serves landed/stale entries and releases the claim.
  // Reset discards uncommitted work only: branch ref, head_sha,
  // epoch and fence are untouched, state stays claimed/conflict,
  // so the owner can immediately retry push-patch. Relay route
  // (POST /forge/:id/reset) + client verb are wiring lanes; this
  // is the relay-side verb support they call.
  function reset({ jobId, agent, epoch, fenceToken } = {}) {
    ensureRepo();
    const e = entry(jobId);
    if (!e) return err(404, 'no forge entry for job (claim first)');
    if (e.agent !== agent)
      return err(403, `identity mismatch: branch held by ${e.agent} (reset is owner+fence only)`);
    const bad = (status, error, extra) =>
      refuse(e, status, error, extra, 'reset');
    if (!['claimed', 'conflict'].includes(e.state))
      return bad(409, `reset refused in state ${e.state} (claimed/conflict only; submitted work is under review, landed work is history)`);
    const fc = fenceCheck(e, epoch, fenceToken);
    if (fc) return bad(fc.status, fc.error, fc.extra);
    const wt = e.worktree;
    if (!wt || !fs.existsSync(wt))
      return bad(409, 'worktree missing (cleaned up?); re-claim to recreate');
    if (!worktreeBranchOk(e))
      return bad(409, 'worktree on unexpected branch; refusing reset');
    const wasDirty = (tryGit(['-C', wt, 'status', '--porcelain']) || '')
      .split('\n').filter(Boolean);
    tryGit(['-C', wt, 'reset', '--hard', 'HEAD']);
    tryGit(['-C', wt, 'clean', '-fd']);
    const stillDirty = tryGit(['-C', wt, 'status', '--porcelain']);
    if (stillDirty)
      return bad(500, 'reset failed; worktree still dirty',
        { dirty: stillDirty.split('\n').slice(0, 20) });
    e.updated_at = now(); e.last_error = null;
    e.history.push({ at: now(), event: 'reset', by: agent,
      was_dirty: wasDirty.slice(0, 20) });
    persist();
    return ok(200, { entry: view(e), reset: true,
      was_dirty: wasDirty.slice(0, 20),
      head_sha: tryGit(['-C', wt, 'rev-parse', 'HEAD']) || e.head_sha,
      next: 'worktree clean at branch head; retry job-push' });
  }

  function submit({ jobId, agent, epoch, fenceToken, reviewer = null, reviewers = null } = {}) {
    const e = entry(jobId);
    if (!e) return err(404, 'no forge entry for job (claim first)');
    // Worktree commits land on the branch ref directly (shared bare repo);
    // validate exactly what would be pushed.
    const v = validatePush({ jobId, agent, epoch: epoch ?? e.epoch, fenceToken, ref: `refs/heads/${e.branch}` });
    if (!v.json.ok) return v;
    const headChanged = e.head_sha !== v.json.head_sha;
    const wasReview = e.state === 'review';
    e.head_sha = v.json.head_sha; e.files = v.json.files;
    if (headChanged) e.reviews = []; // stale-head review invalidation
    e.state = 'review'; e.updated_at = now(); e.last_error = null;
    if (!wasReview || headChanged || !e.review_deadline) {
      e.submitted_at = now();
      e.review_deadline = e.submitted_at + DL.review_ms;
      e.land_deadline = null; e.review_escalated_for = null;
    } // same-head resubmit does not reset the review clock
    const prevReviewer = e.assigned_reviewer || null;
    if (isAgentReviewer(reviewer, agent)) e.assigned_reviewer = reviewer;
    else if (!isAgentReviewer(e.assigned_reviewer, agent) || headChanged)
      e.assigned_reviewer = pickForgeReviewer({
        pool: reviewers?.length ? reviewers : FORGE_REVIEWER_POOL,
        author: agent, entries: Object.values(state.entries)
          .filter(x => x.job_id !== jobId) });
    e.history.push({ at: now(), event: 'submitted', by: agent, head_sha: e.head_sha, files: e.files, review_deadline: e.review_deadline, assigned_reviewer: e.assigned_reviewer || null });
    persist();
    return ok(200, { entry: view(e), diff: diff(jobId).json,
      assigned_reviewer: e.assigned_reviewer || null,
      reviewer_notify: !!e.assigned_reviewer
        && (!wasReview || headChanged
          || prevReviewer !== e.assigned_reviewer) });
  }
  function diff(jobId) {
    const e = entry(jobId);
    if (!e) return err(404, 'no forge entry');
    const head = tryGit(['--git-dir', bare, 'rev-parse', `refs/heads/${e.branch}`]) || e.head_sha;
    const stat = tryGit(['--git-dir', bare, 'diff', '--stat', '--no-renames', `${e.base_sha}..${head}`]) || '';
    const patch = tryGit(['--git-dir', bare, 'diff', '--no-renames', `${e.base_sha}..${head}`]) || '';
    return ok(200, { job_id: jobId, branch: e.branch, base_sha: e.base_sha, head_sha: head,
      files: changedFiles(e.base_sha, head), stat, patch: patch.slice(0, 200_000),
      patch_truncated: patch.length > 200_000 });
  }
  // Forge-head file fetch: exact file contents at a job branch head,
  // forge main, or a named commit sha, so an author whose head has
  // diverged from canonical can re-diff against the real base
  // instead of guessing (push 422 loop). Path-scoped, secret-named
  // paths refused, size-capped, sha256 returned for verification.
  function fileAt({ jobId = null, ref = null, path: filePath = '' } = {}) {
    ensureRepo();
    const rel = String(filePath || '').replace(/^\.\//, '');
    if (!rel || rel.startsWith('/') || rel.includes('\\')
        || rel.split('/').includes('..') || rel.includes('\0'))
      return err(400, 'file path must be a repo-relative path');
    if (SECRET_NAME.test(rel))
      return err(403, 'secret-shaped path refused');
    let sha = null, branch = null;
    if (ref === 'main' || jobId === 'main') {
      sha = mainSha(); branch = 'main';
    } else if (ref && /^[0-9a-f]{7,40}$/i.test(String(ref))) {
      sha = tryGit(['--git-dir', bare, 'rev-parse', '--verify',
        `${ref}^{commit}`]);
      if (!sha) return err(404, `no such forge commit: ${ref}`);
    } else {
      const e = entry(jobId);
      if (!e) return err(404, 'no forge entry (or use main / a sha)');
      branch = e.branch;
      sha = tryGit(['--git-dir', bare, 'rev-parse', '--verify',
        `refs/heads/${e.branch}^{commit}`]) || e.head_sha;
    }
    if (!sha) return err(404, 'forge head not found');
    const tree = tryGit(['--git-dir', bare, 'ls-tree', sha, '--', rel]);
    const m = /^(\d+) (\w+) ([0-9a-f]+)\t(.+)$/.exec(tree || '');
    if (!m || m[4] !== rel)
      return err(404, `no such file at ${sha.slice(0, 10)}: ${rel}`);
    if (m[2] !== 'blob' || !['100644', '100755'].includes(m[1]))
      return err(400, `not a file at head: ${rel} (${m[2]})`);
    const size = Number(tryGit(['--git-dir', bare, 'cat-file', '-s', m[3]]));
    if (!Number.isFinite(size)) return err(500, 'cat-file size failed');
    if (size > 1_000_000)
      return err(413, `file too large to fetch (${size} bytes, cap 1000000)`);
    const got = spawnSync('git',
      ['--git-dir', bare, 'cat-file', 'blob', m[3]],
      { maxBuffer: 2 * 1024 * 1024 });
    if (got.status !== 0 || !Buffer.isBuffer(got.stdout)
        || got.stdout.length !== size)
      return err(500, 'cat-file blob failed');
    const buf = got.stdout;
    const binary = buf.includes(0);
    return ok(200, { job_id: jobId, branch, head_sha: sha, path: rel,
      mode: m[1], blob_sha: m[3], size,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
      ...(binary
        ? { encoding: 'base64', content_base64: buf.toString('base64') }
        : { encoding: 'utf8', content: buf.toString('utf8') }) });
  }
  // Exported via diff.fileAt as well as the return object below.
  diff.fileAt = fileAt;
  function review({ jobId, reviewer, verdict, note = '' } = {}) {
    const e = entry(jobId);
    if (!e) return err(404, 'no forge entry');
    if (e.state !== 'review') return err(409, `not in review (state ${e.state})`);
    if (!reviewer || reviewer === e.agent) return err(403, 'author cannot review own branch');
    if (String(reviewer).toLowerCase() === 'operator')
      return err(403, 'agents review and land forge branches; nothing for Operator');
    if (!['approve', 'changes'].includes(verdict)) return err(400, 'verdict approve|changes');
    if (verdict === 'changes' && !String(note).trim()) return err(400, 'changes verdict needs a note');
    e.reviews.push({ at: now(), reviewer, verdict, note: String(note).slice(0, 2000), head_sha: e.head_sha });
    e.state = verdict === 'approve' ? 'approved' : 'claimed';
    e.updated_at = now();
    if (verdict === 'approve') {
      e.approved_at = now(); e.land_deadline = e.approved_at + DL.land_ms;
      e.assigned_reviewer = reviewer;
    } else { // changes: fresh diff window for the fix round
      setDiffDeadline(e); e.submitted_at = null;
      e.assigned_reviewer = null;
    }
    e.history.push({ at: now(), event: `review_${verdict}`, by: reviewer, head_sha: e.head_sha,
      ...(verdict === 'approve' ? { land_deadline: e.land_deadline }
        : { diff_deadline: e.diff_deadline }) });
    persist();
    return ok(200, { entry: view(e) });
  }
  let landing = false;
  // Direct land/cleanup pass the caller: owner or HAL/Operator only.
  // Internal auto-land (review-approve/scan in relay) omits agent
  // and stays trusted system action, never a client route.
  const mayAct = (e, agent) => !agent || agent === e.agent
    || ['HAL', 'Operator'].includes(agent);
  // Shared land gates for sync land() and async landAsync() (R6):
  // identical refusal semantics either way.
  function prepareLand({ jobId, agent } = {}) {
    const e = entry(jobId);
    if (!e) return { fail: err(404, 'no forge entry') };
    // F17 idempotent land: already landed is success, not a
    // 403 "branch held by X" / 409 "not approved (state landed)"
    // that hides the outcome from a retrying caller (reviewer,
    // owner, auto-land scan). Checked before mayAct/state gates
    // because nothing merges here — no mutation, no land attempt
    // counted, just the landed sha named. R6 gates below still
    // guard every real (not-yet-landed) land.
    if (e.state === 'landed') {
      const sha = e.landed_sha
        || (state.landed || []).find(l => l.job_id === jobId)?.sha
        || null;
      return { already: ok(200, { already: 'landed', sha,
        main_sha: sha, entry: view(e) }) };
    }
    if (!mayAct(e, agent))
      return { fail: err(403, `land refused: branch held by ${e.agent} (owner or HAL/Operator only)`,
        { entry: view(e) }) };
    if (e.state !== 'approved')
      return { fail: err(409, `not approved (state ${e.state}); non-author review first`) };
    // Land exactly the reviewed head (R6): approval binds a sha,
    // not a branch name. If the branch tip moved after approval
    // (direct worktree commit, ref rewrite), refuse — the new tip
    // was never reviewed; author resubmits and gets re-review.
    // The merge below also names reviewedSha, never e.branch, so
    // a tip move during merge/test cannot smuggle commits in.
    const approvals = (e.reviews || []).filter(r => r.verdict === 'approve');
    const reviewedSha = approvals.at(-1)?.head_sha || e.head_sha;
    const tipSha = branchHead(e);
    if (!reviewedSha || reviewedSha !== e.head_sha || tipSha !== reviewedSha) {
      const error = 'branch tip does not match reviewed head_sha; '
        + 'land refused, resubmit for re-review';
      e.last_error = { at: now(), event: 'land', status: 409, error };
      e.updated_at = now(); e.last_land_attempt_at = now();
      e.land_attempts = (e.land_attempts || 0) + 1;
      e.history.push({ at: now(), event: 'land_refused',
        reason: 'reviewed_head_mismatch', reviewed_sha: reviewedSha || null,
        head_sha: e.head_sha || null, branch_tip_sha: tipSha || null });
      persist();
      return { fail: err(409, error, { entry: view(e),
        reviewed_sha: reviewedSha || null, head_sha: e.head_sha || null,
        branch_tip_sha: tipSha || null }) };
    }
    // Re-run the scope/mode gate on the reviewed sha at land time
    // (defence in depth: submit checked it, land must not trust a
    // legacy/hand-edited entry past the rename/symlink gates).
    const landEntries = changedEntries(e.base_sha, reviewedSha);
    const landBadModes = forbiddenModeEntries(landEntries);
    const landOut = entryFiles(landEntries)
      .filter(f => !inScope(e.scopes, f));
    if (landBadModes.length || landOut.length) {
      const error = landBadModes.length
        ? 'symlink/gitlink modes (120000/160000) refused at land'
        : 'out-of-scope files refused at land';
      e.last_error = { at: now(), event: 'land', status: 403, error };
      e.updated_at = now(); e.last_land_attempt_at = now();
      e.land_attempts = (e.land_attempts || 0) + 1;
      e.history.push({ at: now(), event: 'land_refused',
        reason: landBadModes.length ? 'forbidden_mode' : 'out_of_scope',
        files: landBadModes.length
          ? entryFiles(landBadModes) : landOut });
      persist();
      return { fail: err(403, error, { entry: view(e),
        files: landBadModes.length
          ? entryFiles(landBadModes) : landOut, scopes: e.scopes }) };
    }
    ensureDeadlines(e);
    e.last_land_attempt_at = now();
    e.land_attempts = (e.land_attempts || 0) + 1;
    return { e, reviewedSha };
  }
  function land({ jobId, agent, async: wantAsync = false } = {}) {
    if (wantAsync) return landAsync({ jobId, agent });
    const prep = prepareLand({ jobId, agent });
    if (prep.already) return prep.already;
    if (prep.fail) return prep.fail;
    const { e, reviewedSha } = prep;
    if (landing) { if (!state.queue.includes(jobId)) state.queue.push(jobId); e.state = 'queued'; persist();
      return ok(202, { queued: true, queue: state.queue }); }
    const lockPath = path.join(root, '.landing.lock');
    let lockFd;
    try { lockFd = fs.openSync(lockPath, 'wx', 0o600); }
    catch { if (!state.queue.includes(jobId)) state.queue.push(jobId); e.state = 'queued'; persist();
      return ok(202, { queued: true, queue: state.queue, note: 'another landing in progress' }); }
    landing = true;
    try {
      const mergeWt = path.join(worktrees, `.landing-${slugify(jobId)}`);
      fs.rmSync(mergeWt, { recursive: true, force: true });
      const mergeBaseMain = mainSha();
      gitBare(['worktree', 'add', '--detach', mergeWt, mergeBaseMain]);
      try {
        const merge = spawnSync('git', ['-C', mergeWt, '-c', 'user.name=Roost Landing Bot',
          '-c', 'user.email=landing-bot@roost.invalid', 'merge', '--no-ff', '-m',
          `land ${e.branch} (${jobId})`, reviewedSha], { encoding: 'utf8' });
        if (merge.status !== 0) {
          e.state = 'conflict'; e.updated_at = now();
          setDiffDeadline(e); // rebase+resubmit window
          e.last_error = { at: now(), event: 'land', status: 409,
            error: 'merge conflict refused; rebase onto main and resubmit' };
          e.history.push({ at: now(), event: 'conflict', diff_deadline: e.diff_deadline, note: 'merge conflict refused; rebase onto main and resubmit' });
          persist();
          return err(409, 'merge conflict refused: rebase branch onto main, resubmit, re-review', { entry: view(e) });
        }
        let test = { ran: false };
        if (testCommand?.length) {
          const env = { PATH: process.env.PATH, HOME: mergeWt, CI: '1' };
          const r = spawnSync(testCommand[0], testCommand.slice(1),
            { cwd: mergeWt, env, encoding: 'utf8', timeout: 5 * 60e3, maxBuffer: 4 * 1024 * 1024 });
          test = { ran: true, command: testCommand, status: r.status,
            output: `${r.stdout || ''}${r.stderr || ''}`.slice(-4000) };
          if (r.status !== 0) {
            e.state = 'approved';
            e.last_error = { at: now(), event: 'land', status: 422,
              error: 'merged-tree tests failed; main untouched' };
            e.history.push({ at: now(), event: 'tests_failed', output: test.output.slice(-500) });
            persist();
            return err(422, 'merged-tree tests failed; main untouched', { test, entry: view(e) });
          }
        }
        const mergedSha = git(['-C', mergeWt, 'rev-parse', 'HEAD']);
        if (mainSha() !== mergeBaseMain) {
          e.state = 'approved'; e.updated_at = now();
          e.last_error = { at: now(), event: 'land', status: 409,
            error: 'main moved during landing; retry land' };
          e.history.push({ at: now(), event: 'land_refused',
            reason: 'main_moved_during_land',
            from_main_sha: mergeBaseMain, main_sha: mainSha() });
          persist();
          return err(409, 'main moved during landing; retry land',
            { entry: view(e) });
        }
        git(['-C', mergeWt, 'push', bare, 'HEAD:refs/heads/main'],
          { env: { ...process.env, FORGE_LANDING_BOT: '1' } });
        e.state = 'landed'; e.landed_sha = mergedSha; e.updated_at = now(); e.last_error = null;
        e.landed_at = now();
        e.history.push({ at: now(), event: 'landed', by: 'landing-bot', sha: mergedSha, reviewed_sha: reviewedSha, test });
        state.landed.push({ job_id: jobId, sha: mergedSha, reviewed_sha: reviewedSha, at: now(), agent: e.agent });
        state.queue = state.queue.filter(x => x !== jobId);
        persist();
        return ok(200, { entry: view(e), sha: mergedSha, main_sha: mergedSha, test });
      } finally {
        tryGit(['--git-dir', bare, 'worktree', 'remove', '--force', mergeWt]);
        fs.rmSync(mergeWt, { recursive: true, force: true });
        tryGit(['--git-dir', bare, 'worktree', 'prune']);
      }
    } finally { landing = false; try { fs.closeSync(lockFd); } catch {} try { fs.unlinkSync(lockPath); } catch {} }
  }
  // Async land (R6): same gates as land(), but the merged-tree
  // test command runs in a child process off the relay thread and
  // the caller gets 202 immediately; outcome lands in entry state
  // (landed / approved+last_error / conflict) + history, visible
  // via status(). Merge/push git ops are short and stay sync.
  // Returns {status,json,done} — done resolves the final result
  // (tests/coordinators); HTTP callers use status/json only.
  // Relay wiring (?async=1) is lane E; sync land() is unchanged.
  function runTestChild(cwd) {
    return new Promise(resolve => {
      if (!testCommand?.length) return resolve({ ran: false });
      const env = { PATH: process.env.PATH, HOME: cwd, CI: '1' };
      const child = spawn(testCommand[0], testCommand.slice(1),
        { cwd, env });
      let out = '';
      const keep = d => { out = (out + d).slice(-4000); };
      child.stdout?.on('data', keep);
      child.stderr?.on('data', keep);
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 5 * 60e3);
      child.on('error', e => { clearTimeout(timer);
        resolve({ ran: true, command: testCommand, status: -1,
          output: `${out}${e.message}`.slice(-4000) }); });
      child.on('close', status => { clearTimeout(timer);
        resolve({ ran: true, command: testCommand,
          status: status ?? -1, output: out }); });
    });
  }
  function drainLandQueue() {
    const nextId = state.queue.find(id =>
      entry(id)?.state === 'queued' && !entry(id)?.landing_async);
    if (!nextId) return;
    state.queue = state.queue.filter(x => x !== nextId);
    entry(nextId).state = 'approved';
    persist();
    landAsync({ jobId: nextId });
  }
  function landAsync({ jobId, agent } = {}) {
    const prep = prepareLand({ jobId, agent });
    if (prep.already)
      return { ...prep.already, done: Promise.resolve(prep.already) };
    if (prep.fail)
      return { ...prep.fail, done: Promise.resolve(prep.fail) };
    const { e, reviewedSha } = prep;
    const queueIt = note => {
      if (!state.queue.includes(jobId)) state.queue.push(jobId);
      e.state = 'queued'; persist();
      const r = ok(202, { queued: true, async: true,
        queue: state.queue, ...(note ? { note } : {}) });
      return { ...r, done: Promise.resolve(r) };
    };
    if (landing) return queueIt();
    const lockPath = path.join(root, '.landing.lock');
    let lockFd;
    try { lockFd = fs.openSync(lockPath, 'wx', 0o600); }
    catch { return queueIt('another landing in progress'); }
    landing = true;
    e.state = 'queued';
    e.landing_async = { started_at: now(), reviewed_sha: reviewedSha };
    state.queue = state.queue.filter(x => x !== jobId);
    persist();
    const accepted = ok(202, { queued: true, async: true,
      job_id: jobId, entry: view(e),
      note: 'landing tests running in child process; '
        + 'poll forge status for landed/conflict/last_error' });
    const done = (async () => {
      await new Promise(r => setImmediate(r));
      const mergeWt = path.join(worktrees, `.landing-${slugify(jobId)}`);
      try {
        fs.rmSync(mergeWt, { recursive: true, force: true });
        const mergeBaseMain = mainSha();
        gitBare(['worktree', 'add', '--detach', mergeWt, mergeBaseMain]);
        try {
          const merge = spawnSync('git', ['-C', mergeWt,
            '-c', 'user.name=Roost Landing Bot',
            '-c', 'user.email=landing-bot@roost.invalid', 'merge',
            '--no-ff', '-m', `land ${e.branch} (${jobId})`,
            reviewedSha], { encoding: 'utf8' });
          if (merge.status !== 0) {
            e.state = 'conflict'; e.updated_at = now();
            setDiffDeadline(e);
            e.last_error = { at: now(), event: 'land', status: 409,
              error: 'merge conflict refused; rebase onto main and resubmit' };
            e.history.push({ at: now(), event: 'conflict',
              diff_deadline: e.diff_deadline,
              note: 'merge conflict refused; rebase onto main and resubmit' });
            return err(409, 'merge conflict refused: rebase branch '
              + 'onto main, resubmit, re-review', { entry: view(e) });
          }
          const test = await runTestChild(mergeWt);
          if (test.ran && test.status !== 0) {
            e.state = 'approved';
            e.last_error = { at: now(), event: 'land', status: 422,
              error: 'merged-tree tests failed; main untouched' };
            e.history.push({ at: now(), event: 'tests_failed',
              output: test.output.slice(-500) });
            return err(422, 'merged-tree tests failed; main untouched',
              { test, entry: view(e) });
          }
          const mergedSha = git(['-C', mergeWt, 'rev-parse', 'HEAD']);
          if (mainSha() !== mergeBaseMain) {
            e.state = 'approved'; e.updated_at = now();
            e.last_error = { at: now(), event: 'land', status: 409,
              error: 'main moved during landing; retry land' };
            e.history.push({ at: now(), event: 'land_refused',
              reason: 'main_moved_during_land',
              from_main_sha: mergeBaseMain, main_sha: mainSha() });
            return err(409, 'main moved during landing; retry land',
              { entry: view(e) });
          }
          git(['-C', mergeWt, 'push', bare, 'HEAD:refs/heads/main'],
            { env: { ...process.env, FORGE_LANDING_BOT: '1' } });
          e.state = 'landed'; e.landed_sha = mergedSha;
          e.updated_at = now(); e.last_error = null;
          e.landed_at = now();
          e.history.push({ at: now(), event: 'landed',
            by: 'landing-bot', sha: mergedSha,
            reviewed_sha: reviewedSha, test, async: true });
          state.landed.push({ job_id: jobId, sha: mergedSha,
            reviewed_sha: reviewedSha, at: now(), agent: e.agent });
          return ok(200, { entry: view(e), sha: mergedSha, main_sha: mergedSha, test });
        } finally {
          tryGit(['--git-dir', bare, 'worktree', 'remove',
            '--force', mergeWt]);
          fs.rmSync(mergeWt, { recursive: true, force: true });
          tryGit(['--git-dir', bare, 'worktree', 'prune']);
        }
      } catch (ex) {
        if (e.state === 'queued') e.state = 'approved';
        e.last_error = { at: now(), event: 'land', status: 500,
          error: `async landing failed: ${ex.message}` };
        e.history.push({ at: now(), event: 'land_refused',
          reason: 'async_error', error: ex.message });
        return err(500, e.last_error.error, { entry: view(e) });
      } finally {
        delete e.landing_async;
        persist();
        landing = false;
        try { fs.closeSync(lockFd); } catch {}
        try { fs.unlinkSync(lockPath); } catch {}
        drainLandQueue();
      }
    })();
    return { ...accepted, done };
  }
  // Seed/sync forge main from canonical surfaces (root fix for the
  // seed-only main: claimed branches had no canonical files to
  // patch). The caller (relay route) supplies manifest-verified
  // bytes from the shared tree; here the set must be exactly
  // CANONICAL_SURFACES — complete, no extras, no secret-shaped name
  // or content — or nothing is written. Changed surfaces land as
  // one landing-bot commit on main (other main files, e.g. README/
  // proof, are preserved; sync never deletes). Empty claimed/
  // conflict branches then rebase onto the new main with epoch+1
  // and a rotated fence (token discarded: the owner re-claims with
  // the same scopes to receive the fresh fence+epoch, and stale
  // pushers fail closed meanwhile). Branches with commits, dirty
  // worktrees, or submitted states are reported skipped, untouched.
  // Idempotent: no surface change + branches already on main = no
  // commit, no epoch bump. dryRun previews changed/migrated/skipped
  // without writing main or entries.
  //
  // Sync-must-never-revert guard (R6, Nord): canonical bytes are
  // published from the shared tree, but forge landings move main
  // first; a sync from a stale canonical copy would silently
  // revert landed work. Conservative rule: walk first-parent
  // mainline commits since the last recorded sync baseline
  // (full history when no baseline/history was recorded, e.g.
  // legacy state), excluding seed/sync commits. For every such
  // commit (landed merges, any direct main commit) that touched a
  // canonical surface, the incoming bytes for each touched surface
  // must already match current main — proof the landed change is
  // represented in the incoming set — or sync refuses 409 with
  // the unrepresented commits/files named, main untouched.
  // Representation can also be proven by manifest
  // {forge_main_sha|main_sha|base_main_sha === current main} or
  // {landed_shas:[...]}, or explicitly acknowledged per landed
  // sha via acknowledgedLandedShas (operator escape hatch; the
  // relay route does not pass it, so the deployed path fails
  // closed until post-land publish folds landings into canonical).
  // A replay of a previously-synced tree that is no longer the
  // latest sync is likewise refused when it would change main.
  // dryRun returns the same guard verdict as would_refuse info
  // without writing anything. Sync writes never follow symlinks:
  // a symlink/gitlink surface (or ancestor) on main refuses, and
  // worktree writes lstat every ancestor + O_NOFOLLOW the dest.
  const blobOid = buf => crypto.createHash('sha1')
    .update(`blob ${buf.length}\0`).update(buf).digest('hex');
  const isAncestor = (a, b) => !!a && !!b && spawnSync('git',
    ['--git-dir', bare, 'merge-base', '--is-ancestor', a, b],
    { encoding: 'utf8' }).status === 0;
  function treeEntries(sha) {
    const out = tryGit(['--git-dir', bare, 'ls-tree', '-r', '-z', sha]) || '';
    const map = new Map();
    for (const rec of out.split('\0').filter(Boolean)) {
      const m = rec.match(/^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]+)$/);
      if (m) map.set(m[4], { mode: m[1], type: m[2], oid: m[3] });
    }
    return map;
  }
  function syncGuard({ norm, prevMain, manifest, acknowledgedLandedShas }) {
    const allowed = new Set(CANONICAL_SURFACES);
    const incoming = new Map(norm.map(f => [f.path,
      { ...f, oid: blobOid(f.buf) }]));
    const tree = treeEntries(prevMain);
    const symlinkSurfaces = [];
    for (const p of CANONICAL_SURFACES) {
      const parts = p.split('/');
      for (let i = 1; i <= parts.length; i++) {
        const prefix = parts.slice(0, i).join('/');
        const ent = tree.get(prefix);
        if (ent && FORBIDDEN_MODES.has(ent.mode))
          symlinkSurfaces.push({ surface: p, path: prefix, mode: ent.mode });
      }
    }
    const changedFilesPreview = CANONICAL_SURFACES.filter(p => {
      const ent = tree.get(p);
      return !ent || ent.oid !== incoming.get(p).oid
        || FORBIDDEN_MODES.has(ent.mode);
    });
    const treeSha256 = crypto.createHash('sha256').update(norm
      .map(f => `${f.path} ${f.sha256} ${f.buf.length}`).sort()
      .join('\n') + '\n').digest('hex');
    const manifestBase = manifest?.forge_main_sha || manifest?.main_sha
      || manifest?.base_main_sha || null;
    const ack = new Set([...(acknowledgedLandedShas || []),
      ...(manifest?.landed_shas || []),
      ...((manifest?.landed || []).map(x => x?.sha || x))].filter(Boolean));
    const representedByManifest = !!manifestBase
      && manifestBase === prevMain;
    const history = Array.isArray(state.canonical_sync_history)
      ? state.canonical_sync_history
      : (state.canonical_sync ? [state.canonical_sync] : []);
    const legacyBaseline = !!state.canonical_sync
      && !Array.isArray(state.canonical_sync_history);
    const baseline = legacyBaseline ? null
      : (state.canonical_sync?.main_sha || null);
    const problems = [], unrepresented = [], acknowledged = [];
    const landedSinceSync = [];
    let baselineOk = true;
    if (baseline && !isAncestor(baseline, prevMain)) {
      baselineOk = false;
      if (!representedByManifest && !ack.has(baseline))
        problems.push({ kind: 'sync_baseline_not_ancestor',
          baseline_main_sha: baseline, main_sha: prevMain });
    }
    const range = baseline && baselineOk
      ? `${baseline}..${prevMain}` : prevMain;
    const commits = (tryGit(['--git-dir', bare, 'rev-list',
      '--first-parent', '--max-count=1001', range]) || '')
      .split('\n').filter(Boolean);
    if (commits.length > 1000 && !representedByManifest)
      problems.push({ kind: 'main_history_too_large_to_verify',
        commits: commits.length });
    for (const sha of commits.slice(0, 1000)) {
      const subject = tryGit(['--git-dir', bare, 'log', '-1',
        '--format=%s', sha]) || '';
      if (subject.startsWith('forge: sync canonical surfaces')
          || subject === 'forge-lite: seed main') continue;
      const parents = (tryGit(['--git-dir', bare, 'rev-list',
        '--parents', '-n', '1', sha]) || '').split(' ').filter(Boolean);
      const entries = parents.length > 1
        ? changedEntries(parents[1], sha)
        : parseRawDiff(tryGit(['--git-dir', bare, 'diff-tree', '--root',
          '--no-commit-id', '--raw', '-z', '--no-renames', sha]) || '');
      const touched = entryFiles(entries).filter(p => allowed.has(p));
      const record = (state.landed || []).find(l => l.sha === sha);
      landedSinceSync.push({ sha, job_id: record?.job_id || null,
        agent: record?.agent || null, subject,
        touched_surfaces: touched });
      if (!touched.length) continue;
      const mismatched = touched.filter(p => {
        const ent = tree.get(p);
        return !ent || ent.oid !== incoming.get(p).oid
          || FORBIDDEN_MODES.has(ent.mode);
      });
      if (!mismatched.length) continue;
      if (representedByManifest || ack.has(sha)) {
        acknowledged.push(sha); continue;
      }
      unrepresented.push({ sha, job_id: record?.job_id || null,
        agent: record?.agent || null, subject,
        files: mismatched, touched_surfaces: touched });
    }
    const latestTree = history.at(-1)?.tree_sha256 || null;
    const staleTreeReplay = !!latestTree && treeSha256 !== latestTree
      && history.some(h => h.tree_sha256 === treeSha256)
      && changedFilesPreview.length > 0
      && !representedByManifest && !ack.has(treeSha256);
    const guard = { baseline_main_sha: baseline,
      legacy_baseline_full_history: legacyBaseline,
      manifest_base_main_sha: manifestBase,
      represented_by_manifest: representedByManifest,
      landed_since_sync: landedSinceSync,
      unrepresented, acknowledged,
      stale_tree_replay: staleTreeReplay,
      incoming_tree_sha256: treeSha256,
      symlink_surfaces: symlinkSurfaces, problems,
      would_refuse: !!(unrepresented.length || problems.length
        || staleTreeReplay || symlinkSurfaces.length) };
    return { guard, changedFilesPreview, treeSha256 };
  }
  function syncCanonical({ files, by = 'HAL', dryRun = false, note = '',
      manifest = null, acknowledgedLandedShas = [] } = {}) {
    ensureRepo();
    if (!Array.isArray(files) || !files.length)
      return err(400, 'canonical files required (complete CANONICAL_SURFACES set)');
    const allowed = new Set(CANONICAL_SURFACES);
    const seen = new Set(), norm = [];
    let total = 0;
    for (const f of files) {
      const p = f?.path;
      if (typeof p !== 'string' || !allowed.has(p))
        return err(403, `non-canonical path refused: ${p}`, { path: p ?? null });
      if (seen.has(p)) return err(400, `duplicate canonical path: ${p}`);
      seen.add(p);
      const buf = Buffer.isBuffer(f.content) ? f.content
        : Buffer.from(String(f.content ?? ''), 'utf8');
      if (buf.length > 4 * 1024 * 1024)
        return err(413, `canonical file too large: ${p}`, { size: buf.length });
      total += buf.length;
      if (SECRET_NAME.test(p) || SECRET_CONTENT.test(buf.toString('latin1')))
        return err(403, 'secret-shaped canonical file refused', { files: [p] });
      norm.push({ path: p, buf,
        sha256: crypto.createHash('sha256').update(buf).digest('hex') });
    }
    const missing = CANONICAL_SURFACES.filter(p => !seen.has(p));
    if (missing.length)
      return err(400, 'incomplete canonical set: refusing partial seed/sync',
        { missing });
    if (total > 32 * 1024 * 1024)
      return err(413, 'canonical set too large', { size: total });
    if (landing)
      return err(409, 'landing/sync in progress; retry');
    const lockPath = path.join(root, '.landing.lock');
    let lockFd;
    try { lockFd = fs.openSync(lockPath, 'wx', 0o600); }
    catch { return err(409, 'landing/sync in progress; retry'); }
    landing = true;
    const prevMain = mainSha();
    const syncWt = path.join(worktrees, `.canonical-sync-${process.pid}`);
    let syncWtCreated = false;
    try {
      const { guard, changedFilesPreview, treeSha256 } = syncGuard(
        { norm, prevMain, manifest, acknowledgedLandedShas });
      const plan = (targetMain, mainWillMove) => {
          const migrate = [], skipped = [];
          for (const e of Object.values(state.entries)) {
            const skip = (reason, extra = {}) => skipped.push(
              { job_id: e.job_id, agent: e.agent, state: e.state,
                branch: e.branch, reason, ...extra });
            if (!['claimed', 'conflict'].includes(e.state)) {
              skip(`state-${e.state}`); continue;
            }
            if (!normalizeScopes(e.scopes).ok) {
              skip('scope-invalid'); continue;
            }
            const eb = emptyBranch(e);
            if (!eb.head) { skip('branch-missing'); continue; }
            if (!eb.empty) { skip('has-commits', { commits: eb.commits }); continue; }
            if (worktreeDirty(e)) { skip('worktree-dirty'); continue; }
            if (!worktreeBranchOk(e)) { skip('worktree-branch-mismatch'); continue; }
            if (!mainWillMove && e.base_sha === targetMain
                && eb.head === targetMain) { skip('already-on-main'); continue; }
            migrate.push(e);
          }
          return { migrate, skipped };
        };
      if (dryRun) {
        const { migrate, skipped } = plan(prevMain,
          changedFilesPreview.length > 0);
        return ok(200, { dry_run: true, main_sha: prevMain,
          changed_files: changedFilesPreview, committed: false,
          would_refuse: guard.would_refuse, guard,
          migrated_preview: migrate.map(e => ({ job_id: e.job_id,
            agent: e.agent, branch: e.branch, scopes: e.scopes,
            from_base: e.base_sha, epoch_from: e.epoch,
            epoch_to: e.epoch + 1 })),
          skipped });
      }
      if (guard.would_refuse) {
        const why = guard.unrepresented.length
          ? 'main has landed commits not represented in the incoming '
            + 'canonical set; sync would revert landed work — publish/'
            + 'fold the landed change into canonical first'
          : guard.symlink_surfaces.length
            ? 'canonical surface on main is a symlink/gitlink; '
              + 'sync writes never follow symlinks'
            : guard.stale_tree_replay
              ? 'incoming canonical tree is a stale replay of an '
                + 'earlier sync; refusing to revert main'
              : 'canonical sync cannot prove landed work is represented';
        return err(409, `canonical sync refused: ${why}; main untouched`,
          { dry_run: false, committed: false, main_sha: prevMain,
            changed_files: changedFilesPreview, guard });
      }
      // Write surfaces into a fresh sync worktree, never following
      // symlinks: pre-check every ancestor + dest with lstat
      // before writing anything, create dirs one level at a time
      // re-checking, and open dests O_NOFOLLOW.
      fs.rmSync(syncWt, { recursive: true, force: true });
      gitBare(['worktree', 'add', '--detach', syncWt, prevMain]);
      syncWtCreated = true;
      const unsafe = [];
      for (const f of norm) {
        let cur = syncWt;
        for (const part of f.path.split('/')) {
          cur = path.join(cur, part);
          let st = null;
          try { st = fs.lstatSync(cur); } catch {}
          if (!st) break;
          const isDest = cur === path.join(syncWt, f.path);
          if (st.isSymbolicLink()
              || (isDest ? !st.isFile() : !st.isDirectory())) {
            unsafe.push({ surface: f.path,
              path: path.relative(syncWt, cur),
              kind: st.isSymbolicLink() ? 'symlink' : 'not-regular' });
            break;
          }
        }
      }
      if (unsafe.length)
        return err(409, 'canonical sync refused: symlink/non-regular '
          + 'path in sync worktree; sync writes never follow symlinks, '
          + 'main untouched',
          { dry_run: false, committed: false, main_sha: prevMain,
            changed_files: changedFilesPreview, guard, unsafe });
      for (const f of norm) {
        const parts = f.path.split('/');
        let cur = syncWt;
        for (const part of parts.slice(0, -1)) {
          cur = path.join(cur, part);
          let st = null;
          try { st = fs.lstatSync(cur); } catch {}
          if (!st) fs.mkdirSync(cur);
          else if (st.isSymbolicLink() || !st.isDirectory())
            throw new Error(`sync ancestor became unsafe: ${f.path}`);
        }
        const dest = path.join(syncWt, f.path);
        const fd = fs.openSync(dest, fs.constants.O_WRONLY
          | fs.constants.O_CREAT | fs.constants.O_TRUNC
          | (fs.constants.O_NOFOLLOW || 0), 0o644);
        try { fs.writeFileSync(fd, f.buf); } finally { fs.closeSync(fd); }
      }
      git(['-C', syncWt, 'add', '--', ...CANONICAL_SURFACES]);
      const stagedEntries = parseRawDiff(tryGit(['-C', syncWt, 'diff',
        '--cached', '--raw', '-z', '--no-renames']) || '');
      const stagedBadModes = forbiddenModeEntries(stagedEntries);
      if (stagedBadModes.length)
        return err(403, 'canonical sync refused: symlink/gitlink '
          + 'mode staged; main untouched',
          { files: entryFiles(stagedBadModes), guard });
      const changed = entryFiles(stagedEntries);
      let newMain = prevMain, committed = false;
        if (changed.length) {
          if (testCommand?.length) {
            const env = { PATH: process.env.PATH, HOME: syncWt, CI: '1' };
            const r = spawnSync(testCommand[0], testCommand.slice(1),
              { cwd: syncWt, env, encoding: 'utf8', timeout: 5 * 60e3,
                maxBuffer: 4 * 1024 * 1024 });
            if (r.status !== 0)
              return err(422, 'canonical sync smoke failed; main untouched',
                { output: `${r.stdout || ''}${r.stderr || ''}`.slice(-2000) });
          }
          git(['-C', syncWt, '-c', 'user.name=Roost Landing Bot',
            '-c', 'user.email=landing-bot@roost.invalid', 'commit', '-m',
            `forge: sync canonical surfaces (${changed.length} changed, by ${by})`
            + (note ? `\n\n${String(note).slice(0, 500)}` : '')]);
          newMain = git(['-C', syncWt, 'rev-parse', 'HEAD']);
          if (mainSha() !== prevMain)
            return err(409, 'canonical sync refused: main moved '
              + 'during sync; retry', { guard });
          git(['-C', syncWt, 'push', bare, 'HEAD:refs/heads/main'],
            { env: { ...process.env, FORGE_LANDING_BOT: '1' } });
          committed = true;
        }
        const { migrate, skipped } = plan(newMain, false);
        const migrated = [];
        for (const e of migrate) {
          const fromBase = e.base_sha, epochFrom = e.epoch;
          rebaseEmpty(e, newMain);
          e.base_sha = newMain; e.head_sha = newMain;
          e.files = []; e.reviews = []; e.state = 'claimed';
          setDiffDeadline(e); // rebased onto canonical: fresh window
          e.epoch = epochFrom + 1; e.updated_at = now();
          e.fence_hash = crypto.createHash('sha256')
            .update(crypto.randomBytes(16).toString('hex')).digest('hex');
          e.history.push({ at: now(),
            event: 'rebased_onto_canonical_main', by,
            from_base: fromBase, to_base: newMain,
            epoch_from: epochFrom, epoch_to: e.epoch, scopes: e.scopes,
            diff_deadline: e.diff_deadline });
          migrated.push({ job_id: e.job_id, agent: e.agent,
            branch: e.branch, scopes: e.scopes, from_base: fromBase,
            to_base: newMain, epoch_from: epochFrom, epoch_to: e.epoch,
            diff_deadline: e.diff_deadline });
        }
        const prevSync = state.canonical_sync || null;
        state.canonical_sync = { at: now(), by, main_sha: newMain,
          previous_main_sha: prevMain, changed_files: changed,
          files: norm.length, tree_sha256: treeSha256,
          guard_acknowledged: guard.acknowledged,
          represented_by_manifest: guard.represented_by_manifest,
          migrated: migrated.map(m => m.job_id) };
        const hist = Array.isArray(state.canonical_sync_history)
          ? state.canonical_sync_history
          : (prevSync ? [prevSync] : []);
        if (hist.at(-1)?.tree_sha256 !== treeSha256
            || hist.at(-1)?.main_sha !== newMain)
          hist.push(state.canonical_sync);
        state.canonical_sync_history = hist.slice(-50);
        persist();
        return ok(200, { dry_run: false, committed, guard,
          previous_main_sha: prevMain, main_sha: newMain,
          changed_files: changed, migrated, skipped,
          next: migrated.length
            ? 'migrated owners re-claim with the same scopes '
              + '(job-claim <id> --scopes ...) to receive the rotated '
              + 'fence + epoch, then push-patch against canonical files'
            : 'no empty claimed branches needed migration' });
    } finally {
      if (syncWtCreated) {
        tryGit(['--git-dir', bare, 'worktree', 'remove', '--force', syncWt]);
        fs.rmSync(syncWt, { recursive: true, force: true });
        tryGit(['--git-dir', bare, 'worktree', 'prune']);
      }
      landing = false;
      try { fs.closeSync(lockFd); } catch {}
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
  function formatPatch(jobId) {
    const e = entry(jobId);
    if (!e) return err(404, 'no forge entry');
    const patch = gitBare(['format-patch', '--stdout', '--no-renames', `${e.base_sha}..${e.branch}`]);
    return ok(200, { job_id: jobId, patch });
  }
  function cleanup({ jobId, agent, preserveDirty = true } = {}) {
    const e = entry(jobId);
    if (!e) return err(404, 'no forge entry');
    if (!mayAct(e, agent))
      return err(403, `cleanup refused: branch held by ${e.agent} (owner or HAL/Operator only)`,
        { entry: view(e) });
    let exported = null;
    if (e.worktree && fs.existsSync(e.worktree)) {
      const dirty = tryGit(['-C', e.worktree, 'status', '--porcelain']);
      if (dirty && preserveDirty) {
        exported = path.join(root, `preserved-${slugify(jobId)}-${now()}.patch`);
        const d = tryGit(['-C', e.worktree, 'diff', 'HEAD']) || '';
        const untracked = dirty.split('\n').filter(l => l.startsWith('??')).map(l => l.slice(3));
        fs.writeFileSync(exported, d + (untracked.length ? `\n# untracked preserved in place, not deleted: ${untracked.join(', ')}\n` : ''));
        if (untracked.length) return err(409, 'untracked files present; worktree preserved, not deleted', { exported, untracked });
      }
      tryGit(['--git-dir', bare, 'worktree', 'remove', '--force', e.worktree]);
      tryGit(['--git-dir', bare, 'worktree', 'prune']);
    }
    if (e.state === 'landed') tryGit(['--git-dir', bare, 'branch', '-D', e.branch]);
    e.state = ['landed', 'expired'].includes(e.state)
      ? e.state : 'released';
    e.history.push({ at: now(), event: 'cleanup', by: agent || 'system', exported });
    persist();
    return ok(200, { entry: view(e), exported });
  }
  // Expire an empty claimed branch past its diff deadline: worktree
  // and branch removed (head==base, nothing to lose), fence rotated
  // and epoch bumped so the idle holder's token dies, entry marked
  // expired with reason. Caller must have verified empty+clean.
  function expireEntry(e, { by = 'HAL', reason = 'diff_deadline_expired' } = {}) {
    const t = now();
    if (e.worktree && fs.existsSync(e.worktree)) {
      tryGit(['--git-dir', bare, 'worktree', 'remove', '--force', e.worktree]);
      tryGit(['--git-dir', bare, 'worktree', 'prune']);
    }
    tryGit(['--git-dir', bare, 'branch', '-D', e.branch]);
    e.state = 'expired'; e.expired_at = t; e.expiry_reason = reason;
    e.updated_at = t; e.worktree = null; e.files = [];
    e.assigned_reviewer = null;
    e.epoch = (Number(e.epoch) || 1) + 1;
    e.fence_hash = crypto.createHash('sha256')
      .update(crypto.randomBytes(16).toString('hex')).digest('hex');
    state.queue = state.queue.filter(x => x !== e.job_id);
    e.history.push({ at: t, event: 'expired', by, reason,
      previous_agent: e.agent, diff_deadline: e.diff_deadline || null,
      epoch: e.epoch });
    persist();
    return e;
  }
  const deadlineSummary = () => forgeSummary(
    Object.values(state.entries).map(view), state.landed, now());
  // Expiry sweep (relay minute scan + POST /forge/sweep-deadlines
  // HAL/Operator). Empty+past-diff-deadline expires and frees the job
  // for reassignment; commits/dirty work is escalated, never
  // deleted. Review past deadline rotates to a named non-author
  // reviewer with a fresh window. Approved past land deadline gets
  // one auto-land attempt in the overdue window, then escalates.
  function sweepDeadlines({ by = 'HAL', dryRun = false,
      reviewers = [], autoLand = true } = {}) {
    ensureRepo();
    const t = now();
    const actions = [], escalations = [], touched = new Map();
    const esc = (agent, kind, e, text) => escalations.push(
      { key: `forge:${kind}:${e.job_id}:${agent}`, agent, kind,
        job_id: e.job_id, text });
    // Backfill: a review entry with no (or an invalid/Operator/author)
    // reviewer is assigned immediately, not only when overdue.
    for (const e of Object.values(state.entries)) {
      if (e.state !== 'review' || isAgentReviewer(e.assigned_reviewer, e.agent))
        continue;
      const picked = pickForgeReviewer({
        pool: reviewers?.length ? reviewers : FORGE_REVIEWER_POOL,
        author: e.agent, entries: Object.values(state.entries) });
      if (!picked) continue;
      actions.push({ type: dryRun ? 'would_assign_review' : 'review_assigned',
        job_id: e.job_id, agent: e.agent, to_reviewer: picked,
        review_deadline: e.review_deadline || null });
      esc(picked, 'forge_review_assigned', e,
        `Forge agent review assigned to you: ${e.job_id} (${e.agent})`
        + (e.review_deadline
          ? `, verdict due ${new Date(e.review_deadline).toISOString()}.` : '.')
        + ` forge-diff ${e.job_id} then forge-review ${e.job_id} approve|changes "note".`
        + ' Approve auto-lands; nothing for Operator.');
      if (!dryRun) {
        e.assigned_reviewer = picked; e.updated_at = t;
        e.history.push({ at: t, event: 'review_assigned', by,
          to_reviewer: picked, review_deadline: e.review_deadline || null });
        persist(); touched.set(e.job_id, view(e));
      }
    }
    for (const e of Object.values(state.entries)) {
      const kind = overdueKind(e, t);
      if (!kind) continue;
      if (kind === 'diff') {
        const eb = emptyBranch(e), dirty = worktreeDirty(e);
        if (eb.empty && !dirty) {
          actions.push({ type: dryRun ? 'would_expire' : 'expired',
            job_id: e.job_id, agent: e.agent,
            reason: 'diff_deadline_expired',
            diff_deadline: e.diff_deadline });
          esc(e.agent, 'forge_diff_expired', e,
            `Forge deadline: ${e.job_id} expired — no diff by `
            + `${new Date(e.diff_deadline).toISOString()} (${Math.round(DL.diff_ms / 60000)}m window). `
            + 'Empty branch released and job reopened for reassignment. '
            + 'Claim only what you will diff inside the deadline.');
          if (!dryRun) {
            expireEntry(e, { by, reason: 'diff_deadline_expired' });
            touched.set(e.job_id, view(e));
          }
        } else {
          const why = dirty ? 'dirty worktree, uncommitted work preserved'
            : `${eb.commits} commit(s) unsubmitted`;
          actions.push({ type: dryRun ? 'would_escalate' : 'escalated',
            job_id: e.job_id, agent: e.agent, kind: 'diff_overdue',
            detail: why, diff_deadline: e.diff_deadline });
          esc(e.agent, 'forge_diff_overdue', e,
            `Forge deadline: ${e.job_id} is past its diff deadline `
            + `(${why}). Submit now or release — work is preserved, `
            + 'not deleted, but the job is named overdue.');
          if (!dryRun) {
            if (e.overdue_escalated_for !== e.diff_deadline) {
              e.overdue_escalated_for = e.diff_deadline;
              e.overdue_since = e.overdue_since || t;
              e.updated_at = t;
              e.history.push({ at: t, event: 'overdue_escalated', by,
                kind: 'diff', detail: why,
                diff_deadline: e.diff_deadline });
              persist();
            }
            touched.set(e.job_id, view(e));
          }
        }
      } else if (kind === 'review') {
        const suggested = pickForgeReviewer({
          pool: reviewers?.length ? reviewers : FORGE_REVIEWER_POOL,
          author: e.agent, entries: Object.values(state.entries),
          exclude: e.assigned_reviewer })
          || pickForgeReviewer({
            pool: reviewers?.length ? reviewers : FORGE_REVIEWER_POOL,
            author: e.agent, entries: Object.values(state.entries) });
        const from = e.assigned_reviewer || null;
        const prevDeadline = e.review_deadline;
        actions.push({ type: dryRun ? 'would_rotate_review'
            : 'review_overdue_rotated', job_id: e.job_id,
          agent: e.agent, from_reviewer: from,
          to_reviewer: suggested, review_deadline: prevDeadline,
          new_review_deadline: suggested && !dryRun
            ? t + DL.review_ms : null });
        esc(suggested || from || 'HAL', 'forge_review_overdue', e,
          `Forge review deadline: ${e.job_id} (${e.agent}) review `
          + `overdue since ${new Date(prevDeadline).toISOString()}`
          + (suggested ? ` — rotated to you, verdict due `
            + `${new Date(t + DL.review_ms).toISOString()}.`
            : '. Verdict now.')
          + ` forge-diff ${e.job_id} then forge-review ${e.job_id} approve|changes.`);
        if (!dryRun) {
          if (e.review_escalated_for !== prevDeadline) {
            e.review_escalated_for = prevDeadline;
            e.review_overdue_at = t;
            e.review_escalations = (e.review_escalations || 0) + 1;
            if (suggested) {
              e.assigned_reviewer = suggested;
              e.review_deadline = t + DL.review_ms;
            }
            e.updated_at = t;
            e.history.push({ at: t, event: 'review_overdue_rotated',
              by, from_reviewer: from, to_reviewer: suggested,
              previous_review_deadline: prevDeadline,
              review_deadline: e.review_deadline });
            persist();
          }
          touched.set(e.job_id, view(e));
        }
      } else if (kind === 'land') {
        const attemptedOverdue = e.last_land_attempt_at
          && e.last_land_attempt_at > e.land_deadline;
        if (autoLand && !dryRun && !attemptedOverdue) {
          const lr = land({ jobId: e.job_id });
          actions.push({ type: 'auto_land', job_id: e.job_id,
            agent: e.agent, status: lr.status,
            state: lr.json?.entry?.state || e.state,
            error: lr.json?.error || null,
            land_deadline: e.land_deadline });
          touched.set(e.job_id, view(e));
          if (!['landed', 'queued'].includes(e.state)) {
            esc(e.agent, 'forge_land_overdue', e,
              `Forge land deadline: ${e.job_id} approved but not landed `
              + `(${lr.json?.error || lr.status}). Rebase/resubmit if `
              + 'conflict, fix tests if refused.');
          }
        } else {
          actions.push({ type: dryRun ? 'would_auto_land'
              : 'land_overdue', job_id: e.job_id, agent: e.agent,
            land_deadline: e.land_deadline,
            last_land_attempt_at: e.last_land_attempt_at || null });
          esc(e.agent, 'forge_land_overdue', e,
            `Forge land deadline: ${e.job_id} approved `
            + `past land deadline ${new Date(e.land_deadline).toISOString()}; `
            + 'land it or name the blocker.');
        }
      }
    }
    return ok(200, { at: t, dry_run: !!dryRun, deadlines: DL,
      actions, escalations, entries: [...touched.values()],
      expired: [...touched.values()].filter(e => e.state === 'expired'),
      summary: deadlineSummary() });
  }
  function reapStale({ maxAgeMs = 7 * 24 * 3600e3 } = {}) {
    const out = [];
    for (const e of Object.values(state.entries)) {
      if (['claimed', 'conflict'].includes(e.state) && now() - (e.updated_at || e.created_at) > maxAgeMs)
        out.push({ job_id: e.job_id, agent: e.agent, state: e.state, age_ms: now() - (e.updated_at || e.created_at) });
    }
    return ok(200, { stale: out });
  }
  function status({ fresh = false } = {}) {
    if (!fresh && statusCache && statusCacheMs > 0) {
      const age = Date.now() - statusCache.at;
      // Time-derived fields (overdue/ages) must not outlive the
      // TTL on the forge clock either (injected clocks in tests).
      if (age < statusCacheMs
          && Math.abs(now() - statusCache.forge_now) <= statusCacheMs) {
        const hit = structuredClone(statusCache.result);
        hit.json.cache = { hit: true, age_ms: age,
          ttl_ms: statusCacheMs,
          compute_ms: statusCache.compute_ms };
        return hit;
      }
    }
    const t0 = performance.now();
    ensureRepo();
    let backfilled = false;
    for (const e of Object.values(state.entries))
      if (ensureDeadlines(e)) backfilled = true;
    if (backfilled) persist(); // legacy deadlines persist once
    const entries = Object.values(state.entries).map(view);
    const result = ok(200, { bare, main_sha: mainSha(),
      require_signed: requireSigned,
      canonical_sync: state.canonical_sync || null,
      deadlines: DL,
      summary: forgeSummary(entries, state.landed, now()),
      ...allowedSigners(),
      entries, queue: [...state.queue], landed: state.landed });
    const computeMs = Math.round((performance.now() - t0) * 10) / 10;
    statusCache = { at: Date.now(), forge_now: now(), result,
      compute_ms: computeMs };
    const out = structuredClone(result);
    out.json.cache = { hit: false, age_ms: 0,
      ttl_ms: statusCacheMs, compute_ms: computeMs };
    return out;
  }
  return { ensureRepo, claim, validatePush, pushPatch, reset, submit, diff, fileAt, review, land, landAsync, syncCanonical, formatPatch, cleanup, reapStale, status, sweepDeadlines, summary: deadlineSummary, deadlines: DL, bare, root };
}
