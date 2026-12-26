// Roost-29 collab perfect (lane A): version-scoped Viewed, comment
// re-anchoring (Muse anchor model wired into desktop/relay/CLI),
// tray/comments glance badges, all-7 glance roster.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = f => readFileSync(new URL('../' + f, import.meta.url), 'utf8');
const desktop = read('desktop/agent-room.mjs');
const relay = read('pc-relay/relay.mjs');
const cli = read('collab/cli.mjs');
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
    ';return {viewedKey,isViewed,commentAnchorState,ensureGlanceRows};')(pick);
}
test('served UI compiles and has roost-29 features', () => {
  const html = renderUi();
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  assert.doesNotThrow(() => new Function(m[1]));
  assert.ok(desktop.includes('roost-29'));
  for (const needle of ['data-comment-doc', 'data-comment-jump',
    'anchor_context', 'commentAnchorState', 'ensureGlanceRows',
    'no slice reported', 'viewedCount', '/\'+changedRows.length+\' viewed'])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  // split diff right cells are comment-clickable too
  assert.ok(html.includes("clickable?' data-comment-line="));
  // relay + CLI carry the anchor end to end, capped
  assert.ok(relay.includes('anchor_context'));
  assert.ok(cli.includes("'anchor-before': 1"));
  assert.ok(cli.includes('--anchor "exact line"'));
});
test('viewed is per-version; legacy path-only never dims a version', () => {
  const { viewedKey, isViewed } = helpers();
  const set = new Set([viewedKey('a.md', 2), 'b.md']);
  assert.equal(isViewed(set, 'a.md', 2), true);
  assert.equal(isViewed(set, 'a.md', 3), false); // new version un-dims
  assert.equal(isViewed(set, 'b.md', 1), false); // legacy entry
  assert.equal(isViewed(set, 'b.md', null), true);
});
test('commentAnchorState: anchored/moved/ambiguous/lost/outdated', () => {
  const { commentAnchorState } = helpers();
  const cur = 'one\ntwo\nthree\ntwo\nfive';
  assert.deepEqual(
    commentAnchorState({ line: 3, version: 1, anchor: 'three' }, cur, 2),
    { state: 'anchored', line: 3, label: 'L3 · anchored' });
  const moved = commentAnchorState(
    { line: 1, version: 1, anchor: 'three' }, cur, 2);
  assert.equal(moved.state, 'moved'); assert.equal(moved.line, 3);
  const amb = commentAnchorState(
    { line: 2, version: 1, anchor: 'two' }, cur, 2);
  assert.equal(amb.state, 'ambiguous');
  // context breaks the tie: two-after-one is line 2
  const ctx = commentAnchorState({ line: 9, version: 1, anchor: 'two',
    anchor_context: { before: 'one', after: 'three' } }, cur, 2);
  assert.equal(ctx.state, 'moved'); assert.equal(ctx.line, 2);
  const lost = commentAnchorState(
    { line: 2, version: 1, anchor: 'gone' }, cur, 2);
  assert.equal(lost.state, 'lost');
  assert.match(lost.label, /anchor lost · outdated/);
  // no anchor: version-only, outdated on older version, never moved
  assert.equal(commentAnchorState({ line: 2, version: 1 }, cur, 2).state,
    'outdated');
  assert.equal(commentAnchorState({ line: 2, version: 2 }, cur, 2).state,
    'unanchored');
  // current text unavailable: honest unknown, not a guess
  assert.equal(commentAnchorState(
    { line: 2, version: 1, anchor: 'two' }, null, 2).state, 'unknown');
});
test('ensureGlanceRows: all 7 peers + HAL always present', () => {
  const { ensureGlanceRows } = helpers();
  const agents = ['HAL', 'Bond', 'Nord', 'Nine', 'Ten', 'Wren',
    'Muse', 'Lark'];
  const rows = ensureGlanceRows(agents,
    [{ a: 'Bond', status: 'editing' }, { a: 'operator', status: 'present' }],
    a => a === 'Muse' ? 'offline' : 'online');
  assert.equal(rows.length, 9); // 8 roster + operator extra kept
  for (const a of agents) assert.ok(rows.some(r => r.a === a), a);
  assert.equal(rows.find(r => r.a === 'Bond').status, 'editing');
  assert.equal(rows.find(r => r.a === 'Muse').status, 'offline');
});
