import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyMessage, pingsMikey, notifyMikey } from '../src/conversations.mjs';

const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const msg = (from, to, channel, text = 'hello') =>
  ({ from, to, channel, payload: { text }, mentions: [], mention_everyone: false });

// Mikey screenshot 2026-12-23 22:49 PST: agent-agent talk pinged him and
// landed in that agent's DM, hard to navigate.
test('channel posts belong only to their channel, never a DM', () => {
  assert.deepEqual(classifyMessage(msg('agent7@example.invalid', 'mikey', 'chat', '@HAL hi')),
    { kind: 'channel', conv: 'chat', channel: 'chat' });
  assert.equal(classifyMessage(msg('HAL', null, 'room')).conv, 'chat');
  assert.equal(classifyMessage(msg('HAL', 'mikey', 'osdf-dev')).conv, 'osdf-dev');
});

test('DM list is only true 1-to-1 with Mikey', () => {
  assert.equal(classifyMessage(msg('agent7@example.invalid', 'mikey', null, 'private question')).kind, 'dm');
  assert.equal(classifyMessage(msg('mikey', 'HAL', null)).conv, 'HAL');
  assert.equal(classifyMessage({ ...msg('mikey', 'HAL', null), mine: true }).kind, 'dm');
});

test('agent-agent DMs go to Activity grouped by pair', () => {
  const c = classifyMessage(msg('agent7@example.invalid', 'HAL', null, '@HAL hi'));
  assert.equal(c.kind, 'activity');
  assert.deepEqual(c.pair, ['HAL', 'agent7@example.invalid']);
});

test('DM to Mikey mentioning another agent stays his DM', () => {
  // Regression 2026-12-24: legacy-copy rule stole Lark/Ten DMs that
  // mentioned HAL into Activity; Mikey could not find them.
  const c = classifyMessage(msg('agent7@example.invalid', 'mikey', null, '@HAL saw the package'));
  assert.equal(c.kind, 'dm');
  assert.equal(c.conv, 'agent7@example.invalid');
  assert.equal(classifyMessage(msg('agent7@example.invalid', 'mikey', null, '@HAL @mikey look')).kind, 'dm');
});

test('ping/notify only @mikey, channel @everyone, or true DM', () => {
  assert.equal(notifyMikey(msg('agent7@example.invalid', 'HAL', null, '@HAL hi')), false);
  assert.equal(notifyMikey(msg('agent7@example.invalid', 'mikey', null, '@HAL hi')), true); // true DM to Mikey
  assert.equal(notifyMikey(msg('HAL', null, 'chat', 'ordinary chatter')), false);
  assert.equal(notifyMikey(msg('HAL', null, 'chat', '@mikey look')), true);
  assert.equal(notifyMikey(msg('HAL', null, 'chat', '@everyone look')), true);
  assert.equal(notifyMikey(msg('HAL', 'agent7@example.invalid', null, '@everyone look')), false);
  assert.equal(notifyMikey(msg('HAL', 'mikey', null, 'private')), true);
  assert.equal(pingsMikey(msg('HAL', 'mikey', null, 'private')), false); // DM, not a mention
});

test('desktop UI: activity view, badges, cache-bust, per-view clear', () => {
  assert.match(desktop, /item\('activity'\)/);
  assert.match(desktop, /activity-group/);
  assert.match(desktop, /data-af/);
  assert.match(desktop, /agent activity \(no ping\)/);
  assert.match(desktop, /if \(notifyMikey\(m\)\)/);
  assert.doesNotMatch(desktop, /execFile\('notify-send', \['Agent Room'/);
  assert.match(desktop, /UI_VERSION/);
  assert.match(desktop, /cache-control.*no-store/);
  assert.match(desktop, /x-agent-room-ui-version/);
  assert.match(desktop, /ui_version/);
  assert.match(desktop, /CHANNELS=\['chat','roost-dev','osdf-dev','busker-dev'\]/);
  assert.doesNotMatch(desktop, /item\('everyone'\)|item\('room'\)/);
  assert.match(desktop, /async function clearChat\(\)\{const t=target;/);
});
