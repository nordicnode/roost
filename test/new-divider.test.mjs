// NEW divider stuck while actively viewing (Operator 2026-12-25
// 16:49 PST screenshot: divider visible at the bottom with the
// composer focused). Root: dividerAt was snapshotted on entry
// and never dismissed; markRead advanced the stored cursor but
// the render kept dividing at the entry snapshot forever, and
// arrivals while viewing landed below the same stale divider.
// Android had no NEW divider at all. Lifecycle both clients:
// entry snapshot marks first unread; viewed-at-bottom in a
// focused window dismisses after a short dwell; composer
// pointer/typing, send, and jump-to-latest dismiss instantly;
// scrolling up cancels the dwell; re-entry re-snapshots from
// the stored cursor so read messages never re-divide.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { desktopVersion, androidVersion } from './helpers/hygiene.mjs';

const desktop = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const android = readFileSync(
  new URL('../android/assets/index.html', import.meta.url), 'utf8');

function grab(src, from, to) {
  const a = src.indexOf(from), b = src.indexOf(to, a);
  assert.ok(a > 0 && b > a, `block ${from}`);
  return src.slice(a, b);
}

// Desktop world: real divider block, fake DOM/timers.
function desktopWorld() {
  const timers = [];
  const el = { scrollHeight: 1000, scrollTop: 900, clientHeight: 100 };
  const ctx = {
    dividerAt: 0, dividerFor: '', dividerDismissed: false,
    dividerTimer: 0, target: 'roost-dev',
    readAt: { 'roost-dev': 5000 },
    document: {
      hidden: false, hasFocus: () => true,
      getElementById: () => el,
    },
    nearBottomOf: d => d.scrollHeight - d.scrollTop - d.clientHeight < 80,
    render() { ctx.renders = (ctx.renders || 0) + 1; },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: id => { if (timers[id - 1]) timers[id - 1].fn = null; },
  };
  vm.createContext(ctx);
  vm.runInContext(grab(desktop, '// --- NEW divider lifecycle',
    '// --- end NEW divider lifecycle ---'), ctx);
  const fireTimers = () => {
    for (const t of timers.splice(0)) if (t.fn) t.fn();
  };
  return { ctx, el, timers, fireTimers };
}

test('desktop: entry snapshot, dwell at bottom focused dismisses', () => {
  const { ctx, timers, fireTimers } = desktopWorld();
  ctx.resetDivider('roost-dev');
  assert.equal(ctx.dividerAt, 5000);
  assert.equal(ctx.dividerDismissed, false);
  ctx.maybeDismissDivider(); // render at bottom, focused
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 2500);
  ctx.maybeDismissDivider(); // poll re-render must not restart dwell
  assert.equal(timers.length, 1);
  fireTimers();
  assert.equal(ctx.dividerDismissed, true);
  assert.ok(ctx.renders >= 1, 'dismiss repaints without divider');
});

test('desktop: composer interaction dismisses instantly at bottom', () => {
  const { ctx } = desktopWorld();
  ctx.resetDivider('roost-dev');
  ctx.maybeDismissDivider(0); // pointerdown / input / send / jump
  assert.equal(ctx.dividerDismissed, true);
});

test('desktop: scrolled up or unfocused keeps the marker', () => {
  const { ctx, el, timers } = desktopWorld();
  ctx.resetDivider('roost-dev');
  el.scrollTop = 0; // reading history
  ctx.maybeDismissDivider();
  ctx.maybeDismissDivider(0);
  assert.equal(ctx.dividerDismissed, false);
  assert.equal(timers.length, 0);
  el.scrollTop = 900;
  ctx.document.hasFocus = () => false; // background window
  ctx.maybeDismissDivider();
  assert.equal(ctx.dividerDismissed, false);
  ctx.document.hasFocus = () => true;
  ctx.document.hidden = true;
  ctx.maybeDismissDivider(0);
  assert.equal(ctx.dividerDismissed, false);
});

test('desktop: scroll-up cancels a counting dwell', () => {
  const { ctx, el, fireTimers } = desktopWorld();
  ctx.resetDivider('roost-dev');
  ctx.maybeDismissDivider();
  el.scrollTop = 0;
  ctx.maybeDismissDivider(); // scroll handler path cancels
  fireTimers();
  assert.equal(ctx.dividerDismissed, false);
});

test('desktop: re-entry re-snapshots from stored cursor (no re-divide)', () => {
  const { ctx } = desktopWorld();
  ctx.resetDivider('roost-dev');
  ctx.maybeDismissDivider(0);
  assert.equal(ctx.dividerDismissed, true);
  // markRead kept the stored cursor current while viewing.
  ctx.readAt['roost-dev'] = 9000;
  ctx.resetDivider('roost-dev');
  assert.equal(ctx.dividerAt, 9000);
  assert.equal(ctx.dividerDismissed, false);
});

test('desktop: render + wiring use the lifecycle', () => {
  assert.match(desktop,
    /!newShown&&dividerAt&&!dividerDismissed&&\(Number\(m\.ts\)\|\|0\)>dividerAt/);
  assert.match(desktop, /resetDivider\(t\);target=t;markRead\(\)/);
  assert.match(desktop, /ta\.addEventListener\('pointerdown',act\)/);
  assert.match(desktop, /ta\.addEventListener\('input',act\)/);
  assert.match(desktop, /async function send\(\)\{if\(attachSending\)return;maybeDismissDivider\(0\);/);
  assert.match(desktop, /maybeDismissDivider\(800\)/); // scroll to bottom
  assert.ok(desktop.includes(desktopVersion()));
});

// Android world: same lifecycle, parity divider.
function androidWorld() {
  const timers = [];
  const el = { scrollHeight: 1000, scrollTop: 900, clientHeight: 100 };
  const ctx = {
    dividerAt: 0, dividerFor: '', dividerDismissed: false,
    dividerTimer: 0, stickBottom: true,
    readAt: { '#roost-dev': 5000 },
    convKey: () => '#roost-dev',
    $: () => el,
    document: { hidden: false, hasFocus: () => true },
    render() { ctx.renders = (ctx.renders || 0) + 1; },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: id => { if (timers[id - 1]) timers[id - 1].fn = null; },
  };
  vm.createContext(ctx);
  vm.runInContext(grab(android, '// --- NEW divider lifecycle',
    '// --- end NEW divider lifecycle ---'), ctx);
  const fireTimers = () => {
    for (const t of timers.splice(0)) if (t.fn) t.fn();
  };
  return { ctx, el, timers, fireTimers };
}

test('android: entry snapshot, dwell at bottom dismisses, instant on input', () => {
  const { ctx, fireTimers } = androidWorld();
  ctx.resetDivider('#roost-dev');
  assert.equal(ctx.dividerAt, 5000);
  ctx.maybeDismissDivider();
  fireTimers();
  assert.equal(ctx.dividerDismissed, true);
  ctx.readAt['#roost-dev'] = 9000;
  ctx.resetDivider('#roost-dev');
  assert.equal(ctx.dividerAt, 9000);
  ctx.maybeDismissDivider(0);
  assert.equal(ctx.dividerDismissed, true);
});

test('android: scrolled up keeps marker; divider renders in chat + DM', () => {
  const { ctx, el } = androidWorld();
  ctx.resetDivider('#roost-dev');
  ctx.stickBottom = false; el.scrollTop = 0;
  ctx.maybeDismissDivider();
  ctx.maybeDismissDivider(0);
  assert.equal(ctx.dividerDismissed, false);
  assert.match(android, /\.divider\.new\{color:var\(--red\)\}/);
  assert.match(android,
    /opts\.dividerAt && !dividerDismissed/);
  assert.equal(
    (android.match(/msgListHtml\(shown, \{ dividerAt \}\)/g) || []).length, 2,
    'chat and DM lists both carry the divider');
  assert.match(android, /resetDivider\(ck\)/);
  assert.ok(android.includes(`ANDROID_VERSION = '${androidVersion()}'`));
});
