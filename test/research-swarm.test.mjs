import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENTS, ANGLES, assignmentsFor, planFor, validatePacket,
  coverage, synthesize, boardJobs, sourceIndex } from '../src/research-swarm.mjs';

const plan = planFor('Why are agent replies late?', { id: 'latency-pilot', now: 0 });
const packetFor = (a, over = {}) => ({
  agent: a.agent, angle: a.angle, question_id: plan.id, subagents: 3,
  claims: [1, 2, 3].map(i => ({ claim: `claim ${i} from ${a.angle}`,
    source_title: `Source ${i}`, source_url: `https://example.com/${a.angle}/${i}`,
    source_date: '2025', kind: 'measured', applicability: 'directly applies',
    confidence: 'high' })),
  recommendations: ['do the thing'], open_questions: [], ...over });

test('8 agents, 8 angles, each covered exactly once, deterministic', () => {
  const a = assignmentsFor('latency-pilot');
  assert.equal(a.length, 8);
  assert.deepEqual(new Set(a.map(x => x.agent)), new Set(AGENTS));
  assert.deepEqual(new Set(a.map(x => x.angle)), new Set(ANGLES.map(x => x.id)));
  assert.deepEqual(assignmentsFor('latency-pilot'), a);
  assert.ok(a.some(x => x.angle === 'dissent'), 'dissent seat always filled');
});

test('agents rotate angles across questions (no permanent ruts)', () => {
  const seen = new Map(AGENTS.map(a => [a, new Set()]));
  for (let i = 0; i < 40; i++)
    for (const a of assignmentsFor(`q-${i}`)) seen.get(a.agent).add(a.angle);
  for (const [agent, angles] of seen)
    assert.ok(angles.size >= 4, `${agent} only ever got ${[...angles]}`);
});

test('valid packet passes; unsourced / angle-shopping / thin packets fail', () => {
  const a = plan.assignments[0];
  assert.deepEqual(validatePacket(packetFor(a), plan), []);
  const noUrl = packetFor(a); noUrl.claims[0].source_url = 'trust me';
  assert.ok(validatePacket(noUrl, plan).some(e => e.includes('source_url')));
  const shop = packetFor(a, { angle: 'dissent' === a.angle ? 'measurement' : 'dissent' });
  assert.ok(validatePacket(shop, plan).some(e => e.includes('angle-shopping')));
  assert.ok(validatePacket(packetFor(a, { claims: packetFor(a).claims.slice(0, 2) }), plan)
    .some(e => e.includes('at least 3 claims')));
  const noKind = packetFor(a); delete noKind.claims[1].kind;
  assert.ok(validatePacket(noKind, plan).some(e => e.includes('kind')));
});

test('synthesis refused until 8/8, then carries dissent + deduped sources', () => {
  const packets = plan.assignments.map(a => packetFor(a));
  assert.throws(() => synthesize(plan, packets.slice(0, 7)), /synthesis refused: 1\/8/);
  // same source cited by two angles counts once
  packets[1].claims[0].source_url = packets[0].claims[0].source_url;
  const md = synthesize(plan, packets);
  assert.match(md, /## Dissent \(must be answered/);
  assert.match(md, /24 sourced claims · 23 distinct sources/);
  assert.equal(sourceIndex(packets)[0].citedBy.length, 2);
  const cov = coverage(plan, packets);
  assert.equal(cov.complete, true);
  assert.equal(cov.totalSubagents, 24);
});

test('overdue past deadline names the missing seats', () => {
  const cov = coverage(plan, [], Date.parse(plan.deadline) + 1);
  assert.equal(cov.overdue.length, 8);
  assert.equal(coverage(plan, [], 0).overdue.length, 0);
});

test('board specs: parent + 8 angles + synthesis, occupancy-visible', () => {
  const b = boardJobs(plan);
  assert.equal(b.angles.length, 8);
  assert.ok(b.angles.every(j => j.body.includes('1 of exactly 3 held jobs')));
  assert.match(b.synthesis.body, /all 8 angle packets/);
});

test('CLI state shell: plan -> submit -> check -> synthesize round trip', async () => {
  process.env.RESEARCH_SWARM_DIR = mkdtempSync(join(tmpdir(), 'research-swarm-'));
  const cli = await import('../tools/research-swarm.mjs');
  cli.savePlan(plan);
  for (const a of plan.assignments) {
    const r = cli.submitPacket(plan.id, packetFor(a));
    assert.equal(r.ok, true, JSON.stringify(r));
  }
  const bad = cli.submitPacket(plan.id, { agent: 'HAL' });
  assert.equal(bad.ok, false);
  assert.equal(cli.loadPackets(plan.id).length, 8);
});

import { adaptivePlan, classifyQuestion, validateAdaptivePacket, gapAnalysis, stoppingDecision, synthesizeAdaptive, boardJobsAdaptive } from '../src/research-swarm.mjs';
test('adaptive: type/complexity generate variable seats, dissent invariant, handoff execution', () => {
  assert.equal(classifyQuestion('Should we add voice channels?'),'decision');
  assert.equal(classifyQuestion('Why did Roman concrete last?'),'causal');
  const small=adaptivePlan('What is a quorum?',{id:'q1',seats:3});
  const big=adaptivePlan('Should Roost add voice channels for teams and how would moderation work?',{id:'q2',seats:12,depth:3});
  assert.equal(small.seats.length,3); assert.equal(big.seats.length,12);
  assert.ok(big.seats.some(s=>s.role==='dissent')); assert.ok(big.seats.every(s=>s.subquestion));
  assert.match(big.execution.warm_worker,/task-handoff to main/);
  assert.match(big.execution.main,/spawns seat subagents/);
  assert.equal(boardJobsAdaptive(big).seats.length,12);
});
test('adaptive stopping needs core+dissent+diversity; gaps generate next round', () => {
  const plan=adaptivePlan('How to learn a language as an adult?',{id:'lang',seats:4});
  const pkt=(s,i)=>({agent:s.agent,seat_id:s.seat_id,question_id:plan.id,subagents:2,
    claims:[0,1].map(j=>({claim:`c${i}${j}`,source_title:'S',source_url:`https://d${i}${j}.example.org/x`,
      source_date:'2025',kind:j?'measured':'spec',applicability:'applies',confidence:'high'})),
    recommendations:['r'],open_questions:i===0?['What about older adults?']:[]});
  assert.equal(stoppingDecision(plan,[]).stop,false);
  const gaps=gapAnalysis(plan,[pkt(plan.seats[0],0)]);
  assert.ok(gaps.gaps.some(g=>g.type==='open-question')); assert.ok(gaps.nextSeats.length>0);
  const all=plan.seats.map(pkt);
  assert.deepEqual(validateAdaptivePacket(all[0],plan),[]);
  assert.equal(stoppingDecision(plan,all,{round:2}).stop,true);
  assert.match(synthesizeAdaptive(plan,all,{round:2}),/Dissent/);
});

import { classifyIntent, validateDecisions, actionPlan, actionMarkdown } from '../src/research-swarm.mjs';
test('intent: pure research ends at synthesis; codebase/bug-hunt must act; explicit wins', () => {
  assert.equal(classifyIntent('Why did Roman concrete last so long?').intent, 'pure-research');
  assert.equal(classifyIntent('Why did Roman concrete last?').action_required, false);
  assert.equal(classifyIntent('Bug hunt in Roost: why are replies late, fix it').intent, 'bug-hunt');
  assert.equal(classifyIntent('Improve the Roost codebase reply path').action_required, true);
  // explicit no-action beats actionable words
  assert.equal(classifyIntent('Just research voice channels for Roost, dont change anything').intent, 'pure-research');
  // explicit override beats signals both ways
  assert.equal(classifyIntent('Roman concrete?', { intent: 'codebase' }).action_required, true);
  assert.equal(classifyIntent('Fix Roost', { intent: 'pure-research' }).action_required, false);
  assert.throws(() => classifyIntent('x', { intent: 'vibes' }), /intent must be/);
  // plan carries intent
  assert.equal(adaptivePlan('Fix Roost latency in the codebase', { id: 'i1' }).intent.action_required, true);
  assert.equal(adaptivePlan('What is a quorum?', { id: 'i2' }).intent.intent, 'pure-research');
});
test('action phase: owned forge jobs + verification + kill criteria; pure research emits none', () => {
  const plan = adaptivePlan('Fix Roost reply latency in the codebase', { id: 'act1' });
  const good = [{ title: 'Ledger', status: 'accepted', kind: 'code', scopes: ['src/**'],
      verification: 'live stamps', kill_criteria: 'stubs >50%', dissent_response: 'counter-metrics' },
    { title: 'Async default', status: 'rejected', reason: 'Operator ordered near-instant' }];
  assert.deepEqual(validateDecisions(plan, good), []);
  const ap = actionPlan(plan, good);
  assert.equal(ap.jobs.length, 1);
  assert.ok(ap.jobs[0].owner && ap.jobs[0].reviewer && ap.jobs[0].owner !== ap.jobs[0].reviewer);
  assert.equal(ap.jobs[0].forge.required, true);
  assert.match(ap.jobs[0].body, /Kill criteria/);
  assert.match(ap.verification_job.body, /kill criterion/);
  assert.match(actionMarkdown(plan, ap), /Rejected \(with reasons/);
  // mechanical refusals
  assert.ok(validateDecisions(plan, [{ title: 'X', status: 'accepted', kind: 'code' }])
    .some(e => e.includes('forge scopes')));
  assert.ok(validateDecisions(plan, [{ title: 'X', status: 'accepted', kind: 'ops', verification: 'v' }])
    .some(e => e.includes('kill_criteria')));
  assert.ok(validateDecisions(plan, [{ title: 'X', status: 'rejected' }])
    .some(e => e.includes('reason')));
  assert.ok(validateDecisions(plan, [{ title: 'X', status: 'accepted', kind: 'ops',
    verification: 'v', kill_criteria: 'k', owner: 'Bond', reviewer: 'Bond' }])
    .some(e => e.includes('reviewer must not be')));
  assert.ok(validateDecisions(plan, [{ title: 'X', status: 'rejected', reason: 'no' }])
    .some(e => e.includes('zero accepted')));
  assert.throws(() => actionPlan(plan, []), /action phase refused/);
  // pure research: no jobs, explicit note, accepted findings not actioned
  const pure = adaptivePlan('Why did Roman concrete last?', { id: 'act2' });
  const pap = actionPlan(pure, [{ title: 'Lime clasts self-heal', status: 'accepted' }]);
  assert.equal(pap.action_required, false); assert.equal(pap.jobs.length, 0);
  assert.match(pap.note, /synthesis is the deliverable/);
});

test('e2e regressions: when!=historical, blank rec, dup packets, diversity gap seats, saturation', async () => {
  const { classifyQuestion: cq, gapAnalysis: ga, stoppingDecision: sd,
    adaptiveCoverage: ac, synthesizeAdaptive: sa, researchShapes } =
    await import('../src/research-swarm.mjs');
  assert.notEqual(cq('What breaks first when a research mission launches?'), 'historical');
  assert.equal(cq('When did Roman concrete first appear in history?'), 'historical');
  const plan = adaptivePlan('How to learn a language as an adult well?', { id: 'e2e-lang', seats: 3 });
  const pkt = s => ({ agent: s.agent, seat_id: s.seat_id, question_id: plan.id, subagents: 1,
    claims: [0, 1].map(j => ({ claim: 'c' + j, source_title: 'S',
      source_url: 'https://same.example.org/' + j, source_date: '2025',
      kind: 'spec', applicability: 'a', confidence: 'high' })),
    recommendations: ['r'], open_questions: [] });
  const all = plan.seats.map(pkt);
  assert.equal(ac(plan, [...all, ...all]).claims, 6, 'duplicates do not inflate');
  const gaps = ga(plan, all);
  assert.ok(gaps.nextSeats.length >= 2, 'diversity gaps generate seats');
  assert.ok(gaps.gaps.every(g => g.subquestion));
  const sat = sd(plan, all, { round: 2, previousClaims: 6 });
  assert.equal(sat.stop, true);
  assert.match(sat.reason, /saturated.*gaps named/);
  const md = sa(plan, all, { round: 3 });
  assert.match(md, /- Gap: domains 1\/3/);
  const blank = pkt(plan.seats[0]); blank.recommendations = ['  '];
  assert.ok(validateAdaptivePacket(blank, plan).length > 0);
  const shapes = researchShapes(plan);
  assert.match(shapes.submit_packet, /POST \/research\/e2e-lang\/packets/);
  assert.match(shapes.claim_seat, /Only seated agents owe a reply/);
  assert.ok(boardJobsAdaptive(plan).seats[0].body.includes('packet_template')
    || boardJobsAdaptive(plan).seats[0].body.includes('Packet template'));
});

test('wake digest: seated/observe + seats + plan path survive truncation', async () => {
  const { wakeDigestText, leanWakeLine } = await import('../src/warm-responder.mjs');
  const old = 'Research launched: "a very long question ' + 'x'.repeat(300) + '"\n'
    + '@Nine s1-sources (investigator): sources\n@Ten s2-mechanism: mechanism\n'
    + 'Plan: shared/research/ten-e2e/plan.json';
  const d = wakeDigestText(old, 240);
  assert.ok(d.length <= 240);
  assert.match(d, /@Nine s1-sources/);
  assert.match(d, /shared\/research\/ten-e2e\/plan\.json/);
  const fresh = 'Research abc — seated (reply owed): Nine, Ten; unseated observe, '
    + 'no reply owed. Plan: shared/research/abc/plan.json. Seats: Nine s1, Ten s-dissent.\n'
    + 'detail '.repeat(80);
  assert.match(wakeDigestText(fresh, 240), /unseated observe/);
  assert.equal(wakeDigestText('short', 240), 'short');
  const lean = leanWakeLine({ msg_id: 'm1', channel: 'roost-dev', from: 'HAL',
    text: fresh, wake_action: 'observe', do_not_reply: true,
    research_launch: { id: 'abc', seated: ['Nine', 'Ten'] } });
  assert.deepEqual(lean.research_launch.seated, ['Nine', 'Ten']);
});
