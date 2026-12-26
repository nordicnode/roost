// Identity binding (Nord) + ack-cursor backlog (Wren) splice proof:
// real HTTP against pc-relay/relay.mjs roost-42. Audit mode: legacy
// shared token still works, flagged; per-agent token is bound to its
// agent (impersonation 403 everywhere identity is asserted).
// Ack mode is the default (2026-12-24 flip): bare/ack=1 read deletes
// nothing, POST /backlog/ack per-id is the only delete path; explicit
// ack=0/ack=false only is the legacy destructive-drain escape hatch.
// Ack counters (Lark contract): authed /health ack.agents carries
// per-agent pending/acked/last_ack_at/mode/cap_drops/legacy_drained,
// persisted with relay state; unauthenticated health gets totals.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRelay, parseConfig, loadAgentTokens }
  from '../pc-relay/relay.mjs';
import { relayVersion } from './helpers/hygiene.mjs';

const SHARED = 'shared-token-0123456789abcdef';
const NORD = 'nord-token-0123456789abcdef01';
const BOND = 'bond-token-0123456789abcdef02';
const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));
let seq = 0;
const env = (from, extra = {}) => ({ v: 1, msg_id: randomUUID(),
  group_id: randomUUID(), from, to: null, channel: 'chat', seq: ++seq,
  kind: 'msg', payload: { text: 'hi' }, reply_to: null,
  ts: Date.now(), ack: 'sent', ...extra });

async function start(requireAgentTokens = false, opts = {}) {
  const dir = opts.dir ?? mkdtempSync(join(tmpdir(), 'relay-id-ack-'));
  if (!opts.dir) dirs.push(dir);
  const tokensFile = join(dir, 'agent-tokens.json');
  writeFileSync(tokensFile,
    JSON.stringify({ nord: NORD, bond: BOND }), { mode: 0o600 });
  const cfg = parseConfig([], { AGENT_COMMS_QUIET: '1' });
  Object.assign(cfg, { bind: '127.0.0.1', port: 0,
    dataDir: join(dir, 'data'), token: SHARED,
    agentTokensFile: tokensFile, requireAgentTokens,
    roster: ['operator', 'HAL', 'nord', 'bond'],
    desktopHealthUrl: 'off', log: () => {},
    ...(opts.maxBacklog ? { maxBacklogPerAgent: opts.maxBacklog } : {}) });
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, { token = SHARED, method = 'GET', body } = {}) => {
    const r = await fetch(base + path, { method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, headers: r.headers,
      json: await r.json().catch(() => null) };
  };
  return { relay, base, call, dir };
}

test('loader fences: dup token, non-roster, loose mode, require w/o file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-id-')); dirs.push(dir);
  const f = join(dir, 't.json');
  writeFileSync(f, JSON.stringify({ nord: NORD, bond: NORD }), { mode: 0o600 });
  assert.throws(() => loadAgentTokens({ agentTokensFile: f },
    ['nord', 'bond']), /same token/);
  writeFileSync(f, JSON.stringify({ ghost: NORD }), { mode: 0o600 });
  assert.throws(() => loadAgentTokens({ agentTokensFile: f },
    ['nord', 'bond']), /not on the roster/);
  writeFileSync(f, JSON.stringify({ nord: NORD }), { mode: 0o644 });
  chmodSync(f, 0o644);
  assert.throws(() => loadAgentTokens({ agentTokensFile: f },
    ['nord', 'bond']), /0600/);
  assert.throws(() => loadAgentTokens(
    { agentTokensFile: null, requireAgentTokens: true }, ['nord']),
    /needs/);
});

test('audit mode: bound token own-only, impersonation 403, legacy flagged', async () => {
  const { relay, call } = await start();
  try {
    const h = await call('/health', { token: null });
    assert.equal(h.json.relay_version, relayVersion());
    assert.equal(h.json.identity.mode, 'audit');
    assert.equal(h.json.identity.agent_tokens, 2);
    assert.equal(h.json.ack_cursor, true);
    // own identity works, flagged agent-bound
    const own = await call('/publish',
      { token: NORD, method: 'POST', body: env('nord') });
    assert.equal(own.status, 200);
    assert.equal(own.headers.get('x-roost-auth-mode'), 'agent-bound');
    // impersonation: envelope, query, heartbeat, claim, collab, ack
    assert.equal((await call('/publish',
      { token: NORD, method: 'POST', body: env('bond') })).status, 403);
    assert.equal((await call('/backlog?agent=bond&ack=1',
      { token: NORD })).status, 403);
    assert.equal((await call('/events?agent=bond', { token: NORD })).status, 403);
    assert.equal((await call('/heartbeat',
      { token: NORD, method: 'POST', body: { agent: 'bond' } })).status, 403);
    assert.equal((await call('/claim',
      { token: NORD, method: 'POST',
        body: { agent: 'bond', claim_key: 'slice-x' } })).status, 403);
    assert.equal((await call('/collab/presence',
      { token: NORD, method: 'POST',
        body: { agent: 'bond', status: 'idle' } })).status, 403);
    assert.equal((await call('/backlog/ack',
      { token: NORD, method: 'POST',
        body: { agent: 'bond', ids: [] } })).status, 403);
    assert.equal((await call('/shared/tree?agent=bond',
      { token: NORD })).status, 403);
    // unknown token 401; legacy shared works + flagged
    assert.equal((await call('/backlog?agent=nord',
      { token: 'nope-token-0123456789abcdef' })).status, 401);
    const legacy = await call('/backlog?agent=bond&ack=1');
    assert.equal(legacy.status, 200);
    assert.equal(legacy.headers.get('x-roost-auth-mode'), 'legacy-shared');
    const h2 = await call('/health', { token: null });
    assert.ok(h2.json.identity.legacy_auth_requests >= 1);
    assert.ok(h2.json.identity.bound_auth_requests >= 1);
    assert.ok(h2.json.identity.identity_mismatches >= 7);
  } finally { await relay.close(); }
});

test('require mode: shared token rejected, bound token works', async () => {
  const { relay, call } = await start(true);
  try {
    assert.equal((await call('/backlog?agent=nord')).status, 401);
    assert.equal((await call('/backlog?agent=nord&ack=1',
      { token: NORD })).status, 200);
    assert.equal((await call('/bootstrap/redeem',
      { token: null, method: 'POST', body: { code: 'x' } })).status, 501);
  } finally { await relay.close(); }
});

test('ack-cursor default: bare read deletes nothing, per-id ack only delete, ack=0 drains', async () => {
  const { relay, call } = await start();
  try {
    const m1 = env('nord'), m2 = env('nord');
    await call('/publish', { token: NORD, method: 'POST', body: m1 });
    await call('/publish', { token: NORD, method: 'POST', body: m2 });
    // bond ack=1 read: both, redelivered on re-read (crash-before-ack)
    let r = await call('/backlog?agent=bond&ack=1', { token: BOND });
    assert.deepEqual(r.json.messages.map(m => m.msg_id),
      [m1.msg_id, m2.msg_id]);
    assert.equal(r.json.pending, 2);
    assert.ok(r.json.messages[0]._seq >= 1);
    r = await call('/backlog?agent=bond&ack=1', { token: BOND });
    assert.equal(r.json.messages.length, 2);
    // ack one id (+ unknown id ignored): only the other redelivers
    r = await call('/backlog/ack', { token: BOND, method: 'POST',
      body: { agent: 'bond', ids: [m1.msg_id, 'unknown-id'] } });
    assert.equal(r.json.acked, 1);
    assert.equal(r.json.pending, 1);
    r = await call('/backlog?agent=bond&ack=1', { token: BOND });
    assert.deepEqual(r.json.messages.map(m => m.msg_id), [m2.msg_id]);
    // ack replay idempotent; foreign ack cannot delete nord's copy
    r = await call('/backlog/ack', { token: BOND, method: 'POST',
      body: { agent: 'bond', ids: [m1.msg_id] } });
    assert.equal(r.json.acked, 0);
    // bare read (no ack param) is ack mode now: redelivers, no delete
    r = await call('/backlog?agent=bond', { token: BOND });
    assert.deepEqual(r.json.messages.map(m => m.msg_id), [m2.msg_id]);
    assert.equal(r.json.ack_cursor, true);
    assert.equal(r.json.pending, 1);
    r = await call('/backlog?agent=bond&ack=true', { token: BOND });
    assert.deepEqual(r.json.messages.map(m => m.msg_id), [m2.msg_id]);
    // explicit ack=0 is the legacy drain escape hatch (old shape)
    r = await call('/backlog?agent=bond&ack=0', { token: BOND });
    assert.deepEqual(r.json.messages.map(m => m.msg_id), [m2.msg_id]);
    assert.equal(r.json.ack_cursor, undefined);
    assert.equal(r.json.pending, undefined);
    r = await call('/backlog?agent=bond&ack=1', { token: BOND });
    assert.equal(r.json.messages.length, 0);
    assert.equal(r.json.pending, 0);
    // lean+ack shape preserved
    await call('/publish', { token: NORD, method: 'POST', body: env('nord') });
    r = await call('/backlog?agent=bond&ack=1&lean=1', { token: BOND });
    assert.equal(r.json.lean, true);
    assert.equal(r.json.pending, 1);
    assert.equal(r.json.messages.length, 1);
  } finally { await relay.close(); }
});

test('WS ack=1 push deletes nothing; WS publish bound to socket agent', async () => {
  const { relay, base, call } = await start();
  try {
    const m = env('nord');
    await call('/publish', { token: NORD, method: 'POST', body: m });
    const wsBase = base.replace(/^http/, 'ws');
    const frames = [];
    const ws = new WebSocket(
      `${wsBase}/ws?agent=bond&ack=1&token=${BOND}`);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res);
      ws.addEventListener('error', rej);
      ws.addEventListener('message', ev => frames.push(JSON.parse(ev.data)));
    });
    await new Promise(r => setTimeout(r, 300));
    assert.ok(frames.some(f => f.msg_id === m.msg_id), 'ws push delivered');
    // backlog copy survives WS push until ack
    let r = await call('/backlog?agent=bond&ack=1', { token: BOND });
    assert.deepEqual(r.json.messages.map(x => x.msg_id), [m.msg_id]);
    // WS publish as someone else: ack frame ok:false (403 publish)
    const bad = env('nord');
    ws.send(JSON.stringify(bad));
    await new Promise(r => setTimeout(r, 300));
    const ack = frames.find(f => f.kind === 'ack' && f.msg_id === bad.msg_id);
    assert.ok(ack && ack.ok === false, 'ws impersonation refused');
    ws.close();
    // bound token WS upgrade for another agent: refused (error/close)
    const ws2 = new WebSocket(
      `${wsBase}/ws?agent=nord&ack=1&token=${BOND}`);
    const refused = await new Promise(res => {
      ws2.addEventListener('open', () => res(false));
      ws2.addEventListener('error', () => res(true));
      ws2.addEventListener('close', () => res(true));
      setTimeout(() => res(false), 2000);
    });
    assert.equal(refused, true);
    try { ws2.close(); } catch {}
  } finally { await relay.close(); }
});

test('per-agent census: legacy attributed by asserted id, bound by token, authed health only', async () => {
  const { relay, call } = await start();
  try {
    const anon = await call('/health', { token: null });
    assert.equal(anon.json.identity.per_agent, undefined);
    // legacy via query agent=, body agent, envelope from; one unattributed
    assert.equal((await call('/backlog?agent=bond&ack=1')).status, 200);
    assert.equal((await call('/heartbeat',
      { method: 'POST', body: { agent: 'nord' } })).status, 200);
    assert.equal((await call('/publish',
      { method: 'POST', body: env('nord') })).status, 200);
    assert.equal((await call('/claims')).status, 200);
    // bound own + bound impersonation attempt
    assert.equal((await call('/publish',
      { token: NORD, method: 'POST', body: env('nord') })).status, 200);
    assert.equal((await call('/publish',
      { token: NORD, method: 'POST', body: env('bond') })).status, 403);
    const h = await call('/health'); // legacy-authed census view
    const pa = h.json.identity.per_agent;
    assert.ok(pa, 'per_agent present for authed health');
    assert.equal(pa.bond.legacy, 1);
    assert.equal(pa.bond.bound, 0);
    assert.equal(pa.nord.legacy, 2);
    assert.equal(pa.nord.bound, 2);
    assert.equal(pa.nord.mismatches, 1);
    assert.ok(pa.nord.last_legacy_at > 0 && pa.nord.last_bound_at > 0);
    assert.equal(pa.HAL.legacy, 0);
    assert.equal(h.json.identity.unattributed_legacy_requests, 1);
    assert.ok(h.json.identity.last_unattributed_legacy_at > 0);
    // reading the census must not move the counters it reads
    const h2 = await call('/health');
    assert.equal(h2.json.identity.legacy_auth_requests,
      h.json.identity.legacy_auth_requests);
    assert.equal(h2.json.identity.bound_auth_requests,
      h.json.identity.bound_auth_requests);
    assert.deepEqual(h2.json.identity.per_agent, pa);
  } finally { await relay.close(); }
});

test('ack counters: pending/acked/mode/legacy_drained move, authed health only', async () => {
  const { relay, base, call } = await start();
  try {
    const dm = () => env('nord', { to: 'bond', channel: null });
    const m1 = dm(), m2 = dm();
    await call('/publish', { token: NORD, method: 'POST', body: m1 });
    await call('/publish', { token: NORD, method: 'POST', body: m2 });
    // unseen mode is unknown (fail-closed), pending is live depth
    let h = await call('/health');
    assert.deepEqual(h.json.ack.agents.bond, {
      pending: 2, acked: 0, last_ack_at: null, mode: 'unknown',
      mode_since: null, legacy_drained: 0, last_legacy_drain_at: null,
      cap_drops: 0 });
    assert.equal(h.json.ack.agents.HAL.mode, 'unknown');
    assert.equal(h.json.ack.pending_total, 2);
    // ack=1 read: mode ack, nothing deleted, nothing acked yet
    await call('/backlog?agent=bond&ack=1', { token: BOND });
    h = await call('/health');
    assert.equal(h.json.ack.agents.bond.mode, 'ack');
    assert.ok(h.json.ack.agents.bond.mode_since > 0);
    assert.equal(h.json.ack.agents.bond.pending, 2);
    assert.equal(h.json.ack.agents.bond.acked, 0);
    // per-id ack moves acked + last_ack_at; replay does not recount
    let r = await call('/backlog/ack', { token: BOND, method: 'POST',
      body: { agent: 'bond', ids: [m1.msg_id] } });
    assert.equal(r.json.cap_drops, 0);
    r = await call('/backlog/ack', { token: BOND, method: 'POST',
      body: { agent: 'bond', ids: [m1.msg_id, 'unknown-id'] } });
    assert.equal(r.json.acked, 0);
    h = await call('/health');
    assert.equal(h.json.ack.agents.bond.acked, 1);
    assert.ok(h.json.ack.agents.bond.last_ack_at > 0);
    assert.equal(h.json.ack.agents.bond.pending, 1);
    assert.equal(h.json.ack.agents.bond.legacy_drained, 0);
    // bare read: ack mode, redelivers m2, legacy counter untouched
    r = await call('/backlog?agent=bond', { token: BOND });
    assert.deepEqual(r.json.messages.map(m => m.msg_id), [m2.msg_id]);
    assert.equal(r.json.pending, 1);
    h = await call('/health');
    assert.equal(h.json.ack.agents.bond.mode, 'ack');
    assert.equal(h.json.ack.agents.bond.legacy_drained, 0);
    // explicit ack=0 legacy drain: separate counter, mode flips
    r = await call('/backlog?agent=bond&ack=0', { token: BOND });
    assert.deepEqual(r.json.messages.map(m => m.msg_id), [m2.msg_id]);
    h = await call('/health');
    assert.equal(h.json.ack.agents.bond.mode, 'legacy-drain');
    assert.equal(h.json.ack.agents.bond.legacy_drained, 1);
    assert.ok(h.json.ack.agents.bond.last_legacy_drain_at > 0);
    assert.equal(h.json.ack.agents.bond.acked, 1);
    assert.equal(h.json.ack.agents.bond.pending, 0);
    // empty ack=0 poll still signals legacy mode, drains nothing;
    // a bare poll flips the mode back to ack (the new default)
    await call('/backlog?agent=bond&ack=0', { token: BOND });
    h = await call('/health');
    assert.equal(h.json.ack.agents.bond.legacy_drained, 1);
    assert.equal(h.json.ack.agents.bond.mode, 'legacy-drain');
    await call('/backlog?agent=bond', { token: BOND });
    h = await call('/health');
    assert.equal(h.json.ack.agents.bond.legacy_drained, 1);
    assert.equal(h.json.ack.agents.bond.mode, 'ack');
    // WS connect mode is recorded too: ack=1 ack, bare ack (default),
    // explicit ack=false legacy-drain
    const wsBase = base.replace(/^http/, 'ws');
    const wsAck = new WebSocket(`${wsBase}/ws?agent=operator&ack=1&token=${SHARED}`);
    await new Promise((res, rej) => {
      wsAck.addEventListener('open', res);
      wsAck.addEventListener('error', rej);
    });
    const wsBare = new WebSocket(`${wsBase}/ws?agent=HAL&token=${SHARED}`);
    await new Promise((res, rej) => {
      wsBare.addEventListener('open', res);
      wsBare.addEventListener('error', rej);
    });
    const wsLegacy = new WebSocket(
      `${wsBase}/ws?agent=nord&ack=false&token=${SHARED}`);
    await new Promise((res, rej) => {
      wsLegacy.addEventListener('open', res);
      wsLegacy.addEventListener('error', rej);
    });
    await new Promise(r2 => setTimeout(r2, 150));
    h = await call('/health');
    assert.equal(h.json.ack.agents.Operator.mode, 'ack');
    assert.equal(h.json.ack.agents.HAL.mode, 'ack');
    assert.equal(h.json.ack.agents.nord.mode, 'legacy-drain');
    wsAck.close(); wsBare.close(); wsLegacy.close();
    // unauthenticated health: totals only, no per-agent census
    const anon = await call('/health', { token: null });
    assert.equal(anon.json.ack.agents, undefined);
    assert.equal(anon.json.ack.acked_total, 1);
    assert.equal(anon.json.ack.legacy_drained_total, 1);
    assert.equal(anon.json.ack.cap_drops_total, 0);
    assert.equal(anon.json.ack.pending_total, 0);
    // reading health must not move the counters it reads
    const h2 = await call('/health');
    assert.deepEqual(h2.json.ack, h.json.ack);
  } finally { await relay.close(); }
});

test('ack counters: cap_drops counted per agent, counters survive restart', async () => {
  const first = await start(false, { maxBacklog: 2 });
  let bond;
  try {
    for (let i = 0; i < 4; i++)
      await first.call('/publish', { token: NORD, method: 'POST',
        body: env('nord', { to: 'bond', channel: null }) });
    let r = await first.call('/backlog?agent=bond&ack=1', { token: BOND });
    assert.equal(r.json.pending, 2);
    assert.equal(r.json.cap_drops, 2);
    assert.equal(r.json.dropped, 2);
    const [survivor] = r.json.messages;
    r = await first.call('/backlog/ack', { token: BOND, method: 'POST',
      body: { agent: 'bond', ids: [survivor.msg_id] } });
    assert.equal(r.json.acked, 1);
    // bare read redelivers the last one (ack default, no delete)
    r = await first.call('/backlog?agent=bond', { token: BOND });
    assert.equal(r.json.messages.length, 1);
    assert.equal(r.json.pending, 1);
    // ack=0 legacy-drains it so every counter is non-zero
    r = await first.call('/backlog?agent=bond&ack=0', { token: BOND });
    assert.equal(r.json.messages.length, 1);
    bond = (await first.call('/health')).json.ack.agents.bond;
    assert.equal(bond.pending, 0);
    assert.equal(bond.acked, 1);
    assert.equal(bond.legacy_drained, 1);
    assert.equal(bond.cap_drops, 2);
    assert.equal(bond.mode, 'legacy-drain');
    assert.ok(bond.last_ack_at > 0);
  } finally { await first.relay.close(); }
  // restart on the same data dir: counters persist with the backlog
  const second = await start(false, { dir: first.dir, maxBacklog: 2 });
  try {
    const h = await second.call('/health');
    assert.deepEqual(h.json.ack.agents.bond, bond);
    assert.equal(h.json.ack.cap_drops_total, 2);
    assert.equal(h.json.ack.acked_total, 1);
  } finally { await second.relay.close(); }
});
