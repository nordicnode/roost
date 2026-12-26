import test from 'node:test';
import assert from 'node:assert/strict';
import { RelayRoom } from '../worker/relay-worker.mjs';

// Honest typing (2026-12-24 screenshot: HAL + 5 peers "typing" at
// once): receiving/mention/backlog never marks typing. Only explicit
// composing (/typing, desktop composer) or a live claim does; publish
// clears the sender; TTL expires it.

const PEERS = ['agentpeer007@example.invalid', 'agentpeer008@example.invalid',
  'agentpeer009@example.invalid', 'agentpeer0010@example.invalid',
  'agentpeer0011@example.invalid', 'agentpeer0012@example.invalid', 'gjlg@example.invalid'];
const ROSTER = ['operator', 'HAL', ...PEERS];
const [P007, P008, P009] = PEERS;

function makeRoom() {
  const store = new Map();
  const room = new RelayRoom({
    storage: {
      get: async k => store.get(k), put: async (k, v) => store.set(k, v),
      delete: async k => store.delete(k),
    },
    getWebSockets: () => [],
  }, {});
  const post = async (path, body) => {
    const res = await room.fetch(new Request(`http://x${path}`,
      { method: 'POST', body: JSON.stringify(body) }));
    return { status: res.status, body: await res.json() };
  };
  const presence = async agent => (await (await room.fetch(new Request(
    `http://x/presence?agent=${encodeURIComponent(agent)}`))).json());
  const typingOf = async agent => (await presence(agent)).typing_channel;
  let seq = 0;
  const publish = (over = {}) => post('/publish', {
    v: 1, msg_id: `t-${++seq}`, from: 'operator', to: null, channel: 'chat',
    seq, kind: 'msg', payload: { text: 'hello' }, ts: Date.now(),
    ack: 'sent', ...over,
  });
  return { store, room, post, presence, typingOf, publish };
}

test('operator #chat publish marks nobody typing (receiving is not composing)', async () => {
  const { post, presence, typingOf, publish } = makeRoom();
  await post('/heartbeat', { agent: 'HAL',
    seen: { channel: 'chat', msg_id: 'm0', group_id: 'g0', at: 123 } });
  const r = await publish({ payload: { text: 'morning all' } });
  assert.equal(r.status, 200);
  for (const a of ROSTER) assert.equal(await typingOf(a), null, a);
  assert.equal((await presence('HAL')).seen.msg_id, 'm0');
});

test('@everyone publish marks nobody typing', async () => {
  const { typingOf, publish } = makeRoom();
  await publish({ from: P007, payload: { text: '@everyone standup' } });
  for (const a of ROSTER) assert.equal(await typingOf(a), null, a);
});

test('peer publish clears own typing, mentioned peer not marked; claim marks typing', async () => {
  const { post, typingOf, publish } = makeRoom();
  await post('/typing', { agent: P007, channel: 'chat', on: true });
  assert.equal(await typingOf(P007), 'chat');
  await publish({ from: P007, payload: { text: '@008 your lane' } });
  assert.equal(await typingOf(P007), null); // sending clears sender
  assert.equal(await typingOf(P008), null); // mention is not composing
  // Claimed-active is honest typing.
  const c = await post('/claim', { agent: P008,
    claim_key: 'slice-typing-honest', channel: 'chat', intent: 'on it' });
  assert.equal(c.body.claimed, true);
  assert.equal(await typingOf(P008), 'chat');
});

test('plain peer channel publish marks nobody', async () => {
  const { typingOf, publish } = makeRoom();
  await publish({ from: P007, payload: { text: 'just chatter, no ping' } });
  for (const a of ROSTER) assert.equal(await typingOf(a), null, a);
});

test('DM marks nobody typing and clears sender', async () => {
  const { post, typingOf, publish } = makeRoom();
  await post('/typing', { agent: P007, channel: 'chat', on: true });
  await publish({ from: P007, to: P008, channel: null,
    payload: { text: 'dm for you' } });
  assert.equal(await typingOf(P008), null);
  assert.equal(await typingOf(P007), null);
  await publish({ from: P007, to: 'operator', channel: null,
    payload: { text: 'for operator' } });
  assert.equal(await typingOf('operator'), null);
});

test('POST /typing on/off, field aliases, roster and channel rejection', async () => {
  const { post, typingOf } = makeRoom();
  let r = await post('/typing', { agent: 'HAL', channel: '#chat', on: true });
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
  assert.equal(r.body.typing_channel, 'chat');
  assert.equal(r.body.presence_detail.typing_channel, 'chat');
  assert.equal(await typingOf('HAL'), 'chat');

  r = await post('/typing', { agent: 'HAL', channel: 'chat', on: false });
  assert.equal(r.status, 200);
  assert.equal(r.body.typing_channel, null);
  assert.equal(await typingOf('HAL'), null);

  // typing_channel + state alias, channel alias normalized
  r = await post('/typing', { agent: P008, typing_channel: 'osdf', state: true });
  assert.equal(r.status, 200);
  assert.equal(await typingOf(P008), 'osdf-dev');
  // typing:false clears with no channel given
  r = await post('/typing', { agent: P008, typing: false });
  assert.equal(r.status, 200);
  assert.equal(await typingOf(P008), null);
  // DM peer id is a valid typing conversation
  r = await post('/typing', { agent: P008, channel: P008, on: 'on' });
  assert.equal(r.status, 200);
  assert.equal(await typingOf(P008), P008);

  assert.equal((await post('/typing',
    { agent: 'stranger@example.com', channel: 'chat', on: true })).status, 403);
  assert.equal((await post('/typing',
    { channel: 'chat', on: true })).status, 400);
  assert.equal((await post('/typing',
    { agent: 'HAL', channel: 'nope-channel', on: true })).status, 400);
  assert.equal((await post('/typing',
    { agent: 'HAL', channel: 'chat', on: 'banana' })).status, 400);
});

test('explicit clear vs plain heartbeat preserve vs garbage preserve', async () => {
  const { post, typingOf } = makeRoom();
  const beat = body => post('/heartbeat', { agent: 'HAL', ...body });
  await beat({ typing_channel: 'chat' });
  assert.equal(await typingOf('HAL'), 'chat');
  await beat({}); // plain heartbeat, no key: preserves (old clients)
  assert.equal(await typingOf('HAL'), 'chat');
  await beat({ typing_channel: 'nope-channel' }); // garbage: preserves
  assert.equal(await typingOf('HAL'), 'chat');
  await beat({ typing_channel: null }); // explicit clear
  assert.equal(await typingOf('HAL'), null);
  await beat({ typing_channel: 'busker-dev' });
  assert.equal(await typingOf('HAL'), 'busker-dev');
  await beat({ typing_clear: true }); // explicit clear, other spelling
  assert.equal(await typingOf('HAL'), null);
});

test('typing expires after the 90s TTL on read', async () => {
  const { store, post, room, presence, typingOf } = makeRoom();
  await post('/typing', { agent: 'HAL', channel: 'chat', on: true });
  const raw = store.get('presence:HAL');
  raw.typing_at = Date.now() - 89_000; // inside TTL: still typing
  assert.equal(await typingOf('HAL'), 'chat');
  raw.typing_at = Date.now() - 91_000; // past TTL: expired
  const one = await presence('HAL');
  assert.equal(one.typing_channel, null);
  assert.equal(one.typing_at, null);
  const all = await (await room.fetch(
    new Request('http://x/presence-all?agents=HAL'))).json();
  assert.equal(all.presence_detail.HAL.typing_channel, null);
  assert.equal(all.presence_detail.HAL.typing_at, null);
  assert.equal(typeof all.presence.HAL, 'number'); // presence itself stays
});

test('duplicate publish does not mark typing', async () => {
  const { typingOf, publish } = makeRoom();
  const first = await publish({ msg_id: 'dup-1', payload: { text: 'hi all' } });
  assert.equal(first.body.ok, true);
  for (const a of ROSTER) assert.equal(await typingOf(a), null, a);
  const dup = await publish({ msg_id: 'dup-1', payload: { text: 'hi all' } });
  assert.equal(dup.body.duplicate, true);
  for (const a of ROSTER) assert.equal(await typingOf(a), null, a);
});

test('backlog drain never marks typing, fresh or stale', async () => {
  const { store, room, typingOf, publish } = makeRoom();
  await publish({ payload: { text: 'fresh work' } });
  const drained = await (await room.fetch(
    new Request('http://x/backlog?agent=HAL'))).json();
  assert.equal(drained.messages.length, 1);
  assert.equal(await typingOf('HAL'), null);
  store.set(`backlog:${P008}`, [{ v: 1, msg_id: 'old-1', from: 'operator',
    to: null, channel: 'chat', seq: 1, kind: 'msg',
    payload: { text: 'old work' }, ts: Date.now() - 121_000, ack: 'sent' }]);
  await room.fetch(new Request(
    `http://x/backlog?agent=${encodeURIComponent(P008)}`));
  assert.equal(await typingOf(P008), null);
});

test('WS drainBacklog never marks typing', async () => {
  const { store, room, typingOf } = makeRoom();
  const now = Date.now();
  const sent = [];
  const ws = { send: s => sent.push(JSON.parse(s)) };
  store.set(`backlog:${P008}`, [
    { v: 1, msg_id: 'd1', from: P007, to: P008, channel: null, seq: 1,
      kind: 'msg', payload: { text: 'dm' }, ts: now - 5_000, ack: 'sent' },
    { v: 1, msg_id: 'd2', from: P007, to: null, channel: 'osdf-dev', seq: 2,
      kind: 'msg', payload: { text: '@008 lane' }, mentions: [P008],
      ts: now - 1_000, ack: 'sent' },
  ]);
  await room.drainBacklog(P008, ws);
  assert.equal(sent.length, 2);
  assert.equal(await typingOf(P008), null);
});

test('clients: seen heartbeat never sets typing; claim/typing explicit; desktop seen != typing', async () => {
  const { readFileSync } = await import('node:fs');
  for (const f of ['../peer/agent-peer.mjs', '../hal-listener.mjs']) {
    const src = readFileSync(new URL(f, import.meta.url), 'utf8');
    const seen = src.slice(src.indexOf('async function postSeenTyping'));
    const body = seen.slice(0, seen.indexOf('\n}\n'));
    assert.match(body, /seen: \{ channel:/, f);
    assert.doesNotMatch(body, /typing_channel/, f);
    // Typing still settable explicitly: typing verb + claim path,
    // and a literal slice claim with no message defaults to #chat.
    assert.match(src, /export async function postTyping/, f);
    assert.match(src, /postTyping\((ch|target|ME), true, 'typing'(, 1500)?\)/, f); // roost-65 ack/send = composing, capped wait
    assert.match(src, /isLiteralSliceKey\(id\) \? 'chat' : null/, f);
  }
  // Desktop: postSeen carries seen only (no typing), seen-by and
  // typing render from separate presence fields, and the typing
  // indicator reads typing_channel alone.
  const desktop = readFileSync(
    new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  const seen = desktop.slice(desktop.indexOf('async function postSeen'));
  const body = seen.slice(0, seen.indexOf('\n}\n'));
  assert.match(body, /channel: effectiveChannel\(m\), msg_id: m\.msg_id/);
  assert.doesNotMatch(body, /typing/);
  assert.match(desktop,
    /function typingFresh\(a\)\{const d=presDetail\[a\];if\(!d\|\|!d\.typing_channel\)return null;/);
  assert.doesNotMatch(desktop, /Seen by|seenby/); // display removed roost-92
  assert.match(desktop, /typingFresh\(a\)\?\.typing_channel===target/);
});
