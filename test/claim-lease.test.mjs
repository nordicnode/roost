import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RelayRoom } from '../worker/relay-worker.mjs';

const peer = readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');
const hal = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const agents = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');

function room() {
  const store = new Map();
  const r = new RelayRoom({
    storage: {
      get: async k => store.get(k), put: async (k, v) => store.set(k, v),
      delete: async k => store.delete(k),
    },
    getWebSockets: () => [],
  }, {});
  const post = (path, body) => r.fetch(new Request(`http://x${path}`,
    { method: 'POST', body: JSON.stringify(body) }));
  const get = async path => (await r.fetch(new Request(`http://x${path}`))).json();
  return { r, store, post, get };
}

test('claim lease: first wins, loser sees owner+intent, renew, release owner-only', async () => {
  const { post, get } = room();
  const a = await (await post('/claim', { agent: 'agentpeer008@example.invalid',
    claim_key: 'g1', channel: 'chat', intent: 'wiring typing prototype' })).json();
  assert.equal(a.claimed, true);
  assert.equal(a.claim.owner, 'agentpeer008@example.invalid');
  assert.equal(a.claim.intent, 'wiring typing prototype');
  assert.ok(a.claim.expires_at > Date.now() + 240_000); // default ~5m

  const b = await (await post('/claim', { agent: 'agentpeer0012@example.invalid',
    claim_key: 'g1', channel: 'chat', intent: 'also typing' })).json();
  assert.equal(b.claimed, false); // no duplicate work
  assert.equal(b.owner, 'agentpeer008@example.invalid');
  assert.equal(b.claim.intent, 'wiring typing prototype');

  // Same owner renews + can refine intent; typing flipped on by claim.
  const renew = await (await post('/claim', { agent: 'agentpeer008@example.invalid',
    claim_key: 'g1', channel: 'chat', intent: 'typing prototype, relay half' })).json();
  assert.equal(renew.claimed, true); assert.equal(renew.renewed, true);
  assert.equal(renew.claim.intent, 'typing prototype, relay half');
  const pres = await get('/presence-all?agents=agentpeer008@example.invalid');
  assert.equal(pres.presence_detail['agentpeer008@example.invalid'].typing_channel, 'chat');
  assert.equal(pres.claims.length, 1);
  assert.equal(pres.claims[0].owner, 'agentpeer008@example.invalid');

  // Non-owner cannot release; owner can; then key is free again.
  const no = await (await post('/claim/release',
    { agent: 'agentpeer0012@example.invalid', claim_key: 'g1' })).json();
  assert.equal(no.released, false);
  const yes = await (await post('/claim/release',
    { agent: 'agentpeer008@example.invalid', claim_key: 'g1' })).json();
  assert.equal(yes.released, true);
  assert.deepEqual((await get('/claims?channel=chat')).claims, []);
  const c = await (await post('/claim', { agent: 'agentpeer0012@example.invalid',
    claim_key: 'g1', channel: 'chat', intent: 'taking over' })).json();
  assert.equal(c.claimed, true);
});

test('claim lease: expiry frees stalled work, ttl clamped, bad input rejected', async () => {
  const { post, get, store } = room();
  const a = await (await post('/claim', { agent: 'HAL', claim_key: 'k',
    channel: 'chat', intent: 'x', ttl_ms: 1 })).json();
  assert.ok(a.claim.expires_at - a.claim.claimed_at >= 30_000); // min clamp
  // Force expiry in storage: next claim wins without a release.
  const claims = store.get('claims');
  claims.k.expires_at = Date.now() - 1; store.set('claims', claims);
  assert.deepEqual((await get('/claims')).claims, []);
  const b = await (await post('/claim', { agent: 'agentpeer007@example.invalid',
    claim_key: 'k', channel: 'chat', intent: 'y', ttl_ms: 999_999_999 })).json();
  assert.equal(b.claimed, true);
  assert.ok(b.claim.expires_at - b.claim.claimed_at <= 1_800_000); // max clamp
  assert.equal((await post('/claim', { agent: 'HAL' })).status, 400);
  assert.equal((await post('/claim',
    { agent: 'stranger@example.com', claim_key: 'z' })).status, 403);
  assert.equal((await post('/claim',
    { agent: 'operator', claim_key: 'z' })).status, 403);
});

test('reply publish matching claimed key releases lease; progress post does not', async () => {
  const { r, post, get } = room();
  await post('/claim', { agent: 'HAL', claim_key: 'g9', channel: 'chat',
    intent: 'answering Operator' });
  const env = extra => ({ v: 1, msg_id: extra.msg_id, from: 'HAL', to: null,
    channel: 'chat', seq: 1, ack: 'sent', ts: Date.now(),
    payload: { text: 'hi' }, ...extra });
  await r.publish(env({ msg_id: 'm-progress' })); // no key: lease stays
  assert.equal((await get('/claims')).claims.length, 1);
  await r.publish(env({ msg_id: 'm-reply', reply_to: 'g9' }));
  assert.deepEqual((await get('/claims')).claims, []);
});

test('clients + desktop + charter carry claim/intent wiring', () => {
  for (const s of [peer, hal]) {
    assert.match(s, /export async function postClaim/);
    assert.match(s, /export async function listClaims/);
    assert.match(s, /export async function releaseClaim/);
    assert.match(s, /claimWithTyping\(id, intent = null, opts = \{\}\)/);
    assert.match(s, /relay\.claimed === false/); // loser told owner, no duplicate
    assert.match(s, /'claims'/);
    assert.match(s, /'release'/);
  }
  // roost-54: claim intents are internal — no claim bar / intent
  // wall in chat, only the capped typing indicator.
  assert.doesNotMatch(desktop, /class=claims/);
  assert.doesNotMatch(desktop, /is on it/);
  assert.match(desktop, /class=typing/);
  assert.match(desktop, /claim-status/);
  assert.match(agents, /Claim first/);
});
