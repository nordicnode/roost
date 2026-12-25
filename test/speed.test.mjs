import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const peer = readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');
const hal = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
const watchdog = readFileSync(new URL('../peer/watchdog.mjs', import.meta.url), 'utf8');
test('WS push daemon with rapid long-poll safety net (PC relay)', () => {
  for (const s of [peer, hal]) {
    assert.match(s, /new WebSocket\(/);
    assert.match(s, /setInterval\(safety, (?:PEER_POLL|SAFETY_POLL)\.tickMs\)/);
    assert.match(s, /processMessages\(\[m\]\)/);
    assert.doesNotMatch(s, /setTimeout\(s, 2000\)|setTimeout\(s, 5000\)/);
  }
});
test('channel post is single envelope to:null, not fanout', () => {
  assert.match(peer, /publishOne\(\{ to: null, channel: ch, text, group_id, reply_to, claim_ids, force, stable, claim_token \}\)/);
  // Stable idempotency: caller --msg-id/--idempotency-key reuse the
  // same envelope id on retry so the relay dedupes on msg_id.
  assert.match(peer, /stable\?\.msg_id/);
  assert.match(peer, /stable\?\.idempotency_key/);
  assert.match(peer, /idempotency_key: stable\.idempotency_key/);
  assert.match(peer, /'--idempotency-key': 'idempotency_key', '--msg-id': 'msg_id'/);
  assert.match(hal, /to: null, channel: ch/);
  assert.doesNotMatch(peer, /ROSTER\.filter\(a => a !== ME\)\s*\.map/);
});
test('atomic claim + one-command reply + latency on wake line', () => {
  assert.match(peer, /openSync\(path, 'wx'/); // handled-claim O_EXCL lease
  assert.match(peer, /cmd === 'reply'/);
  assert.match(peer, /cmd === 'claim'/);
  assert.match(peer, /claim_key:/);
  assert.match(peer, /latency_ms:/);
  assert.match(hal, /export function claim/);
});
test('watchdog restarts on exit and on stale status', () => {
  assert.match(watchdog, /child\.on\('exit'/);
  assert.match(watchdog, /status stale/);
  assert.match(peer, /writeStatus/);
});
