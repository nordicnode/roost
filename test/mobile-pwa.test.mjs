import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

// Operator 2026-12-23 23:33 PST: "Mobile would be cool" — installable PWA,
// phone layout, mention notifications, secure (tailnet/token) access only.
test('PWA: manifest, icons, service worker, install prompt', () => {
  assert.match(desktop, /rel=manifest href=\/manifest\.webmanifest/);
  assert.match(desktop, /display: 'standalone'/);
  assert.match(desktop, /icon-192\.png.*192x192/);
  assert.match(desktop, /icon-512\.png.*512x512/);
  assert.match(desktop, /purpose: 'maskable'/);
  assert.match(desktop, /serviceWorker\.register\('\/sw\.js'\)/);
  assert.match(desktop, /beforeinstallprompt/);
  assert.match(desktop, /apple-touch-icon/);
  assert.match(desktop, /theme-color/);
  // API/messages are never cached by the service worker.
  assert.match(desktop, /u\.pathname\.startsWith\('\/api\/'\)\)return/);
});

test('mobile layout: drawer, scrim, bottom nav, safe areas', () => {
  assert.match(desktop, /@media\(max-width:760px\)/);
  assert.match(desktop, /body\.nav-open #side\{transform:none\}/);
  assert.match(desktop, /id=scrim/);
  assert.match(desktop, /id=mobilenav/);
  assert.match(desktop, /data-mnav/);
  assert.match(desktop, /env\(safe-area-inset-bottom\)/);
  assert.match(desktop, /100dvh/);
  assert.match(desktop, /viewport-fit=cover/);
  // Bottom nav covers chat/mentions/activity/DMs/collab.
  for (const v of ['chat', 'mentions', 'activity', '__dms', 'collab'])
    assert.match(desktop, new RegExp(`'${v}'`));
  // Navigating closes the drawer.
  assert.match(desktop, /function goTo\(t\)\{document\.body\.classList\.remove\('nav-open'\)/);
});

test('mention notifications are opt-in, seeded, ping-only', () => {
  assert.match(desktop, /toggleNotifications/);
  assert.doesNotMatch(desktop, /Notification\.permission==='default'\)Notification\.requestPermission/);
  assert.match(desktop, /notifySeeded/);
  assert.match(desktop, /showNotification/);
  assert.match(desktop, /document\.hidden/);
});

test('secure access: loopback default, optional token gate', () => {
  assert.match(desktop, /AGENT_ROOM_BIND \|\| '127\.0\.0\.1'/);
  assert.match(desktop, /AGENT_ROOM_TOKEN/);
  assert.match(desktop, /timingSafeEqual/);
  assert.match(desktop, /token required.*401/);
  assert.match(desktop, /HttpOnly; SameSite=Lax/);
  // PWA assets stay public so install works; data routes are gated.
  assert.ok(desktop.indexOf("'/manifest.webmanifest'") < desktop.indexOf('if (!tokenOk(req, url))'));
});
