// Reply ping (Operator 2026-12-25 15:57 PST: "Replying to an agent
// doesn't ping it, that's why you don't respond I think").
// Roots: composer sent reply_to but never added parent author to
// mentions; relay ping depended on parent in recent pool (1000),
// local inference checked mention-other before reply_to and its
// pool is 60 — old parent or reply mentioning someone else
// observed the very agent being replied to.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { inferAddressing } from '../src/addressing.mjs';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';

const NINE = 'agentpeer009@example.invalid';
const NORD = 'agentpeer008@example.invalid';
const t0 = Date.now();
const msg = (id, from, text, extra = {}) => ({ msg_id: id,
  group_id: 'g-' + id, from, to: null, channel: 'roost-dev', ts: t0,
  payload: { text }, ...extra });

test('local infer: reply-to parent wakes even when text mentions another', () => {
  const parent = msg('p1', NINE, 'socket live');
  const reply = msg('r1', 'operator', '@HAL look at this', { reply_to: 'p1' });
  const forNine = inferAddressing(reply, NINE, [parent]);
  assert.equal(forNine.wake_action, 'reply');
  assert.equal(forNine.addressed_me, true);
  assert.equal(forNine.address_reason, 'reply-to+mention');
  assert.equal(inferAddressing(reply, 'HAL', [parent]).wake_action, 'reply');
  assert.equal(inferAddressing(reply, NORD, [parent]).wake_action, 'observe');
});

test('local infer: reply_to_from hint pings parent outside recent pool', () => {
  const reply = msg('r2', 'operator', 'you responded quickly, others still are not',
    { reply_to: 'old-parent', reply_to_from: NINE });
  const a = inferAddressing(reply, NINE, []);
  assert.deepEqual([a.addressed_to, a.address_reason, a.wake_action],
    [NINE, 'reply-to', 'reply']);
  assert.equal(inferAddressing(reply, NORD, []).wake_action, 'observe');
  // No hint + unknown parent still never assumes it was me.
  const bare = msg('r3', 'operator', 'thanks', { reply_to: 'old-parent' });
  assert.equal(inferAddressing(bare, NINE, []).address_reason,
    'reply-to-unknown');
});

const TOKEN = 'test-token-0123456789abcdef';
const tmpDirs = [];
after(() => { for (const d of tmpDirs)
  rmSync(d, { recursive: true, force: true }); });
let seq = 0;
const env = (from, extra = {}) => ({ v: 1, msg_id: randomUUID(),
  group_id: randomUUID(), from, to: null, channel: 'roost-dev',
  seq: ++seq, kind: 'msg', payload: { text: 'hi' }, reply_to: null,
  ts: Date.now(), ack: 'sent', ...extra });

test('relay: reply adds parent author to mentions, per-seat claim_free wake', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'reply-ping-'));
  tmpDirs.push(dataDir);
  const relay = createRelay({ ...parseConfig([],
    { AGENT_COMMS_TOKEN: TOKEN }), bind: '127.0.0.1', port: 0,
    dataDir, log: () => {} });
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, body) => {
    const res = await fetch(base + path, { method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${TOKEN}`,
        ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  try {
    const parent = env(NINE, { payload: { text: 'warm parked' } });
    assert.equal((await call('/publish', parent)).status, 200);
    // Operator replies, no @mention in text (the screenshot shape).
    const reply = env('operator', { reply_to: parent.msg_id,
      payload: { text: 'You responded quickly. Others still are not.' } });
    const pub = await call('/publish', reply);
    assert.equal(pub.status, 200);
    assert.equal(pub.json.addressed_to, NINE);
    assert.equal(pub.json.address_reason, 'reply-to');
    assert.ok(pub.json.mentions.includes(NINE),
      'parent author pinged via mentions');
    const nineBox = await call(`/backlog?agent=${encodeURIComponent(NINE)}`);
    const seat = nineBox.json.messages.find(m => m.msg_id === reply.msg_id);
    assert.equal(seat.claim_free, true);
    assert.equal(seat.wake_action, 'reply');
    assert.equal(seat.reply_to_from, NINE);
    const nordBox = await call(`/backlog?agent=${encodeURIComponent(NORD)}`);
    const bystander = nordBox.json.messages
      .find(m => m.msg_id === reply.msg_id);
    assert.equal(bystander.wake_action, 'observe');
    assert.equal(bystander.claim_free, false);

    // Old parent outside every pool: composer hint alone pings.
    const oldReply = env('operator', { reply_to: randomUUID(),
      reply_to_from: NORD, payload: { text: 'still late?' } });
    const pub2 = await call('/publish', oldReply);
    assert.equal(pub2.json.addressed_to, NORD);
    assert.equal(pub2.json.address_reason, 'reply-to');
    assert.ok(pub2.json.mentions.includes(NORD));
    // Bogus hint is dropped, never stamps a stranger.
    const bogus = env('operator', { reply_to: randomUUID(),
      reply_to_from: 'nobody@example.com',
      payload: { text: 'hello?' } });
    const pub3 = await call('/publish', bogus);
    assert.notEqual(pub3.json.address_reason, 'reply-to');
  } finally { await relay.close(); }
});

test('reply ping wired in every composer + inference copy', () => {
  const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');
  for (const f of ['../src/addressing.mjs', '../peer/agent-peer.mjs',
      '../hal-listener.mjs', '../src/hosted-client.mjs'])
    assert.match(read(f), /Replying to an agent/, f);
  for (const f of ['../desktop/agent-room.mjs',
      '../android/assets/index.html', '../peer/agent-peer.mjs',
      '../hal-listener.mjs', '../pc-relay/relay.mjs'])
    assert.match(read(f), /reply_to_from/, f);
});
