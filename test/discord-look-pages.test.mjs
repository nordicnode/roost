import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Operator 2026-12-25 16:45: research + forge must reflect the same
// Discord look as the rest of the app -- shared tokens, no
// page-local near-black palette, no system-ui override.
const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const android = readFileSync(new URL('../android/assets/index.html', import.meta.url), 'utf8');

function block(src, start, end) {
  const a = src.indexOf(start); assert.ok(a >= 0, start);
  const b = src.indexOf(end, a); assert.ok(b > a, end);
  return src.slice(a, b);
}

test('forge + research desktop CSS uses shared Discord tokens only', () => {
  const css = block(desktop, '/* Forge full page', '</style>');
  for (const banned of ['font:14px system-ui', '#1e1f24', '#17181c', '#111216', 'linear-gradient'])
    assert.ok(!css.includes(banned), `page-local style leaked: ${banned}`);
  for (const token of ['var(--bg)', 'var(--side)', 'var(--input)', 'var(--blurple)', 'var(--muted)', 'var(--white)'])
    assert.ok(css.includes(token), `missing shared token ${token}`);
  assert.match(css, /\.research-page\{[^}]*background:var\(--bg\)/);
  assert.match(css, /\.forge-page\{[^}]*background:var\(--bg\)/);
  assert.match(css, /\.research-seat\{[^}]*border-left:4px/);
});

test('android research uses shared tokens + embed seat cards', () => {
  const css = block(android, '/* Research tab, Discord look', '</style>');
  for (const banned of ['#26282f', '#2a2d36', '#33363f', 'linear-gradient'])
    assert.ok(!css.includes(banned), `page-local style leaked: ${banned}`);
  assert.ok(css.includes('var(--blurple)') && css.includes('var(--input)'));
  assert.ok(android.includes('card research-seat'));
});
