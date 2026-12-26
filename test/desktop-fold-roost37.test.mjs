// Roost-37 fold: Ten diff-per-agent splice-check seams, Muse
// diff-comments inline splice + mobile reply-button static fix,
// Wren dm-seen seen_list merge. Helpers extracted as served.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopVersion } from './helpers/hygiene.mjs';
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
  return new Function('pick', 'esc', 'authorColor', 'short', 'fmtAgo',
    html.slice(a, b) +
    ';return {desktopPerAgentDiff,perAgentFilterSelection,' +
    'placeDesktopComments,desktopThreadHtml,normalizeDesktopComment};')(
    pick, esc, () => '#57f287', a => String(a).split('@')[0], () => '1m');
}

test('roost-37 served UI compiles; splice wiring present', () => {
  const html = renderUi();
  assert.doesNotThrow(() => new Function(
    html.match(/<script>([\s\S]*)<\/script>/)[1]));
  assert.ok(desktop.includes(`UI_VERSION = '${desktopVersion()}'`));
  for (const needle of ['lastPerAgent={path:collabSel,state:perAgent}',
    'author:whoOf(o)', 'placeDesktopComments({comments:fileComments',
    'visible:visibleRows', 'threadFor(pr.right||pr.left)',
    "threadFor(r)}).join('')", 'not on a visible line'])
    assert.ok(html.includes(needle), needle);
  // Handler resolves against rendered stash, never recomputes.
  const handler = html.slice(html.indexOf("'[data-per-agent-index]'"));
  assert.ok(handler.slice(0, 600).includes('lastPerAgent.state'));
  assert.ok(!handler.slice(0, 600).includes('desktopPerAgentDiff({'));
  // D10: mobile Reply behind 44px overflow, no permanent button.
  assert.ok(html.includes('.msgmore{display:flex'));
  assert.ok(html.includes('.m.actions-open .replybtn'));
  assert.ok(!html.includes('.m{padding-right:64px}'));
  assert.ok(html.includes('.diff-split .diff-comments{grid-column:1/-1}'));
});

test('Ten seams: newest-first order, tray-only author, index pairing', () => {
  const { desktopPerAgentDiff, perAgentFilterSelection } = helpers();
  const versions = [ // newest-first as changesHtml now passes
    { version: 3, author: 'ten@x', added: 4, removed: 1 },
    { version: 2, author: 'operator', added: 3, removed: 0 },
    { version: 1, author: 'ten@x', added: 10, removed: 2 },
  ];
  const tray = [{ author: 'wren@x', status: 'conflict', ops: [] }];
  const s = desktopPerAgentDiff({ versions, tray });
  assert.deepEqual(s.visibleVersions.map(v => v.version), [3, 2, 1]);
  const wrenIdx = s.chips.findIndex(c => c.author === 'wren@x');
  // Tray-only: filter set, diffSel null (not "no change").
  assert.deepEqual(perAgentFilterSelection(s, wrenIdx),
    { filter: 'wren@x', diffSel: null });
  const f = desktopPerAgentDiff({ versions, tray, filter: 'wren@x' });
  assert.equal(f.visibleTray.length, 1);
  assert.equal(f.visibleVersions.length, 0);
});

test('Muse placement: inline, collapsed, version, resolved, escape', () => {
  const { placeDesktopComments, desktopThreadHtml,
    normalizeDesktopComment } = helpers();
  const rows = [
    { type: 'ctx', oldNo: 1, newNo: 1, text: 'a' },
    { type: 'del', oldNo: 2, newNo: null, text: 'b' },
    { type: 'add', oldNo: null, newNo: 2, text: 'B' },
    { type: 'ctx', oldNo: 3, newNo: 3, text: 'c' },
  ];
  const C = (id, extra) => ({ id, path: 'x.md', agent: 'nord@x',
    text: 'n ' + id, version: 2, line: 2, ...extra });
  const p = placeDesktopComments({ path: 'x.md', selectedVersion: 2,
    rows, visible: [0, 1, 2], comments: [C('c1'), C('c2', { line: 3 }),
      C('c3', { version: 1 }), C('c4', { resolved: true }),
      C('c5', { document: 'x.md', path: undefined, line: null })] });
  assert.deepEqual(p.byRow.get(2).map(c => c.id), ['c1']);
  assert.deepEqual(p.unplaced.map(u => u.comment.id + ':' + u.reason),
    ['c2:collapsed', 'c3:older-version', 'c5:no-line']);
  assert.deepEqual([p.counts.open, p.counts.resolved, p.counts.inline],
    [4, 1, 1]);
  assert.equal(normalizeDesktopComment(
    { id: 'z', target: 'y.md' }).path, 'y.md');
  const html = desktopThreadHtml(
    [{ ...normalizeDesktopComment(C('c1')), body: '<b>x</b>' }]);
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'));
  assert.ok(html.includes('data-comment-resolve="c1" data-resolved="1"'));
});

test('Wren seen: merge by msg_id, cap 100, seen_list always sent', () => {
  const a = desktop.indexOf('function mergeSeenMarks');
  const b = desktop.indexOf('async function flushSeen');
  const { mergeSeenMarks } = new Function(
    desktop.slice(a, b) + ';return {mergeSeenMarks};')();
  const m = id => ({ channel: null, msg_id: id, group_id: null });
  let list = mergeSeenMarks([], [m('dm1')]); // lone DM still a list
  list = mergeSeenMarks(list, [m('dm2'), m('dm1')]); // merge, no drop
  assert.deepEqual(list.map(x => x.msg_id), ['dm2', 'dm1']);
  const big = mergeSeenMarks(list,
    Array.from({ length: 150 }, (_, i) => m('x' + i)));
  assert.equal(big.length, 100);
  assert.equal(big.at(-1).msg_id, 'x149');
  assert.ok(desktop.includes('seen_list: batch'));
  assert.ok(desktop.includes(
    'postSeen(fresh.filter(m => m.from !== ME'));
  assert.ok(!desktop.includes('pendingSeen = seen'));
});

test('Ten persist: round trip, corrupt empty, LRU, wiring', () => {
  const html = renderUi();
  const a = html.indexOf('// --- per-agent filter persist');
  const b = html.indexOf('// --- end per-agent filter persist ---');
  assert.ok(a >= 0 && b > a);
  const { decodePerAgentFilters, encodePerAgentFilters,
    setPerAgentFilter, perAgentFilterFor } = new Function(
    html.slice(a, b) + ';return {decodePerAgentFilters,' +
    'encodePerAgentFilters,setPerAgentFilter,perAgentFilterFor};')();
  let m = setPerAgentFilter(new Map(), 'roost-dev/a.md', 'agent-a');
  m = setPerAgentFilter(m, 'android/index.html', 'agent-b');
  const back = decodePerAgentFilters(
    JSON.stringify(encodePerAgentFilters(m)));
  assert.equal(perAgentFilterFor(back, 'roost-dev/a.md'), 'agent-a');
  assert.equal(perAgentFilterFor(
    setPerAgentFilter(back, 'roost-dev/a.md', null),
    'roost-dev/a.md'), null);
  for (const bad of ['{nope', '42', '[]', null, { filters: 'x' }])
    assert.equal(decodePerAgentFilters(bad).size, 0);
  const mixed = decodePerAgentFilters({ filters: {
    '__proto__': 'agent-x', 'ok.md': 'agent-a' } });
  assert.equal(mixed.size, 1);
  assert.equal({}.polluted, undefined);
  let lru = new Map();
  for (let i = 0; i < 55; i++)
    lru = setPerAgentFilter(lru, 'f' + i + '.md', 'agent-a');
  assert.equal(lru.size, 50);
  assert.equal(perAgentFilterFor(lru, 'f0.md'), null);
  for (const needle of [
    'diffAgentFilters:encodePerAgentFilters(diffAgentFilters)',
    'diffAgentFilters=decodePerAgentFilters(c.diffAgentFilters)',
    'diffAgentFilter=perAgentFilterFor(diffAgentFilters,collabSel)',
    'diffAgentFilters=setPerAgentFilter(diffAgentFilters,collabSel,diffAgentFilter)'])
    assert.ok(html.includes(needle), needle);
});
