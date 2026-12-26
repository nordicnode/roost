// Mechanical job-clearing enforcement (Operator 2026-12-25 16:26-16:27 PST:
// "we really, really need to start clearing all of the jobs" /
// "That needs to be mechanically and sophisticatedly enforced").
//
// The board had every ingredient except consequences: occupancy was a
// prompt, ready jobs sat 5-17h, forge branches were claimed with no
// files submitted, review SLA was hours, and nothing noticed an hour
// with zero board movement. This module is the pure policy brain;
// jobs-api executes it (auto-assign / expire / trim / escalate) and
// the relay scan runs it every minute and DMs escalations.
//
// Policy shape, deliberately not one blunt timer:
//  - exactly TARGET held per peer, filled by scored auto-assignment
//    (priority, age, affinity, expertise, load, scope conflicts,
//    recent-expiry cooldown) — never by hoping someone pulls;
//  - two deadlines per held job: first-diff (code must show a diff,
//    non-code must show substantive progress) and submit (review /
//    done / blocked-with-next-check). Warnings at 50%/80%, expiry at
//    the deadline, one evidence-based extension, then release +
//    immediate reassignment to a different agent;
//  - review SLA in minutes-to-2h by priority, reassigned on breach;
//  - landing queue ordered + aged: approved work older than the
//    landing SLA is a breach naming the queue head;
//  - board-movement watchdog: an hour with ready work and no
//    done/review/landed movement is a named breach, not silence.
import { classifyJob } from './forge-jobs-convergence.mjs';

export const ENFORCEMENT_POLICY = Object.freeze({
  target: 3,
  // Minutes from claim to first diff (code) / substantive progress.
  firstDiffMins: { 5: 30, 4: 45, 3: 60, 2: 90, 1: 120 },
  // Minutes from claim to submit (review) or done/blocked-next-check.
  submitMins: { 5: 120, 4: 180, 3: 240, 2: 360, 1: 480 },
  // Minutes a reviewer may hold a verdict, by priority.
  reviewSlaMins: { 5: 30, 4: 60, 3: 120, 2: 240, 1: 480 },
  landingSlaMins: 15,
  blockedGraceMins: 30,
  movementWindowMins: 60,
  warnFractions: [0.5, 0.8],
  // A job that keeps expiring is a triage problem, not a hot potato:
  // after this many enforcement expiries it stops auto-assigning and
  // escalates to HAL for split/wontfix/re-scope.
  maxAutoExpiries: 3,
  cooldownMins: 120, // same agent does not get a job they just lost
});

const pri = j => Math.min(5, Math.max(1, Number(j?.priority) || 3));
export const firstDiffMs = j =>
  ENFORCEMENT_POLICY.firstDiffMins[pri(j)] * 60_000;
export const submitMs = j =>
  ENFORCEMENT_POLICY.submitMins[pri(j)] * 60_000;
export const reviewSlaMs = j =>
  ENFORCEMENT_POLICY.reviewSlaMins[pri(j)] * 60_000;

export function deadlinesFor(job, claimedAt) {
  return {
    claimed_at: claimedAt,
    first_diff_due_at: claimedAt + firstDiffMs(job),
    submit_due_at: claimedAt + submitMs(job),
  };
}

// Has this held job shown a diff / substantive progress since claim?
// Forge truth wins (files + head moved off base); ledger progress
// evidence counts for non-code and as a one-time extension signal.
export function hasDiff(job, forgeEntry = null) {
  const f = forgeEntry || job?.forge || null;
  if (f?.branch) {
    if (Array.isArray(f.files) && f.files.length) return true;
    if (f.head_sha && f.base_sha && f.head_sha !== f.base_sha) return true;
    if (f.landed_sha) return true;
    return false;
  }
  return false;
}
export function lastProgressAt(job) {
  const evs = (job?.history || []).filter(h =>
    ['progress', 'updated', 'blocked', 'review'].includes(h.event)
    && h.by === job.assignee);
  return evs.length ? Math.max(...evs.map(h => h.at)) : null;
}

// Expiry decision for one held job. Returns null (fine), a warning
// tier, an extension, or release with reason. Blocked with a future
// next-check pauses both clocks; blocked past next-check + grace
// releases. One extension only, earned by recent progress evidence.
export function expiryDecision(job, t, forgeEntry = null) {
  if (!['claimed', 'in_progress', 'blocked'].includes(job.state)
      || !job.assignee) return null;
  const enf = job.enforcement || {};
  const claimedAt = enf.claimed_at || job.claimed_since
    || job.claimed_at || job.updated_at || t;
  const firstDue = enf.first_diff_due_at || claimedAt + firstDiffMs(job);
  const submitDue = enf.submit_due_at || claimedAt + submitMs(job);
  if (job.state === 'blocked') {
    const check = Number(job.next_check_at) || null;
    if (check && t <= check) return null;
    if (check && t > check + ENFORCEMENT_POLICY.blockedGraceMins * 60_000)
      return { action: 'release', reason: 'blocked_overdue',
        detail: `blocked past next-check + ${ENFORCEMENT_POLICY.blockedGraceMins}m grace with no update` };
    if (check) return { action: 'warn', tier: 'blocked_overdue',
      due_at: check, detail: 'blocked next-check passed' };
    return { action: 'release', reason: 'blocked_no_next_check',
      detail: 'blocked without a next-check time' };
  }
  const kind = classifyJob(job);
  const diff = hasDiff(job, forgeEntry);
  const progAt = lastProgressAt(job);
  const showedWork = kind === 'code' ? diff
    : (progAt != null && progAt > claimedAt);
  if (!showedWork && t >= firstDue) {
    // Recent substantive progress earns exactly one 50% extension;
    // prose alone never earns a second.
    const recent = progAt != null && t - progAt <= firstDiffMs(job) / 2;
    if (recent && !enf.extended_at)
      return { action: 'extend', reason: 'first_diff',
        new_due_at: t + Math.round(firstDiffMs(job) / 2),
        detail: 'recent progress evidence: one first-diff extension' };
    return { action: 'release',
      reason: kind === 'code' ? 'no_diff' : 'no_progress',
      detail: kind === 'code'
        ? `no forge diff ${Math.round((t - claimedAt) / 60000)}m after claim (due ${Math.round(firstDiffMs(job) / 60000)}m): claim without files submitted is a reservation, not work`
        : `no substantive progress ${Math.round((t - claimedAt) / 60000)}m after claim` };
  }
  if (t >= submitDue) {
    if (diff && !enf.submit_extended_at)
      return { action: 'extend', reason: 'submit',
        new_due_at: t + Math.round(submitMs(job) / 2),
        detail: 'diff exists: one submit extension, then submit or release' };
    return { action: 'release', reason: 'submit_overdue',
      detail: `not submitted ${Math.round((t - claimedAt) / 60000)}m after claim (due ${Math.round(submitMs(job) / 60000)}m)` };
  }
  // Warning tiers so expiry never arrives unannounced.
  const due = !showedWork ? firstDue : submitDue;
  const span = due - claimedAt;
  if (span > 0) {
    const frac = (t - claimedAt) / span;
    for (const w of [...ENFORCEMENT_POLICY.warnFractions].reverse())
      if (frac >= w) return { action: 'warn',
        tier: `${!showedWork ? 'first_diff' : 'submit'}_${Math.round(w * 100)}`,
        due_at: due,
        detail: `${!showedWork ? 'first diff' : 'submit'} due in ${Math.max(0, Math.round((due - t) / 60000))}m` };
  }
  return null;
}

const tokens = s => new Set(String(s || '').toLowerCase()
  .split(/[^a-z0-9]+/).filter(w => w.length > 3));

// Scored assignment: which agent should get this job, and why.
// Deterministic (ties break by agent id) so runs are auditable.
export function assignmentScore(job, agent, ctx = {}) {
  const { t = Date.now(), held = [], reviewLoad = 0,
    doneJobs = [], nameOf = a => a, focusProject = 'roost' } = ctx;
  const reasons = [];
  let score = pri(job) * 100;
  reasons.push(`P${pri(job)}`);
  const ageH = Math.min(72, Math.max(0, (t - (job.created_at || t)) / 3600e3));
  score += Math.round(Math.log1p(ageH) * 12);
  if (ageH >= 5) reasons.push(`aged ${Math.round(ageH)}h`);
  if (job.project === focusProject) { score += 25; reasons.push('focus project'); }
  const name = String(nameOf(agent) || '').toLowerCase();
  const text = `${job.title || ''} ${job.detail || ''}`.toLowerCase();
  if (name && new RegExp(`\\b${name}\\b`).test(text)) {
    score += 60; reasons.push(`named lane (${nameOf(agent)})`);
  }
  if (job.suggested_assignee === agent) { score += 30; reasons.push('board suggestion'); }
  // Expertise: token overlap with jobs this agent actually finished.
  const jt = tokens(text);
  let overlap = 0;
  for (const d of doneJobs) {
    const dt = tokens(`${d.title || ''} ${d.detail || ''}`);
    for (const w of jt) if (dt.has(w)) overlap++;
  }
  if (overlap) { score += Math.min(40, overlap * 4); reasons.push(`expertise overlap ${overlap}`); }
  // Load shape: blocked-heavy and review-heavy agents get less new work.
  const blocked = held.filter(j => j.state === 'blocked').length;
  score -= blocked * 35; if (blocked) reasons.push(`${blocked} blocked held`);
  score -= reviewLoad * 20; if (reviewLoad) reasons.push(`${reviewLoad} reviews owed`);
  score -= held.length * 15;
  // Scope conflicts: two held code jobs editing the same tree collide.
  const myScopes = held.flatMap(j => j.forge?.scopes || []);
  const jobScopes = job.forge?.scopes || job.scopes || [];
  const clash = jobScopes.some(s => myScopes.some(m =>
    s === m || s.startsWith(m.replace(/\*\*$/, '')) || m.startsWith(s.replace(/\*\*$/, ''))));
  if (clash) { score -= 50; reasons.push('scope conflict with held work'); }
  // Cooldown: an agent who just lost this job to expiry does not
  // immediately get it back; someone else takes the next attempt.
  const lost = [...(job.history || [])].reverse().find(h =>
    h.event === 'enforcement_released' && h.by === agent);
  if (lost && t - lost.at < ENFORCEMENT_POLICY.cooldownMins * 60_000) {
    score -= 1000; reasons.push('expiry cooldown'); return { score, reasons, cooldown: true };
  }
  return { score, reasons };
}

// Plan auto-assignments to bring every agent to exactly target.
// Pure: caller executes claims. Jobs needing HAL triage (repeated
// expiries) and unready jobs are excluded and reported.
export function planAssignments(jobs, agentsIn, t, opts = {}) {
  let agents = agentsIn;
  const target = opts.target ?? ENFORCEMENT_POLICY.target;
  const heldBy = new Map(agents.map(a => [a, []]));
  for (const j of jobs)
    if (j.assignee && heldBy.has(j.assignee)
        && ['claimed', 'in_progress', 'blocked'].includes(j.state))
      heldBy.get(j.assignee).push(j);
  const reviewLoad = a => jobs.filter(j =>
    j.state === 'review' && j.reviewer === a).length;
  const doneBy = a => jobs.filter(j => j.state === 'done'
    && (j.history || []).some(h => h.event === 'claimed' && h.by === a));
  const depsDone = j => (j.deps || []).every(d =>
    jobs.find(x => x.id === d)?.state === 'done');
  const triage = [], pool = [];
  for (const j of jobs) {
    if (j.state !== 'open' || j.assignee || !depsDone(j)) continue;
    if ((j.enforcement?.expiries || 0) >= ENFORCEMENT_POLICY.maxAutoExpiries)
      triage.push(j.id);
    else pool.push(j);
  }
  const assignments = [];
  // Usage-benched seats get NO assignments (blind, reassigned).
  const benched = new Set(opts.benchedAgents || []);
  agents = agents.filter(a => !benched.has(a));
  // Round-robin by need so one agent never eats the whole queue:
  // each pass gives every under-target agent its best remaining job.
  let progress = true;
  while (progress) {
    progress = false;
    const under = agents
      .filter(a => heldBy.get(a).length < target)
      .sort((a, b) => heldBy.get(a).length - heldBy.get(b).length
        || String(a).localeCompare(String(b)));
    for (const agent of under) {
      if (!pool.length) break;
      let best = null;
      for (const j of pool) {
        const s = assignmentScore(j, agent, { t,
          held: heldBy.get(agent), reviewLoad: reviewLoad(agent),
          doneJobs: doneBy(agent), nameOf: opts.nameOf,
          focusProject: opts.focusProject });
        if (!best || s.score > best.score
            || (s.score === best.score
              && String(j.id).localeCompare(String(best.job.id)) < 0))
          best = { job: j, ...s };
      }
      if (!best || best.cooldown) continue; // cooldown is exclusion, not a discount
      pool.splice(pool.indexOf(best.job), 1);
      heldBy.get(agent).push(best.job);
      assignments.push({ job_id: best.job.id, agent,
        score: best.score, reasons: best.reasons });
      progress = true;
    }
  }
  const occupancy = Object.fromEntries(agents.map(a =>
    [a, heldBy.get(a).length]));
  return { assignments, triage, occupancy,
    under: agents.filter(a => occupancy[a] < target)
      .map(a => ({ agent: a, held: occupancy[a],
        need: target - occupancy[a] })),
    ready_unassigned: pool.length };
}

// Landing queue: approved entries ordered oldest-first, aged past
// the landing SLA = breach. One-at-a-time merge stays forge's job;
// this names who is stuck at the head and for how long.
export function landingQueue(entries = [], t) {
  const approved = entries
    .filter(e => ['approved', 'queued'].includes(e.state))
    .sort((a, b) => (a.updated_at || a.created_at || 0)
      - (b.updated_at || b.created_at || 0));
  return approved.map((e, i) => {
    const since = e.updated_at || e.created_at || t;
    const ageMs = Math.max(0, t - since);
    return { job_id: e.job_id, agent: e.agent, position: i + 1,
      age_ms: ageMs,
      breach: ageMs > ENFORCEMENT_POLICY.landingSlaMins * 60_000 };
  });
}

// Board movement from history events: did anything actually clear?
export function movementWatchdog(jobs, t, opts = {}) {
  const windowMs = (opts.windowMins
    ?? ENFORCEMENT_POLICY.movementWindowMins) * 60_000;
  const since = t - windowMs;
  const counts = { done: 0, review_submitted: 0, landed: 0,
    progress: 0, claimed: 0, released: 0 };
  for (const j of jobs) for (const h of j.history || []) {
    if (h.at < since) continue;
    if (h.event === 'done' || h.event === 'review_approved') counts.done++;
    else if (h.event === 'review') counts.review_submitted++;
    else if (h.event === 'landed') counts.landed++;
    else if (h.event === 'progress') counts.progress++;
    else if (h.event === 'claimed' || h.event === 'auto_assigned') counts.claimed++;
    else if (h.event === 'released' || h.event === 'enforcement_released'
      || h.event === 'stale_released') counts.released++;
  }
  const byState = {};
  for (const j of jobs) byState[j.state] = (byState[j.state] || 0) + 1;
  const ready = jobs.filter(j => j.state === 'open' && !j.assignee
    && (j.deps || []).every(d =>
      jobs.find(x => x.id === d)?.state === 'done')).length;
  const cleared = counts.done + counts.review_submitted + counts.landed;
  const breach = ready > 0 && cleared === 0
    && (byState.in_progress || 0) + (byState.claimed || 0) > 0;
  return { window_mins: windowMs / 60000, counts, cleared, ready,
    by_state: byState, breach,
    detail: breach
      ? `no done/review/landed movement in ${windowMs / 60000}m with ${ready} ready jobs open`
      : `${cleared} clearing events in ${windowMs / 60000}m` };
}
