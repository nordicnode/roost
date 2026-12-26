import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const peer = readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');
const hal = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
const worker = readFileSync(new URL('../worker/relay-worker.mjs', import.meta.url), 'utf8');

// Regression 2026-12-23 21:53-21:55 PST: peers reported Everyone messages
// arrived channel:null (looked like DMs) and their client had no room
// publish path at all, so replies defaulted to DMs to Operator.
test('desktop channel post is one envelope to:null, never addressed copies', () => {
  // Addressing-context: addressed fanout copies (to:<each agent> +
  // channel) made Nine reply to a Operator post meant for Lark.
  assert.doesNotMatch(desktop, /envelope\(\{ to: a, channel,/);
  assert.match(desktop, /envelope\(\{ to: channel \? null : target, channel, kind: 'msg'/);
});
test('peer client can publish to a channel with shared group_id', () => {
  assert.match(peer, /publishChannel/);
  assert.match(peer, /--channel/);
  assert.match(peer, /channel: ch, text, group_id/);
});
test('HAL listener has explicit channel send, still no auto-reply', () => {
  assert.match(hal, /sendChannel/);
  assert.match(hal, /canned_acks: 0/);
});
test('desktop /clear is local persisted per-channel, relay untouched', () => {
  assert.ok(desktop.includes("'/clear'"));
  assert.match(desktop, /\/api\/clear/);
  assert.match(desktop, /function clearConv/);
  assert.match(desktop, /id=clear/);
});
test('worker room posts backlog full roster, addressed copies single target', () => {
  assert.match(worker, /ROSTER\.filter\(a => a !== e\.from\)/);
  assert.match(worker, /e\.to \? \[e\.to\]/);
});
