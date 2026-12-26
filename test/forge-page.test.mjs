// Operator 2026-12-25 13:20: "We also need a forge page, I think.
// Unless it's not needed." It is: forge-lite had only a collapsed
// summary on the job board. Full page: main, branches/tasks with
// owners/jobs/scopes/base/head, diff, non-author review, landing
// queue position/blocked/conflict tray, landed history,
// cleanup/stale, plain states. Wren's diff/PR job keeps the diff
// engine; this page consumes the live forge diff route.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopVersion } from './helpers/hygiene.mjs';

const desk = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const block = desk.match(
  /\/\/ --- forge page helpers \(test extracts this block\) ---([\s\S]*?)\/\/ --- end forge page helpers ---/)[1];
const rendered = new Function('return `' + block + '`')();
const { forgePlainState, forgeCanReview, forgeMatches, forgeQueuePos, forgeIsStale } =
  new Function(rendered +
    ';return {forgePlainState,forgeCanReview,forgeMatches,forgeQueuePos,forgeIsStale}')();

const now = 1_798_234_000_000;
const entry = (state, extra = {}) => ({
  job_id: 'job-x', agent: 'Bond', branch: 'agents/bond/x',
  state, created_at: now - 3600e3, updated_at: now - 60e3, ...extra });

test('roost-89: Forge is a full-page main view', () => {
  assert.ok(desk.includes(`UI_VERSION = '${desktopVersion()}'`));
  assert.match(desk, /item\('work'\)/); // PR-7 Work nav; #forge deep link stays
  assert.match(desk, /target==='forge'/);
  assert.match(desk, /id=forge-body/);
  assert.match(desk, /function renderForgePage\(/);
  assert.match(desk, /function paintForge\(\)/);
  assert.match(desk, /refreshForgePage\(true\)/);
  assert.match(desk, /Boot deep-link to a full page/);
  assert.ok(desk.indexOf('forgeRefreshing=false') < desk.indexOf('Boot deep-link'), 'forge state before boot');
  assert.match(desk, /Open Forge page/);
  // Composer hidden, poll does not rebuild the page under Operator.
  assert.match(desk, /\['work','collab','activity','mentions','jobs','forge','research'\]\.includes\(target\)/);
  assert.match(desk, /if\(target==='work'\|\|target==='jobs'\|\|target==='forge'\|\|target==='research'\)\{/);
});

test('plain states say what blocks next', () => {
  assert.equal(forgePlainState(entry('claimed'), [], now).label, 'Working');
  assert.match(forgePlainState(entry('claimed'), [], now).blocked,
    /submit for review/);
  assert.equal(forgePlainState(entry('review',
    { assigned_reviewer: 'Nord' }), [], now).label,
    'Agent review: @Nord');
  assert.match(forgePlainState(entry('review',
    { assigned_reviewer: 'Nord' }), [], now).blocked,
    /Nothing for Operator — agents review and land/);
  assert.equal(forgePlainState(entry('review'), [], now).label,
    'Agent review: assigning');
  assert.equal(forgePlainState(entry('approved'), [], now).label,
    'Approved — agents landing');
  const q = forgePlainState(entry('queued'), ['job-a', 'job-x'], now);
  assert.equal(q.label, 'In landing queue');
  assert.match(q.blocked, /Position 2/);
  assert.equal(forgeQueuePos(entry('queued'), ['job-a', 'job-x']), 2);
  assert.equal(forgePlainState(entry('conflict'), [], now).label, 'Conflict');
  assert.match(forgePlainState(entry('conflict'), [], now).blocked, /rebase/);
  assert.equal(forgePlainState(entry('landed', { landed_sha: 'abcdef123' }),
    [], now).label, 'Landed');
  assert.equal(forgePlainState(entry('released'), [], now).label, 'Released');
});

test('stale claimed/conflict reads Stale, landed never stale', () => {
  const old = entry('claimed', { updated_at: now - 8 * 24 * 3600e3 });
  assert.equal(forgeIsStale(old, now), true);
  assert.equal(forgePlainState(old, [], now).label, 'Stale');
  assert.equal(forgeMatches(old, 'cleanup', [], now), true);
  assert.equal(forgeMatches(old, 'working', [], now), false);
  assert.equal(forgeIsStale(entry('landed',
    { updated_at: now - 30 * 24 * 3600e3 }), now), false);
});

test('review is non-author only', () => {
  assert.equal(forgeCanReview(entry('review'), 'Operator'), false);
  assert.equal(forgeCanReview(entry('review'), 'Nord'), true);
  assert.equal(forgeCanReview(entry('review'), 'Bond'), false);
  assert.equal(forgeCanReview(entry('claimed'), 'Operator'), false);
  assert.equal(forgeCanReview(entry('landed'), 'Operator'), false);
});

test('filters cover queue, conflict tray, landed, cleanup', () => {
  assert.equal(forgeMatches(entry('approved'), 'queue', [], now), true);
  assert.equal(forgeMatches(entry('queued'), 'queue', [], now), true);
  assert.equal(forgeMatches(entry('conflict'), 'conflict', [], now), true);
  assert.equal(forgeMatches(entry('landed'), 'landed', [], now), true);
  assert.equal(forgeMatches(entry('released'), 'cleanup', [], now), true);
  assert.equal(forgeMatches(entry('review'), 'review', [], now), true);
  assert.match(desk, /Conflict tray/);
  assert.match(desk, /Landed history/);
  assert.match(desk, /Cleanup \/ stale/);
});

test('page shows owners, scopes, base/head, diff, actions', () => {
  for (const needle of ['Scope', 'Base → head', 'Files changed',
    'Diff', 'Reviews', 'History', 'Landing queue:',
    'Agent review', 'Nothing for Operator — agents review and land',
    'Open job']) {
    assert.ok(desk.includes(needle), needle);
  }
});

test('desktop proxy is read-only: agents review/land, not Operator', () => {
  assert.match(desk, /url\.pathname\.startsWith\('\/api\/forge\/'\)/);
  assert.doesNotMatch(desk, /Needs review|Waiting for a non-author/);
  assert.doesNotMatch(desk, /data-forge-action=(approve|changes|land|cleanup)/);
  assert.match(desk, /\['review','Agent review'\]/);
  assert.match(desk, /sub === '\/diff'/);
  // Claim/submit (fence-bearing) are never proxied to the browser.
  const proxy = desk.slice(desk.indexOf("url.pathname === '/api/forge'"),
    desk.indexOf("url.pathname === '/api/collab/state'"));
  assert.doesNotMatch(proxy, /'\/claim'|'\/submit'|fence_token/);
});

test('forge list/detail scroll independently (Operator 13:34 cannot scroll)', () => {
  // Root: #forge-body was a plain block, so .forge-grid flex:1 had
  // no bounded height; panes grew to content inside #msgs
  // overflow:hidden and nothing could scroll.
  assert.match(desk, /#forge-body\{flex:1;min-height:0;display:flex;flex-direction:column\}/);
  assert.match(desk, /\.forge-grid\{flex:1;min-height:0;display:grid;/);
  assert.match(desk, /\.forge-list,\.forge-detail\{min-height:0;max-height:100%;overflow-y:auto;overscroll-behavior:contain;/);
  assert.match(desk, /#msgs\.forge-mode\{padding:0;overflow:hidden\}/);
  // Keyboard: both panes focusable so arrows/PageDown scroll them.
  assert.match(desk, /class=forge-list tabindex=0/);
  assert.match(desk, /class=forge-detail tabindex=0/);
  // Narrow: stacked panes each keep their own scroll, never
  // overflow:visible into the hidden-overflow page.
  assert.match(desk, /grid-template-rows:minmax\(180px,38%\) minmax\(0,1fr\)/);
  assert.doesNotMatch(desk, /\.forge-list,\.forge-detail\{overflow:visible\}/);
  // Scroll position survives the 10s repaint.
  assert.match(desk, /keepList=listEl\?listEl\.scrollTop:0,keepDetail=detailEl\?detailEl\.scrollTop:0/);
});
