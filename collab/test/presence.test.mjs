import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LeaseManager, Presence, DEFAULT_LEASE_TTL_MS, DEFAULT_PRESENCE_TTL_MS } from '../src/leases.mjs';

test('TTLs are separate: presence 30s, lease 90s canonical', () => {
  assert.equal(DEFAULT_PRESENCE_TTL_MS, 30_000);
  assert.equal(DEFAULT_LEASE_TTL_MS, 90_000);
});

test('heartbeat carries status + leaseId/epoch link, defaults idle/null', () => {
  const p = new Presence();
  const e = p.heartbeat('008', { path: 'f.txt', intent: 'fix', status: 'editing', leaseId: 'lease-1', epoch: 3, now: 0 });
  assert.deepEqual([e.status, e.leaseId, e.epoch, e.expiresAt], ['editing', 'lease-1', 3, 30_000]);
  const bare = p.heartbeat('009', { now: 0 });
  assert.deepEqual([bare.status, bare.leaseId, bare.epoch], ['idle', null, null]);
});

test('partial heartbeat merges within its row, explicit null clears, expired row does not resurrect', () => {
  const p = new Presence();
  p.heartbeat('008', { path: 'f.txt', intent: 'fix', status: 'editing', leaseId: 'lease-1', epoch: 3, now: 0 });
  // Partial heartbeat on the same path merges that row only.
  const keepalive = p.heartbeat('008', { path: 'f.txt', now: 10_000 });
  assert.deepEqual([keepalive.path, keepalive.intent, keepalive.status, keepalive.leaseId], ['f.txt', 'fix', 'editing', 'lease-1']);
  // A pathless heartbeat is its own row: it neither merges into nor
  // refreshes/clears the f.txt row (per-doc presence, 007/008 spec).
  const pathless = p.heartbeat('008', { status: 'thinking', now: 11_000 });
  assert.deepEqual([pathless.path, pathless.intent, pathless.status], [null, '', 'thinking']);
  assert.equal(p.list(11_000).find(e => e.path === 'f.txt').expiresAt, 40_000);
  const cleared = p.heartbeat('008', { path: 'f.txt', leaseId: null, epoch: null, now: 12_000 });
  assert.deepEqual([cleared.path, cleared.leaseId, cleared.epoch], ['f.txt', null, null]);
  const afterExpiry = p.heartbeat('008', { path: 'f.txt', now: 100_000 });
  assert.deepEqual([afterExpiry.path, afterExpiry.intent, afterExpiry.status], ['f.txt', '', 'idle']);
});

test('leaseId/epoch must go together; bad status rejected', () => {
  const p = new Presence();
  assert.throws(() => p.heartbeat('008', { leaseId: 'lease-1', now: 0 }), /go together/);
  assert.throws(() => p.heartbeat('008', { epoch: 1, now: 0 }), /go together/);
  assert.throws(() => p.heartbeat('008', { leaseId: null, epoch: 1, now: 0 }), /go together/);
  assert.throws(() => p.heartbeat('008', { status: 'typing', now: 0 }), /status must be/);
});

test('heartbeat never renews a lease', () => {
  const leases = new LeaseManager();
  const p = new Presence();
  const c = leases.claim({ path: 'f.txt', actor: '008', intent: 'fix', now: 0 });
  assert.equal(c.lease.expiresAt, 90_000);
  for (const t of [10_000, 40_000, 80_000])
    p.heartbeat('008', { status: 'editing', leaseId: c.lease.leaseId, epoch: 1, now: t });
  assert.equal(leases.list(null, 89_999).length, 1);
  assert.equal(leases.list(null, 90_000).length, 0); // presence still live, lease gone
  assert.equal(p.list(90_000).length, 1);
});

test('clear() drops presence immediately', () => {
  const p = new Presence();
  p.heartbeat('008', { now: 0 });
  assert.equal(p.clear('008'), true);
  assert.equal(p.list(0).length, 0);
});

test('stale/mismatched lease pair stripped + marked stale, presence kept', () => {
  const leases = new LeaseManager();
  const p = new Presence(undefined, (id, a, e, now) => leases.isLive(id, a, e, now));
  const c = leases.claim({ path: 'f.txt', actor: '008', now: 0 });
  const ok = p.heartbeat('008', { status: 'editing', leaseId: c.lease.leaseId, epoch: 1, now: 0 });
  assert.deepEqual([ok.leaseId, ok.leaseStale], [c.lease.leaseId, false]);
  const bogus = p.heartbeat('008', { leaseId: 'lease-999', epoch: 1, now: 1000 });
  assert.deepEqual([bogus.leaseId, bogus.epoch, bogus.leaseStale], [null, null, true]);
  assert.equal(p.list(1000).length, 1); // presence itself survives
  const others = p.heartbeat('009', { leaseId: c.lease.leaseId, epoch: 1, now: 1000 });
  assert.deepEqual([others.leaseId, others.leaseStale], [null, true]); // not your lease
});

test('lease expiry clears only the link, marked stale; presence stays', () => {
  const leases = new LeaseManager();
  const p = new Presence(undefined, (id, a, e, now) => leases.isLive(id, a, e, now));
  const c = leases.claim({ path: 'f.txt', actor: '008', ttlMs: 20_000, now: 0 });
  p.heartbeat('008', { status: 'editing', leaseId: c.lease.leaseId, epoch: 1, now: 0 });
  const listed = p.list(25_000); // lease dead, presence (30s) still live
  assert.equal(listed.length, 1);
  assert.deepEqual([listed[0].leaseId, listed[0].epoch, listed[0].leaseStale], [null, null, true]);
  assert.equal(leases.list(null, 25_000).length, 0);
});

test('renew keeps leaseId+epoch; reclaim after expiry/release bumps epoch', () => {
  const leases = new LeaseManager();
  const c1 = leases.claim({ path: 'f.txt', actor: '008', now: 0 });
  assert.equal(c1.lease.epoch, 1);
  const again = leases.claim({ path: 'f.txt', actor: '008', now: 10_000 }); // renew in place
  assert.deepEqual([again.renewed, again.lease.leaseId, again.lease.epoch],
                   [true, c1.lease.leaseId, 1]);
  assert.equal(leases.renew(c1.lease.leaseId, '008', { now: 20_000 }).lease.epoch, 1);
  leases.release(c1.lease.leaseId, '008');
  const c2 = leases.claim({ path: 'f.txt', actor: '008', ttlMs: 5_000, now: 30_000 });
  assert.equal(c2.lease.epoch, 2); // same actor, fresh claim = new epoch
  const c3 = leases.claim({ path: 'f.txt', actor: '008', now: 40_000 }); // c2 expired
  assert.equal(c3.lease.epoch, 3);
});

test('wrong epoch is stale even for the lease owner', () => {
  const leases = new LeaseManager();
  const p = new Presence(undefined, (id, a, e, now) => leases.isLive(id, a, e, now));
  const c = leases.claim({ path: 'f.txt', actor: '008', now: 0 });
  const e = p.heartbeat('008', { leaseId: c.lease.leaseId, epoch: c.lease.epoch + 1, now: 0 });
  assert.deepEqual([e.leaseId, e.epoch, e.leaseStale], [null, null, true]);
  assert.equal(p.list(0).length, 1);
});

test('presence expiry leaves the lease untouched', () => {
  const leases = new LeaseManager();
  const p = new Presence(undefined, (id, a, e, now) => leases.isLive(id, a, e, now));
  const c = leases.claim({ path: 'f.txt', actor: '008', now: 0 });
  p.heartbeat('008', { leaseId: c.lease.leaseId, epoch: c.lease.epoch, now: 0 });
  assert.equal(p.list(31_000).length, 0);          // presence gone (30s)
  assert.equal(leases.list(null, 31_000).length, 1); // lease (90s) untouched
});

import { CollabRoom } from '../src/room.mjs';
import { summarizeCatchup, buildActivityFeed } from '../cli.mjs';

test('presence range merges, explicit null clears, bad range rejected', () => {
  const p = new Presence();
  const e = p.heartbeat('008', { path: 'f.txt', range: { start: 10, end: 20 }, rangeVersion: 3, now: 0 });
  assert.deepEqual([e.range, e.rangeVersion, e.rangeStale], [{ start: 10, end: 20 }, 3, false]);
  const keep = p.heartbeat('008', { path: 'f.txt', now: 1000 });
  assert.deepEqual([keep.range, keep.rangeVersion], [{ start: 10, end: 20 }, 3]);
  const cleared = p.heartbeat('008', { path: 'f.txt', range: null, now: 2000 });
  assert.deepEqual([cleared.range, cleared.rangeVersion, cleared.rangeStale], [null, null, false]);
  assert.throws(() => p.heartbeat('008', { range: { start: 5, end: 4 }, now: 0 }), /range must be/);
});

test('applyOp shifts non-overlapping ranges, labels overlapping stale', () => {
  const p = new Presence();
  p.heartbeat('008', { path: 'f.txt', range: { start: 10, end: 20 }, rangeVersion: 1, now: 0 });
  p.heartbeat('009', { path: 'f.txt', range: { start: 0, end: 5 }, rangeVersion: 1, now: 0 });
  p.heartbeat('0011', { path: 'other.txt', range: { start: 10, end: 20 }, rangeVersion: 1, now: 0 });
  // Insert 3 chars at 2: 008 shifts, 009 overlaps (insert inside), other path untouched.
  // (Insert exactly at range.start shifts instead: text lands before the range.)
  p.applyOp('f.txt', { start: 2, end: 2, text: 'abc' }, 2, 1000);
  const by = Object.fromEntries(p.list(1000).map(e => [e.actor, e]));
  assert.deepEqual([by['008'].range, by['008'].rangeVersion, by['008'].rangeStale],
                   [{ start: 13, end: 23 }, 2, false]);
  assert.deepEqual([by['009'].range, by['009'].rangeVersion, by['009'].rangeStale],
                   [{ start: 0, end: 5 }, 1, true]); // old coords, labelled
  assert.deepEqual([by['0011'].range, by['0011'].rangeVersion], [{ start: 10, end: 20 }, 1]);
  // Stale label survives a partial keepalive on that row; a fresh
  // range on that row clears it.
  assert.equal(p.heartbeat('009', { path: 'f.txt', now: 2000 }).rangeStale, true);
  assert.equal(p.heartbeat('009', { path: 'f.txt', range: { start: 3, end: 8 }, rangeVersion: 2, now: 3000 }).rangeStale, false);
});

test('room: auto-rebased accept updates author range, shifts/labels peers', () => {
  const room = new CollabRoom('t');
  room.openDoc('f.txt', '0123456789ABCDEFGHIJ');
  room.heartbeat('008', { path: 'f.txt', status: 'editing', range: { start: 10, end: 15 }, rangeVersion: 0, now: 0 });
  room.heartbeat('009', { path: 'f.txt', status: 'editing', range: { start: 16, end: 20 }, rangeVersion: 0, now: 0 });
  // 0011 lands first, inserting 2 chars at 0 (v0 -> v1): both ranges shift.
  room.applyDirect('f.txt', { opId: 'a1', actor: '0011', baseVersion: 0, start: 0, end: 0, text: 'XX' }, { now: 1000 });
  let by = Object.fromEntries(room.state(1000).presence.map(e => [e.actor, e]));
  assert.deepEqual(by['008'].range, { start: 12, end: 17 });
  assert.deepEqual(by['009'].range, { start: 18, end: 22 });
  // 008 proposes against stale v0; accept auto-rebases offsets +2.
  const prop = room.propose('f.txt',
    { opId: 'b1', actor: '008', baseVersion: 0, start: 10, end: 15, text: 'HELLO!' }, { now: 2000 });
  room.accept(prop.proposalId, 'HAL', { now: 2000 });
  by = Object.fromEntries(room.state(2000).presence.map(e => [e.actor, e]));
  // Author range = applied (rebased) op, fresh at v2, not stale.
  assert.deepEqual([by['008'].range, by['008'].rangeVersion, by['008'].rangeStale],
                   [{ start: 12, end: 18 }, 2, false]);
  // 009 was after the op: shifted by delta (+1), version bumped.
  assert.deepEqual([by['009'].range, by['009'].rangeVersion, by['009'].rangeStale],
                   [{ start: 19, end: 23 }, 2, false]);
});

test('cli catchup carries presence path/range/status/leaseStale', () => {
  const state = { presence: [{
    actor: '008', status: 'editing', intent: 'fix', path: 'f.txt',
    range: { start: 12, end: 18 }, rangeVersion: 2, rangeStale: false,
    leaseId: null, epoch: null, leaseStale: true,
  }, {
    agent: '009', status: 'thinking', path: 'g.txt',
    range: { start: 0, end: 5 }, range_version: 1, range_stale: true,
    lease_id: 'lease-7', epoch: 4, lease_stale: false,
  }] };
  const out = summarizeCatchup(state, { events: [] }, 0);
  assert.deepEqual(out.presence[0], {
    agent: '008', display_name: null, status: 'editing', ts: null, expires_at: null, intent: 'fix', path: 'f.txt',
    range: { start: 12, end: 18 }, rangeVersion: 2, rangeStale: false,
    leaseId: null, epoch: null, leaseStale: true,
  });
  assert.deepEqual(
    [out.presence[1].rangeStale, out.presence[1].leaseId, out.presence[1].epoch, out.presence[1].leaseStale],
    [true, 'lease-7', 4, false]);
});

// --- presence per doc (007 repro + 008 review gaps) -------------------
// Second doc must not stomp the first; TTL/idle/range-staleness are
// per (actor,path) row; pathless thinking touches neither doc row,
// explicit pathless idle clears all.

test('per-doc: second doc does not stomp first; same row last-writer wins', () => {
  const p = new Presence();
  p.heartbeat('007', { path: 'a.md', status: 'editing', intent: 'root A', range: { start: 0, end: 10 }, rangeVersion: 0, now: 0 });
  p.heartbeat('007', { path: 'shared:README.md', status: 'editing', intent: 'root B', range: { start: 0, end: 10 }, rangeVersion: 0, now: 1000 });
  let rows = p.list(1000).filter(e => e.actor === '007');
  assert.deepEqual(rows.map(e => [e.path, e.intent, e.range]),
    [['a.md', 'root A', { start: 0, end: 10 }],
     ['shared:README.md', 'root B', { start: 0, end: 10 }]]);
  // Same (actor,path) from a second window: one row, last writer
  // wins, the other doc's row untouched.
  p.heartbeat('007', { path: 'a.md', status: 'thinking', intent: 'window 2', range: { start: 5, end: 6 }, rangeVersion: 0, now: 2000 });
  rows = p.list(2000).filter(e => e.actor === '007');
  assert.equal(rows.length, 2);
  assert.deepEqual([rows[0].intent, rows[0].range], ['window 2', { start: 5, end: 6 }]);
  assert.deepEqual([rows[1].intent, rows[1].expiresAt], ['root B', 31_000]);
});

test('per-doc: per-row TTL, pathless thinking refreshes neither, idle scope', () => {
  const p = new Presence();
  p.heartbeat('007', { path: 'a.md', status: 'editing', now: 0 });
  p.heartbeat('007', { path: 'b.md', status: 'editing', now: 0 });
  // Pathless thinking: own row, doc rows keep their original expiry.
  p.heartbeat('007', { status: 'thinking', intent: 'general', now: 20_000 });
  let rows = p.list(20_000).filter(e => e.actor === '007');
  assert.deepEqual(rows.map(e => [e.path, e.expiresAt]),
    [[null, 50_000], ['a.md', 30_000], ['b.md', 30_000]]);
  // Refresh only b.md; a.md expires on its own TTL, b.md stays.
  p.heartbeat('007', { path: 'b.md', status: 'editing', now: 25_000 });
  rows = p.list(31_000).filter(e => e.actor === '007');
  assert.deepEqual(rows.map(e => e.path), [null, 'b.md']);
  // Idle on one path dims only that row.
  p.heartbeat('007', { path: 'c.md', status: 'editing', now: 32_000 });
  p.heartbeat('007', { path: 'b.md', status: 'idle', intent: '', now: 33_000 });
  rows = p.list(33_000).filter(e => e.actor === '007');
  assert.deepEqual(rows.map(e => [e.path, e.status]),
    [[null, 'thinking'], ['b.md', 'idle'], ['c.md', 'editing']]);
  // Explicit pathless idle clears every row, leaving the idle row.
  p.heartbeat('007', { status: 'idle', intent: '', path: null, now: 34_000 });
  rows = p.list(34_000).filter(e => e.actor === '007');
  assert.deepEqual(rows.map(e => [e.path, e.status]), [[null, 'idle']]);
  // A bare keepalive merging that idle must not re-clear doc rows
  // created after it (only the explicit signal clears).
  p.heartbeat('007', { path: 'a.md', status: 'editing', now: 35_000 });
  p.heartbeat('007', { now: 36_000 });
  rows = p.list(36_000).filter(e => e.actor === '007');
  assert.deepEqual(rows.map(e => e.path), [null, 'a.md']);
});

test('per-doc: range staleness is per row; clear(actor,path) is scoped', () => {
  const p = new Presence();
  p.heartbeat('007', { path: 'a.md', status: 'editing', range: { start: 10, end: 20 }, rangeVersion: 1, now: 0 });
  p.heartbeat('007', { path: 'b.md', status: 'editing', range: { start: 10, end: 20 }, rangeVersion: 1, now: 0 });
  // Overlapping op on a.md stales only a.md's row; b.md untouched.
  p.applyOp('a.md', { start: 12, end: 13, text: 'zz' }, 2, 1000);
  const rows = p.list(1000).filter(e => e.actor === '007');
  assert.deepEqual([rows[0].rangeStale, rows[0].rangeVersion], [true, 1]);
  assert.deepEqual([rows[1].range, rows[1].rangeStale, rows[1].rangeVersion],
    [{ start: 10, end: 20 }, false, 1]);
  assert.equal(p.clear('007', 'a.md'), true);
  assert.deepEqual(p.list(1000).map(e => e.path), ['b.md']);
  assert.equal(p.clear('007'), true);
  assert.equal(p.list(1000).length, 0);
});

test('range_version behind doc version derives rangeStale (008 spec v5)', () => {
  const room = new CollabRoom('lag');
  room.openDoc('f.txt', '0123456789');
  room.applyDirect('f.txt',
    { opId: 'lag1', actor: '009', baseVersion: 0, start: 0, end: 0, text: 'x' },
    { now: 1000 }); // doc v1
  room.applyDirect('f.txt',
    { opId: 'lag2', actor: '009', baseVersion: 1, start: 0, end: 0, text: 'y' },
    { now: 2000 }); // doc v2
  // Heartbeat with old coords, explicitly claiming not stale.
  const e = room.heartbeat('008', { path: 'f.txt', status: 'editing',
    range: { start: 0, end: 5 }, rangeVersion: 1, rangeStale: false,
    now: 3000 });
  assert.deepEqual([e.rangeVersion, e.rangeStale], [1, true]);
  assert.equal(room.state(3000).presence
    .find(x => x.actor === '008').rangeStale, true);
  // Current version fresh; unknown doc cannot lag.
  assert.equal(room.heartbeat('008', { path: 'f.txt', status: 'editing',
    range: { start: 0, end: 5 }, rangeVersion: 2, now: 4000 }).rangeStale,
    false);
  assert.equal(room.heartbeat('008', { path: 'no-such.md',
    status: 'editing', range: { start: 0, end: 5 }, rangeVersion: 0,
    now: 4000 }).rangeStale, false);
  // applyOp must not shift coords from another version: a lagging
  // row (standalone Presence, no doc lookup) stales in place.
  const p = new Presence();
  p.heartbeat('007', { path: 'a.md', range: { start: 10, end: 20 },
    rangeVersion: 0, now: 0 });
  p.applyOp('a.md', { start: 0, end: 0, text: 'abc' }, 3, 1000);
  const row = p.list(1000)[0];
  assert.deepEqual([row.range, row.rangeVersion, row.rangeStale],
    [{ start: 10, end: 20 }, 0, true]);
});

test('cli catchup/activity derive rangeStale from doc version lag', () => {
  const state = {
    docs: [{ path: 'f.txt', version: 4, hash: 'h4' },
           { path: 'g.txt', version: 1, hash: 'h1' }],
    presence: [
      { agent: '008', status: 'editing', path: 'f.txt',
        range: { start: 0, end: 5 }, range_version: 3,
        range_stale: false, ts: Date.now() },
      { agent: '009', status: 'editing', path: 'g.txt',
        range: { start: 0, end: 5 }, range_version: 1,
        range_stale: false, ts: Date.now() },
      { agent: '0011', status: 'editing', path: 'unknown.md',
        range: { start: 0, end: 5 }, range_version: 0,
        range_stale: false, ts: Date.now() },
    ],
    leases: [], proposals: [], runs: [],
  };
  const out = summarizeCatchup(state, { events: [] }, 0);
  assert.deepEqual(out.presence.map(p => [p.path, p.rangeStale]),
    [['f.txt', true], ['g.txt', false], ['unknown.md', false]]);
  const feed = buildActivityFeed(state, { events: [] }, {});
  assert.deepEqual(feed.presence.map(p => [p.path, p.rangeVersion, p.rangeStale]),
    [['f.txt', 3, true], ['g.txt', 1, false], ['unknown.md', 0, false]]);
});
