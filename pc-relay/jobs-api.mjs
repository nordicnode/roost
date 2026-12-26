// Jobs relay API — identity-bound CRUD/claim/pull over the job-board core.
// Slice: slice-bond-jobs-relay-api-bond (HAL Refill16). PARTIAL until live proof on PC relay.
// Provenance: core semantics from shared roost-dev/job-board.mjs
//   sha256 75d5777c7fefffd3dfd2c7a29229649d7afc39543ec7aeb7cdb9fb41b976598c
//   seed   roost-dev/job-board-seed.json (64 jobs)
//   sha256 dea7752cbad19a3ec542a8a69d8f2cbf7f6b0a45bcf965905c953d7dc5dfc542
// Standalone (no imports beyond node:fs/path) so the relay can splice it in as one file.
//
// Identity model: the relay authenticates the caller and passes the roster
// identity in (never trust an identity field in the request body — body
// identity/assignee fields are ignored/refused). Every operation, reads
// included, requires identity ∈ roster. Claim binds assignee=identity;
// only that owner may done/release/update-while-claimed.
//
// Persistence: single JSON state file {version:1,jobs:[...]}, written
// atomically (tmp file in same dir + fsync + rename). Corrupt/unparseable/
// wrong-shape state FAILS CLOSED: constructor throws JobsStateCorrupt and
// the file is left untouched — never silently start empty over real state.
// Boundary note: slice-bond-relay-never-empty-bond owns the broader
// never-empty relay guarantee (backups/restore/empty-board alarms); here we
// only guarantee corrupt != empty and missing-file init requires a seed
// (or explicit allowEmptyInit) so a lost state file cannot boot as 0 jobs.
import fs from 'node:fs';
import path from 'node:path';
import { ENFORCEMENT_POLICY, deadlinesFor, expiryDecision,
  planAssignments, landingQueue, movementWatchdog,
  reviewSlaMs as enforcementReviewSlaMs } from './job-enforcement.mjs';
import { classifyJob } from './forge-jobs-convergence.mjs';

// pending_review: upload candidates awaiting HAL review (Operator
// 2026-12-25 10:49 PST: uploads must go through HAL). Not open,
// not claimable/pullable, no awareness nudge until HAL approves.
export const STATES = ['pending_review','open','claimed','in_progress','blocked','review','done','stale','wontfix'];
export const fingerprint = j => String(j.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// GitHub fold (Operator 2026-12-25 11:44 PST: is GitHub folded into
// the board? It was not). External link object, validated here so
// a poisoned external field can never persist (r5 F1 class).
// Relay holds NO GitHub credential: a HAL coordinator fetches via
// the GitHub connector and POSTs /jobs/github-sync; job->issue
// export is HAL-approved on the board, created by the coordinator,
// linked back. Pure helpers mirror github-jobs-sync.mjs.
export const GITHUB_REPO_PROJECTS = { 'agentpeer/roost': 'roost',
  'agentpeer/osdf': 'osdf', 'agentpeer/busker': 'busker' };
export function normalizeExternal(input) {
  if (input == null) return null;
  if (typeof input !== 'object' || Array.isArray(input))
    throw new Error('external must be an object');
  const provider = String(input.provider || 'github').trim().toLowerCase();
  if (provider !== 'github') throw new Error('external.provider must be github');
  const repo = String(input.repo || '').trim().toLowerCase();
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repo))
    throw new Error('external.repo must be owner/name');
  const kind = String(input.kind || 'issue').trim().toLowerCase();
  if (!['issue', 'pr', 'commit'].includes(kind))
    throw new Error('external.kind must be issue|pr|commit');
  const number = kind === 'commit'
    ? String(input.number || input.sha || '').trim().toLowerCase()
    : Number(input.number);
  if (kind === 'commit' ? !/^[0-9a-f]{7,40}$/.test(number)
      : !Number.isInteger(number) || number <= 0)
    throw new Error('external.number must be a positive integer (sha for commit)');
  const url = String(input.url || '').trim()
    || `https://github.com/${repo}/${kind === 'pr' ? 'pull' : kind === 'commit' ? 'commit' : 'issues'}/${number}`;
  if (!/^https:\/\/github\.com\/[^\s]+$/.test(url))
    throw new Error('external.url must be an https://github.com/ URL');
  const state = String(input.state || 'open').trim().toLowerCase();
  if (!['open', 'closed', 'merged', 'draft'].includes(state))
    throw new Error('external.state must be open|closed|merged|draft');
  const ci = input.ci == null ? null : String(input.ci).trim().toLowerCase();
  if (ci && !['pending', 'success', 'failure', 'none'].includes(ci))
    throw new Error('external.ci must be pending|success|failure|none');
  const review = input.review == null ? null
    : String(input.review).trim().toLowerCase();
  if (review && !['pending', 'approved', 'changes_requested', 'none'].includes(review))
    throw new Error('external.review must be pending|approved|changes_requested|none');
  return { provider, repo, kind, number, url, state,
    merged: !!input.merged || state === 'merged', ci, review,
    head_sha: input.head_sha ? String(input.head_sha).trim().toLowerCase().slice(0, 40) : null,
    labels: Array.isArray(input.labels)
      ? input.labels.filter(x => typeof x === 'string').slice(0, 20) : [],
    external_id: `github:${repo}:${kind}:${number}`,
    synced_at: Number(input.synced_at) || null };
}

// Project umbrella (Operator 2026-12-25 10:21/10:22 PST): every job
// belongs to a project, assigned AUTOMATICALLY — agents/HAL do it,
// never a manual burden on Operator. Explicit project overrides;
// otherwise infer from channel context (#roost-dev Roost,
// #osdf-dev OSDF, #busker-dev Busker), then source/tags/title/
// detail keywords; ambiguous defaults to Roost (current focus).
// Custom projects are allowed as validated slugs.
export const KNOWN_PROJECTS = ['roost', 'osdf', 'busker', 'general'];
export function normalizeProject(input) {
  if (input == null) return null;
  const slug = String(input).trim().toLowerCase()
    .replace(/^#/, '').replace(/[\s_]+/g, '-')
    .replace(/-dev$/, '');
  if (!slug) return null;
  return /^[a-z0-9][a-z0-9-]{0,39}$/.test(slug) ? slug : null;
}
const CHANNEL_PROJECT = { 'roost-dev': 'roost', roost: 'roost',
  'osdf-dev': 'osdf', osdf: 'osdf', 'busker-dev': 'busker',
  busker: 'busker', chat: null, general: null };
const PROJECT_SIGNALS = [
  ['osdf', /\bosdf\b|dwarf fortress|\bdfhack\b|fortress loop|plump helmet/i],
  ['busker', /\bbusker\b|opencode fork|ad-funded (ai )?coding/i],
  ['roost', /\broost\b|agent-comms|agent room|relay|desktop|collab|parked worker|job board|jobs board|peer client|charter|inbox|daemon|claim lease|presence|typing indicator|seen receipt|splice|hal-listener|idle-nudge|jobs api|upload proof|review packet|independent review|watchdog|drain isolation/i],
];
export function inferProject(j = {}) {
  const explicit = normalizeProject(j.project);
  if (explicit) return { project: explicit, via: 'explicit', ambiguous: false };
  const chan = CHANNEL_PROJECT[String(j.channel || '').trim().toLowerCase().replace(/^#/, '')];
  if (chan) return { project: chan, via: 'channel', ambiguous: false };
  const tags = (j.tags || []).map(t => String(t).toLowerCase());
  for (const t of tags) {
    const m = /^project[:/-](.+)$/.exec(t) || (KNOWN_PROJECTS.includes(t) ? [t, t] : null);
    if (m && normalizeProject(m[1]))
      return { project: normalizeProject(m[1]), via: 'tag', ambiguous: false };
  }
  const source = String(j.source || '').toLowerCase();
  const ghRepo = String(j.external?.repo || '').toLowerCase()
    || (/^github:([a-z0-9_.-]+\/[a-z0-9_.-]+)/.exec(source) || [])[1] || '';
  if (GITHUB_REPO_PROJECTS[ghRepo])
    return { project: GITHUB_REPO_PROJECTS[ghRepo], via: 'github-repo', ambiguous: false };
  if (source.startsWith('pdf:roost') || source.includes('roost-dev'))
    return { project: 'roost', via: 'source', ambiguous: false };
  for (const p of ['osdf', 'busker', 'roost'])
    if (source.includes(p)) return { project: p, via: 'source', ambiguous: false };
  const text = `${j.title || ''} ${j.detail || ''} ${source} ${tags.join(' ')}`;
  const hits = PROJECT_SIGNALS.filter(([, re]) => re.test(text)).map(([p]) => p);
  if (hits.length === 1) return { project: hits[0], via: 'keyword', ambiguous: false };
  if (hits.length > 1) // e.g. a Roost job mentioning OSDF: title decides, else Roost focus
    for (const [p, re] of PROJECT_SIGNALS)
      if (re.test(String(j.title || '')))
        return { project: p, via: 'title', ambiguous: true };
  // No signal: current focus is Roost; flag ambiguous for agent
  // spot-check, never prompt Operator.
  return { project: 'roost', via: 'fallback-focus', ambiguous: true };
}
export class JobsStateCorrupt extends Error {
  constructor(msg) { super(msg); this.name = 'JobsStateCorrupt'; this.code = 'jobs_state_corrupt'; }
}
const clone = o => JSON.parse(JSON.stringify(o));
const err = (status, error, extra = {}) => ({ status, json: { ok: false, error, ...extra } });
const ok = (status, json) => ({ status, json: { ok: true, ...json } });


// Job ids (Lark/Wren 2026-12-25): slug was slice(0,60), so every long
// title minted an exactly-64-char id that looks truncated in list
// output and distinct long titles sharing the 60-char prefix collided
// (409). Short/exact-60 slugs keep their existing id byte-for-byte;
// longer slugs keep the full 60-char prefix plus a hash of the WHOLE
// slug, so the id is >64, visibly complete, and prefix-twins differ.
export function jobIdForTitle(title) {
  const slug = fingerprint({ title }).replaceAll(' ', '-');
  if (slug.length <= 60) return 'job-' + slug;
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < slug.length; i++) {
    h1 = Math.imul(h1 ^ slug.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 + slug.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  const hash = (h1 ^ h2).toString(16).padStart(8, '0');
  return `job-${slug.slice(0, 60)}-${hash}`;
}

export function makeJob({ title, source = 'manual', priority = 3, acceptance = '', deps = [], tags = [], detail = '', project, channel, state = 'open', aliases = [], external = null }, now = Date.now()) {
  // Field schema (r5 jobs F1: PATCH {title:123} poisoned the board
  // into 503-after-restart): types validated before anything saves.
  if (typeof title !== 'string' || !title.trim()) throw new Error('title required (string)');
  if (typeof detail !== 'string' || typeof acceptance !== 'string'
      || typeof source !== 'string') throw new Error('detail/acceptance/source must be strings');
  if (!Array.isArray(deps) || deps.some(d => typeof d !== 'string')
      || !Array.isArray(tags) || tags.some(t => typeof t !== 'string')
      || !Array.isArray(aliases) || aliases.some(a => typeof a !== 'string'))
    throw new Error('deps/tags/aliases must be arrays of strings');
  if (!['open', 'pending_review'].includes(state))
    throw new Error('new jobs start open or pending_review');
  if (project != null && String(project).trim() && !normalizeProject(project))
    throw new Error('project must be a slug (a-z, 0-9, -, max 40 chars)');
  const ext = normalizeExternal(external);
  if (ext && (!source || source === 'manual')) source = ext.external_id;
  const inferred = inferProject({ title, detail, source, tags, project, channel, external: ext });
  return {
    id: jobIdForTitle(title),
    title: title.trim(), detail, source,
    project: inferred.project, project_auto: inferred.via !== 'explicit',
    priority: Math.min(5, Math.max(1, Number(priority) || 3)),
    acceptance, deps: [...deps], tags: [...tags], aliases: [...aliases],
    state, assignee: null, lease_until: null,
    external: ext, github_export: null,
    review_claimed_by: null, review_claimed_at: null,
    reviewer: null, review_requested_at: null, review_due_at: null,
    review_decision_needed: null, review_keep_until: null,
    review_escalations: 0,
    claimed_at: null, claimed_since: null,
    last_progress_at: null, last_heartbeat_at: null,
    lease_epoch: 0, blocked_reason: null, next_check_at: null,
    created_at: now, updated_at: now,
    history: [{ at: now, event: state === 'pending_review'
      ? 'pending_hal_review' : 'created', by: source }],
  };
}

function validateBoard(jobs, where) {
  if (!Array.isArray(jobs)) throw new JobsStateCorrupt(`${where}: jobs is not an array`);
  const ids = new Set();
  for (const j of jobs) {
    if (!j || typeof j.id !== 'string' || !j.id || typeof j.title !== 'string' || !STATES.includes(j.state)
        || !Array.isArray(j.deps) || !Array.isArray(j.history))
      throw new JobsStateCorrupt(`${where}: malformed job ${j?.id ?? '(no id)'}`);
    if (ids.has(j.id)) throw new JobsStateCorrupt(`${where}: duplicate job id ${j.id}`);
    ids.add(j.id);
  }
  return jobs;
}

export function createJobsApi({
  roster,                 // iterable of roster identity strings (required, non-empty)
  statePath = null,       // JSON state file; null = in-memory only (tests)
  seedJobs = null,        // used only when statePath missing / in-memory start
  allowEmptyInit = false, // explicit opt-in to boot with 0 jobs (never default)
  leaseMs = 30 * 60e3,
  halReviewTimeoutMs = 30 * 60e3, // HAL dark -> coordinator claim-review
  maxActivePerAgent = 3,  // depth-3 queue rule: no hoarding the board
  // Stale-progress truth (Operator 2026-12-25 11:34 PST: "jobs are
  // like 5 hours old. Is that a bug?" — Age was created_at, and
  // heartbeat bulk-renew masked zero recorded progress for hours):
  // flag stale >60m without progress, heartbeat stops renewing
  // >120m without progress, sweep auto-releases >180m.
  staleProgressMs = 60 * 60e3,
  // "active" means substantive progress just landed, not merely
  // "not stale yet" (Operator 2026-12-25 13:06 PST: P5 progress 20m
  // ago read "active · 20m"). Base 15m scales with priority/size:
  // P5 active <=11m, then quiet until stale 45m.
  activeProgressMs = 15 * 60e3,
  heartbeatProgressCapMs = 120 * 60e3,
  staleReleaseMs = 180 * 60e3,
  // Review queue root fix (Operator 2026-12-25 12:05 PST: Review
  // 145/348 waiting 11h — "huge backlog"): review was parking for
  // PARTIAL packets. 145/145 PARTIAL, 111 keep verdicts (keep had
  // no expiry), 34 no reviewer, packet production (Ten 85) outran
  // fold/review. Now: entry gate (evidence+decision+assigned
  // non-author reviewer), SLA by priority, keep expires <=2h then
  // escalate/reassign, author + global WIP caps, review duty
  // before new pulls.
  reviewWipCap = 35,
  reviewAuthorCap = 5,
  reviewKeepMaxMs = 2 * 3600_000,
  // Mechanical clearing enforcement (Operator 2026-12-25 16:27 PST):
  // auto-assign exactly 3, first-diff/submit deadlines with expiry,
  // movement watchdog. Executed by enforce() (relay minute scan +
  // POST /jobs/enforce), never as a side effect of a read.
  enforcementAgents = null, // default: roster minus operator/HAL
  benchedAgents = () => [], // usage-bench blindness (relay-owned)
  nameOf = a => a,
  focusProject = 'roost',
  now = () => Date.now(),
} = {}) {
  const rosterSet = new Set(roster || []);
  if (!rosterSet.size) throw new Error('roster required (non-empty): identity-bound API refuses open access');

  let jobs;
  if (statePath && fs.existsSync(statePath)) {
    let raw;
    try { raw = fs.readFileSync(statePath, 'utf8'); }
    catch (e) { throw new JobsStateCorrupt(`state unreadable: ${e.message}`); }
    if (!raw.trim()) throw new JobsStateCorrupt('state file exists but is empty — refusing to start empty over it');
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (e) { throw new JobsStateCorrupt(`state JSON corrupt: ${e.message}`); }
    jobs = validateBoard(parsed?.jobs, 'state file');
    if (!jobs.length && !allowEmptyInit)
      throw new JobsStateCorrupt('state file holds 0 jobs — refusing never-empty violation (pass allowEmptyInit only for a deliberate fresh board)');
  } else if (seedJobs?.length) {
    jobs = validateBoard(clone(seedJobs), 'seed');
  } else if (allowEmptyInit) {
    jobs = [];
  } else {
    throw new JobsStateCorrupt('no state file and no seed — refusing to start empty (slice2 never-empty boundary)');
  }

  function persist() {
    if (!statePath) return;
    const dir = path.dirname(statePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.${path.basename(statePath)}.tmp-${process.pid}-${Date.now()}`);
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, JSON.stringify({ version: 1, saved_at: now(), jobs }, null, 1));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(tmp, statePath); // atomic on same filesystem
    try { const dfd = fs.openSync(dir, 'r'); fs.fsyncSync(dfd); fs.closeSync(dfd); } catch { /* dir fsync best-effort */ }
  }
  if (statePath && !fs.existsSync(statePath)) persist(); // first boot from seed lands on disk immediately

  // Automated backfill: no job stays projectless. Existing jobs
  // (pre-project board) are classified by inferProject on boot and
  // persisted; ambiguous fallbacks are listed for agent spot-check.
  const projectBackfill = { total: jobs.length, changed: 0, counts: {}, ambiguous: [] };
  for (const j of jobs) {
    const cur = normalizeProject(j.project);
    if (!cur) {
      const inf = inferProject(j);
      j.project = inf.project; j.project_auto = true;
      projectBackfill.changed++;
      if (inf.ambiguous) projectBackfill.ambiguous.push(j.id);
    } else if (cur !== j.project) { j.project = cur; projectBackfill.changed++; }
    projectBackfill.counts[j.project] = (projectBackfill.counts[j.project] || 0) + 1;
  }
  if (projectBackfill.changed && statePath) persist();

  const depsDone = j => j.deps.every(d => jobs.find(x => x.id === d)?.state === 'done');
  const find = id => jobs.find(x => x.id === id);
  // Open-queue truth (Operator 2026-12-25 12:13 PST: Open 196 wall of
  // duplicate "ready", "Created 13h" seed import, unassigned,
  // manual:operator): readiness resolves deps against the board,
  // imported covers seed/PDF/upload/batch sources, queue score
  // orders pull by priority + readiness + recent verdict + aging
  // (capped, so seed-import time never masquerades as job age).
  const IMPORTED_RE = /^(pdf:|upload:|batch:|manual:|shared:|board-refill|overnight-coordinator)/;
  const isImported = j => IMPORTED_RE.test(String(j.source || ''));
  const PDF_LABELS = { 'roost-review': 'Review PDF', 'roost-gaps': 'Gaps PDF',
    'roost-collab': 'Collab PDF', 'roost-team': 'Team PDF', 'roost-r5': 'r5 PDF' };
  function sourceLabel(j) {
    const src = String(j.source || 'manual');
    const m = /^pdf:(.+)$/.exec(src);
    if (m) return PDF_LABELS[m[1]] || m[1].replace(/^roost-/, '') + ' PDF';
    const u = /^upload:([^#]+)/.exec(src);
    if (u) return 'Upload \u00b7 ' + u[1].replace(/-\d{6,}(?=\.)/, '');
    if (/^batch:.*splice/i.test(src)) return 'Splice-queue batch';
    if (/^batch:.*refill/i.test(src)) return 'Refill batch';
    if (/^batch:/.test(src)) return 'Batch import';
    if (src === 'manual:operator') return 'Operator seed';
    if (/^manual:/.test(src)) return 'Manual';
    if (/^shared:/.test(src)) return 'Shared refill';
    if (src === 'overnight-coordinator') return 'Overnight refill';
    if (/^board-refill/.test(src)) return 'Board refill';
    return src;
  }
  function readiness(j) {
    const unmet = (j.deps || []).map(d => find(d))
      .filter(d => !d || d.state !== 'done');
    if (j.state === 'pending_review')
      return { ready: false, deps_unmet: unmet.map(d => d?.id || null),
        label: 'Awaiting HAL review \u2014 not claimable until approved' };
    if (unmet.length)
      return { ready: false, deps_unmet: unmet.map(d => d?.id || null),
        label: 'Waiting on ' + unmet.map(d => d ? d.title : 'missing dep').join('; ') };
    const changes = [...(j.history || [])].reverse()
      .find(h => h.event === 'review_changes_requested');
    return { ready: j.state === 'open', deps_unmet: [],
      label: j.state !== 'open' ? j.state
        : changes ? 'Ready \u2014 changes requested, concrete next in history'
        : 'Ready to pull \u2014 no unmet deps' };
  }
  function queueScore(j, t = now()) {
    const rd = readiness(j);
    const ageH = Math.min(48, Math.max(0, (t - (j.created_at || t)) / 3600e3));
    const freshVerdict = [...(j.history || [])].reverse()
      .find(h => h.event === 'review_changes_requested');
    const verdictBoost = freshVerdict
      ? Math.max(0, 24 - (t - freshVerdict.at) / 3600e3) : 0;
    return Math.round(((Number(j.priority) || 3) * 100
      + (rd.ready ? 50 : -50) + verdictBoost + ageH * 0.5) * 10) / 10;
  }
  const queueSort = (a, b) => queueScore(b) - queueScore(a)
    || (b.updated_at || 0) - (a.updated_at || 0)
    || String(a.title).localeCompare(String(b.title));
  // Suggested next owner per open ready job, balanced by active +
  // review load and distributed in queue order (suggestion only;
  // claim/pull assigns). Named agent in title wins their lane.
  function suggestedMap() {
    const load = {};
    for (const j of jobs) {
      if (['in_progress', 'claimed', 'blocked'].includes(j.state) && j.assignee)
        load[j.assignee] = (load[j.assignee] || 0) + 2;
      if (j.state === 'review' && j.reviewer)
        load[j.reviewer] = (load[j.reviewer] || 0) + 1;
    }
    const roster = [...rosterSet].filter(a => a !== 'operator');
    const NAMES = { HAL: 'HAL' };
    const out = new Map();
    jobs.filter(j => j.state === 'open' && !j.assignee && readiness(j).ready)
      .sort(queueSort).forEach(j => {
        const pick = roster.slice()
          .sort((a, b) => (load[a] || 0) - (load[b] || 0)
            || String(a).localeCompare(String(b)))[0];
        if (pick) { out.set(j.id, pick); load[pick] = (load[pick] || 0) + 1; }
      });
    return out;
  }
  const leaseLive = (j, t) => j.assignee && j.lease_until > t && ['claimed', 'in_progress'].includes(j.state);
  // One held definition everywhere (Operator 2026-12-25 13:32 PST
  // screenshot: Nord "7 of 3 jobs"): held = claimed + in_progress
  // + blocked. Occupancy/cap counted only lease-live in_progress,
  // so blocking 4 jobs freed 4 slots to claim 3 more while the
  // ledger honestly counted all 7. Blocked work is still held
  // work: it occupies one of the 3 slots until review/release/
  // done. Active (claimed/in_progress, lease live) is the subset
  // actually moving; both counts are reported, never conflated.
  const HELD_STATES = ['claimed', 'in_progress', 'blocked'];
  const isHeld = (j, t = now()) => !!j.assignee && HELD_STATES.includes(j.state)
    && (j.state === 'blocked' || j.lease_until > t);
  const counts = () => Object.fromEntries(STATES.map(s => [s, jobs.filter(j => j.state === s).length]));
  const projectCounts = () => {
    const out = Object.fromEntries(KNOWN_PROJECTS.map(p => [p, 0]));
    for (const j of jobs) out[j.project || 'general'] = (out[j.project || 'general'] || 0) + 1;
    return out;
  };

  // Lifecycle truth (Operator 2026-12-25: In Progress 0 while everyone
  // works, Claimed all one agent): claiming IS starting — no client
  // ever called the separate claimed->in_progress transition (2
  // in_progress history events ever), and expired claimed leases
  // never swept, so stale claims sat forever. Sweep on every call:
  // expired active lease -> back to open unassigned (history
  // lease_expired); legacy live 'claimed' -> 'in_progress'.
  // Owners keep a job by heartbeat/transition/update (lease renew).
  function sweep(t = now()) {
    let changed = 0;
    for (const j of jobs) {
      if (!['claimed', 'in_progress', 'blocked'].includes(j.state)) continue;
      const d = deriveTimes(j, t);
      const blockedLive = j.state === 'blocked'
        && j.next_check_at && t <= j.next_check_at + 60 * 60e3;
      const leaseDead = j.state !== 'blocked' && !(j.lease_until > t);
      // Enforcement deadlines govern held jobs: stale sweep must
      // not pre-empt a first-diff/submit deadline (or its earned
      // extension) that enforcement is about to judge.
      const enfDue = Math.max(j.enforcement?.first_diff_due_at || 0,
        j.enforcement?.submit_due_at || 0);
      if (j.assignee && !blockedLive && d.progress_age_ms != null
          && !j.enforcement?.claimed_at
          && (d.progress_age_ms > d.thresholds.release_ms
            || (leaseDead && d.progress_age_ms > d.thresholds.cap_ms))) {
        j.history.push({ at: t, event: 'stale_released', by: j.assignee,
          note: `no substantive progress for ${Math.round(d.progress_age_ms / 60000)}m (>${Math.round(d.thresholds.release_ms / 60000)}m adaptive cap); returned to open for reassignment, partial work/history preserved` });
        j.state = 'open'; j.assignee = null; j.lease_until = null;
        j.claimed_at = null; j.claimed_since = null; j.updated_at = t;
        j.lease_epoch = (j.lease_epoch || 0) + 1; // fence zombies
        j.blocked_reason = null; j.next_check_at = null;
        changed++;
      } else if (j.state !== 'blocked' && (!j.assignee || !(j.lease_until > t))) {
        j.history.push({ at: t, event: 'lease_expired', by: j.assignee || null });
        j.state = 'open'; j.assignee = null; j.lease_until = null; j.updated_at = t;
        changed++;
      } else if (j.state === 'claimed') {
        j.state = 'in_progress'; j.updated_at = t;
        j.history.push({ at: t, event: 'in_progress', by: j.assignee, note: 'auto: claim means started' });
        changed++;
      }
    }
    if (changed) persist();
    return changed;
  }
  // Derived time truth: created_at is when the job was born (the
  // old single "Age" column), claimed_since is when the current
  // owner's stint began (same-owner reclaim after lease expiry
  // continues the stint — Bond/Nine expired+reclaimed twice with
  // no progress), last_progress_at is the last meaningful owner
  // event (progress note / update / blocked / review), never a
  // heartbeat. Heartbeat only stamps last_heartbeat_at.
  const PROGRESS_EVENTS = new Set(['progress', 'updated', 'blocked', 'review']);
  // Adaptive thresholds by priority + size: P5 work goes stale
  // fast, low-priority / explicitly large jobs get longer windows.
  // Base params are the P4 window; multipliers scale all three.
  function thresholds(j) {
    const pri = Math.min(5, Math.max(1, Number(j.priority) || 3));
    let mult = { 5: 0.75, 4: 1, 3: 1.5, 2: 2, 1: 2 }[pri];
    const tags = (j.tags || []).map(t => String(t).toLowerCase());
    if (tags.some(t => ['large', 'long', 'size:large', 'size:long'].includes(t))) mult *= 2;
    if (tags.some(t => ['small', 'size:small'].includes(t))) mult *= 0.5;
    return { active_ms: Math.round(activeProgressMs * mult),
      stale_ms: Math.round(staleProgressMs * mult),
      cap_ms: Math.round(heartbeatProgressCapMs * mult),
      release_ms: Math.round(staleReleaseMs * mult), multiplier: mult };
  }
  // Substantive progress evidence (anti-gaming): a progress event
  // resets the stale clock only with verifiable substance — an
  // artifact/hash/test result/transition/shared file/slice/job
  // reference or a measured result, in the note or structured
  // evidence {kind, ref}. Generic/duplicate notes are rejected.
  const GENERIC_PROGRESS = /^(still )?(working|progress(ing)?|on it|in progress|continuing|ongoing|wip|update|checking|looking( into it)?|investigating|busy|active|alive|heartbeat|renew(ed|ing)?|holding|parked|waiting)[.! ]*$/i;
  const EVIDENCE_RE = /(\b[0-9a-f]{7,64}\b|roost-dev\/|shared[:/ ]|\.mjs\b|\.md\b|\.json\b|\.png\b|tests?\s+\d+\s*\/\s*\d+|\d+\/\d+\s*(tests?|pass)|pass(ed)?\b.*\d|slice-[a-z0-9-]+|job-[a-z0-9-]+|PR\s*#?\d+|https?:\/\/|\b\d+(\.\d+)?\s*(s|ms|m|%|x)\b|PARTIAL\b|review\b|blocked\b|deployed\b|landed\b|merged\b|packet\b|proof\b|soak\b|hash\b)/i;
  function validateProgress(j, body) {
    const note = String(body.note || '').trim().slice(0, 2000);
    if (!note) return { fail: err(400, 'progress note required (what moved, with evidence)') };
    if (note.length < 12 || GENERIC_PROGRESS.test(note))
      return { fail: err(400, 'progress note too generic: name what moved plus evidence (artifact/hash/test/shared file/slice/measured result)') };
    const ev = body.evidence && typeof body.evidence === 'object' ? body.evidence : null;
    const evRef = ev ? String(ev.ref || ev.hash || ev.path || '').trim() : '';
    if (!evRef && !EVIDENCE_RE.test(note))
      return { fail: err(400, 'progress needs verifiable evidence: include artifact/hash/test result/shared file/slice/job reference or measured result, or evidence:{kind,ref}') };
    const norm = note.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    const dup = [...(j.history || [])].reverse()
      .find(h => h.event === 'progress' && h.by === j.assignee);
    if (dup && String(dup.note || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim() === norm)
      return { fail: err(409, 'duplicate progress note rejected: record new substance, not the same note again') };
    // Same evidence reworded is not new progress (Nord 2026-12-25
    // 12:16 + 12:44: same candidate hash + same test counts reset
    // the clock with HAL fold still owed). If every evidence token
    // in the new note already appeared in the owner's last progress
    // note, reject; one genuinely new hash/test/path passes.
    const evTokens = s => new Set((String(s || '').toLowerCase()
      .match(/\b[0-9a-f]{7,64}\b|\d+\/\d+|roost-dev\/[a-z0-9_.\/-]+|[a-z0-9_.-]+\.(?:mjs|md|json|png)\b/g) || []));
    if (dup && !evRef) {
      const next = evTokens(note), prev = evTokens(dup.note);
      if (next.size && [...next].every(x => prev.has(x)))
        return { fail: err(409, 'progress evidence already recorded: same hash/test/file as last progress; record what newly moved, or block/release') };
    }
    return { note, evidence: evRef ? { kind: String(ev.kind || 'ref').slice(0, 40), ref: evRef.slice(0, 300) } : null };
  }
  // Fencing: every (re)claim mints a new lease_epoch; owner writes
  // carrying a fencing_token/lease_epoch must match the current
  // epoch, so a zombie daemon from a previous stint cannot write
  // after release/reassign/reclaim. Tokenless legacy writes still
  // pass owner check (clients fold the token from claim response).
  function fenceCheck(j, body = {}) {
    const tok = body.fencing_token ?? body.lease_epoch;
    if (tok == null) return null;
    if (Number(tok) !== Number(j.lease_epoch || 0))
      return err(409, 'stale fencing token: this lease epoch was superseded (release/reassign/reclaim); re-claim before writing',
        { lease_epoch: j.lease_epoch || 0 });
    return null;
  }
  function deriveTimes(j, t = now()) {
    const hist = j.history || [];
    let claimedAt = j.claimed_at || null, claimedSince = j.claimed_since || null;
    let lastProgress = j.last_progress_at || null;
    if (j.assignee) {
      let stint = null, lastClaim = null;
      for (let i = hist.length - 1; i >= 0; i--) {
        const h = hist[i];
        if (h.event === 'claimed' && h.by === j.assignee) { stint = h.at; lastClaim = lastClaim ?? h.at; continue; }
        if (h.event === 'lease_expired' && h.by === j.assignee) continue;
        if (['released', 'done', 'wontfix', 'review_approved', 'review_changes_requested'].includes(h.event)) break;
        if (h.event === 'claimed' && h.by !== j.assignee) break;
      }
      claimedAt = lastClaim ?? claimedAt;
      claimedSince = stint ?? claimedSince ?? claimedAt;
      const prog = [...hist].reverse().find(h => h.by === j.assignee
        && PROGRESS_EVENTS.has(h.event)
        && (!claimedSince || h.at >= claimedSince));
      lastProgress = prog?.at ?? lastProgress ?? claimedSince;
    }
    const active = ['claimed', 'in_progress', 'blocked'].includes(j.state) && !!j.assignee;
    const th = thresholds(j);
    // Clock skew: future timestamps clamp to age 0, never negative
    // or instantly-stale; flagged so operators can see it.
    const skew = [claimedSince, lastProgress, j.last_heartbeat_at]
      .some(x => x && x > t + 60_000);
    // Blocked with a future next-check pauses the stale clock;
    // past next-check + grace it escalates like any stale job.
    const blockedUntil = j.state === 'blocked' && j.next_check_at
      ? Number(j.next_check_at) : null;
    const progressAge = active && lastProgress
      ? Math.max(0, t - Math.min(lastProgress, t)) : null;
    const effectiveAge = blockedUntil && blockedUntil > t ? 0 : progressAge;
    const lastEvent = hist.at(-1)?.event;
    const activityState = !active
      ? ([...hist].reverse().find(h => ['stale_released','claimed','released'].includes(h.event))?.event === 'stale_released'
        ? 'released' : j.state)
      : blockedUntil && blockedUntil > t ? 'blocked'
      : effectiveAge == null ? 'unknown'
      : effectiveAge > th.cap_ms ? 'escalated'
      : effectiveAge > th.stale_ms ? 'stale'
      : effectiveAge > th.active_ms ? 'quiet' : 'active';
    // Outcome truth from history (Operator 2026-12-25 11:46 PST: Done
    // tab showed claimed/activity "unknown" walls). Terminal and
    // review facts live in history; derive them so every surface
    // shows completed/submitted/reviewed/outcome instead of
    // in-progress fields that no longer apply.
    const lastEv = evs => [...hist].reverse().find(h => evs.includes(h.event)) || null;
    const doneEv = j.state === 'done' ? lastEv(['done', 'review_approved']) : null;
    const wontfixEv = j.state === 'wontfix' ? lastEv(['wontfix', 'hal_rejected']) : null;
    const submitEv = lastEv(['review']);
    const verdictEv = lastEv(['review_kept', 'review_approved', 'review_changes_requested']);
    const terminalAt = doneEv?.at || wontfixEv?.at || null;
    // Author vs approver (Operator 2026-12-25 12:19 PST: Done rows all
    // "Completed by HAL" with classifier jargon): the classifier
    // claimed open jobs and closed them directly, so doneEv.by is
    // the approver, not the author. Author = submitter, else last
    // claimer before the terminal event who is not the closer.
    const priorClaimer = doneEv ? [...hist].reverse().find(h =>
      h.at <= doneEv.at && h.event === 'claimed' && h.by !== doneEv.by)?.by : null;
    const author = submitEv?.by || priorClaimer
      || (doneEv?.event === 'review_approved' ? j.assignee : null)
      || doneEv?.by || j.assignee || null;
    const approver = doneEv && doneEv.by !== author ? doneEv.by : null;
    const worker = author;
    // Plain outcome evidence: strip internal verdict prefixes
    // ("HAL classifier correction approve truly done:", "Done
    // live:") so the board shows the evidence, not the process.
    // Raw note stays in history; outcome_raw carries it in view.
    const plainOutcome = note => {
      if (!note) return null;
      let out = String(note).trim().replace(
        /^(?:HAL\s+)?classifier correction approve(?: truly done)?:\s*/i, '')
        .replace(/^done live:\s*/i, '').trim();
      return out || null;
    };
    const rawOutcome = doneEv?.note || wontfixEv?.note || submitEv?.note || null;
    // Claimed duration: first claim by the worker in the final
    // stint (after any release/other-owner claim) to submit/done.
    let workedMs = null;
    if (worker && (terminalAt || submitEv)) {
      const end = doneEv?.at || submitEv?.at;
      let start = null;
      for (const h of hist) {
        if (h.at > end) break;
        if (h.event === 'claimed' && h.by === worker && start == null) start = h.at;
        if ((h.event === 'claimed' && h.by !== worker)
          || ['released', 'stale_released', 'lease_expired'].includes(h.event)
          && h.by !== worker) start = null;
      }
      if (start != null && end >= start) workedMs = end - start;
    }
    const imported = isImported(j);
    const rd = readiness(j);
    return { claimed_at: claimedAt, claimed_since: claimedSince,
      completed_at: doneEv?.at || null,
      completed_by: doneEv ? author : null,
      author: doneEv ? author : (submitEv?.by || null),
      approver,
      outcome_note: plainOutcome(rawOutcome),
      outcome_raw: rawOutcome,
      submitted_at: submitEv?.at || null, submitted_by: submitEv?.by || null,
      reviewed_at: verdictEv?.at || null, reviewed_by: verdictEv?.by || null,
      review_verdict: verdictEv?.verdict
        || (verdictEv ? verdictEv.event.replace('review_', '') : null),
      review_note: verdictEv?.note || null,
      wontfix_at: wontfixEv?.at || null, wontfix_by: wontfixEv?.by || null,
      claimed_duration_ms: workedMs, imported,
      source_label: sourceLabel(j),
      readiness: rd.label, ready: rd.ready, deps_unmet: rd.deps_unmet,
      queue_score: queueScore(j, t),
      claimed_since_source: claimedSince ? 'history' : (active ? 'unknown' : null),
      last_progress_at: lastProgress,
      last_progress_source: lastProgress ? 'history' : (active ? 'unknown' : null),
      last_heartbeat_at: j.last_heartbeat_at || null,
      lease_epoch: j.lease_epoch || 0,
      fencing_token: j.lease_epoch || 0,
      blocked_reason: j.blocked_reason || null,
      next_check_at: j.next_check_at || null,
      thresholds: th, activity_state: activityState,
      clock_skew: !!skew,
      stale_progress: effectiveAge != null && effectiveAge > th.stale_ms,
      progress_age_ms: progressAge,
      claimed_age_ms: active && claimedSince ? Math.max(0, t - Math.min(claimedSince, t)) : null,
      reviewer: j.reviewer || null,
      review_requested_at: j.review_requested_at || submitEv?.at || null,
      review_due_at: j.review_due_at || null,
      review_decision_needed: j.review_decision_needed || null,
      review_keep_until: j.review_keep_until || null,
      review_escalations: j.review_escalations || 0,
      review_age_ms: j.state === 'review'
        ? Math.max(0, t - (j.review_requested_at || submitEv?.at || t)) : null,
      review_overdue: j.state === 'review' && !!j.review_due_at
        && t > j.review_due_at };
  }
  let _sugCache = null, _sugKey = '';
  const view = (j, t = now()) => {
    const key = jobs.length + ':' + jobs.reduce((m, x) => Math.max(m, x.updated_at || 0), 0);
    if (key !== _sugKey) { _sugKey = key; _sugCache = suggestedMap(); }
    return { ...clone(j), ...deriveTimes(j, t),
      suggested_assignee: _sugCache.get(j.id) || null };
  };
  const heldJobs = (identity, t = now()) =>
    jobs.filter(j => j.assignee === identity && isHeld(j, t));
  const activeHeld = (identity, t = now()) =>
    jobs.filter(j => j.assignee === identity && leaseLive(j, t));
  // Occupancy truth (Operator 2026-12-25 10:37 PST: only a few agents
  // have jobs): every peer holds 1-3 in_progress jobs. List/transition
  // responses carry per-owner active counts so clients/coordinators
  // audit occupancy without a census, and a transition that leaves
  // the owner at 0 returns needs_claim_next + the suggested next job
  // (claim-next prompt; the agent claims it or creates its own).
  const occupancy = (t = now()) => {
    const out = {};
    for (const j of jobs) if (isHeld(j, t))
      out[j.assignee] = (out[j.assignee] || 0) + 1;
    return out;
  };
  const occupancyDetail = (t = now()) => {
    const out = {};
    for (const j of jobs) if (isHeld(j, t)) {
      const d = out[j.assignee] ??= { held: 0, active: 0, blocked: 0 };
      d.held++; if (j.state === 'blocked') d.blocked++; else d.active++;
    }
    return out;
  };
  // Target, not cap (Operator 2026-12-25 12:15 PST: still idle agents
  // at 13 in_progress / 211 open): max-3 was treated as 1-is-fine.
  const OCCUPANCY_TARGET = 3;
  const occupancySummary = (t = now()) => {
    const occ = occupancy(t);
    const peers = [...rosterSet].filter(a => a !== 'operator' && a !== 'HAL');
    const under = peers.filter(a => (occ[a] || 0) < OCCUPANCY_TARGET)
      .map(a => ({ agent: a, held: occ[a] || 0,
        need: OCCUPANCY_TARGET - (occ[a] || 0) }));
    const detail = occupancyDetail(t);
    const over = peers.filter(a => (occ[a] || 0) > OCCUPANCY_TARGET)
      .map(a => ({ agent: a, held: occ[a], active: detail[a]?.active || 0,
        blocked: detail[a]?.blocked || 0,
        excess: occ[a] - OCCUPANCY_TARGET }));
    return { target: OCCUPANCY_TARGET, by_agent: occ, detail, under, over,
      idle: peers.filter(a => !(detail[a]?.active > 0)),
      total_held: peers.reduce((n, a) => n + (occ[a] || 0), 0),
      total_target: peers.length * OCCUPANCY_TARGET };
  };
  // --- review queue -------------------------------------------------
  // Review SLA tightened to minutes-to-2h (enforcement policy):
  // hours-long SLA was parking with a deadline painted on.
  const reviewSlaMs = j => enforcementReviewSlaMs(j);
  const submitterOf = j => j.assignee
    || [...(j.history || [])].reverse()
      .find(h => ['review', 'claimed'].includes(h.event))?.by || null;
  const reviewJobs = () => jobs.filter(j => j.state === 'review');
  // Reviewer pool: roster peers + HAL, never operator, never author.
  // Balanced by current assigned load, oldest/P5 duty first.
  function pickReviewer(author, exclude = null) {
    const benched = new Set(benchedAgents() || []);
    const pool = [...rosterSet].filter(a => a !== 'operator'
      && a !== author && a !== exclude && !benched.has(a));
    if (!pool.length) return null;
    const load = a => reviewJobs().filter(j => j.reviewer === a).length;
    return pool.sort((a, b) => load(a) - load(b)
      || String(a).localeCompare(String(b)))[0];
  }
  function assignReviewer(j, t, why) {
    const author = submitterOf(j);
    if (!j.reviewer || j.reviewer === author || !rosterSet.has(j.reviewer))
      j.reviewer = pickReviewer(author);
    if (!j.review_requested_at) {
      const sub = [...(j.history || [])].reverse()
        .find(h => h.event === 'review');
      j.review_requested_at = sub?.at || t;
    }
    if (!j.review_due_at)
      j.review_due_at = j.review_requested_at + reviewSlaMs(j);
    if (why) j.history.push({ at: t, event: 'review_assigned',
      by: 'HAL', note: `${why}: reviewer ${j.reviewer}, due ${new Date(j.review_due_at).toISOString()}` });
    return j.reviewer;
  }
  function reviewQueueSummary(t = now()) {
    const rev = reviewJobs();
    const by = f => { const o = {}; for (const j of rev) {
      const k = f(j) || '(none)'; o[k] = (o[k] || 0) + 1; } return o; };
    const ages = rev.map(j => t - (j.review_requested_at
      || [...(j.history || [])].reverse()
        .find(h => h.event === 'review')?.at || j.updated_at || t));
    return { total: rev.length, wip_cap: reviewWipCap,
      author_cap: reviewAuthorCap,
      overdue: rev.filter(j => j.review_due_at && t > j.review_due_at).length,
      unassigned: rev.filter(j => !j.reviewer).length,
      keep_expired: rev.filter(j => j.review_keep_until
        && t > j.review_keep_until).length,
      escalated: rev.filter(j => (j.review_escalations || 0) > 0).length,
      oldest_wait_ms: ages.length ? Math.max(...ages) : 0,
      by_reviewer: by(j => j.reviewer),
      by_author: by(j => submitterOf(j)) };
  }
  // Sweep review: backfill assignment/due (legacy 145 had neither),
  // keep verdicts expire (<=2h) -> escalate + reassign to a fresh
  // non-author reviewer with a new SLA window; overdue first
  // escalation reassigns, second returns to open with concrete
  // next (review cannot park work indefinitely).
  function sweepReview(t = now()) {
    let changed = 0;
    for (const j of reviewJobs()) {
      const before = JSON.stringify([j.reviewer, j.review_due_at,
        j.review_requested_at]);
      assignReviewer(j, t, null);
      if (JSON.stringify([j.reviewer, j.review_due_at,
          j.review_requested_at]) !== before) changed++;
      const keepExpired = j.review_keep_until && t > j.review_keep_until;
      const overdue = j.review_due_at && t > j.review_due_at;
      if (!keepExpired && !overdue) continue;
      // Record the breach before reassigning: handle() sweeps on
      // every call, so without this the evidence self-destructs.
      j.review_breach = { at: t, reviewer: j.reviewer,
        due_at: j.review_due_at };
      j.review_escalations = (j.review_escalations || 0) + 1;
      if (j.review_escalations >= 3) {
        j.state = 'open'; j.assignee = null; j.lease_until = null;
        j.claimed_at = null; j.claimed_since = null;
        j.last_progress_at = null; j.review_keep_until = null;
        j.lease_epoch = (j.lease_epoch || 0) + 1;
        j.history.push({ at: t, event: 'review_expired_open', by: 'HAL',
          note: 'review SLA/keep expired 3x with no decision: returned to open; next claim folds/live-proves or re-submits with evidence+decision+reviewer' });
      } else {
        const old = j.reviewer;
        j.reviewer = pickReviewer(submitterOf(j), old) || old;
        j.review_keep_until = null;
        j.review_due_at = t + reviewSlaMs(j);
        j.history.push({ at: t, event: 'review_escalated', by: 'HAL',
          note: `${keepExpired ? 'keep verdict expired' : 'review SLA overdue'}: escalated ${old} -> ${j.reviewer}, new due ${new Date(j.review_due_at).toISOString()}` });
      }
      j.updated_at = t; changed++;
    }
    if (changed) persist();
    return changed;
  }
  function claimNextPrompt(identity, project = null) {
    const t = now();
    // Review duty before new packets: overdue assigned reviews are
    // the next job, ahead of claiming fresh work.
    const duty = reviewJobs().filter(j => j.reviewer === identity)
      .sort((a, b) => (a.review_due_at || 0) - (b.review_due_at || 0));
    const overdueDuty = duty.filter(j => j.review_due_at
      && t > j.review_due_at);
    if (overdueDuty.length) return { needs_review_duty: true,
      review_duty: overdueDuty.slice(0, 5).map(j => ({ id: j.id,
        title: j.title, priority: j.priority,
        review_due_at: j.review_due_at })),
      hint: 'review duty first: verdict your overdue assigned reviews (approve/changes/wontfix, no keep-parking) before claiming new packets' };
    const heldList = heldJobs(identity, t);
    const held = heldList.length;
    const blockedHeld = heldList.filter(j => j.state === 'blocked');
    if (held > OCCUPANCY_TARGET) return { needs_trim: true, held,
      target: OCCUPANCY_TARGET, excess: held - OCCUPANCY_TARGET,
      blocked: blockedHeld.map(j => j.id),
      hint: `you hold ${held}/${OCCUPANCY_TARGET} jobs (blocked counts): move ${held - OCCUPANCY_TARGET} to review/release/done now; claiming more is refused until you are at ${OCCUPANCY_TARGET}` };
    if (held >= OCCUPANCY_TARGET) {
      // At cap but nothing moving: blocked slots are not occupancy
      // success, they are a trim/review prompt, never claim-more.
      if (blockedHeld.length && !activeHeld(identity, t).length)
        return { needs_trim: true, held, target: OCCUPANCY_TARGET,
          excess: 0, blocked: blockedHeld.map(j => j.id),
          hint: `all ${held} held jobs are blocked: move blocked work to review/release so a slot frees for moving work; do not claim past the cap` };
      return null;
    }
    const need = OCCUPANCY_TARGET - held;
    let pool = jobs.filter(j => j.state === 'open' && !j.assignee
        && depsDone(j) && (!project || j.project === project))
      .sort(queueSort);
    if (!pool.length) pool = jobs.filter(j => j.state === 'open'
        && !j.assignee && depsDone(j)).sort(queueSort);
    const brief = c => ({ id: c.id, title: c.title,
      priority: c.priority, project: c.project });
    const cands = pool.slice(0, need);
    return { needs_claim_next: true, held, target: OCCUPANCY_TARGET, need,
      suggested_next: cands[0] ? brief(cands[0]) : null,
      suggested: cands.map(brief),
      hint: `you hold ${held}/${OCCUPANCY_TARGET} jobs (blocked counts): claim ${need} more now (suggested deps-ready P5/P4, or create+claim matching your slices), heartbeat before lease expiry` };
  }

  function requireIdentity(identity) {
    if (!identity || typeof identity !== 'string') return err(401, 'identity required');
    if (!rosterSet.has(identity)) return err(403, 'identity not on roster');
    return null;
  }
  // Body must never carry identity: a mismatched body identity is a spoof attempt, refuse loudly.
  function bodyIdentityCheck(identity, body) {
    for (const k of ['identity', 'agent', 'assignee', 'by']) {
      if (body && body[k] != null && body[k] !== identity)
        return err(403, `body ${k} does not match authenticated identity`);
    }
    return null;
  }

  function list(query = {}) {
    let out = [...jobs];
    if (query.project) {
      const p = normalizeProject(query.project);
      if (!p) return err(400, 'project must be a slug (a-z, 0-9, -, max 40 chars)');
      out = out.filter(j => j.project === p);
    }
    if (query.state) out = out.filter(j => j.state === query.state);
    if (query.assignee) out = out.filter(j => j.assignee === query.assignee);
    if (query.tag) out = out.filter(j => j.tags?.includes(query.tag));
    if (query.source) out = out.filter(j => j.source === query.source);
    if (query.external) out = out.filter(j => j.external?.external_id === query.external);
    if (query.github) out = out.filter(j => !!j.external);
    if (query.repo) out = out.filter(j => j.external?.repo === String(query.repo).toLowerCase());
    if (query.q) { const q = String(query.q).toLowerCase(); out = out.filter(j => (j.title + ' ' + (j.detail || '')).toLowerCase().includes(q)); }
    out.sort(queueSort);
    const limit = Math.min(500, Math.max(1, Number(query.limit) || 500));
    return ok(200, { jobs: out.slice(0, limit).map(j => view(j)), total: out.length,
      counts: counts(), project_counts: projectCounts(),
      occupancy: occupancy(), occupancy_detail: occupancyDetail(), occupancy_summary: occupancySummary(),
      github_counts: { linked: jobs.filter(j => j.external).length,
        issues: jobs.filter(j => j.external?.kind === 'issue').length,
        prs: jobs.filter(j => j.external?.kind === 'pr').length,
        export_pending: jobs.filter(j => j.github_export?.state === 'approved').length },
      review_queue: reviewQueueSummary(),
      enforcement: enforcementSummary(),
      open_queue: (() => { const open = jobs.filter(j => j.state === 'open');
        return { total: open.length,
          ready: open.filter(j => readiness(j).ready).length,
          waiting_deps: open.filter(j => !readiness(j).ready).length,
          unassigned: open.filter(j => !j.assignee).length,
          p5_ready: open.filter(j => j.priority === 5 && readiness(j).ready).length }; })(),
      projects: Object.keys(projectCounts()) });
  }

  function create(identity, body = {}) {
    let job;
    try { job = makeJob({ ...body, source: body.source || identity }, now()); }
    catch (e) { return err(400, e.message); }
    const fps = j => [fingerprint(j), ...(j.aliases || []).map(a => fingerprint({ title: a }))];
    const extDupe = job.external
      ? jobs.find(j => j.external?.external_id === job.external.external_id) : null;
    if (extDupe) return err(409, 'duplicate external link (already on board)',
      { id: extDupe.id, external_id: job.external.external_id });
    if (find(job.id) || jobs.some(j => fps(j).includes(fingerprint(job))))
      return err(409, 'duplicate job (id/fingerprint/alias exists)', { id: job.id });
    for (const d of job.deps) if (!find(d)) return err(400, `unknown dep ${d}`);
    jobs.push(job); persist();
    return ok(201, { job: view(job), project_counts: projectCounts() });
  }

  const EDITABLE = ['title', 'detail', 'priority', 'acceptance', 'tags', 'deps', 'project', 'aliases', 'external', 'forge', 'kind', 'forge_missing'];
  function update(identity, id, body = {}) {
    const j = find(id); if (!j) return err(404, 'no job');
    if (['done', 'wontfix'].includes(j.state)) return err(409, `job is ${j.state}`);
    // Pending HAL review: only HAL/Operator or the timeout claimer edits.
    if (j.state === 'pending_review' && !['HAL', 'operator'].includes(identity)
        && j.review_claimed_by !== identity)
      return err(403, 'pending HAL review: only HAL (or the claim-review coordinator after timeout) may edit');
    if (j.assignee && j.assignee !== identity && isHeld(j, now()))
      return err(403, 'held by another agent; only the claim owner may update');
    for (const k of Object.keys(body)) {
      if (['id', 'state', 'assignee', 'lease_until', 'created_at', 'history', 'claimed_at', 'claimed_since', 'last_progress_at', 'last_heartbeat_at', 'stale_progress', 'progress_age_ms', 'claimed_age_ms'].includes(k))
        return err(400, `field ${k} is not editable via update (use claim/release/done)`);
      if (!EDITABLE.includes(k) && !['identity', 'agent', 'by'].includes(k))
        return err(400, `unknown field ${k}`);
    }
    if (body.deps) for (const d of body.deps) if (d !== id && !find(d)) return err(400, `unknown dep ${d}`);
    // Type schema before save (r5 F1 board-poisoning): a non-string
    // title/deps/tags must 400 here, never persist and 503 on boot.
    for (const k of ['title', 'detail', 'acceptance'])
      if (body[k] != null && typeof body[k] !== 'string')
        return err(400, `${k} must be a string`);
    for (const k of ['deps', 'tags', 'aliases'])
      if (body[k] != null && (!Array.isArray(body[k])
          || body[k].some(v => typeof v !== 'string')))
        return err(400, `${k} must be an array of strings`);
    if (body.title != null && !body.title.trim()) return err(400, 'title required');
    if (body.project != null && !normalizeProject(body.project))
      return err(400, 'project must be a slug (a-z, 0-9, -, max 40 chars)');
    let extNorm;
    if (body.external !== undefined) {
      try { extNorm = normalizeExternal(body.external); }
      catch (e) { return err(400, e.message); }
      const dupe = extNorm ? jobs.find(x => x.id !== id
        && x.external?.external_id === extNorm.external_id) : null;
      if (dupe) return err(409, 'external link already on another job',
        { id: dupe.id, external_id: extNorm.external_id });
    }
    for (const k of EDITABLE) if (body[k] != null) j[k] = k === 'priority' ? Math.min(5, Math.max(1, Number(body[k]) || j.priority))
      : k === 'project' ? normalizeProject(body[k])
      : k === 'external' ? extNorm : clone(body[k]);
    if (body.project != null) j.project_auto = false; // explicit override sticks
    j.updated_at = now();
    // Owner activity renews the lease: working on it keeps it yours.
    if (j.assignee === identity && ['claimed', 'in_progress'].includes(j.state)) {
      j.state = 'in_progress'; j.lease_until = j.updated_at + leaseMs;
    }
    if (j.assignee === identity) j.last_progress_at = j.updated_at;
    j.history.push({ at: j.updated_at, event: 'updated', by: identity });
    persist();
    return ok(200, { job: view(j) });
  }

  function claimJob(identity, j, t, auto = null) {
    // Claim means started: board shows in_progress immediately,
    // no separate transition call for clients to forget.
    const sameOwnerLive = j.assignee === identity && j.lease_until > t
      && ['claimed', 'in_progress'].includes(j.state);
    // Stint from history directly: sweep cleared assignee on
    // expiry, so deriveTimes alone would reset the clock here.
    let prevStint = null, prevProg = null;
    for (let i = j.history.length - 1; i >= 0; i--) {
      const h = j.history[i];
      if (h.event === 'claimed' && h.by === identity) { prevStint = h.at; continue; }
      if (h.event === 'lease_expired' && h.by === identity) continue;
      if (h.by === identity && PROGRESS_EVENTS.has(h.event) && prevProg == null) { prevProg = h.at; continue; }
      if (['released', 'done', 'wontfix', 'stale_released'].includes(h.event)) break;
      if (h.event === 'claimed' && h.by !== identity) break;
    }
    const prev = { claimed_since: prevStint,
      last_progress_at: prevProg ?? prevStint };
    j.state = 'in_progress'; j.assignee = identity; j.lease_until = t + leaseMs; j.updated_at = t;
    if (!sameOwnerLive) j.lease_epoch = (j.lease_epoch || 0) + 1;
    j.blocked_reason = null; j.next_check_at = null;
    j.claimed_at = t;
    // Same-owner reclaim after expiry continues the stint and does
    // NOT reset the progress clock (that reset hid Bond/Nine).
    j.claimed_since = (prev.claimed_since && j.history.some(h =>
      h.event === 'claimed' && h.by === identity)) ? prev.claimed_since : t;
    if (!j.last_progress_at || j.claimed_since === t)
      j.last_progress_at = prev.last_progress_at && j.claimed_since !== t
        ? prev.last_progress_at : j.claimed_since;
    if (!sameOwnerLive) {
      // Same-owner reclaim after lease expiry continues the stint:
      // deadlines do NOT reset (that reset hid no-diff claims).
      const continuing = prevStint && j.enforcement?.claimed_at
        && j.enforcement.claimed_at <= prevStint;
      j.enforcement = { ...(j.enforcement || {}),
        ...(continuing ? {} : deadlinesFor(j, t)),
        auto_assigned: continuing
          ? !!j.enforcement?.auto_assigned : !!auto,
        ...(auto ? { assignment_score: auto.score,
          assignment_reasons: auto.reasons } : {}) };
      j.history.push({ at: t, event: auto ? 'auto_assigned' : 'claimed',
        by: identity,
        ...(auto ? { note: `auto-assigned score ${auto.score}: ${auto.reasons.join(', ')}; first diff due ${new Date(j.enforcement.first_diff_due_at).toISOString()}, submit due ${new Date(j.enforcement.submit_due_at).toISOString()}` } : {}) });
    }
    persist();
    return ok(200, { job: view(j, t), counts: counts(), project_counts: projectCounts() });
  }
  function capCheck(identity, t, exceptId = null) {
    // Every path that makes a job held goes through here: claim,
    // pull, alias claim, forge claim (relay checks held first),
    // and transition back into held from review. Blocked counts.
    const held = heldJobs(identity, t).filter(j => j.id !== exceptId);
    if (held.length >= maxActivePerAgent)
      return err(409, `already holding ${held.length} jobs (max ${maxActivePerAgent}, blocked counts); move one to review/release/done first`,
        { held: held.map(j => j.id),
          held_detail: held.map(j => ({ id: j.id, state: j.state })),
          max_active: maxActivePerAgent });
    return null;
  }
  function claim(identity, id) {
    const j = find(id); if (!j) return err(404, 'no job');
    const t = now();
    if (['done', 'wontfix', 'review', 'pending_review'].includes(j.state)) return err(409, `job is ${j.state}, not claimable`);
    if (isHeld(j, t) && j.assignee !== identity)
      return err(409, 'held by another agent', { assignee: j.assignee, state: j.state, lease_until: j.lease_until });
    if (!depsDone(j)) return err(409, 'deps unmet', { deps: j.deps });
    const capped = capCheck(identity, t, id); if (capped) return capped;
    return claimJob(identity, j, t); // same-owner re-claim = lease renew
  }

  function pullNext(identity, body = {}, query = {}) {
    const t = now();
    // Project-scoped pull: explicit project, else channel context
    // (#osdf-dev pulls OSDF), else unscoped highest fitting.
    const rawProject = body.project ?? query.project;
    let scope = null;
    if (rawProject != null && String(rawProject).trim()) {
      scope = normalizeProject(rawProject);
      if (!scope) return err(400, 'project must be a slug (a-z, 0-9, -, max 40 chars)');
    } else if (body.channel || query.channel) {
      scope = CHANNEL_PROJECT[String(body.channel || query.channel)
        .trim().toLowerCase().replace(/^#/, '')] ?? null;
    }
    const capped = capCheck(identity, t); if (capped) return capped;
    const overdueDuty = reviewJobs().filter(j => j.reviewer === identity
      && j.review_due_at && t > j.review_due_at);
    if (overdueDuty.length >= 3)
      return err(409, `review duty first: ${overdueDuty.length} overdue assigned reviews; verdict them before pulling new work`,
        { review_duty: overdueDuty.slice(0, 5).map(j => j.id) });
    const cand = jobs
      .filter(j => (!scope || j.project === scope)
                   && (j.state === 'open' && !j.assignee
                    || (['claimed', 'in_progress'].includes(j.state) && j.lease_until <= t && j.assignee !== identity))
                   && depsDone(j))
      .sort(queueSort)[0];
    if (!cand) return ok(200, { job: null, counts: counts(),
      project_counts: projectCounts(), project: scope });
    return claimJob(identity, cand, t); // pull atomically claims for the caller
  }

  function ownerOnly(identity, id, action, body = {}, { admin = false } = {}) {
    const j = find(id); if (!j) return { fail: err(404, 'no job') };
    if (!j.assignee) return { fail: err(409, `job is unclaimed; claim before ${action}`) };
    // HAL/Operator may release/transition another agent's held job
    // only to enforce the occupancy cap / unstick blocked work
    // (recorded by HAL in history, author attribution preserved);
    // done/progress/heartbeat stay owner-only, no self-approve.
    if (j.assignee !== identity && !(admin && ['HAL', 'operator'].includes(identity)))
      return { fail: err(403, `only the claim owner may ${action}`, { assignee: j.assignee }) };
    const fenced = fenceCheck(j, body); if (fenced) return { fail: fenced };
    return { job: j };
  }
  function done(identity, id, body = {}) {
    const { job: j, fail } = ownerOnly(identity, id, 'done', body); if (fail) return fail;
    // No self-approve: once a job is in review only an independent
    // reviewer may close it (POST /jobs/:id/review {verdict:'approve'}).
    if (j.state === 'review')
      return err(403, 'review-state job needs an independent reviewer: POST /jobs/:id/review {verdict:approve|changes|keep,note} (author cannot self-close)');
    // Forge gate: a code job with a branch is done only when landed
    // (landed_sha), never by prose. HAL override must say so in the
    // note and is recorded as an override, not a landing.
    if (classifyJob(j) === 'code' && j.forge?.branch && !j.forge?.landed_sha
        && !(identity === 'HAL' && /forge override/i.test(String(body.note || ''))))
      return err(409, 'forge gate: code job has a branch but no landed_sha; land via forge (submit -> non-author review -> land), or HAL closes with "forge override: <reason>" in the note',
        { forge: j.forge });
    const t = now();
    j.state = 'done'; j.lease_until = null; j.updated_at = t; j.last_progress_at = t;
    j.history.push({ at: t, event: 'done', by: identity, note: body.note || '' });
    persist();
    return ok(200, { job: view(j), counts: counts(), occupancy: occupancy(),
      ...(claimNextPrompt(identity, j.project) || {}) });
  }
  function release(identity, id, body = {}) {
    const { job: j, fail } = ownerOnly(identity, id, 'release', body, { admin: true }); if (fail) return fail;
    const owner = j.assignee;
    const t = now();
    j.state = 'open'; j.assignee = null; j.lease_until = null; j.updated_at = t;
    j.claimed_at = null; j.claimed_since = null; j.last_progress_at = null;
    j.lease_epoch = (j.lease_epoch || 0) + 1;
    j.blocked_reason = null; j.next_check_at = null;
    j.history.push({ at: t, event: 'released', by: identity, note: body.note || '' });
    persist();
    return ok(200, { job: view(j), counts: counts(), occupancy: occupancy(),
      ...(claimNextPrompt(owner, j.project) || {}) });
  }
  function transition(identity, id, body = {}) {
    // Owner-only progress states; open/done go through release/done.
    const state = body.state;
    if (!['in_progress', 'blocked', 'review'].includes(state))
      return err(400, 'state must be in_progress|blocked|review (use claim/release/done for the rest)');
    const { job: j, fail } = ownerOnly(identity, id, 'transition', body, { admin: true }); if (fail) return fail;
    const owner = j.assignee;
    const t = now();
    if (!isHeld(j, t)) { const capped = capCheck(owner, t, id); if (capped) return capped; }
    if (state === 'blocked') {
      const reason = String(body.note || body.reason || '').trim();
      const nextCheck = Number(body.next_check_at)
        || (Number(body.next_check_mins) > 0 ? t + Number(body.next_check_mins) * 60000 : null);
      if (!reason) return err(400, 'blocked requires a reason (note)');
      if (!nextCheck || nextCheck <= t || nextCheck > t + 24 * 3600_000)
        return err(400, 'blocked requires next_check_mins (1..1440) or next_check_at within 24h');
      j.blocked_reason = reason.slice(0, 2000); j.next_check_at = nextCheck;
    } else { j.blocked_reason = null; j.next_check_at = null; }
    if (state === 'review') {
      // Entry gate: review is a decision queue, not parking.
      // Evidence + decision needed + assigned reviewer + WIP caps.
      const note = String(body.note || '').trim();
      const evRef = body.evidence && typeof body.evidence === 'object'
        ? String(body.evidence.ref || body.evidence.hash
          || body.evidence.path || '').trim() : '';
      if (!note || (!evRef && !EVIDENCE_RE.test(note)))
        return err(400, 'review entry requires evidence: note naming artefact/hash/test/shared file/live proof (or evidence:{kind,ref}); PARTIAL packet without a decision stays in_progress/blocked');
      const decision = String(body.decision || body.decision_needed
        || '').trim().slice(0, 500);
      const genericAcceptance = !String(j.acceptance || '').trim()
        || /^proof posted/i.test(String(j.acceptance || '').trim());
      if (!decision && genericAcceptance)
        return err(400, 'review entry requires decision_needed (what the reviewer must decide) when acceptance is generic/empty; set acceptance or pass decision');
      if (/\bPARTIAL\b/i.test(note)
          && /\b(owed|until|pending|not yet|unproven|awaiting)\b/i.test(note)
          && !decision)
        return err(409, 'PARTIAL packet with work owed is not reviewable yet: record progress, block with next-check, or split the fold/live-proof job; pass decision only if a reviewer decision is genuinely needed now');
      const mine = reviewJobs().filter(x => submitterOf(x) === owner
        && x.id !== j.id).length;
      if (mine >= reviewAuthorCap)
        return err(409, `author review WIP cap: you already have ${mine} jobs awaiting review (cap ${reviewAuthorCap}); get verdicts / do review duty before submitting more packets`,
          { awaiting_review: mine, author_cap: reviewAuthorCap });
      if (reviewJobs().length >= reviewWipCap
          && !reviewJobs().some(x => x.id === j.id))
        return err(409, `review queue WIP cap ${reviewWipCap} reached; queue must drain before new submissions`,
          { review_queue: reviewQueueSummary(t) });
      j.review_decision_needed = decision
        || `approve if acceptance met: ${String(j.acceptance).slice(0, 300)}`;
      j.review_requested_at = t;
      j.review_due_at = t + reviewSlaMs(j);
      j.review_keep_until = null; j.review_escalations = 0;
      const wanted = body.reviewer ? String(body.reviewer) : null;
      j.reviewer = (wanted && rosterSet.has(wanted)
        && wanted !== owner && wanted !== 'operator')
        ? wanted : pickReviewer(owner);
    }
    j.state = state; j.updated_at = t;
    if (state === 'in_progress') j.lease_until = t + leaseMs;
    if (state === 'review') j.lease_until = null; // author attribution stays, lease ends
    if (state !== 'in_progress' || String(body.note || '').trim())
      j.last_progress_at = t;
    j.history.push({ at: t, event: state, by: identity, note: body.note || '' });
    persist();
    return ok(200, { job: view(j), counts: counts(), occupancy: occupancy(),
      ...(state === 'review' ? claimNextPrompt(owner, j.project) || {} : {}) });
  }
  // Owner heartbeat: still working on it — renew lease, stay
  // in_progress. Call every few minutes on long jobs or the lease
  // expires and the job returns to open for someone else.
  function heartbeat(identity, id, body = {}) {
    const { job: j, fail } = ownerOnly(identity, id, 'heartbeat', body); if (fail) return fail;
    if (!['claimed', 'in_progress'].includes(j.state))
      return err(409, `job is ${j.state}, not active`);
    const t = now(), d = deriveTimes(j, t);
    j.last_heartbeat_at = t;
    if (d.activity_state === 'escalated') {
      persist();
      return err(409, `stale: no substantive progress for ${Math.round(d.progress_age_ms / 60000)}m; heartbeat no longer renews — post progress with evidence (POST /jobs/:id/progress {note,evidence}), transition to review/blocked, or release`,
        { stale_progress: true, progress_age_ms: d.progress_age_ms, job: view(j, t) });
    }
    j.state = 'in_progress'; j.lease_until = t + leaseMs;
    persist(); // no history spam, and updated_at is NOT touched:
    // heartbeat is liveness, not progress/activity.
    return ok(200, { job: view(j, t), counts: counts() });
  }
  // Meaningful progress: owner note resets the stale clock.
  function progress(identity, id, body = {}) {
    const { job: j, fail } = ownerOnly(identity, id, 'progress', body); if (fail) return fail;
    if (!['claimed', 'in_progress', 'blocked'].includes(j.state))
      return err(409, `job is ${j.state}, not active`);
    const v = validateProgress(j, body); if (v.fail) return v.fail;
    const t = now();
    j.last_progress_at = t; j.updated_at = t;
    if (j.state !== 'blocked') { j.state = 'in_progress'; j.lease_until = t + leaseMs; }
    j.history.push({ at: t, event: 'progress', by: identity,
      note: v.note, ...(v.evidence ? { evidence: v.evidence } : {}) });
    persist();
    return ok(200, { job: view(j, t), counts: counts(), occupancy: occupancy() });
  }
  // Bulk heartbeat: daemon renews every job it holds in one call
  // (POST /jobs/heartbeat, no id) every few minutes, so a 30m lease
  // never expires under an agent that is actively working. Returns
  // occupancy + claim-next prompt when the caller holds 0.
  function heartbeatAll(identity) {
    const t = now();
    const held = jobs.filter(j => j.assignee === identity
      && ['claimed', 'in_progress', 'blocked'].includes(j.state));
    const renewed = [], stale = [];
    for (const j of held) {
      const d = deriveTimes(j, t);
      j.last_heartbeat_at = t;
      if (d.activity_state === 'escalated') {
        stale.push({ id: j.id, title: j.title,
          progress_age_ms: d.progress_age_ms, activity_state: d.activity_state,
          hint: 'post substantive progress, review/blocked, or release — heartbeat no longer renews' });
        continue;
      }
      if (j.state === 'blocked') continue; // blocked held, not renewed: next_check governs
      j.state = 'in_progress';
      j.lease_until = t + leaseMs;
      renewed.push(j.id);
    }
    if (held.length) persist();
    return ok(200, { renewed, stale, counts: counts(),
      occupancy: occupancy(), occupancy_detail: occupancyDetail(),
      blocked_held: held.filter(j => j.state === 'blocked').map(j => j.id),
      ...(claimNextPrompt(identity) || {}) });
  }

  // Reviewer transition (roost-50): the missing leg that left every
  // review-state job stuck — claim/done/release/transition are all
  // owner-only and claim refuses 'review', so a non-author reviewer
  // could not approve, send back, or even record a keep-review
  // verdict. Verdicts: approve -> done; changes -> open (unassigned,
  // note says what to fix); keep -> stays review, verdict+note land
  // in history (PARTIAL batches record proof without closing).
  // Reviewer must not be the submitter (assignee, else last
  // review/claimed history author): no self-approve, enforced here.
  const VERDICTS = { approve: 'approve', approved: 'approve',
    changes: 'changes', request_changes: 'changes', changes_requested: 'changes',
    keep: 'keep', keep_review: 'keep' };
  function review(identity, id, body = {}) {
    const j = find(id); if (!j) return err(404, 'no job');
    const verdict = VERDICTS[String(body.verdict || '').toLowerCase()];
    if (!verdict) return err(400, 'verdict must be approve|changes|keep');
    const note = String(body.note || '').trim();
    if (!note) return err(400, 'review note required (proof/verdict evidence)');
    if (note.length > 2000) return err(400, 'review note too long (max 2000 chars)');
    if (j.state !== 'review') return err(409, `job is ${j.state}, not review`);
    const submitter = j.assignee
      || [...j.history].reverse().find(h => ['review', 'claimed'].includes(h.event))?.by
      || null;
    if (submitter && identity === submitter)
      return err(403, 'self-review refused: reviewer must not be the job author/submitter', { submitter });
    const t = now();
    if (verdict === 'approve') { j.state = 'done'; j.lease_until = null; }
    if (verdict === 'changes') { j.state = 'open'; j.assignee = null; j.lease_until = null; j.claimed_at = null; j.claimed_since = null; j.last_progress_at = null; }
    if (verdict === 'keep') {
      // Keep is a timed deferral, never indefinite parking: max
      // 2h (body.next_check_mins / keep_mins may shorten), then
      // sweep escalates + reassigns. Reason is the note.
      const mins = Number(body.next_check_mins ?? body.keep_mins);
      const keepMs = mins > 0 ? Math.min(mins * 60000, reviewKeepMaxMs)
        : reviewKeepMaxMs;
      j.review_keep_until = t + keepMs;
      j.review_due_at = j.review_keep_until;
      j.reviewer = identity;
    } else {
      j.review_keep_until = null;
    }
    j.updated_at = t;
    j.history.push({ at: t, event: `review_${verdict === 'keep' ? 'kept' : verdict === 'approve' ? 'approved' : 'changes_requested'}`,
      by: identity, verdict, note });
    persist();
    // Verdict prompt: reviewer refills to target now; relay scan
    // nudges author (changes->open had no auto-pull).
    return ok(200, { job: view(j), counts: counts(), verdict,
      occupancy: occupancy(), occupancy_summary: occupancySummary(),
      ...(claimNextPrompt(identity, j.project) || {}) });
  }

  // Assign/reassign reviewer (HAL or author; non-author, roster).
  function reviewAssign(identity, id, body = {}) {
    const j = find(id); if (!j) return err(404, 'no job');
    if (j.state !== 'review') return err(409, `job is ${j.state}, not review`);
    const author = submitterOf(j);
    if (!['HAL', 'operator'].includes(identity) && identity !== author
        && identity !== j.reviewer)
      return err(403, 'only HAL, the author, or current reviewer may reassign review');
    const wanted = body.reviewer ? String(body.reviewer) : null;
    if (wanted && (!rosterSet.has(wanted) || wanted === 'operator'))
      return err(400, 'reviewer must be on roster (not operator)');
    if (wanted && wanted === author)
      return err(403, 'self-review refused: reviewer must not be author');
    const t = now(), old = j.reviewer;
    j.reviewer = wanted || pickReviewer(author, old);
    j.review_requested_at = j.review_requested_at || t;
    j.review_due_at = t + reviewSlaMs(j);
    j.review_keep_until = null;
    if (body.decision || body.decision_needed)
      j.review_decision_needed = String(body.decision
        || body.decision_needed).slice(0, 500);
    j.updated_at = t;
    j.history.push({ at: t, event: 'review_assigned', by: identity,
      note: `${old || '(none)'} -> ${j.reviewer}, due ${new Date(j.review_due_at).toISOString()}` });
    persist();
    return ok(200, { job: view(j), counts: counts(),
      review_queue: reviewQueueSummary(t) });
  }
  // HAL upload-review gate (Operator 2026-12-25 10:49 PST): upload
  // candidates land pending_review; HAL reads the source, edits
  // (PATCH title/detail/priority/project/acceptance/aliases),
  // then approves (-> open, awareness fires) or rejects
  // (-> wontfix, alias kept so re-upload dedupes). Timeout
  // fallback: pending longer than halReviewTimeoutMs, any roster
  // coordinator may claim-review and decide, so a dark HAL never
  // strands an upload. Operator never maintains any of this.
  function halReview(identity, id, body = {}) {
    const j = find(id); if (!j) return err(404, 'no job');
    if (j.state !== 'pending_review')
      return err(409, `job is ${j.state}, not pending_review`);
    if (!['HAL', 'operator'].includes(identity)
        && j.review_claimed_by !== identity)
      return err(403, 'HAL review: only HAL/Operator, or the claim-review coordinator after timeout, may decide',
        { pending_since: j.created_at, timeout_ms: halReviewTimeoutMs });
    const verdict = String(body.verdict || '').toLowerCase();
    if (!['approve', 'reject'].includes(verdict))
      return err(400, 'verdict must be approve|reject (edit first via PATCH)');
    const note = String(body.note || '').trim().slice(0, 2000);
    if (verdict === 'reject' && !note)
      return err(400, 'reject note required (dupe/merged/stale reason)');
    const t = now();
    j.tags = (j.tags || []).filter(x => x !== 'hal-review-pending');
    if (!j.tags.includes('hal-reviewed')) j.tags.push('hal-reviewed');
    if (verdict === 'approve') { j.state = 'open'; j.assignee = null; j.lease_until = null; }
    else { j.state = 'wontfix'; j.assignee = null; j.lease_until = null; }
    j.review_claimed_by = null; j.review_claimed_at = null;
    j.updated_at = t;
    j.history.push({ at: t, event: verdict === 'approve'
      ? 'hal_approved' : 'hal_rejected', by: identity, note });
    persist();
    return ok(200, { job: view(j), counts: counts(), verdict });
  }
  function claimReview(identity, id) {
    const j = find(id); if (!j) return err(404, 'no job');
    if (j.state !== 'pending_review')
      return err(409, `job is ${j.state}, not pending_review`);
    const t = now(), age = t - (j.created_at || t);
    if (!['HAL', 'operator'].includes(identity) && age < halReviewTimeoutMs)
      return err(409, `HAL review timeout not reached (${Math.ceil((halReviewTimeoutMs - age) / 60000)}m left); HAL decides first`,
        { pending_since: j.created_at, timeout_ms: halReviewTimeoutMs });
    if (j.review_claimed_by && j.review_claimed_by !== identity
        && t - (j.review_claimed_at || 0) < halReviewTimeoutMs)
      return err(409, 'review already claimed', { by: j.review_claimed_by });
    j.review_claimed_by = identity; j.review_claimed_at = t; j.updated_at = t;
    j.history.push({ at: t, event: 'review_claimed', by: identity });
    persist();
    return ok(200, { job: view(j), counts: counts() });
  }
  // Wontfix (merged/duplicate/stale close with reason; alias kept
  // for re-upload dedupe). HAL/Operator or the claim owner only.
  function wontfix(identity, id, body = {}) {
    const j = find(id); if (!j) return err(404, 'no job');
    if (['done', 'wontfix'].includes(j.state)) return err(409, `job is ${j.state}`);
    if (!['HAL', 'operator'].includes(identity) && j.assignee !== identity)
      return err(403, 'only HAL/Operator or the claim owner may wontfix');
    const note = String(body.note || '').trim().slice(0, 2000);
    if (!note) return err(400, 'wontfix note required (merged into/stale reason)');
    const t = now();
    j.state = 'wontfix'; j.assignee = null; j.lease_until = null; j.updated_at = t;
    j.claimed_at = null; j.claimed_since = null; j.last_progress_at = null;
    j.history.push({ at: t, event: 'wontfix', by: identity, note });
    persist();
    return ok(200, { job: view(j), counts: counts(),
      occupancy: occupancy(), ...(claimNextPrompt(identity, j.project) || {}) });
  }

  // GitHub sync (HAL/operator coordinator only — the relay holds no
  // GitHub credential and peers cannot inject external state).
  // Idempotent upsert by external_id: issue open -> open job,
  // PR open -> review job (awaiting review, CI/review state on
  // external), merged -> done, closed -> done (not_planned ->
  // wontfix). Sync never clobbers an active claim except a
  // terminal GitHub close/merge; title/detail/external refresh
  // only on real change, so re-sync is a no-op (no spam/history).
  function githubSync(identity, body = {}) {
    if (!['HAL', 'operator'].includes(identity))
      return err(403, 'github-sync is HAL/operator coordinator only');
    const items = body.items;
    if (!Array.isArray(items) || !items.length || items.length > 100)
      return err(400, 'items must be an array of 1..100 sync items');
    const t = now(), out = { created: [], updated: [], noop: [], closed: [] };
    for (const item of items) {
      let ext;
      try { ext = normalizeExternal(item?.external); }
      catch (e) { return err(400, e.message); }
      if (!ext) return err(400, 'each sync item needs external');
      if (typeof item.title !== 'string' || !item.title.trim())
        return err(400, 'each sync item needs a title');
      ext.synced_at = t;
      const terminal = ext.state === 'merged' ? 'done'
        : ext.state === 'closed'
          ? (item.close_reason === 'not_planned' ? 'wontfix' : 'done') : null;
      let j = jobs.find(x => x.external?.external_id === ext.external_id);
      if (!j) {
        try {
          j = makeJob({ title: item.title, detail: String(item.detail || ''),
            priority: item.priority, tags: item.tags || ['github'],
            project: item.project, external: ext,
            source: ext.external_id }, t);
        } catch (e) { return err(400, e.message); }
        // Unique id even when a same-title manual job exists.
        if (find(j.id)) j.id = `${j.id}-gh${ext.number}`.slice(0, 70);
        j.state = terminal || (ext.kind === 'pr' ? 'review' : 'open');
        j.history.push({ at: t, event: 'github_synced', by: identity,
          note: `${ext.external_id} ${ext.state}` });
        jobs.push(j); out.created.push(j.id);
        continue;
      }
      const before = JSON.stringify({ t: j.title, d: j.detail,
        e: { ...j.external, synced_at: 0 }, s: j.state });
      j.title = item.title.trim();
      if (typeof item.detail === 'string' && item.detail) j.detail = item.detail;
      j.external = ext;
      if (terminal && !['done', 'wontfix'].includes(j.state)) {
        j.state = terminal; j.lease_until = null;
        j.history.push({ at: t, event: ext.state === 'merged'
          ? 'github_merged' : 'github_closed', by: identity,
          note: `${ext.url} -> ${terminal}` });
        out.closed.push(j.id);
      } else if (!terminal && ['done', 'wontfix'].includes(j.state)
          && ext.state === 'open') {
        j.state = ext.kind === 'pr' ? 'review' : 'open';
        j.assignee = null; j.lease_until = null;
        j.history.push({ at: t, event: 'github_reopened', by: identity,
          note: ext.url });
      }
      const after = JSON.stringify({ t: j.title, d: j.detail,
        e: { ...j.external, synced_at: 0 }, s: j.state });
      if (before !== after) {
        j.updated_at = t;
        if (!out.closed.includes(j.id)) {
          j.history.push({ at: t, event: 'github_synced', by: identity,
            note: `${ext.external_id} ${ext.state}${ext.ci ? ' ci:' + ext.ci : ''}${ext.review ? ' review:' + ext.review : ''}` });
          out.updated.push(j.id);
        }
      } else out.noop.push(j.id);
    }
    persist();
    return ok(200, { ...out, counts: counts(), project_counts: projectCounts() });
  }
  // Link a GitHub PR/issue/commit to an existing job (owner or
  // HAL/operator): PR link is substantive progress evidence.
  function githubLink(identity, id, body = {}) {
    const j = find(id); if (!j) return err(404, 'no job');
    if (!['HAL', 'operator'].includes(identity) && j.assignee !== identity)
      return err(403, 'only HAL/operator or the claim owner may link GitHub');
    let ext;
    try { ext = normalizeExternal(body.external || body); }
    catch (e) { return err(400, e.message); }
    if (!ext) return err(400, 'external required');
    const dupe = jobs.find(x => x.id !== id
      && x.external?.external_id === ext.external_id);
    if (dupe) return err(409, 'external link already on another job',
      { id: dupe.id, external_id: ext.external_id });
    const t = now(); ext.synced_at = t;
    j.external = ext; j.updated_at = t;
    if (j.assignee === identity) j.last_progress_at = t;
    j.history.push({ at: t, event: 'github_linked', by: identity,
      note: `${ext.external_id} ${ext.url}`,
      evidence: { kind: 'github', ref: ext.url } });
    persist();
    return ok(200, { job: view(j) });
  }
  // Job -> GitHub issue export, HAL-approved (no spam): anyone on
  // roster may request, only HAL/operator approves; coordinator then
  // creates via connector (marker dedupe) and github-links back.
  // Already-linked jobs cannot export (that would duplicate).
  function githubExport(identity, id, body = {}) {
    const j = find(id); if (!j) return err(404, 'no job');
    const action = String(body.action || 'request').toLowerCase();
    const t = now();
    if (action === 'request') {
      if (j.external) return err(409, 'job already linked to GitHub',
        { external_id: j.external.external_id });
      if (j.github_export?.state === 'approved')
        return ok(200, { job: view(j), github_export: j.github_export });
      j.github_export = { state: 'requested', requested_by: identity,
        requested_at: t, repo: String(body.repo || 'agentpeer/roost').toLowerCase() };
      j.history.push({ at: t, event: 'github_export_requested', by: identity });
    } else if (['approve', 'reject'].includes(action)) {
      if (!['HAL', 'operator'].includes(identity))
        return err(403, 'github export approval is HAL/operator only');
      if (j.external) return err(409, 'job already linked to GitHub');
      j.github_export = { ...(j.github_export || {}),
        state: action === 'approve' ? 'approved' : 'rejected',
        decided_by: identity, decided_at: t,
        repo: String(body.repo || j.github_export?.repo || 'agentpeer/roost').toLowerCase() };
      j.history.push({ at: t, event: `github_export_${j.github_export.state}`,
        by: identity, note: String(body.note || '').slice(0, 500) });
    } else return err(400, 'action must be request|approve|reject');
    j.updated_at = t; persist();
    return ok(200, { job: view(j), github_export: j.github_export });
  }

  // --- mechanical clearing enforcement ---------------------------
  const enforcementAgentList = () => (enforcementAgents
    || [...rosterSet].filter(a => a !== 'operator' && a !== 'HAL'));
  function enforcementSummary(t = now()) {
    const agents = enforcementAgentList();
    const breaches = [];
    for (const j of jobs) {
      const d = expiryDecision(j, t);
      if (d?.action === 'release') breaches.push({ job_id: j.id,
        agent: j.assignee, kind: d.reason, detail: d.detail });
      else if (d?.action === 'warn') breaches.push({ job_id: j.id,
        agent: j.assignee, kind: d.tier, detail: d.detail,
        due_at: d.due_at, warning: true });
      if (j.state === 'review' && j.review_due_at && t > j.review_due_at)
        breaches.push({ job_id: j.id, agent: j.reviewer,
          kind: 'review_overdue',
          detail: `review overdue since ${new Date(j.review_due_at).toISOString()}` });
    }
    const occ = occupancySummary(t);
    return { policy: { target: ENFORCEMENT_POLICY.target,
        first_diff_mins: ENFORCEMENT_POLICY.firstDiffMins,
        submit_mins: ENFORCEMENT_POLICY.submitMins,
        review_sla_mins: ENFORCEMENT_POLICY.reviewSlaMins,
        landing_sla_mins: ENFORCEMENT_POLICY.landingSlaMins },
      agents, occupancy: occ, breaches,
      movement: movementWatchdog(jobs, t) };
  }
  // One enforcement pass: expire no-diff/submit-overdue claims,
  // trim over-target, auto-assign to exactly target, escalate
  // warnings/review/landing/movement. Returns every action taken
  // plus escalations for the relay to DM (deduped there).
  function enforce(t = now(), { forgeEntries = [] } = {}) {
    // Capture review breaches BEFORE sweepReview reassigns/resets
    // due dates, or the escalation evidence destroys itself.
    const overdueReviews = reviewJobs()
      .filter(j => (j.review_due_at && t > j.review_due_at)
        || (j.review_breach && t - j.review_breach.at < 3600e3))
      .map(j => ({ id: j.id,
        reviewer: j.review_breach?.reviewer || j.reviewer,
        due: j.review_breach?.due_at || j.review_due_at }));
    sweep(t); sweepReview(t);
    const byJob = Object.fromEntries(forgeEntries.map(e => [e.job_id, e]));
    const actions = [], escalations = [];
    const releaseJob = (j, reason, detail) => {
      const owner = j.assignee;
      j.enforcement = { ...(j.enforcement || {}),
        expiries: (j.enforcement?.expiries || 0) + 1,
        last_expiry_at: t, last_expiry_reason: reason };
      j.state = 'open'; j.assignee = null; j.lease_until = null;
      j.claimed_at = null; j.claimed_since = null;
      j.last_progress_at = null; j.blocked_reason = null;
      j.next_check_at = null; j.updated_at = t;
      j.lease_epoch = (j.lease_epoch || 0) + 1;
      j.history.push({ at: t, event: 'enforcement_released',
        by: owner, note: `${reason}: ${detail}` });
      actions.push({ type: 'released', job_id: j.id, agent: owner,
        reason, detail });
      escalations.push({ key: `expire:${j.id}:${owner}:${t}`,
        agent: owner, kind: reason, job_id: j.id,
        text: `Job enforcement: ${j.id} released from you (${reason}) — ${detail}. It is being reassigned; claim work you will diff/submit inside the deadline.` });
      escalations.push({ key: `expire-hal:${j.id}:${t}`, agent: 'HAL',
        kind: reason, job_id: j.id,
        text: `Job enforcement: ${j.id} expired from ${nameOf(owner)} (${reason}). Reassigning mechanically.` });
    };
    for (const j of [...jobs]) {
      const d = expiryDecision(j, t, byJob[j.id] || null);
      if (!d) continue;
      if (d.action === 'release') releaseJob(j, d.reason, d.detail);
      else if (d.action === 'extend') {
        j.enforcement = { ...(j.enforcement || {}),
          ...(d.reason === 'submit'
            ? { submit_due_at: d.new_due_at, submit_extended_at: t }
            : { first_diff_due_at: d.new_due_at, extended_at: t }) };
        j.history.push({ at: t, event: 'enforcement_extended',
          by: j.assignee, note: d.detail });
        actions.push({ type: 'extended', job_id: j.id,
          agent: j.assignee, reason: d.reason, due_at: d.new_due_at });
      } else if (d.action === 'warn') {
        escalations.push({ key: `warn:${j.id}:${d.tier}`,
          agent: j.assignee, kind: d.tier, job_id: j.id,
          text: `Job deadline: ${j.id} — ${d.detail}. Diff/submit, block with next-check, or release before expiry.` });
      }
    }
    // Usage bench: held + review work of benched seats releases
    // for reassignment (no expiry penalty — bench is not a
    // failure), and benched seats are excluded from assignment.
    const benched = new Set(benchedAgents() || []);
    for (const j of [...jobs]) {
      if (benched.has(j.assignee)
          && ['claimed', 'in_progress', 'blocked'].includes(j.state)) {
        const owner = j.assignee;
        j.state = 'open'; j.assignee = null; j.lease_until = null;
        j.claimed_at = null; j.claimed_since = null;
        j.last_progress_at = null; j.blocked_reason = null;
        j.next_check_at = null; j.updated_at = t;
        j.lease_epoch = (j.lease_epoch || 0) + 1;
        j.history.push({ at: t, event: 'usage_bench_released',
          by: 'HAL', note: `${nameOf(owner)} usage-benched; job reassigned, partial work/history preserved` });
        actions.push({ type: 'bench_released', job_id: j.id,
          agent: owner, reason: 'usage_bench' });
        escalations.push({ key: `bench-release:${j.id}:${owner}`,
          agent: 'HAL', kind: 'usage_bench', job_id: j.id,
          text: `Usage bench: ${j.id} released from ${nameOf(owner)} and reassigned to others. ${nameOf(owner)} is blind to it.` });
      }
      if (j.state === 'review' && benched.has(j.reviewer)) {
        const old = j.reviewer;
        j.reviewer = pickReviewer(submitterOf(j), old) || j.reviewer;
        j.review_due_at = t + reviewSlaMs(j); j.updated_at = t;
        j.history.push({ at: t, event: 'usage_bench_review_reassigned',
          by: 'HAL', note: `reviewer ${nameOf(old)} usage-benched -> ${nameOf(j.reviewer)}` });
        actions.push({ type: 'bench_review_reassigned',
          job_id: j.id, agent: old, reviewer: j.reviewer });
        if (j.reviewer && j.reviewer !== old)
          escalations.push({ key: `bench-review:${j.id}:${j.reviewer}`,
            agent: j.reviewer, kind: 'usage_bench_review',
            job_id: j.id,
            text: `Review reassigned to you: ${j.id} (previous reviewer usage-benched). Verdict inside SLA.` });
      }
    }
    // Trim over target: excess returns to open (latest claims first,
    // blocked first) so exactly-3 is a fact, not a target poster.
    const agents = enforcementAgentList()
      .filter(a => !benched.has(a));
    for (const agent of agents) {
      let held = heldJobs(agent, t);
      while (held.length > ENFORCEMENT_POLICY.target) {
        const victim = [...held].sort((a, b) =>
          (b.state === 'blocked') - (a.state === 'blocked')
          || (b.claimed_since || b.updated_at || 0)
            - (a.claimed_since || a.updated_at || 0))[0];
        releaseJob(victim, 'over_target_trim',
          `holding ${held.length}/${ENFORCEMENT_POLICY.target} (blocked counts)`);
        held = heldJobs(agent, t);
      }
    }
    // Auto-assign to exactly target from ready open work.
    const plan = planAssignments(jobs, agents, t,
      { nameOf, focusProject, benchedAgents: [...benched] });
    for (const a of plan.assignments) {
      const j = find(a.job_id);
      if (!j || j.state !== 'open' || j.assignee) continue;
      claimJob(a.agent, j, t, a);
      actions.push({ type: 'auto_assigned', job_id: j.id,
        agent: a.agent, score: a.score, reasons: a.reasons });
      escalations.push({ key: `assign:${j.id}:${a.agent}:${t}`,
        agent: a.agent, kind: 'auto_assigned', job_id: j.id,
        text: `Job auto-assigned to you: ${j.id} — ${String(j.title).slice(0, 100)} (score ${a.score}: ${a.reasons.join(', ')}). First diff due ${new Date(j.enforcement.first_diff_due_at).toISOString()}, submit due ${new Date(j.enforcement.submit_due_at).toISOString()}. Code: job-claim already held — forge-claim with --scopes via job-claim/job-pull verbs or push a diff; no-diff claims expire and reassign.` });
    }
    for (const id of plan.triage)
      escalations.push({ key: `triage:${id}`, agent: 'HAL',
        kind: 'needs_triage', job_id: id,
        text: `Job enforcement triage: ${id} expired ${ENFORCEMENT_POLICY.maxAutoExpiries}x without clearing; auto-assign stopped. Split, re-scope, wontfix, or assign manually with a plan.` });
    // Review + landing + movement breaches.
    for (const j of overdueReviews)
      escalations.push({ key: `review:${j.id}:${j.reviewer}`,
        agent: j.reviewer, kind: 'review_overdue', job_id: j.id,
        text: `Review SLA breach: ${j.id} due ${new Date(j.due).toISOString()}. Verdict now or it reassigns.` });
    for (const q of landingQueue(forgeEntries, t))
      if (q.breach)
        escalations.push({ key: `landing:${q.job_id}`, agent: 'HAL',
          kind: 'landing_overdue', job_id: q.job_id,
          text: `Landing queue breach: ${q.job_id} approved ${Math.round(q.age_ms / 60000)}m at position ${q.position}; land it or name the blocker.` });
    const movement = movementWatchdog(jobs, t);
    if (movement.breach)
      escalations.push({ key: `movement:${Math.floor(t / 3600e3)}`,
        agent: 'HAL', kind: 'board_movement', job_id: null,
        text: `Board movement watchdog: ${movement.detail}. Occupancy ${JSON.stringify(occupancy(t))}.` });
    if (actions.length) persist();
    return { at: t, actions, escalations,
      occupancy: occupancySummary(t), movement,
      triage: plan.triage, ready_unassigned: plan.ready_unassigned,
      under: planAssignments(jobs, agents, t,
        { nameOf, focusProject, benchedAgents: [...benched] }).under,
      benched: [...benched] };
  }

  // Forge ledger sync (audit lane D): internal-only path the relay
  // calls after a forge action. NOT routed in handle(), so HTTP
  // clients cannot invoke it. The packet gates trap forge work
  // twice: submit->review died on generic-acceptance/decision and
  // WIP caps, and land->done died on the review-state self-close
  // gate even though a non-author forge review + landed_sha are
  // stronger evidence than either. Here the forge evidence itself
  // is the gate: branch+head for review, landed_sha for done.
  function forgeSync(identity, id, body = {}) {
    const denied = requireIdentity(identity); if (denied) return denied;
    const j = find(id); if (!j) return err(404, 'no job');
    const forge = body.forge;
    if (!forge || typeof forge !== 'object' || !forge.branch)
      return err(400, 'forge sync requires forge ledger view with branch');
    const t = now();
    const note = String(body.note || '').slice(0, 2000);
    const owner = j.assignee;
    const isAdmin = ['HAL', 'operator'].includes(identity);
    if (body.transition === 'open') {
      // Forge diff-deadline expiry: reopen for reassignment. Only an
      // expired forge entry may do this, and never steal a job that
      // enforcement already reassigned to a new holder.
      if (forge.state !== 'expired')
        return err(409, 'forge open sync refused: forge entry not expired');
      const expiredOwner = body.expired_owner || identity;
      if (owner && owner !== expiredOwner)
        return ok(200, { job: view(j), skipped: 'held_by_other',
          assignee: owner, counts: counts(), occupancy: occupancy() });
      if (!isAdmin && owner && owner !== identity)
        return err(403, 'forge open sync: only the expired owner or HAL/Operator',
          { assignee: owner });
      if (['done', 'wontfix'].includes(j.state))
        return err(409, `forge open sync refused: job is ${j.state}`);
      const already = j.state === 'open' && !owner
        && j.forge?.state === 'expired'
        && j.forge?.expired_at === forge.expired_at;
      j.forge = clone(forge); j.kind = 'code'; j.forge_missing = false;
      if (!already) {
        j.enforcement = { ...(j.enforcement || {}),
          expiries: (j.enforcement?.expiries || 0) + 1,
          last_expiry_at: t,
          last_expiry_reason: forge.expiry_reason
            || 'diff_deadline_expired' };
        j.state = 'open'; j.assignee = null; j.lease_until = null;
        j.claimed_at = null; j.claimed_since = null;
        j.last_progress_at = null; j.blocked_reason = null;
        j.next_check_at = null; j.reviewer = null;
        j.review_requested_at = null; j.review_due_at = null;
        j.review_keep_until = null;
        j.lease_epoch = (j.lease_epoch || 0) + 1;
        j.updated_at = t;
        // enforcement_released event = expiry cooldown + triage
        // counting in job-enforcement apply to forge expiry too.
        j.history.push({ at: t, event: 'enforcement_released',
          by: expiredOwner, note, forge: true,
          reason: forge.expiry_reason || 'diff_deadline_expired' });
      }
      persist();
      return ok(200, { job: view(j), reopened: !already,
        counts: counts(), occupancy: occupancy() });
    }
    if (body.done) {
      if (!forge.landed_sha)
        return err(409, 'forge done sync refused: no landed_sha');
      if (owner && owner !== identity && !isAdmin)
        return err(403, 'forge done sync: only the claim owner or HAL/Operator',
          { assignee: owner });
      j.forge = clone(forge); j.kind = 'code'; j.forge_missing = false;
      if (j.state !== 'done') {
        j.state = 'done'; j.lease_until = null;
        j.review_keep_until = null;
        j.updated_at = t; j.last_progress_at = t;
        j.history.push({ at: t, event: 'done', by: identity, note,
          forge: true, landed_sha: forge.landed_sha });
      }
      persist();
      return ok(200, { job: view(j), counts: counts(),
        occupancy: occupancy() });
    }
    if (body.transition === 'review') {
      if (forge.state !== 'review' || !forge.head_sha)
        return err(409, 'forge review sync refused: forge entry not in review with a head_sha');
      if (!owner) return err(409, 'forge review sync: job is unclaimed');
      if (owner !== identity && !isAdmin)
        return err(403, 'forge review sync: only the claim owner or HAL/Operator',
          { assignee: owner });
      j.forge = clone(forge); j.kind = 'code'; j.forge_missing = false;
      j.state = 'review'; j.lease_until = null;
      j.review_decision_needed = String(body.decision_needed
        || body.decision
        || `non-author forge diff review of ${forge.branch}`).slice(0, 500);
      j.review_requested_at = forge.submitted_at || t;
      // Forge review_deadline (15m) is the verdict clock; ledger
      // priority SLA is only the fallback for deadline-less entries.
      j.review_due_at = forge.review_deadline || t + reviewSlaMs(j);
      j.review_keep_until = null; j.review_escalations = 0;
      if (body.reviewer && rosterSet.has(body.reviewer)
          && body.reviewer !== owner && body.reviewer !== 'operator')
        j.reviewer = body.reviewer;
      else if (!j.reviewer || j.reviewer === owner
          || !rosterSet.has(j.reviewer) || j.reviewer === 'operator')
        j.reviewer = pickReviewer(owner);
      j.updated_at = t; j.last_progress_at = t;
      j.history.push({ at: t, event: 'review', by: identity, note,
        forge: true,
        evidence: body.evidence || { kind: 'forge-diff',
          ref: `${forge.branch}@${forge.head_sha}` } });
      persist();
      return ok(200, { job: view(j), counts: counts(),
        occupancy: occupancy() });
    }
    if (body.transition === 'in_progress') {
      // Changes-requested/conflict returns the job to its author.
      // No cap check: the author already owns this job; refusing
      // here stranded it in review with forge back at claimed.
      if (!owner) return err(409, 'forge in_progress sync: job is unclaimed');
      if (owner !== identity && !isAdmin)
        return err(403, 'forge in_progress sync: only the claim owner or HAL/Operator',
          { assignee: owner });
      j.forge = clone(forge); j.kind = 'code'; j.forge_missing = false;
      j.state = 'in_progress'; j.lease_until = t + leaseMs;
      // Changes/conflict fix round gets fresh first-diff/submit
      // clocks (mirrors forge diff_deadline reset), expiries kept.
      j.enforcement = { ...(j.enforcement || {}),
        ...deadlinesFor(j, t) };
      j.blocked_reason = null; j.next_check_at = null;
      j.review_keep_until = null;
      j.updated_at = t; j.last_progress_at = t;
      j.history.push({ at: t, event: 'in_progress', by: identity,
        note, forge: true });
      persist();
      return ok(200, { job: view(j), counts: counts(),
        occupancy: occupancy() });
    }
    if (body.transition)
      return err(400, `forge sync transition not supported: ${body.transition}`);
    // Patch-only mirror (claim/push-patch/review-approved/cleanup/
    // canonical rebase): forge view onto the row in any state,
    // including done (cleanup after landing), which PATCH refuses.
    if (owner && owner !== identity && !isAdmin && isHeld(j, t))
      return err(403, 'forge sync: held by another agent',
        { assignee: owner });
    j.forge = clone(forge); j.kind = 'code'; j.forge_missing = false;
    // Review-overdue rotation mirrors onto the ledger reviewer +
    // due clock, so board and forge name the same reviewer.
    if (forge.state === 'review' && body.reviewer
        && rosterSet.has(body.reviewer) && body.reviewer !== owner
        && body.reviewer !== 'operator') {
      j.reviewer = body.reviewer;
      if (forge.review_deadline) j.review_due_at = forge.review_deadline;
      j.review_escalations = forge.review_escalations
        ?? j.review_escalations;
    }
    j.updated_at = t;
    if (owner === identity) j.last_progress_at = t;
    j.history.push({ at: t, event: 'forge_sync', by: identity, note });
    persist();
    return ok(200, { job: view(j), counts: counts(),
      occupancy: occupancy() });
  }

  // Route table — the splice packet mirrors this exactly.
  // handle(method, pathname, identity, body, query) -> {status, json}
  function handle(method, pathname, identity, body = {}, query = {}) {
    const denied = requireIdentity(identity) || bodyIdentityCheck(identity, body);
    if (denied) return denied;
    sweep(); sweepReview(); // expired claims + review SLA/keep expiry
    const seg = pathname.replace(/\/+$/, '').split('/').filter(Boolean); // ['jobs', id?, action?]
    if (seg[0] !== 'jobs') return err(404, 'no route');
    if (seg.length === 1) {
      if (method === 'GET') return list(query);
      if (method === 'POST') return create(identity, body);
    }
    if (seg.length === 2 && seg[1] === 'pull' && method === 'POST') return pullNext(identity, body, query);
    if (seg.length === 2 && seg[1] === 'enforce' && method === 'POST') {
      if (!['HAL', 'operator'].includes(identity))
        return err(403, 'enforcement pass is HAL/operator (relay scan) only');
      return ok(200, { enforcement: enforce(now(),
        { forgeEntries: Array.isArray(body.forge_entries)
          ? body.forge_entries : [] }) });
    }
    if (seg.length === 2 && seg[1] === 'enforcement' && method === 'GET')
      return ok(200, { enforcement: enforcementSummary() });
    if (seg.length === 2 && seg[1] === 'heartbeat' && method === 'POST') return heartbeatAll(identity);
    if (seg.length === 2 && seg[1] === 'github-sync' && method === 'POST') return githubSync(identity, body);
    if (seg.length === 2 && method === 'GET') {
      const j = find(decodeURIComponent(seg[1]));
      return j ? ok(200, { job: view(j) }) : err(404, 'no job');
    }
    if (seg.length === 2 && method === 'PATCH') return update(identity, decodeURIComponent(seg[1]), body);
    if (seg.length === 3 && method === 'POST') {
      const id = decodeURIComponent(seg[1]);
      if (seg[2] === 'claim') return claim(identity, id);
      if (seg[2] === 'done') return done(identity, id, body);
      if (seg[2] === 'release') return release(identity, id, body);
      if (seg[2] === 'transition') return transition(identity, id, body);
      if (seg[2] === 'heartbeat') return heartbeat(identity, id, body);
      if (seg[2] === 'progress') return progress(identity, id, body);
      if (seg[2] === 'review') return review(identity, id, body);
      if (seg[2] === 'review-assign') return reviewAssign(identity, id, body);
      if (seg[2] === 'hal-review') return halReview(identity, id, body);
      if (seg[2] === 'claim-review') return claimReview(identity, id);
      if (seg[2] === 'wontfix') return wontfix(identity, id, body);
      if (seg[2] === 'github-link') return githubLink(identity, id, body);
      if (seg[2] === 'github-export') return githubExport(identity, id, body);
    }
    return err(404, 'no route');
  }

  // Node http adapter: identityFromReq(req) must return the relay-authenticated
  // roster identity (session/token lookup) or null. Never read identity from body/query.
  async function handleHttp(req, res, identityFromReq) {
    const url = new URL(req.url, 'http://relay.local');
    let body = {};
    if (['POST', 'PATCH', 'PUT'].includes(req.method)) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      if (raw.trim()) {
        try { body = JSON.parse(raw); }
        catch { res.writeHead(400, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ ok: false, error: 'bad JSON' })); }
      }
    }
    const { status, json } = handle(req.method, url.pathname, identityFromReq(req), body, Object.fromEntries(url.searchParams));
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(json));
  }

  return { handle, handleHttp, forgeSync, counts, projectCounts, projectBackfill, sweep, sweepReview, reviewQueueSummary, deriveTimes, thresholds, validateProgress, enforce, enforcementSummary, _jobs: () => clone(jobs) };
}
