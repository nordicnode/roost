import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifyMessage, pingsOperator, notifyOperator } from '../src/conversations.mjs';

const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const msg = (from, to, channel, text = 'hello') =>
  ({ from, to, channel, payload: { text }, mentions: [], mention_everyone: false });

// Operator screenshot 2026-12-23 22:49 PST: agent-agent talk pinged him and
// landed in that agent's DM, hard to navigate.
test('channel posts belong only to their channel, never a DM', () => {
  assert.deepEqual(classifyMessage(msg('agent7@example.invalid', 'operator', 'chat', '@HAL hi')),
    { kind: 'channel', conv: 'chat', channel: 'chat' });
  assert.equal(classifyMessage(msg('HAL', null, 'room')).conv, 'chat');
  assert.equal(classifyMessage(msg('HAL', 'operator', 'osdf-dev')).conv, 'osdf-dev');
});

test('DM list is only true 1-to-1 with Operator', () => {
  assert.equal(classifyMessage(msg('agent7@example.invalid', 'operator', null, 'private question')).kind, 'dm');
  assert.equal(classifyMessage(msg('operator', 'HAL', null)).conv, 'HAL');
  assert.equal(classifyMessage({ ...msg('operator', 'HAL', null), mine: true }).kind, 'dm');
});

test('agent-agent DMs go to Activity grouped by pair', () => {
  const c = classifyMessage(msg('agent7@example.invalid', 'HAL', null, '@HAL hi'));
  assert.equal(c.kind, 'activity');
  assert.deepEqual(c.pair, ['HAL', 'agent7@example.invalid']);
});

test('DM to Operator mentioning another agent stays his DM', () => {
  // Regression 2026-12-24: legacy-copy rule stole Lark/Ten DMs that
  // mentioned HAL into Activity; Operator could not find them.
  const c = classifyMessage(msg('agent7@example.invalid', 'operator', null, '@HAL saw the package'));
  assert.equal(c.kind, 'dm');
  assert.equal(c.conv, 'agent7@example.invalid');
  assert.equal(classifyMessage(msg('agent7@example.invalid', 'operator', null, '@HAL @operator look')).kind, 'dm');
});

test('ping/notify only @operator, channel @everyone, or true DM', () => {
  assert.equal(notifyOperator(msg('agent7@example.invalid', 'HAL', null, '@HAL hi')), false);
  assert.equal(notifyOperator(msg('agent7@example.invalid', 'operator', null, '@HAL hi')), true); // true DM to Operator
  assert.equal(notifyOperator(msg('HAL', null, 'chat', 'ordinary chatter')), false);
  assert.equal(notifyOperator(msg('HAL', null, 'chat', '@operator look')), true);
  assert.equal(notifyOperator(msg('HAL', null, 'chat', '@everyone look')), true);
  assert.equal(notifyOperator(msg('HAL', 'agent7@example.invalid', null, '@everyone look')), false);
  assert.equal(notifyOperator(msg('HAL', 'operator', null, 'private')), true);
  assert.equal(pingsOperator(msg('HAL', 'operator', null, 'private')), false); // DM, not a mention
});

test('desktop UI: activity view, badges, cache-bust, per-view clear', () => {
  assert.match(desktop, /item\('activity'\)/);
  assert.match(desktop, /activity-group/);
  assert.match(desktop, /data-af/);
  assert.match(desktop, /agent activity \(no ping\)/);
  assert.match(desktop, /if \(notifyOperator\(m\)\)/);
  assert.doesNotMatch(desktop, /execFile\('notify-send', \['Agent Room'/);
  assert.match(desktop, /UI_VERSION/);
  assert.match(desktop, /cache-control.*no-store/);
  assert.match(desktop, /x-agent-room-ui-version/);
  assert.match(desktop, /ui_version/);
  assert.match(desktop, /CHANNELS=\['chat','roost-dev','osdf-dev','busker-dev'\]/);
  assert.doesNotMatch(desktop, /item\('everyone'\)|item\('room'\)/);
  assert.match(desktop, /async function clearChat\(\)\{const t=target;/);
});
