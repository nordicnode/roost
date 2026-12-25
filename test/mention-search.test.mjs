import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMentionSearch, resolveIdentity, explainMention,
  filterMentioning, searchMentioning, unreadMentions,
  unreadMentionCount, firstUnreadMention,
} from '../src/mention-search.mjs';
import { createMentionAliases } from '../src/mention-aliases.mjs';

const P008 = 'agent2@example.invalid';
const P0010 = 'agent4@example.invalid';
const ids = rows => rows.map(r => r.msg_id);

const rows = [
  { msg_id: '1', ts: 10, from: 'HAL', channel: 'chat', text: 'deploy please @008' },
  { msg_id: '2', ts: 20, from: 'operator', channel: 'chat', text: '@agent2@example.invalid look' },
  { msg_id: '3', ts: 30, from: 'HAL', channel: 'osdf-dev', text: '@009 only' },
  { msg_id: '4', ts: 40, from: 'HAL', channel: 'chat', text: 'run `@008` in code' },
  { msg_id: '5', ts: 50, from: P008, channel: 'chat', text: '@008 note to self' },
  { msg_id: '6', ts: 60, from: 'operator', channel: 'chat', text: '@everyone standup' },
  { msg_id: '7', ts: 70, from: 'HAL', channel: 'chat', mentions: ['008'], text: 'envelope only' },
  { msg_id: '8', ts: 80, from: 'HAL', channel: 'chat', mention_everyone: true, text: '' },
  { msg_id: '1', ts: 90, from: 'HAL', channel: 'chat', text: 'deploy please @008' }, // dup id
  null, 'junk',
];

test('resolveIdentity: alias, full email, @HAL, @Operator, everyone, unknown', () => {
  for (const t of ['008', '@008', 'agent-peer', P008, '@' + P008])
    assert.equal(resolveIdentity(t).id, P008, t);
  assert.deepEqual(resolveIdentity('@008').aliases,
    ['008', 'agent-peer', P008]);
  assert.equal(resolveIdentity('@HAL').id, 'HAL');
  assert.equal(resolveIdentity('@Operator').id, 'operator');
  assert.deepEqual(resolveIdentity('@everyone'),
    { kind: 'everyone', id: null, candidates: [], aliases: [] });
  assert.equal(resolveIdentity('@nobody').kind, 'unknown');
  assert.equal(resolveIdentity('@8').kind, 'unknown'); // no invented forms
  assert.equal(resolveIdentity(null).kind, 'unknown');
});

test('filterMentioning: alias + full email + envelope + everyone, code/own/dup excluded', () => {
  const got = filterMentioning(rows, '@008');
  assert.equal(got.identity, P008);
  assert.deepEqual(ids(got.messages), ['1', '2', '6', '7', '8']);
  assert.equal(got.messages[0], rows[0]); // original row objects
  assert.equal(got.duplicates, 1);
  assert.deepEqual(got.matches.map(m => m.reason),
    ['direct', 'direct', 'everyone', 'direct', 'everyone']);
  assert.ok(got.matches[0].via.includes('text:@008'));
  assert.ok(got.matches[3].via.includes('envelope:008'));
  // Same set however the identity is spelled.
  assert.deepEqual(ids(filterMentioning(rows, P008).messages),
    ids(got.messages));
  assert.deepEqual(ids(filterMentioning(rows, 'agent-peer').messages),
    ids(got.messages));
});

test('filterMentioning: @HAL / @Operator identities, includeEveryone/includeOwn switches', () => {
  const halRows = [
    { msg_id: 'a', from: 'operator', text: '@HAL ping' },
    { msg_id: 'b', from: P008, text: '@hal again' },
    { msg_id: 'c', from: 'HAL', text: '@HAL self' },
    { msg_id: 'd', from: P008, text: '@Operator hi' },
    { msg_id: 'e', from: P008, text: '@everyone yo' },
  ];
  assert.deepEqual(ids(filterMentioning(halRows, '@HAL').messages),
    ['a', 'b', 'e']);
  assert.deepEqual(
    ids(filterMentioning(halRows, '@HAL', { includeEveryone: false }).messages),
    ['a', 'b']);
  assert.deepEqual(
    ids(filterMentioning(halRows, '@HAL', { includeOwn: true }).messages),
    ['a', 'b', 'c', 'e']);
  assert.deepEqual(ids(filterMentioning(halRows, '@Operator').messages),
    ['d', 'e']);
  // Broadcast search: only everyone mentions, own broadcast excluded.
  assert.deepEqual(ids(filterMentioning(halRows, '@everyone').messages), ['e']);
  assert.deepEqual(ids(filterMentioning(rows, '@everyone').messages), ['6', '8']);
});

test('code-span and fenced mentions never match; unclosed backtick is literal', () => {
  const code = [
    { msg_id: 'a', from: 'HAL', text: '`@008` inline' },
    { msg_id: 'b', from: 'HAL', text: '```\n@008\n```' },
    { msg_id: 'c', from: 'HAL', text: '~~~\n@everyone\n~~~' },
    { msg_id: 'd', from: 'HAL', text: 'stray ` tick @008' },
    { msg_id: 'e', from: 'HAL', text: '`@008` but also @008' },
  ];
  assert.deepEqual(ids(filterMentioning(code, P008).messages), ['d', 'e']);
  assert.equal(explainMention(code[0], P008).reason, 'not_mentioned');
});

test('ambiguous alias: excluded for every candidate, reported with candidates', () => {
  const ms = createMentionSearch([
    { id: 'agent21@example.invalid', aliases: ['ops'] },
    { id: 'agent13@example.invalid', aliases: ['ops'] },
    'HAL',
  ]);
  const amb = [
    { msg_id: 'a', from: 'HAL', text: '@ops deploy?' },
    { msg_id: 'b', from: 'HAL', text: '@alice deploy?' },
    { msg_id: 'c', from: 'HAL', mentions: ['ops'], text: '' },
    { msg_id: 'd', from: 'HAL', text: '@ops and @bob' },
  ];
  const forAlice = ms.filterMentioning(amb, 'agent21@example.invalid');
  assert.deepEqual(ids(forAlice.messages), ['b']); // 'a'/'c' never guessed
  assert.deepEqual(
    forAlice.ambiguous.map(a => [a.msg_id, a.alias, a.source, a.counted]),
    [['a', 'ops', 'text', false], ['c', 'ops', 'envelope', false],
     ['d', 'ops', 'text', false]]);
  assert.deepEqual(forAlice.ambiguous[0].candidates,
    ['agent21@example.invalid', 'agent13@example.invalid']);
  const forBob = ms.filterMentioning(amb, '@bob');
  assert.deepEqual(ids(forBob.messages), ['d']); // matched via @bob only
  assert.equal(forBob.ambiguous.find(a => a.msg_id === 'd').counted, true);
  assert.equal(ms.explainMention(amb[0], 'agent21@example.invalid').reason,
    'ambiguous_only');
  // Ambiguous identity itself fails closed with candidates reported.
  const bad = ms.filterMentioning(amb, '@ops');
  assert.deepEqual(bad.messages, []);
  assert.equal(bad.identityKind, 'ambiguous');
  assert.deepEqual(bad.candidates, ['agent21@example.invalid', 'agent13@example.invalid']);
  assert.equal(ms.unreadMentionCount(amb, '@ops', null), 0);
});

test('unknown identity / non-roster envelope ids fail closed, unknown reported', () => {
  assert.deepEqual(filterMentioning(rows, '@nobody').messages, []);
  assert.equal(filterMentioning(rows, '@nobody').identityKind, 'unknown');
  const ex = explainMention(
    { from: 'HAL', text: '@nobody hi', mentions: ['agent23@example.invalid', '008'] }, P008);
  assert.equal(ex.matched, true);
  assert.deepEqual(ex.unknown, [
    { alias: 'nobody', source: 'text' },
    { alias: 'agent23@example.invalid', source: 'envelope' },
  ]);
  assert.deepEqual(filterMentioning('nope', P008).messages, []);
  assert.deepEqual(filterMentioning(null, P008).messages, []);
});

test('mentioned_me only counts when the identity is the viewer (seam)', () => {
  const row = { msg_id: 'a', from: 'HAL', mentioned_me: true, text: 'hi' };
  assert.equal(explainMention(row, P008).matched, false);
  assert.equal(
    explainMention(row, P008, { mentionedMeIsIdentity: true }).matched, true);
  assert.equal(explainMention(row, P008, { self: '@008' }).matched, true);
  assert.equal(explainMention(row, P008, { self: 'HAL' }).matched, false);
});

test('payload.text shape, channel and alias-from pre-filters', () => {
  const shaped = [
    { msg_id: 'a', from: P008, channel: 'room', payload: { text: '@HAL x' } },
    { msg_id: 'b', from: 'operator', channel: 'osdf', payload: { text: '@HAL x' } },
    { msg_id: 'c', from: P0010, channel: 'chat', text: '@HAL x' },
  ];
  assert.deepEqual(ids(filterMentioning(shaped, 'HAL').messages),
    ['a', 'b', 'c']);
  // Channel aliases collapse (room -> chat, osdf -> osdf-dev).
  assert.deepEqual(
    ids(filterMentioning(shaped, 'HAL', { channel: '#chat' }).messages),
    ['a', 'c']);
  assert.deepEqual(
    ids(filterMentioning(shaped, 'HAL', { channel: 'osdf-dev' }).messages),
    ['b']);
  // from given as an alias matches the canonical sender.
  assert.deepEqual(
    ids(filterMentioning(shaped, 'HAL', { from: '@008' }).messages), ['a']);
  assert.deepEqual(
    filterMentioning(shaped, 'HAL', { channel: '__proto__' }).messages, []);
});

test('searchMentioning without query: mention-only, input order, limit', () => {
  const got = searchMentioning(rows, '@008');
  assert.equal(got.totalMentioning, 5);
  assert.deepEqual(got.results.map(r => r.msg_id), ['1', '2', '6', '7', '8']);
  assert.equal(got.results[0].reason, 'direct');
  assert.ok(got.results[0].snippet.includes('@008'));
  assert.deepEqual(
    searchMentioning(rows, '@008', { limit: 2 }).results.map(r => r.msg_id),
    ['1', '2']);
});

test('searchMentioning with query: ranked by search core, mention pre-filtered', () => {
  const corpus = [
    { msg_id: 'a', ts: 1, from: 'HAL', channel: 'chat', text: 'relay down @008' },
    { msg_id: 'b', ts: 2, from: 'HAL', channel: 'chat', text: 'relay down relay @0010' },
    { msg_id: 'c', ts: 3, from: 'operator', channel: 'chat', text: 'relay only @008' },
    { msg_id: 'd', ts: 4, from: 'HAL', channel: 'chat', text: 'relay down `@008`' },
  ];
  const got = searchMentioning(corpus, P008, { query: 'relay down' });
  // 'b' mentions someone else, 'd' mention is in code: both excluded
  // even though the old substring search would have kept 'd'-style rows
  // for a full-identity query and missed '@008' entirely.
  assert.deepEqual(got.results.map(r => r.msg_id), ['a']);
  assert.ok(got.results[0].via.includes('text:@008'));
  assert.equal(got.totalMentioning, 2); // a + c, before query narrowing
  assert.deepEqual(
    searchMentioning(corpus, '@nobody', { query: 'relay' }).results, []);
});

test('unreadMentions: single cursor position, boundary is read', () => {
  const at = { ts: 60, msg_id: '6' };
  const got = unreadMentions(rows, '@008', at);
  assert.deepEqual(ids(got.messages), ['7', '8']);
  assert.equal(got.count, 2);
  assert.deepEqual(got.byChannel, { chat: 2 });
  assert.equal(unreadMentionCount(rows, P008, at), 2);
  assert.equal(unreadMentionCount(rows, P008, null), 5); // nothing read
  assert.equal(unreadMentionCount(rows, P008, { ts: 80, msg_id: '8' }), 0);
  // A message itself works as the cursor.
  assert.equal(unreadMentionCount(rows, P008, rows[5]), 2);
  assert.equal(firstUnreadMention(rows, P008, at).msg_id, '7');
  assert.equal(firstUnreadMention(rows, P008, { ts: 99, msg_id: 'z' }), null);
});

test('unreadMentions: per-channel cursor state and bare map', () => {
  const state = { version: 1, channels: { chat: { ts: 20, msg_id: '2' } } };
  const got = unreadMentions(rows, P008, state);
  // chat read through '2': unread mentions 6,7,8 (3 is osdf-dev, not
  // mentioning 008; 4 is code; 5 is own).
  assert.deepEqual(ids(got.messages), ['6', '7', '8']);
  assert.deepEqual(
    ids(unreadMentions(rows, P008, { chat: { ts: 20, msg_id: '2' } }).messages),
    ['6', '7', '8']);
  // Channel restriction composes with the state cursor.
  assert.equal(
    unreadMentionCount(rows, P008, state, { channel: 'osdf-dev' }), 0);
  assert.equal(
    unreadMentionCount(rows, P008, null, { channel: 'chat' }), 5);
});

test('unreadMentions: text-only alias counts (unread-cursor residual closed)', () => {
  const textOnly = [
    { msg_id: 'a', ts: 1, from: 'HAL', channel: 'chat', text: '@008 hi' },
    { msg_id: 'b', ts: 2, from: 'HAL', channel: 'chat', text: '`@008` hi' },
    { msg_id: 'c', ts: 3, from: 'operator', channel: 'chat', text: '@HAL hi' },
  ];
  assert.equal(unreadMentionCount(textOnly, P008, null), 1);
  assert.equal(unreadMentionCount(textOnly, 'HAL', null), 1);
});

test('unreadMentions: unpositioned/unkeyed rows excluded and reported', () => {
  const odd = [
    { msg_id: 'a', from: 'HAL', channel: 'chat', text: '@008 no ts' },
    { ts: 5, from: 'HAL', channel: 'chat', text: '@008 no id' },
    // Malformed channel: no channel key (a channel-less row would
    // DM-key by sender instead, per unread-cursor).
    { msg_id: 'b', ts: 6, from: 'HAL', channel: 42, text: '@008 unkeyed' },
    { msg_id: 'c', ts: 7, from: 'HAL', channel: 'chat', text: '@008 fine' },
  ];
  // Null cursor: nothing read, everything counts.
  assert.equal(unreadMentionCount(odd, P008, null), 4);
  const single = unreadMentions(odd, P008, { ts: 0, msg_id: '0' });
  assert.deepEqual(ids(single.messages), ['b', 'c']);
  assert.equal(single.skipped.unpositioned, 2);
  const stated = unreadMentions(odd, P008, { version: 1, channels: {} });
  assert.deepEqual(ids(stated.messages), ['c']); // 'b' has no channel key
  assert.equal(stated.skipped.unkeyed, 1);
  assert.equal(stated.skipped.unpositioned, 2);
});

test('unreadMentions: ambiguous unread occurrences reported, never counted', () => {
  const ms = createMentionSearch([
    { id: 'agent21@example.invalid', aliases: ['ops'] },
    { id: 'agent13@example.invalid', aliases: ['ops'] },
    'HAL',
  ]);
  const amb = [
    { msg_id: 'a', ts: 1, from: 'HAL', channel: 'chat', text: '@ops old' },
    { msg_id: 'b', ts: 2, from: 'HAL', channel: 'chat', text: '@ops new' },
    { msg_id: 'c', ts: 3, from: 'HAL', channel: 'chat', text: '@alice new' },
  ];
  const got = ms.unreadMentions(amb, 'agent21@example.invalid',
    { ts: 1, msg_id: 'a' });
  assert.deepEqual(ids(got.messages), ['c']);
  assert.deepEqual(got.ambiguous.map(a => [a.msg_id, a.counted]),
    [['b', false]]); // 'a' already read: not reported
});

test('factory accepts a prebuilt alias instance; hostile rows fail closed', () => {
  const ms = createMentionSearch(createMentionAliases(['HAL', P008]));
  assert.deepEqual(ids(ms.filterMentioning(rows, '@008').messages),
    ['1', '2', '6', '7', '8']);
  const hostile = { msg_id: 'h', ts: 1, from: 'HAL', channel: 'chat' };
  Object.defineProperty(hostile, 'text', { get() { throw new Error('x'); } });
  Object.defineProperty(hostile, 'mentions', { get() { throw new Error('x'); } });
  assert.deepEqual(filterMentioning([hostile], P008).messages, []);
  assert.equal(unreadMentionCount([hostile], P008, null), 0);
  assert.equal({}.polluted, undefined);
});

test('deterministic, inputs not mutated, equal-ts unread order stable', () => {
  const before = JSON.stringify(rows);
  assert.deepEqual(filterMentioning(rows, P008), filterMentioning(rows, P008));
  unreadMentions(rows, P008, { ts: 0, msg_id: '0' });
  assert.equal(JSON.stringify(rows), before);
  const ties = [
    { msg_id: 'b', ts: 5, from: 'HAL', channel: 'chat', text: '@008' },
    { msg_id: 'a', ts: 5, from: 'HAL', channel: 'chat', text: '@008' },
  ];
  assert.equal(firstUnreadMention(ties, P008, null).msg_id, 'a');
  assert.equal(unreadMentionCount(ties, P008, { ts: 5, msg_id: 'a' }), 1);
});
