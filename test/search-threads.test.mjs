import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildThreads, searchMessages } from '../src/search-threads.mjs';

const m = (msg_id, extra = {}) => ({ msg_id, ts: 0, text: '', ...extra });
const ids = rows => rows.map(r => r.msg_id);

test('threads: reply chain groups, ordered by ts then msg_id, counts/activity', () => {
  const rows = [
    m('c', { ts: 30, reply_to: 'b', from: 'HAL', channel: 'chat' }),
    m('a', { ts: 10, from: 'operator', channel: 'chat', group_id: 'g1' }),
    m('b', { ts: 20, reply_to: 'a', from: 'HAL', channel: 'chat' }),
    m('z', { ts: 5, from: 'operator', channel: 'osdf-dev' }),
  ];
  const t = buildThreads(rows);
  assert.equal(t.length, 2);
  // Most recently active thread first.
  assert.equal(t[0].thread_id, 'a');
  assert.deepEqual(ids(t[0].messages), ['a', 'b', 'c']);
  assert.deepEqual(ids(t[0].replies), ['b', 'c']);
  assert.equal(t[0].root.msg_id, 'a');
  assert.equal(t[0].count, 3);
  assert.equal(t[0].replyCount, 2);
  assert.equal(t[0].firstActivity, 10);
  assert.equal(t[0].lastActivity, 30);
  assert.deepEqual(t[0].participants, ['HAL', 'operator']);
  assert.deepEqual(t[0].channels, ['chat']);
  assert.equal(t[0].group_id, 'g1');
  assert.equal(t[0].orphan, false);
  assert.equal(t[1].thread_id, 'z');
});

test('threads: same-ts ties break on msg_id deterministically', () => {
  const t = buildThreads([
    m('b', { ts: 1, reply_to: 'a' }), m('a', { ts: 1 }), m('c', { ts: 1, reply_to: 'a' }),
  ]);
  assert.deepEqual(ids(t[0].messages), ['a', 'b', 'c']);
});

test('threads: group_id fallback groups unlinked messages', () => {
  const t = buildThreads([
    m('b', { ts: 2, group_id: 'g' }), m('a', { ts: 1, group_id: 'g' }),
    m('solo', { ts: 3, group_id: 'other' }),
  ]);
  assert.equal(t.length, 2);
  const g = t.find(x => x.group_id === 'g');
  assert.equal(g.thread_id, 'a');
  assert.deepEqual(ids(g.messages), ['a', 'b']);
});

test('threads: orphan reply is surfaced as its own root, children attached', () => {
  const t = buildThreads([
    m('kid', { ts: 2, reply_to: 'ghost' }),
    m('grandkid', { ts: 3, reply_to: 'kid' }),
  ]);
  assert.equal(t.length, 1);
  assert.equal(t[0].thread_id, 'kid');
  assert.equal(t[0].orphan, true);
  assert.deepEqual(ids(t[0].messages), ['kid', 'grandkid']);
});

test('threads: duplicate msg_id deduped (first wins), self-reply ignored', () => {
  const t = buildThreads([
    m('a', { ts: 1, text: 'first' }), m('a', { ts: 2, text: 'copy' }),
    m('b', { ts: 3, reply_to: 'b' }),
  ]);
  assert.equal(t.length, 2);
  assert.equal(t.find(x => x.thread_id === 'a').root.text, 'first');
  assert.equal(t.find(x => x.thread_id === 'a').count, 1);
});

test('threads: reply cycle broken at earliest member, no hang, all kept', () => {
  const t = buildThreads([
    m('b', { ts: 2, reply_to: 'a' }),
    m('a', { ts: 1, reply_to: 'b' }),
    m('c', { ts: 3, reply_to: 'b' }),
  ]);
  assert.equal(t.length, 1);
  assert.equal(t[0].thread_id, 'a');
  assert.equal(t[0].cycleBroken, true);
  assert.deepEqual(ids(t[0].messages), ['a', 'b', 'c']);
});

test('threads: malformed rows skipped, hostile getters and proto ids safe', () => {
  const hostile = {};
  Object.defineProperty(hostile, 'msg_id', { get() { throw new Error('boom'); } });
  const t = buildThreads([
    null, 42, 'x', {}, { msg_id: '' }, hostile,
    m('__proto__', { ts: 1 }), m('constructor', { ts: 2, reply_to: '__proto__' }),
  ]);
  assert.equal(t.length, 1);
  assert.equal(t[0].thread_id, '__proto__');
  assert.equal(t[0].count, 2);
  assert.equal({}.polluted, undefined);
  assert.deepEqual(buildThreads(null), []);
  assert.deepEqual(buildThreads('nope'), []);
});

test('threads: received_at / payload.text shapes accepted', () => {
  const t = buildThreads([
    { msg_id: 'a', received_at: '2026-12-24T00:00:00Z', payload: { text: 'hi' } },
    { msg_id: 'b', received_at: Date.parse('2026-12-24T00:00:01Z'), reply_to: 'a' },
  ]);
  assert.equal(t.length, 1);
  assert.deepEqual(ids(t[0].messages), ['a', 'b']);
  assert.ok(t[0].lastActivity > t[0].firstActivity);
});

test('search: token AND, case-insensitive, across text/from/channel', () => {
  const rows = [
    m('1', { ts: 1, text: 'Relay is DOWN again', from: 'HAL', channel: 'chat' }),
    m('2', { ts: 2, text: 'relay is fine', from: 'operator', channel: 'chat' }),
    m('3', { ts: 3, text: 'down the hatch', from: 'operator', channel: 'osdf-dev' }),
  ];
  assert.deepEqual(searchMessages(rows, 'relay down').map(r => r.msg_id), ['1']);
  assert.deepEqual(searchMessages(rows, 'HAL relay').map(r => r.msg_id), ['1']);
  assert.deepEqual(searchMessages(rows, '#osdf-dev hatch').map(r => r.msg_id), ['3']);
});

test('search: empty/garbage query returns empty, not everything', () => {
  const rows = [m('1', { text: 'hello' })];
  for (const q of ['', '   ', '!!!', '*** ---', null, undefined, 42, {}])
    assert.deepEqual(searchMessages(rows, q), []);
  assert.deepEqual(searchMessages(null, 'hello'), []);
});

test('search: ranking phrase > token hits > recency, msg_id tiebreak', () => {
  const rows = [
    m('recent', { ts: 99, text: 'alpha somewhere beta' }),
    m('hits', { ts: 1, text: 'alpha x alpha x alpha y beta x beta' }),
    m('phrase', { ts: 1, text: 'the alpha beta gamma' }),
    m('tie-b', { ts: 50, text: 'alpha beta' }),
    m('tie-a', { ts: 50, text: 'alpha beta' }),
  ];
  // phrase rows first (tie-a/tie-b have more hits than phrase? no: equal
  // phrase flag, hits: tie 2+... 'alpha beta' = 2 hits, phrase = 2 hits,
  // so recency puts ties first), then hits, then recent.
  const out = searchMessages(rows, 'alpha beta').map(r => r.msg_id);
  assert.deepEqual(out, ['tie-a', 'tie-b', 'phrase', 'hits', 'recent']);
});

test('search: channel/from/mentionsMe filters', () => {
  const rows = [
    m('1', { ts: 1, text: 'deploy now @HAL', from: 'operator', channel: 'chat' }),
    m('2', { ts: 2, text: 'deploy now', from: 'HAL', channel: 'chat', mentions: ['operator'] }),
    m('3', { ts: 3, text: 'deploy now', from: 'operator', channel: 'busker-dev' }),
    m('4', { ts: 4, text: 'deploy @everyone', from: 'peer', channel: 'chat' }),
  ];
  assert.deepEqual(searchMessages(rows, 'deploy', { channel: '#chat' })
    .map(r => r.msg_id).sort(), ['1', '2', '4']);
  assert.deepEqual(searchMessages(rows, 'deploy', { from: 'hal' }).map(r => r.msg_id), ['2']);
  assert.deepEqual(searchMessages(rows, 'deploy', { mentionsMe: 'HAL' })
    .map(r => r.msg_id).sort(), ['1', '4']); // own message excluded, @everyone counts
  assert.deepEqual(searchMessages(rows, 'deploy', { mentionsMe: true, me: 'operator' })
    .map(r => r.msg_id).sort(), ['2', '4']);
  assert.deepEqual(searchMessages(rows, 'deploy', { mentionsMe: true }), []); // fail closed
});

test('search: snippet around first hit, bounded length', () => {
  const long = 'x'.repeat(500) + ' needle here ' + 'y'.repeat(500);
  const [r] = searchMessages([m('1', { text: long })], 'needle', { snippetLength: 60 });
  assert.ok(r.snippet.length <= 60, `snippet ${r.snippet.length} <= 60`);
  assert.ok(r.snippet.includes('needle'));
  const [short] = searchMessages([m('2', { text: 'a  needle\n b' })], 'needle');
  assert.equal(short.snippet, 'a needle b');
});

test('search: malformed/hostile rows skipped, duplicates deduped, limit honoured', () => {
  const hostile = { msg_id: 'h' };
  Object.defineProperty(hostile, 'text', { get() { throw new Error('boom'); } });
  const rows = [null, 7, {}, hostile,
    m('a', { ts: 1, text: 'ping' }), m('a', { ts: 9, text: 'ping ping' }),
    m('b', { ts: 2, text: 'ping' }), m('c', { ts: 3, text: 'ping' })];
  const out = searchMessages(rows, 'ping', { limit: 2 });
  assert.equal(out.length, 2);
  assert.deepEqual(out.map(r => r.msg_id), ['c', 'b']); // recency, dup 'a' once
  assert.deepEqual(searchMessages(rows, '__proto__'), []);
});

test('search: payload.text rows searchable', () => {
  const rows = [{ msg_id: 'a', ts: 1, from: 'HAL', payload: { text: 'wake line' } }];
  assert.equal(searchMessages(rows, 'wake')[0].msg_id, 'a');
});
