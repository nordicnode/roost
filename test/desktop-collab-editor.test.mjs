// Roost slice A: multiplayer tree/editor/carets/runs (read-only).
// Served-UI assertions + pure helper extraction, same pattern as
// desktop-ui-syntax.test.mjs (UI is a template literal; compile what
// the browser actually receives).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const desktop = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

function renderUi() {
  const marker = 'const UI = `';
  const start = desktop.indexOf(marker);
  assert.ok(start >= 0, 'UI template present');
  let i = start + marker.length;
  for (;;) {
    const j = desktop.indexOf('`', i);
    assert.ok(j > i, 'UI template terminates');
    if (desktop[j - 1] !== '\\') {
      const tpl = desktop.slice(start + marker.length, j);
      return new Function('UI_VERSION', 'AGENTS', 'DOCS_BODY', 'displayNames',
        'return `' + tpl + '`;')('test', ['HAL'], '<h2>Docs</h2>', () => ({}));
    }
    i = j + 1;
  }
}

function helpers() {
  const html = renderUi();
  const a = html.indexOf('// --- collab editor helpers');
  const b = html.indexOf('// --- end collab editor helpers ---');
  assert.ok(a >= 0 && b > a, 'helper block present in served UI');
  // pick() is defined just above the collab board; stub it identically.
  const pick = (o, ...ks) => {
    for (const k of ks)
      if (o && o[k] !== undefined && o[k] !== null && o[k] !== '')
        return o[k];
    return null;
  };
  return new Function('pick',
    html.slice(a, b) + ';return {offsetLineCol, rangeOffsets, buildTree, treeFolderOpen, treeFileCount, treeHasPath, lineIndent};'
  )(pick);
}

test('served script compiles with editor/tree/caret UI', () => {
  const html = renderUi();
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  assert.doesNotThrow(() => new Function(m[1]));
  for (const needle of ['cb-work', 'data-doc', 'data-folder', 'ed-body',
    'class=caret', 'fetchCollabDoc', '/api/collab/doc?path=',
    'Editor — who is where', 'Runs / tests'])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
});

test('offsetLineCol maps char offsets to 1-based line/col', () => {
  const { offsetLineCol } = helpers();
  const doc = 'abc\nde\nfghi';
  assert.deepEqual(offsetLineCol(doc, 0), { line: 1, col: 1 });
  assert.deepEqual(offsetLineCol(doc, 4), { line: 2, col: 1 });
  assert.deepEqual(offsetLineCol(doc, 5), { line: 2, col: 2 });
  assert.deepEqual(offsetLineCol(doc, 999), { line: 3, col: 5 });
  assert.deepEqual(offsetLineCol('', 3), { line: 1, col: 1 });
});

test('rangeOffsets reads presence range and lease start/end', () => {
  const { rangeOffsets } = helpers();
  assert.deepEqual(rangeOffsets({ range: { start: 10, end: 25 } }),
    { start: 10, end: 25 });
  assert.deepEqual(rangeOffsets({ start: 3, end: null }),
    { start: 3, end: 3 });
  assert.equal(rangeOffsets({ intent: 'x' }), null);
  assert.equal(rangeOffsets(null), null);
});

test('buildTree nests folders, files sorted, roots stay separate', () => {
  const { buildTree } = helpers();
  const t = buildTree([
    { path: 'docs/b.md' }, { path: 'docs/a.md' },
    { path: 'src/deep/x.mjs' }, { path: 'top.md' }]);
  assert.deepEqual(t.files.map(f => f.name), ['top.md']);
  assert.deepEqual([...t.dirs.keys()].sort(), ['docs', 'src']);
  assert.deepEqual(t.dirs.get('docs').files.map(f => f.name),
    ['a.md', 'b.md']);
  assert.equal(t.dirs.get('src').dirs.get('deep').files[0].path,
    'src/deep/x.mjs');
});

test('doc fetch never creates a doc and caps content', () => {
  assert.ok(desktop.includes("url.pathname === '/api/collab/doc'"));
  const fn = desktop.slice(desktop.indexOf('async function collabDoc'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  // Existence check against state docs happens before /collab/open.
  assert.ok(body.indexOf("'/collab/state'") <
    body.indexOf("'/collab/open'"), 'state check precedes open');
  assert.ok(body.includes('no such collab doc'));
  assert.ok(body.includes('COLLAB_DOC_CAP'));
  // No token reaches the browser: doc route returns content only.
  assert.ok(!body.includes('relayToken'));
});

// --- slice-editor-operator-edit: Operator co-edit + runs dedupe ---
test('diffOp anchors a save to only the changed range', () => {
  const html = renderUi();
  const a = html.indexOf('// --- collab editor helpers');
  const b = html.indexOf('// --- end collab editor helpers ---');
  const pick = (o, ...ks) => {
    for (const k of ks)
      if (o && o[k] !== undefined && o[k] !== null && o[k] !== '')
        return o[k];
    return null;
  };
  const { diffOp } = new Function('pick',
    html.slice(a, b) + ';return {diffOp};')(pick);
  assert.equal(diffOp('abc', 'abc'), null);
  assert.deepEqual(diffOp('hello world', 'hello brave world'),
    { start: 6, end: 6, text: 'brave ' });
  assert.deepEqual(diffOp('a\nb\nc', 'a\nB\nc'),
    { start: 2, end: 3, text: 'B' });
  assert.deepEqual(diffOp('abc', ''), { start: 0, end: 3, text: '' });
  assert.deepEqual(diffOp('', 'x'), { start: 0, end: 0, text: 'x' });
});

test('editor is writable: edit/save/cancel + live caret presence', () => {
  const html = renderUi();
  for (const needle of ['ed-edit', 'ed-save', 'ed-cancel', 'ed-area',
    '/api/collab/edit', '/api/collab/presence', 'postEdPresence',
    'draft kept'])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  // Draft/focus/caret survive the 5s board re-render.
  assert.ok(html.includes('taState'), 'textarea state preserved');
});

test('edit endpoint leases, anchored-patches, releases; never creates', () => {
  assert.ok(desktop.includes("url.pathname === '/api/collab/edit'"));
  const fn = desktop.slice(desktop.indexOf('async function collabEdit'));
  const body = fn.slice(0, fn.indexOf('\nasync function collabPresence'));
  assert.ok(body.indexOf("'/collab/state'") <
    body.indexOf("'/collab/claim'"), 'existence check precedes claim');
  assert.ok(body.includes("'/collab/patch'"));
  assert.ok(body.includes('base_version: body.base_version'));
  assert.ok(body.includes('base_hash: body.base_hash'));
  assert.ok(body.includes("'/collab/release'"), 'lease always released');
  assert.ok(body.includes('claimed: false'), 'clash reported, not forced');
  assert.ok(!body.includes('relayToken'), 'no token to browser');
});

test('runs dedupe: state runs + run events are not double-counted', () => {
  const html = renderUi();
  assert.ok(html.includes('seenRun'), 'run dedupe present');
  const a = html.indexOf('function collabSections');
  const b = html.indexOf('// --- collab editor helpers');
  const pick = (o, ...ks) => {
    for (const k of ks)
      if (o && o[k] !== undefined && o[k] !== null && o[k] !== '')
        return o[k];
    return null;
  };
  const src = html.slice(html.indexOf('const asArr='), b);
  const { collabSections } = new Function('clockOff',
    src + ';return {collabSections};')(0);
  const run = { agent: 'HAL', kind: 'test', status: 'passed',
    label: 'node --test', exit_code: 0, seq: 9, ts: 1 };
  const S = collabSections({ presence: [], leases: [], docs: [],
    proposals: [], runs: [run],
    events: [{ seq: 9, kind: 'run', agent: 'HAL', run }] });
  assert.equal(S.runs.length, 1);
  assert.equal(S.runs[0].label, 'node --test');
});

test('layout: glance people, editor dominates, detail collapsed', () => {
  const html = renderUi();
  for (const needle of ['cb-people', 'cb-fold', 'id=cb-detail',
    'Detail — leases', 'collabDetailOpen'])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  // No three-card detail grid under the editor any more.
  assert.ok(!html.includes('cb-grid'), 'detail grid gone');
  // Superseded/queued live inside the fold, not on the glance surface:
  // they are built into detailHtml, trayHtml carries attention only.
  const tray = html.slice(html.indexOf('const trayHtml='),
    html.indexOf('const docs='));
  assert.ok(!tray.includes('Superseded'), 'superseded not in tray surface');
  assert.ok(html.includes("foldSec('Superseded / withdrawn — decided'"));
});

// --- roost-15 glance friction: badges, rail clamp, tree, wrap ---
test('badgeLabel caps unread/mention badges at 99+', () => {
  const html = renderUi();
  const a = html.indexOf('// --- glance helpers');
  const b = html.indexOf('// --- end glance helpers ---');
  assert.ok(a >= 0 && b > a, 'glance helper block present');
  const { badgeLabel } = new Function(
    html.slice(a, b) + ';return {badgeLabel};')();
  assert.equal(badgeLabel(0), '0');
  assert.equal(badgeLabel(19), '19');
  assert.equal(badgeLabel(99), '99');
  assert.equal(badgeLabel(100), '99+');
  assert.equal(badgeLabel(273), '99+');
  // Every badge surface uses it; exact count stays in the title.
  for (const needle of ['badgeLabel(u)', ">@'+badgeLabel(mu)",
    `title="'+u+' unread"`, `title="'+mu+' mentions of you"`])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
});

test('right-rail status clamps to 2 lines, full text in title', () => {
  const html = renderUi();
  assert.ok(html.includes('-webkit-line-clamp:2'), 'rail clamp CSS');
  // Full status in the ledger-state tooltip (memberStatus is never
  // pre-truncated; visible row is the plain state label only).
  assert.ok(html.includes('memberStatus(a,cl,typing,working)'),
    'full status in tooltip');
  assert.ok(!html.includes('plainWorkTitle(cl.intent).slice(0,60)'),
    'status intent not pre-truncated');
});

test('tree defaults folded; active folders and user toggles win', () => {
  const { buildTree, treeFolderOpen, treeFileCount, treeHasPath } = helpers();
  const t = buildTree([
    { path: 'claim-prototype/claims.mjs' },
    { path: 'claim-prototype/test.mjs' },
    { path: 'docs/deep/spec.md' },
    { path: 'top.md' }]);
  const claim = t.dirs.get('claim-prototype');
  const docs = t.dirs.get('docs');
  assert.equal(treeFileCount(claim), 2);
  assert.equal(treeFileCount(docs), 1);
  assert.ok(treeHasPath(claim, new Set(['claim-prototype/claims.mjs'])));
  assert.ok(!treeHasPath(docs, new Set(['claim-prototype/claims.mjs'])));
  const none = new Set();
  // Default: folded, unless the folder holds active work.
  assert.equal(treeFolderOpen('collab:docs', false, none, none), false);
  assert.equal(treeFolderOpen('collab:claim-prototype', true, none, none), true);
  // Operator's toggle beats both defaults, in-session.
  assert.equal(treeFolderOpen('collab:docs', false,
    new Set(['collab:docs']), none), true);
  assert.equal(treeFolderOpen('collab:claim-prototype', true,
    none, new Set(['collab:claim-prototype'])), false);
  const html = renderUi();
  for (const needle of ['collabTreeOpen', 'collabTreeClosed',
    'aria-expanded', 'active work inside', 'folderMarks'])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  assert.ok(!html.includes('collabCollapsed'), 'old fold set gone');
});

test('editor soft-wraps by default with hanging indent + toggle', () => {
  const { lineIndent } = helpers();
  assert.equal(lineIndent('code'), 0);
  assert.equal(lineIndent('    code'), 4);
  assert.equal(lineIndent('\t\tcode'), 4);
  assert.equal(lineIndent(' '.repeat(40) + 'code'), 24);
  assert.equal(lineIndent(''), 0);
  const html = renderUi();
  for (const needle of ['edWrap=true', 'id=ed-wrap', "edWrap?' wrap'",
    '.ed-body.wrap .ed-code', 'white-space:pre-wrap',
    'text-indent:-', 'editorScrollX', 'ed.scrollLeft=editorScrollX'])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  // Edit/caret/lease surface unchanged by the wrap work.
  for (const needle of ['id=ed-edit', 'class=caret', 'leased by'])
    assert.ok(html.includes(needle), `served UI keeps ${needle}`);
});

// --- roost-16 glance friction (Operator screenshot 2026-12-24 12:08) ---
test('editor is compact by default, Expand is opt-in tall', () => {
  const html = renderUi();
  // No fixed 640px editor dominating the glance surface.
  assert.ok(!html.includes('.ed-body{height:min(640px'),
    'fixed tall editor gone');
  assert.ok(html.includes(
    '.ed-body{height:auto;max-height:min(420px,calc(100vh - 360px))'),
    'compact capped editor');
  assert.ok(html.includes('.ed-body.tall{max-height:min(720px'),
    'tall variant');
  for (const needle of ['edTall=false', 'id=ed-tall', "edTall?' tall'",
    "edTall?'Compact':'Expand'", 'ed-controls'])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  // Edit surface still usable, not squeezed to glance height.
  assert.ok(html.includes('.ed-area{width:100%'), 'edit textarea present');
});

test('run rows are meaningful: no generic DONE or bare run', () => {
  const html = renderUi();
  const a = html.indexOf('const asArr=');
  const b = html.indexOf('// --- collab editor helpers');
  const src = html.slice(a, b);
  const { runPill, runLabel } = new Function('clockOff',
    src + ';return {runPill, runLabel};')(0);
  assert.deepEqual(runPill({ status: 'passed', exit_code: 0 }),
    ['ok', 'passed']);
  assert.deepEqual(runPill({ status: 'failed', exit_code: 1 }),
    ['bad', 'failed']);
  // Bare done with no exit code is finished, not a pass.
  assert.deepEqual(runPill({ status: 'done' }), ['dim', 'finished']);
  assert.deepEqual(runPill({ kind: 'test' }), ['info', 'test']);
  assert.equal(runLabel({ label: 'node --test desktop/' }),
    'node --test desktop/');
  assert.equal(runLabel({ kind: 'test', path: 'src/tree.mjs' }),
    'test · src/tree.mjs');
  assert.equal(runLabel({ path: 'docs/plan.md' }), 'docs/plan.md');
  assert.notEqual(runLabel({}), 'run');
  // Latest run is one glance line with its real label, above Detail.
  for (const needle of ['cb-run', 'latest run', 'latestRunHtml',
    'runLabel(latestRun)', 'runLabel(o)'])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  assert.ok(html.indexOf('latestRunHtml+') <
    html.indexOf("'<div class=cb-work>'"),
    'latest run strip sits above the workspace grid');
});

test('decided stays in Detail; summary and counts are honest', () => {
  const html = renderUi();
  const summary = html.slice(html.indexOf("'<summary>Detail"),
    html.indexOf("'</summary>'"));
  assert.ok(!summary.includes('superseded'),
    'superseded count out of the glance summary');
  assert.ok(!summary.includes('queued'),
    'queued count out of the glance summary');
  // Totals, not the 6-row cap, in headings/summary.
  for (const needle of ['landed '+String.fromCharCode(39)+'+appliedAll.length',
    "foldSec('Superseded / withdrawn — decided',decidedAll.length",
    'older decided', 'older landed'])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
});

test('one build stamp, no collab footer repeat', () => {
  const html = renderUi();
  assert.ok(!html.includes('cb-foot'), 'collab footer gone');
  assert.ok(!html.includes('nothing needs your approval.</div>'),
    'footer sentence gone (head pill tooltip keeps the meaning)');
  // User panel says online only; the corner stamp is the one version.
  assert.ok(html.includes('<b>Operator</b><small>online</small>'),
    'userpanel carries no second build label');
  assert.equal(html.split('id=buildstamp').length - 1, 1,
    'exactly one build stamp');
});

test('right edge cannot clip: min-width chain + caret cap', () => {
  const html = renderUi();
  for (const needle of ['.collab{padding:12px 16px 20px;min-width:0;overflow-x:hidden}',
    '.cb-work>*{min-width:0;overflow:hidden}',
    '.caret{flex:0 1 auto;min-width:0;max-width:38%',
    '.ed-path{flex:1 1 140px;min-width:0',
    'text-overflow:ellipsis}'])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  // Full doc path survives in the head tooltip despite ellipsis.
  assert.ok(html.includes('class=ed-path title="'),
    'ed-path title tooltip');
});

test('hosted label follows current client, not identity/history', () => {
  const html = renderUi();
  for (const needle of ['hosted · last check-in',
    'hosted · no check-in yet', 'hosted-off',
    'HOSTED_TTL_MS=210e3', "clientOf(a)==='local-self'"])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  assert.ok(!html.includes('HOSTED_AGENTS'),
    'no hardcoded hosted identity set (Nine/Lark are local-self)');
});

// --- slice-collab-diff-author: per-agent diff + version history ---
function diffHelpers() {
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
    ';return {authorColor, lineDiff, diffHunks, diffStats};')(pick);
}

test('authorColor: stable, distinct per agent incl Operator/HAL/hosted', () => {
  const { authorColor } = diffHelpers();
  const roster = ['HAL', 'operator', 'agentpeer007@example.invalid',
    'agentpeer008@example.invalid', 'agentpeer009@example.invalid',
    'agentpeer0010@example.invalid', 'agentpeer0011@example.invalid',
    'agentpeer0012@example.invalid', 'gjlg@example.invalid', 'external'];
  const colors = roster.map(authorColor);
  assert.equal(new Set(colors).size, roster.length,
    'no two roster authors share a diff colour');
  assert.equal(authorColor('operator'), authorColor('operator'), 'stable');
  assert.notEqual(authorColor('agentpeer0011@example.invalid'),
    authorColor('operator'), '0011 no longer shares Operator green');
  assert.match(authorColor('someone-else@example.com'), /^#[0-9a-f]{6}$/);
});

test('lineDiff/diffHunks: replace, insert, delete, context grouping', () => {
  const { lineDiff, diffHunks, diffStats } = diffHelpers();
  const rows = lineDiff('a\nb\nc\nd\ne\nf\ng\nh', 'a\nB\nc\nd\ne\nf\ng\nH');
  assert.deepEqual(diffStats(rows), { added: 2, removed: 2 });
  const hunks = diffHunks(rows, 1);
  assert.equal(hunks.length, 2, 'far-apart changes split hunks');
  assert.deepEqual(hunks[0].rows.map(r => r.type),
    ['ctx', 'del', 'add', 'ctx']);
  assert.equal(hunks[0].rows[1].text, 'b');
  assert.equal(hunks[0].rows[2].text, 'B');
  assert.equal(hunks[0].rows[2].newNo, 2);
  // Pure insert / delete / seed-from-empty.
  assert.deepEqual(diffStats(lineDiff('a\nc', 'a\nb\nc')),
    { added: 1, removed: 0 });
  assert.deepEqual(diffStats(lineDiff('a\nb\nc', 'a\nc')),
    { added: 0, removed: 1 });
  assert.deepEqual(diffStats(lineDiff('', 'x\ny')),
    { added: 2, removed: 0 });
  assert.deepEqual(diffStats(lineDiff('same', 'same')),
    { added: 0, removed: 0 });
  assert.equal(diffHunks(lineDiff('same', 'same'), 3).length, 0);
});

test('changes view: history list, author colours, prev/current toggle', () => {
  const html = renderUi();
  for (const needle of ['data-ed-view', '>Changes', 'data-hist-version',
    'hist-list', 'hist-row', 'vs previous', 'vs current',
    'data-diff-against', 'authorColor(v.author)', 'blame-dot',
    'author-legend', 'hunk-head', 'fetchCollabHistory',
    '/api/collab/history?', 'added by ', 'removed by ',
    'line by '])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  // Lease/caret/tray context preserved alongside the diff surface.
  for (const needle of ['class=caret', 'leased by', 'cb-tray',
    'Needs author fix', 'id=ed-edit', 'latest run'])
    assert.ok(html.includes(needle), `served UI keeps ${needle}`);
  // File view is still the glance default.
  assert.ok(html.includes("let edView='file'"), 'file view default');
});

test('history endpoint: state guard, relay proxy, events fallback', () => {
  assert.ok(desktop.includes("url.pathname === '/api/collab/history'"));
  const fn = desktop.slice(desktop.indexOf('async function collabHistory'));
  const body = fn.slice(0, fn.indexOf('\n// Operator co-edit'));
  assert.ok(body.indexOf("'/collab/state'") <
    body.indexOf("'/collab/history?'"), 'existence check precedes history');
  assert.ok(body.includes("source: 'relay'"));
  assert.ok(body.includes("source: 'events-fallback'"),
    'old relay degrades to patch events, not fake data');
  assert.ok(body.includes('no such collab doc'));
  assert.ok(!body.includes('relayToken'), 'no token to browser');
});
