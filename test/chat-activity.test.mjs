// Chat activity truth (Operator 2026-12-25 12:12 PST screenshot):
// 1. Reply-quote click jumps to the original (history fetch if the
//    parent fell out of the rendered window) with a back pill.
// 2. Typing unreliable: claim_free wakes got NO machine typing and
//    send/reply never signalled composing, so replies appeared out
//    of nowhere; desktop presence lagged up to 7s (5s cache + 2s
//    timer). Now daemon types on addressed wake, send refreshes
//    typing after dedupe guards and before publish, relay pushes
//    presence changes instantly over WS/SSE.
// 3. "Ten, Wren, Muse are working…" said nothing: claim renewals
//    lit working for 90s. Renewals no longer mark working; footer
//    is per-agent activity chips, member list shows typing-where /
//    working-on-what / ready / idle.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';
import { desktopVersion, relayVersion } from './helpers/hygiene.mjs';

const TOKEN = 'test-token-0123456789abcdef';
const TEN = 'agentpeer0010@example.invalid';
let seq = 0;
const tmpDirs = [];
after(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

async function start() {
  const dataDir = mkdtempSync(join(tmpdir(), 'chat-activity-'));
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
  return { relay, call, presence, base };
}
const env = (from, text, reply_to = null) => ({ v: 1, msg_id: randomUUID(),
  group_id: randomUUID(), from, to: null, channel: 'roost-dev',
  seq: ++seq, kind: 'msg', payload: { text }, reply_to,
  ts: Date.now() + seq, ack: 'sent' });

test('history msg_id lookup returns parent + same-conversation context', async () => {
  const { relay, call } = await start();
  try {
    const parent = env('HAL', 'original message');
    const other = env(TEN, 'unrelated chatter');
    const reply = env(TEN, 'replying to HAL', parent.msg_id);
    for (const m of [parent, other, reply])
      assert.equal((await call('/publish', m)).status, 200);
    const r = await call(`/history?agent=operator&msg_id=${parent.msg_id}`);
    assert.equal(r.status, 200);
    assert.ok(r.json.messages.some(m => m.msg_id === parent.msg_id),
      'parent returned for quote jump');
    assert.ok(r.json.messages.some(m => m.msg_id === reply.msg_id),
      'context neighbours returned');
    const miss = await call(`/history?agent=operator&msg_id=${randomUUID()}`);
    assert.equal(miss.status, 404);
    const denied = await call(`/history?agent=${encodeURIComponent(TEN)}&msg_id=${parent.msg_id}`);
    assert.equal(denied.status, 403, 'history stays Operator-only');
  } finally { await relay.close(); }
});

test('claim renewal does not mark working; new claim does', async () => {
  const { relay, call, presence } = await start();
  try {
    const c1 = await call('/claim', { agent: TEN,
      claim_key: 'slice-chat-activity-test', channel: 'roost-dev',
      intent: 'chat activity', ttl_ms: 1800000 });
    assert.equal(c1.json.claimed, true);
    let p = await presence(TEN);
    assert.equal(p.working_channel, 'roost-dev', 'new claim = working');
    await call('/typing', { agent: TEN, channel: 'roost-dev', on: false });
    p = await presence(TEN);
    assert.equal(p.working_channel, null);
    const c2 = await call('/claim', { agent: TEN,
      claim_key: 'slice-chat-activity-test', channel: 'roost-dev',
      intent: 'chat activity', ttl_ms: 1800000 });
    assert.equal(c2.json.renewed, true);
    p = await presence(TEN);
    assert.equal(p.working_channel, null,
      'parked renewal must not light working');
    assert.equal(p.typing_channel, null);
  } finally { await relay.close(); }
});

test('desktop: quote jump, back pill, no bottom pills, member truth', () => {
  const d = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  assert.ok(d.includes(`UI_VERSION = '${desktopVersion()}'`));
  assert.match(d, /data-jump=/);
  assert.match(d, /async function jumpToMessage\(id,fromId\)/);
  assert.match(d, /\/api\/message\?id=/);
  assert.match(d, /jumpback-pill/);
  assert.doesNotMatch(d, /activity-strip|act-chip/,
    'bottom pills removed roost-73, ledger owns working truth');
  assert.match(d, /class=typing role=status/, 'plain typing line only');
  assert.ok(d.includes("' typing…</div>'"));
  assert.doesNotMatch(d, /are working…/);
  assert.match(d, /ready · holding/);
  assert.doesNotMatch(d, /parked · /, 'Parked label retired roost-77');
  assert.match(d, /typing in /);
  assert.match(d, /kind === 'presence'/, 'instant presence frame handled');
  assert.match(d, /presenceMs: 1000/);
});

test('clients: claim_free types, send typing precedes publish', () => {
  const peer = readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');
  assert.match(peer, /claim-free-typing/);
  assert.doesNotMatch(peer, /skip\('claim-free-reply'\)/);
  assert.match(peer, /if \(!isFile\) await postTyping\(channel \|\| ME, true, 'typing'\);/);
  const hal = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
  assert.match(hal, /await postTyping\(ch, true, 'typing'\);/);
  assert.match(hal, /await postTyping\(ME, true, 'typing'\);/);
  const relay = readFileSync(new URL('../pc-relay/relay.mjs', import.meta.url), 'utf8');
  assert.ok(relay.includes(`RELAY_VERSION = '${relayVersion()}'`));
  assert.match(relay, /kind: 'presence', agent/);
  assert.match(relay, /claim\.channel && !renewed/);
});
