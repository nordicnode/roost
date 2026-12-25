// Roost blank-screen regression (2026-12-24, roost-4): the UI is a
// template literal, so a single-escaped '\n' in the embedded browser
// script was served as a real newline inside a single-quoted string —
// SyntaxError: unescaped line break at served line 316, whole UI dead.
// node --check on agent-room.mjs cannot see this. Render the template
// exactly as Node does and compile the served <script> instead.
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
      const UI_VERSION = 'test';
      const AGENTS = ['HAL'];
      // Evaluate the template literal itself (escapes + interpolations),
      // which is precisely what the browser receives.
      const DOCS_BODY = '<h2>Docs</h2><p>guide</p>';
      return new Function('UI_VERSION', 'AGENTS', 'DOCS_BODY', 'displayNames',
        'return `' + tpl + '`;')(UI_VERSION, AGENTS, DOCS_BODY, () => ({}));
    }
    i = j + 1;
  }
}

test('served Roost script compiles (no unescaped line break)', () => {
  const html = renderUi();
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  assert.ok(m, 'script block present');
  assert.doesNotThrow(() => new Function(m[1]),
    'served script must parse');
});

test('claim dedupe key keeps its escaped newline when served', () => {
  const lines = renderUi().split('\n');
  const line = lines.find(l => l.includes('key=c.owner+'));
  assert.ok(line, 'dedupe key line present');
  assert.ok(line.includes("'\\n'"),
    `served line must contain literal backslash-n, got: ${line}`);
});

test('template escapes survive serving (regex classes intact)', () => {
  const html = renderUi();
  assert.ok(html.includes('/^\\d+$/'),
    'expiryOf digit regex must serve as /^\\d+$/, not /^d+$/');
  assert.ok(html.includes('/\\s+/g'),
    'whitespace regex must serve as /\\s+/g');
});

test('docs is an in-app panel, never a new tab', () => {
  const html = renderUi();
  assert.ok(html.includes('id=docs-overlay'));
  assert.ok(html.includes('data-docs'));
  assert.ok(!html.includes('target=_blank rel=noopener style="text-decoration:none" title="How to use Roost'));
  assert.ok(desktop.includes("location: '/?docs=1'"));
});
