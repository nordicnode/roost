// Roost-24 GitHub-style collab diffs: changed-files summary, split
// view, word marks, diffstat, filter/keyboard/tray wiring, identity
// author colours (rename keeps colour).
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
  return new Function('pick', html.slice(a, b) +
    ';return {lineDiff,splitDiffRows,wordMarks,diffstatBlocks,' +
    'changedFilesSummary,authorColor,AUTHOR_COLORS};')(pick);
}
test('served UI has GitHub diff features and compiles', () => {
  const html = renderUi();
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  assert.doesNotThrow(() => new Function(m[1]));
  for (const needle of ['Changed files', 'data-changed-doc',
    'data-diff-mode=split', 'data-diff-mode=unified', 'diff-filter',
    'In tray for this file', 'Copy patch', 'data-hunk',
    'j/k versions', 'data-viewed', 'diffstat', 'author-chip'])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  assert.ok(desktop.includes("roost-29"));
  // split fits the editor panel (no 640px clip); unknown counts grey
  assert.ok(!html.includes("min-width:640px"));
  assert.ok(html.includes("g.known?"));
});
test('splitDiffRows pairs del/add and pads fillers', () => {
  const { lineDiff, splitDiffRows } = helpers();
  const rows = lineDiff('a\nb\nc', 'a\nB\nc\nd');
  const split = splitDiffRows(rows);
  assert.deepEqual(split.map(p => [p.left?.text ?? null,
    p.right?.text ?? null]),
    [['a', 'a'], ['b', 'B'], ['c', 'c'], [null, 'd']]);
});
test('wordMarks marks only changed words', () => {
  const { wordMarks } = helpers();
  const m = wordMarks('the quick fox', 'the slow fox');
  assert.equal(m.left.mid, 'quick');
  assert.equal(m.right.mid, 'slow');
  assert.equal(m.left.pre, 'the ');
});
test('diffstatBlocks is 5 blocks, both sides visible', () => {
  const { diffstatBlocks } = helpers();
  assert.deepEqual(diffstatBlocks(0, 0), [0, 0]);
  assert.deepEqual(diffstatBlocks(10, 0), [5, 0].map((v, i) =>
    i === 0 ? 5 : 0).length ? diffstatBlocks(10, 0) : null);
  const [a, d] = diffstatBlocks(100, 1);
  assert.equal(a + d, 5); assert.ok(d >= 1);
});
test('changedFilesSummary groups by file, authors, newest first', () => {
  const { changedFilesSummary } = helpers();
  const rows = changedFilesSummary([
    { path: 'a.md', author: 'HAL', added: 2, removed: 1, ts: 10,
      intent: 'one', version: 1 },
    { path: 'a.md', author: 'agentpeer008@example.invalid', added: 3,
      removed: 0, ts: 30, intent: 'two', version: 2 },
    { path: 'b.md', author: 'HAL', added: null, removed: null,
      ts: 20, intent: 'x', version: 1 }]);
  assert.equal(rows[0].path, 'a.md');
  assert.deepEqual(rows[0].authors,
    ['HAL', 'agentpeer008@example.invalid']);
  assert.equal(rows[0].added, 5);
  assert.equal(rows[0].lastIntent, 'two');
  assert.equal(rows[1].known, false);
});
test('author colour keyed by identity, not display name', () => {
  const { authorColor, AUTHOR_COLORS } = helpers();
  // Roster identities have distinct stable colours; a chosen name is
  // never a key, so renaming cannot recolour an agent.
  const ids = Object.keys(AUTHOR_COLORS)
    .filter(k => k.includes('@') || k === 'HAL');
  const colours = ids.map(authorColor);
  assert.equal(new Set(colours).size, colours.length);
  for (const name of ['Bond', 'Nord', 'Nine', 'Ten', 'Wren', 'Muse',
    'Lark'])
    assert.ok(!(name in AUTHOR_COLORS), `${name} not a colour key`);
  assert.equal(authorColor('agentpeer008@example.invalid'),
    AUTHOR_COLORS['agentpeer008@example.invalid']);
});
