// Mention tagging guard (Operator 2026-12-25 10:28 PST; UX/CLI F20):
// addressing someone must ping them, but outbound text is never
// rewritten — vocatives ride as mentions metadata.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
process.env.AGENT_ID ||= 'HAL';
const peer = await import('../peer/agent-peer.mjs');
const hal = await import('../hal-listener.mjs');

// F20 contract: text is NEVER rewritten. A bare vocative address
// list rides as mentions metadata (tagged names + mention ids);
// possessive/subject/reference names address nobody and do not ping.
const CASES = [
  // [input, tagged names]
  ['Bond — take the review packet.', ['Bond']],
  ['Nine, prove it: what are you doing?', ['Nine']],
  ['Wren, Lark: can you two pair?', ['Wren', 'Lark']],
  ['Lark and Wren please review', ['Lark', 'Wren']],
  ['Hey Lark, can you check?', ['Lark']],
  ['Operator — board is live.', ['Operator']],
  // References / possessives / subjects: no ping (F20).
  ['Wren reviewed the packet.', []],
  ["Wren's packet is ready.", []],
  ['Ten said hi', []],
  ['Ask Nord about the trace.', []],
  ['Thanks Ten, that helps.', []],
  ['Ten-minute warning: board moves', []],
  ['Ten jobs are open on the board.', []],
  ['The board list view is clearer.', []],
  ['Use `@Bond` syntax in docs.', []],
];

for (const [name, fn] of [['peer', peer.autoTagMentions],
    ['hal', hal.autoTagMentions]]) {
  test(`${name}: vocatives as mentions metadata, text byte-identical`, () => {
    for (const [input, tagged] of CASES) {
      const r = fn(input, 'HAL');
      assert.equal(r.text, input, input);
      assert.deepEqual(r.tagged, tagged, input);
      assert.equal(r.mentions.length, tagged.length, input);
    }
  });
  test(`${name}: own name is not self-tagged, others are`, () => {
    assert.deepEqual(fn('HAL — taking this slice.', 'HAL').tagged, []);
    assert.deepEqual(
      fn('Bond — taking this slice.', 'agentpeer007@example.invalid').tagged,
      []);
    assert.deepEqual(fn('Bond — take it.', 'HAL').tagged, ['Bond']);
    assert.deepEqual(fn('Wren, Lark: pair', 'HAL').mentions,
      ['agentpeer0011@example.invalid', 'gjlg@example.invalid']);
  });
}

test('digest carries must-@tag rule in both clients', () => {
  for (const d of [peer.CHARTER_DIGEST, hal.CHARTER_DIGEST]) {
    assert.match(d, /@tag anyone you address/);
    assert.match(d, /bare vocatives ping via mentions, text unrewritten/);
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
