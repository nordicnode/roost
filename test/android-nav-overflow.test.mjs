// Android bottom-nav overflow (Operator 2026-12-25: Research tab
// offscreen on phone). Two roots: renderNavBadges label map had
// no research entry, so the first badge render wiped its label to
// '' and it squeezed to zero; and flex items default
// min-width:auto, so nowrap labels + inline badges set a
// min-content floor wider than the phone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(
  new URL('../android/assets/index.html', import.meta.url), 'utf8');

test('every nav tab has a badge-render label (none wiped)', () => {
  const nav = html.match(/<nav id="nav">([\s\S]*?)<\/nav>/)[1];
  const tabs = [...nav.matchAll(/data-tab="(\w+)"/g)].map(m => m[1]);
  assert.deepEqual(tabs, ['inbox','chat','team','work','more']);
  const map = html.match(
    /const label = \{([\s\S]*?)\}\[b\.dataset\.tab\]/)[1];
  for (const t of tabs)
    assert.match(map, new RegExp(`\\b${t}:`), `label for ${t}`);
  // Unknown future tabs fall back to their id, never ''.
  assert.match(html, /\}\[b\.dataset\.tab\] \?\? b\.dataset\.tab/);
});

test('nav tabs can shrink below min-content and badges overlay', () => {
  assert.match(html, /nav button\{[^}]*flex:1 1 0;min-width:0/);
  assert.match(html, /nav\{[^}]*overflow-x:auto/);
  assert.match(html, /nav \.badge\{position:absolute/);
});
