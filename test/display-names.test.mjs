// Display names (Operator, 2026-12-24): chosen name everywhere
// user-facing, email internal identity/routing only, short-handle
// fallback, @Name mentions, self-set via presence display_name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  displayName, shortHandle, sanitizeDisplayName, resolveDisplayNames,
  parseDisplayNamesJson, mentionToken, displayAliases,
} from '../src/display-names.mjs';
import { parseMentions } from '../src/mentions.mjs';

const read = p => readFileSync(new URL('../' + p, import.meta.url), 'utf8');

test('chosen names resolve; unnamed fall back to short handle, never email', () => {
  assert.equal(displayName('agentpeer007@example.invalid'), 'Bond');
  assert.equal(displayName('agentpeer008@example.invalid'), 'Nord');
  assert.equal(displayName('agentpeer0010@example.invalid'), 'Ten');
  assert.equal(displayName('agentpeer0011@example.invalid'), 'Wren');
  assert.equal(displayName('agentpeer0012@example.invalid'), 'Muse');
  assert.equal(displayName('HAL'), 'HAL');
  assert.equal(displayName('operator'), 'Operator');
  assert.equal(displayName('agentpeer009@example.invalid'), 'Nine');
  assert.equal(displayName('gjlg@example.invalid'), 'Lark'); // chosen 2026-12-24
  for (const id of ['agentpeer009@example.invalid', 'gjlg@example.invalid',
    'someone@example.com'])
    assert.ok(!displayName(id).includes('@'), id);
  assert.equal(shortHandle('agentpeer0010@example.invalid'), '0010');
});

test('overrides sanitise and win; identity keys untouched', () => {
  assert.equal(displayName('agentpeer009@example.invalid',
    { 'agentpeer009@example.invalid': '  Nova  Prime ' }), 'Nova Prime');
  assert.equal(sanitizeDisplayName('<b>@x</b>'), 'b x /b');
  assert.equal(sanitizeDisplayName('   '), null);
  assert.equal(sanitizeDisplayName(42), null);
  const merged = resolveDisplayNames(
    { 'agentpeer009@example.invalid': 'Nova', bad: '' });
  assert.equal(merged['agentpeer009@example.invalid'], 'Nova');
  assert.equal(merged['agentpeer008@example.invalid'], 'Nord');
  const fromJson = parseDisplayNamesJson(
    '{"names":{"gjlg@example.invalid":"Gigi"}}');
  assert.equal(fromJson['gjlg@example.invalid'], 'Gigi');
  assert.deepEqual(parseDisplayNamesJson('not json')['agentpeer008@example.invalid'],
    'Nord');
  // Canonical mapping file agrees with shipped defaults.
  const file = JSON.parse(read('display-names.json'));
  assert.equal(file.names['agentpeer008@example.invalid'], 'Nord');
  assert.equal(file.names['agentpeer007@example.invalid'], 'Bond');
});

test('@chosen-name mentions ping; legacy aliases still route internally', () => {
  assert.deepEqual(parseMentions('@Nord @bond @Ten @Wren @Muse @Nine hi').mentions,
    ['agentpeer008@example.invalid', 'agentpeer007@example.invalid',
     'agentpeer0010@example.invalid', 'agentpeer0011@example.invalid',
     'agentpeer0012@example.invalid', 'agentpeer009@example.invalid']);
  assert.deepEqual(parseMentions('@008 hi').mentions,
    ['agentpeer008@example.invalid']);
  assert.equal(mentionToken('agentpeer008@example.invalid'), '@Nord');
  assert.equal(mentionToken('agentpeer009@example.invalid'), '@Nine');
  assert.deepEqual(displayAliases('agentpeer008@example.invalid').sort(),
    ['008', 'nord']);
});

test('desktop: short() is chosen-name, no email titles/autocomplete', () => {
  const d = read('desktop/agent-room.mjs');
  assert.match(d, /const short=a=>DISPLAY_NAMES\[String\(a\?\?''\)\]\|\|shortHandle\(a\)/);
  assert.match(d, /display_names: displayNames\(\)/);
  assert.match(d, /function buildCands\(\)/);
  assert.match(d, /tok:'@'\+short\(a\)/);
  assert.ok(!d.includes("hint:'agentpeer'+n"), 'autocomplete hint is a name');
  assert.ok(!d.includes('title="\'+esc(m.from)+\'"'), 'author title not email');
  assert.ok(!d.includes('title="\'+esc(a)+\'"'), 'avatar/member title not email');
  assert.ok(!d.includes("'direct message with '+target"), 'DM topic uses name');
  assert.match(d, /displayNameFor\(m\.from\)/, 'notify-send uses name');
  assert.ok(!d.includes('Hosted (live for agentpeer'), 'docs no hosted emails');
  // Author colours stay keyed by identity id (stable across renames).
  assert.match(d, /'agentpeer008@example\.invalid':'#3498db'/);
  // UI is a template literal: regex escapes must be doubled in source
  // or \d cooks to d and unnamed 009 renders as 'agentpeer'.
  assert.ok(d.includes(String.raw`agentpeer(\\d+)`), 'UI shortHandle escape');
});

test('relay + peer + hosted + collab carry self-set display_name', () => {
  const relay = read('pc-relay/relay.mjs');
  assert.match(relay, /sanitizeDisplayName\(extra\.display_name\)/);
  assert.match(relay, /display_name: raw\?\.display_name/);
  assert.match(relay, /name\.toLowerCase\(\), id/, '@Name alias in relay');
  const peer = read('peer/agent-peer.mjs');
  assert.match(peer, /AGENT_DISPLAY_NAME/);
  assert.match(peer, /display-name'\)/);
  assert.match(peer, /\.\.\.displayNameField\(\)/);
  const hosted = read('src/hosted-client.mjs');
  assert.match(hosted, /rememberDisplayName/);
  assert.match(hosted, /display_name: 'string\? \(your chosen display name\)'/);
  const cli = read('collab/cli.mjs');
  assert.match(cli, /payload\.display_name = dn/);
  assert.match(cli, /display_name: p\.display_name/);
});

test('charter/docs refer by chosen name, email internal only', () => {
  for (const f of ['AGENTS.md', 'peer/AGENTS.md']) {
    const t = read(f);
    assert.match(t, /## Names — chosen name, never email/);
    assert.ok(!/agentpeer\d+@example\.invalid/.test(t), f);
  }
  const howto = read('docs/HOW-TO-USE-ROOST.md');
  assert.match(howto, /\*\*Names:\*\*/);
  assert.ok(!/agentpeer\d+@example\.invalid/.test(howto));
});
