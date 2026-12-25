// slice-composer-paste-attach: Discord-style paste/drop/pick staging
// in the desktop composer. Pure helpers are extracted from the served
// UI template and exercised directly; wiring is asserted on the
// rendered HTML the browser actually receives.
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
      return new Function('UI_VERSION', 'AGENTS', 'DOCS_BODY',
        'displayNames', 'return `' + tpl + '`;')(
        'test', ['HAL'], '<h2>Docs</h2>', () => ({}));
    }
    i = j + 1;
  }
}
const html = renderUi();
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

function helpers() {
  const a = script.indexOf('// --- composer paste/attach helpers');
  const b = script.indexOf('// --- end composer paste/attach helpers ---');
  assert.ok(a >= 0 && b > a, 'helper block present in served script');
  return new Function(script.slice(a, b) +
    ';return {ATTACH_MAX_BYTES,attachFmtSize,attachMimeFor,' +
    'attachNameFor,attachValidate};')();
}
const H = helpers();

test('served script still compiles with paste wiring', () => {
  assert.doesNotThrow(() => new Function(script));
});

test('validate: image/file ok, cap + unsupported + empty fail visibly', () => {
  assert.deepEqual(H.attachValidate('shot.png', 'image/png', 1234),
    { ok: true, mime: 'image/png' });
  assert.equal(H.ATTACH_MAX_BYTES, 50 * 1024 * 1024);
  const big = H.attachValidate('huge.zip', 'application/zip',
    50 * 1024 * 1024 + 1);
  assert.equal(big.ok, false);
  assert.match(big.error, /over the 50 MB limit/);
  const exe = H.attachValidate('evil.exe', 'application/octet-stream', 10);
  assert.equal(exe.ok, false);
  assert.match(exe.error, /not a supported file type/);
  assert.equal(H.attachValidate('x.png', 'image/png', 0).ok, false);
});

test('mime mirror: ext fallback, code files as text/plain, svg refused', () => {
  assert.equal(H.attachMimeFor('notes.md', ''), 'text/markdown');
  assert.equal(H.attachMimeFor('photo.jpeg', ''), 'image/jpeg');
  assert.equal(H.attachMimeFor('main.mjs', 'text/javascript'), 'text/plain');
  assert.equal(H.attachMimeFor('pic.svg', 'image/svg+xml'), null);
  assert.equal(H.attachMimeFor('page.html', 'text/html'), null);
});

test('clipboard names: generic image.png gets a pasted- stamp', () => {
  const when = new Date(2026, 11, 24, 13, 30, 5).getTime();
  assert.equal(H.attachNameFor('image.png', 'image/png', when),
    'pasted-20261224-133005.png');
  assert.equal(H.attachNameFor('', 'image/jpeg', when),
    'pasted-20261224-133005.jpg');
  assert.equal(H.attachNameFor('my screenshot.png', 'image/png', when),
    'my screenshot.png');
});

test('size formatting for chips', () => {
  assert.equal(H.attachFmtSize(512), '512 B');
  assert.equal(H.attachFmtSize(2048), '2.0 KB');
  assert.equal(H.attachFmtSize(3 * 1024 * 1024), '3.0 MB');
});

test('paste: files attach, plain text keeps native paste', () => {
  assert.ok(script.includes("addEventListener('paste'"));
  assert.ok(script.includes('e.clipboardData'));
  // No files -> return before preventDefault, so text lands at cursor.
  const at = script.indexOf("addEventListener('paste'");
  const seg = script.slice(at, at + 320);
  assert.ok(seg.indexOf('if(!files.length)return;') <
    seg.indexOf('e.preventDefault()'), seg);
  assert.ok(seg.includes('stageFiles(files)'));
});

test('drag-drop stages via the same path, browser never navigates', () => {
  for (const ev of ['dragenter', 'dragover', 'dragleave', 'drop'])
    assert.ok(script.includes(`addEventListener('${ev}'`), ev);
  assert.ok(script.includes('drop-hint'));
  assert.ok(html.includes('#bar.drop-hint #composer'));
});

test('preview tray: thumbnail chip, name, size, remove, error line', () => {
  assert.ok(html.includes('id=attach-tray'));
  assert.ok(html.includes('id=attach-err'));
  assert.ok(script.includes('attach-chip'));
  assert.ok(html.includes('.attach-chip img{width:56px;height:56px;object-fit:contain;'), 'paste thumb contain, not cropped cover');
  assert.ok(script.includes('data-rm'));
  assert.ok(script.includes('attachFmtSize(f.size)'));
  assert.ok(script.includes("f.mime.startsWith('image/')"));
  assert.ok(script.includes('removeStaged(target,b.dataset.rm)'));
  // No more alert()/placeholder hack for attachments.
  assert.ok(!script.includes("alert('File too big"));
  assert.ok(!script.includes("'Attached: '"));
});

test('picker is multi-file and reuses staging', () => {
  assert.ok(html.includes('id=file type=file multiple'));
  assert.ok(script.includes("e.target.value=''"));
});

test('staged previews persist per conversation (IndexedDB)', () => {
  assert.ok(script.includes("indexedDB.open('roost-attach'"));
  assert.ok(script.includes('restoreStaged()'));
  assert.ok(script.includes('stagedByTarget'));
  assert.ok(script.includes('renderAttachTray();renderReplyChip();render();'),
    'conversation switch re-renders the tray');
});

test('send: existing file route, caption on first, failure keeps draft', () => {
  assert.ok(script.includes("fetch('/api/send'"));
  assert.match(script, /file:file\?\{name:file\.name,mime:file\.mime,data:file\.data\}/);
  assert.ok(script.includes('await postSend(dest,caption,f,firstFile?replyTo:null)'));
  assert.ok(script.includes("caption='';removeStaged(target,f.id)"));
  assert.ok(script.includes('your draft and attachment are kept'));
  assert.ok(script.includes('if(attachSending)return;'),
    'double-send guard');
});

test('no attaching from Activity/Mentions/Collab views', () => {
  assert.ok(script.includes(
    'const attachableTarget=t=>CHANNELS.includes(t)||AGENTS.includes(t);'));
  assert.ok(script.includes('Open a channel or DM to attach files'));
});
