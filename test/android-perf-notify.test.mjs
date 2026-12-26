// Android 0.4.15: Operator walking, 2026-12-25 — sluggish scrolling,
// no jump-to-latest, notification when any agent gets pinged.
// Static + behavioural guards on the shipped asset/Java (no
// emulator in this VM; device proof is staged-install only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(
  new URL('../android/assets/index.html', import.meta.url), 'utf8');
const poll = readFileSync(new URL(
  '../android/src/app/roost/PollService.java', import.meta.url), 'utf8');

test('perf: windowed render, no per-message listeners/layers', () => {
  assert.match(html, /const MSG_WINDOW = 80/);
  assert.match(html, /const shown = windowed\(list, convKey\(\)\)/);
  assert.match(html, /content-visibility:auto/);
  assert.ok(!html.includes('will-change:transform'),
    'will-change on every .msg = a compositor layer per message');
  // Delegated wiring once, hints lazy for the touched message.
  assert.match(html, /if \(msgWiringDone\) return; msgWiringDone = true/);
  assert.ok(!html.includes("querySelectorAll('.msg:not([data-noswipe])')"),
    'per-message swipe wiring must stay gone');
  assert.match(html, /main\.addEventListener\('touchstart'/);
});

test('perf: polls render only on change, never mid-scroll', () => {
  assert.match(html, /if \(!added\) return 0; \/\/ poll no-op/);
  assert.match(html, /const added = await pollHistory\(\)/);
  assert.match(html, /added > 0 \|\| tab === 'collab'/);
  assert.match(html, /const changed = await pollPresence\(\)/);
  assert.match(html, /if \(changed && !collabDoc\?\.editing\) render\(\)/);
  assert.match(html, /if \(tab === 'jobs' && !collabDoc\?\.editing\) render\(\)/);
  assert.match(html, /Date\.now\(\) - lastScrollAt < 300/);
  assert.match(html, /scrollRenderTimer = setTimeout\(render, 320\)/);
  // Single-pass cached badge counts + cached mention parsing.
  assert.match(html, /function unreadCounts\(\)/);
  assert.match(html, /const menCache = new WeakMap\(\)/);
  assert.match(html, /const msgById = new Map\(\)/);
});

test('windowed(): newest 80, hidden count, widening', () => {
  const seg = html.slice(html.indexOf('const MSG_WINDOW'),
    html.indexOf('function scrollAnchorOf'));
  const fn = new Function(seg + '; return { windowed,'
    + ' get hidden() { return lastWindowHidden; },'
    + ' setWin(k, n) { windowByKey[k] = n; } };');
  const { windowed, setWin } = fn();
  const list = Array.from({ length: 500 }, (_, i) => i);
  assert.deepEqual(windowed(list, '#chat'),
    Array.from({ length: 80 }, (_, i) => 420 + i));
  setWin('#chat', 160);
  assert.equal(windowed(list, '#chat').length, 160);
  assert.equal(windowed(list, '#chat')[0], 340);
  assert.deepEqual(windowed([1, 2], '#x'), [1, 2]);
});

test('jump-to-latest: pill whenever scrolled up, click jumps+reads', () => {
  assert.match(html, /Jump-to-latest QoL: whenever scrolled up/);
  assert.match(html, /dist > 400/);
  assert.match(html, /'\\u2193 Latest'/);
  assert.match(html, /aria-label', 'Jump to latest message'/);
  const click = html.slice(html.indexOf("$('newPill').onclick"));
  assert.match(click, /forceScroll = true; render\(\)/);
  assert.match(click, /m\.scrollTop = m\.scrollHeight/);
  assert.match(click, /markRead\(\)/);
  // Older-than-window jump targets widen the window first.
  assert.match(html, /windowByKey\[convKey\(\)\] = Math\.max/);
});

test('notifications: only Operator-addressed, never agent tags/everyone', () => {
  assert.match(poll, /static boolean addressedToOperator/);
  assert.ok(!poll.includes('optBoolean("mention_everyone")'),
    '@everyone fanout must not notify Operator');
  assert.ok(!poll.includes('.contains("\\"operator\\"")'),
    'no substring matching on mentions JSON');
  assert.match(poll, /"operator"\.equals\(men\.optString\(i\)\)/);
  assert.match(poll, /"operator"\.equals\(parent\.optString\("from"\)\)/);
  assert.match(poll, /basis\.equals\("mention"\)/);
  assert.ok(!poll.includes('everyone-each'),
    'everyone basis is not a Operator ping');
  assert.match(poll, /if \(!addressedToOperator\(m\)\) continue;/);
});
