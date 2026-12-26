// Roost R6 wave-4 lane R — team goals store (2026-12-25).
//
// Pure, zero-I/O core for the merged goals job: the team holds 1-3
// active goals, each with key results; jobs carry goal_id (work spine,
// pc-relay/jobs-api.mjs) or get one inferred here; goal alignment is a
// ranking weight, never a hard gate; the standup digest gains a goals
// section. PARTIAL: nothing imports this yet — relay/desktop wiring
// (persist store, GET /team/goals, standup splice) is owed, same shape
// as team-features.mjs INTEGRATION_POINTS. Inputs never mutated.
import { createHash } from 'node:crypto';

export const MAX_ACTIVE_GOALS = 3;
export const GOAL_STATES = Object.freeze(['draft', 'active', 'done', 'archived']);
const str = v => (v == null ? '' : String(v)).trim();
const arr = v => (Array.isArray(v) ? v : []);
const uniq = v => [...new Set(arr(v).map(str).filter(Boolean))];
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
const clamp01 = v => Math.min(1, Math.max(0, num(v, 0)));
const slug = s => str(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
const fp = (...p) => createHash('sha256').update(p.join('|')).digest('hex').slice(0, 8);

// --- Key results -------------------------------------------------------
// A KR is measurable: current/target (direction 'up' default, 'down'
// for e.g. latency). Progress is clamped; a KR with no target is a
// milestone (done flag only) so vague KRs stay honest, not 0%.
export function makeKeyResult(input = {}, now = Date.now()) {
  const title = str(input.title ?? input.text);
  if (!title) return { ok: false, errors: ['key result needs a title'] };
  const target = input.target == null ? null : num(input.target, NaN);
  if (target !== null && !Number.isFinite(target))
    return { ok: false, errors: ['key result target must be a number'] };
  return { ok: true, keyResult: {
    id: str(input.id) || `kr-${slug(title) || fp(title)}`,
    title, unit: str(input.unit) || null,
    baseline: input.baseline == null ? 0 : num(input.baseline),
    current: input.current == null ? (input.baseline == null ? 0 : num(input.baseline)) : num(input.current),
    target, direction: input.direction === 'down' ? 'down' : 'up',
    done: Boolean(input.done), updatedAt: num(input.updatedAt, now),
  } };
}
export function keyResultProgress(kr = {}) {
  if (kr.done) return 1;
  if (kr.target == null) return 0;
  const base = num(kr.baseline), cur = num(kr.current, base), tgt = num(kr.target);
  if (tgt === base) return cur === tgt ? 1 : 0;
  return clamp01((cur - base) / (tgt - base)); // works for down too: both terms flip
}
export function updateKeyResult(goal, krId, patch = {}, now = Date.now()) {
  const krs = arr(goal?.keyResults);
  if (!krs.some(k => k.id === krId)) return { ok: false, error: `no key result ${krId}` };
  return { ok: true, goal: { ...goal, updatedAt: now, keyResults: krs.map(k => k.id !== krId ? k : {
    ...k, ...(patch.current != null ? { current: num(patch.current) } : {}),
    ...(patch.done != null ? { done: Boolean(patch.done) } : {}), updatedAt: now }) } };
}

// --- Goals -------------------------------------------------------------
export function makeGoal(input = {}, now = Date.now()) {
  const title = str(input.title);
  if (!title) return { ok: false, errors: ['goal needs a title'] };
  const made = arr(input.keyResults).map(k => makeKeyResult(k, now));
  const bad = made.filter(m => !m.ok);
  if (bad.length) return { ok: false, errors: bad.flatMap(m => m.errors) };
  const state = GOAL_STATES.includes(input.state) ? input.state : 'draft';
  return { ok: true, goal: {
    id: str(input.id) || `goal-${slug(title) || fp(title)}`,
    title, detail: str(input.detail), project: str(input.project).toLowerCase() || null,
    keywords: uniq(input.keywords).map(s => s.toLowerCase()),
    owner: str(input.owner) || null, state,
    weight: Math.min(5, Math.max(1, num(input.weight, 3))), // relative pull among active goals
    keyResults: made.map(m => m.keyResult),
    createdAt: num(input.createdAt, now), updatedAt: num(input.updatedAt, now),
    ...(input.dueAt != null ? { dueAt: num(input.dueAt) } : {}),
  } };
}
export const activeGoals = store => arr(store).filter(g => g && g.state === 'active');

// 1-3 active is the rule: >3 is an error (focus), 0 active while goals
// exist is a warning (team drifting), duplicate ids / KR-less active
// goals are errors (unmeasurable goal is a slogan).
export function validateGoals(store = []) {
  const errors = [], warnings = [], goals = arr(store);
  const ids = goals.map(g => str(g?.id));
  if (ids.some(id => !id)) errors.push('goal without id');
  if (new Set(ids).size !== ids.length) errors.push('duplicate goal id');
  const active = activeGoals(goals);
  if (active.length > MAX_ACTIVE_GOALS)
    errors.push(`${active.length} active goals > ${MAX_ACTIVE_GOALS} — finish or archive one first`);
  if (goals.length && !active.length) warnings.push('no active goal — team has nothing to align to');
  for (const g of active) if (!arr(g.keyResults).length)
    errors.push(`active goal ${g.id} has no key results`);
  return { ok: !errors.length, errors, warnings, active: active.length };
}

// Store transitions return a fresh store or a refusal; activating a
// 4th goal refuses (fail closed) rather than silently evicting one.
export function addGoal(store = [], input = {}, now = Date.now()) {
  const made = makeGoal(input, now);
  if (!made.ok) return { ok: false, errors: made.errors, store: arr(store) };
  if (arr(store).some(g => g.id === made.goal.id))
    return { ok: false, errors: [`duplicate goal id ${made.goal.id}`], store: arr(store) };
  if (made.goal.state === 'active' && activeGoals(store).length >= MAX_ACTIVE_GOALS)
    return { ok: false, errors: [`already ${MAX_ACTIVE_GOALS} active goals`], store: arr(store) };
  return { ok: true, goal: made.goal, store: [...arr(store), made.goal] };
}
export function setGoalState(store = [], id, state, now = Date.now()) {
  if (!GOAL_STATES.includes(state)) return { ok: false, error: `bad state ${state}`, store: arr(store) };
  const goal = arr(store).find(g => g.id === id);
  if (!goal) return { ok: false, error: `no goal ${id}`, store: arr(store) };
  if (state === 'active' && goal.state !== 'active' && activeGoals(store).length >= MAX_ACTIVE_GOALS)
    return { ok: false, error: `already ${MAX_ACTIVE_GOALS} active goals — done/archive one first`, store: arr(store) };
  if (state === 'active' && !arr(goal.keyResults).length)
    return { ok: false, error: 'goal needs key results before activating', store: arr(store) };
  const next = { ...goal, state, updatedAt: now };
  return { ok: true, goal: next, store: arr(store).map(g => g.id === id ? next : g) };
}
export const goalProgress = goal => {
  const krs = arr(goal?.keyResults);
  return krs.length ? krs.reduce((n, k) => n + keyResultProgress(k), 0) / krs.length : 0;
};

// --- goal_id inference -------------------------------------------------
// Explicit goal_id > goal:<id> tag > keyword/title match against
// ACTIVE goals > sole active goal in the job's project. Ambiguity
// returns null (unassigned is honest; a wrong goal corrupts standup).
export function inferGoalId(job = {}, store = []) {
  const active = activeGoals(store);
  const explicit = str(job.goal_id ?? job.goalId);
  if (explicit) return { goal_id: explicit, via: 'explicit',
    known: arr(store).some(g => g.id === explicit) };
  const tag = uniq(job.tags).map(t => /^goal:(.+)$/i.exec(t)?.[1]).find(Boolean);
  if (tag) return { goal_id: tag, via: 'tag', known: arr(store).some(g => g.id === tag) };
  const text = `${str(job.title)} ${str(job.detail)} ${uniq(job.tags).join(' ')}`.toLowerCase();
  const hits = active.filter(g => {
    const terms = [g.id.replace(/^goal-/, '').replaceAll('-', ' '), ...arr(g.keywords)];
    return terms.some(t => t && new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(text));
  });
  if (hits.length === 1) return { goal_id: hits[0].id, via: 'keyword', known: true };
  if (hits.length > 1) return { goal_id: null, via: 'ambiguous', candidates: hits.map(g => g.id) };
  const proj = str(job.project).toLowerCase();
  const inProj = proj ? active.filter(g => g.project === proj) : [];
  if (inProj.length === 1) return { goal_id: inProj[0].id, via: 'project', known: true };
  return { goal_id: null, via: 'none' };
}
export const withInferredGoal = (job, store) => {
  const inf = inferGoalId(job, store);
  return inf.goal_id ? { ...job, goal_id: inf.goal_id, goal_inferred_via: inf.via } : { ...job };
};

// --- Weight / ranking --------------------------------------------------
// Alignment boosts, never buries: base priority (1-5) + goal weight
// share (active goal weight/5, scaled to +2 max). Unassigned jobs keep
// pure priority, so urgent off-goal work still surfaces.
export function goalWeight(job = {}, store = []) {
  const priority = Math.min(5, Math.max(1, num(job.priority, 3)));
  const { goal_id } = inferGoalId(job, store);
  const goal = activeGoals(store).find(g => g.id === goal_id);
  const boost = goal ? (num(goal.weight, 3) / 5) * 2 : 0;
  return { score: priority + boost, priority, boost, goal_id: goal ? goal.id : null };
}
export const rankJobsByGoal = (jobs = [], store = []) => arr(jobs)
  .map(job => ({ job, ...goalWeight(job, store) }))
  .sort((a, b) => b.score - a.score || str(a.job.id).localeCompare(str(b.job.id)));

// --- Standup section ---------------------------------------------------
// Per active goal: KR progress, linked job counts (explicit+inferred),
// at-risk when nothing is moving (no in-progress linked job) or the
// goal record is stale. Unassigned open/in-progress count is shown so
// drift is visible instead of silently absorbed.
export function buildGoalsStandup({ store = [], jobs = [], now = Date.now(), staleMs = 7 * 24 * 3600e3 } = {}) {
  const linked = arr(jobs).map(j => ({ job: j, goal_id: inferGoalId(j, store).goal_id }));
  const count = (gid, re) => linked.filter(x => x.goal_id === gid && re.test(str(x.job.state ?? x.job.status))).length;
  const rows = activeGoals(store).map(g => {
    const inProgress = count(g.id, /in[-_ ]?progress|claimed|active/i);
    const blocked = count(g.id, /blocked/i), done = count(g.id, /done|landed|complete/i);
    const open = count(g.id, /^open|pending/i);
    const progress = goalProgress(g);
    const stale = now - num(g.updatedAt, now) > staleMs;
    return { id: g.id, title: g.title, owner: g.owner, weight: g.weight,
      progress, keyResults: arr(g.keyResults).map(k => ({ id: k.id, title: k.title,
        progress: keyResultProgress(k), current: k.current, target: k.target, unit: k.unit })),
      jobs: { open, inProgress, blocked, done },
      atRisk: progress < 1 && (inProgress === 0 || blocked > 0 || stale),
      riskReasons: [...(inProgress === 0 && progress < 1 ? ['nothing in progress'] : []),
        ...(blocked ? [`${blocked} blocked`] : []), ...(stale ? ['goal record stale'] : [])] };
  }).sort((a, b) => b.weight - a.weight || a.id.localeCompare(b.id));
  const unassigned = linked.filter(x => !x.goal_id &&
    /open|pending|in[-_ ]?progress|claimed|blocked/i.test(str(x.job.state ?? x.job.status))).length;
  return { at: now, rows, unassigned, validation: validateGoals(store) };
}
export function renderGoalsStandup(section) {
  const lines = [`Goals — ${section.rows.length} active, ${section.unassigned} unassigned job(s)`];
  for (const r of section.rows) {
    lines.push(`- ${r.title} (${Math.round(r.progress * 100)}% KR, ` +
      `${r.jobs.inProgress} in progress, ${r.jobs.open} open, ${r.jobs.blocked} blocked, ${r.jobs.done} done)` +
      `${r.atRisk ? ` [at risk: ${r.riskReasons.join('; ')}]` : ''}`);
    for (const k of r.keyResults)
      lines.push(`  - ${k.title}: ${k.target == null ? (k.progress ? 'done' : 'pending')
        : `${k.current}/${k.target}${k.unit ? ' ' + k.unit : ''}`} (${Math.round(k.progress * 100)}%)`);
  }
  for (const w of section.validation.warnings) lines.push(`  ! ${w}`);
  for (const e of section.validation.errors) lines.push(`  !! ${e}`);
  return lines.join('\n');
}

export const INTEGRATION_POINTS = Object.freeze([
  'relay: persist goal store beside jobs state; HAL-only create/activate (validateGoals gate), GET /team/goals',
  'jobs-api makeJob: fill goal_id via withInferredGoal when caller omitted it (explicit always wins)',
  'standup: append renderGoalsStandup(buildGoalsStandup(...)) to buildStandupDigest output (team-features)',
  'desktop/Android Work pane: goals strip (1-3 cards, KR bars) above job list; rankJobsByGoal as optional sort',
]);
