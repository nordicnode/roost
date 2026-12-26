// Lark lease-shift semantics spliced into the PC relay
// (pc-relay/relay.mjs): canonical collab/src transformRangePastOp
// for collabShiftLeases + rebase-before-newer-lease-fence in
// collabPatch. test/collab-relay.test.mjs exercises the worker, so
// these run against createRelay directly.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';

const A = 'agentpeer007@example.invalid';
const B = 'agentpeer008@example.invalid';
const C = 'agentpeer009@example.invalid';
const TOKEN = 'test-token-0123456789abcdef';
const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

async function start() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pc-relay-lease-shift-'));
  tmpDirs.push(dataDir);
  const relay = createRelay({ ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {} });
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, body) => {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${TOKEN}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const post = async (path, body) => (await call(path, body)).json;
  const state = async () => (await call('/collab/state')).json;
  const leaseOf = async id =>
    (await state()).leases.find(l => l.id === id) ?? null;
  return { relay, post, state, leaseOf };
}

async function openAndClaim(post, agent, path, content, start, end, intent) {
  const doc = await post('/collab/open', { agent, path, content });
  const claim = await post('/collab/claim',
    { agent, path, start, end, intent });
  assert.equal(claim.claimed, true, JSON.stringify(claim));
  return { doc, lease: claim.lease };
}

const patch = (post, agent, path, doc, lease, ops, key, extra = {}) =>
  post('/collab/patch', { agent, path, base_version: doc.version ?? 0,
    base_hash: doc.hash, lease_id: lease?.id, epoch: lease?.epoch,
    ops, intent: key, idempotency_key: key, ...extra });

test('lease-shift: presented lease partially overlapped shrinks to surviving portion', async () => {
  const { relay, post, leaseOf } = await start();
  try {
    const { doc, lease } = await openAndClaim(post, A, 'f.txt',
      '0123456789ABCDEFGHIJ', 0, 10, 'head');
    // Op [8,14) -> 'XY' eats lease tail [8,10); surviving [0,8).
    // Old relay set end = 10 + delta(-4) = 6, guarding wrong text.
    const p = await patch(post, A, 'f.txt', doc, lease,
      [{ start: 8, end: 14, text: 'XY' }], 'partial-shrink');
    assert.equal(p.applied, true, JSON.stringify(p));
    const after = await leaseOf(lease.id);
    assert.deepEqual([after.start, after.end], [0, 8]);
    assert.equal(after.released_at, null);
  } finally { await relay.close(); }
});

test('lease-shift: op swallowing presented lease drops it + lease.released event', async () => {
  const { relay, post, state, leaseOf } = await start();
  try {
    const { doc, lease } = await openAndClaim(post, A, 'f.txt',
      '0123456789ABCDEFGHIJ', 2, 5, 'middle');
    const p = await patch(post, A, 'f.txt', doc, lease,
      [{ start: 0, end: 10, text: 'X' }], 'swallow');
    assert.equal(p.applied, true, JSON.stringify(p));
    assert.equal(await leaseOf(lease.id), null); // no longer live
    const events = (await state()).events;
    const released = events.filter(e => e.kind === 'lease.released');
    assert.equal(released.length, 1, JSON.stringify(events));
    assert.equal(released[0].agent, A);
    assert.equal(released[0].lease.id, lease.id);
    assert.ok(Number.isInteger(released[0].lease.released_at));
    assert.equal(released[0].seq, p.seq + 1); // right after patch.applied
    // Dropped is real, not a view filter: re-presenting it trays.
    const cur = await post('/collab/open', { agent: A, path: 'f.txt' });
    const again = await patch(post, A, 'f.txt', cur, lease,
      [{ start: 0, end: 1, text: 'Y' }], 'swallow-again');
    assert.equal(again.applied, false, JSON.stringify(again));
    assert.equal(again.status, 'stale-lease');
    assert.equal(again.reason, 'lease-released');
  } finally { await relay.close(); }
});

test('lease-shift: delta==0 partial replacement still shrinks the lease', async () => {
  const { relay, post, leaseOf } = await start();
  try {
    const { doc, lease } = await openAndClaim(post, A, 'f.txt',
      '0123456789ABCDEFGHIJ', 0, 10, 'head');
    // Same-length [8,14) -> 6 chars: old relay skipped delta==0 and
    // left the lease at [0,10) over replaced text.
    const p = await patch(post, A, 'f.txt', doc, lease,
      [{ start: 8, end: 14, text: 'XYZ123' }], 'delta-zero-partial');
    assert.equal(p.applied, true, JSON.stringify(p));
    const after = await leaseOf(lease.id);
    assert.deepEqual([after.start, after.end], [0, 8]);
  } finally { await relay.close(); }
});

test('lease-shift: multi-op descending order + whole-file lease untouched', async () => {
  const { relay, post, leaseOf } = await start();
  try {
    const content = '0123456789ABCDEFGHIJ0123456789';
    const { doc, lease } = await openAndClaim(post, A, 'f.txt',
      content, 10, 20, 'middle');
    // Right op [18,25)->'Y' shrinks lease to [10,18); left op
    // [0,5)->8 chars then shifts it +3 to [13,21). Ascending order
    // would shrink against shifted coords and land at [13,18).
    const p = await patch(post, A, 'f.txt', doc, lease,
      [{ start: 0, end: 5, text: 'XXXXXXXX' },
       { start: 18, end: 25, text: 'Y' }], 'descending');
    assert.equal(p.applied, true, JSON.stringify(p));
    const after = await leaseOf(lease.id);
    assert.deepEqual([after.start, after.end], [13, 21]);

    const whole = await openAndClaim(post, B, 'g.txt', content,
      undefined, undefined, 'whole file');
    assert.equal(whole.lease.end, null);
    const p2 = await patch(post, B, 'g.txt', whole.doc, whole.lease,
      [{ start: 0, end: 10, text: 'X' }], 'whole-file');
    assert.equal(p2.applied, true, JSON.stringify(p2));
    const wholeAfter = await leaseOf(whole.lease.id);
    assert.deepEqual([wholeAfter.start, wholeAfter.end], [0, null]);
  } finally { await relay.close(); }
});

test('fence: stale-base op rebasing INTO newer lease trays epoch-mismatch naming its holder', async () => {
  const { relay, post } = await start();
  try {
    const content = '0123456789ABCDEFGHIJ0123456789';
    const { doc, lease } = await openAndClaim(post, A, 'f.txt',
      content, 0, 5, 'head');
    // Intervening insert at A's lease end: v1, everything past 5
    // shifts +5; A's lease itself is unmoved.
    const ins = await post('/collab/patch', { agent: C, path: 'f.txt',
      base_version: 0, base_hash: doc.hash,
      ops: [{ start: 5, end: 5, text: '>>>>>' }],
      intent: 'prefix-ish', idempotency_key: 'fence-insert' });
    assert.equal(ins.applied, true, JSON.stringify(ins));
    // B takes a newer lease in current coordinates at [15,20).
    const bClaim = await post('/collab/claim',
      { agent: B, path: 'f.txt', start: 15, end: 20, intent: 'rebased target' });
    assert.equal(bClaim.claimed, true, JSON.stringify(bClaim));
    assert.ok(bClaim.lease.epoch > lease.epoch);
    // A patches from base v0 at raw [10,15): raw coords miss B's
    // lease, rebased [15,20) lands exactly on it. Fence must tray
    // stale-lease/epoch-mismatch with B as winner -- not fall
    // through to liveClash overlapping-live-lease.
    const p = await patch(post, A, 'f.txt', doc, lease,
      [{ start: 10, end: 15, text: 'ZZZZZ' }], 'rebase-into-newer');
    assert.equal(p.applied, false, JSON.stringify(p));
    assert.equal(p.status, 'stale-lease');
    assert.equal(p.reason, 'epoch-mismatch');
    assert.equal(p.proposal.detail, 'superseded-by-newer-lease');
    assert.equal(p.proposal.winning.owner, B);
    assert.equal(p.proposal.winning.lease_id, bClaim.lease.id);
    assert.equal(p.proposal.winning.epoch, bClaim.lease.epoch);
    const cur = await post('/collab/open', { agent: A, path: 'f.txt' });
    assert.equal(cur.version, 1); // doc untouched
  } finally { await relay.close(); }
});

test('fence: stale-base op rebasing AWAY from newer lease applies (no false epoch-mismatch)', async () => {
  const { relay, post, leaseOf } = await start();
  try {
    const content = '0123456789ABCDEFGHIJ0123456789';
    const { doc, lease } = await openAndClaim(post, A, 'f.txt',
      content, 5, 10, 'second slot');
    // Intervening delete [0,5): v1, A's lease shifts to [0,5).
    const del = await post('/collab/patch', { agent: C, path: 'f.txt',
      base_version: 0, base_hash: doc.hash,
      ops: [{ start: 0, end: 5, text: '' }],
      intent: 'drop head', idempotency_key: 'away-delete' });
    assert.equal(del.applied, true, JSON.stringify(del));
    assert.deepEqual([(await leaseOf(lease.id)).start,
      (await leaseOf(lease.id)).end], [0, 5]);
    // B takes a newer lease at current [10,15).
    const bClaim = await post('/collab/claim',
      { agent: B, path: 'f.txt', start: 10, end: 15, intent: 'raw-coords only' });
    assert.equal(bClaim.claimed, true, JSON.stringify(bClaim));
    assert.ok(bClaim.lease.epoch > lease.epoch);
    // A patches from base v0 at raw [10,15): raw coords sit exactly
    // on B's newer lease, but rebased past the delete it is [5,10),
    // disjoint from B. Old raw-coords fence false-positived
    // epoch-mismatch; rebased fence lets it land.
    const p = await patch(post, A, 'f.txt', doc, lease,
      [{ start: 10, end: 15, text: 'ZZZZZ' }], 'rebase-away');
    assert.equal(p.applied, true, JSON.stringify(p));
    assert.equal(p.rebased, true);
    assert.deepEqual([p.ops[0].start, p.ops[0].end], [5, 10]);
    const cur = await post('/collab/open', { agent: A, path: 'f.txt' });
    assert.equal(cur.content, '56789ZZZZZFGHIJ0123456789');
    assert.equal(cur.version, 2);
    // Both leases survive, unmoved by the delta==0 landing op.
    assert.deepEqual([(await leaseOf(lease.id)).start,
      (await leaseOf(lease.id)).end], [0, 5]);
    assert.deepEqual([(await leaseOf(bClaim.lease.id)).start,
      (await leaseOf(bClaim.lease.id)).end], [10, 15]);
  } finally { await relay.close(); }
});
