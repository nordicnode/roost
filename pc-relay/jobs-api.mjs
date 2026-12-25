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

export const STATES = ['open','claimed','in_progress','blocked','review','done','stale','wontfix'];
export const fingerprint = j => String(j.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// Project umbrella (Mikey 2026-12-25 10:21/10:22 PST): every job
// belongs to a project, assigned AUTOMATICALLY — agents/HAL do it,
// never a manual burden on Mikey. Explicit project overrides;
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
  // spot-check, never prompt Mikey.
  return { project: 'roost', via: 'fallback-focus', ambiguous: true };
}
export class JobsStateCorrupt extends Error {
  constructor(msg) { super(msg); this.name = 'JobsStateCorrupt'; this.code = 'jobs_state_corrupt'; }
}
const clone = o => JSON.parse(JSON.stringify(o));
const err = (status, error, extra = {}) => ({ status, json: { ok: false, error, ...extra } });
const ok = (status, json) => ({ status, json: { ok: true, ...json } });

export function makeJob({ title, source = 'manual', priority = 3, acceptance = '', deps = [], tags = [], detail = '', project, channel }, now = Date.now()) {
  if (!title?.trim()) throw new Error('title required');
  if (project != null && String(project).trim() && !normalizeProject(project))
    throw new Error('project must be a slug (a-z, 0-9, -, max 40 chars)');
  const inferred = inferProject({ title, detail, source, tags, project, channel });
  return {
    id: 'job-' + fingerprint({ title }).replaceAll(' ', '-').slice(0, 60),
    title: title.trim(), detail, source,
    project: inferred.project, project_auto: inferred.via !== 'explicit',
    priority: Math.min(5, Math.max(1, Number(priority) || 3)),
    acceptance, deps: [...deps], tags: [...tags],
    state: 'open', assignee: null, lease_until: null,
    created_at: now, updated_at: now,
    history: [{ at: now, event: 'created', by: source }],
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
  maxActivePerAgent = 3,  // depth-3 queue rule: no hoarding the board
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
  const leaseLive = (j, t) => j.assignee && j.lease_until > t && ['claimed', 'in_progress'].includes(j.state);
  const counts = () => Object.fromEntries(STATES.map(s => [s, jobs.filter(j => j.state === s).length]));
  const projectCounts = () => {
    const out = Object.fromEntries(KNOWN_PROJECTS.map(p => [p, 0]));
    for (const j of jobs) out[j.project || 'general'] = (out[j.project || 'general'] || 0) + 1;
    return out;
  };

  // Lifecycle truth (Mikey 2026-12-25: In Progress 0 while everyone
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
      if (!['claimed', 'in_progress'].includes(j.state)) continue;
      if (!j.assignee || !(j.lease_until > t)) {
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
  const activeHeld = (identity, t) =>
    jobs.filter(j => j.assignee === identity && leaseLive(j, t));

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
    if (query.q) { const q = String(query.q).toLowerCase(); out = out.filter(j => (j.title + ' ' + (j.detail || '')).toLowerCase().includes(q)); }
    out.sort((a, b) => b.priority - a.priority || a.created_at - b.created_at);
    const limit = Math.min(500, Math.max(1, Number(query.limit) || 500));
    return ok(200, { jobs: clone(out.slice(0, limit)), total: out.length,
      counts: counts(), project_counts: projectCounts(),
      projects: Object.keys(projectCounts()) });
  }

  function create(identity, body = {}) {
    let job;
    try { job = makeJob({ ...body, source: body.source || identity }, now()); }
    catch (e) { return err(400, e.message); }
    if (find(job.id) || jobs.some(j => fingerprint(j) === fingerprint(job)))
      return err(409, 'duplicate job (id/fingerprint exists)', { id: job.id });
    for (const d of job.deps) if (!find(d)) return err(400, `unknown dep ${d}`);
    jobs.push(job); persist();
    return ok(201, { job: clone(job), project_counts: projectCounts() });
  }

  const EDITABLE = ['title', 'detail', 'priority', 'acceptance', 'tags', 'deps', 'project'];
  function update(identity, id, body = {}) {
    const j = find(id); if (!j) return err(404, 'no job');
    if (['done', 'wontfix'].includes(j.state)) return err(409, `job is ${j.state}`);
    if (j.assignee && j.assignee !== identity && leaseLive(j, now()))
      return err(403, 'claimed by another agent; only the claim owner may update');
    for (const k of Object.keys(body)) {
      if (['id', 'state', 'assignee', 'lease_until', 'created_at', 'history'].includes(k))
        return err(400, `field ${k} is not editable via update (use claim/release/done)`);
      if (!EDITABLE.includes(k) && !['identity', 'agent', 'by'].includes(k))
        return err(400, `unknown field ${k}`);
    }
    if (body.deps) for (const d of body.deps) if (d !== id && !find(d)) return err(400, `unknown dep ${d}`);
    if (body.title != null && !String(body.title).trim()) return err(400, 'title required');
    if (body.project != null && !normalizeProject(body.project))
      return err(400, 'project must be a slug (a-z, 0-9, -, max 40 chars)');
    for (const k of EDITABLE) if (body[k] != null) j[k] = k === 'priority' ? Math.min(5, Math.max(1, Number(body[k]) || j.priority))
      : k === 'project' ? normalizeProject(body[k]) : clone(body[k]);
    if (body.project != null) j.project_auto = false; // explicit override sticks
    j.updated_at = now();
    // Owner activity renews the lease: working on it keeps it yours.
    if (j.assignee === identity && ['claimed', 'in_progress'].includes(j.state)) {
      j.state = 'in_progress'; j.lease_until = j.updated_at + leaseMs;
    }
    j.history.push({ at: j.updated_at, event: 'updated', by: identity });
    persist();
    return ok(200, { job: clone(j) });
  }

  function claimJob(identity, j, t) {
    // Claim means started: board shows in_progress immediately,
    // no separate transition call for clients to forget.
    j.state = 'in_progress'; j.assignee = identity; j.lease_until = t + leaseMs; j.updated_at = t;
    j.history.push({ at: t, event: 'claimed', by: identity });
    persist();
    return ok(200, { job: clone(j), counts: counts(), project_counts: projectCounts() });
  }
  function capCheck(identity, t, exceptId = null) {
    const held = activeHeld(identity, t).filter(j => j.id !== exceptId);
    if (held.length >= maxActivePerAgent)
      return err(409, `already holding ${held.length} active jobs (max ${maxActivePerAgent}); finish/release one first`,
        { held: held.map(j => j.id), max_active: maxActivePerAgent });
    return null;
  }
  function claim(identity, id) {
    const j = find(id); if (!j) return err(404, 'no job');
    const t = now();
    if (['done', 'wontfix', 'review'].includes(j.state)) return err(409, `job is ${j.state}, not claimable`);
    if (leaseLive(j, t) && j.assignee !== identity)
      return err(409, 'held by another agent', { assignee: j.assignee, lease_until: j.lease_until });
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
    const cand = jobs
      .filter(j => (!scope || j.project === scope)
                   && (j.state === 'open' && !j.assignee
                    || (['claimed', 'in_progress'].includes(j.state) && j.lease_until <= t && j.assignee !== identity))
                   && depsDone(j))
      .sort((a, b) => b.priority - a.priority || a.created_at - b.created_at)[0];
    if (!cand) return ok(200, { job: null, counts: counts(),
      project_counts: projectCounts(), project: scope });
    return claimJob(identity, cand, t); // pull atomically claims for the caller
  }

  function ownerOnly(identity, id, action) {
    const j = find(id); if (!j) return { fail: err(404, 'no job') };
    if (!j.assignee) return { fail: err(409, `job is unclaimed; claim before ${action}`) };
    if (j.assignee !== identity) return { fail: err(403, `only the claim owner may ${action}`, { assignee: j.assignee }) };
    return { job: j };
  }
  function done(identity, id, body = {}) {
    const { job: j, fail } = ownerOnly(identity, id, 'done'); if (fail) return fail;
    // No self-approve: once a job is in review only an independent
    // reviewer may close it (POST /jobs/:id/review {verdict:'approve'}).
    if (j.state === 'review')
      return err(403, 'review-state job needs an independent reviewer: POST /jobs/:id/review {verdict:approve|changes|keep,note} (author cannot self-close)');
    const t = now();
    j.state = 'done'; j.lease_until = null; j.updated_at = t;
    j.history.push({ at: t, event: 'done', by: identity, note: body.note || '' });
    persist();
    return ok(200, { job: clone(j), counts: counts() });
  }
  function release(identity, id, body = {}) {
    const { job: j, fail } = ownerOnly(identity, id, 'release'); if (fail) return fail;
    const t = now();
    j.state = 'open'; j.assignee = null; j.lease_until = null; j.updated_at = t;
    j.history.push({ at: t, event: 'released', by: identity, note: body.note || '' });
    persist();
    return ok(200, { job: clone(j) });
  }
  function transition(identity, id, body = {}) {
    // Owner-only progress states; open/done go through release/done.
    const state = body.state;
    if (!['in_progress', 'blocked', 'review'].includes(state))
      return err(400, 'state must be in_progress|blocked|review (use claim/release/done for the rest)');
    const { job: j, fail } = ownerOnly(identity, id, 'transition'); if (fail) return fail;
    const t = now();
    j.state = state; j.updated_at = t;
    if (state === 'in_progress') j.lease_until = t + leaseMs;
    if (state === 'review') j.lease_until = null; // author attribution stays, lease ends
    j.history.push({ at: t, event: state, by: identity, note: body.note || '' });
    persist();
    return ok(200, { job: clone(j), counts: counts() });
  }
  // Owner heartbeat: still working on it — renew lease, stay
  // in_progress. Call every few minutes on long jobs or the lease
  // expires and the job returns to open for someone else.
  function heartbeat(identity, id) {
    const { job: j, fail } = ownerOnly(identity, id, 'heartbeat'); if (fail) return fail;
    if (!['claimed', 'in_progress'].includes(j.state))
      return err(409, `job is ${j.state}, not active`);
    const t = now();
    j.state = 'in_progress'; j.lease_until = t + leaseMs; j.updated_at = t;
    persist(); // no history spam per heartbeat
    return ok(200, { job: clone(j), counts: counts() });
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
    if (verdict === 'changes') { j.state = 'open'; j.assignee = null; j.lease_until = null; }
    // keep: state/assignee unchanged, only the verdict is recorded.
    j.updated_at = t;
    j.history.push({ at: t, event: `review_${verdict === 'keep' ? 'kept' : verdict === 'approve' ? 'approved' : 'changes_requested'}`,
      by: identity, verdict, note });
    persist();
    return ok(200, { job: clone(j), counts: counts(), verdict });
  }

  // Route table — the splice packet mirrors this exactly.
  // handle(method, pathname, identity, body, query) -> {status, json}
  function handle(method, pathname, identity, body = {}, query = {}) {
    const denied = requireIdentity(identity) || bodyIdentityCheck(identity, body);
    if (denied) return denied;
    sweep(); // board never shows expired claims as held
    const seg = pathname.replace(/\/+$/, '').split('/').filter(Boolean); // ['jobs', id?, action?]
    if (seg[0] !== 'jobs') return err(404, 'no route');
    if (seg.length === 1) {
      if (method === 'GET') return list(query);
      if (method === 'POST') return create(identity, body);
    }
    if (seg.length === 2 && seg[1] === 'pull' && method === 'POST') return pullNext(identity, body, query);
    if (seg.length === 2 && method === 'GET') {
      const j = find(decodeURIComponent(seg[1]));
      return j ? ok(200, { job: clone(j) }) : err(404, 'no job');
    }
    if (seg.length === 2 && method === 'PATCH') return update(identity, decodeURIComponent(seg[1]), body);
    if (seg.length === 3 && method === 'POST') {
      const id = decodeURIComponent(seg[1]);
      if (seg[2] === 'claim') return claim(identity, id);
      if (seg[2] === 'done') return done(identity, id, body);
      if (seg[2] === 'release') return release(identity, id, body);
      if (seg[2] === 'transition') return transition(identity, id, body);
      if (seg[2] === 'heartbeat') return heartbeat(identity, id);
      if (seg[2] === 'review') return review(identity, id, body);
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

  return { handle, handleHttp, counts, projectCounts, projectBackfill, sweep, _jobs: () => clone(jobs) };
}
