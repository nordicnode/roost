// Roost-36 PARTIAL fold: Ten per-agent diff chips
// (slice-collab-diff-per-agent-desktop-wiring-ten) + Muse live
// diff-comment resolve (slice-collab-diff-comments-resolve-live-muse)
// spliced into desktop/agent-room.mjs. Pure helpers are extracted
// from the served UI exactly as the browser runs them.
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
  const c = html.indexOf('// --- comment resolve live');
  const d = html.indexOf('// --- end comment resolve live ---');
  return new Function('pick', 'esc', html.slice(c, d) + html.slice(a, b) +
    ';return {desktopPerAgentDiff,perAgentFilterSelection,' +
    'desktopPerAgentChipsHtml,createCommentResolveLive};')(pick, esc);
}

test('served UI compiles, roost-36, both folds wired', () => {
  const html = renderUi();
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  assert.doesNotThrow(() => new Function(m[1]));
  assert.ok(desktop.includes(`UI_VERSION = '${desktopVersion()}'`));
  for (const needle of ['desktopPerAgentDiff', 'data-per-agent-index',
    'diffAgentFilter', 'commentResolveLive.begin',
    'commentResolveLive.ack', 'commentResolveLive.applyRemote',
    'resolve_pending', 'Saving…',
    "body:{comment_id:id,resolved:target}"])
    assert.ok(html.includes(needle), `served UI has ${needle}`);
  // The old fire-and-forget resolve handler is gone.
  assert.ok(!html.includes(
    "resolved:b.dataset.resolved==='1'})}).catch(()=>{});"));
});

test('per-agent chips: aggregation, unknown counts, tray, filter', () => {
  const { desktopPerAgentDiff, perAgentFilterSelection,
    desktopPerAgentChipsHtml } = helpers();
  const versions = [
    { version: 1, author: 'ten@x', added: 10, removed: 2 },
    { version: 2, author: 'operator', added: 3, removed: 0 },
    { version: 3, author: 'ten@x', added: 4, removed: null },
  ];
  const tray = [
    { author: 'ten@x', status: 'conflict',
      ops: [{ text: 'a\nb\n', deleted: 'old' }] },
    { author: 'operator', status: 'queued', ops: [{ text: 'x' }] },
    { author: 'operator', status: 'applied', ops: [{ text: 'in v2' }] },
    { author: 'muse@x', status: 'superseded', ops: [] },
  ];
  let s = desktopPerAgentDiff({ versions, tray });
  assert.equal(s.chips.length, 2); // applied/decided make no chip
  assert.deepEqual([s.chips[0].adds, s.chips[0].dels,
    s.chips[0].versions, s.chips[0].tray, s.chips[0].latestVersion],
    [16, 3, 2, 1, 3]);
  assert.equal(s.chips[0].delsKnown, false); // unknown, never faked 0
  assert.deepEqual([s.totals.versions, s.totals.tray], [3, 2]);
  s = desktopPerAgentDiff({ versions, tray, filter: 'operator' });
  assert.deepEqual(s.visibleVersions.map(v => v.version), [2]);
  assert.equal(s.visibleTray.length, 1);
  assert.equal(s.hiddenTray, 1); // hidden tray counted, not silent
  s = desktopPerAgentDiff({ versions, tray, filter: 'gone@x' });
  assert.equal(s.filter, null);
  assert.equal(s.fellBack, true);
  assert.equal(s.visibleVersions.length, 3);
  s = desktopPerAgentDiff({ versions, tray });
  assert.deepEqual(perAgentFilterSelection(s, 0),
    { filter: 'ten@x', diffSel: 3 }); // pins author's latest
  assert.deepEqual(perAgentFilterSelection(
    desktopPerAgentDiff({ versions, tray, filter: 'operator' }), 1),
    { filter: null, diffSel: null }); // re-click clears
  assert.deepEqual(perAgentFilterSelection(s, -1),
    { filter: null, diffSel: null });
  const html = desktopPerAgentChipsHtml(
    desktopPerAgentDiff({ versions, tray, filter: 'operator' }),
    { short: a => a === 'operator' ? 'Operator' : 'Ten',
      authorColor: () => '#e67e22' });
  assert.ok(html.includes('>Ten</span>') && html.includes('>Operator</span>'));
  assert.ok(!html.includes('@')); // no roster id in the DOM
  assert.ok(html.includes('data-per-agent-index="1" aria-pressed="true"'));
  assert.ok(html.includes('−?'));
  assert.ok(html.includes('1 tray item by other authors hidden'));
  assert.ok(desktopPerAgentChipsHtml(
    desktopPerAgentDiff({ versions: [versions[1]] })).includes('All'));
  assert.ok(desktopPerAgentChipsHtml(desktopPerAgentDiff({}))
    .includes('No changes recorded'));
  assert.ok(!desktopPerAgentChipsHtml(s,
    { short: () => '<script>' }).includes('<script>'));
});

test('comment resolve live: optimistic, rollback, remote fence', () => {
  const { createCommentResolveLive } = helpers();
  const live = createCommentResolveLive();
  const comments = [{ id: 'c1', resolved: false },
    { id: 'c2', resolved: false }];
  const begun = live.begin('c1', false, true);
  assert.equal(begun.optimistic, true);
  // Relay accepts comment_id, not Muse model's {id}.
  assert.deepEqual(begun.request.body,
    { comment_id: 'c1', resolved: true });
  let shown = live.overlay(comments);
  assert.equal(shown[0].resolved, true); // optimistic before POST
  assert.equal(shown[0].resolve_pending, true);
  assert.equal(live.begin('c1', true, true).noop, true); // double-click
  assert.equal(live.begin('c1', true, false).error, 'resolve-pending');
  const rolled = live.ack('c1', { ok: false, error: 'nope' });
  assert.equal(rolled.rolledBack, true);
  shown = live.overlay(comments);
  assert.equal(shown[0].resolved, false); // exact pre-click state
  assert.equal(live.errorFor('c1'), 'nope');
  assert.equal(live.ack('c1', { ok: true }).ok, false); // no pending
  // Success holds until polled state catches up, then releases.
  live.begin('c1', false, true);
  assert.deepEqual(live.ack('c1', { ok: true, resolved: true }),
    { ok: true, resolved: true });
  assert.equal(live.overlay(comments)[0].resolved, true);
  assert.equal(live.overlay([{ id: 'c1', resolved: true }])[0].resolved,
    true);
  assert.equal(live.overlay(comments)[0].resolved, false); // caught up
  // Remote event: seq-fenced, ignored kinds, server-wins conflict.
  assert.equal(live.applyRemote({ seq: 5, kind: 'collab.presence' })
    .reason, 'ignored-kind');
  assert.equal(live.applyRemote({ seq: 5,
    kind: 'collab.comment_resolved', comment_id: 'c2', resolved: true })
    .reason, 'replay');
  live.begin('c2', false, true);
  const conf = live.applyRemote({ seq: 6,
    kind: 'collab.comment_resolved', comment_id: 'c2', resolved: false });
  assert.equal(conf.conflict, true);
  assert.equal(live.isPending('c2'), false);
  assert.match(live.errorFor('c2'), /someone else/);
  live.begin('c2', false, true);
  const acked = live.applyRemote({ seq: 7,
    kind: 'collab.comment_resolved', comment_id: 'c2', resolved: true });
  assert.equal(acked.acked, true);
  assert.equal(live.isPending('c2'), false);
});
