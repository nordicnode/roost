import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  advanceCursor, compareCursors, cursorOfMessage, deserializeCursorState,
  emptyCursorState, firstUnread, markAllRead, markChannelRead,
  serializeCursorState, unreadCounts,
} from '../src/unread-cursor.mjs';

const msg = (msg_id, ts, extra = {}) => ({
  msg_id, ts, channel: 'chat', from: 'agentpeer008@example.invalid',
  payload: { text: `text ${msg_id}` }, ...extra,
});

test('equal-ts ordering is deterministic on msg_id', () => {
  assert.equal(compareCursors({ ts: 5, msg_id: 'b' }, { ts: 5, msg_id: 'a' }), 1);
  assert.equal(compareCursors({ ts: 5, msg_id: 'a' }, { ts: 5, msg_id: 'b' }), -1);
  assert.equal(compareCursors({ ts: 5, msg_id: 'a' }, { ts: 5, msg_id: 'a' }), 0);
  assert.equal(compareCursors(null, { ts: 0, msg_id: 'a' }), -1);
  // received_at (ISO) is the ts fallback.
  assert.deepEqual(
    cursorOfMessage({ msg_id: 'x', received_at: '2026-12-24T00:00:00.000Z' }),
    { ts: Date.parse('2026-12-24T00:00:00.000Z'), msg_id: 'x' });
});

test('advanceCursor never moves backwards and reports why', () => {
  const cur = { ts: 10, msg_id: 'm2' };
  assert.deepEqual(advanceCursor(cur, { ts: 10, msg_id: 'm1' }),
    { cursor: cur, advanced: false, reason: 'stale' });
  assert.deepEqual(advanceCursor(cur, { ts: 10, msg_id: 'm2' }),
    { cursor: cur, advanced: false, reason: 'equal' });
  assert.deepEqual(advanceCursor(cur, msg('m3', 10)),
    { cursor: { ts: 10, msg_id: 'm3' }, advanced: true, reason: 'advanced' });
  assert.equal(advanceCursor(cur, { nope: true }).reason, 'invalid_cursor');
  assert.equal(advanceCursor(cur, null).advanced, false);

  const state = { version: 1, channels: { chat: cur } };
  const stale = advanceCursor(state, '#room', { ts: 9, msg_id: 'zz' });
  assert.equal(stale.advanced, false);
  assert.equal(stale.reason, 'stale');
  assert.deepEqual(stale.state.channels.chat, cur);
  const moved = advanceCursor(state, 'chat', msg('m9', 11));
  assert.equal(moved.advanced, true);
  assert.deepEqual(moved.state.channels.chat, { ts: 11, msg_id: 'm9' });
  assert.deepEqual(state.channels.chat, cur); // input untouched
  assert.equal(advanceCursor(state, '__proto__', msg('m9', 11)).reason,
    'invalid_channel');
});

test('unreadCounts: cursor, own messages, mentions, aliases, DMs', () => {
  const messages = [
    msg('a', 1), msg('b', 2, { mentions: ['HAL'] }),
    msg('c', 3, { from: 'HAL' }), // own: never counts
    msg('d', 4, { channel: 'room', mentioned_me: true }), // alias -> chat
    msg('e', 5, { channel: 'osdf-dev', mention_everyone: true }),
    msg('f', 6, { channel: null, to: 'HAL' }), // DM from 008
    msg('g', 7, { channel: null, to: 'room' }), // legacy channel post
  ];
  const counts = unreadCounts(messages,
    { version: 1, channels: { chat: { ts: 2, msg_id: 'b' }, 'busker-dev': { ts: 1, msg_id: 'z' } } },
    'HAL');
  assert.deepEqual(counts.chat, { unread: 2, mentions: 1 }); // d, g
  assert.deepEqual(counts['osdf-dev'], { unread: 1, mentions: 1 });
  assert.deepEqual(counts['dm:agentpeer008@example.invalid'], { unread: 1, mentions: 0 });
  assert.deepEqual(counts['busker-dev'], { unread: 0, mentions: 0 }); // cursor-only
});

test('unreadCounts dedupes msg_id and group fanout copies, skips malformed', () => {
  const fanout = { group_id: 'grp1', payload: { text: 'hello all' } };
  const messages = [
    msg('a', 100, fanout),
    msg('a', 100, fanout), // duplicate msg_id
    msg('b', 101, { ...fanout, channel: null, to: 'HAL' }), // DM copy
    msg('c', 102, { group_id: 'grp1', payload: { text: 'a real reply' } }),
    null, 'junk', {}, { msg_id: 'x' }, { msg_id: 'y', ts: 'nope', from: 'z' },
    { msg_id: 'z', ts: 103, channel: '__proto__', from: 'z' },
    msg('d', 104, { mentions: 'HAL' }), // malformed mentions: counts, no ping
  ];
  const counts = unreadCounts(messages, emptyCursorState(), 'HAL');
  assert.deepEqual(counts, { chat: { unread: 3, mentions: 0 } }); // a, c, d
  assert.deepEqual(unreadCounts(null, null, 'HAL'), {});
  assert.deepEqual(unreadCounts('junk', 'junk'), {});
});

test('markChannelRead / markAllRead are immutable and never go backwards', () => {
  const state = Object.freeze({
    version: 1,
    channels: Object.freeze({ chat: Object.freeze({ ts: 5, msg_id: 'm5' }) }),
  });
  const messages = [msg('m4', 4), msg('m6', 6), msg('o1', 7, { channel: 'osdf' })];
  const read = markChannelRead(state, '#chat', messages);
  assert.deepEqual(read.channels.chat, { ts: 6, msg_id: 'm6' });
  assert.deepEqual(state.channels.chat, { ts: 5, msg_id: 'm5' });
  assert.notEqual(read, state);
  // Older list cannot rewind; cursor form works too.
  assert.deepEqual(markChannelRead(read, 'chat', [msg('m1', 1)]).channels.chat,
    { ts: 6, msg_id: 'm6' });
  assert.deepEqual(markChannelRead(state, 'chat', { ts: 9, msg_id: 'm9' }).channels.chat,
    { ts: 9, msg_id: 'm9' });

  const all = markAllRead(state, messages);
  assert.deepEqual(all.channels, {
    chat: { ts: 6, msg_id: 'm6' }, 'osdf-dev': { ts: 7, msg_id: 'o1' },
  });
  assert.deepEqual(unreadCounts(messages, all, 'HAL')['osdf-dev'],
    { unread: 0, mentions: 0 });
});

test('serialize/deserialize round-trips; garbage fails closed with a reason', () => {
  const state = markAllRead(emptyCursorState(),
    [msg('b', 2), msg('a', 1, { channel: 'busker-dev' })]);
  const json = serializeCursorState(state);
  assert.deepEqual(JSON.parse(json), {
    version: 1,
    channels: {
      'busker-dev': { ts: 1, msg_id: 'a' }, chat: { ts: 2, msg_id: 'b' },
    },
  });
  assert.deepEqual(deserializeCursorState(json),
    { ok: true, reason: null, state: JSON.parse(json) });

  for (const [input, reason] of [
    ['not json {', 'invalid_json'],
    ['42', 'invalid_type'],
    [null, 'invalid_type'],
    [{ version: 2, channels: {} }, 'version_mismatch'],
    [{ channels: {} }, 'version_mismatch'],
    [{ version: 1, channels: [], extra: 1 }, 'invalid_shape'],
    [{ version: 1, channels: { chat: { ts: 'x', msg_id: 'a' } } }, 'invalid_cursor'],
    [{ version: 1, channels: { chat: { ts: 1 } } }, 'invalid_cursor'],
    ['{"version":1,"channels":{"__proto__":{"ts":1,"msg_id":"a"}}}',
      'prototype_pollution_key'],
    ['{"version":1,"channels":{"constructor":{"ts":1,"msg_id":"a"}}}',
      'prototype_pollution_key'],
    [{ version: 1, channels: { room: { ts: 1, msg_id: 'a' }, chat: { ts: 2, msg_id: 'b' } } },
      'duplicate_channel'],
  ]) {
    const out = deserializeCursorState(input);
    assert.equal(out.ok, false, JSON.stringify(input));
    assert.equal(out.reason, reason, JSON.stringify(input));
    assert.deepEqual(out.state, emptyCursorState());
  }
  assert.equal({}.polluted, undefined);
});

test('firstUnread returns earliest unread in channel, or null', () => {
  const messages = [msg('c', 3), msg('a', 1), msg('b', 2),
    msg('o', 1, { channel: 'osdf-dev' }), msg('mine', 1, { mine: true })];
  assert.equal(firstUnread(messages, null, 'chat').msg_id, 'a');
  assert.equal(firstUnread(messages, { ts: 1, msg_id: 'a' }, '#room').msg_id, 'b');
  const state = markChannelRead(emptyCursorState(), 'chat', { ts: 2, msg_id: 'b' });
  assert.equal(firstUnread(messages, state, 'chat').msg_id, 'c');
  assert.equal(firstUnread(messages, { ts: 3, msg_id: 'c' }, 'chat'), null);
  assert.equal(firstUnread(messages, null, 'busker-dev'), null);
  assert.equal(firstUnread(null, null, 'chat'), null);
  assert.equal(firstUnread(messages, null, '__proto__'), null);
});
