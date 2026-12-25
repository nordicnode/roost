// Roost-28 collab perfect (lane C): file search + keyboard file nav,
// restore-version as a new patch, tray/comment glance, presence and
// expired-lease honesty. Pure helpers extracted like the diff tests.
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
    ';return {fileMatches,nextChangedPath,presenceFresh};')(pick);
}
test('served UI compiles and has roost-29 collab features', () => {
  const html = renderUi();
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  assert.doesNotThrow(() => new Function(m[1]));
  for (const needle of ['id=file-filter', 'Find file', 'diff-restore',
    'Restore v', 'data-tray-doc', 'data-comment-line',
    'open comment', 'stale range', 'n/p files', 't find file',
    'commentsByPath', 'presenceFresh'])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  assert.ok(desktop.includes('roost-29'));
  assert.ok(html.includes('const collapsedHunks=new Set(),viewedFiles=new Set()'));
  // restore is a server route through lease+patch, hash-verified
  assert.ok(desktop.includes("'/api/collab/restore'"));
  assert.ok(desktop.includes('Restore v'));
  assert.ok(desktop.includes('too large to restore safely'));
  // expired lease countdown refreshes the board, never lingers
  assert.ok(html.includes('if(crossed)void refreshCollab(true)'));
});
test('fileMatches: all terms, case-insensitive, empty matches all', () => {
  const { fileMatches } = helpers();
  assert.equal(fileMatches('roost-dev/file-sharing-canonical-spec.md',
    'roost spec'), true);
  assert.equal(fileMatches('roost-dev/file-sharing-canonical-spec.md',
    'SPEC'), true);
  assert.equal(fileMatches('a/b.md', 'a c'), false);
  assert.equal(fileMatches('a/b.md', ''), true);
  assert.equal(fileMatches('a/b.md', '  '), true);
});
test('nextChangedPath wraps both ways, unknown starts at an end', () => {
  const { nextChangedPath } = helpers();
  const paths = ['a.md', 'b.md', 'c.md'];
  assert.equal(nextChangedPath(paths, 'a.md', 1), 'b.md');
  assert.equal(nextChangedPath(paths, 'c.md', 1), 'a.md');
  assert.equal(nextChangedPath(paths, 'a.md', -1), 'c.md');
  assert.equal(nextChangedPath(paths, 'zzz.md', 1), 'a.md');
  assert.equal(nextChangedPath(paths, 'zzz.md', -1), 'c.md');
  assert.equal(nextChangedPath([], 'a.md', 1), null);
});
test('presenceFresh expires timestamped rows past relay TTL', () => {
  const { presenceFresh } = helpers();
  const now = 1_000_000;
  assert.equal(presenceFresh({ ts: now - 5_000 }, now), true);
  assert.equal(presenceFresh({ ts: now - 60_000 }, now), false);
  // untimestamped legacy rows are kept, not invented away
  assert.equal(presenceFresh({}, now), true);
  assert.equal(presenceFresh({ ts: 'x' }, now), true);
});
