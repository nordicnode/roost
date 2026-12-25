// slice-remove-gif-emoji (Operator, #roost-dev 2026-12-24): "remove the
// gif and emoji thing from the input box." The GIF/emoji buttons were
// dead controls (no handler, no picker). Removing them must not leave
// dead space, and must not touch attach, paste, send, typed emoji, or
// pasted GIF files (image/gif mime handling stays).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const desktop = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

function composerMarkup() {
  const start = desktop.indexOf('<div id=composer>');
  assert.ok(start >= 0, 'composer present');
  const end = desktop.indexOf('</div></div><div id=ac', start);
  assert.ok(end > start, 'composer closes');
  return desktop.slice(start, end);
}

test('composer has no GIF or emoji picker button', () => {
  const bar = composerMarkup();
  assert.ok(!bar.includes('title="GIF"'), 'no GIF button');
  assert.ok(!bar.includes('title="Emoji"'), 'no emoji button');
  assert.ok(!bar.includes('☺'), 'no emoji glyph button');
  assert.ok(!/>GIF</.test(bar), 'no GIF label');
});

test('composer keeps attach, text input and send, in order', () => {
  const bar = composerMarkup();
  const attach = bar.indexOf('class=attach');
  const text = bar.indexOf('<textarea id=text');
  const send = bar.indexOf('id=send');
  assert.ok(attach >= 0 && bar.includes('id=file type=file'),
    'attach (+) with file input stays');
  assert.ok(text > attach, 'textarea after attach');
  assert.ok(send > text, 'send after textarea, nothing between');
  assert.equal((bar.match(/<button/g) || []).length, 1,
    'send is the only composer button');
});

test('no dead space: textarea flexes, send keeps its exact style', () => {
  assert.match(desktop,
    /#composer\{display:flex;align-items:flex-end;gap:4px;/);
  assert.match(desktop, /textarea\{flex:1;/,
    'textarea absorbs the freed width');
  // The old GIF-text .cicon rule (700/.02em) is folded into #send so
  // the send glyph renders exactly as before.
  assert.match(desktop,
    /#send\{color:var\(--blurple\);font-size:18px;font-weight:700;letter-spacing:\.02em\}/);
  assert.ok(!/\.cicon\{font-weight:700/.test(desktop),
    'dead GIF-text rule gone');
});

test('typed emoji and pasted GIF files still work', () => {
  assert.ok(desktop.includes("'image/gif': '.gif'"),
    'gif mime/extension mapping stays');
  assert.ok(desktop.includes("case 'image/gif'"),
    'gif sniffing for pasted/attached files stays');
});
