// Scroll-jump + attachment flicker + mobile reply overlap
// (2026-12-24, desktop roost-34 / Android 0.4.5): Operator scrolled up
// to read and refresh/poll jumped to latest; onscreen attachments
// flickered on re-render; the mobile reply button overlapped text.
// Root causes: numeric scrollTop only (height shifts above the
// viewport move the reading position), a clamped pending restore
// was consumed then counted as near-bottom (<160px) so the next
// poll stuck to the bottom, and innerHTML re-renders recreated
// onscreen <img> nodes (reserved frames stop collapse, not the
// re-decode flash). Fix: message-id anchor + offset preserve,
// 80px near-bottom, clamped restore stays pending, new-messages
// pill instead of jumping, live img nodes moved across re-renders,
// reserved reply-button lane at mobile widths.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { androidVersion, androidBuildVersion, desktopVersion } from './helpers/hygiene.mjs';

const desktop = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const android = readFileSync(
  new URL('../android/assets/index.html', import.meta.url), 'utf8');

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
      return new Function('UI_VERSION', 'AGENTS', 'DOCS_BODY',
        'displayNames', 'return `' + tpl + '`;')(
        'test', ['HAL'], '<h2>Docs</h2>', () => ({}));
    }
    i = j + 1;
  }
}
const html = renderUi();
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

test('desktop roost-34: anchor helpers, 80px bottom, script compiles', () => {
  assert.ok(desktop.includes(`UI_VERSION = '${desktopVersion()}'`));
  assert.doesNotThrow(() => new Function(script));
  assert.match(script, /const NEAR_BOTTOM_PX=80;/);
  assert.match(script, /function scrollAnchorOf\(d\)/);
  assert.match(script, /function alignScrollAnchor\(d,a\)/);
  assert.match(script, /function preserveMsgImgs\(d\)/);
  assert.match(script, /function restoreMsgImgs\(d,map\)/);
  // Old 160px near-bottom is gone everywhere.
  assert.doesNotMatch(script, /clientHeight<160/);
});

test('desktop: poll holds anchor scrolled up, sticks only near bottom', () => {
  assert.match(script, /const anchorBefore=switched\?null:scrollAnchorOf\(d\);/);
  assert.match(script, /else if\(nearBottom\)\{d\.scrollTop=d\.scrollHeight;newBelow\[target\]=0;\}/);
  assert.match(script, /if\(!alignScrollAnchor\(d,anchorBefore\)\)d\.scrollTop=keepScroll;/);
  // New arrivals while scrolled up pill instead of jumping.
  assert.match(script, /newBelow\[target\]=\(newBelow\[target\]\|\|0\)\+arrived;/);
  assert.match(html, /id=newmsgs-pill/);
  assert.match(script, /new message/);
  assert.match(script, /getElementById\('newmsgs-pill'\)\.onclick/);
});

test('desktop: refresh/room-switch restore anchor, clamped stays pending', () => {
  // Anchor persisted + restored alongside scrollPos/scrollBottom.
  assert.match(script, /scrollBottom,scrollAnchor,drafts:composerDrafts/);
  assert.match(script, /scrollAnchor\[k\]=pendingAnchor\[k\]=/);
  assert.match(script, /alignScrollAnchor\(d,pendingAnchor\[target\]\)/);
  assert.match(script, /alignScrollAnchor\(d,scrollAnchor\[target\]\)/);
  // Clamped restore is not consumed (would read as near-bottom next poll).
  assert.match(script, /if\(d\.scrollTop>=pendingScroll\[target\]-4\)/);
  // captureScroll records the anchor for the room being left.
  assert.match(script, /const a=scrollAnchorOf\(d\);\s*\n if\(a\)scrollAnchor\[renderedTarget\]=a;/);
});

test('desktop: onscreen img nodes survive re-render (no flicker)', () => {
  assert.match(script, /const oldImgs=preserveMsgImgs\(d\);/);
  // Restored in collab, activity and chat branches.
  assert.equal((script.match(/restoreMsgImgs\(d,oldImgs\)/g) || []).length, 3);
  assert.match(script, /old\.getAttribute\('src'\)===img\.getAttribute\('src'\)/);
  assert.match(script, /img\.replaceWith\(old\)/);
  // Reserved frame from roost-32 still in place.
  assert.match(html, /\.m img\.msgimg\{[^}]*aspect-ratio:4\/3/);
});

test('desktop mobile: reply button in-flow, no text overlap', () => {
  assert.match(html, /\.m\{padding:2px 12px 2px 56px\}/);
  assert.match(html, /\.m \.replybtn\{position:static;opacity:1;margin-left:8px/);
});

test('android 0.4.5: anchor + img preserve + pill + reply lane', () => {
  assert.ok(android.includes(`id="app-ver">${androidVersion()}<`));
  assert.match(android, /function scrollAnchorOf\(main\)/);
  assert.match(android, /function alignScrollAnchor\(main, a\)/);
  assert.match(android, /function preserveMsgImgs\(main\)/);
  assert.match(android, /restoreMsgImgs\(main, oldImgs\);/);
  assert.match(android, /wasNearBottom/);
  assert.match(android, /id="newPill"/);
  assert.match(android, /newBelowCount \+= arrived/);
  // Reply lane: 56px right padding, 44px-min button inside it (0.4.6).
  assert.match(android, /\.msg\{margin:2px -6px;padding:3px 56px 3px 6px/);
  assert.match(android, /\.replybtn\{position:absolute;right:4px;top:2px;min-width:44px;min-height:44px/);
  const build = readFileSync(
    new URL('../android/build.sh', import.meta.url), 'utf8');
  assert.ok(build.includes(`--version-name ${androidBuildVersion()}`));
});

test('android 0.4.28: no estimated heights, identity-guarded re-pin', () => {
  // Operator 2026-12-26: every new message jumped the chat to a
  // different place. content-visibility:auto reset skipped
  // messages to the 72px intrinsic estimate on each poll
  // rebuild, so anchor/bottom maths used fake heights.
  assert.doesNotMatch(android, /content-visibility\s*:/);
  assert.doesNotMatch(android, /contain-intrinsic-size\s*:/);
  // Deferred align/re-pin guard on scrollTop identity; the old
  // lastScrollAt guard was cancelled by the align's own
  // programmatic scroll event.
  assert.match(android, /Math\.abs\(main\.scrollTop - alignedAt\) > 2/);
  assert.match(android, /Math\.abs\(main\.scrollTop - pinnedAt\) > 2/);
  assert.doesNotMatch(android, /lastScrollAt === scrollAt/);
  // Anchor only within the same tab + conversation.
  assert.match(android, /const sameView = !switchedTab && prevConvKey === ck;/);
  assert.match(android, /const anchorBefore = sameView \? scrollAnchorOf\(main\) : null;/);
});
