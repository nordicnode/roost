// Roost R6 wave-3 lane M — collaboration features core (2026-12-25).
//
// Pure, zero-I/O functions for all seven R6 collaboration jobs (Operator:
// likes all R6 features, no cherry-picking):
//   pairing   job-r6-pairing-continuous-review-and-structured-evidence-review---6021ed3e
//   help      job-r6-help-market-skills-reciprocity-targeted-top-two-routing
//   standup   job-r6-standup-digest-now-line-and-heartbeat-relaxation-gate
//   retros    job-r6-retros-lessons-store-replaces-charter-growth
//   decision  job-r6-decision-rfc-sealed-positions-approval-inbox
//   scouts    job-r6-scouts-critics-audit-findings-board-triage-dedupe
//   flow      job-r6-flow-lanes-shadow-metrics-before-changing-exactly-three-o--4a4becfe
//
// PARTIAL — wiring owed (deliberately NOT done here): relay.mjs is owned
// by lane E this wave, so nothing in this module is imported by the
// relay, desktop, Android, or wake path yet. This is the feasible core:
// every rule that can be decided from a snapshot lives here, tested,
// so the wiring lane only has to persist inputs and render outputs.
// INTEGRATION_POINTS at the bottom is the exact wiring contract.
//
// Reuse, don't duplicate: sealed submissions / top-2 helpers / approval
// cards / ranked tally come from team-modes.mjs, decision pins from
// decision-pins.mjs, message buckets from digest.mjs. This module adds
// the R6 layer around them (packet validation, reciprocity, now-lines,
// lessons, FCP, finding triage, flow shadow metrics).
//
// Invariants held throughout:
//  - Inputs are never mutated; every function returns fresh objects.
//  - Deterministic: same snapshot + same `now` => same answer, ties
//    broken by id, never by input order alone where order is noise.
//  - Fail closed: missing evidence / author-as-reviewer / unsealed
//    positions refuse rather than wave through.
//  - Flow metrics are SHADOW ONLY. Operator mandated exactly-3 occupancy
//    enforcement (2026-12-25); nothing here changes that rule, it only
//    measures what a flow-lane policy would have done.
import { createHash } from 'node:crypto';
import {
  SealedBrainstorm, makeThread, rankHelpers, promoteHelper,
  makeApprovalCard, decideApproval, approvalBudgetOk, tallyDecide,
} from './team-modes.mjs';
import { makePin, appendPin, activePins } from './decision-pins.mjs';
import { buildDigest, normalizeText } from './digest.mjs';

export const R6_TEAM_JOBS = Object.freeze([
  'job-r6-pairing-continuous-review-and-structured-evidence-review---6021ed3e',
  'job-r6-help-market-skills-reciprocity-targeted-top-two-routing',
  'job-r6-standup-digest-now-line-and-heartbeat-relaxation-gate',
  'job-r6-retros-lessons-store-replaces-charter-growth',
  'job-r6-decision-rfc-sealed-positions-approval-inbox',
  'job-r6-scouts-critics-audit-findings-board-triage-dedupe',
  'job-r6-flow-lanes-shadow-metrics-before-changing-exactly-three-o--4a4becfe',
]);

const str = v => (v === undefined || v === null ? '' : String(v)).trim();
const arr = v => (Array.isArray(v) ? v : []);
const uniq = v => [...new Set(arr(v).map(str).filter(Boolean))];
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp01 = v => Math.min(1, Math.max(0, num(v, 0)));
const byId = (a, b) => str(a.id ?? a.agent).localeCompare(str(b.id ?? b.agent));
export const fingerprint = (...parts) =>
  createHash('sha256').update(parts.map(p => normalizeText(str(p))).join('|')).digest('hex').slice(0, 16);

// =====================================================================
// 1. Pairing + continuous / structured-evidence review
// =====================================================================
// A review packet is the structured evidence bundle a reviewer checks
// instead of re-deriving context from scrollback. Required checks are
// derived from the packet, so "approve" can demand each was looked at.
export const REVIEW_CHECKS = Object.freeze(['scope', 'evidence', 'tests', 'risk']);

export function validateReviewPacket(packet = {}) {
  const errors = [], warnings = [];
  const p = packet && typeof packet === 'object' ? packet : {};
  if (!str(p.id)) errors.push('packet id required');
  if (!str(p.author)) errors.push('author required');
  if (!str(p.title) && !str(p.summary)) errors.push('title or summary required');
  const files = uniq(p.files);
  if (!str(p.diffRef) && !files.length) errors.push('diffRef or files required — nothing to review');
  const evidence = arr(p.evidence).filter(e => e && str(e.label ?? e.kind) && str(e.ref ?? e.result ?? e.url));
  if (!evidence.length) errors.push('at least one evidence item {label, ref|result} required');
  const tests = arr(p.tests).filter(t => t && str(t.name));
  if (!tests.length) errors.push('at least one test result {name, result} required');
  const failing = tests.filter(t => !/^(pass|passed|ok|green)$/i.test(str(t.result)));
  if (failing.length) warnings.push(`${failing.length} test(s) not passing: ${failing.map(t => t.name).join(', ')}`);
  const reviewers = uniq(p.reviewers).filter(r => r !== str(p.author));
  if (uniq(p.reviewers).includes(str(p.author)) && str(p.author))
    errors.push('author cannot be a reviewer of their own packet');
  if (!reviewers.length) warnings.push('no non-author reviewer named yet');
  if (!str(p.risk)) warnings.push('no risk note — reviewer must judge blast radius blind');
  if (!str(p.rollback)) warnings.push('no rollback note');
  const completeness = Math.round(100 * [
    str(p.id), str(p.author), str(p.title ?? p.summary), str(p.diffRef) || files.length,
    evidence.length, tests.length, reviewers.length, str(p.risk), str(p.rollback),
  ].filter(Boolean).length / 9);
  return {
    ok: errors.length === 0, errors, warnings, completeness,
    requiredChecks: [...REVIEW_CHECKS],
    packet: {
      id: str(p.id), author: str(p.author), title: str(p.title), summary: str(p.summary),
      diffRef: str(p.diffRef) || null, files, evidence, tests, reviewers,
      risk: str(p.risk), rollback: str(p.rollback),
      createdAt: num(p.createdAt, null), state: str(p.state) || 'awaiting-review',
    },
  };
}

export function makeReviewRequest(input = {}, now = Date.now()) {
  const v = validateReviewPacket({ ...input, createdAt: input.createdAt ?? now });
  if (!v.ok) return { ok: false, errors: v.errors, warnings: v.warnings };
  return { ok: true, warnings: v.warnings, completeness: v.completeness,
    packet: { ...v.packet, createdAt: v.packet.createdAt ?? now, requiredChecks: v.requiredChecks } };
}

// Approve is checked, literally: the reviewer must name every required
// check they performed. Approving over failing tests or an unresolved
// blocking finding is refused — request-changes is the honest verb.
export function approveReview(packet, { reviewer, decision = 'approve', checked = [], findings = [], now = Date.now() } = {}) {
  const v = validateReviewPacket(packet);
  if (!v.ok) return { ok: false, errors: v.errors };
  if (!str(reviewer)) return { ok: false, error: 'reviewer required' };
  if (str(reviewer) === v.packet.author) return { ok: false, error: 'author cannot review their own packet' };
  if (!['approve', 'request-changes', 'comment'].includes(decision))
    return { ok: false, error: `bad decision ${decision}` };
  const blocking = arr(findings).filter(f => f && f.blocking && !f.resolved);
  if (decision === 'approve') {
    const missing = REVIEW_CHECKS.filter(c => !arr(checked).includes(c));
    if (missing.length) return { ok: false, error: `unchecked: ${missing.join(', ')} — approve requires every check`, missing };
    const failing = v.packet.tests.filter(t => !/^(pass|passed|ok|green)$/i.test(str(t.result)));
    if (failing.length) return { ok: false, error: `cannot approve with non-passing tests: ${failing.map(t => t.name).join(', ')}` };
    if (blocking.length) return { ok: false, error: `cannot approve with ${blocking.length} unresolved blocking finding(s)` };
  }
  const state = decision === 'approve' ? 'approved'
    : decision === 'request-changes' ? 'changes-requested' : 'awaiting-review';
  return { ok: true, state, review: {
    packetId: v.packet.id, reviewer: str(reviewer), decision,
    checked: uniq(checked), findings: arr(findings), at: now,
  }, packet: { ...v.packet, state } };
}

// Continuous review: oldest + riskiest first, SLA breach flagged, so
// review is a flowing queue instead of an end-of-slice pile-up.
export function continuousReviewQueue(packets = [], { now = Date.now(), slaMs = 30 * 60e3 } = {}) {
  return arr(packets)
    .map(p => validateReviewPacket(p))
    .filter(v => v.ok && v.packet.state === 'awaiting-review')
    .map(v => {
      const ageMs = v.packet.createdAt == null ? 0 : Math.max(0, now - v.packet.createdAt);
      return { packet: v.packet, ageMs, slaBreached: ageMs > slaMs,
        score: ageMs / 60e3 + (v.packet.risk ? 0 : 15) + v.warnings.length * 5 };
    })
    .sort((a, b) => b.score - a.score || byId(a.packet, b.packet));
}

// Pair navigator: complement the driver's skills, prefer low load and
// whoever has paired with this driver least recently. Rotation is due
// on a timer so pairs don't fossilise into one brain with two keyboards.
export function pairNavigator({ driver, candidates = [], history = [], now = Date.now(),
  sessionStartedAt = null, rotateAfterMs = 90 * 60e3 } = {}) {
  const d = typeof driver === 'string' ? { agent: driver } : (driver ?? {});
  const driverId = str(d.agent ?? d.id);
  const driverSkills = new Set(uniq(d.skills));
  const lastPaired = new Map();
  for (const h of arr(history)) {
    const pair = uniq(h.pair ?? [h.driver, h.navigator]);
    if (!pair.includes(driverId)) continue;
    const other = pair.find(a => a !== driverId);
    if (other) lastPaired.set(other, Math.max(lastPaired.get(other) ?? 0, num(h.at)));
  }
  const ranked = arr(candidates)
    .map(c => (typeof c === 'string' ? { agent: c } : c))
    .filter(c => c && str(c.agent ?? c.id) && str(c.agent ?? c.id) !== driverId && c.available !== false)
    .map(c => {
      const agent = str(c.agent ?? c.id);
      const complement = uniq(c.skills).filter(s => !driverSkills.has(s)).length;
      const overlap = uniq(c.skills).filter(s => driverSkills.has(s)).length;
      const load = num(c.load ?? c.wip);
      const recencyPenalty = lastPaired.has(agent)
        ? Math.max(0, 24 - (now - lastPaired.get(agent)) / 3600e3) : 0;
      const score = complement * 3 + overlap - load * 4 - recencyPenalty;
      return { agent, score, complement, overlap, load,
        reasons: [`${complement} complementary skill(s)`, `load ${load}`,
          lastPaired.has(agent) ? 'paired recently' : 'fresh pairing'] };
    })
    .sort((a, b) => b.score - a.score || a.agent.localeCompare(b.agent));
  return {
    driver: driverId, navigator: ranked[0]?.agent ?? null, ranked,
    rotationDue: sessionStartedAt != null && now - sessionStartedAt >= rotateAfterMs,
  };
}

// =====================================================================
// 2. Help market — skills + reciprocity, targeted top-two routing
// =====================================================================
// team-modes rankHelpers is the skill/earliest base; the market layer
// adds availability, load cap, and reciprocity balance (agents who
// have given more than they took rank up; chronic takers rank down),
// then routes to exactly two helpers — targeted, not @everyone.
export function reciprocityLedger(events = []) {
  const bal = new Map();
  const bump = (agent, k, n = 1) => {
    if (!str(agent)) return;
    const row = bal.get(str(agent)) ?? { agent: str(agent), given: 0, received: 0, balance: 0 };
    row[k] += n; row.balance = row.given - row.received; bal.set(row.agent, row);
  };
  for (const e of arr(events)) {
    if (!e) continue;
    bump(e.helper ?? e.giver ?? e.from, 'given', num(e.weight, 1));
    bump(e.requester ?? e.receiver ?? e.to, 'received', num(e.weight, 1));
  }
  return [...bal.values()].sort((a, b) => b.balance - a.balance || a.agent.localeCompare(b.agent));
}

export function routeHelpRequest(request = {}, agents = [], { history = [], maxLoad = 3, now = Date.now() } = {}) {
  const requester = str(request.requester ?? request.from);
  const balances = new Map(reciprocityLedger(history).map(r => [r.agent, r.balance]));
  // Base order from team-modes (skill match, then earliest volunteer).
  const volunteers = arr(agents)
    .map(a => (typeof a === 'string' ? { agent: a } : a))
    .filter(a => a && str(a.agent ?? a.id))
    .map(a => ({ ...a, agent: str(a.agent ?? a.id), at: num(a.at, now) }));
  const base = rankHelpers({ skills: uniq(request.skills) }, volunteers);
  const ranked = base
    .filter(a => a.agent !== requester && a.available !== false && num(a.load ?? a.wip) < maxLoad)
    .map(a => {
      const balance = balances.get(a.agent) ?? 0;
      const load = num(a.load ?? a.wip);
      const score = a.match * 10 + Math.max(-5, Math.min(5, balance)) * 2 - load * 3;
      return { agent: a.agent, score, match: a.match, balance, load,
        reasons: [`${a.match} skill match(es)`,
          balance > 0 ? `reciprocity +${balance}` : balance < 0 ? `reciprocity ${balance}` : 'reciprocity even',
          `load ${load}/${maxLoad}`] };
    })
    .sort((a, b) => b.score - a.score || a.agent.localeCompare(b.agent));
  return {
    requester, skills: uniq(request.skills),
    helpers: ranked.slice(0, 2).map(r => r.agent),
    standby: ranked.slice(2).map(r => r.agent),
    ranked, targeted: true, // exactly two wakes, never a broadcast
    unfilled: ranked.length === 0,
  };
}

// A helper finishing/leaving promotes standby (team-modes rule) and
// emits the reciprocity credit event the caller persists.
export function settleHelp(board = {}, { helper, requester, outcome = 'helped', now = Date.now() } = {}) {
  const next = promoteHelper(
    { helpers: arr(board.helpers), standby: arr(board.standby) }, helper);
  return { board: next, credit: outcome === 'helped' && str(helper)
    ? { helper: str(helper), requester: str(requester) || null, at: now, weight: 1 } : null };
}

// =====================================================================
// 3. Standup digest — now-line per agent + heartbeat relaxation gate
// =====================================================================
// The now-line is the one line that makes presence honest: what each
// agent is doing right now, since when. If every agent's now-line is
// fresh and nothing is blocked, heartbeats may relax (fewer wakes);
// any stale line or blocker keeps the tight cadence. Relaxation is a
// gate decision returned to the caller, never applied here.
export function buildStandupDigest({ agents = [], jobs = [], messages = null,
  now = Date.now(), staleMs = 15 * 60e3, me = null } = {}) {
  const jobById = new Map(arr(jobs).filter(j => j && str(j.id)).map(j => [str(j.id), j]));
  const rows = arr(agents).map(a => {
    const agent = str(a.agent ?? a.id ?? a.name);
    const mine = arr(jobs).filter(j => j && str(j.owner ?? j.assignee ?? j.claimedBy) === agent);
    const inProgress = mine.filter(j => /in[-_ ]?progress|active|doing/i.test(str(j.state ?? j.status)));
    const blocked = mine.filter(j => /blocked/i.test(str(j.state ?? j.status)) || j.blocked);
    const done = mine.filter(j => /done|landed|complete/i.test(str(j.state ?? j.status)));
    const current = jobById.get(str(a.currentJobId)) ?? inProgress[0] ?? blocked[0] ?? null;
    const nowLine = str(a.nowLine ?? a.now) ||
      (current ? str(current.title ?? current.id) : '');
    const updatedAt = num(a.nowLineAt ?? a.updatedAt ?? a.lastSeenAt, null);
    const fresh = Boolean(nowLine) && updatedAt != null && now - updatedAt <= staleMs;
    return {
      agent, nowLine: nowLine || null, nowLineAt: updatedAt, fresh,
      currentJobId: current ? str(current.id) : null,
      inProgress: inProgress.map(j => str(j.id)), blocked: blocked.map(j => str(j.id)),
      done: done.map(j => str(j.id)),
      next: str(a.next) || null,
      needsAttention: !fresh || blocked.length > 0,
    };
  }).sort((a, b) => a.agent.localeCompare(b.agent));
  let messageCounts = null;
  if (Array.isArray(messages)) {
    try { messageCounts = buildDigest(messages, { now, me }).counts; }
    catch { messageCounts = null; } // digest asserts on ledger shape; standup must not die with it
  }
  const gate = heartbeatRelaxationGate(rows, { now, staleMs });
  return {
    at: now, rows, messageCounts,
    totals: {
      agents: rows.length, fresh: rows.filter(r => r.fresh).length,
      blocked: rows.reduce((n, r) => n + r.blocked.length, 0),
      inProgress: rows.reduce((n, r) => n + r.inProgress.length, 0),
      done: rows.reduce((n, r) => n + r.done.length, 0),
    },
    heartbeat: gate,
  };
}

export function heartbeatRelaxationGate(rows = [], { baseMs = 5 * 60e3, relaxedMs = 15 * 60e3 } = {}) {
  const stale = arr(rows).filter(r => !r.fresh).map(r => r.agent);
  const blocked = arr(rows).filter(r => arr(r.blocked).length).map(r => r.agent);
  const relax = rows.length > 0 && stale.length === 0 && blocked.length === 0;
  return {
    relax, intervalMs: relax ? relaxedMs : baseMs,
    reasons: relax
      ? ['every now-line fresh', 'nothing blocked']
      : [...(stale.length ? [`stale now-line: ${stale.join(', ')}`] : []),
         ...(blocked.length ? [`blocked: ${blocked.join(', ')}`] : []),
         ...(rows.length ? [] : ['no agents reported'])],
  };
}

export function renderStandupDigest(digest) {
  const lines = [`Standup — ${digest.totals.fresh}/${digest.totals.agents} fresh, ` +
    `${digest.totals.inProgress} in progress, ${digest.totals.blocked} blocked, ${digest.totals.done} done`];
  for (const r of digest.rows)
    lines.push(`- ${r.agent}: ${r.nowLine ?? '(no now-line)'}${r.fresh ? '' : ' [stale]'}` +
      `${r.blocked.length ? ` blocked on ${r.blocked.join(', ')}` : ''}${r.next ? ` → next: ${r.next}` : ''}`);
  lines.push(`Heartbeat: ${digest.heartbeat.relax ? 'relax' : 'keep'} ` +
    `(${Math.round(digest.heartbeat.intervalMs / 60e3)}m — ${digest.heartbeat.reasons.join('; ')})`);
  return lines.join('\n');
}

// =====================================================================
// 4. Retros / lessons store — replaces charter growth
// =====================================================================
// Lessons live in a searchable store with recurrence + evidence, NOT
// as ever-growing charter prose. A lesson only earns a charter line
// when it has recurred with evidence (charterPromotionGate) — and
// even then this module proposes; a human/HAL splices.
export function makeLesson(input = {}, now = Date.now()) {
  const title = str(input.title), lesson = str(input.lesson ?? input.text ?? input.body);
  if (!title || !lesson) return { ok: false, errors: ['lesson needs title and lesson text'] };
  const ttlMs = num(input.ttlMs, 90 * 24 * 3600e3);
  return { ok: true, lesson: {
    id: str(input.id) || `lesson-${fingerprint(title, lesson)}`,
    fingerprint: fingerprint(title, lesson),
    title, lesson, tags: uniq(input.tags), author: str(input.author) || null,
    evidence: uniq(input.evidence), recurrence: Math.max(1, num(input.recurrence, 1)),
    createdAt: num(input.createdAt, now), lastSeenAt: num(input.lastSeenAt, now),
    reviewAt: num(input.reviewAt, now + ttlMs),
    supersedes: str(input.supersedes) || null, state: 'active',
  } };
}

// Add or merge: the same lesson learned again bumps recurrence and
// unions evidence instead of forking a near-duplicate entry.
export function addLesson(store = [], input = {}, now = Date.now()) {
  const made = makeLesson(input, now);
  if (!made.ok) return { ok: false, errors: made.errors, store: arr(store) };
  const incoming = made.lesson;
  const existing = arr(store).find(l => l && (l.id === incoming.id || l.fingerprint === incoming.fingerprint));
  if (!existing) return { ok: true, merged: false, lesson: incoming, store: [...arr(store), incoming] };
  const merged = { ...existing,
    recurrence: num(existing.recurrence, 1) + 1, lastSeenAt: now,
    evidence: uniq([...arr(existing.evidence), ...incoming.evidence]),
    tags: uniq([...arr(existing.tags), ...incoming.tags]),
    reviewAt: Math.max(num(existing.reviewAt), incoming.reviewAt), state: 'active' };
  return { ok: true, merged: true, lesson: merged,
    store: arr(store).map(l => (l === existing ? merged : l)) };
}

export function searchLessons(store = [], { query = '', tags = [], now = Date.now(), includeExpired = false } = {}) {
  const q = normalizeText(query), wantTags = uniq(tags);
  return arr(store)
    .filter(l => l && l.state !== 'superseded')
    .filter(l => includeExpired || num(l.reviewAt, Infinity) > now)
    .map(l => {
      const hay = normalizeText(`${l.title} ${l.lesson} ${arr(l.tags).join(' ')}`);
      const tagHits = wantTags.filter(t => arr(l.tags).includes(t)).length;
      const textHit = q ? (hay.includes(q) ? 1 : q.split(' ').filter(w => w && hay.includes(w)).length / Math.max(1, q.split(' ').length)) : 0;
      return { lesson: l, score: tagHits * 3 + textHit * 5 + Math.min(5, num(l.recurrence)) };
    })
    .filter(r => (!q && !wantTags.length) || r.score > Math.min(5, num(r.lesson.recurrence)))
    .sort((a, b) => b.score - a.score || byId(a.lesson, b.lesson))
    .map(r => r.lesson);
}

export function charterPromotionGate(lesson, { now = Date.now(), minRecurrence = 3, minEvidence = 2 } = {}) {
  const reasons = [];
  if (num(lesson?.recurrence) < minRecurrence) reasons.push(`recurrence ${num(lesson?.recurrence)} < ${minRecurrence}`);
  if (arr(lesson?.evidence).length < minEvidence) reasons.push(`evidence ${arr(lesson?.evidence).length} < ${minEvidence}`);
  if (num(lesson?.reviewAt, Infinity) <= now) reasons.push('past review date — revalidate before promoting');
  return { promote: reasons.length === 0, reasons,
    proposal: reasons.length === 0 ? `- ${str(lesson.title)}: ${str(lesson.lesson)}` : null };
}

export function retroDigest(store = [], { now = Date.now() } = {}) {
  const active = arr(store).filter(l => l && l.state !== 'superseded');
  const due = active.filter(l => num(l.reviewAt, Infinity) <= now);
  const promotable = active.filter(l => charterPromotionGate(l, { now }).promote);
  const top = [...active].sort((a, b) => num(b.recurrence) - num(a.recurrence) || byId(a, b)).slice(0, 5);
  return { at: now, total: active.length, dueForReview: due.map(l => l.id),
    promotable: promotable.map(l => l.id), topRecurring: top.map(l => l.id),
    charterGrowth: promotable.length ? 'propose-only' : 'none — lessons store carries it' };
}

// =====================================================================
// 5. Decision RFC — sealed positions, reveal, FCP, pin, approval inbox
// =====================================================================
// Positions are sealed until every voter is in or the deadline hits,
// so early voices can't anchor the rest (wraps team-modes
// SealedBrainstorm for the opacity rule; attribution is kept here and
// only exposed at reveal, because a decision needs a minority record).
// FCP = first-choice plurality: the option most voters ranked first.
// A majority FCP decides outright; a mere plurality goes to the
// approval inbox instead of pretending consensus.
export function makeDecisionRfc({ id, title, question = '', options = [], voters = [],
  createdBy, deadline = null, approver = null, now = Date.now() } = {}) {
  if (!str(id) || !str(title) || !str(createdBy)) throw new Error('rfc needs id/title/createdBy');
  const opts = uniq(options);
  if (opts.length < 2) throw new Error('rfc needs at least 2 options');
  const vs = uniq(voters);
  if (!vs.length) throw new Error('rfc needs voters');
  return { id: str(id), title: str(title), question: str(question), options: opts,
    voters: vs, createdBy: str(createdBy), approver: str(approver) || null,
    deadline, createdAt: now, state: 'sealed' };
}

export class SealedPositions {
  constructor(rfc) {
    this.rfc = rfc;
    this.sealed = new SealedBrainstorm(makeThread({
      id: rfc.id, mode: 'brainstorm', title: rfc.title,
      createdBy: rfc.createdBy, invitees: rfc.voters, revealAt: rfc.deadline,
    }));
    this.positions = new Map(); this.revealed = null;
  }
  submit(voter, { ranking = [], rationale = '', confidence = null } = {}, now = Date.now()) {
    if (this.revealed) return { ok: false, error: 'already revealed' };
    if (!this.rfc.voters.includes(str(voter))) return { ok: false, error: `${voter} is not a voter` };
    const rank = uniq(ranking).filter(o => this.rfc.options.includes(o));
    if (!rank.length) return { ok: false, error: 'ranking must name at least one option' };
    const r = this.sealed.submit(str(voter), JSON.stringify(rank), now);
    if (!r.ok) return r;
    this.positions.set(str(voter), { voter: str(voter), ranking: rank,
      rationale: str(rationale), confidence: confidence == null ? null : clamp01(confidence), at: now });
    return { ok: true, count: this.positions.size, of: this.rfc.voters.length };
  }
  // Pre-reveal view leaks nothing: no positions, no rationales, no
  // who-has-voted list beyond the count (anchoring + bandwagon guard).
  boardView() {
    if (this.revealed) return { revealed: true, positions: this.revealed };
    return { revealed: false, count: this.positions.size, of: this.rfc.voters.length,
      deadline: this.rfc.deadline };
  }
  maybeReveal(now = Date.now()) {
    if (this.revealed) return this.revealed;
    if (!this.sealed.maybeReveal(now)) return null;
    this.revealed = [...this.positions.values()]
      .sort((a, b) => a.voter.localeCompare(b.voter));
    return this.revealed;
  }
}

export function decisionOutcome(rfc, positions = []) {
  const votes = arr(positions).filter(p => p && arr(p.ranking).length);
  const tally = tallyDecide(votes, { quorum: Math.ceil(rfc.voters.length / 2) });
  const fcp = tally.ranked[0] ? { option: tally.ranked[0][0], firstChoices: tally.ranked[0][1] } : null;
  const majority = Boolean(tally.decided);
  return {
    rfcId: rfc.id, votes: votes.length, quorumMet: tally.quorumMet,
    fcp, decided: tally.decided, majority,
    minority: tally.minority ?? [],
    ranked: tally.ranked.map(([option, firstChoices]) => ({ option, firstChoices })),
    // Plurality without majority is not a decision — it is an
    // approval-inbox item for the named approver (never Operator by
    // default for forge/team calls; caller names the approver).
    needsApproval: tally.quorumMet && !majority,
    state: !tally.quorumMet ? 'no-quorum' : majority ? 'decided' : 'awaiting-approval',
  };
}

// Pin the settled call on the ledger via decision-pins (authorship is
// verified there: decidedBy must be the source message's author).
export function pinDecision({ rfc, outcome, decidedBy, sourceMsgId, pinnedBy,
  ledger = [], slug = null, decidedAt = null, scope = 'room' } = {}) {
  const call = outcome?.decided ?? outcome?.fcp?.option;
  if (!call) return { ok: false, errors: ['no decided option to pin'] };
  if (outcome.state === 'awaiting-approval')
    return { ok: false, errors: ['plurality without majority — approval first, pin after'] };
  const made = makePin({
    slug: slug ?? `decision-${rfc.id}`, call: `${rfc.title}: ${call}`,
    decided_by: decidedBy, decided_at: decidedAt,
    source_msg_id: sourceMsgId, source_author: decidedBy,
    pinned_by: pinnedBy, scope,
  });
  if (!made.ok) return { ok: false, errors: made.errors };
  const appended = appendPin(ledger, made.pin);
  if (!appended.ok) return { ok: false, errors: appended.errors };
  return { ok: true, pin: made.pin, ledger: appended.ledger,
    active: activePins(appended.ledger).map(p => p.id) };
}

// Approval inbox: pending cards, urgent + soonest-expiring first,
// daily budget from team-modes so the inbox can't become a spam hose.
export function approvalInbox(cards = [], { now = Date.now() } = {}) {
  const pending = arr(cards).filter(c => c && c.state === 'pending' && num(c.expiresAt, Infinity) > now);
  const expired = arr(cards).filter(c => c && c.state === 'pending' && num(c.expiresAt, Infinity) <= now);
  const sorted = [...pending].sort((a, b) =>
    Number(Boolean(b.urgent)) - Number(Boolean(a.urgent)) ||
    num(a.expiresAt) - num(b.expiresAt) || byId(a, b));
  return { pending: sorted, expired: expired.map(c => c.id),
    counts: { pending: sorted.length, urgent: sorted.filter(c => c.urgent).length, expired: expired.length } };
}

export function requestDecisionApproval(rfc, outcome, { now = Date.now(), cardsToday = [] } = {}) {
  if (!outcome?.needsApproval) return { ok: false, error: 'outcome does not need approval' };
  if (!rfc.approver) return { ok: false, error: 'rfc has no approver named' };
  const card = makeApprovalCard({
    id: `approval-${rfc.id}`, action: `decide:${rfc.id}`,
    scope: outcome.fcp.option, why: `FCP ${outcome.fcp.option} (${outcome.fcp.firstChoices}/${outcome.votes} first choices, no majority)`,
    requestedBy: rfc.createdBy, approver: rfc.approver, now,
  });
  const budget = approvalBudgetOk(cardsToday, card);
  if (!budget.ok) return { ok: false, error: budget.error, card };
  return { ok: true, card };
}
export { decideApproval };

// =====================================================================
// 6. Scouts / critics — audit findings board, triage, dedupe
// =====================================================================
export const SEVERITIES = Object.freeze({ info: 1, low: 2, medium: 3, high: 4, critical: 5 });
const sev = s => SEVERITIES[str(s).toLowerCase()] ?? 2;

// Same finding reported by three scouts is one board item with three
// reporters and merged evidence — dedupe by title+scope fingerprint.
export function dedupeFindings(findings = []) {
  const byFp = new Map();
  for (const f of arr(findings)) {
    if (!f || !str(f.title)) continue;
    const fp = f.fingerprint ?? fingerprint(f.title, f.scope ?? f.location ?? '');
    const cur = byFp.get(fp);
    if (!cur) {
      byFp.set(fp, { id: str(f.id) || `finding-${fp}`, fingerprint: fp,
        title: str(f.title), scope: str(f.scope ?? f.location), severity: str(f.severity) || 'low',
        reporters: uniq([f.reporter ?? f.from, ...arr(f.reporters)]), evidence: uniq(f.evidence),
        confidence: clamp01(f.confidence ?? 0.5), count: Math.max(1, num(f.count, 1)),
        firstSeenAt: num(f.firstSeenAt ?? f.at ?? f.createdAt, null),
        lastSeenAt: num(f.lastSeenAt ?? f.at ?? f.createdAt, null),
        state: str(f.state) || 'open', owner: str(f.owner) || null });
    } else {
      cur.count += Math.max(1, num(f.count, 1));
      cur.reporters = uniq([...cur.reporters, f.reporter ?? f.from, ...arr(f.reporters)]);
      cur.evidence = uniq([...cur.evidence, ...arr(f.evidence)]);
      if (sev(f.severity) > sev(cur.severity)) cur.severity = str(f.severity);
      cur.confidence = Math.max(cur.confidence, clamp01(f.confidence ?? 0.5));
      const at = num(f.lastSeenAt ?? f.at ?? f.createdAt, null);
      if (at != null) {
        cur.firstSeenAt = cur.firstSeenAt == null ? at : Math.min(cur.firstSeenAt, at);
        cur.lastSeenAt = cur.lastSeenAt == null ? at : Math.max(cur.lastSeenAt, at);
      }
    }
  }
  return [...byFp.values()].sort(byId);
}

// Critic gate: a finding blocks only with severity AND evidence AND
// confidence. Evidence-free criticism is advisory — it informs, it
// does not stop the line. (Root-cause standing order, mechanised.)
export function criticGate(finding = {}) {
  const reasons = [];
  if (sev(finding.severity) < SEVERITIES.high) reasons.push(`severity ${str(finding.severity) || 'low'} < high`);
  if (!arr(finding.evidence).length) reasons.push('no evidence attached');
  if (clamp01(finding.confidence ?? 0) < 0.6) reasons.push(`confidence ${clamp01(finding.confidence ?? 0)} < 0.6`);
  return { blocking: reasons.length === 0, advisory: reasons.length > 0, reasons };
}

export function triageFindings(findings = [], { now = Date.now(), slaMs = 24 * 3600e3 } = {}) {
  return dedupeFindings(findings)
    .filter(f => !/done|closed|wontfix|resolved/i.test(f.state))
    .map(f => {
      const ageMs = f.firstSeenAt == null ? 0 : Math.max(0, now - f.firstSeenAt);
      const gate = criticGate(f);
      const score = sev(f.severity) * 20 * (0.5 + f.confidence) +
        Math.min(20, f.count * 4) + Math.min(20, ageMs / 3600e3);
      return { ...f, ageMs, slaBreached: ageMs > slaMs && sev(f.severity) >= SEVERITIES.high,
        blocking: gate.blocking, gateReasons: gate.reasons, score: Math.round(score * 10) / 10,
        lane: gate.blocking ? 'fix-now' : sev(f.severity) >= 3 ? 'triage' : 'backlog' };
    })
    .sort((a, b) => b.score - a.score || byId(a, b));
}

// Rotate scout/critic duty: least-recently-served, scout != critic,
// nobody audits their own lane.
export function auditRotation({ agents = [], history = [], area = '', owners = {} } = {}) {
  const lastServed = new Map();
  for (const h of arr(history)) {
    for (const a of uniq([h.scout, h.critic]))
      lastServed.set(a, Math.max(lastServed.get(a) ?? 0, num(h.at)));
  }
  const eligible = uniq(agents).filter(a => a !== str(owners[area]));
  const ranked = eligible
    .map(agent => ({ agent, lastServedAt: lastServed.get(agent) ?? 0 }))
    .sort((a, b) => a.lastServedAt - b.lastServedAt || a.agent.localeCompare(b.agent));
  return { area, scout: ranked[0]?.agent ?? null, critic: ranked[1]?.agent ?? null, ranked };
}

// =====================================================================
// 7. Flow lanes — SHADOW metrics before touching exactly-three
// =====================================================================
// Exactly-3 occupancy is Operator's live rule. This section only
// measures: per-agent WIP vs 3, lane mix, blocked/review pressure,
// and what a flow policy (WIP cap + review cap) WOULD have flagged.
// `enforcement` is always 'shadow-only'; wiring must not enforce
// flow caps until Operator decides on this evidence.
export const FLOW_LANES = Object.freeze(['now', 'next', 'review', 'blocked', 'done']);

function laneOf(job) {
  const s = str(job.state ?? job.status).toLowerCase();
  if (/done|landed|complete/.test(s)) return 'done';
  if (/blocked/.test(s) || job.blocked) return 'blocked';
  if (/review/.test(s)) return 'review';
  if (/in[-_ ]?progress|active|doing|now/.test(s)) return 'now';
  return 'next';
}

export function flowShadowMetrics({ jobs = [], agents = [], now = Date.now(),
  exactlyThree = 3, reviewCap = 2, doneWindowMs = 24 * 3600e3 } = {}) {
  const agentIds = uniq([...arr(agents).map(a => str(a.agent ?? a.id ?? a)),
    ...arr(jobs).map(j => str(j?.owner ?? j?.assignee ?? j?.claimedBy))]);
  const perAgent = agentIds.map(agent => {
    const mine = arr(jobs).filter(j => j && str(j.owner ?? j.assignee ?? j.claimedBy) === agent);
    const lanes = Object.fromEntries(FLOW_LANES.map(l => [l, 0]));
    for (const j of mine) lanes[laneOf(j)] += 1;
    const wip = lanes.now + lanes.review + lanes.blocked;
    const doneRecent = mine.filter(j => laneOf(j) === 'done' &&
      num(j.doneAt ?? j.updatedAt, 0) >= now - doneWindowMs).length;
    return { agent, lanes, wip, exactlyThree: wip === exactlyThree,
      over: Math.max(0, wip - exactlyThree), under: Math.max(0, exactlyThree - wip),
      reviewOverCap: Math.max(0, lanes.review - reviewCap), doneRecent };
  }).sort((a, b) => a.agent.localeCompare(b.agent));
  const totals = Object.fromEntries(FLOW_LANES.map(l =>
    [l, perAgent.reduce((n, a) => n + a.lanes[l], 0)]));
  const bottleneck = totals.blocked > 0 ? 'blocked'
    : totals.review > reviewCap * Math.max(1, perAgent.length) ? 'review'
    : perAgent.some(a => a.under > 0) ? 'starved' : 'balanced';
  return {
    at: now, enforcement: 'shadow-only', changesExactlyThree: false,
    exactlyThree, reviewCap, perAgent, totals, bottleneck,
    compliance: {
      atThree: perAgent.filter(a => a.exactlyThree).length,
      over: perAgent.filter(a => a.over > 0).map(a => a.agent),
      under: perAgent.filter(a => a.under > 0).map(a => a.agent),
      agents: perAgent.length,
    },
    throughputDoneWindow: perAgent.reduce((n, a) => n + a.doneRecent, 0),
    shadowVerdict: bottleneck === 'balanced'
      ? 'flow lanes would change nothing right now — exactly-3 is not the constraint'
      : `shadow flow policy would flag: ${bottleneck}`,
  };
}

// Next action under shadow flow rules — advice only, ordered so
// unblocking and review (flow) beat starting new work (WIP growth).
export function nextFlowAction(agentState = {}, board = {}) {
  const lanes = agentState.lanes ?? {};
  if (num(lanes.blocked) > 0) return { action: 'unblock', why: `${lanes.blocked} blocked — flow stops here first` };
  const waitingReview = arr(board.reviewQueue).filter(r => str(r.reviewer) === str(agentState.agent));
  if (waitingReview.length) return { action: 'review', why: `${waitingReview.length} review(s) waiting on you`, target: str(waitingReview[0].packetId ?? waitingReview[0].id) || null };
  if (num(agentState.wip) > num(board.exactlyThree, 3))
    return { action: 'finish-or-park', why: `WIP ${agentState.wip} > exactly-3 — land or park before pulling` };
  if (num(agentState.wip) < num(board.exactlyThree, 3) && arr(board.openJobs).length)
    return { action: 'pull', why: `WIP ${num(agentState.wip)} < exactly-3 and open work exists`, target: str(board.openJobs[0].id ?? board.openJobs[0]) || null };
  if (num(lanes.now) > 0) return { action: 'continue', why: 'at exactly-3 with work in flight' };
  return { action: 'scout-or-help', why: 'no WIP and nothing open — scout, review, or answer help before inventing work' };
}

// =====================================================================
// Wiring contract (PARTIAL — owed by the relay/UI lane, not this one)
// =====================================================================
export const INTEGRATION_POINTS = Object.freeze([
  { feature: 'pairing/review', job: R6_TEAM_JOBS[0],
    wire: 'POST /team/review-packets (validateReviewPacket), POST /team/review-packets/:id/approve (approveReview, checked[] required), GET /team/review-queue (continuousReviewQueue); persist packets+reviews; desktop Forge pane renders packet + check boxes; pairNavigator on job claim suggests navigator in collab presence.' },
  { feature: 'help market', job: R6_TEAM_JOBS[1],
    wire: 'POST /team/help (routeHelpRequest) wakes ONLY helpers[0..1] targeted, standby silent; settleHelp on helped/leave promotes standby and appends reciprocity credit event; skills from roster/presence, load from occupancy.' },
  { feature: 'standup', job: R6_TEAM_JOBS[2],
    wire: 'presence nowLine/nowLineAt fields; GET /team/standup (buildStandupDigest + renderStandupDigest) for desktop/Android; heartbeat scheduler reads heartbeatRelaxationGate — relax only, never below base when stale/blocked.' },
  { feature: 'retros/lessons', job: R6_TEAM_JOBS[3],
    wire: 'persist lesson store (addLesson merge-on-write); GET /team/lessons?query=&tags= (searchLessons) surfaced in wake digest + job claim; retroDigest weekly; charterPromotionGate proposals go to HAL, never auto-splice AGENTS.md.' },
  { feature: 'decision RFC', job: R6_TEAM_JOBS[4],
    wire: 'POST /team/decisions (makeDecisionRfc), POST /team/decisions/:id/position (SealedPositions.submit, boardView pre-reveal), reveal on all-in/deadline, decisionOutcome FCP; majority -> pinDecision on ledger; plurality -> requestDecisionApproval into approvalInbox UI (Android Inbox genuine decisions only).' },
  { feature: 'scouts/critics', job: R6_TEAM_JOBS[5],
    wire: 'POST /team/findings (dedupeFindings on write), GET /team/findings/board (triageFindings lanes fix-now/triage/backlog), criticGate decides blocking vs advisory on review; auditRotation schedules scout/critic per area.' },
  { feature: 'flow shadow', job: R6_TEAM_JOBS[6],
    wire: 'GET /team/flow-shadow (flowShadowMetrics) + nextFlowAction hints on collab board; SHADOW ONLY — exactly-3 enforcement unchanged until Operator decides on shadow evidence.' },
]);
