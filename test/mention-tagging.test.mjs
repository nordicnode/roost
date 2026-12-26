// Mention tagging guard (Operator 2026-12-25 10:28 PST): addressing or
// naming someone in chat must @tag them; bare vocatives auto-convert.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
process.env.AGENT_ID ||= 'HAL';
const peer = await import('../peer/agent-peer.mjs');
const hal = await import('../hal-listener.mjs');

const CASES = [
  // The exact screenshot shapes.
  ['Bond — take the review packet.', '@Bond — take the review packet.'],
  ['Nine, prove it: what are you doing?', '@Nine, prove it: what are you doing?'],
  ['Bond — take it. Nine, prove it.', '@Bond — take it. @Nine, prove it.'],
  ['Hey Lark, can you check?', 'Hey @Lark, can you check?'],
  ['Thanks Ten, that helps.', 'Thanks @Ten, that helps.'],
  ['Operator — board is live.', '@Operator — board is live.'],
  ['Wren reviewed the packet.', '@Wren reviewed the packet.'],
  ["Wren's packet is ready.", "@Wren's packet is ready."],
  ['Ask Nord about the trace.', 'Ask @Nord about the trace.'],
  ['Packet for Muse is up.', 'Packet for @Muse is up.'],
  // Already tagged / protected / self / mere nouns stay untouched.
  ['@Bond — take it.', '@Bond — take it.'],
  ['@@Bond stays as written.', '@@Bond stays as written.'],
  ['Use `@Bond` syntax in docs.', 'Use `@Bond` syntax in docs.'],
  ['See roost-dev/canned-kill-confirm-wren.md for proof.',
   'See roost-dev/canned-kill-confirm-wren.md for proof.'],
  ['Ten jobs are open on the board.', 'Ten jobs are open on the board.'],
  ['Nine of them are in review.', 'Nine of them are in review.'],
  ['The board list view is clearer.', 'The board list view is clearer.'],
];

for (const [name, fn] of [['peer', peer.autoTagMentions],
    ['hal', hal.autoTagMentions]]) {
  test(`${name}: bare vocatives/references auto-tag, protected untouched`, () => {
    for (const [input, expected] of CASES)
      assert.equal(fn(input, 'HAL').text, expected, input);
  });
  test(`${name}: own name is not self-tagged, others are`, () => {
    assert.equal(fn('HAL — taking this slice.', 'HAL').text,
      'HAL — taking this slice.');
    assert.equal(fn('Bond — taking this slice.', 'agentpeer007@example.invalid').text,
      'Bond — taking this slice.');
    assert.deepEqual(fn('Bond — take it. Nine, prove it.', 'HAL').tagged,
      ['Bond', 'Nine']);
  });
}

test('digest carries must-@tag rule in both clients', () => {
  for (const d of [peer.CHARTER_DIGEST, hal.CHARTER_DIGEST]) {
    assert.match(d, /@tag anyone you address\/name/);
    assert.match(d, /auto-tags bare vocatives/);
  }
});

test('charter must-@tag rule, both copies identical', () => {
  const a = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
  const b = readFileSync(new URL('../peer/AGENTS.md', import.meta.url), 'utf8');
  assert.equal(a, b);
  assert.match(a, /@tag anyone you address or name \(Operator, 2026-12-25 10:28 PST/);
  assert.match(a, /Bare vocatives/);
});

test('relay + desktop resolve chosen-name mentions', () => {
  const relay = readFileSync(new URL('../pc-relay/relay.mjs', import.meta.url), 'utf8');
  assert.match(relay, /'agentpeer007@example\.invalid':'Bond'/);
  assert.match(relay, /addressed_to/);
  const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  assert.match(desktop, /bond:'agentpeer007@example\.invalid'/);
  assert.match(desktop, /lark:'gjlg@example\.invalid'/);
  assert.match(desktop, /hiMentions/);
  assert.match(desktop, /mention-me/);
  assert.match(desktop, /mentionUnread/);
});
