// Handled marker (th-93b61841ea94c2bf) + trace-view fold
// (th-c7a72ab58d42f593, superseding th-01c2dd60b5ded1dc),
// desktop roost-93. One fixed-size absolute gutter marker per
// message — no new row, no layout shift (seen-by row was removed
// roost-92 for jumpiness; seen state is trace-panel-only now).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopVersion } from './helpers/hygiene.mjs';

const desk = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

function extract(name) {
  const start = desk.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} present`);
  let depth = 0;
  for (let i = desk.indexOf('{', start); i < desk.length; i++) {
    if (desk[i] === '{') depth++;
    else if (desk[i] === '}' && --depth === 0)
      return desk.slice(start, i + 1);
  }
  throw new Error(`${name} unterminated`);
}
const helpers = new Function('allMsgs', 'claims',
  `${extract('answersFor')}\n${extract('traceClaimFor')}\n`
  + `${extract('handledFor')}; return { answersFor, traceClaimFor, handledFor };`);

const ask = { msg_id: 'm1', group_id: 'g1', from: 'operator', ts: 100,
  payload: { text: 'please fix slice-scroll-anchor-thing' } };
const answer = { msg_id: 'm2', from: 'HAL', ts: 200, reply_to: 'g1',
  payload: { text: 'done' } };
const selfReply = { msg_id: 'm3', from: 'operator', ts: 300,
  reply_to: 'm1', payload: { text: 'more detail' } };
const claim = { key: 'slice-scroll-anchor-thing', owner: 'HAL',
  intent: 'fix it', expires_at: 999 };

test('handled: answered beats claimed, self-reply is not an answer', () => {
  const { handledFor } = helpers([], []);
  assert.equal(handledFor(ask, [ask, selfReply], []), null);
  const claimed = handledFor(ask, [ask, selfReply], [claim]);
  assert.equal(claimed.state, 'claimed');
  assert.equal(claimed.by, 'HAL');
  const answered = handledFor(ask, [ask, answer, selfReply], [claim]);
  assert.equal(answered.state, 'answered');
  assert.equal(answered.by, 'HAL');
  assert.equal(answered.count, 1);
  // Unrelated claim keys / short keys never mark a message.
  assert.equal(handledFor(ask, [ask],
    [{ key: 'slice-other', owner: 'Nord' }]), null);
});

test('marker is one fixed-size absolute slot, no row, no shift', () => {
  assert.match(desk,
    /\.m \.handledmark\{position:absolute;left:54px;top:4px;width:14px;height:14px/);
  // Rendered inline in both chat and activity, never as its own row.
  assert.equal((desk.match(/handledMarkHtml\(m,ms\)/g) || []).length, 2);
  assert.doesNotMatch(desk, /Seen by|seenby|seenByFor/);
  assert.ok(desk.includes(`UI_VERSION = '${desktopVersion()}'`));
});

test('trace drawer: addressed/handled/claim/seen/ids, panel-only seen', () => {
  assert.match(desk, /id=trace-panel hidden/);
  assert.match(desk, /function traceHtml\(m\)/);
  assert.match(desk, /function openTrace\(id\)/);
  assert.match(desk, /data-trace="/);
  for (const row of ['Addressed', 'Handled', 'Claim', 'Seen', 'IDs'])
    assert.match(desk, new RegExp(`row\\('${row}'`), row);
  // Trace button is absolute + fixed-size too: hover reveals it
  // without moving a single message.
  assert.match(desk,
    /\.m \.tracebtn\{position:absolute;right:8px;top:26px;width:52px;height:22px/);
  assert.match(desk, /e\.key==='Escape'&&traceMsgId/);
});
