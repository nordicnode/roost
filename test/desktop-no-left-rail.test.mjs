// slice-remove-left-icon-bar (Operator, #roost-dev 2026-12-24): remove
// the whole left icon bar (logo / R / O / B / @ / clock / collab).
// Every destination it carried already lives in the sidebar
// (channels, mentions, activity, collab, docs, DMs), the header, and
// the mobile bottom nav — removal must leave no dead space and no
// orphaned CSS/JS.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopVersion } from './helpers/hygiene.mjs';

const desktop = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

test('no left icon rail: no markup, CSS, or click wiring', () => {
  assert.ok(!desktop.includes('id=rail'), 'no #rail element');
  assert.ok(!desktop.includes('data-rail'), 'no rail buttons');
  assert.ok(!desktop.includes('rail-btn'), 'no rail button styles');
  assert.ok(!desktop.includes('rail-sep'), 'no rail separator');
  assert.ok(!/#rail\s*\{/.test(desktop), 'no #rail CSS rule');
  assert.ok(!desktop.includes('--rail'), 'no rail colour token');
  // The R/O/B single-letter shortcuts are gone with the bar.
  for (const t of ['roost-dev', 'osdf-dev', 'busker-dev', 'mentions',
                   'activity', 'collab'])
    assert.ok(!desktop.includes(`data-rail=${t}`), `no rail ${t}`);
});

test('no dead space: sidebar is the leftmost column, flush left', () => {
  // Body is a flex row; the sidebar is now its first child.
  const side = desktop.indexOf('<nav id=side');
  const main = desktop.indexOf('<main id=main');
  assert.ok(side > 0 && main > side, 'sidebar before main');
  assert.match(desktop,
    /#side\{width:264px;flex:none;background:var\(--side\);display:flex;flex-direction:column;min-height:0\}/,
    'sidebar keeps its width, no rail offset');
  assert.ok(!desktop.includes('border-radius:8px 0 0 0'),
    'rounded corner that sat against the rail is gone');
});

test('navigation preserved in sidebar: channels/mentions/activity/work/docs/ledger', () => {
  assert.match(desktop, /CHANNELS=\['chat','roost-dev','osdf-dev','busker-dev'\]/);
  assert.match(desktop, /CHANNELS\.map\(item\)/, 'channel list');
  assert.match(desktop, /item\('mentions'\)/, 'mentions in sidebar');
  assert.match(desktop, /item\('activity'\)/, 'activity in sidebar');
  assert.match(desktop, /item\('work'\)/, 'work in sidebar (PR-7 replaces jobs/forge/collab/research nav)');
  assert.match(desktop, /data-docs=1/, 'docs button in sidebar');
  assert.match(desktop, /ledgerHtml\(\)/, 'activity ledger in sidebar');
  assert.match(desktop, /class=sec>Text channels/);
  assert.match(desktop, /class=sec>Collaboration/);
  assert.match(desktop, /ledger-head/, 'ledger head in sidebar');
  // Sidebar items still route through goTo / openDocs.
  assert.match(desktop, /b\.dataset\.docs\?openDocs\(\):goTo\(b\.dataset\.t\)/);
});

test('mobile nav is 4 destinations and responsive rules intact', () => {
  assert.match(desktop, /<nav id=mobilenav/);
  assert.match(desktop,
    /\[\['chat','#','Chat'\],\['mentions','@','Mentions'\],\['work','▦','Work'\],\['__dms','✉','DMs'\]\]/,
    'mobile bottom nav: Chat/Mentions/Work/DMs (PR-7)');
  assert.match(desktop, /data-mnav/, 'mobile nav wiring stays');
  assert.match(desktop, /@media\(max-width:760px\)/, 'mobile breakpoint stays');
  assert.match(desktop, /body\.nav-open #side\{transform:none\}/,
    'mobile drawer still opens the sidebar');
  assert.match(desktop, /#mobilenav\{display:flex;position:fixed/,
    'mobile nav bar still renders on small screens');
});

test('header still carries title/topic/bell; build bumped for reload', () => {
  assert.match(desktop, /id=burger/, 'mobile burger in header');
  assert.match(desktop, /id=bell/, 'mention bell in header');
  assert.ok(desktop.includes(`UI_VERSION = '${desktopVersion()}'`));
});
