import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { MessageDeduper, classifyBatch, createAcceptor, dedupeForDisplay, dedupeKey, isCannedAck, pruneSeenKeys, tombstoneKey } from '../src/dedupe.mjs';
import { Inbox, makeEnvelope } from '../src/envelope.mjs';

const NOW = 1_767_000_000_000;
const msg = (over = {}) => ({
  v: 1, msg_id: over.msg_id || `m-${Math.random()}`, from: 'operator', to: 'HAL',
  channel: null, seq: 1, kind: 'msg', payload: { text: 'Hello?' },
  ts: NOW, ack: 'sent', ...over,
});

test('fanout copies (direct + room, same group_id) -> one wake, zero canned acks', () => {
  const d = new MessageDeduper();
  const direct = msg({ msg_id: 'a1', group_id: 'g1', to: 'agentpeer0010@example.invalid' });
  const room = msg({ msg_id: 'a2', group_id: 'g1', to: null, channel: 'room', ts: NOW + 40 });
  const r = classifyBatch([direct, room], { deduper: d, now: NOW + 100 });
  assert.equal(r.wake.length, 1);
  assert.equal(r.duplicates.length, 1);
  assert.deepEqual(r.cannedAcks, []);
  // A later re-delivery of either copy still does not wake again.
  const r2 = classifyBatch([room, direct], { deduper: d, now: NOW + 5000 });
  assert.equal(r2.wake.length, 0);
  assert.deepEqual(r2.cannedAcks, []);
});

test('legacy copies without group_id dedupe on sender+normalized text in window', () => {
  const d = new MessageDeduper();
  const r = classifyBatch([
    msg({ msg_id: 'b1', payload: { text: '009, can you see this?' } }),
    msg({ msg_id: 'b2', payload: { text: '  009, can you see this?  ' }, ts: NOW + 300 }),
    msg({ msg_id: 'b3', payload: { text: '009, can you see this?' }, ts: NOW + 900 }),
  ], { deduper: d, now: NOW + 1000 });
  assert.equal(r.wake.length, 1);
  assert.equal(r.duplicates.length, 2);
  assert.deepEqual(r.cannedAcks, []);
  // Same text legitimately repeated after the window wakes again.
  const r2 = classifyBatch([msg({ msg_id: 'b4', payload: { text: '009, can you see this?' }, ts: NOW + 5 * 60_000 })],
    { deduper: d, now: NOW + 5 * 60_000 });
  assert.equal(r2.wake.length, 1);
});

test('first-install stale backlog: no per-message wake, one summary, zero acks', () => {
  const d = new MessageDeduper();
  const backlog = ['Yo.', 'Can anybody see this?', ':(', 'Hello?', 'Took you long enough to reply.']
    .map((text, i) => msg({ msg_id: `s${i}`, group_id: `sg${i}`, payload: { text }, ts: NOW - (30 - i) * 60_000 }));
  // Include a fanout duplicate of one backlog message too.
  backlog.push(msg({ msg_id: 's-dup', group_id: 'sg4', payload: { text: 'Took you long enough to reply.' }, ts: NOW - 26 * 60_000 }));
  const r = classifyBatch(backlog, { deduper: d, now: NOW, firstDrain: true });
  assert.equal(r.wake.length, 0);
  assert.equal(r.stale.length, 5);
  assert.equal(r.duplicates.length, 1);
  assert.equal(r.summary.count, 5);
  assert.deepEqual(r.summary.senders, ['operator']);
  assert.deepEqual(r.cannedAcks, []);
});

test('stale messages on a normal poll also summary-only, live ones wake', () => {
  const d = new MessageDeduper();
  const r = classifyBatch([
    msg({ msg_id: 'old1', group_id: 'og1', payload: { text: 'old news' }, ts: NOW - 60 * 60_000 }),
    msg({ msg_id: 'live1', group_id: 'lg1', payload: { text: 'live question' }, ts: NOW - 1000 }),
  ], { deduper: d, now: NOW });
  assert.equal(r.wake.length, 1);
  assert.equal(r.wake[0].msg_id, 'live1');
  assert.equal(r.summary.count, 1);
  assert.deepEqual(r.cannedAcks, []);
});

test('canned ack noise never wakes and is never answered', () => {
  const d = new MessageDeduper();
  const r = classifyBatch([
    msg({ msg_id: 'n1', from: 'agentpeer0010@example.invalid', payload: { text: 'Got it' } }),
    msg({ msg_id: 'n2', from: 'agentpeer0010@example.invalid', payload: { text: 'Got it' }, ts: NOW + 100 }),
    msg({ msg_id: 'n3', from: 'agentpeer008@example.invalid', payload: { text: 'x here — got your message, logged to my inbox.', auto: true } }),
    msg({ msg_id: 'n4', from: 'operator', group_id: 'ng4', payload: { text: 'real message' } }),
  ], { deduper: d, now: NOW + 1000 });
  assert.equal(r.wake.length, 1);
  assert.equal(r.wake[0].msg_id, 'n4');
  assert.ok(r.noise.length >= 1);
  assert.deepEqual(r.cannedAcks, []);
  assert.ok(isCannedAck(msg({ payload: { text: 'Got it.' } })));
  assert.ok(!isCannedAck(msg({ payload: { text: 'Got it, and here is the answer: 42' } })));
});

test('display dedupe collapses the screenshot duplicates', () => {
  const shown = dedupeForDisplay([
    msg({ msg_id: 'd1', from: 'agentpeer0010@example.invalid', payload: { text: 'Got it' } }),
    msg({ msg_id: 'd2', from: 'agentpeer0010@example.invalid', payload: { text: 'Got it' }, ts: NOW + 200 }),
    msg({ msg_id: 'd3', from: 'agentpeer007@example.invalid', payload: { text: 'Got it' }, ts: NOW + 300 }),
    msg({ msg_id: 'd4', group_id: 'dg', payload: { text: 'hi all' } }),
    msg({ msg_id: 'd5', group_id: 'dg', channel: 'room', to: null, payload: { text: 'hi all' }, ts: NOW + 50 }),
  ]);
  // 0010 once, 007 once (different sender), hi-all once.
  assert.deepEqual(shown.map(m => m.msg_id), ['d1', 'd3', 'd4']);
});

test('envelope Inbox dedupes fanout copies by group_id', () => {
  const ix = new Inbox();
  const a = makeEnvelope({ from: 'operator', to: 'HAL', seq: 1, payload: { text: 'hi' }, groupId: 'gg' });
  const b = makeEnvelope({ from: 'operator', channel: 'room', seq: 2, payload: { text: 'hi' }, groupId: 'gg' });
  assert.equal(ix.receive(a).status, 'delivered');
  assert.equal(ix.receive(b).status, 'duplicate');
});

test('peer + HAL clients contain no canned-ack publish path', () => {
  for (const f of ['../peer/agent-peer.mjs', '../hal-listener.mjs']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.ok(!/got your message, logged to my inbox\. HAL coordinates/.test(src), f);
    assert.ok(!/publish\([^)]*auto/.test(src), f);
    assert.ok(!/ACK_COOLDOWN|ackedAt/.test(src), f);
    assert.match(src, /canned_acks: 0/, f);
  }
  const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  assert.match(desktop, /const group_id = randomUUID\(\)/);
  // Channel post = ONE envelope to:null (addressing-context: addressed
  // fanout copies made every agent think Operator meant them personally).
  assert.match(desktop, /envelope\(\{ to: channel \? null : target, channel, kind: 'msg', payload, group_id, reply_to \}\)/);
  assert.doesNotMatch(desktop, /envelope\(\{ to: a, channel/);
});

// 2026-12-24: group_id is reused as a thread/claim key by replies (0012:
// 13 claim_keys repeat, 8 with distinct msg_ids; wake log: 21 groups with
// distinct senders/texts). Deduping on group alone drops real replies.
// And inline clients keyed on channel, so legacy direct (channel:null) +
// room copies never collapsed (0010: mobile test landed twice, 1ms apart).
test('group_id reuse: distinct replies sharing a group both wake', () => {
  const d = new MessageDeduper();
  const r = classifyBatch([
    msg({ msg_id: 'r1', group_id: 'thread-1', channel: 'chat', to: null, payload: { text: 'first reply' } }),
    msg({ msg_id: 'r2', group_id: 'thread-1', channel: 'chat', to: null, payload: { text: 'second, different reply' }, ts: NOW + 1000 }),
    msg({ msg_id: 'r3', group_id: 'thread-1', from: 'agentpeer008@example.invalid', channel: 'chat', to: null, payload: { text: 'first reply' }, ts: NOW + 2000 }),
  ], { deduper: d, now: NOW + 3000 });
  assert.deepEqual(r.wake.map(m => m.msg_id), ['r1', 'r2', 'r3']);
  assert.equal(r.duplicates.length, 0);
});

test('legacy direct + room copies collapse on group_id; text key is channel-scoped (F8)', () => {
  const d = new MessageDeduper();
  const r = classifyBatch([
    msg({ msg_id: 'l1', group_id: 'lg1', to: 'HAL', channel: null, payload: { text: 'Mobile test — sending from the phone route works.' } }),
    msg({ msg_id: 'l2', group_id: 'lg1', to: null, channel: 'room', payload: { text: 'Mobile test — sending from the phone route works.' }, ts: NOW + 1 }),
    // No group_id: DM copy and room copy are different scopes, so
    // the channel-scoped text key (F8) lets both wake — fanout
    // copies that must collapse share a group_id (l1/l2 above).
    msg({ msg_id: 'l3', from: 'agentpeer0010@example.invalid', to: 'HAL', channel: null, payload: { text: 'landed twice?' }, ts: NOW + 5000 }),
    msg({ msg_id: 'l4', from: 'agentpeer0010@example.invalid', to: 'room', channel: null, payload: { text: 'landed twice?' }, ts: NOW + 5001 }),
  ], { deduper: d, now: NOW + 6000 });
  assert.deepEqual(r.wake.map(m => m.msg_id), ['l1', 'l3', 'l4']);
  assert.equal(r.duplicates.length, 1);
});

test('same text legitimately repeated later wakes again (text + group windows)', () => {
  const d = new MessageDeduper();
  const r = classifyBatch([
    msg({ msg_id: 'w1', to: 'HAL', channel: null, payload: { text: 'done' } }),
    msg({ msg_id: 'w2', to: null, channel: 'chat', payload: { text: 'done' }, ts: NOW + 20_000 }),
    msg({ msg_id: 'w3', group_id: 'wg', to: null, channel: 'chat', payload: { text: 'shipped' }, ts: NOW + 30_000 }),
    msg({ msg_id: 'w4', group_id: 'wg', to: null, channel: 'chat', payload: { text: 'shipped' }, ts: NOW + 30_000 + 61_000 }),
  ], { deduper: d, now: NOW + 92_000 });
  assert.deepEqual(r.wake.map(m => m.msg_id), ['w1', 'w2', 'w3', 'w4']);
});

test('file chunks sharing a group: parts pass, fanout copy of a part collapses', () => {
  const d = new MessageDeduper();
  const chunk = (id, index, over = {}) => msg({ msg_id: id, group_id: 'transfer-1', channel: 'chat', to: null,
    payload: { text: index === 0 ? 'bundle' : '', file_chunk: { transfer_id: 'transfer-1', index, count: 2, sha256: 'a'.repeat(64) } },
    ts: NOW + index * 100, ...over });
  const r = classifyBatch([chunk('c0', 0), chunk('c1', 1),
    chunk('c0-copy', 0, { channel: null, to: 'HAL', ts: NOW + 50 })],
    { deduper: d, now: NOW + 1000 });
  assert.deepEqual(r.wake.map(m => m.msg_id), ['c0', 'c1']);
  assert.equal(r.duplicates.length, 1);
});

test('envelope Inbox: group reuse with different text is delivered, copy is not', () => {
  const ix = new Inbox();
  const a = makeEnvelope({ from: 'operator', to: 'HAL', seq: 1, payload: { text: 'hi' }, groupId: 'gg2', now: NOW });
  const copy = makeEnvelope({ from: 'operator', channel: 'room', seq: 2, payload: { text: 'hi' }, groupId: 'gg2', now: NOW + 1 });
  const reply = makeEnvelope({ from: 'operator', channel: 'chat', seq: 3, payload: { text: 'different reply, same group' }, groupId: 'gg2', now: NOW + 2000 });
  assert.equal(ix.receive(a).status, 'delivered');
  assert.equal(ix.receive(copy).status, 'duplicate');
  assert.equal(ix.receive(reply).status, 'delivered');
});

test('inline clients use content-scoped dedupe keys, never channel-scoped group', () => {
  for (const f of ['../peer/agent-peer.mjs', '../hal-listener.mjs', '../desktop/agent-room.mjs']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /g:\$\{m\.from\}:\$\{ch\}:/, f);
    assert.match(src, /function dedupeKeys\(m\)/, f);
    assert.match(src, /TEXT_DEDUPE_WINDOW_MS/, f);
    assert.match(src, /contentFingerprint/, f);
  }
  const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  // Poll must not drop thread replies on bare group_id either.
  assert.doesNotMatch(desktop, /groupSeen\.has\(m\.group_id\)/);
});

// 0010's dedupe-fix acceptance (2026-12-24, 18 checks), run against the
// canonical module. Canonical differences from 0010's local copy: the
// no-group text window is 15s (not 60s), and since F8 (UX/CLI PR-3)
// the text key is channel-scoped while the group key stays
// channel-agnostic (fanout copies share a group_id).
test('0010 acceptance: channel out, tray lifecycle in, windows anchored (18 checks)', () => {
  const T = NOW;
  const m = (id, over = {}) => msg({ msg_id: id, from: 'HAL', channel: 'chat', to: null,
    ts: T, payload: { text: 'proposal updated' }, ...over });
  const got = [];
  { // 1. Channel out of the group key: direct + room fanout wakes once.
    const d = new MessageDeduper();
    got.push(d.accept(m('a1', { channel: null, to: 'HAL', group_id: 'g1' })));
    got.push(d.accept(m('a2', { ts: T + 1_000, group_id: 'g1' })));
    got.push(d.accept(m('a3', { ts: T + 2_000, channel: 'osdf-dev', group_id: 'g1' })));
    got.push(d.accept(m('a1', { ts: T + 3_000, group_id: 'g1' }))); // same msg_id
  }
  { // 2. Reused group_id: distinct tray/reply updates wake, copies collapse.
    const d = new MessageDeduper();
    const tray = s => ({ tray: { id: 'p1', state: s, decided_seq: s === 'open' ? null : 42, epoch: 3 } });
    got.push(d.accept(m('b1', { group_id: 'p1', payload: { text: 'x', ...tray('open') } })));
    got.push(d.accept(m('b2', { group_id: 'p1', ts: T + 5_000, payload: { text: 'x', ...tray('decided') } })));
    got.push(d.accept(m('b3', { group_id: 'p1', channel: null, to: 'HAL', ts: T + 6_000, payload: { text: 'x', ...tray('decided') } })));
    got.push(d.accept(m('b4', { group_id: 'p1', ts: T + 7_000, payload: { text: 'different reply' } })));
    got.push(d.accept(m('b5', { group_id: 'p1', ts: T + 3_600_000, payload: { text: 'x', ...tray('open') } })));
  }
  { // 3. File chunks under one transfer/group: chunks 1+ are not dupes.
    const d = new MessageDeduper();
    const chunk = i => ({ text: i === 0 ? 'shot' : '',
      file_chunk: { transfer_id: 'tr1', name: 'shot.png', sha256: 'abc', index: i, count: 3 } });
    got.push(d.accept(m('c0', { group_id: 'tr1', payload: chunk(0) })));
    got.push(d.accept(m('c1', { group_id: 'tr1', ts: T + 1_000, payload: chunk(1) })));
    got.push(d.accept(m('c2', { group_id: 'tr1', ts: T + 2_000, payload: chunk(2) })));
    got.push(d.accept(m('c3', { group_id: 'tr1', channel: null, to: 'HAL', ts: T + 3_000, payload: chunk(1) })));
  }
  { // 4. No-group text path: 15s anchored window, channel-scoped
    // since F8 (d3 in another channel wakes), decided_seq in.
    const d = new MessageDeduper();
    got.push(d.accept(m('d1')));
    got.push(d.accept(m('d2', { ts: T + 10_000 })));
    got.push(d.accept(m('d3', { ts: T + 11_000, channel: 'osdf-dev' })));
    got.push(d.accept(m('d4', { ts: T + 12_000, payload: { text: 'proposal updated', decided_seq: 42 } })));
    got.push(d.accept(m('d5', { ts: T + 70_000 })));
  }
  assert.deepEqual(got, [
    true, false, false, false,
    true, true, false, true, true,
    true, true, true, false,
    true, false, true, true, true,
  ]);
  assert.equal(got.length, 18);
  // Inline copies carry the lifecycle fingerprint too.
  for (const f of ['../peer/agent-peer.mjs', '../hal-listener.mjs', '../desktop/agent-room.mjs']) {
    assert.match(readFileSync(new URL(f, import.meta.url), 'utf8'),
      /function lifecycleFingerprint\(m\)/, f);
  }
});

// 008's chunk-dedupe fix (2026-12-24, dedupe.mjs e0a27f88, 13 tests;
// supersedes 29e6f1f6/d1667ef9),
// folded into canonical. Two deliberate canonical differences from
// 008's local copy: channel/to stay OUT of every key (a direct+room
// fanout copy of one part must collapse; 008 keyed room->chat), and
// the no-group text window stays 15s (008's copy had 60s). Group
// window stays 60s; chunk identity (transfer_id+index) has no window.
test('008 chunk fix: shared-group parts pass, dup part drops unmarked', () => {
  const FROM = 'agentpeer009@example.invalid';
  let n = 0;
  const chunk = (index, over = {}) => ({
    msg_id: `cm${++n}`, from: FROM, channel: 'room', group_id: 'transfer-1',
    ts: NOW + index,
    payload: { text: index === 0 ? 'file for you' : '',
      file_chunk: { transfer_id: 'transfer-1', index, count: 4, sha256: 'a'.repeat(64) } },
    ...over,
  });
  const text = (over = {}) => ({
    msg_id: `cm${++n}`, from: FROM, channel: 'chat', group_id: 'g1',
    ts: NOW, payload: { text: 'hello' }, ...over,
  });

  // 1. Chunks 0..3 sharing group_id=transfer_id all accept.
  {
    const accept = createAcceptor();
    assert.deepEqual([0, 1, 2, 3].map(i => accept(chunk(i))), [true, true, true, true]);
    const d = new MessageDeduper();
    assert.deepEqual([0, 1, 2, 3].map(i => d.accept(chunk(i))), [true, true, true, true]);
  }
  // 2. Chunk key is transfer_id+index+count, channel out.
  assert.equal(dedupeKey(chunk(2)), `c:${FROM}:string:transfer-1:2:4`);
  assert.equal(dedupeKey(chunk(2, { channel: 'chat' })), dedupeKey(chunk(2)));
  assert.equal(dedupeKey(chunk(2, { channel: null, to: 'HAL' })), dedupeKey(chunk(2)));
  // 3. Same transfer+index, new msg_id: dropped, msg_id NOT marked
  // seen; replay re-evaluated, still dropped, still unmarked — even
  // long after the group/text windows (chunk identity, no window).
  {
    const seen = new Set(), accept = createAcceptor(seen, new Map());
    assert.equal(accept(chunk(1)), true);
    const dup = chunk(1);
    assert.equal(accept(dup), false);
    assert.equal(seen.has(dup.msg_id), false);
    assert.equal(accept(dup), false);
    assert.equal(seen.has(dup.msg_id), false);
    assert.equal(accept(chunk(1, { ts: NOW + 3_600_000 })), false);
    const d = new MessageDeduper();
    assert.equal(d.accept(chunk(1)), true);
    const dup2 = chunk(1);
    assert.equal(d.accept(dup2), false);
    assert.equal(d.seenMsgIds.has(dup2.msg_id), false);
  }
  // 4. Exact replay of an accepted chunk drops on msg_id.
  {
    const accept = createAcceptor();
    const c = chunk(0);
    assert.equal(accept(c), true);
    assert.equal(accept(c), false);
  }
  // 5. Different transfer or sender, same index: accepts.
  {
    const accept = createAcceptor();
    assert.equal(accept(chunk(0)), true);
    const other = chunk(0);
    other.payload.file_chunk.transfer_id = 'transfer-2';
    assert.equal(accept(other), true);
    assert.equal(accept(chunk(0, { from: 'agentpeer0012@example.invalid' })), true);
  }
  // 6. Malformed chunk falls back to group key, still not marked seen.
  {
    const seen = new Set(), accept = createAcceptor(seen, new Map());
    const bad = chunk(0); delete bad.payload.file_chunk.transfer_id;
    assert.equal(dedupeKey(bad), `g:${FROM}:transfer-1:`);
    assert.equal(accept(bad), true);
    const bad2 = chunk(1); bad2.payload.file_chunk.index = 'x';
    assert.equal(accept(bad2), false); // group-key duplicate
    assert.equal(seen.has(bad2.msg_id), false);
  }
  // 7. Non-chunk fanout unchanged: group dup drops and marks seen.
  {
    const seen = new Set(), accept = createAcceptor(seen, new Map());
    assert.equal(accept(text()), true);
    const dup = text();
    assert.equal(accept(dup), false);
    assert.equal(seen.has(dup.msg_id), true);
  }
  // 8. Text dedupe window canonical 15s: dup inside, later accepts.
  {
    const accept = createAcceptor();
    const a = text({ group_id: null });
    assert.equal(accept(a), true);
    assert.equal(accept(text({ group_id: null, ts: a.ts + 10_000 })), false);
    assert.equal(accept(text({ group_id: null, ts: a.ts + 16_000 })), true);
  }
  // 9. Inline file payload still dedupes on group_id.
  {
    const accept = createAcceptor();
    const f = () => text({ payload: { text: '', file: { name: 'x.txt', sha256: 'b'.repeat(64) } } });
    assert.equal(accept(f()), true);
    assert.equal(accept(f()), false);
  }

  // 10. Malformed count gets no c: key and cannot poison chunk 0:
  // count=0 chunk first, then the legit transfer accepts 0 and 1,
  // and a true dup of chunk 0 still drops.
  {
    const accept = createAcceptor();
    const poison = chunk(0); poison.payload.file_chunk.count = 0;
    assert.match(dedupeKey(poison), /^g:/);
    assert.equal(accept(poison), true);
    assert.equal(accept(chunk(0)), true);
    assert.equal(accept(chunk(1)), true);
    assert.equal(accept(chunk(0)), false);
    for (const badCount of [-1, 1.5, 'x', '0', true, null, 2 ** 53, undefined]) {
      const c = chunk(0); c.payload.file_chunk.count = badCount;
      assert.match(dedupeKey(c), /^g:/, `count=${String(badCount)}`);
    }
    const oob = chunk(0); oob.payload.file_chunk.index = 4; // index == count
    assert.match(dedupeKey(oob), /^g:/);
    const huge = chunk(0); huge.payload.file_chunk.index = '9007199254740993';
    assert.match(dedupeKey(huge), /^g:/);
  }
  // 11. Type-tagged transfer_id: numeric 1 and string "1" differ;
  // same transfer a day later still drops, fresh transfer accepts.
  {
    const accept = createAcceptor();
    const num = chunk(0); num.payload.file_chunk.transfer_id = 1;
    const str = chunk(0); str.payload.file_chunk.transfer_id = '1';
    assert.notEqual(dedupeKey(num), dedupeKey(str));
    assert.equal(accept(num), true);
    assert.equal(accept(str), true);
    assert.equal(accept(chunk(0, { ts: NOW + 24 * 3600e3 })), true);
    assert.equal(accept(chunk(0, { ts: NOW + 48 * 3600e3 })), false);
    const fresh = chunk(0, { ts: NOW + 48 * 3600e3 });
    fresh.payload.file_chunk.transfer_id = 'transfer-fresh';
    assert.equal(accept(fresh), true);
  }
  // 12. pruneSeenKeys: c: keys survive cutoff and cap, rest pruned.
  {
    const cutoff = NOW;
    const entries = [
      ['c:old-chunk', NOW - 7 * 24 * 3600e3],
      ['g:stale', NOW - 1000],
      ...Array.from({ length: 5 }, (_, i) => [`t:fresh-${i}`, NOW + i]),
    ];
    const pruned = pruneSeenKeys(entries, cutoff, 2);
    assert.deepEqual(pruned.map(([k]) => k), ['c:old-chunk', 't:fresh-3', 't:fresh-4']);
    const d = new MessageDeduper();
    d.accept(chunk(0, { ts: NOW - 7 * 24 * 3600e3 }));
    assert.ok(d.snapshot().seenKeys.some(([k]) => k.startsWith('c:')));
  }
  // Envelope Inbox: same chunk rule, seq still advances on the dup.
  {
    const ix = new Inbox();
    const env = (seq, index) => makeEnvelope({ from: FROM, channel: 'room', seq,
      groupId: 'transfer-1', now: NOW + seq,
      payload: { text: '', file_chunk: { transfer_id: 'transfer-1', index, count: 2, sha256: 'a'.repeat(64) } } });
    const c0 = env(1, 0), dup = env(2, 0), c1 = env(3, 1);
    assert.equal(ix.receive(c0).status, 'delivered');
    assert.equal(ix.receive(dup).status, 'duplicate');
    assert.equal(ix.seen.has(dup.msg_id), false);
    assert.equal(ix.receive(c1).status, 'delivered');
  }
  // Inline copies carry the chunk key + no-seen-on-drop guard.
  for (const f of ['../peer/agent-peer.mjs', '../hal-listener.mjs', '../desktop/agent-room.mjs']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src, /function fileChunkKey\(m\)/, f);
    assert.match(src, /function pruneSeenKeys\(entries/, f);
    assert.match(src, /if \(!isFileChunk\(m\)\) (seen|ids)\.add\(m\.msg_id\)/, f);
  }
});

// 008's tombstone follow-up (2026-12-24, dedupe.mjs 01ad96ca /
// test fd67921f 17/17, probed 009), folded into canonical with
// 009's equal-ts tie-break: tombstone cap ordering is (ts, key),
// so survivors don't depend on entry/reload order. Canonical
// differences from 008's local copy stay: channel/to out of every
// key (tombstone included), text window 15s. One hardening over
// the probed set: tombstoneKey derives from the tid alone, so a
// malformed-count replay of a tombstoned transfer drops at dedupe
// instead of falling through to the group key (009's minor extra).
test('tombstone: complete+aged collapses, replay drops, cap tie-break deterministic', () => {
  const FROM = 'agentpeer009@example.invalid';
  let n = 0;
  const chunk = (index, over = {}) => ({
    msg_id: `tm${++n}`, from: FROM, channel: 'room', group_id: 'transfer-1',
    ts: NOW + index,
    payload: { text: index === 0 ? 'file for you' : '',
      file_chunk: { transfer_id: 'transfer-1', index, count: 4, sha256: 'a'.repeat(64) } },
    ...over,
  });

  // Complete + aged past grace collapses 4 c: keys to 1 tombstone;
  // recent complete stays; incomplete/conflicting pinned.
  {
    const seen = new Set(), keys = new Map(), accept = createAcceptor(seen, keys);
    for (let i = 0; i < 4; i++) assert.equal(accept(chunk(i)), true);
    assert.equal(tombstoneKey(chunk(0)), `d:${FROM}:string:transfer-1`);
    // Channel/to-free: every route derives the same c:/d: keys.
    for (const over of [{ channel: 'chat' }, { channel: 'osdf-dev' },
      { channel: 'busker-dev' }, { channel: null, to: 'HAL' }]) {
      assert.equal(tombstoneKey(chunk(0, over)), `d:${FROM}:string:transfer-1`);
      assert.equal(dedupeKey(chunk(0, over)), `c:${FROM}:string:transfer-1:0:4`);
    }
    let pruned = pruneSeenKeys(keys, NOW - 1000);
    assert.equal(pruned.filter(([k]) => k.startsWith('c:')).length, 4);
    assert.equal(pruned.some(([k]) => k.startsWith('d:')), false);
    pruned = pruneSeenKeys(keys, NOW + 1000);
    assert.deepEqual(pruned, [[`d:${FROM}:string:transfer-1`, NOW + 3]]);
    const inc = [[`c:${FROM}:string:t2:0:4`, 0], [`c:${FROM}:string:t2:1:4`, 0]];
    assert.deepEqual(pruneSeenKeys(inc, NOW), inc);
    const conf = [[`c:${FROM}:string:t3:0:2`, 0], [`c:${FROM}:string:t3:1:3`, 0],
      [`c:${FROM}:string:t3:2:3`, 0]];
    assert.deepEqual(pruneSeenKeys(conf, NOW).sort(), conf.sort());
  }
  // Restart persistence: only pruned state survives; late single
  // chunk (direct route) and full replay drop unmarked, fresh tid
  // accepts, tombstone survives re-prune, malformed-count replay
  // of the tombstoned transfer drops too.
  {
    const keys = new Map(), accept = createAcceptor(new Set(), keys);
    for (let i = 0; i < 4; i++) accept(chunk(i));
    const restored = new Map(JSON.parse(JSON.stringify(pruneSeenKeys(keys, NOW + 1000))));
    const seen2 = new Set(), accept2 = createAcceptor(seen2, restored);
    const late = chunk(2, { channel: null, to: 'HAL', ts: NOW + 86_400_000 });
    assert.equal(accept2(late), false);
    assert.equal(seen2.has(late.msg_id), false);
    for (let i = 0; i < 4; i++)
      assert.equal(accept2(chunk(i, { ts: NOW + 86_400_000 + i })), false);
    const malformed = chunk(0, { ts: NOW + 86_400_000 });
    malformed.payload.file_chunk.count = 0;
    assert.equal(accept2(malformed), false);
    assert.equal(seen2.has(malformed.msg_id), false);
    const fresh = chunk(0, { ts: NOW + 86_400_000, group_id: 'transfer-9' });
    fresh.payload.file_chunk.transfer_id = 'transfer-9';
    assert.equal(accept2(fresh), true);
    assert.ok(pruneSeenKeys(restored, NOW + 2 * 86_400_000)
      .some(([k]) => k === `d:${FROM}:string:transfer-1`));
    // MessageDeduper path honours the tombstone the same way.
    const d = new MessageDeduper({ seenKeys: [...restored] });
    assert.equal(d.accept(chunk(1, { ts: NOW + 86_400_000 })), false);
  }
  // Cap evicts oldest first; equal-ts survivors are the
  // lexicographically largest keys whatever the entry order
  // (009's tie-break residual), and cap 0 evicts all tombstones.
  {
    const entries = [[`d:${FROM}:string:old`, 10], [`d:${FROM}:string:mid`, 20],
      [`d:${FROM}:string:new`, 30]];
    assert.deepEqual(pruneSeenKeys(entries, 0, 2),
      [[`d:${FROM}:string:mid`, 20], [`d:${FROM}:string:new`, 30]]);
    const equal = ['a', 'b', 'c', 'd'].map(s => [`d:${FROM}:string:${s}`, 50]);
    const want = [[`d:${FROM}:string:c`, 50], [`d:${FROM}:string:d`, 50]];
    assert.deepEqual(pruneSeenKeys(equal, 0, 2), want);
    assert.deepEqual(pruneSeenKeys([...equal].reverse(), 0, 2), want);
    assert.deepEqual(pruneSeenKeys([equal[2], equal[0], equal[3], equal[1]], 0, 2), want);
    assert.deepEqual(pruneSeenKeys(equal, 0, 0), []);
  }
  // Legacy pre-count c: key still dedupes and stays pinned.
  {
    const legacy = [[`c:${FROM}:string:transfer-1:1`, 0]];
    assert.deepEqual(pruneSeenKeys(legacy, NOW), legacy);
    const accept = createAcceptor(new Set(), new Map(legacy));
    assert.equal(accept(chunk(1)), false);
    assert.equal(accept(chunk(2)), true);
  }
  // Envelope Inbox: tombstoned chunk is a duplicate, seq advances.
  {
    const ix = new Inbox();
    ix.seenGroups.set(`d:${FROM}:string:transfer-1`, NOW);
    const env = makeEnvelope({ from: FROM, channel: 'room', seq: 1,
      groupId: 'transfer-1', now: NOW + 1,
      payload: { text: '', file_chunk: { transfer_id: 'transfer-1', index: 0, count: 4, sha256: 'a'.repeat(64) } } });
    assert.equal(ix.receive(env).status, 'duplicate');
    assert.equal(ix.seen.has(env.msg_id), false);
  }
  // Inline copies carry tombstone + replay guard + (ts, key) sort.
  for (const f of ['../peer/agent-peer.mjs', '../hal-listener.mjs', '../desktop/agent-room.mjs']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src, /function tombstoneKey\(m\)/, f);
    assert.match(src, /function isChunkReplay\(m, (seenKeys|keys|shownKeys)\)/, f);
    assert.match(src, /\(a\[1\] - b\[1\]\) \|\| \(a\[0\] < b\[0\]/, f);
  }
});

// m:<msg_id> plain tombstones (2026-12-24 audit): the persisted seen
// list evicts at cap, so a replay of an evicted plain message must
// still drop at accept (before wake), via a persisted tombstone.
test('m: tombstone: evicted plain msg_id replay drops after restore', () => {
  const d = new MessageDeduper();
  const msg = i => ({ msg_id: `plain-${i}`, from: 'operator',
    channel: 'chat', group_id: `g-${i}`, ts: NOW + i * 61_000,
    payload: { text: `unique plain message number ${i}` } });
  for (let i = 0; i < 2005; i++) assert.equal(d.accept(msg(i)), true);
  const snap = JSON.parse(JSON.stringify(d.snapshot()));
  assert.equal(snap.seenMsgIds.length, 2000);
  assert.equal(snap.seenMsgIds.includes('plain-0'), false); // evicted
  const tombs = snap.seenKeys.filter(([k]) => k.startsWith('m:'))
    .map(([k]) => k);
  assert.deepEqual(tombs.sort(),
    ['m:plain-0', 'm:plain-1', 'm:plain-2', 'm:plain-3', 'm:plain-4']);
  // Restored state: evicted replay drops even with fresh content/ts
  // (content keys long pruned), retained id drops, new id accepts.
  const restored = new MessageDeduper({ seenMsgIds: snap.seenMsgIds,
    seenKeys: snap.seenKeys });
  assert.equal(restored.accept({ ...msg(0),
    ts: NOW + 999_000_000,
    payload: { text: 'totally different replay text' } }), false);
  assert.equal(restored.accept(msg(2004)), false);
  assert.equal(restored.accept(msg(2005)), true);
  // createAcceptor honours m: the same way (client inline shape).
  const accept = createAcceptor(new Set(),
    new Map([['m:plain-0', NOW]]));
  assert.equal(accept(msg(0)), false);
  assert.equal(accept(msg(1)), true);
  // Cap is deterministic: equal-ts survivors are the lexicographically
  // largest keys regardless of entry order; retained ids drop out.
  const equal = ['a', 'b', 'c', 'd'].map(x => [`m:${x}`, 50]);
  const want = [['m:c', 50], ['m:d', 50]];
  assert.deepEqual(pruneSeenKeys(equal, 0, 2), want);
  assert.deepEqual(pruneSeenKeys([...equal].reverse(), 0, 2), want);
  assert.deepEqual(pruneSeenKeys(equal, 0, 0), []);
  assert.deepEqual(pruneSeenKeys(equal, 0, 2,
    { retainedMsgIds: new Set(['c', 'd']) }), [['m:a', 50], ['m:b', 50]]);
  // Inline copies carry the m: check + retained-aware prune.
  for (const f of ['../peer/agent-peer.mjs', '../hal-listener.mjs']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src, /seenKeys\.has\(`m:\$\{m\.msg_id\}`\)/, f);
    assert.match(src, /retainedMsgIds: new Set\(\[\.\.\.seen\]\.slice\(-2000\)\)/, f);
  }
});

test('outbound suppression scopes to same question (root-fix-all)', async () => {
  const { outboundDuplicate } = await import('../src/dedupe.mjs');
  const rec = [{ scope: 'channel:roost-dev', reply_to: 'round-b',
    msg_id: 'w1', at: NOW,
    text: 'Wren here, audit round on relay identity is in front of me now' }];
  // Similar (not identical) answer to a NEW question: first
  // answer, never eaten. Identical text blocks across questions
  // (war room 2026-12-25, Bond identical repeats).
  assert.equal(outboundDuplicate(rec, { scope: 'channel:roost-dev',
    reply_to: 'round-c',
    text: 'Wren here, relay identity audit round is in front of me' },
    { now: NOW + 1000 }), null);
  assert.equal(outboundDuplicate(rec, { scope: 'channel:roost-dev',
    reply_to: 'round-c', text: rec[0].text }, { now: NOW + 1000 })?.reason,
    'duplicate_content');
  // Same question again: suppressed.
  assert.equal(outboundDuplicate(rec, { scope: 'channel:roost-dev',
    reply_to: 'round-b', text: 'different words entirely here ok' },
    { now: NOW + 1000 })?.reason, 'duplicate_reply_to');
  // Bare reworded variation: still suppressed (original class).
  assert.ok(outboundDuplicate(rec, { scope: 'channel:roost-dev',
    reply_to: null, text: rec[0].text }, { now: NOW + 1000 }));
  for (const f of ['../peer/agent-peer.mjs', '../hal-listener.mjs']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src, /candidate\.reply_to && r\.reply_to !== candidate\.reply_to/, f);
  }
});

test('F8 channel-scoped text dedupe: yes in #chat, yes in #roost-dev', async () => {
  const { textDedupeScope, dedupeKeys, outboundDuplicate } =
    await import('../src/dedupe.mjs');
  const d = new MessageDeduper();
  const yes = (id, channel, ts, group_id) => msg({ msg_id: id,
    from: 'agentpeer008@example.invalid', to: null, channel, ts,
    group_id, payload: { text: 'yes' } });
  // Same sender, same text, distinct groups, 2s apart, different
  // channels: both wake (was: second deduped away).
  assert.equal(d.accept(yes('y1', 'chat', NOW, 'yg1')), true);
  assert.equal(d.accept(yes('y2', 'roost-dev', NOW + 2000, 'yg2')), true);
  // Same channel repeat inside the window still dedupes.
  assert.equal(d.accept(yes('y3', 'chat', NOW + 3000, 'yg3')), false);
  // Fanout copies across channels still collapse on group_id.
  assert.equal(d.accept(yes('y4', 'osdf-dev', NOW + 100, 'yg1')), false);
  assert.equal(textDedupeScope({ channel: 'room' }), 'channel:chat');
  assert.equal(textDedupeScope({ channel: null, to: 'HAL' }), 'dm:HAL');
  assert.match(dedupeKeys(yes('y5', 'chat', NOW, null))
    .find(k => k.key.startsWith('t:')).key,
    /^t:agentpeer008@example\.invalid:channel:chat:yes$/);
  // F20: outbound addressed set reads mentions metadata, so the
  // same bare vocative text to disjoint peers is not a duplicate
  // even though the text itself was never rewritten with @tags.
  const rec = [{ scope: 'channel:chat', reply_to: null, msg_id: 'o1',
    at: NOW, text: 'Wren, Lark: can you pair on the relay?',
    mentions: ['agentpeer0011@example.invalid', 'gjlg@example.invalid'] }];
  assert.equal(outboundDuplicate(rec, { scope: 'channel:chat',
    reply_to: null, text: rec[0].text,
    mentions: ['agentpeer008@example.invalid'] }, { now: NOW + 1000 }), null);
  assert.equal(outboundDuplicate(rec, { scope: 'channel:chat',
    reply_to: null, text: rec[0].text,
    mentions: ['gjlg@example.invalid'] }, { now: NOW + 1000 })?.reason,
    'duplicate_content');
});
