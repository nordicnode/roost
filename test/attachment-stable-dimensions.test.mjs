// Attachment stable dimensions (2026-12-24, roost-32 / Android
// 0.4.4): Operator reported attachments collapsing/expanding
// constantly, unusable. Root cause: message images had max-width
// only -- no reserved height/aspect -- and render() rebuilds #msgs
// innerHTML on poll-visible changes (typing/presence/seen/minute),
// recreating each <img> at 0 height until it reloaded. Relay file
// metadata carries no width/height, so the fix reserves a fixed
// 4/3 frame for unknown images and caches natural size on load
// (localStorage by msg id) for exact aspect-ratio on later renders.
// Live DOM is never resized on load; lightbox stays outside #msgs.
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

test('desktop roost-32: reserved frame CSS, no zero-height collapse', () => {
  assert.ok(desktop.includes(`UI_VERSION = '${desktopVersion()}'`));
  assert.match(html,
    /\.m img\.msgimg\{cursor:zoom-in;width:min\(480px,100%\);aspect-ratio:4\/3;max-height:360px;height:auto;object-fit:contain;background:#1e1f22/);
  assert.doesNotThrow(() => new Function(script));
});

test('desktop: width/height attrs, exact ratio when known, cache on load', () => {
  assert.match(script, /function imgBoxAttrs\(m,f\)/);
  // Unknown: fixed 480x360 frame attrs (placeholder = same box).
  assert.match(script, /' width=480 height=360 style="aspect-ratio:4\/3"'/);
  // Known (relay metadata or cache): exact attrs, capped 480x360.
  assert.match(script, /Math\.min\(480,d\[0\],360\*d\[0\]\/d\[1\]\)/);
  assert.match(script, /Number\(f\.width\|\|f\.w\)/);
  assert.match(script, /imgDimsSeed\[m\.msg_id\|\|''\]/);
  assert.match(script, /const imgDimsSeed=\{\.\.\.imgDims\}/);
  // Cache natural size on load; never resize the live DOM there.
  const loadBlock = script.slice(script.indexOf("addEventListener('load'"),
    script.indexOf('function fileHtml'));
  assert.match(loadBlock, /naturalWidth/);
  assert.match(loadBlock, /localStorage\.setItem\(IMG_DIM_KEY/);
  assert.doesNotMatch(loadBlock, /\.style\.|setAttribute\('style'/);
  // fileHtml emits the box attrs on the enlargeable image.
  assert.match(script, /<img class=msgimg'\+imgBoxAttrs\(m,f\)\+' decoding=async/);
  // Lightbox overlay still outside #msgs (poll cannot collapse it).
  assert.match(html, /id=lightbox hidden role=dialog/);
});

test('android 0.4.5 parity: same reserved frame + cache', () => {
  assert.ok(android.includes(`id="app-ver">${androidVersion()}<`));
  assert.match(android,
    /\.msg img\{width:calc\(100% - 42px\);max-width:420px;aspect-ratio:4\/3;max-height:315px;height:auto;object-fit:contain;background:#1e1f22/);
  assert.match(android, /function imgBoxAttrs\(m, f\)/);
  assert.match(android, /width="420" height="315" style="aspect-ratio:4\/3"/);
  assert.match(android, /Math\.min\(420, d\[0\], 315 \* d\[0\] \/ d\[1\]\)/);
  assert.match(android, /localStorage\.setItem\(IMG_DIM_KEY/);
  // Both inline-data and claim-check (file_key) images get the box
  // and the msg id the cache/lightbox key on.
  assert.equal((android.match(/imgBoxAttrs\(m, f\)/g) || []).length, 3,
    'helper def + data img + file_key img');
  assert.equal((android.match(/data-msg="\$\{esc\(m\.msg_id/g) || []).length, 2);
  const build = readFileSync(
    new URL('../android/build.sh', import.meta.url), 'utf8');
  assert.ok(build.includes(`--version-name ${androidBuildVersion()}`));
});
