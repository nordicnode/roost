// One work CLI + targeted work events (R6 wave4 lane N).
// Canonical src/work-cli.mjs; byte-identical inline core in
// peer/agent-peer.mjs, hal-listener.mjs, src/hosted-client.mjs.
// No relay route is added and relay.mjs is untouched by this lane:
// notify is a pure computation + client-side preview until the
// relay wiring splice lands (PARTIAL).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
process.env.AGENT_ID ||= 'agentpeer011@example.invalid';
process.env.AGENT_COMMS_CFG ||= fs.mkdtempSync(
  path.join(os.tmpdir(), 'work-cli-cfg-'));
const w = await import('../src/work-cli.mjs');
const peer = await import('../peer/agent-peer.mjs');
const hal = await import('../hal-listener.mjs');
const hosted = await import('../src/hosted-client.mjs');

const read = p => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const coreOf = src => {
  const a = src.indexOf('// --- work-cli core');
  const b = src.indexOf('// --- end work-cli core ---');
  assert.ok(a >= 0 && b > a, 'work-cli core markers present');
  return src.slice(a, b + '// --- end work-cli core ---'.length);
};

test('inline core is byte-identical in all three clients', () => {
  const canonical = coreOf(read('../src/work-cli.mjs'));
  for (const p of ['../peer/agent-peer.mjs', '../hal-listener.mjs',
      '../src/hosted-client.mjs'])
    assert.equal(coreOf(read(p)), canonical, p);
  for (const mod of [peer, hal, hosted]) {
    assert.deepEqual([...mod.WORK_CMD_LIST], [...w.WORK_CMD_LIST]);
    assert.equal(typeof mod.runWorkVerb, 'function');
    assert.equal(typeof mod.computeWorkNotify, 'function');
  }
  // Dispatch wiring exists on both CLIs + hosted action schema.
  assert.match(read('../peer/agent-peer.mjs'), /cmd === 'work'/);
  assert.match(read('../hal-listener.mjs'),
    /process\.argv\[2\] === 'work'/);
  assert.ok(hosted.ACTION_SCHEMAS.work);
});

test('verb table: all 20 verbs, routes on existing surfaces only', () => {
  assert.deepEqual([...w.WORK_CMD_LIST],
    ['ls', 'show', 'new', 'claim', 'next', 'note', 'block',
     'unblock', 'push', 'diff', 'submit', 'review', 'release',
     'done', 'doc', 'research', 'packet', 'synth', 'handoff',
     'triage']);
  for (const [verb, v] of Object.entries(w.WORK_VERBS)) {
    assert.match(v.route, /\/(jobs|forge|research)\b/, verb);
    assert.ok(v.usage.startsWith(`work ${verb}`), verb);
  }
  // Old verbs aliased, not removed.
  for (const old of ['jobs-list', 'job-claim', 'job-pull', 'job-push',
      'job-submit', 'job-progress', 'job-blocked', 'job-review',
      'job-release', 'job-done', 'forge-diff', 'forge-review',
      'forge-land', 'task-handoff*'])
    assert.ok(w.WORK_OLD_VERB_ALIASES[old], old);
  assert.ok(peer.FORGE_CMDS.includes('job-claim'));
});

test('capability matrix: every verb x peer/hal/hosted, honest partials', () => {
  const m = w.workCapabilityMatrix();
  assert.equal(Object.keys(m).length, 20);
  for (const [verb, row] of Object.entries(m))
    for (const surface of ['peer', 'hal', 'hosted']) {
      assert.ok(row[surface], `${verb}/${surface}`);
      assert.match(row[surface], /^(full|partial:.+|none:.+)$/,
        `${verb}/${surface}`);
    }
  assert.match(m.push.hosted, /^partial:/); // no local patch file
  assert.match(m.packet.hosted, /^partial:/);
  assert.match(m.handoff.peer, /^partial:/); // binding is HAL triage
  assert.equal(m.handoff.hal, 'full');
  assert.match(m.triage.peer, /^partial:/);
  assert.equal(m.triage.hal, 'full');
  assert.equal(m.ls.hosted, 'full');
});

test('parse + plan: spine fields ride new/triage, strict flags', () => {
  const p = w.parseWorkArgs('new', ['--kind', 'research',
    '--parent', 'job-p', '--bind', 'agentpeer0011@example.invalid',
    '--bind-reason', 'seat', '--bind-until', '2026-12-26T00:00:00Z',
    '--crew', 'a@x:reviewer,b@x', '--thread', '#roost-dev:msg-1',
    '--plan', 'research/p/plan.json', '--artifact', 'shared/x.md',
    '--goal', 'goal-1', '--accept', 'proof posted',
    '--priority', '5', '--project', 'roost', '--tag', 'r6',
    '--dep', 'job-d', 'Seat', 'work']);
  assert.equal(p.ok, true, p.error);
  const plan = w.planWorkRequest(p);
  assert.equal(plan.method, 'POST');
  assert.equal(plan.path, '/jobs');
  assert.deepEqual(plan.body, { title: 'Seat work', kind: 'research',
    parent_id: 'job-p',
    binding: { agent: 'agentpeer0011@example.invalid', reason: 'seat',
      until: '2026-12-26T00:00:00Z' },
    crew: [{ agent: 'a@x', role: 'reviewer' },
      { agent: 'b@x', role: 'member' }],
    thread: { channel: 'roost-dev', root_msg_id: 'msg-1' },
    plan_path: 'research/p/plan.json',
    artifacts: [{ ref: 'shared/x.md' }], goal_id: 'goal-1',
    acceptance: ['proof posted'], priority: 5, project: 'roost',
    tags: ['r6'], deps: ['job-d'] });
  const t = w.planWorkRequest(w.parseWorkArgs('triage',
    ['job-1', '--kind', 'doc', '--clear', 'binding', 'reclassify']));
  assert.deepEqual(t, { method: 'POST', path: '/jobs/job-1/triage',
    body: { kind: 'doc', note: 'reclassify', binding: null } });
  assert.equal(w.parseWorkArgs('new', ['--kind', 'bogus', 'x']).ok, false);
  assert.equal(w.parseWorkArgs('ls', ['--bogus', 'x']).ok, false);
  assert.equal(w.parseWorkArgs('nope', []).ok, false);
  assert.equal(w.parseWorkArgs('doc', ['--kind', 'code', 'x']).ok, false);
  assert.equal(w.planWorkRequest(w.parseWorkArgs('doc', ['Write', 'it']))
    .body.kind, 'doc');
});

test('plan: every verb maps to its existing route', () => {
  const plan = (verb, args) =>
    w.planWorkRequest(w.parseWorkArgs(verb, args));
  assert.match(plan('ls', ['--state', 'open', '--kind', 'code',
    '--bound-to', 'a@x']).path,
    /^\/jobs\?limit=30&state=open&kind=code&binding_agent=a%40x$/);
  assert.equal(plan('show', ['job-1']).path, '/jobs/job-1');
  assert.deepEqual(plan('claim', ['job-1']), { method: 'POST',
    path: '/jobs/job-1/claim', body: {} }); // scopes optional
  assert.deepEqual(plan('claim', ['job-1', '--scopes', 'src/**']).body,
    { scopes: ['src/**'] });
  assert.equal(plan('next', ['--project', 'roost']).path, '/jobs/pull');
  assert.equal(plan('note', ['job-1', 'did', 'x', 'test', '3/3']).path,
    '/jobs/job-1/progress');
  assert.deepEqual(plan('block', ['job-1', '30', 'waiting']).body,
    { state: 'blocked', note: 'waiting', next_check_mins: 30 });
  assert.deepEqual(plan('unblock', ['job-1']).body,
    { state: 'in_progress', note: '' });
  assert.equal(plan('push', ['job-1', 'x.patch', 'msg']).path,
    '/forge/job-1/push-patch');
  assert.equal(plan('diff', ['job-1']).path, '/forge/job-1/diff');
  const sub = plan('submit', ['job-1', '--decision', 'ship?', 'proof']);
  assert.equal(sub.conditional, 'fence');
  assert.equal(sub.forge.path, '/forge/job-1/submit');
  assert.deepEqual(sub.job.body, { state: 'review', note: 'proof',
    decision_needed: 'ship?' });
  assert.equal(plan('review', ['job-1', 'approve', 'ok']).path,
    '/jobs/job-1/review');
  assert.equal(plan('review', ['job-1', 'approve', '--forge', 'ok']).path,
    '/forge/job-1/review');
  assert.equal(w.parseWorkArgs('review',
    ['job-1', 'keep', '--forge', 'x']).ok, false); // forge: no keep
  assert.equal(plan('release', ['job-1']).path, '/jobs/job-1/release');
  assert.equal(plan('done', ['job-1']).path, '/jobs/job-1/done');
  assert.equal(plan('research', ['why?']).path, '/research/launch');
  assert.equal(plan('research', ['--preview', 'why?']).path,
    '/research/preview');
  assert.equal(plan('packet', ['plan-1', 'p.json']).path,
    '/research/plan-1/packets');
  assert.equal(plan('synth', ['plan-1', '--round', '2']).path,
    '/research/plan-1/synthesize');
  const h = plan('handoff', ['job-1', '--to', 'b@x', 'yours']);
  assert.equal(h.steps.length, 4);
  assert.equal(h.steps[2].hal_only, true);
  assert.equal(h.steps[3].path, '/jobs/job-1/release');
});

test('runner: proxy-aware fetch only, fence stored+redacted, notify preview', async () => {
  assert.equal((await w.runWorkVerb('ls', [], {})).ok, false);
  const calls = [], fences = {};
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('/claim'))
      return { status: 200, json: { ok: true,
        job: { id: 'job-1', state: 'in_progress', assignee: 'me@x',
          crew: [{ agent: 'crew@x', role: 'member' }],
          history: [{ event: 'claimed' }] },
        forge: { branch: 'agents/x', epoch: 2,
          fence_token: 'secret-fence' } } };
    return { status: 200, json: { ok: true, jobs: [], total: 0 } };
  };
  const deps = { me: 'me@x', relay: 'https://relay.example',
    fetchImpl, saveFence: (id, rec) => { fences[id] = rec; },
    loadFence: id => fences[id] || null };
  const r = await w.runWorkVerb('claim',
    ['job-1', '--scopes', 'src/**'], deps);
  assert.equal(r.ok, true);
  assert.equal(r.fence_stored, true);
  assert.equal(fences['job-1'].fence_token, 'secret-fence');
  assert.ok(!JSON.stringify(r).includes('secret-fence'));
  assert.equal(r.job.history_events, 1);
  assert.deepEqual(r.notify.notify,
    [{ agent: 'crew@x', roles: ['crew'] }]);
  assert.match(calls[0].url, /agent=me%40x$/);
  // Scopes declared, no fence back: fail closed like job-claim.
  const noFence = await w.runWorkVerb('next', ['--scopes', 'src/**'],
    { ...deps, fetchImpl: async () => ({ status: 200,
      json: { ok: true, job: { id: 'job-2' }, forge: {} } }) });
  assert.equal(noFence.ok, false);
  assert.match(noFence.error, /forge claim incomplete/);
  // Push without a fence refuses before any fetch.
  const push = await w.runWorkVerb('push', ['job-9', 'x.patch', 'm'],
    deps);
  assert.equal(push.ok, false);
  assert.match(push.error, /no stored fence/);
});

test('runner: submit picks forge with fence, job transition without', async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push({ url, body: JSON.parse(opts.body || '{}') });
    return { status: 200, json: { ok: true,
      job: { id: 'job-1', state: 'review', reviewer: 'rev@x' } } };
  };
  const base = { me: 'me@x', relay: 'https://r', fetchImpl };
  const viaJob = await w.runWorkVerb('submit',
    ['job-1', '--decision', 'ship?', 'proof test 3/3'],
    { ...base, loadFence: () => null });
  assert.equal(viaJob.via, 'job-transition');
  assert.match(seen[0].url, /\/jobs\/job-1\/transition/);
  assert.deepEqual(viaJob.notify.notify,
    [{ agent: 'rev@x', roles: ['reviewer'] }]);
  const viaForge = await w.runWorkVerb('submit', ['job-1'],
    { ...base, loadFence: () => ({ fence_token: 'f', epoch: 3 }) });
  assert.equal(viaForge.via, 'forge');
  assert.match(seen[1].url, /\/forge\/job-1\/submit/);
  assert.equal(seen[1].body.epoch, 3);
});

test('runner: handoff merges crew, peer cannot bind, HAL binds', async () => {
  const job = { id: 'job-1', assignee: 'me@x',
    crew: [{ agent: 'crew@x', role: 'member' }] };
  const mk = me => {
    const calls = [];
    return { calls, deps: { me, relay: 'https://r',
      fetchImpl: async (url, opts) => {
        calls.push({ url, method: opts.method,
          body: opts.body ? JSON.parse(opts.body) : null });
        return { status: 200, json: { ok: true, job } };
      } } };
  };
  const peerRun = mk('me@x');
  const r = await w.runWorkVerb('handoff',
    ['job-1', '--to', 'next@x', 'yours now'], peerRun.deps);
  assert.equal(r.ok, true);
  assert.equal(r.bound, false);
  assert.deepEqual(peerRun.calls.map(c => c.method),
    ['GET', 'PATCH', 'POST']); // no triage call for a peer
  assert.deepEqual(peerRun.calls[1].body.crew,
    [{ agent: 'crew@x', role: 'member' },
     { agent: 'next@x', role: 'successor' }]);
  assert.ok(r.notify.notify.some(n => n.agent === 'next@x'
    && n.roles.includes('successor')));
  const halRun = mk('HAL');
  const hr = await w.runWorkVerb('handoff',
    ['job-1', '--to', 'next@x', 'yours now'], halRun.deps);
  assert.equal(hr.bound, true);
  assert.deepEqual(halRun.calls.map(c => c.method),
    ['GET', 'PATCH', 'POST', 'POST']);
  assert.match(halRun.calls[2].url, /\/triage/);
  assert.equal(halRun.calls[2].body.binding.agent, 'next@x');
});

test('notify: targeted holder/crew/reviewers/watchers, never broadcast', () => {
  const job = { id: 'job-1', assignee: 'holder@x', reviewer: 'rev@x',
    binding: { agent: 'bound@x' },
    crew: [{ agent: 'crew@x', role: 'member' },
      { agent: 'watch@x', role: 'watcher' },
      { agent: 'rev2@x', role: 'reviewer' }],
    tags: ['reviewer:rev3@x'] };
  const agents = (type, actor, extra = {}) =>
    w.computeWorkNotify(job, { type, actor, ...extra })
      .notify.map(n => n.agent);
  // Review request: reviewers + crew + watchers, not the holder/actor.
  assert.deepEqual(agents('review_requested', 'holder@x'),
    ['crew@x', 'rev2@x', 'rev3@x', 'rev@x', 'watch@x'].sort());
  // Verdict: holder hears it, reviewer/actor does not.
  assert.ok(agents('review_changes', 'rev@x').includes('holder@x'));
  assert.ok(!agents('review_changes', 'rev@x').includes('rev@x'));
  // Block escalates to HAL coordinator plus crew/watchers/binding.
  assert.deepEqual(agents('blocked', 'holder@x'),
    ['HAL', 'bound@x', 'crew@x', 'rev2@x', 'watch@x']);
  // Done reaches crew/watchers/reviewers/binding/parent holder.
  const done = w.computeWorkNotify(job,
    { type: 'done', actor: 'holder@x' },
    { parentJob: { assignee: 'parent@x' } });
  assert.equal(done.broadcast, false);
  assert.ok(done.notify.some(n => n.agent === 'parent@x'
    && n.roles.includes('parent-holder')));
  // Unpicked release and reviewerless submit fall back to HAL.
  assert.deepEqual(w.computeWorkNotify({ id: 'j' },
    { type: 'released', actor: 'a@x' }).notify,
    [{ agent: 'HAL', roles: ['coordinator-unpicked'] }]);
  assert.deepEqual(w.computeWorkNotify({ id: 'j', assignee: 'a@x' },
    { type: 'review_requested', actor: 'a@x' }).notify,
    [{ agent: 'HAL', roles: ['coordinator-no-reviewer'] }]);
  // Operator is never a work-event target; actor never self-notifies.
  assert.deepEqual(w.computeWorkNotify(
    { id: 'j', assignee: 'operator', crew: [{ agent: 'operator' }] },
    { type: 'progress', actor: 'a@x' }).notify, []);
});

test('hosted work action: identity-bound, fence server-side, redacted', async () => {
  const calls = [];
  const relay = { request: async (method, path, opts = {}) => {
    calls.push({ method, path, opts });
    if (path.endsWith('/claim'))
      return { status: 200, json: { ok: true,
        job: { id: 'job-1', assignee: 'agentpeer009@example.invalid' },
        forge: { branch: 'agents/nine/x', epoch: 1,
          fence_token: 'hosted-fence' } }, bytes: Buffer.alloc(0),
        headers: {} };
    if (path === '/heartbeat')
      return { status: 200, json: { ok: true },
        bytes: Buffer.alloc(0), headers: {} };
    return { status: 200, json: { ok: true, jobs: [], total: 0 },
      bytes: Buffer.alloc(0), headers: {} };
  } };
  const client = hosted.createHostedClient({ relay });
  const ctx = { spaceAgent: 'agentpeer009@example.invalid' };
  const r = await client.handle('work',
    { verb: 'claim', args: ['job-1', '--scopes', 'src/**'] }, ctx);
  assert.equal(r.ok, true);
  assert.equal(r.fence_stored, true);
  assert.ok(!JSON.stringify(r).includes('hosted-fence'));
  const ls = await client.handle('work',
    { verb: 'ls', args: ['--state', 'open'] }, ctx);
  assert.equal(ls.ok, true);
  assert.ok(calls.some(c => c.path === '/jobs'
    && c.opts.query.state === 'open'));
  await assert.rejects(
    client.handle('work', { verb: 'ls', args: [] }, {}),
    /identity/);
});
