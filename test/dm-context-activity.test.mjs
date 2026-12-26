// DM/context/activity (slice-dm-context-activity, 2026-12-24):
// Operator screenshot: Activity showed only HAL<->Bond test DMs, no
// thread/context/addressee basis. Root causes pinned here: relay
// never stamped addressing, desktop composer had no reply UI (so
// reply_to was never set), Activity/Mentions composer silently
// posted to #chat, global slice(-300) dropped DM/Activity history,
// DM wake context was empty, recent-speaker read as medium truth.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';
import { inferAddressing, contextOf } from '../src/addressing.mjs';
import { annotateWake } from '../src/hosted-client.mjs';

const TOKEN = 'test-token-0123456789abcdef';
const BOND = 'agentpeer007@example.invalid';
const NORD = 'agentpeer008@example.invalid';
const LARK = 'gjlg@example.invalid';
const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));
let seq = 0;
const env = (from, extra = {}) => ({ v: 1, msg_id: randomUUID(),
  group_id: randomUUID(), from, to: null, channel: 'chat', seq: ++seq,
  payload: { text: 'hi' }, reply_to: null, ts: Date.now(), ack: 'sent',
  ...extra });

async function start() {
  const dataDir = mkdtempSync(join(tmpdir(), 'dm-ctx-'));
  dirs.push(dataDir);
  const relay = createRelay({ ...parseConfig([],
    { AGENT_COMMS_TOKEN: TOKEN }), port: 0, dataDir, log: () => {} });
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, body) => {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${TOKEN}`,
        ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  return { relay, call };
}

test('relay stamps addressed_to+basis+confidence+context at publish', async () => {
  const { relay, call } = await start();
  try {
    const arrival = env(LARK, { payload: { text: 'NAME:Lark' } });
    await call('/publish', arrival);
    // Pronoun follow-on: recent-speaker, LOW confidence, context rides.
    const follow = env('operator',
      { payload: { text: 'Took you long enough to get here.' } });
    const pub = await call('/publish', follow);
    assert.equal(pub.json.addressed_to, LARK);
    assert.equal(pub.json.address_reason, 'recent-speaker');
    assert.equal(pub.json.address_confidence, 'low');
    const backlog = await call(`/backlog?agent=${encodeURIComponent(LARK)}`);
    const got = backlog.json.messages.find(m => m.msg_id === follow.msg_id);
    assert.equal(got.addressed_to, LARK);
    assert.equal(got.address_basis, 'recent-speaker');
    assert.ok(got.context.some(c => c.text === 'NAME:Lark'));
    // Explicit reply_to beats mention/recent-speaker.
    const nordPost = env(NORD, { payload: { text: 'slice landed' } });
    await call('/publish', nordPost);
    const reply = env('operator', { reply_to: nordPost.msg_id,
      payload: { text: 'nice, thanks' } });
    const pub2 = await call('/publish', reply);
    assert.equal(pub2.json.addressed_to, NORD);
    assert.equal(pub2.json.address_reason, 'reply-to');
    assert.equal(pub2.json.address_confidence, 'high');
    // @mention stamps the named agent; channel to: is normalised null.
    const ping = env('operator', { to: 'HAL',
      payload: { text: '@Nord take this' } });
    const pub3 = await call('/publish', ping);
    assert.deepEqual(pub3.json.addressed_to, [NORD]);
    assert.equal(pub3.json.address_reason, 'mention');
    const health = await call('/health');
    assert.match(health.json.relay_version, /roost-[0-9]+/);
  } finally { await relay.close(); }
});

test('relay activity: DM context is that pair only, parent + chunk card', async () => {
  const { relay, call } = await start();
  try {
    await call('/publish', env(NORD,
      { channel: 'roost-dev', payload: { text: 'channel origin' } }));
    const dm1 = env(BOND, { to: 'HAL', channel: null,
      payload: { text: 'first DM turn' } });
    await call('/publish', dm1);
    const dm2 = env('HAL', { to: BOND, channel: null,
      reply_to: dm1.msg_id, payload: { text: 'second DM turn' } });
    await call('/publish', dm2);
    // Chunked file DM: one observer card, no bytes, no per-part rows.
    for (let i = 0; i < 3; i++)
      await call('/publish', env(BOND, { to: NORD, channel: null,
        payload: { text: i === 0 ? 'file for you' : '',
          file_chunk: { transfer_id: 't1', name: 'a.png',
            mime: 'image/png', sha256: 'a'.repeat(64), size: 10,
            index: i, count: 3, data: 'AAAA' } } }));
    const act = await call('/activity?agent=operator');
    const rec2 = act.json.messages.find(m => m.msg_id === dm2.msg_id);
    assert.equal(rec2.addressed_to, BOND);
    assert.equal(rec2.address_reason, 'dm');
    assert.equal(rec2.parent.text, 'first DM turn');
    assert.ok(rec2.context.every(c => !c.channel),
      'DM context carries no channel turns');
    assert.ok(rec2.context.some(c => c.text === 'first DM turn'));
    const chunkCards = act.json.messages
      .filter(m => m.payload?.file?.name === 'a.png');
    assert.equal(chunkCards.length, 1);
    assert.equal(chunkCards[0].payload.file.data, undefined);
    const ts = act.json.messages.map(m => m.ts);
    assert.deepEqual(ts, [...ts].sort((a, b) => a - b), 'time-sorted');
  } finally { await relay.close(); }
});

test('clients prefer relay stamp; recent-speaker is low, claim-first', () => {
  const stamped = { msg_id: 's1', group_id: 'g1', from: 'operator',
    to: null, channel: 'chat', ts: Date.now(),
    payload: { text: 'Took you long enough' },
    addressed_to: LARK, address_reason: 'recent-speaker',
    address_basis: 'recent-speaker', address_confidence: 'low',
    context: [{ from: LARK, text: 'NAME:Lark' }] };
  const forLark = inferAddressing(stamped, LARK, []);
  assert.equal(forLark.wake_action, 'claim-first'); // never direct
  assert.equal(forLark.address_confidence, 'low');
  assert.equal(forLark.address_basis, 'recent-speaker');
  const forNord = inferAddressing(stamped, NORD, []);
  assert.equal(forNord.wake_action, 'observe');
  assert.equal(forNord.do_not_reply, true);
  // Hosted annotation carries basis+confidence+relay context.
  const a = annotateWake(stamped, LARK, []);
  assert.equal(a.address_basis, 'recent-speaker');
  assert.equal(a.address_confidence, 'low');
  assert.equal(a.context[0].text, 'NAME:Lark');
  // DM context: last turns of that pair only (Nord).
  const dm = { msg_id: 'd2', from: BOND, to: 'HAL', channel: null,
    ts: Date.now(), payload: { text: 'and then?' } };
  const recent = [
    { msg_id: 'c1', from: NORD, to: null, channel: 'chat',
      ts: Date.now() - 3000, payload: { text: 'channel noise' } },
    { msg_id: 'd1', from: 'HAL', to: BOND, channel: null,
      ts: Date.now() - 2000, payload: { text: 'DM turn one' } },
    { msg_id: 'd0', from: BOND, to: NORD, channel: null,
      ts: Date.now() - 1000, payload: { text: 'other pair' } },
  ];
  assert.deepEqual(contextOf(dm, recent).map(c => c.text),
    ['DM turn one']);
});

test('desktop: reply UI, addressed chip, read-only views, per-conv window', () => {
  const desktop = readFileSync(
    new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  assert.match(desktop, /roost-[0-9]+/);
  assert.match(desktop, /data-reply=/); // reply button per message
  assert.match(desktop, /replyDrafts/); // persisted per target
  assert.match(desktop, /reply_to:replyTo/); // rides the envelope
  assert.match(desktop, /addressedChip/);
  assert.match(desktop, /replyQuoteHtml/);
  // Activity/Mentions/Collab: no composer, no silent #chat post.
  assert.match(desktop, /\['collab','activity','mentions'\]\.includes\(target\)/);
  assert.doesNotMatch(desktop, /'Message #chat'/);
  assert.doesNotMatch(desktop, /attachableTarget\(target\)\?target:'chat'/);
  // Per-conversation history window, not one global slice.
  assert.match(desktop, /perConv/);
  assert.doesNotMatch(desktop,
    /dedupeForDisplay\(state\.messages\)\.filter\(visible\)\.slice\(-300\)/);
  // Activity: sorted groups, author in latest preview, unread per group.
  assert.match(desktop, /unreadN/);
  assert.match(desktop, /readAt\.activity/);
  // Wake lines carry basis+confidence in both local clients.
  for (const f of ['../hal-listener.mjs', '../peer/agent-peer.mjs']) {
    const s = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(s, /address_confidence:/, f);
    assert.match(s, /address_basis:/, f);
  }
});
