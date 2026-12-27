// War room reply accountability ledger (2026-12-25): relay-side
// owed-reply register for all 7 peers + HAL. Pure planners in
// pc-relay/reply-ledger.mjs, behavioral proof through a real relay
// (synthetic, tmp data dir — the tools/reply-ledger-probe.mjs shape,
// no live channel traffic), wiring pins for desktop/charter/canonical.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync }
  from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { classifyOwed, ledgerEntryFor, stampSeen, stampTyping,
  recordPublish, sweepLedger, ledgerSummary, renderLedgerMarkdown,
  LEDGER_DEADLINE_MS } from '../pc-relay/reply-ledger.mjs';
import { createRelay, parseConfig, DEFAULT_ROSTER }
  from '../pc-relay/relay.mjs';
import { desktopVersion, relayVersion } from './helpers/hygiene.mjs';

const ROSTER = DEFAULT_ROSTER;
const BOND = 'agentpeer007@example.invalid', TEN = 'agentpeer0010@example.invalid',
  WREN = 'agentpeer0011@example.invalid', NORD = 'agentpeer008@example.invalid';
const T0 = 1_798_000_000_000;
const env = (extra = {}) => ({ msg_id: randomUUID(),
  group_id: randomUUID(), from: 'operator', channel: 'chat', to: null,
  ts: T0, payload: { text: 'probe?' }, ...extra });

test('classify: operator everyone/room/direct, direct question/order, non-owed', () => {
  const everyone = classifyOwed(env({ address_reason: 'everyone-each',
    addressed_to: ROSTER.filter(a => a !== 'operator') }), ROSTER);
  assert.equal(everyone.kind, 'operator-direct');
  assert.equal(everyone.seats.length, 8); // 7 peers + HAL
  assert.ok(everyone.seats.includes('HAL'));
  const room = classifyOwed(env({ address_reason: 'room-operator',
    addressed_to: 'room' }), ROSTER);
  assert.deepEqual([room.kind, room.collective, room.seats.length],
    ['operator-room', true, 8]);
  const halEveryone = classifyOwed(env({ from: 'HAL',
    address_reason: 'everyone-each' }), ROSTER);
  assert.deepEqual([halEveryone.kind, halEveryone.seats.length],
    ['answer-direct', 7]); // HAL does not owe itself, Operator never owed
  const directQ = classifyOwed(env({ from: 'HAL',
    address_reason: 'mention', addressed_to: [BOND] }), ROSTER);
  assert.deepEqual([directQ.kind, directQ.seats],
    ['answer-direct', [BOND]]);
  const order = classifyOwed(env({ from: 'HAL', channel: null, to: BOND,
    address_reason: 'dm', addressed_to: BOND,
    payload: { text: 'do the thing' } }), ROSTER);
  assert.equal(order.kind, 'direct-order');
  // Conversation follow-up and non-Operator room chatter create no debt.
  assert.equal(classifyOwed(env({ from: BOND,
    address_reason: 'reply-to', addressed_to: 'HAL',
    payload: { text: 'done, packet follows' } }), ROSTER), null);
  assert.equal(classifyOwed(env({ from: BOND, address_reason: 'room',
    addressed_to: 'room' }), ROSTER), null);
  assert.equal(classifyOwed(env({ from: BOND,
    address_reason: 'name-announce', addressed_to: null,
    payload: { text: 'NAME: Bond' } }), ROSTER), null);
});

test('entry stamps, deadline, answered_by, stood-down, duplicate', () => {
  const e = env({ address_reason: 'room-operator', addressed_to: 'room' });
  const entry = ledgerEntryFor(e, ROSTER, T0);
  assert.equal(entry.deadline_at - entry.ts, LEDGER_DEADLINE_MS);
  stampSeen([entry], WREN, [e.msg_id], T0 + 2000);
  stampTyping([entry], WREN, 'chat', T0 + 2500);
  assert.equal(entry.seats[WREN].status, 'typing');
  const fx = recordPublish([entry], { from: WREN, channel: 'chat',
    msg_id: 'ans1', reply_to: e.msg_id,
    payload: { text: 'alive' } }, T0 + 6000);
  assert.equal(fx[0].type, 'answered');
  assert.equal(entry.answered_by, WREN);
  assert.equal(entry.seats[WREN].published_at, T0 + 6000);
  assert.equal(entry.seats[BOND].status, 'stood_down');
  assert.equal(entry.seats[BOND].answered_by, WREN);
  assert.equal(entry.status, 'answered');
  recordPublish([entry], { from: WREN, channel: 'chat',
    msg_id: 'ans2', reply_to: e.msg_id,
    payload: { text: 'second' } }, T0 + 7000);
  assert.equal(entry.seats[WREN].duplicate_answers, 1);
  assert.equal(entry.seats[WREN].answered_msg_id, 'ans1');
});

test('non-answer work packet and directed bare post never clear debt', () => {
  const e = env({ address_reason: 'mention', addressed_to: [BOND],
    from: 'HAL' });
  const entry = ledgerEntryFor(e, ROSTER, T0);
  const fx = recordPublish([entry], { from: BOND, channel: 'chat',
    msg_id: 'wp', reply_to: e.msg_id,
    payload: { text: 'Here — README rewrite, slice-thing landed' } },
    T0 + 3000);
  assert.equal(fx[0].type, 'non-answer');
  assert.equal(entry.seats[BOND].published_at, null);
  assert.equal(entry.seats[BOND].non_answer_attempts, 1);
  // Bare post directed at a third party is a new ask, not an answer.
  const fx2 = recordPublish([entry], { from: BOND, channel: 'chat',
    msg_id: 'ask', reply_to: null, mentions: [NORD],
    payload: { text: '@Nord can you check?' } }, T0 + 4000);
  assert.equal(fx2.length, 0);
  assert.equal(entry.seats[BOND].published_at, null);
  // Bare genuine answer links and clears.
  recordPublish([entry], { from: BOND, channel: 'chat', msg_id: 'ok',
    reply_to: null, mentions: [], payload: { text: 'yes, checked' } },
    T0 + 5000);
  assert.equal(entry.seats[BOND].status, 'answered');
});

test('escalation 15/30/60, missed sweep, breach reasons, late keeps breach', () => {
  const e = env({ address_reason: 'everyone-each' });
  const entry = ledgerEntryFor(e, ROSTER, T0);
  stampSeen([entry], TEN, [e.msg_id], T0 + 2000);
  stampTyping([entry], TEN, 'chat', T0 + 2500);
  // Bond: never seen. Nord: seen, no typing.
  stampSeen([entry], NORD, [e.msg_id], T0 + 2000);
  let events = sweepLedger([entry], T0 + 16_000);
  assert.ok(events.some(x => x.level_s === 15 && x.seat === TEN
    && x.breach_reason === 'typing-no-publish'));
  events = sweepLedger([entry], T0 + 61_000);
  assert.ok(events.some(x => x.level_s === 60 && x.seat === BOND
    && x.breach_reason === 'no-seen'));
  assert.ok(events.some(x => x.level_s === 60 && x.seat === NORD
    && x.breach_reason === 'seen-no-typing'));
  assert.equal(entry.status, 'breached_open');
  events = sweepLedger([entry], T0 + 11 * 60_000);
  assert.ok(events.some(x => x.type === 'missed' && x.seat === TEN));
  assert.equal(entry.seats[TEN].status, 'missed');
  recordPublish([entry], { from: TEN, channel: 'chat', msg_id: 'late',
    reply_to: e.msg_id, payload: { text: 'snow' } }, T0 + 12 * 60_000);
  assert.equal(entry.seats[TEN].status, 'answered_late');
  assert.equal(entry.seats[TEN].breach_reason, 'typing-no-publish');
  const sum = ledgerSummary([entry], ROSTER, T0 + 12 * 60_000);
  assert.equal(sum.per_seat[TEN].answered_late, 1);
  assert.equal(sum.per_seat[BOND].missed, 1);
  assert.match(renderLedgerMarkdown([entry], ROSTER,
    { [TEN]: 'Ten' }, T0), /Reply accountability ledger/);
});

const tmpDirs = [];
after(() => { for (const d of tmpDirs)
  rmSync(d, { recursive: true, force: true }); });

test('behavioral relay: register, stamps, API, presence, health, snapshot', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'warroom-ledger-'));
  tmpDirs.push(dataDir);
  const TOKEN = 'test-token-0123456789abcdef';
  const cfg = { ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN,
    AGENT_COMMS_QUIET: '1' }), bind: '127.0.0.1', port: 0, dataDir,
    desktopHealthUrl: 'off', log: () => {} };
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, body, token = TOKEN) => {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: res.status,
      json: await res.json().catch(() => null) };
  };
  let seq = 0;
  const publish = (from, text, extra = {}) => call('/publish', {
    v: 1, msg_id: randomUUID(), group_id: randomUUID(), from,
    to: null, channel: 'roost-dev', seq: ++seq, kind: 'msg',
    payload: { text }, reply_to: null, ts: Date.now(), ack: 'sent',
    ...extra });
  try {
    await publish('operator', '@everyone ledger probe question?');
    await publish('operator', 'untagged room question for the ledger?');
    let led = (await call('/reply-ledger')).json;
    assert.equal(led.summary.entries, 2);
    // F5 room router: untagged room post owes ONE routed
    // candidate, not all 8 (8 everyone + 1 room-routed).
    assert.equal(led.summary.open, 9);
    const everyone = led.entries.find(e => e.address_reason === 'everyone-each');
    assert.equal(Object.keys(everyone.seats).length, 8);
    const routed = led.entries.find(e => e.msg_id !== everyone.msg_id);
    assert.equal(routed.address_reason, 'room-routed');
    assert.equal(Object.keys(routed.seats).length, 1);
    await call('/heartbeat', { agent: BOND, typing_channel: 'roost-dev',
      seen: { channel: 'roost-dev', msg_id: everyone.msg_id,
        at: Date.now() } });
    await publish(BOND, 'ledger answer', { reply_to: everyone.msg_id });
    led = (await call(`/reply-ledger?seat=Bond`)).json;
    const ev = led.entries.find(e => e.msg_id === everyone.msg_id);
    assert.ok(ev.seats[BOND].seen_at && ev.seats[BOND].typing_at
      && ev.seats[BOND].published_at);
    assert.equal(ev.answered_by, BOND);
    const pres = (await call(
      `/presence-all?agents=${encodeURIComponent(BOND)}`)).json;
    assert.equal(pres.live[BOND].reply_ledger.answered, 1);
    assert.equal(pres.presence_detail[BOND].reply_ledger.open,
      routed.seats[BOND] ? 1 : 0);
    const health = (await call('/health', null, null)).json;
    assert.equal(typeof health.reply_ledger.open, 'number');
    assert.equal(health.reply_ledger.per_seat, undefined);
    const sweep = (await call('/reply-ledger/sweep', {})).json;
    assert.equal(sweep.ok, true);
    assert.ok(existsSync(join(dataDir, 'shared', 'reply-ledger.md')));
    assert.ok(existsSync(join(dataDir, 'shared', 'reply-ledger.json')));
    assert.equal((await call('/reply-ledger', null, null)).status, 401);
  } finally { await relay.close(); }
});

test('wiring: relay route/timer, desktop card, charter twins, canonical', () => {
  const root = new URL('..', import.meta.url).pathname;
  const relay = readFileSync(join(root, 'pc-relay/relay.mjs'), 'utf8');
  assert.ok(relay.includes(`RELAY_VERSION = '${relayVersion()}'`));
  assert.match(relay, /route === '\/reply-ledger'/);
  assert.match(relay, /ledgerSweepTimer = setInterval/);
  assert.match(relay, /'reply-ledger\.mjs'/); // self-publish list
  const desk = readFileSync(join(root, 'desktop/agent-room.mjs'), 'utf8');
  assert.ok(desk.includes(`UI_VERSION = '${desktopVersion()}'`));
  assert.match(desk, /reply_ledger/);
  // Card shows only a reply still waiting past 90s; cumulative
  // missed history never paints the card (Operator 2026-12-26).
  assert.match(desk, /ledgerReplyAlert/);
  assert.match(desk, /waiting '\+relAgo\(replyAlert\.ageMs\)/);
  const charter = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  const peerCharter = readFileSync(join(root, 'peer/AGENTS.md'), 'utf8');
  assert.equal(charter, peerCharter);
  assert.match(charter, /Reply accountability ledger/);
  const pub = readFileSync(join(root, 'tools/publish-canonical.mjs'),
    'utf8');
  assert.match(pub, /pc-relay\/reply-ledger\.mjs/);
  assert.ok(existsSync(join(root, 'tools/reply-ledger-probe.mjs')));
});
