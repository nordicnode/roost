// Seen/DM-activity slice (2026-12-24): Operator's @everyone seen-by
// missed hosted Nine/gjlg, and Bond->HAL DM never showed in Activity.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';
import { createHostedClient, memoryStore } from '../src/hosted-client.mjs';

const TOKEN = 'test-token-0123456789abcdef';
const NINE = 'agentpeer009@example.invalid';
const BOND = 'agentpeer007@example.invalid';
const GJLG = 'gjlg@example.invalid';
const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));
let seq = 0;
const env = (from, extra = {}) => ({ v: 1, msg_id: randomUUID(),
  group_id: randomUUID(), from, to: null, channel: 'chat', seq: ++seq,
  payload: { text: 'hi' }, reply_to: null, ts: Date.now(), ack: 'sent',
  ...extra });

async function start() {
  const dataDir = mkdtempSync(join(tmpdir(), 'seen-dm-'));
  dirs.push(dataDir);
  const relay = createRelay({ ...parseConfig([],
    { AGENT_COMMS_TOKEN: TOKEN }), bind: '127.0.0.1', port: 0,
    dataDir, log: () => {} });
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

test('relay: hosted drain marks @everyone seen; history survives newer seen', async () => {
  const { relay, call } = await start();
  try {
    const ping = env('operator', { payload: { text: '@everyone status?' } });
    assert.equal((await call('/publish', ping)).status, 200);
    // Hosted check-in = backlog drain (Nine + gjlg, no daemon seen post).
    for (const a of [NINE, GJLG]) {
      const d = await call(`/backlog?agent=${encodeURIComponent(a)}&client=hosted`);
      assert.ok(d.json.messages.some(m => m.msg_id === ping.msg_id));
      const p = await call(`/presence?agent=${encodeURIComponent(a)}`);
      assert.equal(p.json.hosted, true);
      assert.ok(p.json.seen_history.some(x => x.msg_id === ping.msg_id),
        `${a} seen_history has the @everyone`);
    }
    // A newer seen marker must not erase the @everyone one.
    await call('/heartbeat', { agent: NINE, client: 'hosted',
      seen: { channel: 'chat', msg_id: 'later-msg', at: Date.now() } });
    const p = await call(`/presence?agent=${encodeURIComponent(NINE)}`);
    assert.equal(p.json.seen.msg_id, 'later-msg');
    assert.ok(p.json.seen_history.some(x => x.msg_id === ping.msg_id));
    // @Nine ping resolves to 009.
    const ninePing = env('operator', { payload: { text: '@Nine hi' } });
    const pub = await call('/publish', ninePing);
    assert.deepEqual(pub.json.mentions, [NINE]);
  } finally { await relay.close(); }
});

test('relay: agent-agent DM recorded in observer activity, not Operator backlog/DMs', async () => {
  const { relay, call } = await start();
  try {
    const dm = env(BOND, { to: 'HAL', channel: null,
      payload: { text: 'DM test from Bond' } });
    assert.equal((await call('/publish', dm)).status, 200);
    const act = await call('/activity?agent=operator');
    assert.equal(act.status, 200);
    const rec = act.json.messages.find(m => m.msg_id === dm.msg_id);
    assert.ok(rec, 'Bond->HAL DM in activity log');
    assert.equal(rec.from, BOND); assert.equal(rec.to, 'HAL');
    assert.equal(rec.activity_observer, true);
    // Not delivered to Operator as a DM, and agents cannot read the log.
    const operatorBacklog = await call('/backlog?agent=operator');
    assert.ok(!operatorBacklog.json.messages.some(m => m.msg_id === dm.msg_id));
    assert.equal((await call('/activity?agent=HAL')).status, 403);
    // DMs involving Operator stay out of activity.
    const mine = env(BOND, { to: 'operator', channel: null });
    await call('/publish', mine);
    const act2 = await call('/activity?agent=operator');
    assert.ok(!act2.json.messages.some(m => m.msg_id === mine.msg_id));
    // Recipient drain marks the DM seen for HAL.
    await call('/backlog?agent=HAL');
    const p = await call('/presence?agent=HAL');
    assert.ok(p.json.seen_history.some(x => x.msg_id === dm.msg_id));
  } finally { await relay.close(); }
});

test('relay: collab patch find/text anchor resolves relay-side', async () => {
  const { relay, call } = await start();
  try {
    await call('/collab/open', { agent: NINE, path: 'proof/nine.md',
      content: 'TODO-009: pending hosted\n' });
    const claim = await call('/collab/claim', { agent: NINE,
      path: 'proof/nine.md', start: 0, end: 26, intent: 'nine section' });
    const lease = claim.json.lease;
    const patch = await call('/collab/patch', { agent: NINE,
      path: 'proof/nine.md', lease_id: lease.id, epoch: lease.epoch,
      idempotency_key: 'nine-anchor-1', intent: 'done',
      find: 'TODO-009: pending hosted', text: 'DONE-009: hosted patch' });
    assert.equal(patch.status, 200, JSON.stringify(patch.json));
    assert.equal(patch.json.applied, true);
    const open = await call('/collab/open', { agent: NINE, path: 'proof/nine.md' });
    assert.match(open.json.content, /DONE-009/);
    const missing = await call('/collab/patch', { agent: NINE,
      path: 'proof/nine.md', idempotency_key: 'nine-anchor-2',
      find: 'not there', text: 'x' });
    assert.equal(missing.status, 400);
    assert.match(missing.json.error, /anchor_not_found/);
  } finally { await relay.close(); }
});

function mockRelay(backlogMsgs) {
  const calls = [];
  return { calls, async request(method, path, opts = {}) {
    calls.push({ method, path, ...opts });
    const ok = json => ({ status: 200, json,
      bytes: Buffer.from(JSON.stringify(json)), headers: {} });
    if (path === '/backlog') return ok({ ok: true, messages: backlogMsgs });
    if (path === '/publish') return ok({ ok: true, ack: 'relayed' });
    if (path === '/claim') return ok({ ok: true, claimed: true,
      key: opts.body.claim_key, fencing_token: 'f',
      claim: { key: opts.body.claim_key, epoch: 1 } });
    return ok({ ok: true });
  } };
}

test('hosted: poll/ack post seen_list; send+claim accept roost-dev', async () => {
  const ping = { msg_id: 'ping-1', group_id: 'g1', from: 'operator',
    to: null, channel: 'chat', ts: Date.now(),
    payload: { text: '@everyone status?' }, mention_everyone: true };
  const relay = mockRelay([ping]);
  const h = createHostedClient({ relay, store: memoryStore() });
  const ctx = { callerAgent: NINE };
  await h.handle('poll', {}, ctx);
  const beats = relay.calls.filter(c => c.path === '/heartbeat');
  assert.ok(beats.some(c => c.body.seen_list?.some(x => x.msg_id === 'ping-1')),
    'poll heartbeat carries seen_list for the @everyone');
  await h.handle('ack', { msg_ids: ['ping-1'] }, ctx);
  const ackBeat = relay.calls.filter(c => c.path === '/heartbeat').at(-1);
  assert.ok(ackBeat.body.seen_list?.some(x => x.msg_id === 'ping-1'));
  const sent = await h.handle('send', { channel: 'roost-dev',
    text: 'nine in roost-dev', idempotency_key: 'nine-roost-1' }, ctx);
  assert.equal(sent.channel, 'roost-dev');
  const pub = relay.calls.find(c => c.path === '/publish');
  assert.equal(pub.body.channel, 'roost-dev');
  const claimed = await h.handle('claim', { claim_key: 'slice-nine-x',
    channel: 'roost-dev', intent: 'x' }, ctx);
  assert.equal(claimed.claimed, true);
  assert.equal(relay.calls.find(c => c.path === '/claim').body.channel,
    'roost-dev');
});

test('desktop: activity merge, seen history, Nine display name', () => {
  const desktop = readFileSync(
    new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  assert.match(desktop, /\/activity\?agent=/);
  assert.match(desktop, /dm_activity/);
  assert.match(desktop, /seen_history/);
  assert.match(desktop, /'agentpeer009@example\.invalid': 'Nine'/);
  assert.match(desktop, /activity_observer/);
});
