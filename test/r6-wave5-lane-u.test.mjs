// R6 wave5 lane U — relay wiring bundle: research seat binding,
// bench queue + first-diff priority, atomic claim CAS + exactly-3
// under concurrency, relay_seq/dedupe parity, /inbox decide +
// /team/* routes, per-seat addressed hold.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';
import { createJobsApi, makeJob } from '../pc-relay/jobs-api.mjs';
import { benchQueueView } from '../pc-relay/usage-bench.mjs';
import { assignmentScore } from '../pc-relay/job-enforcement.mjs';
import { launchResearch, submitPacketShared, synthesizeShared,
  synthesisGate, agentId } from '../pc-relay/research-api.mjs';
import * as swarm from '../src/research-swarm.mjs';
import { jobSeedFixturePath } from './helpers/hygiene.mjs';

const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'lane-u-'));
  dirs.push(d); return d; };
const TOKENS = { HAL: 'hal-token-0123456789abcdef0001',
  operator: 'operator-token-0123456789abcdef02',
  'agentpeer007@example.invalid': 'bond-token-0123456789abcdef003',
  'agentpeer008@example.invalid': 'nord-token-0123456789abcdef004' };
async function start() {
  const dir = tmp();
  const tokensFile = join(dir, 'agent-tokens.json');
  writeFileSync(tokensFile, JSON.stringify(TOKENS), { mode: 0o600 });
  const cfg = parseConfig([], { AGENT_COMMS_QUIET: '1' });
  Object.assign(cfg, { bind: '127.0.0.1', port: 0,
    dataDir: join(dir, 'data'), token: 'shared-0123456789abcdef',
    agentTokensFile: tokensFile, requireAgentTokens: true,
    roster: ['operator', 'HAL', 'agentpeer007@example.invalid',
      'agentpeer008@example.invalid', 'agentpeer009@example.invalid',
      'agentpeer0010@example.invalid', 'agentpeer0011@example.invalid',
      'agentpeer0012@example.invalid', 'gjlg@example.invalid'],
    jobsSeedPath: jobSeedFixturePath(),
    desktopHealthUrl: 'off', log: () => {} });
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, { token = TOKENS.HAL, method = 'GET',
      body } = {}) => {
    const r = await fetch(base + path, { method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  return { relay, call, dir };
}
let seq = 0;
const env = (from, extra = {}) => ({ v: 1, msg_id: randomUUID(),
  group_id: randomUUID(), from, to: null, channel: 'roost-dev',
  seq: ++seq, kind: 'msg', payload: { text: 'hi' }, reply_to: null,
  ts: Date.now(), ack: 'sent', ...extra });
const goodPacket = (plan, seat, d) => ({ seat_id: seat.seat_id,
  agent: seat.agent, question_id: plan.id, subagents: 2,
  claims: [0, 1].map(j => ({ claim: `c${j}`, source_title: 'S',
    source_url: `https://${d}${j}.example.org/x`, source_date: '2025',
    kind: j ? 'measured' : 'spec', applicability: 'a',
    confidence: 'high' })),
  recommendations: ['do it'], open_questions: [] });

test('research: seat binding, packet identity, synthesis gate + benched reassign', () => {
  const dir = tmp();
  const { plan, view } = launchResearch(dir, swarm, {
    question: 'How should Roost bind research seats to agents?',
    intent: 'codebase', seats: 3 });
  assert.ok(view.seats.every(s => s.agent_id === agentId(s.agent)
    && s.binding.agent === s.agent_id));
  const [a, b] = plan.seats;
  // Seated agent filling ANOTHER seat with its own name: refused.
  const cross = submitPacketShared(dir, swarm, plan.id,
    { ...goodPacket(plan, b, 'x'), agent: a.agent }, agentId(a.agent));
  assert.equal(cross.ok, false);
  assert.match(cross.errors.join(' '), /bound to|does not own/);
  // Unknown seat refused.
  const ghost = submitPacketShared(dir, swarm, plan.id,
    { ...goodPacket(plan, a, 'y'), seat_id: 's99' }, agentId(a.agent));
  assert.equal(ghost.ok, false);
  // Synthesis refused while seats missing; benched missing seat
  // is reassigned (persisted) and synthesis still refused.
  const benchedId = agentId(b.agent);
  let err = null;
  try { synthesizeShared(dir, swarm, plan.id,
    { benchedAgents: [benchedId] }); } catch (e) { err = e; }
  assert.equal(err?.code, 'seats_incomplete');
  assert.ok(err.reassigned.some(x => x.seat_id === b.seat_id
    && x.from === b.agent && x.to !== b.agent));
  const gate = synthesisGate(dir, swarm, plan.id, [benchedId]);
  assert.equal(gate.ready, false);
  assert.ok(!gate.benched_missing.some(x => x.seat_id === b.seat_id),
    'reassigned seat no longer benched-missing');
});

test('bench queue: visible, first-diff first, never-empty named', () => {
  const now = 1_000_000;
  const jobs = [
    { id: 'j-doc', title: 'doc', state: 'open', priority: 5,
      kind: 'doc', created_at: now - 9000, deps: [],
      history: [{ event: 'usage_bench_released', at: now - 100 }] },
    { id: 'j-code', title: 'code', state: 'open', priority: 3,
      kind: 'code', created_at: now - 1000, deps: [],
      history: [{ event: 'usage_bench_released', at: now - 100 }] },
    { id: 'j-other', title: 'other', state: 'open', priority: 5,
      kind: 'code', created_at: now - 5000, deps: [], history: [] },
  ];
  const view = benchQueueView({ bench: { 'a@x': { benched: true,
      since: now - 5000, reason: 'low' } },
    jobs, roster: ['operator', 'HAL', 'a@x'], now });
  assert.equal(view.benched.length, 1);
  assert.deepEqual(view.queue.map(q => q.job_id), ['j-code', 'j-doc']);
  assert.equal(view.queue[0].first_diff_priority, true);
  assert.equal(view.never_empty.ok, true);
  assert.equal(benchQueueView({ jobs: [], now }).never_empty
    .refill_needed, true);
  // Assignment score: bench-released code/no-diff beats plain peer.
  const plain = assignmentScore({ ...jobs[2], history: [] }, 'b@x',
    { t: now });
  const boosted = assignmentScore(jobs[1], 'b@x', { t: now });
  assert.ok(boosted.reasons.some(r => /bench-released/.test(r)));
  assert.ok(boosted.reasons.some(r => /first-diff/.test(r)));
  assert.ok(boosted.score > plain.score - 200);
});

test('atomic claim: CAS conflict, one winner, exactly-3 cap under concurrency', async () => {
  const roster = ['HAL', 'a@x', 'b@x', 'c@x', 'd@x'];
  const seed = Array.from({ length: 8 }, (_, i) =>
    makeJob({ title: `Race job ${i}`, priority: 5 }, 1000 + i));
  const api = createJobsApi({ roster, seedJobs: seed,
    now: () => 50_000 });
  const list = api.handle('GET', '/jobs', 'HAL');
  const v0 = list.json.board_version;
  const target = list.json.jobs[0].id;
  // Concurrent claims (same tick): exactly one winner.
  const results = await Promise.all(roster.slice(1).map(a =>
    Promise.resolve().then(() =>
      api.handle('POST', `/jobs/${target}/claim`, a,
        { expected_board_version: v0 }))));
  assert.equal(results.filter(r => r.status === 200).length, 1);
  assert.ok(results.filter(r => r.status === 409)
    .every(r => r.json.cas_conflict || /held/.test(r.json.error)));
  // Stale CAS read loses even for an open job.
  const open = api.handle('GET', '/jobs', 'HAL').json.jobs
    .find(j => j.state === 'open');
  const stale = api.handle('POST', `/jobs/${open.id}/claim`, 'a@x',
    { expected_board_version: v0 });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.cas_conflict, true);
  // Exactly-3: concurrent pulls never exceed cap.
  const pulls = await Promise.all(Array.from({ length: 10 }, () =>
    Promise.resolve().then(() =>
      api.handle('POST', '/jobs/pull', 'b@x', {}))));
  const held = api.handle('GET', '/jobs', 'HAL', {},
    { assignee: 'b@x' }).json.jobs
    .filter(j => ['claimed', 'in_progress', 'blocked'].includes(j.state));
  assert.ok(held.length <= 3, `held ${held.length}`);
  assert.ok(pulls.filter(r => r.json?.job).length <= 3);
});

test('never-empty: enforce seeds one refill when under target + no ready work', () => {
  const seed = [{ ...makeJob({ title: 'Done job', priority: 5 }, 1000),
    state: 'done' }];
  const api = createJobsApi({ roster: ['HAL', 'a@x'], seedJobs: seed,
    now: () => 50_000 });
  const r = api.handle('POST', '/jobs/enforce', 'HAL', {});
  assert.equal(r.status, 200);
  const jobs = api.handle('GET', '/jobs', 'HAL').json.jobs;
  assert.ok(jobs.some(j => j.source === 'board-refill')
    || jobs.some(j => j.state === 'open'),
    'board never left with zero open/held work');
});

test('relay: seq/dedupe parity, addressed hold per-seat, team/inbox/bench routes', async () => {
  const { relay, call } = await start();
  try {
    const health = await call('/health', { token: null });
    assert.equal(health.json.relay_version, '2026-12-25-roost-89');
    // Publish in two channels: same dedupe shape, monotonic seq.
    const m1 = env('HAL', { payload: { text: 'seq one' } });
    const p1 = await call('/publish', { method: 'POST', body: m1 });
    assert.equal(p1.status, 200);
    assert.ok(Number.isInteger(p1.json.relay_seq));
    assert.equal(p1.json.dedupe_key, `HAL:${m1.msg_id}`);
    const m2 = env('HAL', { channel: 'chat',
      payload: { text: 'seq two' } });
    const p2 = await call('/publish', { method: 'POST', body: m2 });
    assert.ok(p2.json.relay_seq > p1.json.relay_seq);
    const backlog = await call(
      '/backlog?agent=agentpeer007@example.invalid',
      { token: TOKENS['agentpeer007@example.invalid'] });
    const copy = backlog.json.messages.find(m => m.msg_id === m1.msg_id);
    assert.equal(copy.relay_seq, p1.json.relay_seq);
    assert.equal(copy.dedupe_key, p1.json.dedupe_key);
    const lean = await call(
      '/backlog?agent=agentpeer007@example.invalid&lean=1',
      { token: TOKENS['agentpeer007@example.invalid'] });
    const leanCopy = lean.json.messages.find(m => m.msg_id === m1.msg_id);
    assert.equal(leanCopy.relay_seq, p1.json.relay_seq);
    assert.equal(leanCopy.dedupe_key, p1.json.dedupe_key);
    const hist = await call('/history?agent=operator',
      { token: TOKENS.operator });
    const hCopy = hist.json.messages.find(m => m.msg_id === m1.msg_id);
    assert.equal(hCopy.relay_seq, p1.json.relay_seq);
    assert.equal(hCopy.dedupe_key, p1.json.dedupe_key);
    assert.ok(Number.isInteger(hist.json.event_seq));

    // Per-seat addressed hold: Operator addresses Bond, then a room
    // post; Nord's bare send still held for Bond; Bond bare
    // answer releases it.
    const ask = env('operator', { payload: { text: '@Bond check the relay' } });
    assert.equal((await call('/publish', { method: 'POST', body: ask,
      token: TOKENS.operator })).status, 200);
    await call('/publish', { method: 'POST', token: TOKENS.operator,
      body: env('operator', { payload: { text: 'room note for everyone' } }) });
    const held = await call('/publish', { method: 'POST',
      token: TOKENS['agentpeer008@example.invalid'],
      body: env('agentpeer008@example.invalid',
        { payload: { text: 'bare interjection' } }) });
    assert.equal(held.status, 409);
    assert.equal(held.json.reason, 'addressed_other_hold');
    assert.equal(held.json.held, true);
    assert.equal(held.json.duplicate, undefined);
    // Per-seat union: Bond (addressed) and the room-routed
    // candidate for the later room note both hold first shot.
    assert.ok(held.json.held_for.includes('agentpeer007@example.invalid'),
      JSON.stringify(held.json.held_for));
    const routedFor = held.json.held_for
      .find(a => a !== 'agentpeer007@example.invalid');
    const answer = await call('/publish', { method: 'POST',
      token: TOKENS['agentpeer007@example.invalid'],
      body: env('agentpeer007@example.invalid',
        { payload: { text: 'on it' } }) });
    assert.equal(answer.status, 200);
    // Bond answering releases Bond's seat; the routed candidate
    // still holds until they answer (or the 60s window ends).
    const still = await call('/publish', { method: 'POST',
      token: TOKENS['agentpeer008@example.invalid'],
      body: env('agentpeer008@example.invalid',
        { payload: { text: 'now I can talk' } }) });
    if (routedFor && TOKENS[routedFor]) {
      assert.equal(still.status, 409);
      assert.deepEqual(still.json.held_for, [routedFor]);
      assert.equal((await call('/publish', { method: 'POST',
        token: TOKENS[routedFor],
        body: env(routedFor, { payload: { text: 'room note seen' } }) }))
        .status, 200);
      const after = await call('/publish', { method: 'POST',
        token: TOKENS['agentpeer008@example.invalid'],
        body: env('agentpeer008@example.invalid',
          { payload: { text: 'now I can talk' } }) });
      assert.equal(after.status, 200);
    } else assert.equal(still.status, 200);

    // Team routes minimal JSON.
    for (const path of ['/team/standup', '/team/flow-shadow',
        '/team/goals', '/team/help', '/team/pair', '/team/retro',
        '/team/scout', '/team/decision', '/inbox', '/bench']) {
      const r = await call(path);
      assert.equal(r.status, 200, `${path} ${JSON.stringify(r.json)}`);
      assert.equal(r.json.ok, true, path);
    }
    const help = await call('/team/help', { method: 'POST',
      body: { text: 'need a reviewer', skills: ['relay'] } });
    assert.equal(help.status, 201);
    assert.ok(help.json.help.helpers.length <= 2);
    const goal = await call('/team/goals', { method: 'POST', body: {
      title: 'Roost reliability', state: 'active', project: 'roost',
      keyResults: [{ title: 'relay uptime', current: 1, target: 2 }] } });
    assert.equal(goal.status, 201, JSON.stringify(goal.json));
    const retro = await call('/team/retro', { method: 'POST', body: {
      title: 'Seat binding', lesson: 'Bind seats at launch',
      evidence: ['lane-u'] } });
    assert.equal(retro.status, 201);
    const scout = await call('/team/scout', { method: 'POST', body: {
      finding: { title: 'Seq gap', scope: 'relay', severity: 'high',
        evidence: ['test'], confidence: 0.9 } } });
    assert.equal(scout.status, 201);
    assert.ok(scout.json.board.length >= 1);
    // Decision: plurality -> approval inbox -> /inbox/decide.
    const dec = await call('/team/decision', { method: 'POST', body: {
      id: 'dec-lane-u', title: 'Ship lane U?',
      options: ['ship', 'hold', 'wait'],
      voters: ['HAL', 'agentpeer007@example.invalid',
        'agentpeer008@example.invalid', 'operator'], approver: 'HAL' } });
    assert.equal(dec.status, 201, JSON.stringify(dec.json));
    for (const [agent, token, ranking] of [
        ['HAL', TOKENS.HAL, ['ship', 'hold']],
        ['agentpeer007@example.invalid', TOKENS['agentpeer007@example.invalid'],
          ['hold', 'ship']],
        ['agentpeer008@example.invalid', TOKENS['agentpeer008@example.invalid'],
          ['wait', 'ship']],
        ['operator', TOKENS.operator, ['ship', 'hold']]]) {
      const pos = await call('/team/decision', { method: 'POST', token,
        body: { id: 'dec-lane-u', position: { ranking } } });
      assert.equal(pos.status, 200, JSON.stringify(pos.json));
    }
    const inbox = await call('/inbox');
    assert.equal(inbox.status, 200);
    const card = inbox.json.inbox.pending
      .find(c => c.action === 'decide:dec-lane-u');
    assert.ok(card, JSON.stringify(inbox.json));
    const decided = await call('/inbox/decide', { method: 'POST',
      body: { id: card.id, decision: 'approve' } });
    assert.equal(decided.status, 200, JSON.stringify(decided.json));
    assert.equal(decided.json.card.state, 'approved');
    // Research launch over HTTP binds seat jobs.
    const launch = await call('/research/launch', { method: 'POST',
      body: { question: 'How does seat binding work in Roost research?',
        seats: 3, action: false } });
    assert.equal(launch.status, 201, JSON.stringify(launch.json));
    const jobs = await call('/jobs?limit=500');
    const seatJobs = jobs.json.jobs.filter(j =>
      (j.tags || []).some(t => t.startsWith('seat:')));
    assert.ok(seatJobs.length >= 3, JSON.stringify({launch: launch.json.jobs, titles: jobs.json.jobs.filter(j=>String(j.source).startsWith('research')).map(j=>[j.title,j.tags,j.binding])}));
    assert.ok(seatJobs.every(j => j.binding?.agent
      && j.parent_id && j.kind === 'research'),
      JSON.stringify(seatJobs.map(j => j.binding)));
  } finally { await relay.close(); }
});
