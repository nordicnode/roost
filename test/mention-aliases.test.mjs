import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ROSTER, buildAliasMap, createMentionAliases,
  resolveMention, resolveMentionToken, aliasesFor, extractMentions,
  mentionsOf, mentionsMe, makeMentionsMeFilter, filterMentioningMe,
} from '../src/mention-aliases.mjs';

const P008 = 'agent2@example.invalid';
const P0010 = 'agent4@example.invalid';

test('roster is the exact peer set, frozen', () => {
  assert.deepEqual([...DEFAULT_ROSTER], [
    'operator', 'HAL', 'agent1@example.invalid', P008,
    'agent3@example.invalid', P0010, 'agent5@example.invalid',
    'agent6@example.invalid', 'agent7@example.invalid',
  ]);
  assert.ok(Object.isFrozen(DEFAULT_ROSTER));
});

test('resolveMention: short, @short, handle, full email, HAL/Operator case', () => {
  for (const t of ['008', '@008', 'agent-peer', '@agent-peer',
    P008, '@' + P008, 'agent2@example.invalid', ' @008 '])
    assert.equal(resolveMention(t), P008, t);
  assert.equal(resolveMention('@0010'), P0010);
  assert.equal(resolveMention('@0012'), 'agent6@example.invalid');
  assert.equal(resolveMention('@agent-lark'), 'agent7@example.invalid');
  assert.equal(resolveMention('@agent7@example.invalid'), 'agent7@example.invalid');
  for (const t of ['HAL', 'hal', '@Hal']) assert.equal(resolveMention(t), 'HAL', t);
  for (const t of ['operator', 'Operator', '@MIKEY']) assert.equal(resolveMention(t), 'operator', t);
});

test('resolveMention: unknown / everyone / invented forms -> null, never guess', () => {
  for (const t of ['@8', '@08', '@013', '@nobody', '@agent-peer@example',
    '@agent20@example.invalid', '', '@', null, undefined, 8, {}])
    assert.equal(resolveMention(t), null, String(t));
  assert.equal(resolveMention('@everyone'), null);
  assert.deepEqual(resolveMentionToken('@everyone'),
    { kind: 'everyone', id: null, candidates: [] });
  assert.equal(resolveMentionToken('@all').kind, 'everyone');
  assert.equal(resolveMentionToken('@nobody').kind, 'unknown');
});

test('aliasesFor expands an identity for search wiring, sorted', () => {
  assert.deepEqual(aliasesFor(P008), ['008', 'agent-peer', P008]);
  assert.deepEqual(aliasesFor('@008'), aliasesFor(P008));
  assert.deepEqual(aliasesFor('HAL'), ['hal']);
  assert.deepEqual(aliasesFor('@nobody'), []);
});

test('buildAliasMap: default roster has no conflicts', () => {
  const { roster, aliases, conflicts } = buildAliasMap();
  assert.deepEqual(roster, [...DEFAULT_ROSTER]);
  assert.equal(conflicts.size, 0);
  assert.equal(aliases.get('008'), P008);
  assert.equal(aliases.get('hal'), 'HAL');
});

test('ambiguous alias -> null + conflict list, other aliases still work', () => {
  const m = createMentionAliases([
    { id: 'agent21@example.invalid', aliases: ['ops'] },
    { id: 'agent13@example.invalid', aliases: ['ops'] },
    { id: 'HAL' }, { id: 'hal' }, // case-collision on 'hal'
  ]);
  assert.equal(m.resolveMention('@ops'), null);
  assert.deepEqual(m.conflicts.get('ops'), ['agent21@example.invalid', 'agent13@example.invalid']);
  assert.deepEqual(m.resolveMentionToken('@ops'),
    { kind: 'ambiguous', id: null, candidates: ['agent21@example.invalid', 'agent13@example.invalid'] });
  assert.equal(m.resolveMention('@hal'), null);
  assert.equal(m.resolveMention('@alice'), 'agent21@example.invalid');
  const ex = m.extractMentions('@ops @alice hi');
  assert.deepEqual(ex.mentions, ['agent21@example.invalid']);
  assert.equal(ex.tokens[0].ambiguous, true);
  assert.equal(m.mentionsMe({ from: 'agent13@example.invalid', text: '@ops' }, 'agent21@example.invalid'), false);
});

test('roster alias colliding with everyone-alias is ambiguous, not everyone', () => {
  const m = createMentionAliases([{ id: 'agent22@example.invalid', aliases: ['all'] }]);
  assert.equal(m.resolveMention('@all'), null);
  assert.deepEqual(m.extractMentions('@all hi').everyone, false);
  assert.equal(m.extractMentions('@everyone hi').everyone, true);
});

test('extractMentions: order, dedupe, everyone, punctuation boundaries', () => {
  const ex = extractMentions('@008, (@0010) ping @HAL. @008 again @everyone!');
  assert.deepEqual(ex.mentions, [P008, P0010, 'HAL']);
  assert.equal(ex.everyone, true);
  assert.deepEqual(extractMentions('@008abc @008x').mentions, []); // no prefix match
  assert.deepEqual(extractMentions('hi @agent2@example.invalid.').mentions, [P008]);
  assert.deepEqual(extractMentions('@operator: look').mentions, ['operator']);
  assert.deepEqual(extractMentions(null), { mentions: [], everyone: false, tokens: [] });
  assert.deepEqual(extractMentions(42).mentions, []);
});

test('extractMentions: emails mid-address are not mentions', () => {
  assert.deepEqual(extractMentions('mail agent13@example.invalid or x@008').mentions, []);
  assert.deepEqual(extractMentions('write to agent2@example.invalid').mentions, []);
  // ...but the @-prefixed full email is a mention (existing convention).
  assert.deepEqual(extractMentions('cc @agent2@example.invalid').mentions, [P008]);
});

test('extractMentions: code spans and fences ignored, unclosed backtick literal', () => {
  assert.deepEqual(extractMentions('run `@008` then ask @HAL').mentions, ['HAL']);
  assert.deepEqual(extractMentions('``@008`` @operator').mentions, ['operator']);
  assert.deepEqual(
    extractMentions('```\n@008\n```\n@HAL').mentions, ['HAL']);
  assert.deepEqual(
    extractMentions('~~~\n@008\n~~~\n@HAL').mentions, ['HAL']);
  assert.deepEqual(extractMentions('```\n@008 never closed').mentions, []);
  assert.deepEqual(extractMentions('a ` stray @008').mentions, [P008]);
});

test('mentionsOf: envelope aliases + text union, non-roster dropped', () => {
  const m = { from: 'operator', mentions: ['HAL', '008', 'agent23@example.invalid', 7, '@everyone'],
    payload: { text: '@0010 hi' } };
  assert.deepEqual(mentionsOf(m),
    { mentions: [P0010, 'HAL', P008], everyone: true });
  assert.deepEqual(mentionsOf({ text: '@008', mention_everyone: true }),
    { mentions: [P008], everyone: true });
  assert.deepEqual(mentionsOf(null), { mentions: [], everyone: false });
  assert.deepEqual(mentionsOf({ mentions: 'HAL', text: '' }),
    { mentions: [], everyone: false }); // malformed envelope ignored
});

test('mentionsMe: text alias closes search/unread residual (@008)', () => {
  assert.equal(mentionsMe({ from: 'HAL', text: '@008 deploy?' }, P008), true);
  assert.equal(mentionsMe({ from: 'HAL', payload: { text: '@008 deploy?' } }, P008), true);
  assert.equal(mentionsMe({ from: 'HAL', text: '@008 deploy?' }, '@008'), true);
  assert.equal(mentionsMe({ from: 'HAL', text: '@009 deploy?' }, P008), false);
  assert.equal(mentionsMe({ from: 'HAL', mentions: ['008'], text: '' }, P008), true);
  assert.equal(mentionsMe({ from: 'HAL', mention_everyone: true, text: '' }, P008), true);
  assert.equal(mentionsMe({ from: 'HAL', text: '@everyone standup' }, 'operator'), true);
  assert.equal(mentionsMe({ from: 'HAL', mentioned_me: true, text: '' }, P008), true);
});

test('mentionsMe: own messages and bad identity fail closed', () => {
  assert.equal(mentionsMe({ from: P008, text: '@008 note to self' }, P008), false);
  assert.equal(mentionsMe({ from: '008', text: '@everyone' }, P008), false); // alias from
  assert.equal(mentionsMe({ from: 'HAL', mine: true, text: '@008' }, P008), false);
  assert.equal(mentionsMe({ from: 'HAL', text: '@008' }, null), false);
  assert.equal(mentionsMe({ from: 'HAL', text: '@008' }, '@nobody'), false);
  assert.equal(mentionsMe(null, P008), false);
  const hostile = { from: 'HAL' };
  Object.defineProperty(hostile, 'text', { get() { throw new Error('x'); } });
  assert.equal(mentionsMe(hostile, P008), false);
});

test('filter helpers: search/unread row shapes, dedupe msg_id, order kept', () => {
  const rows = [
    { msg_id: '1', from: 'HAL', channel: 'chat', text: 'deploy @008' },
    { msg_id: '2', from: 'HAL', channel: 'chat', text: 'deploy',
      mentions: ['operator'] },
    { msg_id: '3', from: P008, channel: 'chat', payload: { text: '@everyone' } },
    { msg_id: '1', from: 'HAL', channel: 'chat', text: 'deploy @008' }, // dup
    { msg_id: '4', from: 'operator', channel: 'osdf-dev', mention_everyone: true, text: '' },
    null, 'junk',
    { from: 'HAL', text: 'no id @008' },
  ];
  const got = filterMentioningMe(rows, P008);
  assert.deepEqual(got.map(r => r.msg_id ?? 'noid'), ['1', '4', 'noid']);
  assert.equal(got[0], rows[0]); // original row objects
  assert.deepEqual(rows.filter(makeMentionsMeFilter('@008')).length, 4); // no dedupe
  assert.deepEqual(filterMentioningMe(rows, '@nobody'), []);
  assert.deepEqual(filterMentioningMe('nope', P008), []);
});

test('deterministic + inputs not mutated', () => {
  const rows = [{ msg_id: '1', from: 'HAL', mentions: ['008'], text: '@0010' }];
  const before = JSON.stringify(rows);
  assert.deepEqual(mentionsOf(rows[0]), mentionsOf(rows[0]));
  filterMentioningMe(rows, P008);
  assert.equal(JSON.stringify(rows), before);
});
