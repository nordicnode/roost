// Mobile collab glance (Android 0.4.6 / desktop roost-36):
// Operator at phone width got walls of text. People-first cards
// (who/what/where), compact changed files, runs/leases/tray/
// all-docs/activity collapsed, editor/diff on tap, >=44px tap
// targets, reply button in its own reserved lane.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopVersion } from './helpers/hygiene.mjs';

const html = readFileSync(
  new URL('../android/assets/index.html', import.meta.url), 'utf8');
const desktop = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

test('android glance: people first, folds collapsed, no doc wall', () => {
  const seg = html.slice(html.indexOf("tab === 'collab'"),
    html.indexOf('restoreMsgImgs(main, oldImgs)'));
  // Order: people, changed, latest run, then folds.
  const at = s => seg.indexOf(s);
  assert.ok(at('People — who') < at('Changed files'));
  assert.ok(at('Changed files') < at("foldHtml('runs'"));
  assert.ok(at("foldHtml('tray'") > at('Latest run'));
  for (const id of ['runs', 'leases', 'docs', 'activity'])
    assert.match(seg, new RegExp(`foldHtml\\('${id}'`));
  // The old wall (200 alphabetical doc cards + 20 event cards
  // inline) is gone; docs live in the fold, capped + searchable.
  assert.ok(!seg.includes('slice(0, 200)'));
  assert.match(seg, /slice\(0, 30\)/); // Nord search cap (0.4.7)
  assert.match(html, /collabFolds/); // folds survive the poll
  // Summary line, not a paragraph.
  assert.match(seg, /working ·/);
  assert.match(seg, /tray clear/);
});

test('android glance: tap targets + reply lane', () => {
  assert.match(html, /\.replybtn\{[^}]*min-width:44px;min-height:44px/);
  assert.match(html, /\.msg\{margin:2px -6px;padding:3px 56px/);
  assert.match(html, /\.person-card\{[^}]*min-height:60px/);
  assert.match(html, /\.file-row\{[^}]*min-height:56px/);
  assert.match(html, /details\.fold>summary\{[^}]*min-height:52px/);
  assert.match(html, /\.doc-tabs button\{flex:1;min-height:48px/);
  assert.match(html, /nav button\{[^}]*min-height:52px/);
  assert.match(html, /#collabSearch\{[^}]*min-height:48px[^}]*font-size:16px/);
  // What/where clamp, never a wall.
  assert.match(html, /\.p-what\{[^}]*-webkit-line-clamp:2/);
  assert.match(html, /\.p-where\{[^}]*text-overflow:ellipsis/);
});

test('android glance: editor/diff on tap only', () => {
  assert.match(html, /data-docview="changes"/);
  assert.match(html, /\/collab\/history\?/);
  assert.match(html, /collabDocView = 'file'/); // opens on File
  // History loads from the Changes tap, cached by path+version.
  assert.match(html, /collabHistKey !== d\.path \+ '\|' \+ d\.version/);
});

test('android glance helpers: people merge + changed files', () => {
  const seg = html.slice(html.indexOf('// --- mobile collab glance helpers'),
    html.indexOf('async function withdrawTray'));
  const peers = html.slice(html.indexOf('const PEERS'),
    html.indexOf('const CHANNELS'));
  const identity = html.slice(html.indexOf('// Canonical identity'),
    html.indexOf('const initials'));
  const fn = new Function('collab', 'presence', 'isOnline', 'esc',
    peers + identity + seg +
    '; return { collabPeople, changedFiles, diffLinesHtml, fmtAgo };');
  const esc = s => String(s ?? '');
  const collab = {
    presence: [
      { agent: 'agentpeer008@example.invalid', status: 'thinking',
        intent: 'diagnosing presence', path: 'roost-dev/a.md', ts: 5 },
      { agent: 'agentpeer007@example.invalid', status: 'idle', intent: '', path: '' },
    ],
    leases: [{ agent: 'agentpeer008@example.invalid', path: 'android/assets/index.html',
      intent: 'mobile glance' }],
    events: [
      { kind: 'patch.applied', agent: 'agentpeer008@example.invalid',
        path: 'android/assets/index.html', added: 10, removed: 2,
        intent: 'glance', version: 30, ts: 100 },
      { kind: 'patch.applied', agent: 'HAL',
        path: 'android/assets/index.html', added: 3, removed: 1,
        intent: 'glance 2', version: 31, ts: 200 },
      { kind: 'doc.opened', agent: 'HAL', path: 'x.md', ts: 300 },
      { kind: 'patch.applied', agent: 'agentpeer007@example.invalid',
        path: 'desktop/agent-room.mjs', added: 5, removed: 0,
        intent: 'mobile css', version: 9, ts: 150 },
    ],
  };
  const { collabPeople, changedFiles, diffLinesHtml } =
    fn(collab, {}, id => id === 'HAL', esc);
  const { working, rest } = collabPeople();
  // Lease upgrades Nord thinking -> editing, intent/path from lease.
  assert.equal(working.length, 1);
  assert.equal(working[0].status, 'editing');
  assert.equal(working[0].intent, 'mobile glance');
  assert.equal(working[0].path, 'android/assets/index.html');
  // Idle Bond + online HAL + offline rest are chips, not cards.
  assert.equal(rest.find(p => p.a === 'agentpeer007@example.invalid').status, 'idle');
  assert.equal(rest.find(p => p.a === 'HAL').status, 'online');
  const changed = changedFiles();
  assert.equal(changed.length, 2); // doc.opened is not a change
  assert.equal(changed[0].path, 'android/assets/index.html');
  assert.deepEqual(changed[0].authors,
    ['agentpeer008@example.invalid', 'HAL']);
  assert.equal(changed[0].added, 13);
  assert.equal(changed[0].removed, 3);
  assert.equal(changed[0].version, 31);
  // Diff: one honest hunk from before/after.
  const diff = diffLinesHtml({ selected: {
    before_content: 'a\nold\nc', after_content: 'a\nnew\nc' } });
  assert.match(diff, /diff-line del">− old/);
  assert.match(diff, /diff-line add">\+ new/);
  assert.ok(!diff.includes('>− a') && !diff.includes('>+ c'));
});

test('desktop mobile: people cards, compact changed, capped editor', () => {
  const mobile = desktop.slice(desktop.indexOf('@media(max-width:760px){\n body'));
  assert.match(mobile, /\.cb-people\{display:grid;grid-template-columns:1fr/);
  assert.match(mobile, /\.person \.pintent\{[^}]*-webkit-line-clamp:2/);
  assert.match(mobile, /\.person \.ppath\{flex:1 1 100%/);
  assert.match(mobile, /\.cf-intent,\.diffstat,\.kbd-hint\{display:none\}/);
  assert.match(mobile, /\.person\.idle \.pintent\{display:none\}/);
  assert.match(mobile, /\.tree\{max-height:220px\}/);
  assert.match(mobile, /\.ed-body,\.diff-body\{max-height:46dvh\}/);
  assert.match(mobile, /\.cb-fold>summary\{min-height:48px/);
  assert.match(mobile, /\.tree-row\{min-height:44px/);
  assert.match(mobile, /\.ed-btn,\.ed-tabs button\{min-height:44px/);
  assert.match(mobile, /\.diff-split\{grid-template-columns:1fr\}/);
  // D10: no permanent Reply button on mobile; 44px overflow (⋯)
  // reveals 44px Reply/Trace, long-press replies directly.
  assert.match(mobile, /\.msgmore\{display:flex;[^}]*width:44px;height:44px/);
  assert.match(mobile, /\.m \.replybtn,\.m \.tracebtn\{display:none\}/);
  assert.match(mobile, /\.m\.actions-open \.replybtn[^}]*min-height:44px/);
  assert.match(mobile, /#mobilenav button\{min-height:52px\}/);
  assert.ok(desktop.includes(`UI_VERSION = '${desktopVersion()}'`));
});
