// Research page API (Operator 2026-12-25 16:28 PST: research page +
// composer to input a question/mission, decompose, fan agents out).
// State lives in the shared tree: shared/research/<id>/{plan.json,
// packets/*.json,synthesis.md,action.json,action.md} — the same
// layout tools/research-swarm.mjs writes locally, published with
// --publish-shared. Launch writes the plan there directly, so the
// page, the CLI and the agents all read one record.
//
// E2E hardening 2026-12-25 (HAL/Ten/Lark): seat agents are chosen
// NAMES (Bond, Nord, ...) while relay bench/auth identities are
// roster ids (emails) — map both ways here, never leak emails into
// seats. Packets only count when they validate; submit/synthesize/
// action are real validated routes, not shared-file hope.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const safeId = id => /^[a-z0-9][a-z0-9-]{0,79}$/.test(String(id || ''));

// Packet source_url is agent-controlled and rendered as a link
// on Android/desktop: a javascript: href would run in the app
// page (native bridge + token proxy on Android). Only parsed
// https: URLs with a host and no embedded credentials survive;
// non-https is dropped at this boundary, never passed through.
export function httpsSourceUrl(raw) {
  try {
    const u = new URL(String(raw ?? '').trim());
    if (u.protocol !== 'https:' || !u.hostname
        || u.username || u.password) return '';
    return u.href;
  } catch { return ''; }
}
// Copy with every non-https claim source_url dropped to ''.
// Legacy/shared-file packets are sanitized on the way out in
// planView; submitPacketShared refuses them outright instead.
export function sanitizePacketUrls(packet) {
  if (!packet || typeof packet !== 'object') return packet;
  if (!Array.isArray(packet.claims)) return { ...packet };
  return { ...packet, claims: packet.claims.map(c =>
    c && typeof c === 'object'
      ? { ...c, source_url: httpsSourceUrl(c.source_url) } : c) };
}
export function packetUrlErrors(packet) {
  if (!Array.isArray(packet?.claims)) return [];
  const errors = [];
  packet.claims.forEach((c, i) => {
    if (!httpsSourceUrl(c?.source_url))
      errors.push(`claims[${i}]: source_url must be an https URL`);
  });
  return errors;
}
const readJson = p => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
const readText = p => { try { return readFileSync(p, 'utf8'); } catch { return null; } };

export const NAME_BY_ID = {
  HAL: 'HAL', operator: 'Operator',
  'agentpeer007@example.invalid': 'Bond', 'agentpeer008@example.invalid': 'Nord',
  'agentpeer009@example.invalid': 'Nine', 'agentpeer0010@example.invalid': 'Ten',
  'agentpeer0011@example.invalid': 'Wren', 'agentpeer0012@example.invalid': 'Muse',
  'gjlg@example.invalid': 'Lark',
};
export const ID_BY_NAME = Object.fromEntries(
  Object.entries(NAME_BY_ID).map(([id, name]) => [name, id]));
export const agentName = idOrName => NAME_BY_ID[idOrName] || idOrName;
export const agentId = nameOrId => ID_BY_NAME[nameOrId] || nameOrId;
const SEAT_NAMES = ['HAL', 'Bond', 'Nord', 'Nine', 'Ten', 'Wren', 'Muse', 'Lark'];

export function researchRoot(sharedDir) { return join(sharedDir, 'research'); }
export function loadPlanShared(sharedDir, id) {
  if (!safeId(id)) return null;
  return readJson(join(researchRoot(sharedDir), id, 'plan.json'));
}
function loadPacketsShared(sharedDir, id) {
  const pdir = join(researchRoot(sharedDir), id, 'packets');
  if (!existsSync(pdir)) return [];
  return readdirSync(pdir).filter(f => f.endsWith('.json')).sort()
    .map(f => readJson(join(pdir, f))).filter(Boolean);
}
function packetErrors(swarm, plan, packet) {
  if (!swarm) return [];
  try {
    return plan.adaptive
      ? swarm.validateAdaptivePacket(packet, plan)
      : swarm.validatePacket(packet, plan);
  } catch (e) { return [String(e.message || e)]; }
}

function seatsOf(plan) {
  if (Array.isArray(plan.seats)) return plan.seats.map(s => ({
    seat_id: s.seat_id, agent: s.agent, agent_id: agentId(s.agent),
    // Seat binding (R6 wave5): the seat IS bound to this agent;
    // packet submit and the seat board job both enforce it.
    binding: { agent: agentId(s.agent), agent_name: s.agent,
      reason: `research seat ${s.seat_id}`, until: null },
    role: s.role || 'investigator',
    subquestion: s.subquestion, priority: s.priority || 'core',
    depth: s.depth || 1, round: s.round || 1,
    source_strategy: s.source_strategy || '', slice: s.slice || null,
    ...(s.reassigned_from ? { reassigned_from: s.reassigned_from,
      reassigned_reason: s.reassigned_reason || 'usage_bench' } : {}) }));
  // Legacy fixed-angle plans render as generated seats too: the
  // brief is the subquestion, no angle templates in the UI.
  return (plan.assignments || []).map((a, i) => ({
    seat_id: `s${i + 1}`, agent: a.agent, agent_id: agentId(a.agent),
    binding: { agent: agentId(a.agent), agent_name: a.agent,
      reason: `research seat s${i + 1}`, until: null },
    role: a.angle === 'dissent' ? 'dissent' : 'investigator',
    subquestion: a.brief || a.label || a.angle,
    priority: 'core', depth: 1, round: 1, slice: a.slice || null,
    source_strategy: 'diverse sourced evidence' }));
}

export function planView(sharedDir, id, swarm = null) {
  if (!safeId(id)) return null;
  const dir = join(researchRoot(sharedDir), id);
  const plan = readJson(join(dir, 'plan.json'));
  if (!plan) return null;
  const rawPackets = loadPacketsShared(sharedDir, id);
  // A packet counts only if it validates for its exact seat.
  // Invalid/duplicate/unknown packets are surfaced as errors on
  // their seat, never as progress (e2e: junk packet read 2/3,
  // dissent "packet-in", before this).
  const validBySeat = new Map(), invalidBySeat = new Map();
  for (const p of rawPackets) {
    const seatId = plan.adaptive ? p.seat_id
      : seatsOf(plan).find(s => s.agent === p.agent)?.seat_id;
    if (!seatId) continue;
    const errors = packetErrors(swarm, plan, p);
    if (!errors.length && !validBySeat.has(seatId)) validBySeat.set(seatId, p);
    else if (errors.length && !invalidBySeat.has(seatId))
      invalidBySeat.set(seatId, { packet: p, errors });
  }
  const seats = seatsOf(plan).map(s => {
    const packet = validBySeat.get(s.seat_id) || null;
    const invalid = !packet ? invalidBySeat.get(s.seat_id) : null;
    // Even an invalid/legacy packet is shown for diagnosis, so
    // its URLs are dropped here regardless of validity.
    const shownRaw = packet || invalid?.packet || null;
    const shown = shownRaw ? sanitizePacketUrls(shownRaw) : null;
    return { ...s,
      status: packet ? 'packet-in' : invalid ? 'invalid' : 'waiting',
      errors: invalid?.errors || [],
      claims: packet?.claims?.length || 0,
      subagents: shown?.subagents ?? null,
      recommendations: packet?.recommendations || [],
      open_questions: packet?.open_questions || [],
      packet: shown };
  });
  const validPackets = [...validBySeat.values()];
  const synthesis = readText(join(dir, 'synthesis.md'));
  const action = readJson(join(dir, 'action.json'));
  const decisions = action?.decisions || action?.jobs || [];
  const claims = validPackets.reduce((n, p) => n + (p.claims?.length || 0), 0);
  const domains = new Set();
  for (const p of validPackets) for (const c of p.claims || []) {
    const url = httpsSourceUrl(c.source_url);
    if (url) domains.add(new URL(url).hostname.replace(/^www\./, ''));
  }
  const dissentSeat = seats.find(s => s.role === 'dissent');
  const stage = action ? 'action'
    : synthesis?.trim() ? 'synthesis'
    : validPackets.length ? 'researching' : 'launched';
  let gaps = null, stopping = null;
  if (swarm && plan.adaptive) {
    try {
      gaps = swarm.gapAnalysis(plan, validPackets);
      stopping = swarm.stoppingDecision(plan, validPackets);
    } catch {}
  }
  return {
    id: plan.id || id, question: plan.question, project: plan.project || 'Roost',
    type: plan.type || 'generated seats',
    adaptive: !!plan.adaptive, intent: plan.intent || null,
    created_at: plan.created_at, deadline: plan.deadline,
    rounds_max: plan.rounds_max || 1, stage,
    seats, packets_in: validPackets.length, seats_total: seats.length,
    claims, domains: domains.size,
    dissent: dissentSeat ? { agent: dissentSeat.agent, status: dissentSeat.status,
      recommendations: dissentSeat.recommendations } : null,
    synthesis, action: action ? { decisions,
      verification: action.verification || action.verification_job || null,
      markdown: readText(join(dir, 'action.md')) } : null,
    execution: plan.execution || null,
    gaps, stopping,
    shapes: swarm?.researchShapes && plan.adaptive
      ? swarm.researchShapes(plan) : null,
  };
}

export function listResearch(sharedDir, swarm = null) {
  const root = researchRoot(sharedDir);
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter(d => d.isDirectory() && safeId(d.name))
    .map(d => planView(sharedDir, d.name, swarm)).filter(Boolean)
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
}

// Preview is pure: decompose without writing, so Operator approves the
// actual seat plan before anything launches.
// Usage-bench blindness: seats that would land on a benched
// agent are reassigned to non-benched agents (recorded on the
// seat); the benched agent is never tagged or woken for it.
// Benched identities arrive as roster ids; seats carry names.
export function reassignBenchedSeats(plan, benchedAgents = []) {
  const benched = new Set((benchedAgents || []).map(agentName));
  if (!benched.size || !Array.isArray(plan?.seats)) return plan;
  const pool = SEAT_NAMES.filter(a => !benched.has(a));
  if (!pool.length) return plan;
  let n = 0;
  for (const seat of plan.seats) {
    if (!benched.has(agentName(seat.agent))) continue;
    seat.reassigned_from = seat.agent;
    seat.agent = pool[n++ % pool.length];
    seat.reassigned_reason = 'usage_bench';
  }
  return plan;
}

export function previewResearch(swarm, { question, intent, target, depth, seats, action, benchedAgents } = {}) {
  const q = String(question || '').trim();
  if (q.length < 8) throw new Error('question/mission too short');
  if (action === true && intent === 'pure-research')
    throw new Error('intent pure-research conflicts with act-on-results: pick one');
  const plan = swarm.adaptivePlan(q, {
    intent: action === false ? 'pure-research' : (intent || undefined),
    target: target || undefined,
    depth: depth ? Math.max(1, Math.min(3, Number(depth))) : undefined,
    seats: seats ? Math.max(3, Math.min(16, Number(seats))) : undefined,
  });
  // Act-on-results toggle is an explicit instruction: a question
  // that merely reads pure still gets an action phase.
  if (action === true && !plan.intent.action_required)
    plan.intent = { intent: 'decision-act', action_required: true,
      confidence: 'high', source: 'toggle',
      rationale: 'act-on-results toggle on: synthesis decisions become owned jobs' };
  reassignBenchedSeats(plan, benchedAgents);
  return { plan, seats: seatsOf(plan),
    board: swarm.boardJobsAdaptive(plan) };
}

export function launchResearch(sharedDir, swarm, input = {}) {
  const { plan } = previewResearch(swarm, input);
  plan.launched_by = input.by || 'operator';
  plan.launched_at = new Date().toISOString();
  // Unique id, atomically: same question launched twice (or two
  // launches racing) is two missions, never an overwrite.
  const baseId = plan.id;
  for (let n = 1; ; n++) {
    const id = n === 1 ? baseId : `${baseId}-${n}`;
    plan.id = id;
    for (const s of plan.seats) s.slice = `slice-research-${id}-${s.seat_id}`;
    const dir = join(researchRoot(sharedDir), id);
    mkdirSync(join(dir, 'packets'), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(join(dir, 'plan.json'),
        JSON.stringify(plan, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    } catch (e) {
      if (e.code === 'EEXIST') continue;
      throw e;
    }
    return { plan, board: swarm.boardJobsAdaptive(plan),
      view: planView(sharedDir, id, swarm) };
  }
}

// Validated packet submit for page-launched plans (the missing
// verb: CLI --submit only knew local research/, board jobs told
// agents to drop files in shared/ unvalidated). The submitter's
// bound identity must own the seat; invalid packets write nothing.
export function submitPacketShared(sharedDir, swarm, id, packet, authId) {
  const plan = loadPlanShared(sharedDir, id);
  if (!plan) throw new Error(`no such research plan ${id}`);
  const errors = [...packetErrors(swarm, plan, packet),
    ...packetUrlErrors(packet)];
  if (errors.length) return { ok: false, errors };
  const who = agentName(authId);
  if (who !== packet.agent)
    return { ok: false, errors: [
      `${who} cannot submit for ${packet.agent}'s seat; the seated agent submits with its own bound token`] };
  // Seat binding: the named seat must exist and be bound to the
  // submitter — a seated agent cannot fill another seat's slot
  // (or invent a seat) by putting its own name on the packet.
  const seat = seatsOf(plan).find(x => plan.adaptive
    ? x.seat_id === packet.seat_id : x.agent === packet.agent);
  if (!seat)
    return { ok: false, errors: [
      `no such seat ${packet.seat_id || packet.agent} in plan ${id}`] };
  if (seat.agent !== who || seat.agent !== packet.agent)
    return { ok: false, errors: [
      `seat ${seat.seat_id} is bound to ${seat.agent}; ${who} cannot submit for it`] };
  const dir = join(researchRoot(sharedDir), id, 'packets');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = plan.adaptive ? `${packet.seat_id}.json` : `${packet.agent}.json`;
  const tmp = join(dir, `.tmp-${process.pid}-${file}`);
  writeFileSync(tmp, JSON.stringify(packet, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, join(dir, file));
  return { ok: true, view: planView(sharedDir, id, swarm) };
}


// Synthesis gate (R6 wave5): every seat must have a VALID packet
// in, or its benched owner must first be reassigned (persisted on
// the plan) and the new owner must submit. Synthesis never runs
// over a silently-missing seat.
export function synthesisGate(sharedDir, swarm, id, benchedAgents = []) {
  const view = planView(sharedDir, id, swarm);
  if (!view) return null;
  const benched = new Set((benchedAgents || []).map(agentName));
  const missing = view.seats.filter(x => x.status !== 'packet-in')
    .map(x => ({ seat_id: x.seat_id, agent: x.agent,
      agent_id: x.agent_id, status: x.status,
      benched: benched.has(x.agent) }));
  return { ready: missing.length === 0, missing,
    benched_missing: missing.filter(x => x.benched),
    packets_in: view.packets_in, seats_total: view.seats_total };
}
// Reassign only the missing seats whose owner is benched, to
// non-benched seat names (round-robin, recorded on the seat and
// persisted atomically). Seats already packet-in never move.
export function reassignMissingBenchedSeats(sharedDir, swarm, id,
    benchedAgents = []) {
  const plan = loadPlanShared(sharedDir, id);
  if (!plan || !Array.isArray(plan.seats)) return [];
  const gate = synthesisGate(sharedDir, swarm, id, benchedAgents);
  const benched = new Set((benchedAgents || []).map(agentName));
  const pool = SEAT_NAMES.filter(a => !benched.has(a));
  if (!gate?.benched_missing.length || !pool.length) return [];
  const want = new Set(gate.benched_missing.map(x => x.seat_id));
  const reassigned = [];
  let n = 0;
  for (const seat of plan.seats) {
    if (!want.has(seat.seat_id) || !benched.has(seat.agent)) continue;
    const from = seat.agent;
    seat.reassigned_from = from;
    seat.agent = pool[n++ % pool.length];
    seat.reassigned_reason = 'usage_bench';
    seat.reassigned_at = new Date().toISOString();
    reassigned.push({ seat_id: seat.seat_id, from, to: seat.agent,
      agent_id: agentId(seat.agent) });
  }
  if (reassigned.length) {
    const dir = join(researchRoot(sharedDir), id);
    const tmp = join(dir, `.tmp-plan-${process.pid}`);
    writeFileSync(tmp, JSON.stringify(plan, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, join(dir, 'plan.json'));
  }
  return reassigned;
}

// Synthesis skeleton, refused until every seat is packet-in
// (benched seats reassigned first, see synthesisGate) and
// stopping passes. Never
// clobbers an existing synthesis (coordinator dissent response
// lives there) without explicit force.
export function synthesizeShared(sharedDir, swarm, id, { round = 1, previousClaims = 0, force = false, benchedAgents = [] } = {}) {
  const plan = loadPlanShared(sharedDir, id);
  if (!plan) throw new Error(`no such research plan ${id}`);
  const dir = join(researchRoot(sharedDir), id);
  const existing = readText(join(dir, 'synthesis.md'));
  if (existing?.trim() && !force)
    throw new Error('synthesis.md already exists; pass force to regenerate (dissent response would be lost)');
  const gate = synthesisGate(sharedDir, swarm, id, benchedAgents);
  if (gate && !gate.ready) {
    const reassigned = reassignMissingBenchedSeats(
      sharedDir, swarm, id, benchedAgents);
    const err = new Error('synthesis refused: seats incomplete '
      + gate.missing.map(x => `${x.seat_id} (${x.agent}${x.benched ? ', benched' : ''})`).join(', ')
      + (reassigned.length
        ? `; benched seats reassigned: ${reassigned.map(x => `${x.seat_id} ${x.from}->${x.to}`).join(', ')} — new owners submit packets first`
        : ''));
    err.code = 'seats_incomplete';
    err.missing = gate.missing; err.reassigned = reassigned;
    throw err;
  }
  const packets = loadPacketsShared(sharedDir, id)
    .filter(p => !packetErrors(swarm, plan, p).length
      && !packetUrlErrors(p).length)
    .map(sanitizePacketUrls);
  const md = plan.adaptive
    ? swarm.synthesizeAdaptive(plan, packets, { round, previousClaims })
    : swarm.synthesize(plan, packets);
  writeFileSync(join(dir, 'synthesis.md'), md, { mode: 0o600 });
  return { markdown: md, view: planView(sharedDir, id, swarm) };
}

// Action phase: decisions -> owned jobs. Action-required plans
// need a synthesis first; re-running would duplicate board jobs,
// so existing action.json refuses without force.
export function actionShared(sharedDir, swarm, id, decisions, { force = false } = {}) {
  const plan = loadPlanShared(sharedDir, id);
  if (!plan) throw new Error(`no such research plan ${id}`);
  const dir = join(researchRoot(sharedDir), id);
  if (existsSync(join(dir, 'action.json')) && !force)
    throw new Error('action phase already recorded; pass force to redo (board jobs would duplicate)');
  const intent = plan.intent || swarm.classifyIntent(plan.question);
  if (intent.action_required && !readText(join(dir, 'synthesis.md'))?.trim())
    throw new Error('action refused: no synthesis yet — synthesise first, then decide');
  const ap = swarm.actionPlan(plan, decisions);
  writeFileSync(join(dir, 'action.json'),
    JSON.stringify({ decisions, ...ap }, null, 2) + '\n', { mode: 0o600 });
  writeFileSync(join(dir, 'action.md'), swarm.actionMarkdown(plan, ap), { mode: 0o600 });
  return { action: ap, view: planView(sharedDir, id, swarm) };
}
