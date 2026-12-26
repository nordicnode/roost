// Android scrolled-up position shifts on new message/tag
// (th-d4a9403266bf86fc, 0.4.19): window eviction dropped the
// anchor message out of the DOM, native scroll anchoring
// double-compensated the manual align, and late layout moved
// content after the synchronous align. Fix pins + functional
// checks of the pure window-freeze and anchor-chain logic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { androidVersion, androidBuildVersion } from './helpers/hygiene.mjs';

const android = readFileSync(
  new URL('../android/assets/index.html', import.meta.url), 'utf8');
const build = readFileSync(
  new URL('../android/build.sh', import.meta.url), 'utf8');

function extract(name) {
  const start = android.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `${name} present`);
  let depth = 0;
  for (let i = android.indexOf('{', start); i < android.length; i++) {
    if (android[i] === '{') depth++;
    else if (android[i] === '}' && --depth === 0)
      return android.slice(start, i + 1);
  }
  throw new Error(`${name} unterminated`);
}

test('0.4.19: native scroll anchoring off, manual anchor sole adjuster', () => {
  assert.match(android, /main\{[^}]*overflow-anchor:none/);
  assert.ok(android.includes(`id=\"app-ver\">${androidVersion()}<`));
  assert.ok(android.includes(`ANDROID_VERSION = '${androidVersion()}'`));
  assert.ok(build.includes(`--version-name ${androidBuildVersion()}`));
  // Seen-by removal (0.4.16) stays removed.
  assert.doesNotMatch(android, /Seen by|seenby|seenByFor/);
});

test('window freeze: arrivals never evict rendered messages scrolled up', () => {
  const grow = new Function('MSG_WINDOW',
    `${extract('growWindowForIngest')}; return growWindowForIngest;`)(80);
  // 80 shown of 200, 3 arrive while scrolled up: window 83, so the
  // same 80 stay rendered and the 3 new append below.
  assert.equal(grow({ window: 80, prevShown: 80, prevListLen: 200,
    listLen: 203, scrolledUp: true }), 83);
  // Repeated arrivals keep growing, never shrink.
  assert.equal(grow({ window: 83, prevShown: 83, prevListLen: 203,
    listLen: 204, scrolledUp: true }), 84);
  // No arrival (tag/presence re-render): window unchanged.
  assert.equal(grow({ window: 80, prevShown: 80, prevListLen: 200,
    listLen: 200, scrolledUp: true }), 80);
  // Near bottom / not scrolled up: normal sliding window.
  assert.equal(grow({ window: 80, prevShown: 80, prevListLen: 200,
    listLen: 203, scrolledUp: false }), 80);
  // Widened window (load earlier) is preserved.
  assert.equal(grow({ window: 160, prevShown: 160, prevListLen: 200,
    listLen: 201, scrolledUp: true }), 161);
  // Wired into both conversation branches before windowed().
  assert.equal((android.match(
    /freezeWindowWhileScrolledUp\(list, ck, wasNearBottom\);/g) || [])
    .length, 2);
  assert.match(android,
    /if \(forceScroll \|\| wasNearBottom \|\| renderedWin\.key !== ck\) return;/);
});

test('anchor chain: first surviving message re-aligns exactly', () => {
  const align = new Function('document',
    `${extract('alignScrollAnchor')}; return alignScrollAnchor;`);
  // Fake DOM: anchor a1 evicted, a2 survives 30px below its
  // captured offset after rebuild => scrollTop += 30 exactly.
  const els = { 'msg-a2': { getBoundingClientRect: () => ({ top: 130 }) } };
  const main = { scrollTop: 500, contains: () => true,
    getBoundingClientRect: () => ({ top: 100 }) };
  const fn = align({ getElementById: id => els[id] || null });
  assert.equal(fn(main, { id: 'a1', offset: -10, chain: [
    { id: 'a1', offset: -10 }, { id: 'a2', offset: 0 }] }), true);
  assert.equal(main.scrollTop, 530);
  // Whole chain gone: honest false, caller keeps numeric scroll.
  assert.equal(fn(main, { id: 'x', offset: 0,
    chain: [{ id: 'x', offset: 0 }] }), false);
  assert.equal(main.scrollTop, 530);
  // Capture builds a 5-deep chain from the topmost visible.
  assert.match(android, /msgs\.slice\(start, start \+ 5\)/);
});

test('late layout re-aligns next frame only if user has not scrolled', () => {
  assert.match(android,
    /requestAnimationFrame\(\(\) => \{\s*\n\s*if \(lastScrollAt === scrollAt && !stickBottom\)\s*\n\s*alignScrollAnchor\(main, anchorBefore\);/);
});
