// Refresh/reload preserve (2026-12-24, slice-dm-refresh-preserve):
// Operator: DMs visible, but a page refresh collapsed the conversation
// unreadable; same in the collab worktree. Root causes pinned here:
// selected DM/channel only in the URL hash, expanded Activity DM
// groups rebuilt closed by every 2s poll re-render, and scroll /
// tree folders / selected doc / File-Changes tab / diff pick /
// drafts in-memory only. The fix persists view state in
// localStorage (no secrets) and skips poll re-renders when nothing
// visible changed. Browser proof: desktop/shots/roost20-*.png.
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
const html = renderUi();
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

test('served script still compiles with the preserve block', () => {
  assert.doesNotThrow(() => new Function(script));
});

test('view state persists in localStorage and restores on load', () => {
  assert.match(script, /UI_STATE_KEY='agent-room-ui-v1'/);
  assert.match(script, /localStorage\.setItem\(UI_STATE_KEY/);
  assert.match(script, /localStorage\.getItem\(UI_STATE_KEY\)/);
  // Selected DM/channel, scroll, drafts, activity expansion.
  for (const field of ['target,scroll:scrollPos', 'drafts:composerDrafts',
    'activityOpen:', 'activityClosed:'])
    assert.ok(script.includes(field), `snapshot carries ${field}`);
  assert.match(script, /if\(validTarget\(u\.target\)\)target=u\.target/);
  assert.match(script, /pendingScroll\[k\]=scrollPos\[k\]/);
  // Saved on the way out too, not only on toggles.
  assert.match(script, /addEventListener\('beforeunload'/);
});

test('collab worktree state persists: tree, doc, tab, diff, scroll, draft', () => {
  for (const field of ['sel:collabSel', 'treeOpen:', 'treeClosed:',
    'edView,diffSel,diffAgainst', 'editorScroll,editorScrollX,histScroll',
    'treeScroll', 'detailOpen:collabDetailOpen', 'edDraft:ed'])
    assert.ok(script.includes(field), `collab snapshot carries ${field}`);
  assert.match(script, /collabTreeOpen\.add\(k\)/);
  assert.match(script, /Draft restored after refresh/);
  // Tree scroll is captured/restored across poll re-renders.
  assert.match(script, /data-tree=collab/);
  assert.match(script, /data-tree=shared/);
  assert.match(script, /el\.scrollTop=treeScroll\[el\.dataset\.tree\]/);
});

test('expanded Activity DM groups survive poll re-render and reload', () => {
  assert.match(script,
    /activityOpen\.has\(k\)\|\|\(activityFilter===k&&!activityClosed\.has\(k\)\)/);
  assert.match(script, /el\.ontoggle=\(\)=>\{/);
  // Explicit collapse is remembered, not re-opened by the filter.
  assert.match(script, /activityOpen\.delete\(k\);activityClosed\.add\(k\)/);
});

test('unchanged polls skip the full re-render (no collapse/jump)', () => {
  assert.match(script, /function refreshSig\(\)/);
  assert.match(script, /if\(sig===lastRefreshSig\)return;/);
  assert.match(script, /if\(!force&&sig===lastCollabSig/);
  // Online/typing transitions still render (computed fresh per poll).
  assert.match(script, /AGENTS\.map\(a=>online\(a\)\?1:0\)/);
  assert.match(script, /typingFresh\(a\)\?\.typing_channel/);
});

test('composer drafts are per-conversation and cleared on send', () => {
  assert.match(script, /captureComposerDraft\(\);saveUiStateSoon\(\);/);
  assert.match(script, /targets\(\);restoreComposerDraft\(\);/);
  assert.match(script, /delete composerDrafts\[target\];saveUiState\(\);/);
});

test('no secrets in persisted state', () => {
  const block = script.slice(script.indexOf('refresh/reload preserve'),
    script.indexOf('end refresh/reload preserve'));
  assert.ok(block.length > 500, 'preserve block present');
  assert.doesNotMatch(block, /relayToken|TOKEN|password|key\.pem|authorization/i);
});
