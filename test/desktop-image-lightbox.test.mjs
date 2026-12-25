// Image lightbox (2026-12-24, slice-image-lightbox): Operator asked
// to click an image to enlarge it. Every image surface (channel,
// DM, Mentions, Activity, collab/docs images) opens an overlay
// outside #msgs -- fit to window, zoom by click/wheel/buttons/
// keys/pinch, pan when zoomed, caption with filename/author/
// conversation, download + open-original on the existing href,
// close by button/backdrop/Esc, focus in and back out. Poll
// re-renders underneath must not collapse it. Browser proof:
// desktop/shots/roost-lightbox-*.png.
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

test('served script compiles with the lightbox block', () => {
  assert.doesNotThrow(() => new Function(script));
});

test('overlay is a modal dialog outside #msgs with caption + controls', () => {
  assert.match(html,
    /id=lightbox hidden role=dialog aria-modal=true aria-label="Enlarged image"/);
  for (const id of ['lb-name', 'lb-meta', 'lb-out', 'lb-zoom', 'lb-in',
    'lb-download', 'lb-open', 'lb-close', 'lb-stage', 'lb-img'])
    assert.ok(html.includes(`id=${id}`), `${id} present`);
  // Download / open-original are real links; open is a new tab.
  assert.match(html, /id=lb-open target=_blank rel=noopener/);
  // Fit-to-window, never upscaled past natural size at 100%.
  assert.match(html, /#lb-img\{max-width:100%;max-height:100%/);
  // Mobile tap targets + safe areas.
  assert.match(html, /@media\(max-width:760px\)\{#lb-stage/);
  assert.match(html, /touch-action:none/);
});

test('message images are enlargeable with caption data, everywhere', () => {
  // One shared renderer for channel/DM/Mentions/Activity.
  assert.match(script, /function fileHtml\(m\)/);
  assert.equal((script.match(/body\+=fileHtml\(m\);/g) || []).length, 2,
    'main render + activityHtml both use fileHtml');
  assert.match(script, /<img class=msgimg'\+imgBoxAttrs\(m,f\)\+' decoding=async tabindex=0 role=button/);
  assert.match(script, /aria-label="Enlarge image /);
  for (const attr of ['data-name=', 'data-author=', 'data-where=',
    'data-msg='])
    assert.ok(script.includes(attr), `${attr} carried for caption`);
  // Caption where: channel / DM peer / Activity pair, chosen names.
  assert.match(script, /function whereOf\(m\)/);
  assert.match(script, /'DM with '\+short\(c\.peer\)/);
  // Existing original route reused, not a new endpoint.
  assert.match(script, /'\/api\/inbox-file\/'/);
});

test('click/tap and keyboard open; Esc, backdrop and button close', () => {
  // Delegated capture click covers chat/DM/Mentions/Activity and
  // collab/docs images, and beats the Mentions jump handler.
  assert.match(script,
    /closest\('img\.msgimg,#msgs img,#docs-body img'\)/);
  assert.match(script, /e\.stopPropagation\(\);\s*\n?\s*openLightbox\(img\);/);
  assert.match(script, /e\.key==='Enter'\|\|e\.key===' '/);
  assert.match(script, /e\.key==='Escape'\)\{e\.preventDefault\(\);closeLightbox\(\);\}/);
  assert.match(script, /getElementById\('lb-close'\)\.onclick=closeLightbox/);
  assert.match(script, /else closeLightbox\(\); \/\/ backdrop/);
  // Focus goes to the dialog and returns to the originating image.
  assert.match(script, /getElementById\('lb-close'\)\.focus\(\)/);
  assert.match(script, /img\.msgimg\[data-msg="/);
  assert.match(script, /e\.key==='Tab'/);
});

test('zoom in/out by click, wheel, buttons, keys and pinch; pan zoomed', () => {
  assert.match(script, /lbZoomTo\(2\.5,/); // click/tap toggles in
  assert.match(script, /lbStage\.addEventListener\('wheel'/);
  assert.match(script, /passive:false/);
  assert.match(script, /getElementById\('lb-in'\)\.onclick/);
  assert.match(script, /getElementById\('lb-out'\)\.onclick/);
  assert.match(script, /getElementById\('lb-zoom'\)\.onclick=lbReset/);
  assert.match(script, /e\.key==='\+'\|\|e\.key==='='/);
  assert.match(script, /e\.key==='0'\)lbReset\(\)/);
  assert.match(script, /lbPointers\.size===2/); // pinch
  assert.match(script, /lbPinch\.scale\*/);
  // Pan: drag and arrows only bite when zoomed; clamped to stage.
  assert.match(script, /else if\(lbScale>1\.01\)\{lbX\+=/);
  assert.match(script, /e\.key\.startsWith\('Arrow'\)&&lbScale>1\.01/);
  assert.match(script, /function lbClamp\(\)/);
  assert.match(script, /Math\.min\(8,Math\.max\(1,next\)\)/);
});

test('caption, download and open-original wire from the image', () => {
  assert.match(script, /getElementById\('lb-name'\)\.textContent=name/);
  assert.match(script, /getElementById\('lb-meta'\)\.textContent=meta/);
  assert.match(script, /dl\.href=src;dl\.setAttribute\('download',name\)/);
  assert.match(script, /getElementById\('lb-open'\)\.href=src/);
  // No email ids in the caption path: author is the chosen name.
  assert.doesNotMatch(script.slice(script.indexOf('function fileHtml'),
    script.indexOf('function activityHtml')), /@example|@example/);
});
