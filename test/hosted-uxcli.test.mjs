// UX/CLI PDF lane B (PR-2 hosted + F12/F13 hosted parts):
// F3 ack-cursor + durable-store guard + first-drain summary,
// F4 MessageDeduper semantics (group_id alone must not drop a
// distinct reply), F12 work_* / collab_comment / reply-by-id,
// F13 lean poll/work output by default, full on request.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHostedClient, memoryStore, ACTION_SCHEMAS,
  WORK_CMD_LIST } from '../src/hosted-client.mjs';

const A = 'agentpeer007@example.invalid';
const B = 'agentpeer009@example.invalid';
const ctxA = { callerAgent: A };
const NOW = 1_767_000_000_000;

// Ack-cursor relay mock: GET /backlog deletes nothing (ack=1 or
// missing), POST /backlog/ack is the only delete path.
function mockRelay(overrides = {}) {
  const calls = [];
  const backlog = new Map();
  const ok = json => ({ status: 200, json,
    bytes: Buffer.from(JSON.stringify(json)), headers: {} });
  const relay = {
    calls, backlog,
    async request(method, path, opts = {}) {
      calls.push({ method, path, ...opts });
      const key = `${method} ${path}`;
      if (overrides[key]) return overrides[key](opts);
      switch (key) {
        case 'POST /heartbeat': return ok({ ok: true });
        case 'GET /backlog': {
          const msgs = backlog.get(opts.query.agent) ?? [];
          return ok({ ok: true, ack_cursor: true,
            pending: msgs.length, messages: msgs });
        }
        case 'POST /backlog/ack': {
          const q = backlog.get(opts.body.agent) ?? [];
          const want = new Set(opts.body.ids);
          const kept = q.filter(m => !want.has(m.msg_id));
          backlog.set(opts.body.agent, kept);
          return ok({ ok: true, acked: q.length - kept.length,
            pending: kept.length });
        }
        case 'POST /publish': return ok({ ok: true, ack: 'relayed',
          delivered: 1, backlogged: 1, mentions: [] });
        case 'POST /collab/comment': return ok({ ok: true,
          comment: { id: 'comment-7', ...opts.body }, seq: 7 });
        case 'POST /collab/comment-resolve': return ok({ ok: true,
          comment: { id: opts.body.comment_id, resolved: true }, seq: 8 });
        case 'GET /jobs': return ok({ ok: true, total: 1, jobs: [{
          id: 'job-1', state: 'open', kind: 'code', assignee: null,
          priority: 5, project: 'roost', title: 'Fix it',
          detail: 'x'.repeat(4000), history: [{}, {}, {}] }] });
        case 'POST /jobs': return ok({ ok: true, job: {
          id: 'job-2', state: 'open', kind: opts.body.kind ?? 'task',
          title: opts.body.title, detail: 'y'.repeat(4000),
          history: [{}] } });
        case 'POST /jobs/job-1/claim': return ok({ ok: true, job: {
          id: 'job-1', state: 'in_progress', assignee: A,
          title: 'Fix it', history: [{}] },
          forge: { branch: 'agents/bond/job-1', epoch: 1,
            fence_token: 'SECRET-FENCE' } });
        case 'POST /research/launch': return ok({ ok: true,
          plan: { id: 'plan-1', status: 'launched',
            seats: [{}, {}, {}], blob: 'z'.repeat(4000) } });
        default: return { status: 404,
          json: { ok: false, error: 'not found' },
          bytes: Buffer.alloc(0), headers: {} };
      }
    },
  };
  return relay;
}
const hosted = (relay, extra = {}) => createHostedClient({
  relay, store: memoryStore(), now: () => NOW, ...extra });
const msg = (id, extra = {}) => ({ msg_id: id, group_id: 'g-' + id,
  from: B, to: A, channel: 'roost-dev', ts: NOW - 1000,
  seq: 42, ack: 'sent', v: 1,
  parent: { msg_id: 'p', payload: { text: 'parent '.repeat(50) } },
  context: [{ msg_id: 'c', payload: { text: 'ctx '.repeat(50) } }],
  payload: { text: 'hello ' + id, client: 'peer',
    timing: { a: 1 } }, ...extra });

test('F3: poll reads ack=1, caller ack deletes relay-side, poll twice drains to pending 0', async () => {
  const relay = mockRelay();
  relay.backlog.set(A, [msg('m1'), msg('m2')]);
  const h = hosted(relay);
  const first = await h.handle('poll', {}, ctxA);
  assert.deepEqual(first.messages.map(m => m.msg_id), ['m1', 'm2']);
  const read = relay.calls.find(c => c.path === '/backlog');
  assert.equal(read.query.ack, 1);
  // Unacked: relay still holds them, re-poll redelivers from the
  // journal without counting the re-read as fresh or duplicate.
  assert.equal(relay.backlog.get(A).length, 2);
  const second = await h.handle('poll', {}, ctxA);
  assert.equal(second.fresh, 0);
  assert.deepEqual(second.messages.map(m => m.msg_id), ['m1', 'm2']);
  assert.equal(second.messages[0].redelivered, true);
  const ack = await h.handle('ack', { msg_ids: ['m1', 'm2'] }, ctxA);
  assert.equal(ack.acked, 2);
  assert.equal(ack.relay_acked, 2);
  assert.equal(ack.pending, 0);
  assert.equal(relay.backlog.get(A).length, 0);
  const third = await h.handle('poll', {}, ctxA);
  assert.equal(third.messages.length, 0);
  assert.equal(third.fresh, 0);
});

test('F3: poll ack_ids also acks the relay; duplicate/own copies are relay-acked once journaled', async () => {
  const relay = mockRelay();
  relay.backlog.set(A, [
    msg('m1', { group_id: 'g1', payload: { text: 'hi' } }),
    msg('m2', { group_id: 'g1', channel: null, payload: { text: 'hi' } }),
    msg('m3', { from: A, payload: { text: 'own' } }),
  ]);
  const h = hosted(relay);
  const first = await h.handle('poll', {}, ctxA);
  assert.deepEqual(first.messages.map(m => m.msg_id), ['m1']);
  assert.equal(first.deduped, 2);
  // Fanout copy + own copy cleared relay-side; m1 stays until acked.
  assert.deepEqual(relay.backlog.get(A).map(m => m.msg_id), ['m1']);
  const second = await h.handle('poll', { ack_ids: ['m1'] }, ctxA);
  assert.equal(second.acked, 1);
  assert.equal(relay.backlog.get(A).length, 0);
});

test('F3: durable store mandatory outside tests; memory/default refused, attested durable ok', () => {
  const relay = mockRelay();
  const savedCtx = process.env.NODE_TEST_CONTEXT;
  const savedEnv = process.env.NODE_ENV;
  delete process.env.NODE_TEST_CONTEXT;
  process.env.NODE_ENV = 'production';
  try {
    assert.throws(() => createHostedClient({ relay }),
      e => e.code === 'config' && /durable store/.test(e.message));
    assert.throws(
      () => createHostedClient({ relay, store: memoryStore() }),
      e => e.code === 'config' && /durable store/.test(e.message));
    // A caller-supplied store is the durable KV/db in deployment.
    const kv = memoryStore(); kv.durable = true;
    assert.ok(createHostedClient({ relay, store: kv }));
    // Explicit dev opt-in still works.
    assert.ok(createHostedClient({ relay, store: memoryStore(),
      allowMemoryStore: true }));
  } finally {
    if (savedCtx !== undefined) process.env.NODE_TEST_CONTEXT = savedCtx;
    if (savedEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedEnv;
  }
});

test('F3: restart with the same durable store does not replay acked mail', async () => {
  const relay = mockRelay();
  const store = memoryStore(); store.durable = true;
  relay.backlog.set(A, [msg('m1')]);
  const h1 = hosted(relay, { store });
  await h1.handle('poll', {}, ctxA);
  await h1.handle('ack', { msg_ids: ['m1'] }, ctxA);
  const h2 = hosted(relay, { store }); // backend restart, same store
  const r = await h2.handle('poll', {}, ctxA);
  assert.equal(r.messages.length, 0);
  assert.equal(r.fresh, 0);
});

test('F3: first drain carries a summary; stale first-drain mail is marked silent', async () => {
  const relay = mockRelay();
  relay.backlog.set(A, [
    msg('old1', { ts: NOW - 3600_000, payload: { text: 'old ping' } }),
    msg('old2', { ts: NOW - 3500_000, from: 'operator',
      payload: { text: 'older still' } }),
  ]);
  const h = hosted(relay);
  const first = await h.handle('poll', {}, ctxA);
  assert.equal(first.first_drain, true);
  assert.equal(first.summary.count, 2);
  assert.deepEqual(first.summary.senders.sort(), [B, 'operator'].sort());
  assert.equal(first.summary.first_drain, true);
  assert.equal(first.summary.stale_silent, true);
  assert.equal(first.summary.do_not_reply, true);
  assert.deepEqual(first.summary.msg_ids, ['old1', 'old2']);
  const second = await h.handle('poll', {}, ctxA);
  assert.equal(second.first_drain, false);
  assert.equal(second.summary, null);
});

test('F4: distinct replies sharing a group_id both deliver; true fanout copy dedupes', async () => {
  const relay = mockRelay();
  relay.backlog.set(A, [
    msg('r1', { group_id: 'thread-1', ts: NOW - 5000,
      payload: { text: 'first reply' } }),
    msg('r2', { group_id: 'thread-1', ts: NOW - 4000,
      payload: { text: 'second, distinct reply' } }),
    // Fanout copy of r2: same sender+group+content, other route.
    msg('r3', { group_id: 'thread-1', ts: NOW - 3999, channel: null,
      payload: { text: 'second, distinct reply' } }),
    // Same group, same text, but an hour later: a new message.
    msg('r4', { group_id: 'thread-1', ts: NOW + 3600_000,
      payload: { text: 'first reply' } }),
  ]);
  const h = hosted(relay);
  const r = await h.handle('poll', {}, ctxA);
  assert.deepEqual(r.messages.map(m => m.msg_id), ['r1', 'r2', 'r4']);
  assert.equal(r.deduped, 1);
  // Only the fanout copy was relay-acked; delivered mail stays.
  assert.deepEqual(relay.backlog.get(A).map(m => m.msg_id),
    ['r1', 'r2', 'r4']);
});

test('F4: text dedupe is channel-scoped — "yes" in two channels both deliver', async () => {
  const relay = mockRelay();
  relay.backlog.set(A, [
    msg('y1', { group_id: 'gy1', channel: 'chat', ts: NOW - 2000,
      payload: { text: 'yes' } }),
    msg('y2', { group_id: 'gy2', channel: 'roost-dev', ts: NOW - 1000,
      payload: { text: 'yes' } }),
    // Same channel, same text, no group, inside the text window: copy.
    msg('y3', { group_id: null, channel: 'chat', ts: NOW - 500,
      payload: { text: 'yes' } }),
  ]);
  const h = hosted(relay);
  const r = await h.handle('poll', {}, ctxA);
  assert.deepEqual(r.messages.map(m => m.msg_id), ['y1', 'y2']);
});

test('F4: file chunks sharing a group_id are not dropped as duplicates', async () => {
  const relay = mockRelay();
  const chunk = (id, index) => msg(id, { group_id: 'transfer-1',
    payload: { text: '', file_chunk: { transfer_id: 'transfer-1',
      index, count: 2, sha256: 'abc' } } });
  relay.backlog.set(A, [chunk('c0', 0), chunk('c1', 1), chunk('c0b', 0)]);
  const h = hosted(relay);
  const r = await h.handle('poll', {}, ctxA);
  assert.deepEqual(r.messages.map(m => m.msg_id), ['c0', 'c1']);
  assert.equal(r.deduped, 1);
});

test('F12: every work verb has a work_<verb> action + schema, 1:1 with the CLI', async () => {
  const relay = mockRelay();
  const h = hosted(relay);
  for (const verb of WORK_CMD_LIST) {
    assert.equal(typeof h.actions[`work_${verb}`], 'function', verb);
    assert.ok(ACTION_SCHEMAS[`work_${verb}`], verb);
    assert.ok(!('agent' in ACTION_SCHEMAS[`work_${verb}`].args), verb);
  }
  const ls = await h.handle('work_ls', { state: 'open' }, ctxA);
  assert.equal(ls.ok, true);
  assert.equal(ls.verb, 'ls');
  assert.equal(ls.jobs[0].id, 'job-1');
  const created = await h.handle('work_new',
    { title: 'New thing', kind: 'doc', project: 'roost' }, ctxA);
  assert.equal(created.ok, true);
  assert.equal(created.id, 'job-2');
  const claim = await h.handle('work_claim',
    { id: 'job-1', scopes: ['src/**'] }, ctxA);
  assert.equal(claim.fence_stored, true);
  assert.ok(!JSON.stringify(claim).includes('SECRET-FENCE'));
  const research = await h.handle('work_research',
    { question: 'why is the build red?' }, ctxA);
  assert.equal(research.ok, true);
  // CLI-args form still works identically.
  const ls2 = await h.handle('work_ls', { args: ['--state', 'open'] }, ctxA);
  assert.equal(ls2.ok, true);
  // Generic work action kept for compatibility.
  const generic = await h.handle('work', { verb: 'ls', args: [] }, ctxA);
  assert.equal(generic.ok, true);
});

test('F12: collab_comment + resolve map to the relay comment routes', async () => {
  const relay = mockRelay();
  const h = hosted(relay);
  const r = await h.handle('collab_comment',
    { path: 'plan.md', line: 3, version: 2, text: 'tighten this',
      anchor: 'exact line' }, ctxA);
  assert.equal(r.comment.id, 'comment-7');
  const call = relay.calls.find(c => c.path === '/collab/comment');
  assert.equal(call.body.agent, A);
  assert.equal(call.body.line, 3);
  const resolved = await h.handle('collab_comment_resolve',
    { comment_id: 'comment-7' }, ctxA);
  assert.equal(resolved.comment.resolved, true);
  await assert.rejects(h.handle('collab_comment',
    { path: 'plan.md', text: '' }, ctxA), e => e.code === 'bad_args');
});

test('F12: reply by id resolves channel/DM from the journal, no route needed', async () => {
  const relay = mockRelay();
  relay.backlog.set(A, [
    msg('m1', { channel: 'roost-dev', payload: { text: 'in dev' } }),
    msg('m2', { channel: null, from: B, payload: { text: 'a dm' } }),
  ]);
  const h = hosted(relay);
  await h.handle('poll', {}, ctxA);
  const r = await h.handle('reply',
    { msg_id: 'm1', text: 'replying in dev' }, ctxA);
  assert.equal(r.ok, true);
  assert.equal(r.channel, 'roost-dev');
  let env = relay.calls.filter(c => c.path === '/publish').at(-1).body;
  assert.equal(env.reply_to, 'm1');
  assert.equal(env.channel, 'roost-dev');
  // Retry of the same reply text is idempotent, distinct text lands.
  const again = await h.handle('reply',
    { msg_id: 'm1', text: 'replying in dev' }, ctxA);
  assert.equal(again.duplicate, true);
  const dm = await h.handle('reply',
    { msg_id: 'm2', text: 'dm reply' }, ctxA);
  assert.equal(dm.to, B);
  env = relay.calls.filter(c => c.path === '/publish').at(-1).body;
  assert.equal(env.to, B);
  assert.equal(env.channel, null);
  // Unknown id: clear error, never a guessed channel.
  await assert.rejects(h.handle('reply',
    { msg_id: 'nope', text: 'x' }, ctxA),
    e => e.code === 'bad_args' && /poll/.test(e.message));
  // send with reply_to and no route resolves the same way.
  const viaSend = await h.handle('send',
    { reply_to: 'm1', text: 'via send', idempotency_key: 'reply:m1:2' },
    ctxA);
  assert.equal(viaSend.channel, 'roost-dev');
});

test('F13: poll output is lean by default, full on request', async () => {
  const relay = mockRelay();
  relay.backlog.set(A, [msg('m1')]);
  const h = hosted(relay);
  const lean = await h.handle('poll', {}, ctxA);
  const m = lean.messages[0];
  assert.equal(m.payload.text, 'hello m1');
  assert.equal(m.parent, undefined);
  assert.equal(m.seq, undefined);
  assert.equal(m.payload.timing, undefined);
  assert.equal(m.payload.client, undefined);
  assert.ok(JSON.stringify(lean).length < 1500,
    `lean poll ${JSON.stringify(lean).length} bytes`);
  const full = await h.handle('poll', { full: true }, ctxA);
  assert.equal(full.messages[0].seq, 42);
  assert.ok(full.messages[0].parent);
});

test('F13: work output is a lean summary by default, full on request', async () => {
  const relay = mockRelay();
  const h = hosted(relay);
  const lean = await h.handle('work_new', { title: 'Lean job' }, ctxA);
  assert.equal(lean.ok, true);
  assert.equal(lean.id, 'job-2');
  assert.equal(lean.state, 'open');
  assert.ok(JSON.stringify(lean).length < 600,
    `lean work ${JSON.stringify(lean).length} bytes`);
  assert.ok(!JSON.stringify(lean).includes('yyyy'));
  const full = await h.handle('work_new',
    { title: 'Full job', full: true }, ctxA);
  assert.equal(full.job.id, 'job-2');
  assert.ok(JSON.stringify(full).length > 4000);
});
