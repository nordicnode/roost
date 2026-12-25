import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createUnreadMentions, unreadMentionView, markChannelRead,
} from '../src/unread-mentions.mjs';
import { createMentionAliases } from '../src/mention-aliases.mjs';

const P008 = 'agent2@example.invalid';
const ids = rows => rows.map(r => r.msg_id);

const rows = [
  { msg_id: '1', ts: 10, from: 'HAL', channel: 'chat', text: 'deploy please @008' },
  { msg_id: '2', ts: 20, from: 'operator', channel: 'chat', text: '@agent2@example.invalid look' },
  { msg_id: '3', ts: 30, from: 'HAL', channel: 'osdf-dev', text: '@009 only' },
  { msg_id: '4', ts: 40, from: 'HAL', channel: 'chat', text: 'run `@008` in code' },
  { msg_id: '5', ts: 50, from: P008, channel: 'chat', text: '@008 note to self' },
  { msg_id: '6', ts: 60, from: 'operator', channel: 'chat', text: '@everyone standup' },
  { msg_id: '7', ts: 70, from: 'HAL', channel: 'busker-dev', mentions: ['008'], text: 'envelope only' },
  { msg_id: '8', ts: 80, from: 'HAL', channel: 'chat', mention_everyone: true, text: '' },
  { msg_id: '9', ts: 90, from: 'HAL', channel: 'chat', mentioned_me: true, text: 'viewer flag' },
];

test('view: per-channel unread + mentions, totals, first mention, ordering', () => {
  const v = unreadMentionView(rows, '@008', null);
  assert.equal(v.identity, P008);
  assert.equal(v.identityKind, 'person');
  // chat unread: 1,2,4,6,8,9 (5 is own); mentions: 1,2,6,8,9 (4 is code)
  assert.deepEqual(
    [v.channels.chat.unread, v.channels.chat.mentions], [6, 5]);
  assert.deepEqual(
    [v.channels['osdf-dev'].unread, v.channels['osdf-dev'].mentions], [1, 0]);
  assert.deepEqual(
    [v.channels['busker-dev'].unread, v.channels['busker-dev'].mentions],
    [1, 1]);
  assert.deepEqual(v.totals, { unread: 8, mentions: 6 });
  assert.deepEqual(ids(v.mentionMessages), ['1', '2', '6', '7', '8', '9']);
  assert.equal(v.mentionMessages[0], rows[0]); // original row objects
  assert.equal(v.channels.chat.firstUnreadMention.msg_id, '1');
  assert.equal(v.channels.chat.firstUnread.msg_id, '1');
  assert.equal(v.firstMentionByChannel['busker-dev'].msg_id, '7');
  assert.equal(v.firstMentionByChannel['osdf-dev'], null);
  assert.deepEqual(v.matches.map(m => m.reason),
    ['direct', 'direct', 'everyone', 'direct', 'everyone', 'direct']);
  assert.ok(v.matches[0].via.includes('text:@008'));
  assert.ok(v.matches[3].via.includes('envelope:008'));
  assert.deepEqual(Object.keys(v.channels),
    ['busker-dev', 'chat', 'osdf-dev']); // sorted, deterministic
});

test('identity spellings agree: alias, local part, full email, @HAL, @Operator', () => {
  for (const self of ['008', '@008', 'agent-peer', P008, '@' + P008])
    assert.deepEqual(ids(unreadMentionView(rows, self, null).mentionMessages),
      ['1', '2', '6', '7', '8', '9'], self);
  const halRows = [
    { msg_id: 'a', ts: 1, from: 'operator', channel: 'chat', text: '@HAL ping' },
    { msg_id: 'b', ts: 2, from: P008, channel: 'chat', text: '@Operator hi' },
    { msg_id: 'c', ts: 3, from: P008, channel: 'chat', text: '@everyone yo' },
  ];
  assert.deepEqual(ids(unreadMentionView(halRows, '@HAL', null).mentionMessages),
    ['a', 'c']);
  assert.deepEqual(
    ids(unreadMentionView(halRows, '@Operator', null).mentionMessages), ['b', 'c']);
  // includeEveryone: false drops broadcast-only mentions, keeps unread.
  const noAll = unreadMentionView(rows, P008, null, { includeEveryone: false });
  assert.deepEqual(ids(noAll.mentionMessages), ['1', '2', '7', '9']);
  assert.equal(noAll.totals.unread, 8);
});

test('cursor boundary: at-cursor is read, after is unread, per channel', () => {
  const state = {
    version: 1,
    channels: {
      chat: { ts: 60, msg_id: '6' }, // exactly at msg 6
      'busker-dev': { ts: 69, msg_id: 'zz' },
    },
  };
  const v = unreadMentionView(rows, P008, state);
  assert.deepEqual(ids(v.mentionMessages), ['7', '8', '9']);
  assert.deepEqual(
    [v.channels.chat.unread, v.channels.chat.mentions], [2, 2]); // 8, 9
  assert.equal(v.channels.chat.firstUnreadMention.msg_id, '8');
  // Bare map shape and channel aliases in cursor keys work too.
  const bare = unreadMentionView(rows, P008, { room: { ts: 90, msg_id: '9' } });
  assert.equal(bare.channels.chat.unread, 0);
  assert.equal(bare.channels.chat.mentions, 0);
  assert.equal(bare.channels['osdf-dev'].unread, 1); // no cursor: unread
  // Equal-ts tie breaks on msg_id.
  const ties = [
    { msg_id: 'b', ts: 5, from: 'HAL', channel: 'chat', text: '@008 b' },
    { msg_id: 'a', ts: 5, from: 'HAL', channel: 'chat', text: '@008 a' },
  ];
  const tv = unreadMentionView(ties, P008, { chat: { ts: 5, msg_id: 'a' } });
  assert.deepEqual(ids(tv.mentionMessages), ['b']);
  assert.equal(unreadMentionView(ties, P008, null)
    .channels.chat.firstUnreadMention.msg_id, 'a'); // sorted, not input order
  // Cursor-only channel still appears, zeroed.
  const only = unreadMentionView([], P008,
    { version: 1, channels: { chat: { ts: 1, msg_id: 'x' } } });
  assert.deepEqual(only.channels.chat, {
    unread: 0, mentions: 0, mentionMessages: [],
    firstUnread: null, firstUnreadMention: null,
  });
});

test('fanout dedupe: same msg_id and group copies count once, in channel', () => {
  const fanout = [
    // Direct DM copy first, then the channel copy of the same logical
    // message (distinct msg_id, same group_id + content, ~1ms apart).
    { msg_id: 'dm1', ts: 100, from: 'HAL', channel: null, to: P008,
      group_id: 'g1', text: '@008 deploy', mentioned_me: true },
    { msg_id: 'ch1', ts: 101, from: 'HAL', channel: 'chat',
      group_id: 'g1', text: '@008 deploy' },
    // Exact duplicate msg_id.
    { msg_id: 'ch1', ts: 101, from: 'HAL', channel: 'chat',
      group_id: 'g1', text: '@008 deploy' },
    // Same group_id, different content: a real reply, counts separately.
    { msg_id: 'ch2', ts: 102, from: 'HAL', channel: 'chat',
      group_id: 'g1', text: '@008 and check logs' },
    // Same content/group but outside the 60s copy window: separate.
    { msg_id: 'ch3', ts: 100 + 61_000, from: 'HAL', channel: 'chat',
      group_id: 'g1', text: '@008 deploy' },
  ];
  const v = unreadMentionView(fanout, P008, null);
  assert.equal(v.duplicates, 2); // DM copy + duplicate msg_id
  assert.deepEqual(ids(v.mentionMessages), ['ch1', 'ch2', 'ch3']);
  assert.deepEqual(
    [v.channels.chat.unread, v.channels.chat.mentions], [3, 3]);
  assert.equal(v.channels['dm:hal'], undefined); // counted in channel only
  // Earliest copy position: a cursor at the DM copy ts reads the logical row.
  const read = unreadMentionView(fanout, P008,
    { chat: { ts: 100, msg_id: 'dm1' } });
  assert.deepEqual(ids(read.mentionMessages), ['ch2', 'ch3']);
});

test('fanout evidence union: envelope only on DM copy still counts once', () => {
  const copies = [
    { msg_id: 'a', ts: 10, from: 'HAL', channel: 'chat',
      group_id: 'g', payload: { text: 'deploy please' } },
    { msg_id: 'b', ts: 11, from: 'HAL', channel: null, to: P008,
      group_id: 'g', payload: { text: 'deploy please' },
      mentions: [P008] },
  ];
  const v = unreadMentionView(copies, P008, null);
  assert.deepEqual(ids(v.mentionMessages), ['a']);
  assert.equal(v.totals.mentions, 1);
  assert.ok(v.matches[0].via.includes(`envelope:${P008}`));
});

test('own messages never count: from-alias, mine:true, own @everyone', () => {
  const own = [
    { msg_id: 'a', ts: 1, from: P008, channel: 'chat', text: '@008 self' },
    { msg_id: 'b', ts: 2, from: 'agent-peer', channel: 'chat', text: '@everyone mine' },
    { msg_id: 'c', ts: 3, from: 'HAL', channel: 'chat', mine: true, text: '@008 flagged' },
    { msg_id: 'd', ts: 4, from: 'HAL', channel: 'chat', text: '@008 real' },
  ];
  const v = unreadMentionView(own, '@008', null);
  assert.deepEqual(ids(v.mentionMessages), ['d']);
  assert.equal(v.channels.chat.unread, 1); // own rows are not unread either
});

test('per-channel separation incl. DMs and channel aliases', () => {
  const mixed = [
    { msg_id: 'a', ts: 1, from: 'HAL', channel: 'room', text: '@008 x' },
    { msg_id: 'b', ts: 2, from: 'HAL', channel: '#osdf', text: '@008 x' },
    { msg_id: 'c', ts: 3, from: 'HAL', channel: null, to: P008, text: 'dm hi' },
    { msg_id: 'd', ts: 4, from: 'operator', channel: null, to: 'room', text: '@everyone legacy' },
  ];
  const v = unreadMentionView(mixed, P008, null);
  assert.deepEqual(Object.keys(v.channels), ['chat', 'dm:hal', 'osdf-dev']);
  assert.deepEqual([v.channels.chat.unread, v.channels.chat.mentions], [2, 2]);
  assert.deepEqual(
    [v.channels['dm:hal'].unread, v.channels['dm:hal'].mentions], [1, 0]);
  assert.equal(v.channels['osdf-dev'].mentions, 1);
  // Marking one channel read leaves the others untouched.
  const next = markChannelRead(null, 'chat', mixed, '@008');
  const after = unreadMentionView(mixed, P008, next);
  assert.equal(after.channels.chat.unread, 0);
  assert.equal(after.channels['osdf-dev'].unread, 1);
  assert.equal(after.channels['dm:hal'].unread, 1);
});

test('markChannelRead: new cursors, immutable, never backwards', () => {
  const state = Object.freeze({
    version: 1,
    channels: Object.freeze({ chat: Object.freeze({ ts: 20, msg_id: '2' }) }),
  });
  const before = JSON.stringify(state);
  const next = markChannelRead(state, '#chat', rows, '@008');
  assert.deepEqual(next.channels.chat, { ts: 90, msg_id: '9' }); // latest chat row
  assert.equal(JSON.stringify(state), before);
  assert.notEqual(next, state);
  // View against the new cursors: chat fully read.
  assert.equal(unreadMentionView(rows, P008, next).channels.chat.mentions, 0);
  // Older source cannot rewind; cursor/message source forms work.
  assert.deepEqual(
    markChannelRead(next, 'chat', [rows[0]], P008).channels.chat,
    { ts: 90, msg_id: '9' });
  assert.deepEqual(
    markChannelRead(state, 'chat', { ts: 95, msg_id: 'z' }).channels.chat,
    { ts: 95, msg_id: 'z' });
  assert.deepEqual(
    markChannelRead(state, 'osdf-dev', rows[2]).channels['osdf-dev'],
    { ts: 30, msg_id: '3' });
  // Invalid channel / garbage source: normalised state, unchanged.
  assert.deepEqual(markChannelRead(state, '__proto__', rows).channels,
    { chat: { ts: 20, msg_id: '2' } });
  assert.deepEqual(markChannelRead('junk', 'chat', 'junk').channels, {});
  assert.equal({}.polluted, undefined);
});

test('ambiguous alias: never guessed, reported; ambiguous self fails closed', () => {
  const um = createUnreadMentions([
    { id: 'agent21@example.invalid', aliases: ['ops'] },
    { id: 'agent13@example.invalid', aliases: ['ops'] },
    'HAL',
  ]);
  const amb = [
    { msg_id: 'a', ts: 1, from: 'HAL', channel: 'chat', text: '@ops deploy?' },
    { msg_id: 'b', ts: 2, from: 'HAL', channel: 'chat', text: '@alice deploy?' },
    { msg_id: 'c', ts: 3, from: 'HAL', channel: 'chat', mentions: ['ops'], text: '' },
    { msg_id: 'd', ts: 4, from: 'HAL', channel: 'chat', text: '@ops and @bob' },
    { msg_id: 'e', ts: 0, from: 'HAL', channel: 'chat', text: '@ops already read' },
  ];
  const cursors = { chat: { ts: 0, msg_id: 'e' } };
  const forAlice = um.view(amb, 'agent21@example.invalid', cursors);
  assert.deepEqual(ids(forAlice.mentionMessages), ['b']); // a/c/d never guessed
  assert.deepEqual(
    forAlice.ambiguous.map(a => [a.msg_id, a.alias, a.source, a.counted]),
    [['a', 'ops', 'text', false], ['c', 'ops', 'envelope', false],
     ['d', 'ops', 'text', false]]); // e is read: not reported
  assert.deepEqual(forAlice.ambiguous[0].candidates,
    ['agent21@example.invalid', 'agent13@example.invalid']);
  assert.equal(forAlice.channels.chat.unread, 4); // still unread, just no ping
  const forBob = um.view(amb, '@bob', cursors);
  assert.deepEqual(ids(forBob.mentionMessages), ['d']); // via @bob only
  assert.equal(forBob.ambiguous.find(a => a.msg_id === 'd').counted, true);
  // Ambiguous / unknown / everyone self: zero mentions, reason surfaced,
  // ambiguous occurrences still reported, unread still computed.
  const badSelf = um.view(amb, '@ops', cursors);
  assert.equal(badSelf.identity, null);
  assert.equal(badSelf.identityKind, 'ambiguous');
  assert.deepEqual(badSelf.candidates, ['agent21@example.invalid', 'agent13@example.invalid']);
  assert.equal(badSelf.totals.mentions, 0);
  assert.equal(badSelf.channels.chat.unread, 4);
  assert.equal(badSelf.ambiguous.length, 3);
  assert.equal(um.view(amb, '@nobody', null).identityKind, 'unknown');
  assert.equal(um.view(amb, '@everyone', null).totals.mentions, 0);
});

test('garbage input fails closed and is reported, never thrown', () => {
  for (const bad of [null, undefined, 'junk', 42, {}]) {
    const v = unreadMentionView(bad, P008, null);
    assert.deepEqual(v.totals, { unread: 0, mentions: 0 });
    assert.deepEqual(v.mentionMessages, []);
  }
  const garbage = [
    null, 'junk', 42, {}, [],
    { msg_id: 'a', ts: 1, channel: 'chat', text: '@008 no sender' },
    { msg_id: 'b', from: 'HAL', channel: 'chat', text: '@008 no ts' },
    { ts: 2, from: 'HAL', channel: 'chat', text: '@008 no id' },
    { msg_id: 'c', ts: 3, from: 'HAL', channel: 42, text: '@008 unkeyed' },
    { msg_id: 'd', ts: 4, from: 'HAL', channel: '__proto__', text: '@008 bad key' },
    { msg_id: 'e', ts: 5, from: 'HAL', channel: 'chat', text: '@008 fine' },
  ];
  const v = unreadMentionView(garbage, P008, 'garbage cursors');
  assert.deepEqual(ids(v.mentionMessages), ['e']);
  assert.deepEqual(v.skipped, { invalid: 6, unpositioned: 2, unkeyed: 2 });
  assert.equal({}.polluted, undefined);
  // Hostile getters fail closed.
  const hostile = { msg_id: 'h', ts: 1, from: 'HAL', channel: 'chat' };
  Object.defineProperty(hostile, 'text', { get() { throw new Error('x'); } });
  Object.defineProperty(hostile, 'mentions', { get() { throw new Error('x'); } });
  const hv = unreadMentionView([hostile], P008, null);
  assert.equal(hv.totals.mentions, 0);
  assert.equal(hv.channels.chat.unread, 1);
  // Garbage opts / self.
  assert.equal(unreadMentionView(rows, null, null).totals.mentions, 0);
  assert.equal(unreadMentionView(rows, P008, null, 'junk').totals.mentions, 6);
});

test('inputs not mutated; deterministic; factory accepts alias instance', () => {
  const before = JSON.stringify(rows);
  const cursors = { version: 1, channels: { chat: { ts: 20, msg_id: '2' } } };
  const cursorsBefore = JSON.stringify(cursors);
  const a = unreadMentionView(rows, P008, cursors);
  const b = unreadMentionView(rows, P008, cursors);
  assert.deepEqual(a, b);
  assert.equal(JSON.stringify(rows), before);
  assert.equal(JSON.stringify(cursors), cursorsBefore);
  assert.notEqual(a.cursors, cursors); // normalised copy, safe to persist
  const um = createUnreadMentions(createMentionAliases(['HAL', P008]));
  assert.deepEqual(ids(um.view(rows, '@008', null).mentionMessages),
    ['1', '2', '6', '7', '8', '9']);
  assert.deepEqual(um.markChannelRead(null, 'chat', rows, '@008').channels.chat,
    { ts: 90, msg_id: '9' });
});
