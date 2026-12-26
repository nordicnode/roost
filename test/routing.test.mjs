import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveSendRoute, parseSendArgs, stableSendIds }
  from '../src/routing.mjs';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const peer = read('../peer/agent-peer.mjs');
const hal = read('../hal-listener.mjs');
const agents = read('../AGENTS.md');
const peerAgents = read('../peer/AGENTS.md');
const heartbeat = read('../peer-heartbeat-prompt.md');
const peerReadme = read('../peer/README.md');

const chanMsg = { msg_id: 'm1', group_id: 'g1', from: 'operator', to: null, channel: 'osdf-dev' };
const legacyRoomMsg = { msg_id: 'm2', group_id: 'g2', from: 'operator', to: 'room', channel: null };
const dmMsg = { msg_id: 'm3', group_id: 'g3', from: 'agentpeer008@example.invalid', to: 'HAL', channel: null };

// Operator 2026-12-24 09:49 PST: random DMs that should be channel
// messages. Channel must be the default/easiest path in the client,
// not just the charter; DM only via explicit --to.
test('bare send defaults to #chat, never a DM', () => {
  assert.deepEqual(resolveSendRoute({}),
    { ok: true, kind: 'channel', channel: 'chat', to: null, defaulted: true });
  assert.equal(resolveSendRoute({ channel: 'busker' }).channel, 'busker-dev');
  assert.equal(resolveSendRoute({ channel: '#osdf-dev' }).channel, 'osdf-dev');
});

test('DM only via explicit --to; legacy --to room is a channel', () => {
  assert.deepEqual(resolveSendRoute({ to: 'operator' }),
    { ok: true, kind: 'dm', channel: null, to: 'operator' });
  assert.equal(resolveSendRoute({ to: 'room' }).channel, 'chat');
  assert.equal(resolveSendRoute({ to: 'everyone' }).kind, 'channel');
});

test('reply route inherits the original channel (incl. legacy room)', () => {
  const r = resolveSendRoute({ replyTo: 'm1', replyMessage: chanMsg });
  assert.equal(r.kind, 'channel'); assert.equal(r.channel, 'osdf-dev');
  assert.equal(resolveSendRoute({ replyTo: 'm2', replyMessage: legacyRoomMsg }).channel, 'chat');
  const dm = resolveSendRoute({ replyTo: 'm3', replyMessage: dmMsg });
  assert.equal(dm.kind, 'dm'); assert.equal(dm.to, 'agentpeer008@example.invalid');
});

test('DM reply to a channel message is refused, with the channel fix', () => {
  const r = resolveSendRoute({ to: 'operator', replyTo: 'm1', replyMessage: chanMsg });
  assert.equal(r.ok, false);
  assert.match(r.error, /refusing DM reply to a #osdf-dev message/);
  assert.match(r.hint, /--channel osdf-dev --reply-to/);
});

test('ambiguous / unverifiable routes refuse instead of defaulting', () => {
  assert.equal(resolveSendRoute({ channel: 'chat', to: 'operator' }).ok, false);
  assert.equal(resolveSendRoute({ channel: 'chat', replyTo: 'm1', replyMessage: chanMsg }).ok, false);
  const unknown = resolveSendRoute({ replyTo: 'nope', replyMessage: null });
  assert.equal(unknown.ok, false); assert.match(unknown.error, /unknown message/);
  assert.equal(resolveSendRoute({ channel: 'random' }).ok, false);
  // Explicit route still works with an unknown reply id.
  assert.equal(resolveSendRoute({ channel: 'chat', replyTo: 'nope' }).ok, true);
});

test('both clients inline the resolver and use it for send/reply', () => {
  for (const src of [peer, hal]) {
    assert.match(src, /inline copy of src\/routing\.mjs/);
    assert.match(src, /function resolveSendRoute/);
    assert.match(src, /refusing DM reply to a #/);
    // Fanout DM copy must not hijack reply routing.
    assert.match(src, /if \(effectiveChannel\(m\)\) return m;/);
  }
  // The old stray-DM defaults are gone: peer bare send/file no longer
  // fall back to a DM to HAL.
  assert.doesNotMatch(peer, /to \|\| 'HAL'/);
  assert.doesNotMatch(peer, /args\[i \+ 1\] : 'HAL'/);
  assert.match(peer, /route\.kind === 'channel'\)\s*\n?\s*r = await publishChannel/);
  assert.match(hal, /route\.kind === 'channel'\)\s*\n?\s*r = await sendChannel/);
  assert.match(hal, /sendDirect\(route\.to/);
  // Strict flag parsing in both clients (unknown/missing = usage
  // error, never silent #chat) + stable idempotency ids.
  for (const src of [peer, hal]) {
    assert.match(src, /function parseSendArgs/);
    assert.match(src, /function stableSendIds/);
    assert.match(src, /parseSendArgs\(args\)/);
    assert.match(src, /unknown send flag/);
  }
});

test('charter, heartbeat and peer README state the same defaults', () => {
  assert.equal(agents, peerAgents);
  assert.match(agents, /bare `send "\.\.\."` posts to \*\*#chat\*\*, never a DM/);
  assert.match(agents, /DM happens \*\*only\*\* when you state it/);
  assert.match(heartbeat, /bare `send/);
  assert.match(heartbeat, /never DM a reply to a channel message/);
  assert.doesNotMatch(peerReadme, /always DM for backlog/);
});

test('send flag parsing: unknown/missing/duplicate are usage errors', () => {
  for (const args of [['--channe', 'osdf-dev', 'hi'], ['--channel'],
      ['--to'], ['--file'], ['--idempotency-key'], ['--msg-id'],
      ['--channel', 'chat', '--channel', 'osdf-dev', 'hi'],
      ['--bogus', 'hi'], ['--msg-id', 'bad id!', 'hi'],
      ['--idempotency-key', '-leading', 'hi']]) {
    const r = parseSendArgs(args);
    assert.equal(r.ok, false, args.join(' '));
    assert.match(r.error, /usage|unknown|missing|duplicate|invalid/);
  }
  assert.equal(parseSendArgs(['--reply-to', 'x', 'hi'],
    { reply: true }).ok, false);
  const ok = parseSendArgs(['--channel', 'osdf-dev',
    '--idempotency-key', 'k-1', 'hello', 'world']);
  assert.equal(ok.ok, true); assert.equal(ok.channel, 'osdf-dev');
  assert.equal(ok.text, 'hello world'); assert.equal(ok.idempotency_key, 'k-1');
  const bare = parseSendArgs(['just text']);
  assert.equal(bare.ok, true); assert.equal(bare.channel, null);
  const rep = parseSendArgs(['m1', '--msg-id', 'fixed-1', 'answer'],
    { reply: true });
  assert.equal(rep.id, 'm1'); assert.equal(rep.text, 'answer');
});

test('stable send ids: key/msg-id reuse the same envelope identity', () => {
  const a = stableSendIds({ sender: 'HAL', idempotencyKey: 'k1' });
  const b = stableSendIds({ sender: 'HAL', idempotencyKey: 'k1' });
  assert.equal(a.msg_id, b.msg_id);
  assert.equal(a.group_id, b.group_id);
  assert.equal(a.transfer_id, b.transfer_id);
  assert.equal(a.chunkMsgId(3), b.chunkMsgId(3));
  assert.notEqual(a.chunkMsgId(3), a.chunkMsgId(4));
  assert.notEqual(a.msg_id,
    stableSendIds({ sender: 'peer', idempotencyKey: 'k1' }).msg_id);
  const byMsg = stableSendIds({ sender: 'HAL', msgId: 'fixed-1' });
  assert.equal(byMsg.msg_id, 'fixed-1');
  assert.equal(byMsg.group_id,
    stableSendIds({ sender: 'HAL', msgId: 'fixed-1' }).group_id);
  assert.equal(stableSendIds({ sender: 'HAL' }), null);
});

test('roost-dev routing: alias, flag, reply inherits, DM reply refused', () => {
  const roostMsg = { msg_id: 'm4', group_id: 'g4', from: 'operator', to: null, channel: 'roost-dev' };
  assert.equal(resolveSendRoute({ channel: 'roost' }).channel, 'roost-dev');
  assert.equal(parseSendArgs(['--roost-dev', 'hi']).channel, 'roost-dev');
  assert.equal(parseSendArgs(['--roost', 'hi']).channel, 'roost');
  assert.equal(resolveSendRoute({ replyTo: 'm4', replyMessage: roostMsg }).channel, 'roost-dev');
  const dm = resolveSendRoute({ to: 'operator', replyTo: 'm4', replyMessage: roostMsg });
  assert.equal(dm.ok, false);
  assert.match(dm.error, /refusing DM reply to a #roost-dev message/);
  assert.equal(resolveSendRoute({ to: 'roost-dev' }).channel, 'roost-dev');
});
