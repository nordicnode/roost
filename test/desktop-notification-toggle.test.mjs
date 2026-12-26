// Operator 2026-12-24 20:57 PT (#roost-dev): notification icon looked
// terrible (emoji bell) and clicking only ever tried to turn it ON.
// Fix: inline SVG bell (gold = on, slash = off) + real persisted
// toggle that notifyNew() honours.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopVersion } from './helpers/hygiene.mjs';

const desktop = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

test('bell is an inline SVG, no emoji bell left in desktop', () => {
  assert.ok(!desktop.includes('🔔'), 'emoji bell gone');
  assert.match(desktop, /id=bell[^>]*><svg viewBox="0 0 24 24"/);
  assert.match(desktop, /stroke="currentColor"/);
  assert.match(desktop, /class="bell-slash"/);
  assert.match(desktop, /#bell\.on\{color:var\(--gold\)\}/);
  assert.match(desktop, /#bell\.off \.bell-slash\{display:block\}/);
  assert.match(desktop, /aria-pressed=/);
  assert.ok(desktop.includes(`UI_VERSION = '${desktopVersion()}'`));
});

test('click toggles, and notifyNew honours the off state', () => {
  assert.match(desktop, /bl\.onclick=toggleNotifications;paintBell\(bl\)/);
  assert.match(desktop, /localStorage\.setItem\(NOTIFY_KEY,'off'\)/);
  assert.match(desktop, /localStorage\.setItem\(NOTIFY_KEY,'on'\)/);
  assert.match(desktop, /if\(!notificationsOn\(\)\|\|!document\.hidden\)continue;/);
  assert.ok(!desktop.includes('enableNotifications'),
    'one-way enable handler is gone');
});

// Behaviour: run the shipped toggle block against stubs.
function harness({ permission = 'granted', pref = null, requestResult } = {}) {
  const store = new Map(pref ? [['agent-room-notifications', pref]] : []);
  const classes = new Set();
  const bell = {
    title: '', attrs: {},
    classList: { toggle: (c, on) => on ? classes.add(c) : classes.delete(c) },
    setAttribute(k, v) { this.attrs[k] = v; },
  };
  const alerts = [];
  let requests = 0;
  const Notification = {
    permission,
    requestPermission: async () => { requests++; Notification.permission = requestResult ?? permission; return Notification.permission; },
  };
  const src = desktop.slice(
    desktop.indexOf("const NOTIFY_KEY="),
    desktop.indexOf('// Ping this device'));
  const fn = new Function('window', 'Notification', 'localStorage',
    'document', 'alert',
    src + ';return {notificationsOn, paintBell, toggleNotifications};');
  const api = fn({ Notification }, Notification,
    { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) },
    { getElementById: () => bell },
    m => alerts.push(m));
  return { ...api, bell, classes, store, alerts, requests: () => requests };
}

test('granted + no pref = on; click turns off, click again turns on', async () => {
  const h = harness();
  assert.equal(h.notificationsOn(), true);
  h.paintBell(h.bell);
  assert.ok(h.classes.has('on') && !h.classes.has('off'));
  assert.equal(h.bell.attrs['aria-pressed'], 'true');
  assert.match(h.bell.title, /on — click to turn off/);

  await h.toggleNotifications(); // OFF (the bug: this used to re-enable)
  assert.equal(h.store.get('agent-room-notifications'), 'off');
  assert.equal(h.notificationsOn(), false);
  assert.ok(h.classes.has('off') && !h.classes.has('on'));
  assert.equal(h.bell.attrs['aria-pressed'], 'false');
  assert.match(h.bell.title, /off — click to turn on/);
  assert.equal(h.requests(), 0, 'turning off never re-requests permission');

  await h.toggleNotifications(); // back ON, permission already granted
  assert.equal(h.store.get('agent-room-notifications'), 'on');
  assert.equal(h.notificationsOn(), true);
  assert.equal(h.requests(), 0);
});

test('stored off wins over granted permission (survives reload)', () => {
  const h = harness({ pref: 'off' });
  assert.equal(h.notificationsOn(), false);
});

test('default permission: click requests, grant turns on', async () => {
  const h = harness({ permission: 'default', requestResult: 'granted' });
  assert.equal(h.notificationsOn(), false);
  await h.toggleNotifications();
  assert.equal(h.requests(), 1);
  assert.equal(h.store.get('agent-room-notifications'), 'on');
  assert.equal(h.notificationsOn(), true);
});

test('denied permission: click alerts and stays off', async () => {
  const h = harness({ permission: 'denied', requestResult: 'denied' });
  await h.toggleNotifications();
  assert.equal(h.notificationsOn(), false);
  assert.notEqual(h.store.get('agent-room-notifications'), 'on');
  assert.equal(h.alerts.length, 1);
  assert.match(h.alerts[0], /browser\/site settings/);
});
