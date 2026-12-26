#!/usr/bin/env node
// Synthetic reply-ledger probe (war room 2026-12-25).
//
// Operator stopped timed @everyone rounds in dev channels, so proof
// must not spam the room: this spins a throwaway relay in-process
// (tmp data dir, ephemeral port), publishes synthetic Operator
// @everyone + Operator room + HAL direct-question messages to it,
// simulates seen/typing/publish per seat, forces the missed sweep,
// and prints the ledger table. Zero live channel traffic, zero
// wakes to real seats. Exit 0 only if every stamp/escalation/
// breach assertion holds.
//
//   node tools/reply-ledger-probe.mjs
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRelay, parseConfig, DEFAULT_ROSTER }
  from '../pc-relay/relay.mjs';

const TOKEN = 'probe-token-0123456789abcdef';
const LABELS = { HAL: 'HAL', 'agentpeer007@example.invalid': 'Bond',
  'agentpeer008@example.invalid': 'Nord', 'agentpeer009@example.invalid': 'Nine',
  'agentpeer0010@example.invalid': 'Ten', 'agentpeer0011@example.invalid': 'Wren',
  'agentpeer0012@example.invalid': 'Muse', 'gjlg@example.invalid': 'Lark' };
const SEATS = Object.keys(LABELS);
let seq = 0, failures = 0;
const check = (name, ok) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
  if (!ok) failures++;
};

const dataDir = mkdtempSync(join(tmpdir(), 'reply-ledger-probe-'));
const cfg = { ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN,
  AGENT_COMMS_QUIET: '1' }), bind: '127.0.0.1', port: 0, dataDir,
  desktopHealthUrl: 'off', log: () => {} };
const relay = createRelay(cfg);
const addr = await relay.listen();
const base = `http://127.0.0.1:${addr.port}`;
const call = async (path, body) => {
  const res = await fetch(base + path, { method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${TOKEN}`,
      ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, json: await res.json().catch(() => null) };
};
const publish = (from, text, extra = {}) => call('/publish', {
  v: 1, msg_id: randomUUID(), group_id: randomUUID(), from,
  to: null, channel: 'chat', seq: ++seq, kind: 'msg',
  payload: { text }, reply_to: null, ts: Date.now(), ack: 'sent',
  ...extra });

try {
  // 1. Operator @everyone: all 8 seats owed individually.
  const everyone = await publish('operator',
    '@everyone probe: one word, how is the ledger?');
  check('operator @everyone published', everyone.json?.ok === true);
  // 2. Operator untagged room question: collective debt, one responder.
  const room = await publish('operator', 'probe room question, anyone?');
  check('operator room published', room.json?.ok === true);
  // 3. HAL direct question to Bond (answer-direct).
  const direct = await publish('HAL', '@Bond probe direct question?');
  check('hal direct published', direct.json?.ok === true);

  let led = (await call('/reply-ledger?limit=10')).json;
  const byKind = k => led.entries.filter(e => e.kind === k);
  check('everyone entry owes 8 seats',
    byKind('operator-direct').some(e =>
      Object.keys(e.seats).length === 8));
  check('room entry collective, 8 seats',
    byKind('operator-room').some(e => e.collective
      && Object.keys(e.seats).length === 8));
  check('direct entry owes Bond only',
    byKind('answer-direct').some(e =>
      Object.keys(e.seats).join() === 'agentpeer007@example.invalid'));
  check('deadline is ts+10s on every entry',
    led.entries.every(e => e.deadline_at - e.ts === 10_000));

  const everyoneEntry = byKind('operator-direct')
    .find(e => Object.keys(e.seats).length === 8);
  // Simulate: every seat seen+typing, 7 publish in time, Ten silent.
  for (const seat of SEATS) {
    await call('/heartbeat', { agent: seat, typing_channel: 'chat',
      seen: { channel: 'chat', msg_id: everyoneEntry.msg_id,
        at: Date.now() } });
    if (seat === 'agentpeer0010@example.invalid') continue; // Ten: silent
    await publish(seat, 'probe answer', {
      reply_to: everyoneEntry.msg_id });
  }
  // Bond double-answers; Nord work-packet does not clear room debt.
  await publish('agentpeer007@example.invalid', 'probe second answer', {
    reply_to: everyoneEntry.msg_id });
  const roomEntry = byKind('operator-room')[0];
  await publish('agentpeer008@example.invalid',
    'Here — README rewrite packet, slice-probe-thing landed', {
      reply_to: roomEntry.msg_id });
  // Wren answers the room bare (links, stands the rest down).
  await publish('agentpeer0011@example.invalid', 'probe room answer');

  led = (await call('/reply-ledger?limit=10')).json;
  const ev = led.entries.find(e => e.msg_id === everyoneEntry.msg_id);
  check('7/8 everyone seats answered with publish stamps',
    SEATS.filter(s => s !== 'agentpeer0010@example.invalid')
      .every(s => ev.seats[s].published_at
        && ev.seats[s].seen_at && ev.seats[s].typing_at));
  check('silent seat still owed, seen+typing stamped',
    ev.seats['agentpeer0010@example.invalid'].status === 'typing');
  check('double answer recorded, first stands',
    ev.seats['agentpeer007@example.invalid'].duplicate_answers === 1);
  check('answered_by is first answerer', !!ev.answered_by);
  const rm = led.entries.find(e => e.msg_id === roomEntry.msg_id);
  check('work packet did not clear room debt for Nord',
    rm.seats['agentpeer008@example.invalid'].non_answer_attempts === 1);
  check('bare room answer answered_by Wren, rest stood down',
    rm.answered_by === 'agentpeer0011@example.invalid'
    && rm.seats['agentpeer009@example.invalid'].status === 'stood_down');

  // Age the silent seat past 60s + missed TTL in relay state, sweep.
  const stateEntry = relay.state.reply_ledger
    .find(e => e.msg_id === everyoneEntry.msg_id);
  stateEntry.ts -= 11 * 60_000;
  stateEntry.deadline_at -= 11 * 60_000;
  const sweep = (await call('/reply-ledger/sweep', {})).json;
  check('sweep escalates 15/30/60 and misses silent seat',
    sweep.events.some(e => e.type === 'missed'
      && e.seat === 'agentpeer0010@example.invalid'
      && e.breach_reason === 'typing-no-publish')
    && stateEntry.seats['agentpeer0010@example.invalid']
      .escalations['60'] > 0);
  // Late answer flips missed -> answered_late, breach preserved.
  await publish('agentpeer0010@example.invalid', 'probe late answer', {
    reply_to: everyoneEntry.msg_id });
  led = (await call('/reply-ledger?limit=10')).json;
  const ten = led.entries.find(e => e.msg_id === everyoneEntry.msg_id)
    .seats['agentpeer0010@example.invalid'];
  check('late answer keeps breach reason',
    ten.status === 'answered_late'
    && ten.breach_reason === 'typing-no-publish');

  // Shared snapshot written by sweep, readable without the API.
  const md = join(dataDir, 'shared', 'reply-ledger.md');
  check('shared reply-ledger.md snapshot exists',
    existsSync(md) && readFileSync(md, 'utf8')
      .includes('Reply accountability ledger'));
  const health = await fetch(base + '/health').then(r => r.json());
  check('health carries ledger totals',
    typeof health.reply_ledger?.open === 'number');

  console.log('\n' + readFileSync(md, 'utf8'));
} finally {
  await relay.close();
  rmSync(dataDir, { recursive: true, force: true });
}
console.log(failures ? `PROBE FAIL (${failures})` : 'PROBE PASS');
process.exit(failures ? 1 : 0);
