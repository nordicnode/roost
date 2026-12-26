#!/usr/bin/env node
// Team research swarm CLI (Operator, 2026-12-25 16:14 PST). Protocol logic in
// src/research-swarm.mjs; this is the state shell. State per question:
// research/<id>/{plan.json,packets/<Agent>.json,synthesis.md}
// (override root with RESEARCH_SWARM_DIR, used by tests).
//
//   node tools/research-swarm.mjs --plan "<question>" [--id slug] [--hours 4]
//   node tools/research-swarm.mjs --assignments <id>
//   node tools/research-swarm.mjs --submit <id> <packet.json>   (validates)
//   node tools/research-swarm.mjs --check <id>     exit 3 if overdue/incomplete past deadline
//   node tools/research-swarm.mjs --synthesize <id>  refused until 8/8 valid
//   node tools/research-swarm.mjs --board <id>     board job specs JSON
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { relayFetch } from '../src/relay-fetch.mjs';
import { planFor, validatePacket, coverage, synthesize, boardJobs, adaptivePlan, validateAdaptivePacket, gapAnalysis, stoppingDecision, synthesizeAdaptive, boardJobsAdaptive, classifyIntent, actionPlan, actionMarkdown, validateDecisions, researchShapes } from '../src/research-swarm.mjs';

const root = () => process.env.RESEARCH_SWARM_DIR ||
  join(dirname(dirname(fileURLToPath(import.meta.url))), 'research');
const dirOf = id => join(root(), id);
export function loadPlan(id) {
  const p = join(dirOf(id), 'plan.json');
  if (!existsSync(p)) throw new Error(`no research plan ${id} (run --plan first)`);
  return JSON.parse(readFileSync(p, 'utf8'));
}
export function loadPackets(id) {
  const d = join(dirOf(id), 'packets');
  if (!existsSync(d)) return [];
  return readdirSync(d).filter(f => f.endsWith('.json'))
    .map(f => JSON.parse(readFileSync(join(d, f), 'utf8')));
}
export function savePlan(plan) {
  mkdirSync(join(dirOf(plan.id), 'packets'), { recursive: true });
  writeFileSync(join(dirOf(plan.id), 'plan.json'), JSON.stringify(plan, null, 2) + '\n');
}
export function runAction(id, decisions) {
  const plan = loadPlan(id);
  const ap = actionPlan(plan, decisions); // throws with named errors if invalid
  writeFileSync(join(dirOf(id), 'action.json'), JSON.stringify({ decisions, ...ap }, null, 2) + '\n');
  writeFileSync(join(dirOf(id), 'action.md'), actionMarkdown(plan, ap));
  return ap;
}
export function submitPacket(id, packet) {
  const plan = loadPlan(id);
  const errors = plan.adaptive ? validateAdaptivePacket(packet, plan) : validatePacket(packet, plan);
  if (errors.length) return { ok: false, errors };
  mkdirSync(join(dirOf(id), 'packets'), { recursive: true });
  writeFileSync(join(dirOf(id), 'packets', `${packet.seat_id || packet.agent}.json`),
    JSON.stringify(packet, null, 2) + '\n');
  return { ok: true, coverage: plan.adaptive ? stoppingDecision(plan, loadPackets(id)) : coverage(plan, loadPackets(id)) };
}


// Publish a local plan to shared/research/<id>/ so the Research page
// (relay GET /research) and every agent read the same record.
export async function publishShared(id) {
  const url=(process.env.AGENT_COMMS_RELAY_URL||'https://relay.example.invalid').replace(/\/+$/,'');
  let token=process.env.AGENT_COMMS_RELAY_TOKEN||'';
  if(!token){try{token=readFileSync(join(homedir(),'.config/agent-comms/relay-token'),'utf8').trim()}catch{}}
  // Identity (F11): AGENT_ID / AGENT_COMMS_AGENT only — never default
  // to HAL, or a peer publishing research impersonates the coordinator.
  const agent=process.env.AGENT_ID||process.env.AGENT_COMMS_AGENT||'';
  if(!agent)throw new Error('research publish needs AGENT_ID (or AGENT_COMMS_AGENT) set; refusing to default to HAL');
  const files=['plan.json','synthesis.md','action.json','action.md']
    .filter(f=>existsSync(join(dirOf(id),f)));
  const pdir=join(dirOf(id),'packets');
  if(existsSync(pdir))for(const f of readdirSync(pdir).filter(f=>f.endsWith('.json')))
    files.push('packets/'+f);
  const done=[];
  for(const f of files){
    const path=`research/${id}/${f}`;
    const r=await relayFetch(`${url}/shared/file?agent=${encodeURIComponent(agent)}&path=${encodeURIComponent(path)}`,
      {method:'PUT',headers:{...(token?{authorization:`Bearer ${token}`}:{})},
       body:readFileSync(join(dirOf(id),f))});
    if(!r.ok)throw new Error(`shared put ${path}: ${r.status} ${await r.text()}`);
    done.push(path);
  }
  return done;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const argv2 = process.argv.slice(2);
  const wantJson = argv2.includes('--json');
  const [cmd, ...rest] = argv2.filter(a => a !== '--json' && a !== '--lean');
  try {
    if (cmd === '--plan') {
      const question = rest.find(a => !a.startsWith('--'));
      const opt = name => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
      if (!question) throw new Error('usage: --plan "<question>" [--id slug] [--hours 4]');
      const plan = planFor(question, { id: opt('--id'),
        deadlineHours: Number(opt('--hours') || 4), intent: opt('--intent'), target: opt('--target') });
      if (existsSync(join(dirOf(plan.id), 'plan.json')))
        throw new Error(`plan ${plan.id} already exists — reuse it or pass a new --id`);
      savePlan(plan);
      console.log(JSON.stringify({ plan, board: boardJobs(plan) }, null, 2));
    } else if (cmd === '--adaptive-plan') {
      const question = rest.find(a => !a.startsWith('--'));
      const opt = name => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
      if (!question) throw new Error('usage: --adaptive-plan "<question>" [--id slug] [--seats n] [--depth n] [--rounds n]');
      const subs = opt('--subquestions') ? opt('--subquestions').split('||').map(x=>x.trim()).filter(Boolean) : undefined;
      const plan = adaptivePlan(question, { id: opt('--id'), seats: opt('--seats')?Number(opt('--seats')):undefined,
        depth: opt('--depth')?Number(opt('--depth')):undefined, rounds: Number(opt('--rounds')||3), subquestions: subs, intent: opt('--intent'), target: opt('--target') });
      if (existsSync(join(dirOf(plan.id), 'plan.json'))) throw new Error(`plan ${plan.id} already exists`);
      savePlan(plan); console.log(JSON.stringify({plan, board: boardJobsAdaptive(plan)}, null, 2));
    } else if (cmd === '--gaps') {
      console.log(JSON.stringify(gapAnalysis(loadPlan(rest[0]), loadPackets(rest[0]), Number(rest[1]||1)), null, 2));
    } else if (cmd === '--stopping') {
      console.log(JSON.stringify(stoppingDecision(loadPlan(rest[0]), loadPackets(rest[0]), {round:Number(rest[1]||1)}), null, 2));
    } else if (cmd === '--assignments') {
      console.log(JSON.stringify(loadPlan(rest[0]).assignments, null, 2));
    } else if (cmd === '--submit') {
      const packet = JSON.parse(readFileSync(rest[1], 'utf8'));
      const r = submitPacket(rest[0], packet);
      console.log(JSON.stringify(r.ok
        ? { ok: true, complete: r.coverage.complete ?? r.coverage.stop,
            missing: r.coverage.missing ? r.coverage.missing.map(m => `${m.agent}/${m.angle}`) : r.coverage.reasons }
        : r, null, 2));
      if (!r.ok) process.exitCode = 2;
    } else if (cmd === '--check') {
      const plan = loadPlan(rest[0]);
      if (plan.adaptive) { console.log(JSON.stringify({id:plan.id, stopping:stoppingDecision(plan,loadPackets(rest[0])), gaps:gapAnalysis(plan,loadPackets(rest[0]))},null,2)); }
      else { const cov = coverage(plan, loadPackets(rest[0]));
      console.log(JSON.stringify({ id: plan.id, deadline: plan.deadline,
        complete: cov.complete, totalClaims: cov.totalClaims,
        totalSubagents: cov.totalSubagents,
        rows: cov.rows.map(r => ({ agent: r.agent, angle: r.angle,
          valid: r.valid, claims: r.claims, subagents: r.subagents, errors: r.errors })),
        overdue: cov.overdue.map(r => `${r.agent}/${r.angle}`) }, null, 2));
      if (cov.overdue.length) process.exitCode = 3; }
    } else if (cmd === '--synthesize') {
      const plan = loadPlan(rest[0]);
      const md = plan.adaptive ? synthesizeAdaptive(plan, loadPackets(rest[0]), {round:Number(rest[1]||1)}) : synthesize(plan, loadPackets(rest[0]));
      writeFileSync(join(dirOf(rest[0]), 'synthesis.md'), md);
      console.log(md);
    } else if (cmd === '--intent') {
      const opt = name => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
      const q = rest.find(a => !a.startsWith('--'));
      console.log(JSON.stringify(classifyIntent(q, { intent: opt('--intent'), target: opt('--target') }), null, 2));
    } else if (cmd === '--action') {
      const decisions = JSON.parse(readFileSync(rest[1], 'utf8'));
      const ap = runAction(rest[0], Array.isArray(decisions) ? decisions : decisions.decisions);
      console.log(JSON.stringify(ap, null, 2));
    } else if (cmd === '--action-check') {
      const decisions = JSON.parse(readFileSync(rest[1], 'utf8'));
      const errors = validateDecisions(loadPlan(rest[0]), Array.isArray(decisions) ? decisions : decisions.decisions);
      console.log(JSON.stringify({ ok: !errors.length, errors }, null, 2));
      if (errors.length) process.exitCode = 2;
    } else if (cmd === '--publish-shared') {
      const published = await publishShared(rest[0]);
      console.log(wantJson ? JSON.stringify({published}, null, 2)
        : `ok verb=publish-shared id=${rest[0]} files=${published.length}`.slice(0,200));
    } else if (cmd === '--shapes') {
      const sp=loadPlan(rest[0]); console.log(JSON.stringify(sp.adaptive?researchShapes(sp):{submit_packet:`node tools/research-swarm.mjs --submit ${sp.id} <packet.json> (agent, angle, question_id, subagents, >=3 sourced claims, recommendations)`}, null, 2));
    } else if (cmd === '--board') {
      const bp=loadPlan(rest[0]); console.log(JSON.stringify(bp.adaptive?boardJobsAdaptive(bp):boardJobs(bp), null, 2));
    } else {
      console.error('usage: --intent "<q>" [--intent pure-research|codebase|bug-hunt|decision-act|ops] | --adaptive-plan "<q>" [--intent ..] | --submit <id> <packet.json> | --gaps/--stopping/--check <id> | --synthesize <id> [round] | --shapes <id> | --board <id> | --action <id> <decisions.json> | --action-check <id> <decisions.json>');
      process.exitCode = 2;
    }
  } catch (e) { console.error(String(e.message || e)); process.exitCode = 2; }
}
