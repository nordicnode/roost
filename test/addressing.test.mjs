// Addressing/context (slice-addressing-context, 2026-12-24):
// Operator replying to Lark woke Nine + HAL as if addressed to them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inferAddressing, contextOf, replyClaimKey,
  addressedOtherBareSendHold, parseAddressees, rankRoomCandidates,
  pickRoomResponder }
  from '../src/addressing.mjs';
import { annotateWake } from '../src/hosted-client.mjs';
import { parseMentions } from '../src/mentions.mjs';

const LARK = 'gjlg@example.invalid';
const NINE = 'agentpeer009@example.invalid';
const NORD = 'agentpeer008@example.invalid';
const t0 = Date.now();
const msg = (id, from, text, extra = {}) => ({ msg_id: id,
  group_id: 'g-' + id, from, to: null, channel: 'chat', ts: t0,
  payload: { text }, ...extra });

const larkArrival = msg('l1', LARK, 'NAME:Lark', { ts: t0 - 21_000 });
const operatorToLark = msg('m1', 'operator', 'Took you long enough to get here.',
  { to: 'HAL' }); // legacy fanout copy: addressed to every recipient

test('incident: Operator pronoun follow-on after Lark arrival is to Lark only', () => {
  for (const me of ['HAL', NINE, NORD]) {
    const a = inferAddressing(operatorToLark, me, [larkArrival]);
    assert.equal(a.addressed_to, LARK, me);
    assert.equal(a.address_reason, 'recent-speaker-other', me);
    assert.equal(a.wake_action, 'observe', me);
    assert.equal(a.do_not_reply, true, me);
    assert.equal(a.priority, 'normal', me); // no priority wake
  }
  const forLark = inferAddressing(operatorToLark, LARK, [larkArrival]);
  assert.equal(forLark.addressed_me, true);
  assert.equal(forLark.wake_action, 'claim-first'); // inferred: claim first
  // Context rides with the wake: the antecedent for "you".
  assert.deepEqual(contextOf(operatorToLark, [larkArrival])
    .map(c => [c.from, c.text]), [[LARK, 'NAME:Lark']]);
  // NAME: itself is addressed to nobody.
  assert.equal(inferAddressing(larkArrival, 'HAL', []).wake_action, 'observe');
  assert.equal(inferAddressing(larkArrival, 'HAL', []).address_reason,
    'name-announce');
});

test('explicit signals win: mention, everyone, reply_to, bare name, DM', () => {
  const atNord = msg('a1', 'operator', '@Nord take this');
  assert.equal(inferAddressing(atNord, NORD, []).wake_action, 'reply');
  assert.equal(inferAddressing(atNord, NINE, []).wake_action, 'observe');
  assert.deepEqual(inferAddressing(atNord, NINE, []).addressed_to, [NORD]);

  // @everyone = each agent individually (Operator 2026-12-25 13:48:
  // only Wren replied to docs @everyone, only Nord to HAL's
  // canonical confirm — claim-first silenced the other 6).
  const all = msg('a2', 'operator', '@everyone - Also the docs page needs improvement, and is now stale.');
  for (const me of [NINE, NORD, LARK, 'HAL']) {
    const aAll = inferAddressing(all, me, []);
    assert.equal(aAll.wake_action, 'reply', me);
    assert.equal(aAll.addressed_to, me, me);
    assert.equal(aAll.addressed_me, true, me);
    assert.equal(aAll.priority, 'mention', me);
  }
  // Relay-stamped everyone-each / legacy everyone: same per-seat.
  const stamped = { ...all, addressed_to: 'room', address_reason: 'everyone-each' };
  assert.equal(inferAddressing(stamped, NINE, []).wake_action, 'reply');
  assert.equal(inferAddressing({ ...all, addressed_to: 'room',
    address_reason: 'everyone' }, NORD, []).wake_action, 'reply');
  // Singular volunteer ask stays claim-first (one responder).
  const vol = msg('a3', 'operator', '@everyone who can verify the tray?');
  assert.equal(inferAddressing(vol, NINE, []).wake_action, 'claim-first');
  assert.equal(inferAddressing({ ...vol, addressed_to: 'room',
    address_reason: 'everyone-claim-first' }, NINE, []).wake_action,
    'claim-first');
  // Explicit confirm wording beats volunteer words.
  const conf = msg('a4', 'HAL', '@everyone confirm your fetched hashes, anyone missing say so');
  assert.equal(inferAddressing(conf, NINE, []).wake_action, 'reply');

  const parent = msg('p1', NORD, 'slice landed');
  const reply = msg('r1', 'operator', 'nice, thanks', { reply_to: 'p1' });
  assert.equal(inferAddressing(reply, NORD, [parent]).address_reason,
    'reply-to');
  assert.equal(inferAddressing(reply, NINE, [parent]).wake_action, 'observe');
  // Unknown parent: never assume it was me.
  assert.equal(inferAddressing(reply, NINE, []).address_reason,
    'reply-to-unknown');

  const voc = msg('v1', 'operator', 'Lark — welcome in');
  assert.equal(inferAddressing(voc, LARK, []).wake_action, 'reply');
  assert.equal(inferAddressing(voc, 'HAL', []).addressed_to, LARK);

  const dm = msg('d1', 'operator', 'quick one', { channel: null, to: NINE });
  assert.equal(inferAddressing(dm, NINE, []).wake_action, 'reply');
  assert.equal(inferAddressing(dm, 'HAL', []).wake_action, 'observe');
});

test('no signal: Operator room post is claim-first, peer chatter observes', () => {
  const room = msg('k1', 'operator', 'standup notes are up');
  const a = inferAddressing(room, NINE, []);
  assert.deepEqual([a.addressed_to, a.wake_action, a.priority],
    ['room', 'claim-first', 'priority']);
  const chatter = msg('k2', NORD, 'standup notes are up');
  assert.equal(inferAddressing(chatter, NINE, []).wake_action, 'observe');
  // Stale recent speaker (>10m) does not capture a pronoun.
  const stale = inferAddressing(operatorToLark, 'HAL',
    [{ ...larkArrival, ts: t0 - 11 * 60_000 }]);
  assert.equal(stale.address_reason, 'room-operator');
  // "you all" is the room, not the recent speaker.
  const youAll = msg('k3', 'operator', 'you all seeing this?');
  assert.equal(inferAddressing(youAll, 'HAL', [larkArrival])
    .address_reason, 'room-operator');
});

test('Lark resolves as a mention; reply claim key canonical on group', () => {
  assert.deepEqual(parseMentions('@Lark hi').mentions, [LARK]);
  assert.equal(replyClaimKey(operatorToLark), 'reply:g-m1');
  assert.equal(replyClaimKey({ msg_id: 'x' }), 'reply:x');
});

test('hosted poll annotation: fanout to normalised, observe for Nine', () => {
  const a = annotateWake({ ...operatorToLark, to: NINE }, NINE, [larkArrival]);
  assert.equal(a.to, null); // never personally addressed channel copy
  assert.equal(a.wake_to, null);
  assert.equal(a.addressed_to, LARK);
  assert.equal(a.wake_action, 'observe');
  assert.equal(a.do_not_reply, true);
  assert.equal(a.priority, 'normal');
  assert.equal(a.context[0].text, 'NAME:Lark');
});

test('guardrails wired in every standalone copy', () => {
  const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');
  for (const f of ['../hal-listener.mjs', '../peer/agent-peer.mjs',
      '../src/hosted-client.mjs']) {
    const s = read(f);
    assert.match(s, /function inferAddressing/, f);
    assert.match(s, /wake_action/, f);
    assert.match(s, /claim_first_lost|claimFirstReplyGate/, f);
    assert.match(s, /'Lark'/, f);
  }
  // Wake lines carry reply_to + addressing + context (was stripped).
  for (const f of ['../hal-listener.mjs', '../peer/agent-peer.mjs']) {
    const s = read(f);
    assert.match(s, /reply_to: replyToOf\(m\), reply_to_from: m\.reply_to_from \?\? null,\n    addressed_to:/, f); // slice106 type guard
    assert.match(s, /context: leanContext/, f); // lean wake: observe [], actionable {from,text}
  }
  // Relay normalises channel to:null; desktop sends one envelope.
  assert.match(read('../pc-relay/relay.mjs'),
    /channel post is addressed to the channel, never a person/);
  const desktop = read('../desktop/agent-room.mjs');
  assert.doesNotMatch(desktop, /AGENTS\.map\(a => publish\(envelope\(\{ to: a/);
  assert.match(desktop, /reply_to \?\? null/);
});

test('compound relay reason reply-to+mention is direct reply, never claim-first (Operator @HAL 2026-12-25)', () => {
  const m = msg('c1', 'operator', '@HAL', { reply_to: 'nine1',
    addressed_to: [NINE, 'HAL'], address_reason: 'reply-to+mention',
    address_confidence: 'high' });
  const a = inferAddressing(m, 'HAL', []);
  assert.equal(a.addressed_me, true);
  assert.equal(a.wake_action, 'reply'); // claim_free, no duplicate gate
  assert.equal(inferAddressing(m, NORD, []).wake_action, 'observe');
  const low = msg('c2', 'operator', 'you there?', {
    addressed_to: 'HAL', address_reason: 'recent-speaker',
    address_confidence: 'low' });
  assert.equal(inferAddressing(low, 'HAL', []).wake_action, 'claim-first');
});

test('bare-send bypass: Lark answering Operator-to-Nine held (2026-12-25 13:24)', () => {
  const ninePost = msg('n1', NINE, 'back after VM replacement',
    { channel: 'roost-dev', ts: t0 - 60_000 });
  const operatorQ = msg('mq', 'operator', 'Did it come back with the warm worker?',
    { channel: 'roost-dev', reply_to: 'n1', ts: t0 - 10_000,
      addressed_to: NINE, address_reason: 'reply-to',
      address_confidence: 'high' });
  const pool = [ninePost, operatorQ];
  // Lark bare send 10s later: held.
  const hold = addressedOtherBareSendHold(pool, LARK, 'roost-dev',
    { now: t0 });
  assert.equal(hold.orig.msg_id, 'mq');
  assert.deepEqual(hold.addressing.addressed_to, NINE);
  // Nine herself: never held.
  assert.equal(addressedOtherBareSendHold(pool, NINE, 'roost-dev',
    { now: t0 }), null);
  // Claimed/proactive and directed-elsewhere sends pass.
  assert.equal(addressedOtherBareSendHold(pool, LARK, 'roost-dev',
    { now: t0, claimIds: ['slice-x'] }), null);
  assert.equal(addressedOtherBareSendHold(pool, LARK, 'roost-dev',
    { now: t0, mentions: [NORD] }), null);
  // Mentioning Operator is answering him: still held.
  assert.ok(addressedOtherBareSendHold(pool, LARK, 'roost-dev',
    { now: t0, mentions: ['operator'] }));
  // After 60s first shot, help may answer.
  assert.equal(addressedOtherBareSendHold(pool, LARK, 'roost-dev',
    { now: t0 + 60_000 }), null);
  // Addressee answered: thread open.
  const nineAns = msg('na', NINE, 'yes, warm worker is back',
    { channel: 'roost-dev', reply_to: 'mq', ts: t0 - 5_000 });
  assert.equal(addressedOtherBareSendHold([...pool, nineAns], LARK,
    'roost-dev', { now: t0 }), null);
  // Guard wired in every copy incl relay publish.
  const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');
  for (const f of ['../hal-listener.mjs', '../peer/agent-peer.mjs',
      '../src/hosted-client.mjs', '../pc-relay/relay.mjs'])
    assert.match(read(f), /addressed_other_hold/, f);
});

test('per-seat everyone stamp: addressed to me, everyone-each, reply (root-fix-all)', () => {
  for (const me of [NINE, NORD, LARK, 'HAL']) {
    const seat = msg('seat1', 'operator', '@everyone roll call please',
      { addressed_to: me, address_reason: 'everyone-each',
        claim_free: true, wake_action: 'reply' });
    const a = inferAddressing(seat, me, []);
    assert.equal(a.wake_action, 'reply', me);
    assert.equal(a.addressed_me, true, me);
  }
  // Relay + client copies carry the per-seat mechanism.
  const read = f => readFileSync(new URL(f, import.meta.url), 'utf8');
  assert.match(read('../pc-relay/relay.mjs'), /seatCopy/);
  assert.match(read('../pc-relay/relay.mjs'), /c\.claim_free = true; c\.wake_action = 'reply'/);
  for (const f of ['../peer/agent-peer.mjs', '../hal-listener.mjs'])
    assert.match(read(f), /typeof m\.claim_free === 'boolean'/, f);
});

const WREN = 'agentpeer0011@example.invalid';
const TEN = 'agentpeer0010@example.invalid';

test('F8 parseAddressees table: hyphen guard, address lists, please', () => {
  const table = [
    ['Ten-minute warning: relay restart', []],
    ['Wren, Lark: can you two pair on this?', [WREN, LARK]],
    ['Wren,Lark: can you two pair on this?', [WREN, LARK]],
    ['@Wren, Lark: pair?', [WREN, LARK]],
    ['Lark and Wren please review', [LARK, WREN]],
    ['Lark & Wren: review', [LARK, WREN]],
    ['Muse, Nine and Lark: go', ['agentpeer0012@example.invalid', NINE, LARK]],
    ['hey Lark, welcome in', [LARK]],
    ['Lark — welcome in', [LARK]],
    ['Lark please review', [LARK]],
    ["Wren's patch landed", []],
    ['Lark and Wren are pairing on this', []],
    ['standup notes are up', []],
  ];
  for (const [text, expected] of table)
    assert.deepEqual(parseAddressees(text), expected, text);
  // Roster argument forms resolve the same names.
  assert.deepEqual(parseAddressees('Wren, Lark: pair?',
    [WREN, LARK]), [WREN, LARK]);
  // Inference: both addressees reply, everyone else observes;
  // Ten-minute addresses nobody (room, not Ten).
  const pair = msg('pair1', 'operator', 'Wren, Lark: can you two pair?');
  for (const me of [WREN, LARK]) {
    const a = inferAddressing(pair, me, []);
    assert.equal(a.wake_action, 'reply', me);
    assert.deepEqual(a.addressed_to, [WREN, LARK], me);
  }
  assert.equal(inferAddressing(pair, NINE, []).wake_action, 'observe');
  const warn = msg('warn1', 'operator', 'Ten-minute warning: relay restart');
  assert.notEqual(inferAddressing(warn, TEN, []).addressed_to, TEN);
  assert.equal(inferAddressing(warn, TEN, []).address_reason,
    'room-operator');
  const please = msg('pl1', NORD, 'Lark and Wren please review');
  assert.equal(inferAddressing(please, WREN, []).wake_action, 'reply');
  assert.equal(inferAddressing(please, LARK, []).wake_action, 'reply');
});

test('F5 room-routed stamp: candidate replies, others observe', () => {
  const routed = msg('rr1', 'operator', 'standup notes are up',
    { addressed_to: NORD, address_reason: 'room-routed',
      address_confidence: 'medium',
      room_route: { routed_to: NORD, attempt: 1 } });
  const mine = inferAddressing(routed, NORD, []);
  assert.equal(mine.wake_action, 'reply');
  assert.equal(mine.addressed_me, true);
  for (const me of [NINE, LARK, 'HAL'])
    assert.equal(inferAddressing(routed, me, []).wake_action,
      'observe', me);
  // Ranking: warm lane owner first, then least-loaded warm;
  // a cold lane owner loses to a warm seat; benched excluded.
  const seats = [
    { id: 'cold-lane', warm: false, lane_owner: true, load: 0 },
    { id: 'warm-busy', warm: true, lane_owner: false, load: 5 },
    { id: 'warm-lane', warm: true, lane_owner: true, load: 9 },
    { id: 'warm-idle', warm: true, lane_owner: false, load: 1 },
    { id: 'benched', warm: true, lane_owner: true, load: 0,
      benched: true },
  ];
  assert.deepEqual(rankRoomCandidates(seats).map(s => s.id),
    ['warm-lane', 'warm-idle', 'warm-busy', 'cold-lane']);
  assert.equal(pickRoomResponder(seats), 'warm-lane');
  assert.equal(pickRoomResponder(seats,
    { exclude: ['warm-lane', 'warm-idle'] }), 'warm-busy');
});

test('F9 hold: operator/sender skip, force honoured, held+retry_after', () => {
  // Operator replies to their own post: addressed to operator,
  // nobody is held (was: whole channel blocked 60s).
  const own = msg('own1', 'operator', 'note to self, following up',
    { channel: 'chat', ts: t0 - 5_000, addressed_to: ['operator'],
      address_reason: 'reply-to', address_confidence: 'high' });
  assert.equal(addressedOtherBareSendHold([own], LARK, 'chat',
    { now: t0 }), null);
  const op = msg('own2', 'operator', 'following up on my post',
    { channel: 'chat', ts: t0 - 5_000, addressed_to: ['operator'],
      address_reason: 'reply-to', address_confidence: 'high' });
  assert.equal(addressedOtherBareSendHold([op], LARK, 'chat',
    { now: t0 }), null);
  // A real addressed post still holds, as held:true with a
  // retry_after_ms inside the 60s window, never duplicate.
  const ask = msg('ask1', 'operator', '@Nine check the relay',
    { channel: 'chat', ts: t0 - 10_000, addressed_to: [NINE],
      address_reason: 'mention', address_confidence: 'high' });
  const hold = addressedOtherBareSendHold([ask], LARK, 'chat',
    { now: t0 });
  assert.equal(hold.held, true);
  assert.equal(hold.reason, 'addressed_other_hold');
  assert.deepEqual(hold.held_for, [NINE]);
  assert.ok(hold.retry_after_ms > 0 && hold.retry_after_ms <= 60_000);
  assert.equal(hold.duplicate, undefined);
  // --force overrides the hold.
  assert.equal(addressedOtherBareSendHold([ask], LARK, 'chat',
    { now: t0, force: true }), null);
  // Room-routed hold follows the current candidate after re-route.
  const routed = msg('rr2', 'operator', 'anyone seen the relay log?',
    { channel: 'chat', ts: t0 - 35_000, addressed_to: NINE,
      address_reason: 'room-routed', address_confidence: 'medium',
      room_route: { routed_to: LARK, attempt: 2 } });
  assert.equal(addressedOtherBareSendHold([routed], LARK, 'chat',
    { now: t0 }), null); // re-routed candidate never held
  assert.deepEqual(addressedOtherBareSendHold([routed], NORD, 'chat',
    { now: t0 }).held_for, [LARK]);
});
