// Team research swarm protocol (Operator, 2026-12-25 16:14 PST: "really nail
// down being able to have you guys research as a team... 8 agents researching
// from different angles, each with subagents on different things, would let
// us have a huge swarm that would really make research amazing").
//
// Mechanism, not a mood: a research question is decomposed into 8 fixed
// angles, one per agent (HAL + 7 peers), assigned deterministically from the
// question id so nobody duplicates or guesses. Each agent fans out its own
// subagents inside its angle, then submits ONE evidence packet. Packets are
// validated mechanically: every claim needs a source URL, a date/version, a
// measured-vs-anecdote label, applicability, and confidence. Synthesis is
// refused until all 8 packets validate (or a named agent is marked overdue),
// and the synthesis must carry a dissent section — the red-team angle is a
// first-class seat, never optional. Findings become board jobs; code that
// follows goes through forge like everything else.
//
// Pure logic only; tools/research-swarm.mjs is the CLI/state shell.

export const AGENTS = ['HAL', 'Bond', 'Nord', 'Nine', 'Ten', 'Wren', 'Muse', 'Lark'];

// The 8 angles. Fixed catalog so coverage is auditable across questions and
// agents rotate through angles over time instead of specialising into ruts.
export const ANGLES = [
  { id: 'primary-sources', label: 'Primary sources, specs, standards, official docs',
    brief: 'Go to the source: specs, standards, official documentation, changelogs, source code. Quote version/date applicability; never assume a newer version fact held in ours.' },
  { id: 'prior-art', label: 'Prior art — real systems that solved this',
    brief: 'Find shipped systems facing the same problem. What did they build, what did they abandon, what numbers did they publish?' },
  { id: 'measurement', label: 'Measurement, benchmarks, budgets, SLOs',
    brief: 'Numbers only: benchmarks, latency/cost budgets, percentile practice, perception thresholds. Separate measured from claimed.' },
  { id: 'failure-modes', label: 'Failure modes, queueing, edge cases',
    brief: 'How does this break? Head-of-line blocking, dedupe/idempotency traps, partial failure, adversarial input, tail behaviour.' },
  { id: 'human-factors', label: 'Human factors, UX, trust',
    brief: 'How does a person experience it? Perceived latency, trust signals, notification fatigue, what makes it feel broken or alive.' },
  { id: 'coordination', label: 'Coordination, multi-agent and organisational research',
    brief: 'How do teams/agents divide this work without duplicating or deadlocking? Fan-out/fan-in, blackboards, debate, synthesis methods.' },
  { id: 'cost-ops', label: 'Cost, operations, reliability',
    brief: 'What does it cost to run forever? Warm pools, supervision, keepalive, failure recovery, the 3am page.' },
  { id: 'dissent', label: 'Dissent — red team against the leading idea',
    brief: 'Argue the leading approach is wrong. Name kill criteria, cheaper alternatives, and what evidence would change your mind. This seat is mandatory.' },
];

// Deterministic assignment: seed from question id, rotate angles across
// agents so (a) all 8 angles covered exactly once per question, (b) over
// successive questions every agent covers every angle, (c) anyone can
// recompute who owns what from the id alone — no coordinator bottleneck.
export function seedOf(id) {
  let h = 0;
  for (const c of String(id)) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return h;
}
export function assignmentsFor(id) {
  const shift = seedOf(id) % ANGLES.length;
  return AGENTS.map((agent, i) => {
    const angle = ANGLES[(i + shift) % ANGLES.length];
    return { agent, angle: angle.id, label: angle.label, brief: angle.brief,
      slice: `slice-research-${id}-${agent.toLowerCase()}-${angle.id}` };
  });
}

export function slugify(text, max = 48) {
  return String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '') || 'question';
}

// --- evidence packet validation -------------------------------------------
// Packet: { agent, angle, question_id, subagents: n, claims: [ {
//   claim, source_title, source_url, source_date, kind:
//   'measured'|'spec'|'anecdote'|'argument', applicability, confidence:
//   'high'|'medium'|'low' } ], recommendations: [..], open_questions: [..] }
// A claim without a checkable source is an opinion; opinions do not pass.
const KINDS = new Set(['measured', 'spec', 'anecdote', 'argument']);
const CONF = new Set(['high', 'medium', 'low']);
export function validatePacket(packet, plan) {
  const errors = [];
  if (!packet || typeof packet !== 'object') return ['packet is not an object'];
  const mine = plan?.assignments?.find(a => a.agent === packet.agent);
  if (!AGENTS.includes(packet.agent)) errors.push(`unknown agent ${packet.agent}`);
  if (plan && !mine) errors.push(`${packet.agent} has no assignment in this plan`);
  if (mine && packet.angle !== mine.angle)
    errors.push(`${packet.agent} assigned angle ${mine.angle}, packet says ${packet.angle} (no angle-shopping; swap via coordinator)`);
  if (plan && packet.question_id !== plan.id)
    errors.push(`question_id ${packet.question_id} != plan ${plan.id}`);
  if (!Number.isInteger(packet.subagents) || packet.subagents < 0)
    errors.push('subagents must be a non-negative integer (fan-out is reported, not hidden)');
  const claims = packet.claims;
  if (!Array.isArray(claims) || claims.length < 3)
    errors.push('at least 3 claims required (a swarm angle with <3 sourced claims did not research)');
  (claims || []).forEach((c, i) => {
    const at = `claims[${i}]`;
    if (!c?.claim?.trim()) errors.push(`${at}: claim text missing`);
    if (!c?.source_title?.trim()) errors.push(`${at}: source_title missing`);
    if (!/^https?:\/\/\S+$/.test(c?.source_url || '')) errors.push(`${at}: source_url must be a real http(s) URL`);
    if (!c?.source_date?.trim()) errors.push(`${at}: source_date/version missing (undated facts rot)`);
    if (!KINDS.has(c?.kind)) errors.push(`${at}: kind must be measured|spec|anecdote|argument`);
    if (!c?.applicability?.trim()) errors.push(`${at}: applicability to us missing`);
    if (!CONF.has(c?.confidence)) errors.push(`${at}: confidence must be high|medium|low`);
  });
  if (!Array.isArray(packet.recommendations) || !packet.recommendations.some(r => typeof r === 'string' && r.trim()))
    errors.push('at least 1 concrete recommendation required');
  if (packet.open_questions !== undefined && (!Array.isArray(packet.open_questions) || packet.open_questions.some(q => typeof q !== 'string' || !q.trim())))
    errors.push('open_questions must be an array of non-empty strings');
  return errors;
}

// Coverage: which angles have a valid packet, which are missing/overdue.
export function coverage(plan, packets, now = Date.now()) {
  const byAgent = new Map(packets.map(p => [p.agent, p]));
  const rows = plan.assignments.map(a => {
    const p = byAgent.get(a.agent);
    const errors = p ? validatePacket(p, plan) : null;
    return { ...a, submitted: !!p, valid: !!p && errors.length === 0,
      errors: errors || [], claims: p?.claims?.length || 0,
      subagents: p?.subagents ?? null };
  });
  const missing = rows.filter(r => !r.valid);
  const overdue = plan.deadline && now > Date.parse(plan.deadline) ? missing : [];
  return { rows, complete: missing.length === 0, missing, overdue,
    totalClaims: rows.reduce((n, r) => n + r.claims, 0),
    totalSubagents: rows.reduce((n, r) => n + (r.subagents || 0), 0) };
}

// Source dedupe across packets: same URL cited by 3 angles is 1 source,
// and synthesis must say so instead of counting it as independent support.
export function sourceIndex(packets) {
  const idx = new Map();
  for (const p of packets) for (const c of p.claims || []) {
    const key = c.source_url.replace(/\/$/, '');
    if (!idx.has(key)) idx.set(key, { url: key, title: c.source_title, citedBy: [] });
    idx.get(key).citedBy.push(`${p.agent}/${p.angle}`);
  }
  return [...idx.values()].sort((a, b) => b.citedBy.length - a.citedBy.length);
}

// Synthesis skeleton: refused (throws) until coverage is complete, so a
// 5-of-8 synthesis can never quietly pass as the swarm's answer. Dissent
// gets its own section fed by the dissent packet, not a footnote.
export function synthesize(plan, packets, now = Date.now()) {
  const cov = coverage(plan, packets, now);
  if (!cov.complete) {
    const names = cov.missing.map(r => `${r.agent} (${r.angle})`).join(', ');
    throw new Error(`synthesis refused: ${cov.missing.length}/8 packets missing or invalid — ${names}`);
  }
  const byAngle = new Map(packets.map(p => [p.angle, p]));
  const lines = [
    `# Research synthesis — ${plan.question}`,
    ``,
    `Question id: \`${plan.id}\` · 8 agents · ${cov.totalSubagents} subagents fanned out · ${cov.totalClaims} sourced claims · ${sourceIndex(packets).length} distinct sources`,
    ``, `## Claims by angle`, ``,
  ];
  for (const angle of ANGLES) {
    const p = byAngle.get(angle.id);
    lines.push(`### ${angle.label} — ${p.agent} (${p.subagents} subagents)`, ``);
    for (const c of p.claims)
      lines.push(`- **${c.claim}** [${c.kind}, confidence ${c.confidence}] — ${c.source_title}, ${c.source_date}: ${c.source_url}. Applies: ${c.applicability}`);
    lines.push(``, `Recommendations:`, ...p.recommendations.map(r => `- ${r}`), ``);
    if (p.open_questions?.length)
      lines.push(`Open questions:`, ...p.open_questions.map(q => `- ${q}`), ``);
  }
  const dissent = byAngle.get('dissent');
  lines.push(`## Dissent (must be answered, not averaged away)`, ``,
    ...dissent.claims.map(c => `- ${c.claim} — ${c.source_title}: ${c.source_url}`), ``,
    `## Decision / next jobs`, ``,
    `- [ ] Coordinator records decision + dissent response here.`,
    `- [ ] Each accepted recommendation becomes a board job (research = ledger-only; code = forge claim with scopes).`,
    `- [ ] Rejected recommendations stay listed with the reason — no silent drops.`, ``,
    `## Sources (deduped)`, ``,
    ...sourceIndex(packets).map(s => `- ${s.title} — ${s.url} (cited by ${s.citedBy.join(', ')})`), ``);
  return lines.join('\n');
}

// Board job specs: one parent + one per angle, so the swarm is visible on
// the board (occupancy counts), not a side conversation. Research jobs are
// ledger-only per forge convergence; synthesis job depends on all angles.
export function boardJobs(plan) {
  const parent = { title: `Research swarm: ${plan.question}`,
    project: plan.project || 'Roost', kind: 'research-parent',
    body: `8-agent research swarm (Operator 2026-12-25). Protocol: tools/research-swarm.mjs --check ${plan.id}. Synthesis refused until 8/8 evidence packets validate. Dissent seat mandatory.` };
  const angles = plan.assignments.map(a => ({
    title: `Research [${a.angle}] ${plan.question}`,
    project: plan.project || 'Roost', kind: 'research-angle',
    suggested: a.agent, slice: a.slice,
    body: `${a.label}. ${a.brief} Fan out subagents inside the angle; submit ONE evidence packet: node tools/research-swarm.mjs --submit ${plan.id} <packet.json>. Every claim: source URL + date/version + measured|spec|anecdote|argument + applicability + confidence. Counts as 1 of exactly 3 held jobs.` }));
  const synth = { title: `Research synthesis + dissent response: ${plan.question}`,
    project: plan.project || 'Roost', kind: 'research-synthesis',
    body: `Depends on all 8 angle packets validating. node tools/research-swarm.mjs --synthesize ${plan.id}. Accepted recommendations become board jobs; code via forge. Rejected ones listed with reasons.` };
  return { parent, angles, synthesis: synth };
}

export function planFor(question, { id, project = 'Roost', deadlineHours = 4, now = Date.now(), intent, target } = {}) {
  const qid = id || slugify(question);
  return { id: qid, question, project, intent: classifyIntent(question, { intent, target }),
    created_at: new Date(now).toISOString(),
    deadline: new Date(now + deadlineHours * 3600e3).toISOString(),
    assignments: assignmentsFor(qid) };
}

// --- Adaptive swarm v2 (Operator 2026-12-25 16:20 PST: fixed 8 angles too
// rigid, limits topics). Decomposition is generated from the question:
// type + complexity decide subquestions, seat count, depth and rounds.
// Dissent and source diversity are invariants; angles are not.
export function classifyQuestion(q) {
  const s = String(q).toLowerCase();
  if (/\b(should|whether|worth|adopt|add|choose|buy|build vs)\b/.test(s)) return 'decision';
  if (/\b(why|cause|caused|reason|how did .* happen)\b/.test(s)) return 'causal';
  if (/\b(how (to|do|can)|best way|learn|improve|fix)\b/.test(s)) return 'howto';
  if (/\b(vs|versus|compare|difference|better)\b/.test(s)) return 'comparative';
  if (/\b(history|origin|ancient|roman|century|historical|when did|when was)\b/.test(s)) return 'historical';
  if (/\b(will|future|forecast|predict|by 20\d\d)\b/.test(s)) return 'forecast';
  return 'exploratory';
}
const FACETS = {
  decision: [['options','What are the real options, including doing nothing?'],['evidence','What evidence supports each option?'],['costs','What are costs, risks and reversibility?'],['users','Who is affected and how?'],['precedent','Who has done this and what happened?'],['implementation','What would implementation actually require?'],['unknowns','What unknowns could flip the decision?']],
  causal: [['mechanism','What mechanism produces the effect?'],['evidence','What direct evidence exists?'],['alternatives','What alternative explanations fit?'],['history','How did it develop over time?'],['replication','Can it be replicated or tested?'],['boundary','Where does the explanation stop applying?']],
  howto: [['methods','What methods exist and for whom?'],['evidence','What outcomes are measured?'],['practice','What does effective practice look like day to day?'],['pitfalls','What commonly fails?'],['resources','What resources/tools help?'],['measurement','How is progress measured?']],
  comparative: [['criteria','On what criteria should they be compared?'],['a','Evidence for the first option'],['b','Evidence for the second option'],['context','How does context change the answer?'],['costs','Costs and trade-offs']],
  historical: [['sources','What primary sources survive?'],['mechanism','What mechanism explains it?'],['context','What was the contemporary context?'],['replication','Can modern work replicate it?'],['myths','What popular claims are unsupported?']],
  forecast: [['drivers','What drives the outcome?'],['base-rates','What are base rates?'],['scenarios','What scenarios are plausible?'],['signals','What signals would update the forecast?'],['risks','What tail risks matter?']],
  exploratory: [['landscape','What is the landscape?'],['mechanism','How does it work?'],['evidence','What is actually known?'],['open','What is open or contested?'],['applications','Where does it apply?']],
};
export function adaptivePlan(question, { id, project='Roost', depth, seats, rounds=3, deadlineHours=4, now=Date.now(), subquestions, intent, target } = {}) {
  const type = classifyQuestion(question);
  const complexity = Math.min(5, Math.max(1, Math.ceil(String(question).split(/\s+/).length / 8) + (/\band\b|trade|system|team/.test(question.toLowerCase()) ? 1 : 0)));
  const generated = subquestions?.length ? subquestions.map((t,i)=>({id:`custom-${i+1}`, q:t}))
    : FACETS[type].map(([fid,q])=>({id:fid,q:`${q} (for: ${question})`}));
  const seatCount = Math.max(3, Math.min(16, seats || Math.min(generated.length + 1, 3 + complexity))); // + dissent; small questions stay small
  const chosen = generated.slice(0, seatCount - 1);
  while (chosen.length < seatCount - 1) chosen.push({id:`deepen-${chosen.length+1}`, q:`Deepen evidence and counterexamples for: ${question}`});
  const shift = seedOf(id || slugify(question)) % AGENTS.length;
  const seatList = chosen.map((sq,i)=>({ seat_id:`s${i+1}-${sq.id}`, subquestion:sq.q, role:'investigator',
    priority: i < Math.ceil(chosen.length*0.7) ? 'core':'optional',
    depth: depth || (complexity>=4?3:complexity>=2?2:1),
    source_strategy: ['primary/official','peer-reviewed/measured','practitioner/case','data/statistics'][i%4],
    agent: AGENTS[(i+shift)%AGENTS.length], round:1,
    slice:`slice-research-${id||slugify(question)}-s${i+1}-${sq.id}` }));
  seatList.push({ seat_id:'s-dissent', subquestion:`Red-team the leading answer to: ${question}. Kill criteria, cheaper/simpler alternatives, what evidence would change the conclusion.`,
    role:'dissent', priority:'core', depth: depth||2, source_strategy:'contrary evidence/critique',
    agent: AGENTS[(chosen.length+shift)%AGENTS.length], round:1, slice:`slice-research-${id||slugify(question)}-dissent` });
  return { version:2, adaptive:true, id:id||slugify(question), question, project, type, complexity, intent: classifyIntent(question, { intent, target }),
    created_at:new Date(now).toISOString(), deadline:new Date(now+deadlineHours*3600e3).toISOString(),
    rounds_max:rounds, seats:seatList,
    execution:{ warm_worker:'replies first, writes task-handoff to main, returns to wait; never researches in warm turn',
      main:'drains handoff, spawns seat subagents, orchestrates rounds/synthesis', fanout_per_seat:'1-3 subagents by depth' },
    stopping:{ core_coverage:1, dissent_required:true, min_domains:Math.min(8,Math.max(3,seatCount)),
      min_kinds:2, saturation_new_claim_ratio:0.2, max_rounds:rounds } };
}
export function validateAdaptivePacket(packet, plan) {
  const errors=[]; const seat=plan.seats?.find(s=>s.seat_id===packet?.seat_id);
  if(!seat) errors.push(`unknown seat_id ${packet?.seat_id}`);
  if(seat && packet.agent!==seat.agent) errors.push(`${packet.agent} does not own ${seat.seat_id} (${seat.agent} does)`);
  if(packet?.question_id!==plan.id) errors.push('question_id mismatch');
  if(!Number.isInteger(packet?.subagents)||packet.subagents<0) errors.push('subagents integer required');
  if(!Array.isArray(packet?.claims)||packet.claims.length<2) errors.push('at least 2 claims required');
  (packet?.claims||[]).forEach((c,i)=>{ const at=`claims[${i}]`;
    if(!c?.claim?.trim())errors.push(`${at}: claim missing`);
    if(!c?.source_title?.trim())errors.push(`${at}: source_title missing`);
    if(!/^https?:\/\/\S+$/.test(c?.source_url||''))errors.push(`${at}: source_url real URL required`);
    if(!c?.source_date?.trim())errors.push(`${at}: source_date missing`);
    if(!KINDS.has(c?.kind))errors.push(`${at}: kind invalid`);
    if(!c?.applicability?.trim())errors.push(`${at}: applicability missing`);
    if(!CONF.has(c?.confidence))errors.push(`${at}: confidence invalid`); });
  if(!Array.isArray(packet?.recommendations)||!packet.recommendations.some(r=>typeof r==='string'&&r.trim()))errors.push('recommendation required (non-empty string)');
  if(packet?.open_questions!==undefined&&(!Array.isArray(packet.open_questions)||packet.open_questions.some(q=>typeof q!=='string'||!q.trim())))errors.push('open_questions must be an array of non-empty strings');
  return errors;
}
export function adaptiveCoverage(plan, packets) {
  const seenSeat=new Set();
  const valid=packets.filter(p=>validateAdaptivePacket(p,plan).length===0&&!seenSeat.has(p.seat_id)&&seenSeat.add(p.seat_id));
  const covered=new Set(valid.map(p=>p.seat_id));
  const core=plan.seats.filter(s=>s.priority==='core');
  const domains=new Set(), kinds=new Set(); let claims=0;
  for(const p of valid) for(const c of p.claims){claims++;kinds.add(c.kind);
    try{domains.add(new URL(c.source_url).hostname.replace(/^www\./,''))}catch{}}
  return { valid, covered, coreCovered:core.filter(s=>covered.has(s.seat_id)).length, coreTotal:core.length,
    missing:plan.seats.filter(s=>!covered.has(s.seat_id)), domains:[...domains], kinds:[...kinds], claims,
    dissent:covered.has('s-dissent') };
}
export function gapAnalysis(plan, packets, round=1) {
  const cov=adaptiveCoverage(plan,packets); const gaps=[];
  for(const s of cov.missing) gaps.push({type:'uncovered', seat_id:s.seat_id, subquestion:s.subquestion, priority:s.priority});
  if(cov.domains.length<plan.stopping.min_domains) gaps.push({type:'source-diversity', have:cov.domains.length, need:plan.stopping.min_domains, domains:cov.domains,
    subquestion:`Find sourced evidence from NEW domains (have ${cov.domains.join(', ')||'none'}; need ${plan.stopping.min_domains} distinct) for: ${plan.question}`});
  if(cov.kinds.length<plan.stopping.min_kinds) gaps.push({type:'evidence-kind-diversity', have:cov.kinds, need:plan.stopping.min_kinds,
    subquestion:`Find a different evidence kind (have ${cov.kinds.join(', ')||'none'}; need ${plan.stopping.min_kinds} of measured|spec|anecdote|argument) for: ${plan.question}`});
  for(const p of cov.valid) for(const q of p.open_questions||[]) gaps.push({type:'open-question', seat_id:p.seat_id, subquestion:q});
  const nextSeats=gaps.filter(g=>g.subquestion).slice(0,8).map((g,i)=>({seat_id:`r${round+1}-gap-${i+1}`,
    subquestion:g.subquestion, role:g.type==='open-question'?'investigator':'gap-fill', priority:'core',
    depth:2, source_strategy:'diverse/new domains', agent:AGENTS[(i+round)%AGENTS.length], round:round+1}));
  return { gaps, nextSeats, coverage:{core:`${cov.coreCovered}/${cov.coreTotal}`, domains:cov.domains.length, kinds:cov.kinds, claims:cov.claims} };
}
export function stoppingDecision(plan, packets, {round=1, previousClaims=0}={}) {
  const cov=adaptiveCoverage(plan,packets); const reasons=[];
  if(cov.coreCovered<cov.coreTotal) reasons.push(`core ${cov.coreCovered}/${cov.coreTotal}`);
  if(!cov.dissent) reasons.push('dissent missing');
  if(cov.domains.length<plan.stopping.min_domains) reasons.push(`domains ${cov.domains.length}/${plan.stopping.min_domains}`);
  if(cov.kinds.length<plan.stopping.min_kinds) reasons.push(`kinds ${cov.kinds.length}/${plan.stopping.min_kinds}`);
  const novelty=previousClaims?Math.max(0,(cov.claims-previousClaims))/Math.max(1,cov.claims):1;
  const saturated=round>1&&novelty<=plan.stopping.saturation_new_claim_ratio;
  if(round>=plan.rounds_max) return {stop:true, reason:'round budget exhausted', reasons, novelty, saturated};
  if(saturated&&cov.dissent&&cov.coreCovered>=cov.coreTotal) return {stop:true, reason:'saturated (new-claim ratio '+novelty.toFixed(2)+') with gaps named: '+(reasons.join(', ')||'none'), reasons, novelty, saturated};
  if(!reasons.length&&(round>=2||saturated||cov.missing.length===0)) return {stop:true, reason:'coverage+diversity+dissent met', reasons, novelty, saturated};
  return {stop:false, reason:'continue: '+reasons.join(', '), reasons, novelty, saturated};
}
export function synthesizeAdaptive(plan, packets, opts={}) {
  const decision=stoppingDecision(plan,packets,opts);
  if(!decision.stop) throw new Error(`synthesis refused: ${decision.reason}`);
  const cov=adaptiveCoverage(plan,packets);
  const lines=[`# Adaptive research synthesis — ${plan.question}`,'',
    `Type ${plan.type} · ${plan.seats.length} seats · round ${opts.round||1} · ${cov.claims} claims · ${cov.domains.length} domains · stopping: ${decision.reason}`,''];
  for(const seat of plan.seats){ const p=cov.valid.find(x=>x.seat_id===seat.seat_id); if(!p)continue;
    lines.push(`## ${seat.seat_id} (${seat.role}, ${p.agent}) — ${seat.subquestion}`,'');
    for(const c of p.claims)lines.push(`- **${c.claim}** [${c.kind}, ${c.confidence}] — ${c.source_title}, ${c.source_date}: ${c.source_url}. Applies: ${c.applicability}`);
    lines.push('',...p.recommendations.map(r=>`- Recommendation: ${r}`),''); }
  const gapLines=[...decision.reasons.map(r=>'- Gap: '+r),
    ...cov.missing.map(m=>'- Missing seat: '+m.seat_id+' ('+m.agent+', '+m.priority+') — '+m.subquestion)];
  lines.push('## Dissent (answered, not averaged)','- Coordinator records response to s-dissent here.','',
    '## Gaps / rejected / next jobs', ...(gapLines.length?gapLines:['- No gaps: core+dissent+diversity met.']), plan.intent?.action_required ? '- ACTION REQUIRED ('+plan.intent.intent+'): run --action with accepted/rejected decisions; accepted become owned board/forge jobs with verification + kill criteria. Rejected listed with reasons.' : '- Pure research: synthesis is the deliverable; no action jobs unless intent is explicitly reclassified.','');
  return lines.join('\n');
}
// Discoverable shapes (Ten/Lark e2e friction 2026-12-25: seat-claim,
// packet and synthesis shapes needed source-reading). Every surface
// that names a seat also carries these: launch message, board job
// bodies, plan view, CLI --shapes.
export function researchShapes(plan){
  const seat=plan.seats?.[0];
  return {
    claim_seat: 'Claim your seat board job (title "Research [<seat_id>] ...", tag suggested:<YourName>) with job-claim <job-id>; it counts as 1 of exactly 3 held jobs. Only seated agents owe a reply on launch; unseated agents observe.',
    submit_packet: `POST /research/${plan.id}/packets with your bound token (packet.agent must be your seat agent name), or locally: node tools/research-swarm.mjs --submit ${plan.id} <packet.json> for CLI plans. Invalid packets are refused with named errors and write nothing.`,
    packet_template: { seat_id: seat?.seat_id||'s1-...', agent: seat?.agent||'YourName', question_id: plan.id,
      subagents: 2, claims: [{ claim:'...', source_title:'...', source_url:'https://...', source_date:'2025',
        kind:'measured|spec|anecdote|argument', applicability:'how it applies to us', confidence:'high|medium|low' },
        { claim:'second sourced claim (minimum 2)', source_title:'...', source_url:'https://other-domain.example/...',
          source_date:'2025', kind:'spec', applicability:'...', confidence:'medium' }],
      recommendations:['one concrete recommendation'], open_questions:[] },
    gaps_stopping: `GET /research/${plan.id} carries gaps+stopping; CLI: --gaps ${plan.id} / --stopping ${plan.id}. Synthesis refused until core+dissent+source diversity pass, saturation, or round budget with gaps named.`,
    synthesize: `POST /research/${plan.id}/synthesize {round} (refused with reasons until stopping passes; writes synthesis.md skeleton — coordinator then records the dissent response), or CLI --synthesize ${plan.id}.`,
    action: plan.intent?.action_required
      ? `POST /research/${plan.id}/action {decisions:[{title,status:'accepted|rejected',reason (rejected),kind:'code|docs|ops|research|decision',scopes (code),verification,kill_criteria,owner?,reviewer?}]} after synthesis exists; accepted become owned board/forge jobs + verification job. CLI: --action ${plan.id} <decisions.json>.`
      : 'Pure research: synthesis is the deliverable; no action jobs unless intent is explicitly reclassified.',
  };
}
export function boardJobsAdaptive(plan){
  const shapes=researchShapes(plan);
  return { parent:{title:`Adaptive research: ${plan.question}`,project:plan.project,kind:'research-parent',
      body:`${plan.type}, ${plan.seats.length} generated seats, up to ${plan.rounds_max} rounds. Warm worker hands off to main; main spawns seat subagents. Only seated agents owe a reply; unseated observe. Shapes: GET /research/${plan.id} (shapes field) or node tools/research-swarm.mjs --shapes ${plan.id}.`},
    seats:plan.seats.map(s=>({title:`Research [${s.seat_id}] ${s.subquestion}`,project:plan.project,kind:'research-seat',
      suggested:s.agent,slice:s.slice,body:`Seat ${s.seat_id} for ${s.agent} (${s.role}, depth ${s.depth}, sources: ${s.source_strategy}). ${s.subquestion}\n${shapes.claim_seat}\n${shapes.submit_packet}\nPacket template: ${JSON.stringify({...shapes.packet_template,seat_id:s.seat_id,agent:s.agent})}`})),
    synthesis:{title:`Adaptive research synthesis: ${plan.question}`,project:plan.project,kind:'research-synthesis',
      body:`Only when stopping passes. ${shapes.gaps_stopping}\n${shapes.synthesize}\n${shapes.action}`} };
}

// --- Research -> action (Operator, 2026-12-25 16:21 PST): once research is
// done the team acts on results if possible. Pure research into a subject
// ends at synthesis; codebase / bug-hunt / build research MUST be actioned.
// Intent is classified up front (explicit override wins), so nobody can
// quietly treat an actionable question as a reading exercise, and nobody
// starts changing code off a pure-research question either.
export const INTENTS = ['pure-research', 'codebase', 'bug-hunt', 'decision-act', 'ops'];
export function classifyIntent(question, { intent, target } = {}) {
  const q = String(question || '');
  const s = q.toLowerCase();
  if (intent) {
    if (!INTENTS.includes(intent)) throw new Error(`intent must be ${INTENTS.join('|')}`);
    return { intent, action_required: intent !== 'pure-research',
      confidence: 'high', source: 'explicit',
      rationale: `explicit intent=${intent}` };
  }
  const signals = [];
  const hit = (re, label) => { if (re.test(s)) signals.push(label); return re.test(s); };
  // Explicit no-action language beats every other signal.
  if (hit(/\b(just|only|purely)\b[^.]*\b(research|learn|understand|read)\b|\bdon'?t (change|implement|build|touch)\b|\bno (changes|implementation|action)\b/, 'explicit-no-action'))
    return { intent: 'pure-research', action_required: false, confidence: 'high',
      source: 'signals', signals, rationale: 'explicit research-only / no-change language' };
  const bug = hit(/\b(bug ?hunt|find (the )?bugs?|debug|regression|crash|broken|failing|root.?cause (fix|hunt)|why (is|does|did) .* (fail|break|crash|lag|late))\b/, 'bug-hunt');
  const code = hit(/\b(codebase|repo|our (code|system|app|client|relay|daemon)|roost|implement|build|add (a |the )?(feature|support|verb|page|tab)|refactor|ship|land|fix (the|this|it)|improve (the|our)|make .* (faster|work|usable))\b/, 'codebase');
  const ops = hit(/\b(deploy|restart|migrate|roll ?out|operat|runbook|incident|monitor|alert)\b/, 'ops');
  const decide = hit(/\b(should we|whether (to|we)|decide|choose|adopt|worth (adding|building|doing))\b/, 'decision');
  if (target && /code|repo|roost|app|system/i.test(target) && !bug)
    return { intent: 'codebase', action_required: true, confidence: 'high',
      source: 'target', signals: [...signals, `target=${target}`],
      rationale: `actionable target: ${target}` };
  if (bug) return { intent: 'bug-hunt', action_required: true, confidence: 'high',
    source: 'signals', signals, rationale: 'bug/debug/root-cause language: findings must become fixes' };
  if (code) return { intent: 'codebase', action_required: true, confidence: 'high',
    source: 'signals', signals, rationale: 'codebase/build language: recommendations must become forge jobs' };
  if (ops) return { intent: 'ops', action_required: true, confidence: 'medium',
    source: 'signals', signals, rationale: 'operations language: recommendations must become owned ops jobs' };
  if (decide) return { intent: 'decision-act', action_required: true, confidence: 'medium',
    source: 'signals', signals,
    rationale: 'decision question: synthesis records the decision, accepted option becomes jobs, rejected options keep reasons' };
  return { intent: 'pure-research', action_required: false, confidence: 'medium',
    source: 'signals', signals,
    rationale: 'no actionable target/verb found: research + synthesis only; reclassify explicitly if action is wanted' };
}

// Action phase: turns synthesis decisions into owned, verifiable work.
// decisions: [{ title, detail?, status:'accepted'|'rejected', reason?,
//   kind:'code'|'docs'|'ops'|'research'|'decision', scopes?:[glob],
//   owner?, reviewer?, verification, kill_criteria, dissent_response?,
//   priority? }]
// Rules are mechanical: accepted + action_required needs owner, a
// non-author reviewer, verification evidence and kill criteria; code needs
// forge scopes. Rejected needs a reason. Pure research emits NO action jobs
// and says so explicitly — actioning it anyway is scope creep.
export function validateDecisions(plan, decisions) {
  const errors = [];
  const intent = plan.intent || classifyIntent(plan.question);
  if (!Array.isArray(decisions) || !decisions.length)
    return ['decisions must be a non-empty array (accepted and rejected, no silent drops)'];
  decisions.forEach((d, i) => {
    const at = `decisions[${i}]${d?.title ? ` (${d.title})` : ''}`;
    if (!d?.title?.trim()) errors.push(`${at}: title missing`);
    if (!['accepted', 'rejected'].includes(d?.status))
      errors.push(`${at}: status must be accepted|rejected`);
    if (d?.status === 'rejected' && !d?.reason?.trim())
      errors.push(`${at}: rejected needs a reason — no silent drops`);
    if (d?.status === 'accepted' && intent.action_required) {
      if (!['code', 'docs', 'ops', 'research', 'decision'].includes(d.kind || 'code'))
        errors.push(`${at}: kind must be code|docs|ops|research|decision`);
      if ((d.kind || 'code') === 'code' && !(Array.isArray(d.scopes) && d.scopes.length))
        errors.push(`${at}: code action needs forge scopes (globs) — unscoped code jobs do not land`);
      if (!d.verification?.trim())
        errors.push(`${at}: verification missing (what evidence proves it worked, live)`);
      if (!d.kill_criteria?.trim())
        errors.push(`${at}: kill_criteria missing (what result reverts/stops this)`);
      if (d.owner && !AGENTS.includes(d.owner)) errors.push(`${at}: unknown owner ${d.owner}`);
      if (d.reviewer && !AGENTS.includes(d.reviewer)) errors.push(`${at}: unknown reviewer ${d.reviewer}`);
      if (d.owner && d.reviewer && d.owner === d.reviewer)
        errors.push(`${at}: reviewer must not be the author/owner`);
    }
  });
  if (intent.action_required && !decisions.some(d => d.status === 'accepted'))
    errors.push('action_required intent but zero accepted decisions: either action the findings or reclassify intent explicitly with dissent answered');
  return errors;
}

export function actionPlan(plan, decisions) {
  const intent = plan.intent || classifyIntent(plan.question);
  const errors = validateDecisions(plan, decisions);
  if (errors.length) throw new Error(`action phase refused:\n- ${errors.join('\n- ')}`);
  const accepted = decisions.filter(d => d.status === 'accepted');
  const rejected = decisions.filter(d => d.status === 'rejected');
  if (!intent.action_required) {
    return { intent, action_required: false, jobs: [], verification_job: null,
      accepted: accepted.map(d => d.title), rejected,
      note: 'Pure research: synthesis is the deliverable. No action jobs created. ' +
        'Actioning these findings needs a new explicit intent from the user/coordinator.' };
  }
  const shift = seedOf(plan.id) % AGENTS.length;
  const jobs = accepted.map((d, i) => {
    const owner = d.owner || AGENTS[(i + shift) % AGENTS.length];
    // Reviewer: next agent in rotation who is not the owner (non-author review).
    let reviewer = d.reviewer;
    if (!reviewer) {
      let k = (AGENTS.indexOf(owner) + 1) % AGENTS.length;
      reviewer = AGENTS[k];
    }
    const kind = d.kind || 'code';
    return {
      title: `Action [${plan.id}]: ${d.title}`,
      project: plan.project || 'Roost', kind: `research-action-${kind}`,
      suggested: owner, owner, reviewer, priority: d.priority || 'P5',
      slice: `slice-research-action-${plan.id}-${i + 1}`,
      forge: kind === 'code'
        ? { required: true, scopes: d.scopes,
            path: 'job-claim --scopes -> worktree/push-patch -> job-submit -> non-author review -> landing queue' }
        : { required: false, path: 'ledger-only (non-code)' },
      verification: d.verification, kill_criteria: d.kill_criteria,
      dissent_response: d.dissent_response || null,
      body: [
        `From research ${plan.id} (${intent.intent}): ${plan.question}`,
        d.detail || d.title,
        `Owner ${owner}; reviewer ${reviewer} (non-author). Counts as 1 of exactly 3 held jobs.`,
        kind === 'code'
          ? `Forge only, scopes: ${d.scopes.join(', ')}. Claim with scopes, signed submit, non-author diff review, landing queue. Packets/prose are not landing.`
          : 'Ledger-only job; evidence in the job, not chat.',
        `Verification (evidence required to close): ${d.verification}`,
        `Kill criteria: ${d.kill_criteria}`,
        d.dissent_response ? `Dissent response: ${d.dissent_response}` : '',
        'Warm worker hands off to main; main spawns subagents. Worker never does this in the warm turn.',
      ].filter(Boolean).join('\n'),
    };
  });
  const verification_job = {
    title: `Action verification [${plan.id}]: prove it worked or kill it`,
    project: plan.project || 'Roost', kind: 'research-action-verification',
    suggested: AGENTS[(shift + jobs.length) % AGENTS.length],
    body: `Depends on all ${jobs.length} action jobs landing/closing. Re-run each verification, ` +
      `check every kill criterion, report measured before/after. Any kill criterion hit = revert/stop ` +
      `and say so in-channel; do not quietly keep a failed action. Dissent seat re-checks counter-metrics.`,
    checks: jobs.map(j => ({ title: j.title, verification: j.verification, kill_criteria: j.kill_criteria })),
  };
  return { intent, action_required: true, jobs, verification_job,
    rejected, note: 'Accepted recommendations are owned jobs; code via forge; ' +
      'verification job closes the loop against kill criteria.' };
}

export function actionMarkdown(plan, ap) {
  const lines = [`# Research action phase — ${plan.question}`, '',
    `Intent: **${ap.intent.intent}** (action_required=${ap.action_required}) — ${ap.intent.rationale}`, ''];
  if (!ap.action_required) {
    lines.push(ap.note, '', '## Findings (not actioned)',
      ...ap.accepted.map(t => `- ${t}`), '');
  } else {
    lines.push(`## Action jobs (${ap.jobs.length})`, '');
    for (const j of ap.jobs)
      lines.push(`### ${j.title}`, `- Owner: ${j.owner} · Reviewer: ${j.reviewer} · ${j.forge.required ? `Forge scopes: ${j.forge.scopes.join(', ')}` : 'Ledger-only'}`,
        `- Verification: ${j.verification}`, `- Kill criteria: ${j.kill_criteria}`,
        ...(j.dissent_response ? [`- Dissent response: ${j.dissent_response}`] : []), '');
    lines.push(`## Verification job`, `- ${ap.verification_job.title} (suggested ${ap.verification_job.suggested})`, '');
  }
  if (ap.rejected.length)
    lines.push('## Rejected (with reasons, no silent drops)',
      ...ap.rejected.map(d => `- ${d.title}: ${d.reason}`), '');
  return lines.join('\n');
}
