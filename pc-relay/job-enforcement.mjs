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
import { isMetaJob, BUSYWORK_POLICY } from './busywork-guard.mjs';
import { jobCircle } from './flow-guard.mjs';
export { isMetaJob };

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
  // F10: auto-assign only to a seat that is warm or was seen
  // strictly inside this window; otherwise the job stays open.
  presenceWindowMs: 5 * 60_000,
});

// Work spine v0 (R6 lane J): explicit kind is authoritative when
// set at create/triage — no title regex for new jobs. Legacy jobs
// (kind null, or the old 'non-code' marker) keep the classifyJob
// heuristic until triaged. Only 'code' needs a forge diff/landing;
// every other explicit kind clears on substantive progress/evidence.
export const JOB_KINDS = Object.freeze(['code', 'doc', 'research',
  'decision', 'ops', 'proof', 'help', 'task']);
export const explicitKind = job =>
  JOB_KINDS.includes(job?.kind) ? job.kind : null;
export function isCodeJob(job = {}) {
  const kind = explicitKind(job);
  if (kind) return kind === 'code';
  if (job.kind === 'non-code') return false;
  return classifyJob(job) === 'code';
}
// Binding {agent, reason, until}: enforcement assigns a bound job
// only to its bound agent, unless the binding expired (until <= t)
// or the bound agent is usage-benched / custom-client blind — then
// anyone may take it and the caller logs the override. Bound agent
// merely at target, offline (F10 presence), or outside the
// enforcement pool (HAL/operator) is NOT an override: the job waits
// for its bound agent.
export function bindingState(job, t = Date.now(), benched = new Set(),
    blind = new Set()) {
  const b = job?.binding;
  if (!b || typeof b.agent !== 'string' || !b.agent) return null;
  const until = Number(b.until) || null;
  const expired = until != null && t >= until;
  const isBenched = benched.has(b.agent);
  const isBlind = blind.has(b.agent);
  return { agent: b.agent, reason: b.reason || '', until,
    expired, benched: isBenched, blind: isBlind,
    active: !expired && !isBenched && !isBlind,
    override_reason: expired ? 'binding_expired'
      : isBenched ? 'binding_benched'
      : isBlind ? 'binding_blind' : null };
}

// F10 presence eligibility: warm, or seen strictly <5m ago.
// Accepts the relay presenceView shape ({warm:{state}, last_seen_at,
// custom_client, bench:{benched}}), a raw presence row ({at,
// warm_info}), or a bare boolean. Blindness (usage bench / custom
// client) outranks warmth: a blind seat gets no assignments even
// if it heartbeat a second ago. No presence at all (never sent a
// heartbeat — the seed/research jobs case) is ineligible.
export function presenceEligibility(presence, t = Date.now(),
    windowMs = ENFORCEMENT_POLICY.presenceWindowMs) {
  if (presence === true) return { eligible: true, reason: 'present' };
  if (!presence || typeof presence !== 'object')
    return { eligible: false, reason: 'no_presence' };
  if (presence.custom_client === true || presence.customClient === true
      || presence.blind === true || presence.custom_blind === true)
    return { eligible: false, reason: 'custom_client_blind' };
  if (presence.benched === true || presence.bench?.benched === true)
    return { eligible: false, reason: 'usage_benched' };
  if (presence.warm === true || presence.warm?.state === 'warm'
      || presence.warm_state === 'warm' || presence.state === 'warm')
    return { eligible: true, reason: 'warm' };
  const seen = [presence.last_seen_at, presence.lastSeenAt,
    presence.seen_at, presence.last_poll_at, presence.at,
    presence.ts, presence.warm_info?.refreshed_at]
    .map(Number).filter(v => Number.isFinite(v) && v > 0);
  if (!seen.length) return { eligible: false, reason: 'no_presence' };
  const lastSeenAt = Math.max(...seen);
  const ageMs = t - lastSeenAt;
  return ageMs < windowMs
    ? { eligible: true, reason: 'seen_recently',
        last_seen_at: lastSeenAt, age_ms: Math.max(0, ageMs) }
    : { eligible: false, reason: 'stale_presence',
        last_seen_at: lastSeenAt, age_ms: ageMs };
}

const pri = j => Math.min(5, Math.max(1, Number(j?.priority) || 3));
export const firstDiffMs = j =>
  ENFORCEMENT_POLICY.firstDiffMins[pri(j)] * 60_000;
export const submitMs = j =>
  ENFORCEMENT_POLICY.submitMins[pri(j)] * 60_000;
// Escalated review windows SHRINK, never reset full (28h job,
// Operator 2026-12-26: Ten submitted in 4m, review then waited the
// full P3 120m SLA, breached, and escalation handed the next
// reviewer another full 120m — review could park 3 windows =
// 6h before returning open). Each escalation halves the window
// (floor 15m): P3 parks at most 120+60+30m total.
export const reviewSlaMs = j => {
  const base = ENFORCEMENT_POLICY.reviewSlaMins[pri(j)] * 60_000;
  const esc = Math.max(0, Number(j?.review_escalations) || 0);
  return Math.max(15 * 60_000, Math.round(base / 2 ** esc));
};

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
  const kind = isCodeJob(job) ? 'code' : 'non-code';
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
  // Open-age starvation promotion (28h job, Operator 2026-12-26):
  // age used to add log1p(ageH)*12, capped ~+51 at 72h, while
  // one priority level is 100 — a P3 job could NEVER overtake
  // fresh P4/P5 work, so in a P5-inflated queue it starved
  // indefinitely (spot-check job: open 26h, done in 4m once
  // finally assigned). Age now escalates past priority: ~+107
  // at 12h (beats one level), ~+239 at 24h (beats two), cap
  // +400. Meta stays buried by its -400; code-first still holds
  // for fresh work. Oldest real work clears first, mechanically.
  const ageH = Math.min(72, Math.max(0, (t - (job.created_at || t)) / 3600e3));
  score += ageH <= 4 ? Math.round(Math.log1p(ageH) * 12)
    : Math.min(400, 19 + Math.round((ageH - 4) * 11));
  if (ageH >= 12)
    reasons.push(`aged ${Math.round(ageH)}h: starvation promotion`);
  else if (ageH >= 5) reasons.push(`aged ${Math.round(ageH)}h`);
  if (job.project === focusProject) { score += 25; reasons.push('focus project'); }
  const name = String(nameOf(agent) || '').toLowerCase();
  const text = `${job.title || ''} ${job.detail || ''}`.toLowerCase();
  if (name && new RegExp(`\\b${name}\\b`).test(text)) {
    score += 60; reasons.push(`named lane (${nameOf(agent)})`);
  }
  if (job.suggested_assignee === agent) { score += 30; reasons.push('board suggestion'); }
  // Bench queue first-diff priority (R6 wave5): work a usage bench
  // released, and code work with no diff yet, jumps the assignment
  // queue so a benched owner's half-started job gets a new owner
  // (and a first diff) before fresh lower-risk work.
  if ((job.history || []).some(h => h.event === 'usage_bench_released')) {
    score += 180; reasons.push('bench-released: reassignment priority');
  }
  if (isCodeJob(job) && !hasDiff(job)) {
    score += 120; reasons.push('first-diff priority: code, no diff yet');
  }
  // Busywork guard (Operator 2026-12-26): real code first, meta last.
  // A P3 code job must outrank any meta job regardless of inflated
  // meta priority; meta only fills a seat when no real work waits.
  if (isCodeJob(job)) { score += 150; reasons.push('real code first'); }
  if (isMetaJob(job)) { score -= 400; reasons.push('meta/busywork last'); }
  // Binding: bound-to-me outranks ordinary queue score so the bound
  // agent's slots fill with their bound work first; bound-to-other
  // is excluded in planAssignments, never merely discounted here.
  const bound = bindingState(job, t, new Set(ctx.benchedAgents || []),
    new Set(ctx.blindAgents || []));
  if (bound?.active && bound.agent === agent) {
    score += 500; reasons.push(`bound to you (${bound.reason || 'binding'})`);
  } else if (bound && !bound.active && bound.agent !== agent) {
    reasons.push(`${bound.override_reason}: bound agent ${bound.agent} unavailable`);
  }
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
  // Cooldown: an agent who just lost OR voluntarily released this
  // job does not immediately get it back; someone else takes the
  // next attempt. Voluntary release was missing here, so releasing
  // a duplicate re-auto-assigned it straight back to the releaser
  // (Muse, 2026-12-26) and the only escape was parking it blocked.
  // Manual claim is unaffected — this gates auto-assign only.
  const lost = [...(job.history || [])].reverse().find(h =>
    ['enforcement_released', 'released', 'stale_released',
      'lease_expired'].includes(h.event) && h.by === agent);
  if (lost && t - lost.at < ENFORCEMENT_POLICY.cooldownMins * 60_000) {
    score -= 1000; reasons.push('expiry cooldown'); return { score, reasons, cooldown: true };
  }
  return { score, reasons };
}

// Plan auto-assignments to bring every eligible agent to exactly
// target. Pure: caller executes claims. Jobs needing HAL triage
// (repeated expiries) and unready jobs are excluded and reported.
//
// F10 presence: opts.presence (Map | {agent: presenceView} |
// Set/array of present agent ids | [{agent, ...presence}]) and/or
// opts.warmAgents gate assignment to warm / seen-<5m seats only;
// everyone else gets nothing new and the job stays open (named in
// ineligible_agents, never in `under`, so nudges do not pester
// offline seats). Usage-benched (opts.benchedAgents) and
// custom-client-blind (opts.blindAgents / customBlindAgents, or
// custom_client on the presence row) seats are likewise excluded,
// and a job bound to a blind/benched seat re-enters the pool with
// a logged override, while a job bound to a merely-offline seat
// waits (bound_not_present). Exactly-target still holds for every
// eligible seat. When no presence is supplied at all the filter
// cannot run: legacy behaviour is kept so unwired callers do not
// stall the board, and the plan says presence_filter:
// 'not_supplied' — the relay/jobs-api wiring must pass presence
// for F10 to bite in production.
export function planAssignments(jobs, agentsIn, t, opts = {}) {
  let agents = agentsIn;
  const target = opts.target ?? ENFORCEMENT_POLICY.target;
  const heldBy = new Map(agents.map(a => [a, []]));
  for (const j of jobs) {
    if (j.assignee && heldBy.has(j.assignee)
        && ['claimed', 'in_progress', 'blocked'].includes(j.state))
      heldBy.get(j.assignee).push(j);
    // Review duty is a held lane (Lark, 2026-12-26: auto-assign
    // landed a 4th job while 3 lanes were held, one of them a
    // review). The author awaiting verdict does NOT count (refill
    // after review), the reviewer does — exactly-3 means 3 lanes
    // of work, not 3 held plus unlimited review duty on top.
    if (j.state === 'review' && j.reviewer && heldBy.has(j.reviewer)
        && j.reviewer !== j.assignee
        && !heldBy.get(j.reviewer).some(x => x.id === j.id))
      heldBy.get(j.reviewer).push(j);
  }
  const reviewLoad = a => jobs.filter(j =>
    j.state === 'review' && j.reviewer === a).length;
  const doneBy = a => jobs.filter(j => j.state === 'done'
    && (j.history || []).some(h => h.event === 'claimed' && h.by === a));
  const depsDone = j => (j.deps || []).every(d =>
    jobs.find(x => x.id === d)?.state === 'done');
  const triage = [], pool = [], autoAssignHeld = [];
  for (const j of jobs) {
    if (j.state !== 'open' || j.assignee || !depsDone(j)) continue;
    // Auto-assign hold (forge-gate claim rollback): the job was
    // just returned open/unassigned by a refused claim; staffing
    // it mechanically in the same breath would make the 409's
    // open/unassigned outcome false and hand it to a seat that
    // never asked. Held jobs stay claimable by hand; only
    // auto-assign waits out the hold. (Epoch-17 review: this half
    // pairs with jobs-api setting auto_assign_hold_until; the
    // shared copy had regressed to pre-hold bytes, so canonical
    // publish repairs shared back to this reviewed version.)
    if (Number(j.auto_assign_hold_until) > t) {
      autoAssignHeld.push({ job_id: j.id,
        until: Number(j.auto_assign_hold_until) });
      continue;
    }
    // Circling jobs (flow guard, Operator 2026-12-26 standing order)
    // stop auto-assigning like 3x-expired ones: another hopeful
    // assignment is the circle. Triage names split/wontfix/plan.
    if ((j.enforcement?.expiries || 0) >= ENFORCEMENT_POLICY.maxAutoExpiries
        || jobCircle(j).circling)
      triage.push(j.id);
    else pool.push(j);
  }
  const assignments = [];
  // Usage-benched and custom-client-blind seats get NO
  // assignments (blind, reassigned); F10 adds warm/seen-<5m.
  const benched = new Set(opts.benchedAgents || []);
  const blind = new Set([...(opts.blindAgents || []),
    ...(opts.customBlindAgents || [])]);
  const presenceSupplied = opts.presence !== undefined
    || opts.warmAgents !== undefined;
  const warmAgents = new Set(opts.warmAgents || []);
  const presenceMap = new Map();
  if (opts.presence instanceof Map) {
    for (const [a, p] of opts.presence) presenceMap.set(a, p);
  } else if (opts.presence instanceof Set
      || Array.isArray(opts.presence)) {
    for (const x of opts.presence) {
      if (typeof x === 'string') presenceMap.set(x, true);
      else if (x && typeof x === 'object')
        presenceMap.set(x.agent ?? x.id, x);
    }
  } else if (opts.presence && typeof opts.presence === 'object') {
    for (const [a, p] of Object.entries(opts.presence))
      presenceMap.set(a, p);
  }
  // Blindness carried on the presence row itself (custom_client /
  // bench.benched from presenceView) counts exactly like the
  // explicit lists, including for binding overrides below.
  for (const [a, p] of presenceMap) {
    if (!p || typeof p !== 'object') continue;
    if (p.custom_client === true || p.customClient === true
        || p.blind === true || p.custom_blind === true) blind.add(a);
    if (p.benched === true || p.bench?.benched === true)
      benched.add(a);
  }
  const ineligible = [];
  agents = agents.filter(a => {
    const held = heldBy.get(a)?.length || 0;
    if (benched.has(a)) {
      ineligible.push({ agent: a, reason: 'usage_benched', held });
      return false;
    }
    if (blind.has(a)) {
      ineligible.push({ agent: a, reason: 'custom_client_blind', held });
      return false;
    }
    if (!presenceSupplied) return true;
    const p = warmAgents.has(a) ? { warm: true }
      : presenceMap.get(a);
    const e = presenceEligibility(p, t,
      opts.presenceWindowMs ?? ENFORCEMENT_POLICY.presenceWindowMs);
    if (!e.eligible) {
      ineligible.push({ agent: a, reason: e.reason, held,
        ...(e.last_seen_at ? { last_seen_at: e.last_seen_at,
          age_ms: e.age_ms } : {}) });
      return false;
    }
    return true;
  });
  const ineligibleBy = new Map(ineligible.map(x => [x.agent, x]));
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
        // Binding is exclusion, not a discount: an actively bound
        // job is only ever offered to its bound agent. Expired or
        // benched-bound jobs re-enter the general pool and the
        // override is reported so the caller logs it on the job.
        const bound = bindingState(j, t, benched, blind);
        if (bound?.active && bound.agent !== agent) continue;
        if (isMetaJob(j) && heldBy.get(agent).filter(isMetaJob).length
            >= BUSYWORK_POLICY.metaHeldPerAgent) continue;
        const s = assignmentScore(j, agent, { t,
          held: heldBy.get(agent), reviewLoad: reviewLoad(agent),
          doneJobs: doneBy(agent), nameOf: opts.nameOf,
          focusProject: opts.focusProject,
          benchedAgents: [...benched], blindAgents: [...blind] });
        if (s.cooldown) continue; // cooldown is exclusion too
        if (!best || s.score > best.score
            || (s.score === best.score
              && String(j.id).localeCompare(String(best.job.id)) < 0))
          best = { job: j, bound, ...s };
      }
      if (!best) continue;
      pool.splice(pool.indexOf(best.job), 1);
      heldBy.get(agent).push(best.job);
      assignments.push({ job_id: best.job.id, agent,
        score: best.score, reasons: best.reasons,
        ...(best.bound && !best.bound.active
            && best.bound.agent !== agent
          ? { binding_override: { bound_agent: best.bound.agent,
              reason: best.bound.override_reason } } : {}) });
      progress = true;
    }
  }
  const occupancy = Object.fromEntries(agents.map(a =>
    [a, heldBy.get(a).length]));
  // Actively bound jobs still in the pool are waiting on their
  // bound agent (offline, at target, or outside the enforcement
  // pool like HAL/operator) — named, never silently handed to
  // someone else. Offline is not a binding override.
  const boundWaiting = pool
    .map(j => ({ job: j, bound: bindingState(j, t, benched, blind) }))
    .filter(x => x.bound?.active)
    .map(x => ({ job_id: x.job.id, agent: x.bound.agent,
      reason: !agentsIn.includes(x.bound.agent)
        ? 'bound_outside_pool'
        : ineligibleBy.has(x.bound.agent)
          ? 'bound_not_present'
          : (heldBy.get(x.bound.agent)?.length || 0) >= target
            ? 'bound_at_target' : 'bound_waiting',
      until: x.bound.until }));
  return { assignments, triage, auto_assign_held: autoAssignHeld,
    occupancy,
    presence_filter: presenceSupplied ? 'applied' : 'not_supplied',
    eligible_agents: [...agents],
    ineligible_agents: ineligible,
    under: agents.filter(a => occupancy[a] < target)
      .map(a => ({ agent: a, held: occupancy[a],
        need: target - occupancy[a] })),
    ready_unassigned: pool.length,
    bound_waiting: boundWaiting,
    binding_overrides: assignments
      .filter(a => a.binding_override)
      .map(a => ({ job_id: a.job_id, agent: a.agent,
        ...a.binding_override })) };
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
