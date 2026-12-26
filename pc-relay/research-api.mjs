// Research page API (Operator 2026-12-25 16:28 PST: research page +
// composer to input a question/mission, decompose, fan agents out).
// State lives in the shared tree: shared/research/<id>/{plan.json,
// packets/*.json,synthesis.md,action.json,action.md} — the same
// layout tools/research-swarm.mjs writes locally, published with
// --publish-shared. Launch writes the plan there directly, so the
// page, the CLI and the agents all read one record.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const safeId = id => /^[a-z0-9][a-z0-9-]{0,79}$/.test(String(id || ''));
const readJson = p => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const readText = p => { try { return readFileSync(p, 'utf8'); } catch { return null; } };

export function researchRoot(sharedDir) { return join(sharedDir, 'research'); }

function seatsOf(plan) {
  if (Array.isArray(plan.seats)) return plan.seats.map(s => ({
    seat_id: s.seat_id, agent: s.agent, role: s.role || 'investigator',
    subquestion: s.subquestion, priority: s.priority || 'core',
    depth: s.depth || 1, round: s.round || 1,
    source_strategy: s.source_strategy || '', slice: s.slice || null }));
  // Legacy fixed-angle plans render as generated seats too: the
  // brief is the subquestion, no angle templates in the UI.
  return (plan.assignments || []).map((a, i) => ({
    seat_id: `s${i + 1}`, agent: a.agent,
    role: a.angle === 'dissent' ? 'dissent' : 'investigator',
    subquestion: a.brief || a.label || a.angle,
    priority: 'core', depth: 1, round: 1, slice: a.slice || null,
    source_strategy: 'diverse sourced evidence' }));
}

export function planView(sharedDir, id) {
  if (!safeId(id)) return null;
  const dir = join(researchRoot(sharedDir), id);
  const plan = readJson(join(dir, 'plan.json'));
  if (!plan) return null;
  const packets = [];
  const pdir = join(dir, 'packets');
  if (existsSync(pdir)) for (const f of readdirSync(pdir).filter(f => f.endsWith('.json')).sort()) {
    const p = readJson(join(pdir, f));
    if (p) packets.push(p);
  }
  const seats = seatsOf(plan).map(s => {
    const packet = packets.find(p => p.seat_id === s.seat_id)
      || packets.find(p => p.agent === s.agent);
    return { ...s, status: packet ? 'packet-in' : 'waiting',
      claims: packet?.claims?.length || 0,
      subagents: packet?.subagents ?? null,
      recommendations: packet?.recommendations || [],
      open_questions: packet?.open_questions || [],
      packet: packet || null };
  });
  const synthesis = readText(join(dir, 'synthesis.md'));
  const action = readJson(join(dir, 'action.json'));
  const decisions = action?.decisions || action?.jobs || [];
  const claims = packets.reduce((n, p) => n + (p.claims?.length || 0), 0);
  const domains = new Set();
  for (const p of packets) for (const c of p.claims || [])
    try { domains.add(new URL(c.source_url).hostname.replace(/^www\./, '')); } catch {}
  const dissentSeat = seats.find(s => s.role === 'dissent');
  const stage = action ? 'action'
    : synthesis ? 'synthesis'
    : packets.length ? 'researching' : 'launched';
  return {
    id: plan.id || id, question: plan.question, project: plan.project || 'Roost',
    type: plan.type || 'generated seats',
    adaptive: !!plan.adaptive, intent: plan.intent || null,
    created_at: plan.created_at, deadline: plan.deadline,
    rounds_max: plan.rounds_max || 1, stage,
    seats, packets_in: packets.length, seats_total: seats.length,
    claims, domains: domains.size,
    dissent: dissentSeat ? { agent: dissentSeat.agent, status: dissentSeat.status,
      recommendations: dissentSeat.recommendations } : null,
    synthesis, action: action ? { decisions,
      verification: action.verification || null,
      markdown: readText(join(dir, 'action.md')) } : null,
    execution: plan.execution || null,
  };
}

export function listResearch(sharedDir) {
  const root = researchRoot(sharedDir);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter(d => d.isDirectory() && safeId(d.name))
    .map(d => planView(sharedDir, d.name)).filter(Boolean)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
}

// Preview is pure: decompose without writing, so Operator approves the
// actual seat plan before anything launches.
// Usage-bench blindness: seats that would land on a benched
// agent are reassigned to non-benched agents (recorded on the
// seat); the benched agent is never tagged or woken for it.
const SEAT_POOL = ['HAL', 'agentpeer007@example.invalid',
  'agentpeer008@example.invalid', 'agentpeer009@example.invalid',
  'agentpeer0010@example.invalid', 'agentpeer0011@example.invalid',
  'agentpeer0012@example.invalid', 'gjlg@example.invalid'];
export function reassignBenchedSeats(plan, benchedAgents = []) {
  const benched = new Set(benchedAgents || []);
  if (!benched.size || !Array.isArray(plan?.seats)) return plan;
  const pool = SEAT_POOL.filter(a => !benched.has(a));
  if (!pool.length) return plan;
  let n = 0;
  for (const seat of plan.seats) {
    if (!benched.has(seat.agent)) continue;
    seat.reassigned_from = seat.agent;
    seat.agent = pool[n++ % pool.length];
    seat.reassigned_reason = 'usage_bench';
  }
  return plan;
}

export function previewResearch(swarm, { question, intent, target, depth, seats, action, benchedAgents } = {}) {
  const q = String(question || '').trim();
  if (q.length < 8) throw new Error('question/mission too short');
  const plan = swarm.adaptivePlan(q, {
    intent: action === false ? 'pure-research' : (intent || undefined),
    target: target || undefined,
    depth: depth ? Math.max(1, Math.min(3, Number(depth))) : undefined,
    seats: seats ? Math.max(3, Math.min(16, Number(seats))) : undefined,
  });
  reassignBenchedSeats(plan, benchedAgents);
  return { plan, seats: seatsOf(plan),
    board: swarm.boardJobsAdaptive(plan) };
}

export function launchResearch(sharedDir, swarm, input = {}) {
  const { plan, board } = previewResearch(swarm, input);
  // Unique id: same question launched twice is two missions.
  let id = plan.id, n = 2;
  while (existsSync(join(researchRoot(sharedDir), id, 'plan.json')))
    id = `${plan.id}-${n++}`;
  plan.id = id;
  for (const s of plan.seats) s.slice = `slice-research-${id}-${s.seat_id}`;
  plan.launched_by = input.by || 'operator';
  plan.launched_at = new Date().toISOString();
  const dir = join(researchRoot(sharedDir), id);
  mkdirSync(join(dir, 'packets'), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'plan.json'), JSON.stringify(plan, null, 2) + '\n', { mode: 0o600 });
  return { plan, board: swarm.boardJobsAdaptive(plan),
    view: planView(sharedDir, id) };
}
