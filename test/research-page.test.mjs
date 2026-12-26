import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listResearch, planView, previewResearch, launchResearch }
  from '../pc-relay/research-api.mjs';
import * as swarm from '../src/research-swarm.mjs';

const shared = () => mkdtempSync(join(tmpdir(), 'roost-research-'));

test('preview decomposes with dissent, writes nothing', () => {
  const pv = previewResearch(swarm, {
    question: 'Why are agent replies late and what fixes it?',
    intent: 'codebase', depth: 2, action: true });
  assert.ok(pv.seats.length >= 3);
  assert.ok(pv.seats.some(s => s.role === 'dissent'));
  assert.equal(pv.plan.intent.action_required, true);
  assert.throws(() => previewResearch(swarm, { question: 'hi' }), /too short/);
});

test('launch writes plan, unique id, list+view round-trip', () => {
  const dir = shared();
  const a = launchResearch(dir, swarm, {
    question: 'Should Roost add voice channels for agents?',
    action: false, by: 'operator' });
  assert.equal(a.view.stage, 'launched');
  assert.equal(a.view.packets_in, 0);
  assert.equal(a.plan.intent.intent, 'pure-research');
  const b = launchResearch(dir, swarm, {
    question: 'Should Roost add voice channels for agents?', action: false });
  assert.notEqual(a.plan.id, b.plan.id);
  assert.equal(listResearch(dir).length, 2);
});

test('view joins packets, synthesis, dissent, action', () => {
  const dir = shared();
  const { plan } = launchResearch(dir, swarm, {
    question: 'How does Roman concrete stay durable in seawater?',
    intent: 'pure-research' });
  const dissent = plan.seats.find(s => s.role === 'dissent');
  const pdir = join(dir, 'research', plan.id, 'packets');
  mkdirSync(pdir, { recursive: true });
  writeFileSync(join(pdir, dissent.seat_id + '.json'), JSON.stringify({
    seat_id: dissent.seat_id, agent: dissent.agent, question_id: plan.id,
    subagents: 2,
    claims: [{ claim: 'Survivorship bias', source_title: 'X',
      source_url: 'https://example.org/x', source_date: '2024',
      kind: 'argument', applicability: 'all', confidence: 'high' }],
    recommendations: ['Count failed structures too'] }));
  writeFileSync(join(dir, 'research', plan.id, 'synthesis.md'), '# Synth');
  writeFileSync(join(dir, 'research', plan.id, 'action.json'),
    JSON.stringify({ decisions: [{ status: 'accepted', title: 'T',
      verification: 'V', kill_criteria: 'K' }] }));
  const view = planView(dir, plan.id);
  assert.equal(view.stage, 'action');
  assert.equal(view.packets_in, 1);
  assert.equal(view.claims, 1);
  assert.equal(view.domains, 1);
  assert.equal(view.dissent.status, 'packet-in');
  assert.equal(view.action.decisions[0].verification, 'V');
  assert.equal(planView(dir, '../etc'), null);
});

import { submitPacketShared, synthesizeShared, actionShared, agentId }
  from '../pc-relay/research-api.mjs';
import { existsSync } from 'node:fs';

const goodPacket = (plan, seat, domain) => ({
  seat_id: seat.seat_id, agent: seat.agent, question_id: plan.id, subagents: 2,
  claims: [0, 1].map(j => ({ claim: `c${j}`, source_title: 'S',
    source_url: `https://${domain}${j}.example.org/x`, source_date: '2025',
    kind: j ? 'measured' : 'spec', applicability: 'applies', confidence: 'high' })),
  recommendations: ['do it'], open_questions: [] });

test('e2e: bench ids map to seat names; benched seats reassigned by name', () => {
  const pv = previewResearch(swarm, {
    question: 'Why do research swarms stall before synthesis today?',
    seats: 8, action: false,
    benchedAgents: ['agentpeer007@example.invalid', 'agentpeer008@example.invalid',
      'agentpeer009@example.invalid', 'agentpeer0010@example.invalid',
      'agentpeer0011@example.invalid', 'agentpeer0012@example.invalid',
      'gjlg@example.invalid'] });
  assert.ok(pv.seats.every(s => s.agent === 'HAL'), pv.seats.map(s => s.agent));
  assert.ok(pv.seats.some(s => s.reassigned_from && s.reassigned_reason === 'usage_bench'));
  assert.ok(!JSON.stringify(pv.seats).includes('@'), 'no emails in seats');
});

test('e2e: act toggle forces action phase; pure+act conflict refused', () => {
  const pv = previewResearch(swarm, {
    question: 'Why did Roman concrete last so long in seawater?', action: true });
  assert.equal(pv.plan.intent.action_required, true);
  assert.throws(() => previewResearch(swarm, {
    question: 'Why did Roman concrete last so long?', action: true,
    intent: 'pure-research' }), /conflicts/);
});

test('e2e: invalid/duplicate packets never count as progress', () => {
  const dir = shared();
  const { plan } = launchResearch(dir, swarm, {
    question: 'How does Roman concrete stay durable in seawater?',
    intent: 'pure-research', seats: 3 });
  const dissent = plan.seats.find(s => s.role === 'dissent');
  const pdir = join(dir, 'research', plan.id, 'packets');
  writeFileSync(join(pdir, 'junk.json'), JSON.stringify({
    seat_id: dissent.seat_id, agent: dissent.agent, question_id: plan.id,
    subagents: 0, claims: [{ claim: 'x', source_title: 't',
      source_url: 'not-a-url', source_date: '', kind: 'vibes',
      applicability: '', confidence: 'sure' }], recommendations: [] }));
  writeFileSync(join(pdir, 'dup.json'), JSON.stringify({
    seat_id: 'nope', agent: dissent.agent, question_id: 'other',
    claims: [{ claim: 'y', source_url: 'https://example.org/y' }] }));
  const view = planView(dir, plan.id, swarm);
  assert.equal(view.stage, 'launched');
  assert.equal(view.packets_in, 0);
  assert.equal(view.claims, 0);
  assert.equal(view.dissent.status, 'invalid');
  assert.ok(view.seats.find(s => s.role === 'dissent').errors.length > 0);
  assert.ok(view.shapes.packet_template.seat_id);
  assert.ok(view.gaps && view.stopping && view.stopping.stop === false);
});

test('e2e: packet submit validated + seat-owner only; synthesis/action gates', () => {
  const dir = shared();
  const { plan } = launchResearch(dir, swarm, {
    question: 'Fix Roost research packet submission in the codebase',
    intent: 'codebase', seats: 3 });
  const seat = plan.seats[0];
  const bad = submitPacketShared(dir, swarm, plan.id,
    { seat_id: seat.seat_id, agent: seat.agent, question_id: plan.id },
    agentId(seat.agent));
  assert.equal(bad.ok, false);
  assert.ok(!existsSync(join(dir, 'research', plan.id, 'packets',
    seat.seat_id + '.json')), 'invalid packet writes nothing');
  const wrong = submitPacketShared(dir, swarm, plan.id,
    goodPacket(plan, seat, 'a'), 'HAL' === seat.agent
      ? 'agentpeer007@example.invalid' : 'HAL');
  assert.equal(wrong.ok, false);
  assert.match(wrong.errors[0], /cannot submit for/);
  // synthesis refused before packets; action refused before synthesis
  assert.throws(() => synthesizeShared(dir, swarm, plan.id), /synthesis refused/);
  assert.throws(() => actionShared(dir, swarm, plan.id,
    [{ title: 'X', status: 'accepted', kind: 'ops',
       verification: 'v', kill_criteria: 'k' }]), /no synthesis yet/);
  plan.seats.forEach((s, i) => {
    const r = submitPacketShared(dir, swarm, plan.id,
      goodPacket(plan, s, 'd' + i), agentId(s.agent));
    assert.equal(r.ok, true, JSON.stringify(r));
  });
  const synth = synthesizeShared(dir, swarm, plan.id, { round: 1 });
  assert.match(synth.markdown, /Dissent/);
  assert.throws(() => synthesizeShared(dir, swarm, plan.id), /already exists/);
  const act = actionShared(dir, swarm, plan.id, [
    { title: 'Wire packet route', status: 'accepted', kind: 'code',
      scopes: ['pc-relay/**'], verification: 'live packet accepted',
      kill_criteria: 'invalid packet counts as progress' },
    { title: 'Shared-file hope', status: 'rejected', reason: 'unvalidated' }]);
  assert.equal(act.action.jobs.length, 1);
  assert.ok(act.action.verification_job);
  assert.throws(() => actionShared(dir, swarm, plan.id,
    [{ title: 'Y', status: 'rejected', reason: 'r' }]), /already recorded/);
});
