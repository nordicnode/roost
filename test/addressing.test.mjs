// Addressing/context (slice-addressing-context, 2026-12-24):
// Operator replying to Lark woke Nine + HAL as if addressed to them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inferAddressing, contextOf, replyClaimKey }
  from '../src/addressing.mjs';
import { annotateWake } from '../src/hosted-client.mjs';
import { parseMentions } from '../src/mentions.mjs';

const LARK = 'agent7@example.invalid';
const NINE = 'agent3@example.invalid';
const NORD = 'agent2@example.invalid';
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

  const all = msg('a2', 'operator', '@everyone brainstorm');
  const aAll = inferAddressing(all, NINE, []);
  assert.equal(aAll.wake_action, 'claim-first');
  assert.equal(aAll.priority, 'mention');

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
    assert.match(s, /reply_to: m\.reply_to \?\? null,\n    addressed_to:/, f);
    assert.match(s, /context: leanContext/, f); // lean wake: observe [], actionable {from,text}
  }
  // Relay normalises channel to:null; desktop sends one envelope.
  assert.match(read('../pc-relay/relay.mjs'),
    /channel post is addressed to the channel, never a person/);
  const desktop = read('../desktop/agent-room.mjs');
  assert.doesNotMatch(desktop, /AGENTS\.map\(a => publish\(envelope\(\{ to: a/);
  assert.match(desktop, /reply_to \?\? null/);
});
