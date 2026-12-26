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
