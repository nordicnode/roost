// Operator 2026-12-25 12:41 roost-77: "We've lost the user list on
// the right." Removed roost-73 as a ledger duplicate with parked/
// slices jargon; restored roost-78 clean: roster only, plain
// states, click DM, badges, no job detail (left ledger owns work).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopVersion } from './helpers/hygiene.mjs';

const desk = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const block = desk.match(/\/\/ --- activity ledger \(test extracts this block\) ---([\s\S]*?)\/\/ --- end activity ledger ---/)[1];
const rendered = new Function('return `' + block + '`')();
const { userListState, USER_STATE_LABEL } =
  new Function(rendered + ';return {userListState,USER_STATE_LABEL}')();

test('roost-78: right user list present, roster only', () => {
  assert.ok(desk.includes(`UI_VERSION = '${desktopVersion()}'`));
  assert.match(desk, /<aside id=users aria-label="People">/);
  assert.match(desk, /id=users-list/);
  assert.match(desk, /function renderUsers\(\)/);
  assert.match(desk, /renderUsers\(\);/);
  // Operator first, then HAL + 7 peers via AGENTS; click opens DM.
  assert.match(desk, /\{id:'operator',state:'online',label:'Online'\}/);
  assert.match(desk, /AGENTS\.map\(a=>\{const s=userListState\(ledgerStateFor\(a\)\.state\)/);
  assert.match(desk, /data-user-dm=/);
  assert.match(desk, /b\.onclick=\(\)=>openProfile\(b\.dataset\.userDm\)/); // profile panel, Message button DMs
  // Unread + mention badges, same counters as the ledger.
  assert.match(desk, /const u=!self&&target!==r\.id\?unread\(r\.id\):0/);
  assert.match(desk, /mentionUnread\(r\.id\)/);
  // No duplicate job detail and no retired jargon in the rail.
  const rail = desk.slice(desk.indexOf('function renderUsers()'),
    desk.indexOf('function targets()'));
  assert.doesNotMatch(rail, /job|ledgerCard|plainWorkTitle|parked|slices/i);
  assert.doesNotMatch(desk, /id=members/);
  assert.doesNotMatch(desk, /slices held/);
});

test('plain states only: Working Ready Waiting Idle Offline', () => {
  assert.equal(userListState('composing'), 'working');
  assert.equal(userListState('working'), 'working');
  assert.equal(userListState('ready'), 'ready');
  // Waiting = holding work but quiet >15m; relabelling it Idle
  // made Operator read "2 idle" while the board said no idle peer
  // (2026-12-26 15:04 PST). Idle is nothing-held only.
  assert.equal(userListState('waiting'), 'waiting');
  assert.equal(USER_STATE_LABEL.waiting, 'Waiting');
  assert.equal(userListState('idle'), 'idle');
  assert.equal(userListState('offline'), 'offline');
  assert.deepEqual(Object.values(USER_STATE_LABEL),
    ['Working', 'Ready', 'Waiting', 'Idle', 'Offline']);
});

test('responsive collapse: narrow rail, hidden under 1024px', () => {
  assert.match(desk, /#users\{width:248px/);
  assert.match(desk, /@media\(max-width:1280px\)\{#users\{width:228px\}\}/);
  assert.match(desk, /@media\(max-width:1024px\)\{#users\{display:none\}\}/);
});

test('people rows: active route only, stale history never paints row', () => {
  // Operator screenshot 2026-12-26: Nine/Lark "Peer version stale ·
  // Hosted current", HAL "Offline · Current · Warm", header
  // "2 cold" while hosted route was Current.
  const entries = desk.slice(desk.indexOf('function clientEntries(id)'),
    desk.indexOf('function warmOf(id)'));
  assert.match(entries, /const active=l\.client\|\|d\.client/);
  assert.match(entries, /onRoute/);
  assert.match(entries, /version_state!=='stale-report'/);
  // Live snapshot wins over detail for warm/usage/bench.
  assert.match(desk, /presLive\[id\]\?\.warm\|\|presDetail\[id\]\?\.warm/);
  // Offline suppresses the Warm label (registration outlives signal).
  assert.match(desk, /function versionHtml\(id,isOnline=true\)/);
  assert.match(desk, /versionHtml\(r\.id,r\.state!=='offline'\)/);
});
