// UX/CLI review PR-3 lane C (2026-12-25): F5 room router,
// F8/F20 one addressing parser + channel-scoped text dedupe,
// F9 addressed_other_hold scope/force/held, D8 system nudges.
// Relay layer of the §2.4 table (local layer: addressing.test).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';
import { jobSeedFixturePath } from './helpers/hygiene.mjs';

const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));
const BOND = 'agentpeer007@example.invalid';
const NORD = 'agentpeer008@example.invalid';
const NINE = 'agentpeer009@example.invalid';
const TEN = 'agentpeer0010@example.invalid';
const WREN = 'agentpeer0011@example.invalid';
const MUSE = 'agentpeer0012@example.invalid';
const LARK = 'gjlg@example.invalid';
const ROSTER = ['operator', 'HAL', BOND, NORD, NINE, TEN, WREN, MUSE, LARK];
const TOKENS = Object.fromEntries(ROSTER.map((a, i) =>
  [a, `tok-${i}-0123456789abcdef0123456789`]));

async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'uxcli-c-'));
  dirs.push(dir);
  const tokensFile = join(dir, 'agent-tokens.json');
  writeFileSync(tokensFile, JSON.stringify(TOKENS), { mode: 0o600 });
  const cfg = parseConfig([], { AGENT_COMMS_QUIET: '1',
    AGENT_COMMS_JOBS_SCAN_MS: '3600000' });
  Object.assign(cfg, { bind: '127.0.0.1', port: 0,
    dataDir: join(dir, 'data'), token: 'shared-0123456789abcdef',
    agentTokensFile: tokensFile, requireAgentTokens: true,
    roster: ROSTER, jobsSeedPath: jobSeedFixturePath(),
    desktopHealthUrl: 'off', log: () => {}, roomRerouteMs: 1000 });
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, { token = TOKENS.HAL, method = 'GET',
      body } = {}) => {
    const r = await fetch(base + path, { method,
      headers: { authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  return { relay, call };
}
let seq = 0;
const env = (from, text, extra = {}) => ({ v: 1,
  msg_id: randomUUID(), group_id: randomUUID(), from, to: null,
  channel: 'chat', seq: ++seq, kind: 'msg', payload: { text },
  reply_to: null, ts: Date.now(), ack: 'sent', ...extra });
const publish = (call, from, text, extra) =>
  call('/publish', { method: 'POST', token: TOKENS[from],
    body: env(from, text, extra) });
const copies = (relay, msgId) => ROSTER
  .flatMap(a => (relay.state.backlog[a] ?? [])
    .filter(m => m.msg_id === msgId).map(m => [a, m]));

test('F8/F20 relay table: lists address both, Ten-minute nobody, text untouched', async () => {
  const { relay, call } = await start();
  try {
    const pair = await publish(call, 'operator',
      'Wren, Lark: can you two pair on this?',
      { channel: 'roost-dev' });
    assert.equal(pair.status, 200, JSON.stringify(pair.json));
    assert.deepEqual(pair.json.addressed_to, [WREN, LARK]);
    assert.deepEqual([...pair.json.mentions].sort(), [LARK, WREN].sort());
    assert.deepEqual([...pair.json.auto_mentions].sort(),
      [LARK, WREN].sort());
    const pairId = relay.state.recent_messages.at(-1).msg_id;
    for (const [agent, copy] of copies(relay, pairId)) {
      // Never rewritten: no @ inserted into the outbound text.
      assert.equal(copy.payload.text,
        'Wren, Lark: can you two pair on this?', agent);
      assert.equal(copy.wake_action,
        [WREN, LARK].includes(agent) ? 'reply' : 'observe', agent);
      if ([WREN, LARK].includes(agent))
        assert.equal(copy.claim_free, true, agent);
    }
    const please = await publish(call, NORD,
      'Lark and Wren please review', { channel: 'osdf-dev',
        payload: { text: 'Lark and Wren please review',
          claim_keys: ['slice-uxcli-c-table'] } });
    assert.deepEqual(please.json.addressed_to, [LARK, WREN]);
    // Old client auto-tagged only the first name: Lark not lost.
    const tagged = await publish(call, 'operator', '@Wren, Lark: pair?',
      { channel: 'busker-dev' });
    assert.deepEqual([...tagged.json.addressed_to].sort(),
      [LARK, WREN].sort());
    const warn = await publish(call, 'operator',
      'Ten-minute warning: relay restart', { channel: 'chat' });
    assert.equal(warn.json.address_reason, 'room-routed');
    assert.notEqual(warn.json.addressed_to, TEN);
    assert.deepEqual(warn.json.auto_mentions, []);
  } finally { await relay.close(); }
});

test('F5 room router: one reply wake, others observe, 30s re-route, peer ? routed', async () => {
  const { relay, call } = await start();
  try {
    const room = await publish(call, 'operator',
      'standup notes are up, who has the relay log?',
      { channel: 'chat' });
    assert.equal(room.json.address_reason, 'room-routed');
    const candidate = room.json.addressed_to;
    assert.ok(ROSTER.includes(candidate) && candidate !== 'operator');
    const msgId = relay.state.recent_messages.at(-1).msg_id;
    const wakes = copies(relay, msgId)
      .map(([a, m]) => [a, m.wake_action]);
    assert.equal(wakes.length, 8, JSON.stringify(wakes));
    assert.deepEqual(wakes.filter(([, w]) => w === 'reply')
      .map(([a]) => a), [candidate]);
    assert.equal(wakes.filter(([, w]) => w === 'observe').length, 7);
    assert.equal(wakes.filter(([, w]) => w === 'claim-first').length, 0);
    // Ledger owes exactly the routed candidate, not all 8.
    const entry = relay.state.reply_ledger
      .find(e => e.msg_id === msgId);
    assert.ok(entry, 'ledger entry for routed post');
    assert.deepEqual(Object.keys(entry.seats), [candidate]);
    assert.equal(entry.address_reason, 'room-routed');

    // No answer inside the reroute window: next candidate gets a
    // system DM (not HAL, not a duplicate channel post).
    const rerouted = relay.runRoomRouteSweep(Date.now() + 2000);
    assert.equal(rerouted.length, 1);
    assert.equal(rerouted[0].from, candidate);
    const next = rerouted[0].to;
    assert.notEqual(next, candidate);
    const dm = (relay.state.backlog[next] ?? [])
      .find(m => m.payload?.room_route?.msg_id === msgId);
    assert.ok(dm, 'reroute DM in next candidate backlog');
    assert.equal(dm.from, 'system');
    assert.equal(dm.from_name, 'Roost system');
    assert.match(dm.payload.text, /Still unanswered in #chat/);
    assert.match(dm.payload.text, / PT /);
    assert.doesNotMatch(dm.payload.text, /\d{4}-\d{2}-\d{2}T/);
    // Next candidate answers in channel: route closes, no
    // further re-route however far the sweep clock runs.
    const answer = await publish(call, next, 'log is in shared/',
      { channel: 'chat', reply_to: msgId });
    assert.equal(answer.status, 200, JSON.stringify(answer.json));
    assert.deepEqual(relay.runRoomRouteSweep(Date.now() + 120_000), []);

    // Peer unaddressed question gets a responder (was: nobody).
    const q = await publish(call, NORD,
      'Anyone know why the build is red?',
      { channel: 'busker-dev',
        payload: { text: 'Anyone know why the build is red?',
          claim_keys: ['slice-uxcli-c-question'] } });
    assert.equal(q.json.address_reason, 'room-routed');
    assert.notEqual(q.json.addressed_to, NORD);
    const qId = relay.state.recent_messages.at(-1).msg_id;
    const qWakes = copies(relay, qId).map(([a, m]) => [a, m.wake_action]);
    assert.deepEqual(qWakes.filter(([, w]) => w === 'reply')
      .map(([a]) => a), [q.json.addressed_to]);

    // Peer chatter without a question still observes as room.
    const chatter = await publish(call, NORD, 'build is green again',
      { channel: 'osdf-dev',
        payload: { text: 'build is green again',
          claim_keys: ['slice-uxcli-c-chatter'] } });
    assert.equal(chatter.json.address_reason, 'room');
    assert.equal(chatter.json.addressed_to, 'room');

    // Warm lane owner wins the next roost-dev room post.
    const now = Date.now();
    await call('/heartbeat', { method: 'POST', token: TOKENS[LARK],
      body: { agent: LARK, warm_info: { generation: 1,
        parked_since: now - 1000, bound_at: now + 3600_000,
        refreshed_at: now, successor_ready: true } } });
    await call('/claim', { method: 'POST', token: TOKENS[LARK],
      body: { agent: LARK, key: 'slice-roost-relay-lane-lark',
        channel: 'roost-dev', ttl_ms: 1800000 } });
    const lane = await publish(call, 'operator',
      'relay log location for the team?', { channel: 'roost-dev' });
    assert.equal(lane.json.addressed_to, LARK);
  } finally { await relay.close(); }
});

test('F9 relay hold: held+retry_after, force overrides, operator skip', async () => {
  const { relay, call } = await start();
  try {
    await publish(call, 'operator', '@Bond check the relay',
      { channel: 'osdf-dev' });
    const held = await publish(call, NORD, 'bare interjection',
      { channel: 'osdf-dev' });
    assert.equal(held.status, 409);
    assert.equal(held.json.reason, 'addressed_other_hold');
    assert.equal(held.json.held, true);
    assert.equal(held.json.duplicate, undefined);
    assert.ok(held.json.retry_after_ms > 0
      && held.json.retry_after_ms <= 60_000);
    assert.deepEqual(held.json.held_for, [BOND]);
    const forced = await publish(call, NORD, 'forcing this through',
      { channel: 'osdf-dev',
        payload: { text: 'forcing this through', force: true } });
    assert.equal(forced.status, 200, JSON.stringify(forced.json));
    // Operator addressed to themself holds nobody.
    relay.state.recent_messages.push({ msg_id: 'op-own-1',
      group_id: 'op-own-g', from: 'operator', to: null, channel: 'chat',
      ts: Date.now(), addressed_to: ['operator'],
      address_reason: 'reply-to', mentions: [],
      payload: { text: 'following up on my own post' } });
    const free = await publish(call, NORD, 'unrelated channel post',
      { channel: 'chat' });
    assert.equal(free.status, 200, JSON.stringify(free.json));
  } finally { await relay.close(); }
});
