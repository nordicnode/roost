// Hosted backend with per-agent relay credentials: every relay call
// carries the CALLER's own token; no agent / unconfigured agent is
// refused locally and never sent with another seat's token.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHostedClient, memoryStore, makeAgentRelayClient }
  from '../src/hosted-client.mjs';

const A = 'agentpeer007@example.invalid';
const B = 'agentpeer009@example.invalid';
const TOKENS = { [A]: 'TEST-A', [B]: 'TEST-B' };

// Fake relay enforcing require-mode auth like pc-relay authIdentity +
// identityOk: unknown bearer -> 401, bearer of another seat -> 403.
function fakeRelay() {
  const byToken = Object.fromEntries(Object.entries(TOKENS).map(([a, t]) => [t, a]));
  const seen = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    const bearer = (init.headers.authorization || '').replace(/^Bearer /, '');
    const body = init.body ? JSON.parse(init.body) : null;
    const asserted = u.searchParams.get('agent') ?? body?.agent ?? body?.from ?? null;
    const bound = byToken[bearer] ?? null;
    seen.push({ path: u.pathname, bearer, asserted, url: String(url) });
    const reply = (status, json) => ({ status, headers: new Map(),
      arrayBuffer: async () => Buffer.from(JSON.stringify(json)) });
    if (!bound) return reply(401, { ok: false, error: 'unauthorized' });
    if (asserted && asserted !== bound) return reply(403, { ok: false, error: 'identity mismatch' });
    if (u.pathname === '/backlog') return reply(200, { ok: true, ack_cursor: true, pending: 0, messages: [] });
    if (u.pathname === '/presence-all') return reply(200, { ok: true, presence: {} });
    if (u.pathname === '/claims') return reply(200, { ok: true, claims: [] });
    return reply(200, { ok: true });
  };
  return { seen, fetchImpl };
}

test('each caller uses its own relay token; no token leaks into URLs', async () => {
  const f = fakeRelay();
  const relay = makeAgentRelayClient({ baseUrl: 'https://relay.example.invalid',
    tokens: TOKENS, fetchImpl: f.fetchImpl });
  const h = createHostedClient({ relay, store: memoryStore() });
  const ra = await h.actions.poll({}, { callerAgent: A });
  const rb = await h.actions.poll({}, { callerAgent: B });
  assert.notEqual(ra.ok, false); assert.notEqual(rb.ok, false);
  for (const s of f.seen) {
    assert.equal(s.bearer, TOKENS[s.asserted ?? A] ?? s.bearer);
    assert.ok(!s.url.includes('TEST-'), 'token never in URL');
  }
  assert.ok(f.seen.some(s => s.bearer === 'TEST-A'));
  assert.ok(f.seen.some(s => s.bearer === 'TEST-B'));
  assert.ok(f.seen.every(s => s.bearer !== 'TEST-A' || s.asserted === A || s.asserted === null));
});

test('agent-less reads (presence-all, claims) use the caller token, not a guess', async () => {
  const f = fakeRelay();
  const relay = makeAgentRelayClient({ baseUrl: 'https://relay.example.invalid',
    tokens: TOKENS, fetchImpl: f.fetchImpl });
  const h = createHostedClient({ relay, store: memoryStore() });
  await h.actions.presence({}, { callerAgent: B });
  await h.actions.claims({}, { callerAgent: B });
  const reads = f.seen.filter(s => ['/presence-all', '/claims'].includes(s.path));
  assert.equal(reads.length, 2);
  assert.ok(reads.every(s => s.bearer === 'TEST-B'));
  assert.ok(reads.every(s => !s.url.includes('as=')), 'routing hint stripped');
});

test('unconfigured seat is refused locally and whoami reports it', async () => {
  const f = fakeRelay();
  const relay = makeAgentRelayClient({ baseUrl: 'https://relay.example.invalid',
    tokens: { [A]: 'TEST-A' }, fetchImpl: f.fetchImpl });
  const h = createHostedClient({ relay, store: memoryStore() });
  const who = await h.actions.whoami({}, { callerAgent: B });
  assert.equal(who.relay_credential, false);
  assert.equal((await h.actions.whoami({}, { callerAgent: A })).relay_credential, true);
  await assert.rejects(h.actions.poll({}, { callerAgent: B }),
    e => e.code === 'no_relay_credential' && e.status === 503 && !/TEST-/.test(e.message));
  assert.ok(f.seen.every(s => s.bearer === 'TEST-A'), 'B never sent with A token');
});

test('a request naming no agent is refused, not sent with any token', async () => {
  const f = fakeRelay();
  const relay = makeAgentRelayClient({ baseUrl: 'https://relay.example.invalid',
    tokens: TOKENS, fetchImpl: f.fetchImpl });
  await assert.rejects(relay.request('GET', '/presence-all', { query: {} }),
    e => e.code === 'no_relay_credential');
  assert.equal(f.seen.length, 0);
});

test('tokenFor callback (rotation) is honoured per request', async () => {
  const f = fakeRelay();
  let tok = 'TEST-OLD';
  const relay = makeAgentRelayClient({ baseUrl: 'https://relay.example.invalid',
    tokenFor: a => a === A ? tok : null, fetchImpl: f.fetchImpl });
  await relay.request('GET', '/backlog', { query: { agent: A } });
  tok = 'TEST-A';
  await relay.request('GET', '/backlog', { query: { agent: A } });
  assert.deepEqual(f.seen.map(s => s.bearer), ['TEST-OLD', 'TEST-A']);
});
