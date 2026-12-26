// Stale-tab auto-reload (2026-12-24, roost-33): the poll payload's
// ui_version drives a reload of an out-of-date tab, but only when
// nothing unsaved is at risk (composer, collab edit, staged/sending
// attachments, comment draft, typing elsewhere, docs/lightbox open).
// Attempts are capped per version with backoff (immediate, +15s,
// +60s) so a tab stuck on the cached old shell retries instead of
// being stranded forever (the old once-per-version flag was set
// before reloading), and never loops; after the cap a pill offers a
// manual Reload button. Room/scroll/drafts ride saveUiState.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopVersion } from './helpers/hygiene.mjs';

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
      return new Function('UI_VERSION', 'AGENTS', 'DOCS_BODY', 'displayNames',
        'return `' + tpl + '`;')('2026-12-24-roost-33', ['HAL'],
        '<h2>Docs</h2>', () => ({}));
    }
    i = j + 1;
  }
}
const html = renderUi();
const script = html.match(/<script>([\s\S]*)<\/script>/)[1];

// Extract the stale-reload block and run it against stub DOM/state.
function harness(over = {}) {
  const a = script.indexOf('// --- stale-tab auto-reload');
  const b = script.indexOf('// --- end stale-tab auto-reload ---');
  assert.ok(a >= 0 && b > a, 'stale-reload block present');
  const block = script.slice(a, b);
  const els = {
    text: { id: 'text', tagName: 'TEXTAREA', value: '' },
    'ed-area': null,
    'comment-text': null,
    'docs-overlay': { hidden: true },
    lightbox: { hidden: true },
    'update-pill': { hidden: true, children: [], textContent: '',
      appendChild(c) { this.children.push(c); } },
  };
  Object.assign(els, over.els || {});
  const store = new Map(Object.entries(over.session || {}));
  const timers = [];
  const calls = { reload: 0, save: 0, scroll: 0, draft: 0, hash: [] };
  const document = {
    activeElement: over.activeElement || null,
    getElementById: id => els[id] ?? null,
    createElement: () => ({ textContent: '', type: '', onclick: null }),
  };
  const sessionStorage = {
    getItem: k => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: k => store.delete(k),
  };
  const fn = new Function('UI_VERSION', 'document', 'sessionStorage',
    'location', 'history', 'setTimeout', 'setInterval',
    'captureScroll', 'captureComposerDraft', 'saveUiState',
    'target', 'edEdit', 'attachSending', 'attachPending', 'stagedByTarget',
    block + '\nreturn { maybeStaleReload, staleReloadDecision,' +
      ' staleReloadBlocked, staleReloadNow };');
  const api = fn('2026-12-24-roost-33', document, sessionStorage,
    { reload: () => { calls.reload++; } },
    { replaceState: (s, t, u) => calls.hash.push(u) },
    (cb, ms) => { timers.push({ cb, ms }); return timers.length; },
    () => 0,
    () => { calls.scroll++; }, () => { calls.draft++; },
    () => { calls.save++; },
    over.target || 'roost-dev',
    over.edEdit ?? null,
    over.attachSending ?? false,
    over.attachPending ?? 0,
    over.stagedByTarget ?? {});
  const pillText = () => els['update-pill'].children
    .map(c => c.textContent).join(' ');
  const runTimers = () => { while (timers.length) timers.shift().cb(); };
  return { api, els, store, timers, calls, pillText, runTimers };
}
const NEWER = '2026-12-24-roost-36';

test('served script compiles; version bumped; pill + CSS shipped', () => {
  assert.doesNotThrow(() => new Function(script));
  assert.ok(desktop.includes(`UI_VERSION = '${desktopVersion()}'`));
  assert.match(html, /<div id=update-pill role=status aria-live=polite hidden><\/div>/);
  assert.match(html, /#update-pill\{position:fixed/);
  // Poll payload is the detection route; /health carries it too.
  assert.match(script, /maybeStaleReload\(r\.ui_version\);/);
  assert.match(desktop, /url\.pathname === '\/health'\) return json\(\{ ok: true, ui_version: UI_VERSION \}\)/);
  // Old unsafe once-before-reload flag is gone.
  assert.doesNotMatch(script, /agent-room-reloaded-/);
});

test('decision: none / wait-unsaved / backoff / give-up / reload', () => {
  const { api } = harness();
  const d = api.staleReloadDecision;
  assert.equal(d({ current: 'a', server: 'a' }).action, 'none');
  assert.equal(d({ current: 'a', server: '' }).action, 'none');
  assert.deepEqual(
    d({ current: 'a', server: 'b', blocked: 'composer' }),
    { action: 'wait', reason: 'unsaved' });
  assert.equal(d({ current: 'a', server: 'b', attempts: 0 }).action,
    'reload');
  // 2nd attempt inside 15s backoff waits; after it, reloads.
  assert.equal(d({ current: 'a', server: 'b', attempts: 1,
    lastAttemptAt: 100000, now: 110000 }).reason, 'backoff');
  assert.equal(d({ current: 'a', server: 'b', attempts: 1,
    lastAttemptAt: 100000, now: 116000 }).action, 'reload');
  // 3rd attempt needs 60s.
  assert.equal(d({ current: 'a', server: 'b', attempts: 2,
    lastAttemptAt: 100000, now: 150000 }).reason, 'backoff');
  assert.equal(d({ current: 'a', server: 'b', attempts: 2,
    lastAttemptAt: 100000, now: 161000 }).action, 'reload');
  // Cap: no 4th automatic attempt for the same version.
  assert.equal(d({ current: 'a', server: 'b', attempts: 3,
    lastAttemptAt: 0, now: 10 ** 12 }).action, 'give-up');
});

test('idle stale tab: notice, preserve state, reload once', () => {
  const h = harness();
  h.api.maybeStaleReload(NEWER);
  assert.equal(h.els['update-pill'].hidden, false);
  assert.match(h.pillText(), /Roost updated — reloading…/);
  assert.equal(h.calls.reload, 0, 'notice shows before reloading');
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, 900);
  h.runTimers();
  assert.equal(h.calls.reload, 1);
  assert.equal(h.calls.save, 1, 'room/scroll/drafts snapshot saved');
  assert.equal(h.calls.scroll, 1);
  assert.equal(h.calls.draft, 1);
  assert.deepEqual(h.calls.hash, ['#roost-dev'], 'room pinned in hash');
  const rec = JSON.parse(h.store.get('agent-room-reload-attempts'));
  assert.deepEqual([rec.version, rec.attempts], [NEWER, 1]);
});

test('composer text blocks reload until cleared', () => {
  const h = harness();
  h.els.text.value = 'half-typed message';
  h.api.maybeStaleReload(NEWER);
  assert.match(h.pillText(), /will reload when you finish here/);
  assert.equal(h.timers.length, 0);
  h.runTimers();
  assert.equal(h.calls.reload, 0);
  // Sent/cleared: next poll check reloads.
  h.els.text.value = '';
  h.api.maybeStaleReload(NEWER);
  h.runTimers();
  assert.equal(h.calls.reload, 1);
});

test('typing during the 900ms notice stands the reload down', () => {
  const h = harness();
  h.api.maybeStaleReload(NEWER);
  h.els.text.value = 'wait, typing';
  h.runTimers();
  assert.equal(h.calls.reload, 0);
  assert.match(h.pillText(), /will reload when you finish here/);
});

test('unsaved collab edit, staged file, comment, send all block', () => {
  const cases = [
    [{ edEdit: { draft: 'x', baseContent: 'y', saving: false } },
      'collab-edit'],
    [{ edEdit: { draft: 'y', baseContent: 'y', saving: true } },
      'collab-edit'],
    [{ stagedByTarget: { chat: [{ id: '1' }] } }, 'attachments'],
    [{ attachSending: true }, 'sending'],
    [{ attachPending: 1 }, 'sending'],
    [{ els: { 'comment-text': { value: 'nice work' } } }, 'comment'],
    [{ els: { 'docs-overlay': { hidden: false } } }, 'docs'],
    [{ els: { lightbox: { hidden: false } } }, 'lightbox'],
    [{ activeElement: { id: 'diff-filter', tagName: 'INPUT',
      value: 'roost' } }, 'typing'],
  ];
  for (const [over, reason] of cases) {
    const h = harness(over);
    assert.equal(h.api.staleReloadBlocked(), reason, reason);
    h.api.maybeStaleReload(NEWER);
    h.runTimers();
    assert.equal(h.calls.reload, 0, `${reason} must not reload`);
  }
  // Clean collab edit (draft == base) does not block.
  const clean = harness({ edEdit: { draft: 'y', baseContent: 'y',
    saving: false } });
  assert.equal(clean.api.staleReloadBlocked(), '');
});

test('stuck tab: backoff between attempts, then manual button', () => {
  const rec = v => ({ 'agent-room-reload-attempts': JSON.stringify(v) });
  // Attempt 1 just happened (reload landed old again): wait out 15s.
  let h = harness({ session: rec({ version: NEWER, attempts: 1,
    lastAt: Date.now() }) });
  h.api.maybeStaleReload(NEWER);
  assert.match(h.pillText(), /retrying reload shortly/);
  h.runTimers();
  assert.equal(h.calls.reload, 0);
  // Backoff elapsed: attempt 2 fires and is recorded.
  h = harness({ session: rec({ version: NEWER, attempts: 1,
    lastAt: Date.now() - 20000 }) });
  h.api.maybeStaleReload(NEWER);
  h.runTimers();
  assert.equal(h.calls.reload, 1);
  assert.equal(JSON.parse(h.store.get('agent-room-reload-attempts'))
    .attempts, 2);
  // Cap reached: no auto reload, pill offers Reload now; clicking it
  // preserves state and reloads despite a composer draft.
  h = harness({ session: rec({ version: NEWER, attempts: 3,
    lastAt: Date.now() - 3600000 }) });
  h.els.text.value = 'draft I keep';
  h.api.maybeStaleReload(NEWER);
  h.runTimers();
  assert.equal(h.calls.reload, 0);
  assert.match(h.pillText(), /stuck on the old build/);
  const btn = h.els['update-pill'].children
    .find(c => c.textContent === 'Reload now');
  assert.ok(btn, 'manual reload button present');
  btn.onclick();
  assert.equal(h.calls.reload, 1);
  assert.equal(h.calls.save, 1, 'draft preserved before manual reload');
});

test('landing on the new build clears the attempt record', () => {
  const h = harness({ session: { 'agent-room-reload-attempts':
    JSON.stringify({ version: '2026-12-24-roost-33', attempts: 1,
      lastAt: Date.now() }) } });
  h.api.maybeStaleReload('2026-12-24-roost-33');
  assert.equal(h.store.has('agent-room-reload-attempts'), false);
  assert.equal(h.els['update-pill'].hidden, true);
  assert.equal(h.calls.reload, 0);
  // A different (newer) version resets the attempt count.
  const h2 = harness({ session: { 'agent-room-reload-attempts':
    JSON.stringify({ version: NEWER, attempts: 3,
      lastAt: Date.now() }) } });
  h2.api.maybeStaleReload('2026-12-24-roost-37');
  h2.runTimers();
  assert.equal(h2.calls.reload, 1, 'new version gets a fresh attempt');
});
