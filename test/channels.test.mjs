import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CHANNELS, normalizeChannel, isChannel } from '../src/channels.mjs';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const desktop = read('../desktop/agent-room.mjs');
const peer = read('../peer/agent-peer.mjs');
const hal = read('../hal-listener.mjs');
const worker = read('../worker/relay-worker.mjs');
const agents = read('../AGENTS.md');
const peerAgents = read('../peer/AGENTS.md');
const pcRelay = read('../pc-relay/relay.mjs');

// Operator 2026-12-23 22:23 PST: everyone+room pair dropped; #chat general,
// #osdf-dev + #busker-dev per project, communicate in appropriate channel.
test('channels are chat/roost-dev/osdf-dev/busker-dev, room/everyone alias chat', () => {
  assert.deepEqual(CHANNELS, ['chat', 'roost-dev', 'osdf-dev', 'busker-dev']);
  for (const a of ['room', 'everyone', 'general', 'all', '#chat', 'CHAT'])
    assert.equal(normalizeChannel(a), 'chat', a);
  assert.equal(normalizeChannel('#osdf-dev'), 'osdf-dev');
  assert.equal(normalizeChannel('osdf'), 'osdf-dev');
  assert.equal(normalizeChannel('busker'), 'busker-dev');
  assert.equal(normalizeChannel('#roost-dev'), 'roost-dev');
  assert.equal(normalizeChannel('roost'), 'roost-dev');
  assert.equal(normalizeChannel(null), null);
  assert.equal(normalizeChannel('random'), null);
  assert.ok(isChannel('chat') && !isChannel('room'));
});

test('worker canonicalizes channel, rejects unknown, backlogs roster', () => {
  // Legacy to:'room'/'everyone' with channel:null is a channel post to
  // the roster, not a DM to a non-agent backlog nobody drains.
  assert.match(worker, /normalizeChannel\(e\.to\)/);
  assert.match(worker, /e\.channel = normalizeChannel\(e\.channel\)/);
  assert.match(worker, /unknown channel/);
  assert.match(worker, /ROSTER\.filter\(a => a !== e\.from\)/);
});

test('peer + HAL publish --channel, wake carries normalized channel', () => {
  for (const src of [peer, hal]) {
    assert.match(src, /--channel/);
    assert.match(src, /effectiveChannel\(m\)/); // incl. legacy to:'room'
    assert.match(src, /osdf-dev/);
    assert.match(src, /busker-dev/);
  }
  assert.match(peer, /publishChannel/);
  assert.match(hal, /sendChannel/);
});

test('desktop sidebar channels, per-channel clear/unread/mention badges', () => {
  assert.match(desktop, /CHANNELS=\['chat','roost-dev','osdf-dev','busker-dev'\]/);
  assert.match(desktop, /CHANNELS\.map\(item\)/);
  assert.doesNotMatch(desktop, /item\('everyone'\)|item\('room'\)/);
  assert.match(desktop, /function clearConv/);
  assert.match(desktop, /state\.cleared/);
  assert.match(desktop, /data-channel/);
  // dedupe is content-scoped, channel/to ignored: legacy direct+room
  // copies collapse, distinct replies reusing a group_id still show.
  for (const src of [desktop, peer, hal]) {
    assert.match(src, /function dedupeKeys\(m\)/);
    assert.doesNotMatch(src, /g:\$\{m\.from\}:\$\{ch\}:/);
  }
});

test('AGENTS.md charter names channels + appropriate-channel rule', () => {
  for (const c of ['#chat', '#roost-dev', '#osdf-dev', '#busker-dev']) assert.ok(agents.includes(c), c);
  assert.match(agents, /Use the appropriate channel/);
  assert.match(agents, /wound down until Operator releases/);
});

test('roost-dev in every inline copy; charter copies identical', () => {
  for (const src of [desktop, peer, hal, worker, pcRelay])
    assert.match(src, /roost-dev/);
  assert.equal(peerAgents, agents);
  assert.match(agents, /Mention routing/);
  // No left icon rail (Operator 2026-12-24): #roost-dev is reached from
  // the sidebar channel list, not a rail button.
  assert.doesNotMatch(desktop, /data-rail/);
  assert.match(desktop, /CHANNELS=\['chat','roost-dev','osdf-dev','busker-dev'\]/);
});
