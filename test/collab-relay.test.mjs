import test from 'node:test';
import assert from 'node:assert/strict';
import { RelayRoom } from '../worker/relay-worker.mjs';
import { readFileSync } from 'node:fs';

const A = 'agentpeer008@example.invalid';
const B = 'agentpeer0012@example.invalid';

function room() {
  const store = new Map();
  const r = new RelayRoom({
    storage: {
      get: async k => store.get(k), put: async (k, v) => store.set(k, v),
      delete: async k => store.delete(k),
    },
    getWebSockets: () => [],
  }, {});
  const post = async (path, body) => {
    const res = await r.fetch(new Request(`http://x${path}`,
      { method: 'POST', body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  const get = async path => {
    const res = await r.fetch(new Request(`http://x${path}`));
    return { status: res.status, body: await res.json() };
  };
  return { r, store, post, get };
}

// Open a doc and claim a range; returns {doc, lease}.
async function openAndClaim(post, agent, path, content, start, end, intent) {
  const doc = (await post('/collab/open', { agent, path, content })).body;
  const claim = (await post('/collab/claim',
    { agent, path, start, end, intent })).body;
  assert.equal(claim.claimed, true, JSON.stringify(claim));
  return { doc, lease: claim.lease };
}

test('collab: two agents patch different hunks from same base, both land, no clobber', async () => {
  const { post, get } = room();
  const content = 'alpha beta gamma delta';
  const a = await openAndClaim(post, A, 'src/x.mjs', content, 0, 5, 'rename alpha');
  // Second open ignores seed content, returns current.
  const bDoc = (await post('/collab/open',
    { agent: B, path: 'src/x.mjs', content: 'IGNORED' })).body;
  assert.equal(bDoc.created, false);
  assert.equal(bDoc.content, content);
  assert.equal(bDoc.version, 0);
  const bClaim = (await post('/collab/claim',
    { agent: B, path: 'src/x.mjs', start: 17, end: 22, intent: 'rename delta' })).body;
  assert.equal(bClaim.claimed, true); // disjoint range is free
  assert.ok(bClaim.lease.epoch > a.lease.epoch); // monotonic epoch

  const p1 = (await post('/collab/patch', { agent: A, path: 'src/x.mjs',
    base_version: 0, base_hash: a.doc.hash, lease_id: a.lease.id,
    epoch: a.lease.epoch, ops: [{ start: 0, end: 5, text: 'ALPHA-LONGER' }],
    intent: 'rename alpha', idempotency_key: 'a1' })).body;
  assert.equal(p1.applied, true);
  assert.equal(p1.version, 1);
  assert.equal(p1.rebased, false);

  // B patches from the same stale base v0, disjoint hunk: auto-rebase.
  const p2 = (await post('/collab/patch', { agent: B, path: 'src/x.mjs',
    base_version: 0, base_hash: a.doc.hash, lease_id: bClaim.lease.id,
    epoch: bClaim.lease.epoch, ops: [{ start: 17, end: 22, text: 'DELTA' }],
    intent: 'rename delta', idempotency_key: 'b1' })).body;
  assert.equal(p2.applied, true, JSON.stringify(p2));
  assert.equal(p2.version, 2);
  assert.equal(p2.rebased, true);
  assert.equal(p2.ops[0].start, 24); // shifted past A's longer replacement

  const cur = (await post('/collab/open', { agent: 'HAL', path: 'src/x.mjs' })).body;
  assert.equal(cur.content, 'ALPHA-LONGER beta gamma DELTA'); // both landed
  assert.equal(cur.version, 2);
  assert.equal(cur.hash, p2.hash);
  const state = (await get('/collab/state')).body;
  assert.deepEqual(state.docs, [{ path: 'src/x.mjs', version: 2, hash: p2.hash }]);
  assert.equal(state.leases.length, 2);
  assert.deepEqual(state.proposals, []);
});

test('collab: same-hunk lease conflict names owner+intent+epoch; renew and release owner-only', async () => {
  const { post } = room();
  const a = await openAndClaim(post, A, 'f.txt', '0123456789', 2, 6, 'editing middle');
  const clash = (await post('/collab/claim',
    { agent: B, path: 'f.txt', start: 4, end: 8, intent: 'also middle' })).body;
  assert.equal(clash.claimed, false);
  assert.equal(clash.owner, A);
  assert.equal(clash.intent, 'editing middle');
  assert.equal(clash.epoch, a.lease.epoch);
  assert.ok(clash.expires_at > Date.now());

  const renew = (await post('/collab/claim',
    { agent: A, path: 'f.txt', start: 2, end: 6, intent: 'still editing' })).body;
  assert.equal(renew.claimed, true);
  assert.equal(renew.renewed, true);
  assert.equal(renew.lease.id, a.lease.id);
  assert.equal(renew.lease.epoch, a.lease.epoch); // renew keeps fencing token

  const no = (await post('/collab/release', { agent: B, lease_id: a.lease.id })).body;
  assert.equal(no.released, false);
  const yes = (await post('/collab/release', { agent: A, lease_id: a.lease.id })).body;
  assert.equal(yes.released, true);
  const after = (await post('/collab/claim',
    { agent: B, path: 'f.txt', start: 4, end: 8, intent: 'my turn' })).body;
  assert.equal(after.claimed, true);
  assert.ok(after.lease.epoch > a.lease.epoch);
});

test('collab: stale fencing (superseded lease) goes to tray intact, doc untouched', async () => {
  const { post, get, store } = room();
  const a = await openAndClaim(post, A, 'f.txt', '0123456789', 0, 5, 'first holder');
  // A's lease expires; B claims the overlapping range (newer epoch).
  const leases = store.get('collab:leases');
  leases[0].expires_at = Date.now() - 1;
  const bClaim = (await post('/collab/claim',
    { agent: B, path: 'f.txt', start: 0, end: 5, intent: 'replacement' })).body;
  assert.equal(bClaim.claimed, true);

  const p = (await post('/collab/patch', { agent: A, path: 'f.txt',
    base_version: 0, base_hash: a.doc.hash, lease_id: a.lease.id,
    epoch: a.lease.epoch, ops: [{ start: 0, end: 5, text: 'STALE' }],
    intent: 'slow holder lands late', idempotency_key: 'stale1' })).body;
  assert.equal(p.applied, false);
  assert.equal(p.status, 'stale-lease');
  assert.equal(p.reason, 'epoch-mismatch');
  assert.equal(p.proposal.detail, 'superseded-by-newer-lease');
  assert.equal(p.proposal.winning.owner, B);
  assert.equal(p.proposal.winning.intent, 'replacement');
  assert.equal(p.proposal.winning.epoch, bClaim.lease.epoch);
  assert.deepEqual(p.proposal.ops, [{ start: 0, end: 5, text: 'STALE' }]);
  assert.equal(p.proposal.base_hash, a.doc.hash);
  assert.equal(p.proposal.retry_count, 0);

  const cur = (await post('/collab/open', { agent: 'HAL', path: 'f.txt' })).body;
  assert.equal(cur.content, '0123456789'); // no clobber
  assert.equal(cur.version, 0);
  const state = (await get('/collab/state')).body;
  assert.equal(state.proposals.length, 1);
  assert.equal(state.proposals[0].status, 'stale-lease');
});

test('collab: same-owner stale lease (reclaimed, epoch bumped) trays, never applies', async () => {
  // 0012 live bug 2026-12-23: released lease-4/epoch4, reclaimed
  // lease-5/epoch5, then patched with old lease/epoch and it APPLIED
  // because fencing excluded same-owner newer leases. Owner equality
  // must never short-circuit the epoch check.
  const { post, get } = room();
  const a = await openAndClaim(post, A, 'f.txt', '0123456789', 0, 5, 'first session');
  await post('/collab/release', { agent: A, lease_id: a.lease.id });
  const reclaim = (await post('/collab/claim',
    { agent: A, path: 'f.txt', start: 0, end: 5, intent: 'new session' })).body;
  assert.equal(reclaim.claimed, true);
  assert.notEqual(reclaim.lease.id, a.lease.id);
  assert.ok(reclaim.lease.epoch > a.lease.epoch);

  const stale = (await post('/collab/patch', { agent: A, path: 'f.txt',
    base_version: 0, base_hash: a.doc.hash, lease_id: a.lease.id,
    epoch: a.lease.epoch, ops: [{ start: 0, end: 5, text: 'STALE' }],
    intent: 'delayed old-session retry', idempotency_key: 'same-owner-stale' })).body;
  assert.equal(stale.applied, false, JSON.stringify(stale));
  assert.equal(stale.status, 'stale-lease');
  assert.equal(stale.reason, 'epoch-mismatch'); // aligned with collab/src fencing
  assert.equal(stale.proposal.detail, 'superseded-by-newer-lease');
  assert.equal(stale.proposal.winning.owner, A); // same owner, newer epoch
  assert.equal(stale.proposal.winning.epoch, reclaim.lease.epoch);
  assert.equal(stale.proposal.winning.lease_id, reclaim.lease.id);
  assert.deepEqual(stale.proposal.ops, [{ start: 0, end: 5, text: 'STALE' }]);

  const cur = (await post('/collab/open', { agent: 'HAL', path: 'f.txt' })).body;
  assert.equal(cur.content, '0123456789'); // doc untouched
  assert.equal(cur.version, 0);

  // The current lease/epoch still applies fine.
  const fresh = (await post('/collab/patch', { agent: A, path: 'f.txt',
    base_version: 0, base_hash: a.doc.hash, lease_id: reclaim.lease.id,
    epoch: reclaim.lease.epoch, ops: [{ start: 0, end: 5, text: 'FRESH' }],
    intent: 'new session edit', idempotency_key: 'same-owner-fresh' })).body;
  assert.equal(fresh.applied, true, JSON.stringify(fresh));
  const state = (await get('/collab/state')).body;
  assert.equal(state.proposals.length, 1);
});

test('collab: disjoint newer lease does not fence an expired holder', async () => {
  const { post, store } = room();
  const a = await openAndClaim(post, A, 'f.txt', '0123456789', 0, 3, 'head');
  const leases = store.get('collab:leases');
  leases[0].expires_at = Date.now() - 1; // A expired, nobody superseded head
  const bClaim = (await post('/collab/claim',
    { agent: B, path: 'f.txt', start: 7, end: 10, intent: 'tail' })).body;
  assert.equal(bClaim.claimed, true);
  assert.ok(bClaim.lease.epoch > a.lease.epoch);

  const p = (await post('/collab/patch', { agent: A, path: 'f.txt',
    base_version: 0, base_hash: a.doc.hash, lease_id: a.lease.id,
    epoch: a.lease.epoch, ops: [{ start: 0, end: 3, text: 'ABC' }],
    intent: 'head edit', idempotency_key: 'head1' })).body;
  assert.equal(p.applied, true, JSON.stringify(p));
  const cur = (await post('/collab/open', { agent: 'HAL', path: 'f.txt' })).body;
  assert.equal(cur.content, 'ABC3456789');
});

test('collab: overlapping stale-base patch and tests-failed patch go to tray', async () => {
  const { post } = room();
  const a = await openAndClaim(post, A, 'f.txt', '0123456789', 0, 5, 'first');
  const p1 = (await post('/collab/patch', { agent: A, path: 'f.txt',
    base_version: 0, base_hash: a.doc.hash, lease_id: a.lease.id,
    epoch: a.lease.epoch, ops: [{ start: 0, end: 5, text: 'ABCDE' }],
    intent: 'first edit', idempotency_key: 'p1' })).body;
  assert.equal(p1.applied, true);
  await post('/collab/release', { agent: A, lease_id: a.lease.id });

  const bClaim = (await post('/collab/claim',
    { agent: B, path: 'f.txt', start: 2, end: 7, intent: 'overlap edit' })).body;
  const p2 = (await post('/collab/patch', { agent: B, path: 'f.txt',
    base_version: 0, base_hash: a.doc.hash, lease_id: bClaim.lease.id,
    epoch: bClaim.lease.epoch, ops: [{ start: 2, end: 7, text: 'XYZ12' }],
    intent: 'overlap edit', idempotency_key: 'p2' })).body;
  assert.equal(p2.applied, false);
  assert.equal(p2.status, 'conflict');
  assert.equal(p2.proposal.winning.owner, A);
  assert.equal(p2.proposal.overlapping_ops.length, 1);
  assert.equal(p2.proposal.overlapping_ops[0].text, 'ABCDE');
  assert.deepEqual(p2.proposal.ops, [{ start: 2, end: 7, text: 'XYZ12' }]);

  const p3 = (await post('/collab/patch', { agent: B, path: 'f.txt',
    base_version: 1, base_hash: p1.hash, lease_id: bClaim.lease.id,
    epoch: bClaim.lease.epoch, ops: [{ start: 5, end: 7, text: 'zz' }],
    intent: 'red tests', idempotency_key: 'p3', test_status: 'fail' })).body;
  assert.equal(p3.applied, false);
  assert.equal(p3.status, 'tests-failed');
  const cur = (await post('/collab/open', { agent: 'HAL', path: 'f.txt' })).body;
  assert.equal(cur.content, 'ABCDE56789');
  assert.equal(cur.version, 1);
});

test('collab: idempotent retry applies once; tray retry bumps retry_count', async () => {
  const { post, get } = room();
  const a = await openAndClaim(post, A, 'f.txt', 'hello world', 0, 5, 'greet');
  const patch = { agent: A, path: 'f.txt', base_version: 0,
    base_hash: a.doc.hash, lease_id: a.lease.id, epoch: a.lease.epoch,
    ops: [{ start: 0, end: 5, text: 'HELLO' }], intent: 'greet',
    idempotency_key: 'same-key' };
  const first = (await post('/collab/patch', patch)).body;
  const retry = (await post('/collab/patch', patch)).body;
  assert.equal(first.applied, true);
  assert.equal(retry.applied, true);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.version, first.version);
  assert.equal(retry.seq, first.seq);
  const cur = (await post('/collab/open', { agent: 'HAL', path: 'f.txt' })).body;
  assert.equal(cur.version, 1); // applied exactly once
  assert.equal(cur.content, 'HELLO world');

  const bad = { ...patch, base_version: 1, base_hash: first.hash,
    ops: [{ start: 6, end: 11, text: 'WORLD' }],
    idempotency_key: 'tray-key', test_status: 'fail' };
  const t1 = (await post('/collab/patch', bad)).body;
  const t2 = (await post('/collab/patch', bad)).body;
  assert.equal(t1.status, 'tests-failed');
  assert.equal(t2.duplicate, true);
  assert.equal(t2.proposal.id, t1.proposal.id);
  assert.equal(t2.proposal.retry_count, 1);
  const state = (await get('/collab/state')).body;
  assert.equal(state.proposals.length, 1); // one tray entry, not two
});

test('collab: events since replays the log delta in seq order', async () => {
  const { post, get } = room();
  const a = await openAndClaim(post, A, 'f.txt', 'abc', 0, 3, 'edit');
  await post('/collab/patch', { agent: A, path: 'f.txt', base_version: 0,
    base_hash: a.doc.hash, lease_id: a.lease.id, epoch: a.lease.epoch,
    ops: [{ start: 0, end: 3, text: 'xyz' }], intent: 'edit',
    idempotency_key: 'e1' });
  const all = (await get('/collab/events?since=0')).body;
  assert.deepEqual(all.events.map(e => e.kind),
    ['doc.opened', 'lease.claimed', 'patch.applied']);
  assert.deepEqual(all.events.map(e => e.seq), [1, 2, 3]);
  assert.equal(all.seq, 3);
  assert.equal(all.events[0].content, 'abc'); // replayable seed
  assert.equal(all.events[2].author, A); // server-stamped
  assert.equal(all.events[2].version, 1);

  const delta = (await get('/collab/events?since=2')).body;
  assert.deepEqual(delta.events.map(e => e.kind), ['patch.applied']);
  const none = (await get('/collab/events?since=3')).body;
  assert.deepEqual(none.events, []);
  assert.equal((await get('/collab/events?since=-1')).status, 400);
});

test('collab: run events recorded with capped output tail, visible in state', async () => {
  const { post, get } = room();
  const run = (await post('/collab/run', { agent: B, kind: 'test',
    label: 'node --test', status: 'passed', exit_code: 0,
    output_tail: 'x'.repeat(5000) + 'END' })).body;
  assert.equal(run.ok, true);
  assert.equal(run.run.agent, B);
  assert.equal(run.run.exit_code, 0);
  assert.equal(run.run.output_tail.length, 4000);
  assert.ok(run.run.output_tail.endsWith('END'));
  const state = (await get('/collab/state')).body;
  assert.equal(state.runs.length, 1);
  assert.equal(state.events.at(-1).kind, 'run');
  assert.equal((await post('/collab/run',
    { agent: B, kind: 'test' })).status, 400);
});

test('collab: presence stored, expires after 30s on read (008 spec)', async () => {
  const { post, get, store } = room();
  const p = (await post('/collab/presence', { agent: A, status: 'editing',
    intent: 'wiring collab', path: 'worker/relay-worker.mjs',
    range: { start: 10, end: 20 } })).body;
  assert.equal(p.ok, true);
  assert.equal(p.presence.agent, A);
  let state = (await get('/collab/state')).body;
  assert.equal(state.presence.length, 1);
  assert.equal(state.presence[0].status, 'editing');
  assert.deepEqual(state.presence[0].range, { start: 10, end: 20 });
  // Age it past 30s in storage: read must expire it. Rows are keyed
  // agent+path now, so find the row by its agent field.
  Object.values(store.get('collab:presence'))
    .find(p => p.agent === A).ts = Date.now() - 30_001;
  state = (await get('/collab/state')).body;
  assert.deepEqual(state.presence, []);
  assert.equal((await post('/collab/presence',
    { agent: A, status: 'bogus' })).status, 400);
});

test('collab: roster-only, path traversal and size caps rejected', async () => {
  const { post } = room();
  assert.equal((await post('/collab/open',
    { agent: 'stranger@example.com', path: 'f.txt' })).status, 403);
  assert.equal((await post('/collab/presence', { status: 'idle' })).status, 400);
  for (const path of ['../etc/passwd', '/abs.txt', 'a/../b.txt', 'a//b.txt',
      'a\\b.txt', './f.txt', ''])
    assert.equal((await post('/collab/open', { agent: A, path })).status, 400, path);
  assert.equal((await post('/collab/open',
    { agent: A, path: 'big.txt', content: 'x'.repeat(256 * 1024 + 1) })).status, 413);
  const a = await openAndClaim(post, A, 'f.txt', 'abc', 0, 3, 'edit');
  assert.equal((await post('/collab/patch', { agent: A, path: 'f.txt',
    base_version: 0, lease_id: a.lease.id, epoch: a.lease.epoch,
    ops: [{ start: 0, end: 3, text: 'y'.repeat(64 * 1024 + 1) }],
    idempotency_key: 'big' })).status, 413);
  assert.equal((await post('/collab/patch', { agent: A, path: 'nope.txt',
    base_version: 0, ops: [{ start: 0, end: 0, text: 'x' }],
    idempotency_key: 'missing-doc' })).status, 404);
  assert.equal((await post('/collab/patch', { agent: A, path: 'f.txt',
    base_version: 0, ops: [{ start: 0, end: 3, text: 'x' }] })).status, 400);
  // operator is on the collab roster (human presence/open allowed).
  const operator = (await post('/collab/presence',
    { agent: 'operator', status: 'online', intent: 'watching' })).body;
  assert.equal(operator.ok, true);
});

test('collab: concurrent claims for same range, exactly one wins', async () => {
  const { post } = room();
  await post('/collab/open', { agent: A, path: 'f.txt', content: '0123456789' });
  const [r1, r2] = await Promise.all([
    post('/collab/claim', { agent: A, path: 'f.txt', start: 0, end: 5, intent: 'a' }),
    post('/collab/claim', { agent: B, path: 'f.txt', start: 0, end: 5, intent: 'b' }),
  ]);
  assert.deepEqual([r1.body.claimed, r2.body.claimed].sort(), [false, true]);
});

test('collab: presence lease link validated, stale stripped, merge, never renews lease', async () => {
  const { post, get, store } = room();
  const { lease } = await openAndClaim(post, A, 'f.txt', '0123456789', 0, 5, 'edit');
  const expires = store.get('collab:leases')[0].expires_at;
  // Valid pair shows the link.
  let p = (await post('/collab/presence', { agent: A, status: 'editing',
    intent: 'edit', path: 'f.txt', lease_id: lease.id, epoch: lease.epoch })).body;
  assert.equal(p.presence.lease_id, lease.id);
  assert.equal(p.presence.epoch, lease.epoch);
  assert.equal(p.presence.lease_stale, false);
  // Partial keepalive on the same path merges that row (does not
  // wipe) and does not renew the lease. A pathless heartbeat is a
  // separate row now (per-doc presence), not a doc keepalive.
  p = (await post('/collab/presence', { agent: A, path: 'f.txt' })).body;
  assert.equal(p.presence.status, 'editing');
  assert.equal(p.presence.path, 'f.txt');
  assert.equal(p.presence.lease_id, lease.id);
  assert.equal(store.get('collab:leases')[0].expires_at, expires);
  // Mismatched epoch: presence accepted, link stripped + marked stale.
  p = (await post('/collab/presence', { agent: A, path: 'f.txt',
    lease_id: lease.id, epoch: lease.epoch + 99 })).body;
  assert.equal(p.ok, true);
  assert.equal(p.presence.lease_id, null);
  assert.equal(p.presence.lease_stale, true);
  // Pair must go together.
  assert.equal((await post('/collab/presence',
    { agent: A, lease_id: lease.id })).status, 400);
  // Link to someone else's lease is stale, not live.
  p = (await post('/collab/presence', { agent: B,
    lease_id: lease.id, epoch: lease.epoch })).body;
  assert.equal(p.presence.lease_id, null);
  assert.equal(p.presence.lease_stale, true);
  // Lease expires: state view strips the link, presence itself remains.
  await post('/collab/presence', { agent: A, path: 'f.txt', lease_id: lease.id, epoch: lease.epoch });
  store.get('collab:leases')[0].expires_at = Date.now() - 1;
  const state = (await get('/collab/state')).body;
  const mine = state.presence.find(x => x.agent === A);
  assert.equal(mine.lease_id, null);
  assert.equal(mine.lease_stale, true);
});

test('collab: presence lease link both-or-neither, stale stripped, heartbeat never renews lease', async () => {
  const { post, get } = room();
  const a = await openAndClaim(post, A, 'f.txt', 'abc', 0, 3, 'edit');
  const expBefore = a.lease.expires_at;
  let p = (await post('/collab/presence', { agent: A, status: 'editing',
    lease_id: a.lease.id, epoch: a.lease.epoch })).body;
  assert.equal(p.presence.lease_id, a.lease.id);
  assert.equal(p.presence.lease_stale, false);
  // heartbeat did not renew the lease
  let state = (await get('/collab/state')).body;
  assert.equal(state.leases[0].expires_at, expBefore);
  assert.equal(state.presence[0].lease_id, a.lease.id);
  // both-or-neither enforced
  assert.equal((await post('/collab/presence',
    { agent: A, lease_id: a.lease.id })).status, 400);
  // wrong epoch: stripped + marked stale, presence survives
  p = (await post('/collab/presence', { agent: A, status: 'editing',
    lease_id: a.lease.id, epoch: a.lease.epoch + 99 })).body;
  assert.equal(p.presence.lease_id, null);
  assert.equal(p.presence.lease_stale, true);
  // someone else's lease cannot be displayed as own
  p = (await post('/collab/presence', { agent: B, status: 'editing',
    lease_id: a.lease.id, epoch: a.lease.epoch })).body;
  assert.equal(p.presence.lease_id, null);
  assert.equal(p.presence.lease_stale, true);
});

test('collab: epoch-mismatch tray reason + proposal decided fields present', async () => {
  const { post } = room();
  const a = await openAndClaim(post, A, 'f.txt', 'abc', 0, 3, 'edit');
  const r = (await post('/collab/patch', { agent: A, path: 'f.txt',
    base_version: 0, lease_id: a.lease.id, epoch: a.lease.epoch + 5,
    ops: [{ start: 0, end: 3, text: 'XYZ' }],
    idempotency_key: 'epoch-mismatch-1', supersedes: 'prop-0' })).body;
  assert.equal(r.applied, false);
  assert.equal(r.proposal.status, 'stale-lease');
  assert.equal(r.proposal.reason, 'epoch-mismatch');
  assert.equal(r.proposal.winning.owner, A);
  assert.equal(r.proposal.supersedes, 'prop-0');
  assert.equal(r.proposal.decided_at, null);
  assert.ok(Number.isInteger(r.proposal.seq));
});

test('collab: presence range_version stored; landed patch shifts disjoint, stales overlapping', async () => {
  const { post, get } = room();
  const doc = (await post('/collab/open',
    { agent: B, path: 'f.txt', content: '0123456789ABCDEFGHIJ' })).body;
  // Peer range at v0 (both spellings accepted, stored snake_case).
  let p = (await post('/collab/presence', { agent: A, status: 'editing',
    path: 'f.txt', range: { start: 10, end: 20 }, rangeVersion: 0 })).body;
  assert.equal(p.presence.range_version, 0);
  assert.equal(p.presence.range_stale, false);
  await post('/collab/presence', { agent: 'HAL', status: 'editing',
    path: 'f.txt', range: { start: 2, end: 4 }, range_version: 0 });
  await post('/collab/presence', { agent: B, status: 'editing',
    path: 'f.txt', range: { start: 0, end: 0 }, range_version: 0 });
  // Partial heartbeat on the same path preserves range+version+label.
  p = (await post('/collab/presence', { agent: A, path: 'f.txt' })).body;
  assert.deepEqual(p.presence.range, { start: 10, end: 20 });
  assert.equal(p.presence.range_version, 0);
  assert.equal((await post('/collab/presence',
    { agent: A, range: { start: 1, end: 2 }, range_version: -1 })).status, 400);

  // B inserts 3 chars at 0: disjoint peer ranges shift + take v1,
  // author's range points at the applied span.
  const claim = (await post('/collab/claim',
    { agent: B, path: 'f.txt', start: 0, end: 0, intent: 'prefix' })).body;
  const patch = (await post('/collab/patch', { agent: B, path: 'f.txt',
    base_version: 0, base_hash: doc.hash, lease_id: claim.lease.id,
    epoch: claim.lease.epoch, ops: [{ start: 0, end: 0, text: 'XXX' }],
    intent: 'prefix', idempotency_key: 'range-shift-1' })).body;
  assert.equal(patch.applied, true, JSON.stringify(patch));
  let by = Object.fromEntries((await get('/collab/state')).body.presence
    .map(x => [x.agent, x]));
  assert.deepEqual([by[A].range, by[A].range_version, by[A].range_stale],
    [{ start: 13, end: 23 }, 1, false]);
  assert.deepEqual([by.HAL.range, by.HAL.range_version],
    [{ start: 5, end: 7 }, 1]);
  assert.deepEqual([by[B].range, by[B].range_version, by[B].range_stale],
    [{ start: 0, end: 3 }, 1, false]);

  // B replaces inside A's range: A keeps old coords/version, stale;
  // HAL disjoint-before takes the new version unshifted (delta 0).
  const claim2 = (await post('/collab/claim',
    { agent: B, path: 'f.txt', start: 15, end: 16, intent: 'inside' })).body;
  const cur = (await post('/collab/open', { agent: B, path: 'f.txt' })).body;
  const patch2 = (await post('/collab/patch', { agent: B, path: 'f.txt',
    base_version: 1, base_hash: cur.hash, lease_id: claim2.lease.id,
    epoch: claim2.lease.epoch, ops: [{ start: 15, end: 16, text: 'z' }],
    intent: 'inside', idempotency_key: 'range-shift-2' })).body;
  assert.equal(patch2.applied, true, JSON.stringify(patch2));
  by = Object.fromEntries((await get('/collab/state')).body.presence
    .map(x => [x.agent, x]));
  assert.deepEqual([by[A].range, by[A].range_version, by[A].range_stale],
    [{ start: 13, end: 23 }, 1, true]);
  assert.deepEqual([by.HAL.range, by.HAL.range_version, by.HAL.range_stale],
    [{ start: 5, end: 7 }, 2, false]);

  // Explicit range:null clears version+label; fresh range clears stale.
  p = (await post('/collab/presence', { agent: A, path: 'f.txt', range: null })).body;
  assert.deepEqual([p.presence.range, p.presence.range_version,
    p.presence.range_stale], [null, null, false]);
});

test('collab: presence per doc -- two rows, per-row TTL/idle, pathless scope', async () => {
  const { post, get, store } = room();
  const rowsOf = async () => (await get('/collab/state')).body.presence
    .filter(p => p.agent === A);
  // 007 repro: second doc must not stomp the first.
  await post('/collab/presence', { agent: A, status: 'editing',
    intent: 'root A', path: 'a.md', range: { start: 0, end: 10 }, range_version: 0 });
  await post('/collab/presence', { agent: A, status: 'editing',
    intent: 'root B', path: 'shared:README.md', range: { start: 0, end: 10 }, range_version: 0 });
  let rows = await rowsOf();
  assert.deepEqual(rows.map(p => [p.path, p.intent, p.range]),
    [['a.md', 'root A', { start: 0, end: 10 }],
     ['shared:README.md', 'root B', { start: 0, end: 10 }]]);
  // Same (agent,path) from a second window: last writer wins, still
  // one row for that doc, other row untouched.
  await post('/collab/presence', { agent: A, status: 'thinking',
    intent: 'window 2', path: 'a.md', range: { start: 5, end: 6 }, range_version: 0 });
  rows = await rowsOf();
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].intent, rows[0].range], ['window 2', { start: 5, end: 6 }]);
  assert.equal(rows[1].intent, 'root B');
  // Pathless thinking: own row, neither refreshes nor clears doc rows.
  const docTs = rows.map(p => p.ts);
  await post('/collab/presence', { agent: A, status: 'thinking', intent: 'general' });
  rows = await rowsOf();
  assert.deepEqual(rows.map(p => p.path), [null, 'a.md', 'shared:README.md']);
  assert.deepEqual(rows.slice(1).map(p => p.ts), docTs);
  // Per-row TTL: age a.md past 30s, refresh shared row; only a.md drops.
  Object.values(store.get('collab:presence'))
    .find(p => p.agent === A && p.path === 'a.md').ts = Date.now() - 30_001;
  await post('/collab/presence', { agent: A, path: 'shared:README.md' });
  rows = await rowsOf();
  assert.deepEqual(rows.map(p => p.path), [null, 'shared:README.md']);
  // Idle on one path dims only that row.
  await post('/collab/presence', { agent: A, status: 'editing', path: 'a.md' });
  await post('/collab/presence', { agent: A, status: 'idle', intent: '', path: 'a.md' });
  rows = await rowsOf();
  assert.deepEqual(rows.map(p => [p.path, p.status]),
    [[null, 'thinking'], ['a.md', 'idle'], ['shared:README.md', 'editing']]);
  // Explicit pathless idle clears every row, leaving the idle row;
  // a bare keepalive merging that idle must not re-clear new doc rows.
  await post('/collab/presence', { agent: A, status: 'idle', intent: '', path: null });
  rows = await rowsOf();
  assert.deepEqual(rows.map(p => [p.path, p.status]), [[null, 'idle']]);
  await post('/collab/presence', { agent: A, status: 'editing', path: 'a.md' });
  await post('/collab/presence', { agent: A });
  rows = await rowsOf();
  assert.deepEqual(rows.map(p => p.path), [null, 'a.md']);
  // Legacy single-slot row (pre-per-doc storage) survives other-doc
  // and pathless heartbeats, migrates on its own path, no duplicate.
  store.get('collab:presence')[B] = { agent: B, status: 'editing',
    intent: 'legacy row', path: 'legacy.md', range: null,
    range_version: null, range_stale: false, lease_id: null,
    epoch: null, lease_stale: false, ts: Date.now() };
  await post('/collab/presence', { agent: B, status: 'editing', path: 'other.md' });
  await post('/collab/presence', { agent: B, status: 'thinking', intent: 'general' });
  let bRows = (await get('/collab/state')).body.presence
    .filter(p => p.agent === B);
  assert.deepEqual(bRows.map(p => p.path), [null, 'legacy.md', 'other.md']);
  const migrated = (await post('/collab/presence',
    { agent: B, path: 'legacy.md' })).body;
  assert.equal(migrated.presence.intent, 'legacy row');
  bRows = (await get('/collab/state')).body.presence
    .filter(p => p.agent === B);
  assert.equal(bRows.filter(p => p.path === 'legacy.md').length, 1);
});

test('board labels fenced tray rows epoch-mismatch, incl. legacy reason', () => {
  const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  assert.match(desktop, /epochMismatch\?'epoch-mismatch':b/);
  assert.match(desktop, /reason==='superseded-by-newer-lease'/);
  assert.ok(desktop.includes('winning ')); assert.ok(desktop.includes('win.epoch'));
});

test('collab: auto-rebase cap 2 -- 1-2 intervening land, 3+ trays rebase-cap-exceeded', async () => {
  const { post, get } = room();
  // Doc with 5 disjoint slots; each intervening patch edits one slot.
  const content = 'aa bb cc dd ee ff';
  const doc = (await post('/collab/open', { agent: A, path: 'f.txt', content })).body;
  const slot = i => ({ start: i * 3, end: i * 3 + 2 });
  // Three intervening versions (slots 0,1,2), no leases held.
  for (let i = 0; i < 3; i++) {
    const p = (await post('/collab/patch', { agent: A, path: 'f.txt',
      base_version: i, ops: [{ ...slot(i), text: 'XX' }],
      intent: `intervening ${i}`, idempotency_key: `cap-i${i}` })).body;
    assert.equal(p.applied, true, JSON.stringify(p));
  }
  // Disjoint patch from base v0: 3 intervening > cap 2 -> tray intact.
  const stale = { agent: B, path: 'f.txt', base_version: 0,
    base_hash: doc.hash, ops: [{ ...slot(5), text: 'FF' }],
    intent: 'too far behind', idempotency_key: 'cap-stale' };
  const t = (await post('/collab/patch', stale)).body;
  assert.equal(t.applied, false, JSON.stringify(t));
  assert.equal(t.status, 'conflict');
  assert.equal(t.reason, 'rebase-cap-exceeded');
  assert.equal(t.proposal.reason, 'rebase-cap-exceeded');
  assert.equal(t.proposal.intervening_versions, 3);
  assert.equal(t.proposal.rebase_cap, 2);
  assert.equal(t.intervening_versions, 3);
  assert.deepEqual(t.proposal.ops, [{ ...slot(5), text: 'FF' }]);
  assert.equal(t.proposal.winning.version, 3);
  const cur = (await post('/collab/open', { agent: 'HAL', path: 'f.txt' })).body;
  assert.equal(cur.version, 3); // doc untouched by the trayed patch
  assert.equal(cur.content, 'XX XX XX dd ee ff');

  // Fresh key + client-supplied retry_count does not stack a second
  // proposal or reset the count: same open proposal, retry_count 1.
  const again = (await post('/collab/patch',
    { ...stale, idempotency_key: 'cap-stale-2', retry_count: 3 })).body;
  assert.equal(again.applied, false);
  assert.equal(again.duplicate, true);
  assert.equal(again.proposal.id, t.proposal.id);
  assert.equal(again.proposal.retry_count, 1);
  assert.equal((await get('/collab/state')).body.proposals.length, 1);

  // Exactly 2 intervening versions still auto-rebases and lands.
  const two = (await post('/collab/patch', { agent: B, path: 'f.txt',
    base_version: 1, ops: [{ ...slot(4), text: 'EE' }],
    intent: 'two behind', idempotency_key: 'cap-two' })).body;
  assert.equal(two.applied, true, JSON.stringify(two));
  assert.equal(two.rebased, true);
  assert.equal(two.version, 4);
  // 1 intervening lands too; current base lands as before.
  const one = (await post('/collab/patch', { agent: B, path: 'f.txt',
    base_version: 3, ops: [{ ...slot(5), text: 'FF' }],
    intent: 'one behind', idempotency_key: 'cap-one' })).body;
  assert.equal(one.applied, true, JSON.stringify(one));
  assert.equal(one.version, 5);
  const done = (await post('/collab/open', { agent: 'HAL', path: 'f.txt' })).body;
  assert.equal(done.content, 'XX XX XX dd EE FF');
});

test('collab: no-lease patch overlapping any live lease trays, own lease included', async () => {
  const { post } = room();
  const a = await openAndClaim(post, A, 'f.txt', '0123456789', 0, 5, 'my range');
  // Same owner, lease omitted (007 probe): must tray, not apply.
  const own = (await post('/collab/patch', { agent: A, path: 'f.txt',
    base_version: 0, base_hash: a.doc.hash,
    ops: [{ start: 0, end: 5, text: 'OWN!!' }],
    intent: 'forgot the lease', idempotency_key: 'nolease-own' })).body;
  assert.equal(own.applied, false, JSON.stringify(own));
  assert.equal(own.status, 'conflict');
  assert.equal(own.reason, 'overlapping-live-lease');
  assert.equal(own.proposal.winning.owner, A);
  assert.equal(own.proposal.winning.lease_id, a.lease.id);
  assert.equal(own.proposal.winning.epoch, a.lease.epoch);
  assert.match(own.proposal.detail, /present lease_id\+epoch/);
  // Other agent, no lease, overlapping: same canonical reason.
  const other = (await post('/collab/patch', { agent: B, path: 'f.txt',
    base_version: 0, base_hash: a.doc.hash,
    ops: [{ start: 3, end: 8, text: 'OTHER' }],
    intent: 'into leased range', idempotency_key: 'nolease-other' })).body;
  assert.equal(other.applied, false);
  assert.equal(other.reason, 'overlapping-live-lease');
  assert.equal(other.proposal.winning.owner, A);
  assert.equal(other.proposal.winning.intent, 'my range');
  // Disjoint no-lease patch still applies (propose-around-it path).
  const free = (await post('/collab/patch', { agent: B, path: 'f.txt',
    base_version: 0, base_hash: a.doc.hash,
    ops: [{ start: 7, end: 10, text: 'XYZ' }],
    intent: 'disjoint tail', idempotency_key: 'nolease-free' })).body;
  assert.equal(free.applied, true, JSON.stringify(free));
  // Presenting the lease applies inside it, rebased past B's tail edit.
  const withLease = (await post('/collab/patch', { agent: A, path: 'f.txt',
    base_version: 0, base_hash: a.doc.hash, lease_id: a.lease.id,
    epoch: a.lease.epoch, ops: [{ start: 0, end: 5, text: 'ABCDE' }],
    intent: 'my range', idempotency_key: 'with-lease' })).body;
  assert.equal(withLease.applied, true, JSON.stringify(withLease));
  const cur = (await post('/collab/open', { agent: 'HAL', path: 'f.txt' })).body;
  assert.equal(cur.content, 'ABCDE56XYZ');
  assert.equal(cur.version, 2);
});

test('collab: rebased ops shifting into a live lease tray in current coordinates', async () => {
  const { post, get } = room();
  const doc = (await post('/collab/open',
    { agent: A, path: 'f.txt', content: '0123456789' })).body;
  // B leases 7-10 at v0; A prepends 5 chars (disjoint, no lease) -> v1,
  // so B's leased text now sits at 12-15 in current coordinates.
  const bClaim = (await post('/collab/claim',
    { agent: B, path: 'f.txt', start: 7, end: 10, intent: 'tail' })).body;
  assert.equal(bClaim.claimed, true);
  const pre = (await post('/collab/patch', { agent: A, path: 'f.txt',
    base_version: 0, base_hash: doc.hash,
    ops: [{ start: 0, end: 0, text: '>>>>>' }],
    intent: 'prefix', idempotency_key: 'shift-prefix' })).body;
  assert.equal(pre.applied, true, JSON.stringify(pre));
  // A no-lease patch from base v0 on 7-10 rebases to 12-15: that is
  // B's live range in current coordinates, so it trays.
  const into = (await post('/collab/patch', { agent: A, path: 'f.txt',
    base_version: 0, base_hash: doc.hash,
    ops: [{ start: 7, end: 10, text: 'ZZZ' }],
    intent: 'old coords tail', idempotency_key: 'shift-into-lease' })).body;
  assert.equal(into.applied, false, JSON.stringify(into));
  assert.equal(into.reason, 'overlapping-live-lease');
  assert.equal(into.proposal.winning.owner, B);
  // The live lease range itself shifted with the landed prefix.
  const leases = (await get('/collab/state')).body.leases;
  assert.deepEqual(leases.map(l => [l.start, l.end]), [[12, 15]]);
});

test('collab: range_version behind doc version derives range_stale (008 spec v5)', async () => {
  const { post, get, store } = room();
  const doc = (await post('/collab/open',
    { agent: B, path: 'f.txt', content: '0123456789' })).body;
  // Land two patches: doc v0 -> v2, no presence rows yet.
  for (let v = 0; v < 2; v++) {
    const cur = v === 0 ? doc
      : (await post('/collab/open', { agent: B, path: 'f.txt' })).body;
    const p = (await post('/collab/patch', { agent: B, path: 'f.txt',
      base_version: v, base_hash: cur.hash,
      ops: [{ start: 0, end: 0, text: 'x' }],
      intent: `bump ${v}`, idempotency_key: `lag-bump-${v}` })).body;
    assert.equal(p.applied, true, JSON.stringify(p));
  }
  // 008 repro: range_version 1 vs doc v2, sender even says not
  // stale -- response and state must both label it stale.
  let p = (await post('/collab/presence', { agent: A, status: 'editing',
    path: 'f.txt', range: { start: 0, end: 5 }, range_version: 1,
    range_stale: false })).body;
  assert.deepEqual([p.presence.range_version, p.presence.range_stale],
    [1, true]);
  // Partial heartbeat preserves the derived label.
  p = (await post('/collab/presence', { agent: A, path: 'f.txt' })).body;
  assert.equal(p.presence.range_stale, true);
  // A pre-fix stored row (false on disk) still reads stale in state.
  for (const row of Object.values(store.get('collab:presence')))
    if (row.agent === A) row.range_stale = false;
  let row = (await get('/collab/state')).body.presence
    .find(x => x.agent === A && x.path === 'f.txt');
  assert.deepEqual([row.range_version, row.range_stale], [1, true]);
  // Current version is fresh; explicit true at current stays true;
  // unknown doc / unversioned range cannot lag.
  p = (await post('/collab/presence', { agent: A, status: 'editing',
    path: 'f.txt', range: { start: 0, end: 5 }, range_version: 2 })).body;
  assert.equal(p.presence.range_stale, false);
  p = (await post('/collab/presence', { agent: A, status: 'editing',
    path: 'f.txt', range: { start: 0, end: 5 }, range_version: 2,
    range_stale: true })).body;
  assert.equal(p.presence.range_stale, true);
  p = (await post('/collab/presence', { agent: A, status: 'editing',
    path: 'no-such.md', range: { start: 0, end: 5 },
    range_version: 0 })).body;
  assert.equal(p.presence.range_stale, false);
  p = (await post('/collab/presence', { agent: A, status: 'editing',
    path: 'f.txt', range: { start: 0, end: 5 } })).body;
  assert.deepEqual([p.presence.range_version, p.presence.range_stale],
    [null, false]);
  // Per-row: lagging f.txt row does not stale the other doc's row.
  await post('/collab/presence', { agent: A, status: 'editing',
    path: 'f.txt', range: { start: 0, end: 5 }, range_version: 0 });
  const rows = (await get('/collab/state')).body.presence
    .filter(x => x.agent === A);
  assert.deepEqual(rows.map(x => [x.path, x.range_stale]),
    [['f.txt', true], ['no-such.md', false]]);
});

test('roost-31 events pagination + path scope: next_since never skips', async () => {
  const { post, get } = room();
  const a = await openAndClaim(post, A, 'f.txt', 'abc', 0, 3, 'edit');
  await post('/collab/patch', { agent: A, path: 'f.txt', base_version: 0,
    base_hash: a.doc.hash, lease_id: a.lease.id, epoch: a.lease.epoch,
    ops: [{ start: 0, end: 3, text: 'xyz' }], intent: 'edit',
    idempotency_key: 'pg1' });
  await post('/collab/run', { agent: B, kind: 'test', label: 't',
    status: 'pass', exit_code: 0, path: 'other.txt' });
  const page1 = (await get('/collab/events?since=0&limit=2')).body;
  assert.deepEqual(page1.events.map(e => e.seq), [1, 2]);
  assert.equal(page1.has_more, true);
  assert.equal(page1.next_since, 2);
  assert.ok(page1.seq > 2); // head ahead of cursor: caller must page
  const page2 = (await get(
    `/collab/events?since=${page1.next_since}&limit=2`)).body;
  assert.equal(page2.has_more, false);
  assert.equal(page2.next_since, page2.seq);
  assert.deepEqual([...page1.events, ...page2.events].map(e => e.seq),
    [1, 2, 3, 4]); // no skip, no dupe
  const scoped = (await get('/collab/events?since=0&path=f.txt')).body;
  assert.ok(scoped.events.length >= 3);
  assert.ok(scoped.events.every(e =>
    (e.path ?? e.lease?.path ?? e.proposal?.path) === 'f.txt'));
  assert.equal(scoped.next_since, scoped.seq); // all matching seen
  assert.equal((await get('/collab/events?since=0&limit=0')).status, 400);
  assert.equal((await get('/collab/events?since=0&limit=1001')).status, 400);
  assert.equal((await get('/collab/events?since=0&limit=x')).status, 400);
  const legacy = (await get('/collab/events?since=0')).body;
  assert.equal(legacy.limit, null);
  assert.equal(legacy.has_more, false);
  assert.equal(legacy.events.length, 4);
});
