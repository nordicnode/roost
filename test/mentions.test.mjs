import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseMentions, mentionsOf, mentionsMe } from '../src/mentions.mjs';

const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const peer = readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');
const hal = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
const worker = readFileSync(new URL('../worker/relay-worker.mjs', import.meta.url), 'utf8');

test('parse @HAL/@operator/@everyone/full email/handle/short number', () => {
  assert.deepEqual(parseMentions('@HAL hi'), { mentions: ['HAL'], everyone: false });
  assert.deepEqual(parseMentions('yo @operator'), { mentions: ['operator'], everyone: false });
  assert.deepEqual(parseMentions('@everyone standup'), { mentions: [], everyone: true });
  assert.deepEqual(parseMentions('@agentpeer008@example.invalid ping'),
    { mentions: ['agentpeer008@example.invalid'], everyone: false });
  assert.deepEqual(parseMentions('@agentpeer0010 and @012? no @0012!'),
    { mentions: ['agentpeer0010@example.invalid', 'agentpeer0012@example.invalid'], everyone: false });
  assert.deepEqual(parseMentions('@gjlg @007'), { mentions: ['gjlg@example.invalid', 'agentpeer007@example.invalid'], everyone: false });
  assert.deepEqual(parseMentions('email me at bob@example.com, no ping'), { mentions: [], everyone: false });
  assert.deepEqual(parseMentions('@HAL @HAL @everyone @all'), { mentions: ['HAL'], everyone: true });
});

test('mentionsOf unions validated metadata with text, drops non-roster', () => {
  const m = { from: 'operator', mentions: ['HAL', 'evil@x.com'], mention_everyone: false,
    payload: { text: '@008 hi' } };
  assert.deepEqual(mentionsOf(m), { mentions: ['agentpeer008@example.invalid', 'HAL'], everyone: false });
  assert.equal(mentionsMe(m, 'HAL'), true);
  assert.equal(mentionsMe(m, 'agentpeer009@example.invalid'), false);
  assert.equal(mentionsMe({ from: 'HAL', payload: { text: '@everyone' } }, 'HAL'), false); // never self-ping
  assert.equal(mentionsMe({ from: 'HAL', payload: { text: '@everyone' } }, 'operator'), true);
});

test('peer + HAL: ping wakes immediately even if stale, dedupe first, no canned ack', () => {
  for (const src of [peer, hal]) {
    assert.match(src, /mentionsMe\(m, ME\)/);
    assert.match(src, /priority: m\._mention \? 'mention' : isPriorityWake\(m\) \? 'priority' : 'normal'/);
    assert.match(src, /mention_wakes/);
    assert.match(src, /canned_acks: 0/);
    // dedupe accept() runs before mention classification in poll loop
    assert.ok(src.indexOf('if (!accept(m))') < src.indexOf('mentionsMe(m, ME)'));
  }
  assert.match(peer, /mentions, mention_everyone: everyone/);
  assert.match(hal, /mentions, mention_everyone: everyone/);
});

test('worker validates/normalizes mention metadata, backlog preserved', () => {
  assert.match(worker, /const men = mentionsOf\(e\); e\.mentions = men\.mentions; e\.mention_everyone = men\.everyone;/);
  assert.match(worker, /backlog:\$\{t\}/);
});

test('desktop: mention metadata, urgent notify, badges, inbox, highlight, autocomplete, jump', () => {
  assert.match(desktop, /mentions, mention_everyone: everyone/);
  assert.match(desktop, /notify-send', \['-u', 'critical', 'Roost ping'/);
  assert.match(desktop, /mention-badge/);
  assert.match(desktop, /item\('mentions'\)/);
  assert.match(desktop, /hiMentions/);
  assert.match(desktop, /mention-me/);
  assert.match(desktop, /pingsMe\(m\)\?'pinged'/);
  assert.match(desktop, /id=ac/);
  assert.match(desktop, /acPick/);
  assert.match(desktop, /scrollIntoView\(\{block:'center'\}\)/);
});
