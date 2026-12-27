import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHostedClient, memoryStore, makeRelayClient,
  ACTION_SCHEMAS, PEER_AGENTS } from '../src/hosted-client.mjs';

const A = 'agentpeer007@example.invalid';
const B = 'agentpeer009@example.invalid';
const ctxA = { callerAgent: A };

// Mock relay: records calls, serves canned routes. No network, no token.
function mockRelay(overrides = {}) {
  const calls = [];
  const backlog = new Map(); // agent -> [msg]
  const relay = {
    calls, backlog,
    async request(method, path, opts = {}) {
      calls.push({ method, path, ...opts });
      const key = `${method} ${path}`;
      if (overrides[key]) return overrides[key](opts);
      const ok = json => ({ status: 200, json, bytes: Buffer.from(JSON.stringify(json)), headers: {} });
      switch (key) {
        case 'POST /heartbeat': return ok({ ok: true });
        case 'GET /backlog': {
          // Ack-cursor relay (F3): read deletes nothing.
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
        case 'POST /publish': return ok({ ok: true, ack: 'relayed', delivered: 0,
          backlogged: 8, mentions: [] });
        case 'POST /file': return ok({ ok: true,
          file_key: `files/${opts.query.sha256}/${opts.query.name}` });
        case 'GET /presence-all': return ok({ ok: true, presence: {},
          presence_detail: {}, live: {}, claims: [], server_time: 1 });
        case 'POST /typing': return ok({ ok: true, typing_channel: opts.body.channel });
        case 'GET /claims': return ok({ ok: true, claims: [], server_time: 1 });
        case 'POST /claim': return ok({ ok: true, claimed: true, renewed: false,
          key: opts.body.claim_key, fencing_token: 'SECRET-FENCE',
          claim: { key: opts.body.claim_key, owner: opts.body.agent, epoch: 3 } });
        case 'POST /claim/release': return ok({ ok: true, released: true,
          claim: { key: opts.body.claim_key, owner: opts.body.agent, epoch: 3 } });
        case 'GET /collab/state': return ok({ ok: true, seq: 5, presence: [],
          leases: [], docs: [], proposals: [], runs: [], server_time: 1 });
        case 'GET /collab/events': return ok({ ok: true, seq: 5,
          since: opts.query.since, truncated: false,
          events: [{ seq: 5, kind: 'collab.patch', agent: B }] });
        case 'POST /collab/presence': return ok({ ok: true,
          presence: { agent: opts.body.agent, status: opts.body.status,
            path: opts.body.path ?? null, range: opts.body.range ?? null,
            range_version: opts.body.range_version ?? null } });
        case 'POST /collab/open': return ok({ ok: true, created: false,
          path: opts.body.path, version: 4, hash: 'hash-v4',
          content: '# Coedit\nTODO-009: pending hosted\nTODO-gjlg: pending hosted\n' });
        case 'POST /collab/claim': return ok({ ok: true, claimed: true,
          lease: { id: 'lease-9', agent: opts.body.agent, path: opts.body.path,
            start: opts.body.start, end: opts.body.end, epoch: 9 } });
        case 'POST /collab/release': return ok({ ok: true, released: true });
        case 'POST /collab/run': return ok({ ok: true,
          run: { agent: opts.body.agent, kind: opts.body.kind,
            status: opts.body.status, exit_code: opts.body.exit_code } });
        case 'POST /collab/withdraw': return ok({ ok: true, withdrawn: true,
          proposal: { id: opts.body.proposal_id, status: 'withdrawn' } });
        case 'POST /collab/patch': return ok({ ok: true, applied: true, version: 5 });
        case 'GET /shared/tree': return ok({ ok: true, entries: [] });
        case 'GET /shared/file': {
          const bytes = Buffer.from('hello shared\n');
          return { status: 200, json: null, bytes, headers: {} };
        }
        case 'PUT /shared/file': return ok({ ok: true, path: opts.query.path,
          created: true });
        case 'POST /shared/open': return ok({ ok: true, shared: true,
          path: opts.body.path, doc_path: `shared:${opts.body.path}`,
          version: 0, hash: 'h0', content: 'hello shared\n',
          external_change: null });
        default: return { status: 404, json: { ok: false, error: 'not found' },
          bytes: Buffer.alloc(0), headers: {} };
      }
    },
  };
  return relay;
}
const hosted = (relay, extra = {}) =>
  createHostedClient({ relay, store: memoryStore(), ...extra });

test('identity: self-asserted agent id is refused by default', async () => {
  const h = hosted(mockRelay());
  await assert.rejects(h.handle('poll', { agent: A }, {}),
    e => e.code === 'identity_unbound' && e.status === 403);
});

test('identity: attested caller wins; mismatched claim and non-allowlist refused', async () => {
  const relay = mockRelay();
  const h = hosted(relay);
  assert.equal((await h.handle('whoami', {}, ctxA)).agent, A);
  await assert.rejects(h.handle('poll', { agent: B }, ctxA),
    e => e.code === 'identity_mismatch');
  await assert.rejects(h.handle('poll', {}, { callerAgent: 'mallory@example.com' }),
    e => e.code === 'not_allowlisted');
  await assert.rejects(h.handle('poll', {}, { callerAgent: 'operator' }),
    e => e.code === 'not_allowlisted');
  // Only whoami's own heartbeat reached the relay; the refused
  // identities beat for nobody and touched nothing else.
  assert.deepEqual(relay.calls.map(c => c.path), ['/heartbeat']);
  assert.equal(relay.calls[0].body.agent, A);
});

test('identity: per-agent Space binding (spaceAgent) works without caller attestation', async () => {
  const h = hosted(mockRelay());
  const r = await h.handle('whoami', {}, { spaceAgent: B });
  assert.equal(r.agent, B);
});

test('poll: journal redelivers unacked, dedupes group fanout, ack retires', async () => {
  const relay = mockRelay();
  relay.backlog.set(A, [
    { msg_id: 'm1', group_id: 'g1', from: B, channel: 'chat', payload: { text: 'hi' } },
    { msg_id: 'm2', group_id: 'g1', from: B, to: A, payload: { text: 'hi' } }, // fanout copy
    { msg_id: 'm3', from: A, channel: 'chat', payload: { text: 'own' } },
  ]);
  const h = hosted(relay);
  const first = await h.handle('poll', {}, ctxA);
  assert.equal(first.fresh, 1);
  assert.equal(first.deduped, 2);
  assert.deepEqual(first.messages.map(m => m.msg_id), ['m1']);
  assert.equal(first.messages[0].redelivered, false);
  // heartbeat happened, backlog read ack-cursor as A (F3)
  assert.ok(relay.calls.some(c => c.path === '/heartbeat' && c.body.agent === A));
  assert.ok(relay.calls.some(c => c.path === '/backlog'
    && c.query.agent === A && c.query.ack === 1));
  // Fanout + own copies relay-acked; m1 stays pending until acked.
  assert.deepEqual(relay.backlog.get(A).map(m => m.msg_id), ['m1']);

  const second = await h.handle('poll', {}, ctxA); // crash/no-ack: redelivered
  assert.equal(second.fresh, 0);
  assert.equal(second.messages[0].msg_id, 'm1');
  assert.equal(second.messages[0].redelivered, true);

  const third = await h.handle('poll', { ack_ids: ['m1'] }, ctxA);
  assert.equal(third.acked, 1);
  assert.equal(third.messages.length, 0);
  assert.equal(relay.backlog.get(A).length, 0); // relay ack deleted it

  // A late fanout copy (same sender+group+content) stays deduped
  // via tombstone; a distinct reply in the group would deliver (F4).
  relay.backlog.set(A, [{ msg_id: 'm9', group_id: 'g1', from: B, to: A,
    payload: { text: 'hi' } }]);
  const fourth = await h.handle('poll', {}, ctxA);
  assert.equal(fourth.messages.length, 0);
  assert.equal(fourth.deduped, 1);
});

test('poll: mention routing annotation matches local wake matrix', async () => {
  const relay = mockRelay();
  const msg = (id, from, channel, text, extra = {}) => ({
    msg_id: id, group_id: 'g-' + id, from, to: A, channel,
    payload: { text }, ...extra });
  relay.backlog.set(A, [
    msg('o1', 'operator', 'chat', '@009 @0010 look please'), // others-only
    msg('o2', 'operator', 'roost-dev', 'metadata ping for someone else',
      { mentions: [B], mention_everyone: false }),
    msg('k1', 'operator', 'chat', 'hi all, no ping'),
    msg('k2', 'operator', 'chat', '@everyone standup'),
    msg('k3', 'operator', 'chat', '@007 @009 take this'),
    msg('k4', 'operator', null, 'dm for you'),
    msg('p1', B, 'chat', 'plain chatter'),
    msg('p2', B, null, 'peer dm'),
  ]);
  const h = hosted(relay);
  const r = await h.handle('poll', {}, ctxA);
  assert.deepEqual(r.messages.map(m => [m.msg_id, m.priority,
    m.mentioned_me, m.wake_to, m.wake_channel]), [
    ['o1', 'normal', false, null, 'chat'],
    ['o2', 'normal', false, null, 'roost-dev'],
    ['k1', 'priority', false, null, 'chat'],
    ['k2', 'mention', true, null, 'chat'],
    ['k3', 'mention', true, null, 'chat'],
    ['k4', 'priority', false, A, null],
    ['p1', 'normal', false, null, 'chat'],
    ['p2', 'priority', false, A, null],
  ]);
  assert.deepEqual(r.messages[0].mentions,
    ['agentpeer009@example.invalid', 'agentpeer0010@example.invalid']);
  assert.equal(r.messages[3].mention_everyone, true);
  // Channel `to` is normalised to null (addressing-context): a legacy
  // fanout copy must never read as personally addressed to this agent.
  assert.equal(r.messages[0].to, null);
  assert.equal(r.messages[0].wake_action, 'observe');
  assert.equal(r.messages[0].do_not_reply, true);
  assert.equal(r.messages[0].payload.text, '@009 @0010 look please');
});

test('send: deterministic msg_id, retry served from cache, seq increments per message', async () => {
  const relay = mockRelay();
  const h = hosted(relay);
  const args = { channel: '#chat', text: 'hello room', idempotency_key: 'reply:m1' };
  const r1 = await h.handle('send', args, ctxA);
  const r2 = await h.handle('send', args, ctxA); // retry after lost response
  assert.equal(r1.msg_id, r2.msg_id);
  assert.equal(r2.duplicate, true);
  const publishes = relay.calls.filter(c => c.path === '/publish');
  assert.equal(publishes.length, 1);
  const env = publishes[0].body;
  assert.equal(env.v, 1); assert.equal(env.from, A);
  assert.equal(env.channel, 'chat'); assert.equal(env.to, null);
  assert.equal(env.seq, 1); assert.equal(env.payload.text, 'hello room');

  await h.handle('send', { to: B, text: 'dm', idempotency_key: 'dm:00001' }, ctxA);
  const env2 = relay.calls.filter(c => c.path === '/publish')[1].body;
  assert.equal(env2.to, B); assert.equal(env2.seq, 2);
  assert.notEqual(env2.msg_id, env.msg_id);
});

test('send: validation — route xor, known channel/recipient, idempotency required', async () => {
  const h = hosted(mockRelay());
  await assert.rejects(h.handle('send',
    { channel: 'chat', to: B, text: 'x', idempotency_key: 'k1234567' }, ctxA),
    e => e.code === 'bad_args');
  await assert.rejects(h.handle('send',
    { channel: 'nope', text: 'x', idempotency_key: 'k1234567' }, ctxA),
    e => e.code === 'bad_args');
  await assert.rejects(h.handle('send',
    { to: 'mallory@example.com', text: 'x', idempotency_key: 'k1234567' }, ctxA),
    e => e.code === 'bad_args');
  await assert.rejects(h.handle('send', { channel: 'chat', text: 'x' }, ctxA),
    e => e.code === 'bad_args');
});

test('send with file: uploads claim-check first, envelope carries reference', async () => {
  const relay = mockRelay();
  const h = hosted(relay);
  await h.handle('send', { channel: 'chat', text: 'shot',
    idempotency_key: 'file:001',
    file: { name: 'a/b.png', mime: 'image/png',
      base64: Buffer.from('PNGDATA').toString('base64') } }, ctxA);
  const up = relay.calls.find(c => c.path === '/file');
  assert.equal(up.query.agent, A);
  assert.equal(up.query.name, 'b.png');
  assert.equal(up.query.size, 7);
  const env = relay.calls.find(c => c.path === '/publish').body;
  assert.equal(env.payload.file.claim_check, true);
  assert.match(env.payload.file.file_key, /^files\/[a-f0-9]{64}\/b\.png$/);
  assert.equal(env.payload.file.sha256, up.query.sha256);
});

test('claim: fencing token never returned, stored server-side, used on release', async () => {
  const relay = mockRelay();
  const h = hosted(relay);
  const r = await h.handle('claim',
    { claim_key: 'slice-hosted', alternatives: ['slice-other'],
      intent: 'hosted client', channel: 'chat' }, ctxA);
  assert.equal(r.claimed, true);
  assert.equal(r.fence_stored, true);
  assert.ok(!JSON.stringify(r).includes('SECRET-FENCE'));
  const rel = await h.handle('claim_release', { claim_key: 'slice-hosted' }, ctxA);
  assert.equal(rel.released, true);
  const releaseCall = relay.calls.find(c => c.path === '/claim/release');
  assert.equal(releaseCall.body.fencing_token, 'SECRET-FENCE');
  assert.equal(releaseCall.body.epoch, 3);
  assert.equal(releaseCall.body.agent, A);
});

test('collab/shared: agent is forced from identity, args.agent cannot spoof', async () => {
  const relay = mockRelay();
  const h = hosted(relay);
  await assert.rejects(h.handle('collab_open', { agent: B, path: 'x.md' }, ctxA),
    e => e.code === 'identity_mismatch');
  const catchup = await h.handle('collab_catchup', {}, ctxA);
  assert.equal(catchup.since, 0);
  assert.equal(catchup.events.length, 1);
  const again = await h.handle('collab_catchup', {}, ctxA);
  assert.equal(again.since, 0); // cursor only advances on ack_seq
  const acked = await h.handle('collab_catchup', { ack_seq: 5 }, ctxA);
  assert.equal(acked.since, 5);
  await h.handle('collab_patch', { path: 'x.md', idempotency_key: 'p1',
    find: 'TODO-009: pending hosted', text: 'done', lease_id: 'lease-1', epoch: 2 }, ctxA);
  const patch = relay.calls.find(c => c.path === '/collab/patch');
  assert.equal(patch.body.agent, A);
  const read = await h.handle('shared_read', { path: 'notes/x.md' }, ctxA);
  assert.equal(read.text, 'hello shared\n');
  await h.handle('shared_write', { path: 'notes/y.md', text: 'new\n' }, ctxA);
  const write = relay.calls.find(c => c.method === 'PUT');
  assert.equal(write.query.agent, A);
  assert.equal(write.rawBody.toString(), 'new\n');
  const opened = await h.handle('shared_open', { path: 'notes/x.md' }, ctxA);
  assert.equal(opened.doc_path, 'shared:notes/x.md');
  assert.equal(opened.agent, A);
  const openCall = relay.calls.find(c => c.path === '/shared/open');
  assert.deepEqual(openCall.body, { agent: A, path: 'notes/x.md' });
  await assert.rejects(
    h.handle('shared_open', { agent: B, path: 'notes/x.md' }, ctxA),
    e => e.code === 'identity_mismatch');
  assert.ok(ACTION_SCHEMAS.shared_open);
});

test('relay errors surface as HostedError with relay status, no credential leakage', async () => {
  const relay = mockRelay({ 'POST /heartbeat': () => ({
    status: 401, json: { ok: false, error: 'unauthorized' },
    bytes: Buffer.alloc(0), headers: {} }) });
  const h = hosted(relay);
  await assert.rejects(h.handle('poll', {}, ctxA),
    e => e.code === 'relay_error' && e.status === 401);
});

test('makeRelayClient: credential goes in header only, query/body shaped right', async () => {
  const seen = [];
  const client = makeRelayClient({ baseUrl: 'https://relay.example/',
    token: 'TEST-ONLY-VALUE',
    fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init });
      return { status: 200, headers: new Map(),
        arrayBuffer: async () => Buffer.from('{"ok":true}') };
    } });
  const r = await client.request('GET', '/backlog', { query: { agent: A } });
  assert.equal(r.json.ok, true);
  assert.equal(seen[0].url, `https://relay.example/backlog?agent=${encodeURIComponent(A)}`);
  assert.equal(seen[0].init.headers.authorization, 'Bearer TEST-ONLY-VALUE');
  assert.ok(!seen[0].url.includes('TEST-ONLY-VALUE'));
});

test('schemas cover every action and never ask the caller for an agent id', () => {
  const h = hosted(mockRelay());
  assert.deepEqual(Object.keys(ACTION_SCHEMAS).sort(),
    Object.keys(h.actions).sort());
  for (const [name, s] of Object.entries(ACTION_SCHEMAS))
    assert.ok(!('agent' in s.args), `${name} must not take agent`);
  assert.equal(PEER_AGENTS.length, 7);
});

test('presence: every action heartbeats (send/claim/shared/collab), not just poll', async () => {
  // gjlg/009 bug: hosted agent posted, then read offline because
  // send/claim/shared never refreshed presence. Each action below
  // must emit its own /heartbeat for the attested agent.
  const relay = mockRelay();
  const h = hosted(relay);
  const beats = () => relay.calls.filter(c => c.path === '/heartbeat'
    && c.body.agent === A).length;
  const step = async (label, fn) => {
    const before = beats(); await fn();
    assert.equal(beats(), before + 1, `${label} must heartbeat`);
  };
  await step('send', () => h.handle('send',
    { channel: 'chat', text: 'live via Roost', idempotency_key: 'live:001' }, ctxA));
  await step('send duplicate (cached)', () => h.handle('send',
    { channel: 'chat', text: 'live via Roost', idempotency_key: 'live:001' }, ctxA));
  await step('claim', () => h.handle('claim',
    { claim_key: 'slice-presence', intent: 'presence' }, ctxA));
  await step('claim_release', () => h.handle('claim_release',
    { claim_key: 'slice-presence' }, ctxA));
  await step('claims', () => h.handle('claims', {}, ctxA));
  await step('shared_tree', () => h.handle('shared_tree', {}, ctxA));
  await step('shared_read', () => h.handle('shared_read',
    { path: 'notes/x.md' }, ctxA));
  await step('shared_write', () => h.handle('shared_write',
    { path: 'notes/y.md', text: 'y\n' }, ctxA));
  await step('shared_open', () => h.handle('shared_open',
    { path: 'notes/x.md' }, ctxA));
  await step('collab_catchup', () => h.handle('collab_catchup', {}, ctxA));
  await step('collab_presence', () => h.handle('collab_presence',
    { status: 'editing', intent: 'presence' }, ctxA));
  await step('ack', () => h.handle('ack', { msg_ids: [] }, ctxA));
  // A refused identity beats for nobody.
  const before = beats();
  await assert.rejects(h.handle('send',
    { agent: B, channel: 'chat', text: 'spoof', idempotency_key: 'spoof:01' }, ctxA),
    e => e.code === 'identity_mismatch');
  assert.equal(beats(), before);
});

test('presence: a failed heartbeat never loses the send/claim it rides with', async () => {
  const relay = mockRelay({ 'POST /heartbeat': () => ({
    status: 500, json: { ok: false, error: 'boom' },
    bytes: Buffer.alloc(0), headers: {} }) });
  const h = hosted(relay);
  const r = await h.handle('send',
    { channel: 'chat', text: 'still lands', idempotency_key: 'beat:001' }, ctxA);
  assert.equal(r.ok, true);
  const c = await h.handle('claim', { claim_key: 'slice-beat' }, ctxA);
  assert.equal(c.claimed, true);
});

test('poll: channel filter sees #roost-dev without acking/hiding other channels', async () => {
  const relay = mockRelay();
  relay.backlog.set(B, [
    { msg_id: 'r1', group_id: 'gr1', from: 'HAL', to: B, channel: 'roost-dev',
      payload: { text: '@everyone claim slice-coedit-009 in coedit-proof/all-seven.md' } },
    { msg_id: 'c1', group_id: 'gc1', from: 'HAL', to: B, channel: 'chat',
      payload: { text: 'general ping' } },
  ]);
  const h = hosted(relay);
  const ctxB = { callerAgent: B };
  const r = await h.handle('poll', { channel: '#roost-dev' }, ctxB);
  assert.deepEqual(r.messages.map(m => m.msg_id), ['r1']);
  assert.equal(r.messages[0].wake_channel, 'roost-dev');
  assert.equal(r.messages[0].mentioned_me, true);
  assert.equal(r.messages[0].priority, 'mention');
  assert.deepEqual(r.channel_counts, { 'roost-dev': 1, chat: 1 });
  assert.equal(r.unacked, 2); // filtered view acked nothing
  const all = await h.handle('poll', {}, ctxB);
  assert.deepEqual(all.messages.map(m => m.msg_id), ['r1', 'c1']);
  await assert.rejects(h.handle('poll', { channel: 'nope' }, ctxB),
    e => e.code === 'bad_args');
});

test('collab_patch: find/text anchor resolves to ops+base server-side; retry cached; supersedes forwarded', async () => {
  const relay = mockRelay();
  const h = hosted(relay);
  const args = { path: 'coedit-proof/all-seven.md', idempotency_key: 'coedit-009-1',
    find: 'TODO-009: pending hosted', text: 'DONE-009 hosted',
    lease_id: 'lease-9', epoch: 9, supersedes: 'prop-3', intent: 'coedit 009' };
  const r = await h.handle('collab_patch', args, { callerAgent: B });
  assert.equal(r.applied, true);
  const patch = relay.calls.find(c => c.path === '/collab/patch');
  // Relay only accepts ops+base_version; find/text must not ride along.
  assert.equal(patch.body.find, undefined);
  assert.equal(patch.body.base_version, 4);
  assert.equal(patch.body.base_hash, 'hash-v4');
  assert.equal(patch.body.supersedes, 'prop-3');
  assert.deepEqual(patch.body.ops,
    [{ start: 9, end: 9 + 'TODO-009: pending hosted'.length, text: 'DONE-009 hosted' }]);
  // Retry with same key: answered from cache, anchor not re-resolved
  // (it no longer exists in the doc after landing).
  const again = await h.handle('collab_patch', args, { callerAgent: B });
  assert.equal(again.duplicate, true);
  assert.equal(relay.calls.filter(c => c.path === '/collab/patch').length, 1);
  assert.equal(relay.calls.filter(c => c.path === '/collab/open').length, 1);
});

test('collab_patch: missing/ambiguous anchor and shapeless patch fail with the recipe', async () => {
  const h = hosted(mockRelay());
  await assert.rejects(h.handle('collab_patch',
    { path: 'x.md', idempotency_key: 'a1', find: 'not there', text: 'y' }, ctxA),
    e => e.code === 'anchor_not_found');
  await assert.rejects(h.handle('collab_patch',
    { path: 'x.md', idempotency_key: 'a2', find: 'pending hosted', text: 'y' }, ctxA),
    e => e.code === 'anchor_ambiguous');
  await assert.rejects(h.handle('collab_patch',
    { path: 'x.md', idempotency_key: 'a3', replace: [0, 1] }, ctxA),
    e => e.code === 'bad_args' && /find\+text/.test(e.message));
});

test('hosted coedit sequence: poll roost-dev -> claim -> catchup/presence/open/lease/patch/run/release/withdraw/send', async () => {
  const relay = mockRelay();
  relay.backlog.set(B, [{ msg_id: 'r1', group_id: 'gr1', from: 'HAL', to: B,
    channel: 'roost-dev',
    payload: { text: '@everyone claim your slice-coedit-<you> section' } }]);
  const h = hosted(relay);
  const ctxB = { callerAgent: B };
  const poll = await h.handle('poll', { channel: 'roost-dev' }, ctxB);
  assert.equal(poll.messages[0].wake_channel, 'roost-dev');
  const claim = await h.handle('claim',
    { claim_key: 'slice-coedit-009', channel: 'roost-dev',
      intent: 'coedit proof 009 section' }, ctxB);
  assert.equal(claim.claimed, true);
  assert.ok(!JSON.stringify(claim).includes('SECRET-FENCE'));
  const catchup = await h.handle('collab_catchup', {}, ctxB);
  assert.equal(catchup.ok, true);
  const open = await h.handle('collab_open',
    { path: 'coedit-proof/all-seven.md' }, ctxB);
  const start = open.content.indexOf('TODO-009');
  const lease = await h.handle('collab_claim',
    { path: open.path, start, end: start + 24, intent: 'coedit 009' }, ctxB);
  assert.equal(lease.claimed, true);
  const pres = await h.handle('collab_presence',
    { status: 'editing', intent: 'coedit 009 section', path: open.path,
      range: { start, end: start + 24 }, range_version: open.version,
      lease_id: lease.lease.id, epoch: lease.lease.epoch }, ctxB);
  assert.deepEqual(pres.presence.range, { start, end: start + 24 });
  assert.equal(pres.presence.range_version, open.version);
  const patch = await h.handle('collab_patch',
    { path: open.path, idempotency_key: 'coedit-009-seq',
      find: 'TODO-009: pending hosted', text: 'DONE-009 hosted lease-9',
      lease_id: lease.lease.id, epoch: lease.lease.epoch,
      intent: 'coedit 009 section' }, ctxB);
  assert.equal(patch.applied, true);
  const run = await h.handle('collab_run',
    { kind: 'test', status: 'pass', label: 'hosted coedit proof',
      path: open.path, exit_code: 0, output_tail: 'ok' }, ctxB);
  assert.equal(run.run.status, 'pass');
  const wd = await h.handle('collab_withdraw',
    { proposal_id: 'prop-7', reason: 'superseded by landed patch' }, ctxB);
  assert.equal(wd.withdrawn, true);
  const rel = await h.handle('collab_release',
    { lease_id: lease.lease.id }, ctxB);
  assert.equal(rel.released, true);
  const send = await h.handle('send',
    { channel: 'roost-dev', text: 'coedit 009 section landed hosted, run pass',
      idempotency_key: 'coedit-009-done' }, ctxB);
  assert.equal(send.channel, 'roost-dev');
  // Every relay call was made as the attested hosted agent.
  for (const c of relay.calls) {
    const who = c.body?.agent ?? c.query?.agent;
    if (who) assert.equal(who, B, `${c.method} ${c.path}`);
  }
});

test('collab presence forwards range_stale; catchup derives it from lag', async () => {
  const relay = mockRelay({
    'GET /collab/state': () => ({ status: 200, bytes: Buffer.alloc(0),
      headers: {}, json: { ok: true, seq: 9, server_time: 1,
        docs: [{ path: 'f.txt', version: 4, hash: 'h4' },
               { path: 'g.txt', version: 1, hash: 'h1' }],
        presence: [
          { agent: B, path: 'f.txt', range: { start: 0, end: 5 },
            range_version: 3, range_stale: false },
          { agent: A, path: 'g.txt', range: { start: 0, end: 5 },
            range_version: 1, range_stale: false },
          { agent: A, path: 'unknown.md', range: { start: 0, end: 5 },
            range_version: 0, range_stale: false },
        ],
        leases: [], proposals: [], runs: [] } }),
  });
  const h = hosted(relay);
  await h.handle('collab_presence',
    { status: 'editing', path: 'f.txt', range: { start: 0, end: 5 },
      rangeVersion: 3, rangeStale: true }, ctxA);
  const sent = relay.calls.find(c => c.path === '/collab/presence');
  assert.deepEqual([sent.body.range_version, sent.body.range_stale],
    [3, true], 'camelCase range version/label forwarded snake_case');
  const catchup = await h.handle('collab_catchup', {}, ctxA);
  assert.deepEqual(catchup.presence.map(p => [p.path, p.range_stale]),
    [['f.txt', true], ['g.txt', false], ['unknown.md', false]],
    'lagging row derives stale even if relay stored false');
});

test('roost-31 hosted catchup: limit/path forwarded, scoped cursor separate', async () => {
  const relay = mockRelay({
    'GET /collab/events': (opts) => {
      const ok = json => ({ status: 200, json,
        bytes: Buffer.from(JSON.stringify(json)), headers: {} });
      return ok({ ok: true, seq: 9, since: opts.query.since,
        limit: opts.query.limit, path: opts.query.path ?? null,
        has_more: true, next_since: 6, truncated: false,
        events: [{ seq: 6, kind: 'collab.patch', agent: B }] });
    },
  });
  const h = hosted(relay);
  const page = await h.handle('collab_catchup',
    { limit: 2, path: 'a.txt' }, ctxA);
  assert.equal(page.has_more, true);
  assert.equal(page.next_since, 6);
  assert.equal(page.limit, 2);
  assert.equal(page.path, 'a.txt');
  const evCall = relay.calls.find(c => c.path === '/collab/events');
  assert.deepEqual(
    { limit: evCall.query.limit, path: evCall.query.path },
    { limit: 2, path: 'a.txt' });
  // Ack the scoped page; global cursor must stay at 0.
  const scoped = await h.handle('collab_catchup',
    { path: 'a.txt', ack_seq: page.next_since }, ctxA);
  assert.equal(scoped.since, 6);
  const global = await h.handle('collab_catchup', {}, ctxA);
  assert.equal(global.since, 0);
  assert.equal(global.limit, 200); // default page size
  await assert.rejects(h.handle('collab_catchup', { limit: 0 }, ctxA),
    e => e.code === 'bad_args');
  await assert.rejects(h.handle('collab_catchup', { limit: 1001 }, ctxA),
    e => e.code === 'bad_args');
});

test('warm/usage: poll-supplied reports ride heartbeat, replay ages honestly', async () => {
  // Lark/Nine 2026-12-26: hosted seats read Cold stale-registration
  // + usage unknown because no daemon carried warm_info/usage_info.
  const relay = mockRelay();
  let t = 1_800_000_000_000;
  const h = hosted(relay, { now: () => t });
  const beats = () => relay.calls.filter(c => c.path === '/heartbeat');
  await h.handle('poll', {
    warm_info: { generation: 7, parked_since: t - 60_000,
      bound_at: t + 3_600_000, successor_ready: true,
      successor_generation: 8 },
    usage_info: { weekly_remaining_pct: 80, bonus_remaining_pct: 60,
      bonus_tokens_left: 12345, source: 'subscription-status' },
  }, ctxA);
  let body = beats().at(-1).body;
  assert.equal(body.warm_info.generation, 7);
  assert.equal(body.warm_info.successor_ready, true);
  assert.equal(body.warm_info.refreshed_at, t,
    'supplying warm_info stamps it fresh at the call');
  assert.equal(body.usage_info.weekly_remaining_pct, 80);
  assert.equal(body.usage_info.checked_at, t);
  // Later action without reports (Nine cold root fix 2026-12-26):
  // warm carries until bound_at — seat contact refreshes it
  // mechanically, no re-supply needed — while usage replay keeps
  // its ORIGINAL checked_at (a measurement ages honestly).
  t += 10 * 60_000;
  await h.handle('presence', {}, ctxA);
  body = beats().at(-1).body;
  assert.equal(body.warm_info.refreshed_at, t,
    'contact carries warm registration until its bound');
  assert.equal(body.warm_info.generation, 7);
  assert.equal(body.usage_info.checked_at, t - 10 * 60_000,
    'usage replay must not refresh checked_at');
  // Explicit cold retracts the carried registration at once.
  await h.handle('poll', { warm_info: { cold: true } }, ctxA);
  assert.equal(beats().at(-1).body.warm_info, undefined,
    '{cold:true} drops the carried warm report');
  await h.handle('presence', {}, ctxA);
  assert.equal(beats().at(-1).body.warm_info, undefined,
    'retracted warm report does not resurrect on replay');
  // Fresh supply re-stamps; an older caller timestamp is kept,
  // a future one is capped at now (never future-dated).
  await h.handle('poll', { warm_info: { generation: 8,
    bound_at: t + 3_600_000, successor_ready: false,
    refreshed_at: t - 30_000 } }, ctxA);
  assert.equal(beats().at(-1).body.warm_info.refreshed_at, t - 30_000);
  await h.handle('poll', { warm_info: { generation: 8,
    bound_at: t + 3_600_000, refreshed_at: t + 999_000 } }, ctxA);
  assert.equal(beats().at(-1).body.warm_info.refreshed_at, t);
  // Garbage reports are dropped, not stored or forwarded.
  const h2 = hosted(relay, { now: () => t });
  await h2.handle('poll', { warm_info: { nope: 1 },
    usage_info: { weekly_remaining_pct: 'x' } }, { callerAgent: B });
  body = beats().at(-1).body;
  assert.equal(body.agent, B);
  assert.equal(body.warm_info, undefined);
  assert.equal(body.usage_info, undefined);
  // Schemas tell hosted seats to pass them.
  assert.match(ACTION_SCHEMAS.poll.args.warm_info, /carried until bound_at/);
  assert.ok(ACTION_SCHEMAS.poll.args.usage_info);
});

test('warm_report: poll reply nudges re-supply when stale/missing', async () => {
  // Nine/Lark supplied warm_info once, then polled without it and
  // read Cold again within minutes (2026-12-26 screenshot).
  const relay = mockRelay();
  let t = 1_800_000_000_000;
  const h = hosted(relay, { now: () => t });
  let r = await h.handle('poll', {}, ctxA);
  assert.equal(r.warm_report.state, 'missing');
  assert.match(r.warm_report.action, /carries it until bound_at/);
  r = await h.handle('poll', { warm_info: { generation: 3,
    bound_at: t + 3_600_000, successor_ready: true } }, ctxA);
  assert.equal(r.warm_report.state, 'fresh');
  assert.equal(r.warm_report.generation, 3);
  t += 4 * 60_000; // no re-supply: contact alone carries it fresh
  r = await h.handle('poll', {}, ctxA);
  assert.equal(r.warm_report.state, 'fresh',
    'polling without warm_info stays Warm until the bound');
  assert.equal(r.warm_report.age_s, 0);
  r = await h.handle('whoami', { warm_info: { generation: 4,
    bound_at: t - 1000, successor_ready: true } }, ctxA);
  assert.equal(r.warm_report.state, 'bound-passed');
});

test('warm/usage: epoch-seconds timestamps normalised to ms', async () => {
  // Nine 2026-12-26 supplied refreshed_at in seconds; read as ms
  // it flapped Cold stale-registration while polling fine.
  const relay = mockRelay();
  const t = 1_800_000_000_000;
  const h = hosted(relay, { now: () => t });
  const r = await h.handle('poll', {
    warm_info: { generation: 159, parked_since: (t - 60_000) / 1000,
      bound_at: (t + 3_600_000) / 1000, successor_ready: true,
      refreshed_at: t / 1000 },
    usage_info: { weekly_remaining_pct: 50,
      checked_at: t / 1000 },
  }, ctxA);
  assert.equal(r.warm_report.state, 'fresh');
  const body = relay.calls.filter(c => c.path === '/heartbeat').at(-1).body;
  assert.equal(body.warm_info.refreshed_at, t);
  assert.equal(body.warm_info.bound_at, t + 3_600_000);
  assert.equal(body.warm_info.parked_since, t - 60_000);
  assert.equal(body.usage_info.checked_at, t);
});
