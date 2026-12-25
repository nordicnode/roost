// Roost-30 collab perfect (lane C): comment anchors visible on the
// line itself (File + unified + split), state pills, unplaced
// honesty, jump expands context instead of failing silently.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const desktop = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
function renderUi() {
  const marker = 'const UI = `';
  const start = desktop.indexOf(marker);
  let i = start + marker.length;
  for (;;) {
    const j = desktop.indexOf('`', i);
    if (desktop[j - 1] !== '\\') {
      const tpl = desktop.slice(start + marker.length, j);
      return new Function('UI_VERSION', 'AGENTS', 'DOCS_BODY',
        'displayNames', 'return `' + tpl + '`;')(
        'test', ['HAL'], '<h2>Docs</h2>', () => ({}));
    }
    i = j + 1;
  }
}
function helpers() {
  const html = renderUi();
  const a = html.indexOf('// --- collab editor helpers');
  const b = html.indexOf('// --- end collab editor helpers ---');
  const pick = (o, ...ks) => {
    for (const k of ks)
      if (o && o[k] !== undefined && o[k] !== null && o[k] !== '')
        return o[k];
    return null;
  };
  const esc = s => String(s ?? '').replace(/[&<>"]/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  return new Function('pick', 'esc', html.slice(a, b) +
    ';return {commentMarksByLine,commentMarkHtml};')(pick, esc);
}
test('served UI compiles and has roost-30 comment-anchor visuals', () => {
  const html = renderUi();
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  assert.doesNotThrow(() => new Function(m[1]));
  assert.ok(desktop.includes('roost-30'));
  for (const needle of ['commentMarksByLine', 'comment-mark',
    'has-comment', 'anchor-pill', 'data-comment-goto',
    'data-comments-open', 'pendingCommentJump',
    'not placed on a line', 'expands context if hidden',
    'gold 💬 marks the line in File, unified and split',
    '.cf-row{flex-wrap:wrap}'])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  // split + unified + file all render the mark; no duplicate title
  // attribute swallowing the comment tooltip any more
  assert.equal(html.split('commentMarkHtml(cm,').length - 1, 3);
  assert.ok(!html.includes('data-comment-line="\'+\'r.newNo+\'" title='));
  assert.ok(!html.includes('title="Click to comment on line'));
  // jump expands context/uncollapses, keeps pending while hist loads
  assert.ok(html.includes('diffExpandAll=true'));
  assert.ok(html.includes('else if(collabHistLoading)pendingCommentJump=ln'));
});
test('commentMarksByLine: placed vs unplaced, resolved excluded', () => {
  const { commentMarksByLine } = helpers();
  const cur = 'one\ntwo\nthree\ntwo\nfive';
  const { byLine, unplaced } = commentMarksByLine([
    { id: 'a', line: 3, version: 1, anchor: 'three' },        // anchored
    { id: 'b', line: 1, version: 1, anchor: 'five' },         // moved -> 5
    { id: 'c', line: 5, version: 2 },                         // unanchored
    { id: 'd', line: 2, version: 1, anchor: 'two' },          // ambiguous
    { id: 'e', line: 2, version: 1, anchor: 'gone' },         // lost
    { id: 'f', line: 2, version: 1 },                         // outdated legacy
    { id: 'g', line: 3, version: 1, anchor: 'three', resolved: true },
  ], cur, 2);
  assert.deepEqual(Object.keys(byLine).sort(), ['3', '5']);
  assert.equal(byLine[3].length, 1); // resolved g not marked
  assert.equal(byLine[3][0].state, 'anchored');
  assert.deepEqual(byLine[5].map(m => m.state).sort(),
    ['moved', 'unanchored']);
  assert.deepEqual(unplaced.map(m => m.state).sort(),
    ['ambiguous', 'lost', 'outdated']);
  // current text unknown: anchored comments unplaced, never guessed
  const unk = commentMarksByLine(
    [{ id: 'a', line: 3, version: 1, anchor: 'three' }], null, 2);
  assert.deepEqual(unk.byLine, {});
  assert.equal(unk.unplaced[0].state, 'unknown');
});
test('commentMarkHtml: count, moved arrow, escaped title', () => {
  const { commentMarkHtml } = helpers();
  assert.equal(commentMarkHtml([], 3), '');
  const one = commentMarkHtml([{ state: 'anchored' }], 3);
  assert.match(one, /data-comment-goto="3"/);
  assert.match(one, /💬 1</);
  assert.doesNotMatch(one, /↪/);
  const moved = commentMarkHtml(
    [{ state: 'moved' }, { state: 'anchored' }], 5);
  assert.match(moved, /💬 2 ↪/);
  assert.match(moved, /anchor moved here/);
});
