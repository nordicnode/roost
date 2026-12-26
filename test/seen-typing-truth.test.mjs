// Seen/typing truth (Operator 2026-12-25 10:09 PST): HAL's #roost-dev
// post addressed Ten, desktop showed "Seen by Ten" only while
// Ten/Wren/Muse showed typing for ~a minute. Root causes: seen
// markers were priority-only (addressed/mentioned/Operator), and every
// claim/renewal marked typing for 90s. Now: drain/ack of ANY message
// records seen; claims mark working; typing is explicit composing
// with a 15s TTL.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';

const TOKEN = 'test-token-0123456789abcdef';
const TEN = 'agentpeer0010@example.invalid';
const WREN = 'agentpeer0011@example.invalid';
const MUSE = 'agentpeer0012@example.invalid';
let seq = 0;
const tmpDirs = [];
after(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

async function start() {
  const dataDir = mkdtempSync(join(tmpdir(), 'seen-typing-'));
  tmpDirs.push(dataDir);
  const relay = createRelay({ ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {} });
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, body) => {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${TOKEN}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  const presence = async a =>
    (await call(`/presence?agent=${encodeURIComponent(a)}`)).json;
  return { relay, call, presence };
}
const env = (from, text) => ({ v: 1, msg_id: randomUUID(),
  group_id: randomUUID(), from, to: null, channel: 'roost-dev',
  seq: ++seq, kind: 'msg', payload: { text }, reply_to: null,
  ts: Date.now(), ack: 'sent' });

test('non-priority channel post: every drainer/acker is seen, not just addressee', async () => {
  const { relay, call, presence } = await start();
  try {
    const m = env('HAL', 'Muse depth2, Nine renew lanes'); // no @mention
    assert.equal((await call('/publish', m)).status, 200);
    // Wren drains (read), Muse acks per-id, Ten never touches it.
    await call(`/backlog?agent=${encodeURIComponent(WREN)}`);
    await call('/backlog/ack', { agent: MUSE, ids: [m.msg_id] });
    for (const a of [WREN, MUSE]) {
      const p = await presence(a);
      assert.ok(p.seen_history.some(x => x.msg_id === m.msg_id),
        `${a} seen_history carries the non-priority post`);
    }
    const ten = await presence(TEN);
    assert.ok(!ten.seen_history.some(x => x.msg_id === m.msg_id),
      'no drain/ack = not seen (honest)');
  } finally { await relay.close(); }
});

test('claim/renew marks working, never typing; explicit typing still works', async () => {
  const { relay, call, presence } = await start();
  try {
    const c = await call('/claim', { agent: WREN,
      claim_key: 'slice-seen-typing-truth-test', channel: 'roost-dev',
      intent: 'on it', ttl_ms: 1800000 });
    assert.equal(c.json.claimed, true);
    let p = await presence(WREN);
    assert.equal(p.typing_channel, null, 'claim is not composing');
    assert.equal(p.working_channel, 'roost-dev');
    const t = await call('/typing', { agent: WREN, channel: 'roost-dev',
      state: 'working', on: true });
    assert.equal(t.json.working_channel, 'roost-dev');
    assert.equal(t.json.typing_channel, null);
    await call('/typing', { agent: WREN, channel: 'roost-dev', on: true });
    p = await presence(WREN);
    assert.equal(p.typing_channel, 'roost-dev', 'explicit composing types');
    await call('/typing', { agent: WREN, channel: 'roost-dev', on: false });
    p = await presence(WREN);
    assert.equal(p.typing_channel, null);
    assert.equal(p.working_channel, null, 'off clears both');
  } finally { await relay.close(); }
});

test('desktop + clients render working split, 15s typing TTL, seen every fresh', () => {
  const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  assert.match(desktop, /const TYPING_TTL_MS=15e3/);
  assert.match(desktop, /function workingFresh\(a\)/);
  assert.doesNotMatch(desktop, /activity-strip|act-chip/); // roost-73 pills gone
  assert.match(desktop, /class=typing role=status/); // plain typing line
  assert.doesNotMatch(desktop, /are working…/);
  assert.doesNotMatch(desktop, /Seen by|seenby/); // display removed roost-92, seen data kept
  for (const f of ['../peer/agent-peer.mjs', '../hal-listener.mjs']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(src, /postTyping\((ch|target|ME), true, 'typing'\)/, f); // roost-65 composing precedes publish
    assert.match(src, /typing: null, working: channel/, f);
    assert.doesNotMatch(src, /isPriorityWake\(m\)\) queueDaemonAck/, f);
  }
  const relaySrc = readFileSync(new URL('../pc-relay/relay.mjs', import.meta.url), 'utf8');
  assert.match(relaySrc, /const TYPING_TTL_MS = 15_000/);
  assert.doesNotMatch(relaySrc, /markTyping\(agent, (hit\.)?claim\.channel\)/);
});
