// Notification pips resurrecting after switching channel/tab
// (Operator 2026-12-25 16:44 PST): pip hidden while viewing, back on
// switch. Roots: wall-clock read cursor vs relay message ts (clock
// skew leaves cursor behind seen messages), whole-object storage
// overwrite by a stale tab, Mentions pip ignoring the channel
// cursor, desktop sidebar pips frozen on full pages.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const android = readFileSync(new URL('../android/assets/index.html', import.meta.url), 'utf8');

function desktopWorld() {
  const start = desktop.indexOf('// --- read cursor');
  const end = desktop.indexOf('// --- end read cursor ---');
  assert.ok(start > 0 && end > start, 'desktop read-cursor block present');
  const store = {};
  const ctx = {
    CHANNELS: ['chat', 'roost-dev', 'osdf-dev', 'busker-dev'],
    AGENTS: ['HAL'],
    target: 'roost-dev',
    clearedMap: {},
    readAt: {},
    // Message ts far ahead of any wall clock the test could set:
    // a Date.now() cursor would stay behind these forever.
    allMsgs: [
      { msg_id: 'a', ts: 9_000_000_000_000, channel: 'roost-dev', from: 'HAL', payload: { text: 'hi @Operator' } },
      { msg_id: 'b', ts: 9_000_000_001_000, channel: 'roost-dev', from: 'HAL', payload: { text: 'again' } },
      { msg_id: 'c', ts: 9_000_000_002_000, channel: 'chat', from: 'HAL', payload: { text: 'elsewhere' } },
    ],
    localStorage: {
      getItem: k => store[k] ?? null,
      setItem: (k, v) => { store[k] = v; },
    },
    window: { addEventListener() {} },
    targets() {},
  };
  ctx.classify = m => ({ kind: 'channel', conv: m.channel, channel: m.channel });
  ctx.inConv = (m, t) => t === 'mentions' ? ctx.pingsMe(m) : m.channel === t;
  ctx.pingsMe = m => /@Operator/.test(m.payload.text);
  vm.createContext(ctx);
  vm.runInContext(desktop.slice(start, end), ctx);
  return { ctx, store };
}

test('desktop: viewing a channel clears its pip for good (message-ts cursor)', () => {
  const { ctx, store } = desktopWorld();
  assert.equal(ctx.unread('roost-dev'), 2);
  assert.equal(ctx.unread('mentions'), 1);
  ctx.markRead(); // viewing roost-dev
  assert.equal(ctx.readAt['roost-dev'], 9_000_000_001_000);
  // Switch away: pip must not resurrect, Mentions pip neither.
  ctx.target = 'chat';
  assert.equal(ctx.unread('roost-dev'), 0);
  assert.equal(ctx.unread('mentions'), 0);
  assert.equal(ctx.mentionUnread('roost-dev'), 0);
  // Persisted, and a fresh load of the stored cursor agrees.
  const stored = JSON.parse(store['agent-room-read']);
  assert.equal(stored['roost-dev'], 9_000_000_001_000);
});

test('desktop: stale tab cannot overwrite a newer cursor (monotonic merge)', () => {
  const { ctx, store } = desktopWorld();
  ctx.markRead();
  // Another tab had already advanced chat further in storage;
  // this tab's in-memory copy is stale. Writing must merge, not clobber.
  const stored = JSON.parse(store['agent-room-read']);
  stored.chat = 9_000_000_009_000;
  store['agent-room-read'] = JSON.stringify(stored);
  ctx.target = 'roost-dev';
  ctx.markRead();
  assert.equal(JSON.parse(store['agent-room-read']).chat, 9_000_000_009_000);
  assert.equal(ctx.readAt.chat, 9_000_000_009_000);
});

test('desktop: full-page targets refresh sidebar pips, markRead ignores pages', () => {
  assert.match(desktop, /lastTargetsMsgVersion/);
  const { ctx } = desktopWorld();
  ctx.target = 'jobs';
  ctx.markRead();
  assert.equal(ctx.readAt.jobs, undefined);
  assert.equal(ctx.unread('roost-dev'), 2); // not silently read from jobs page
});

function androidWorld() {
  const grab = (from, to) => {
    const a = android.indexOf(from), b = android.indexOf(to, a);
    assert.ok(a > 0 && b > a, `android block ${from}`);
    return android.slice(a, b);
  };
  const store = {};
  const ctx = {
    CHANNELS: ['chat', 'roost-dev', 'osdf-dev', 'busker-dev'],
    tab: 'chat', channel: 'roost-dev', dmPeer: null, lastTs: 0,
    readAt: {},
    messages: [
      { msg_id: 'a', ts: 9_000_000_000_000, channel: 'roost-dev', from: 'HAL', payload: { text: 'hi @Operator' } },
      { msg_id: 'b', ts: 9_000_000_001_000, channel: 'roost-dev', from: 'HAL', payload: { text: 'again' } },
    ],
    localStorage: {
      getItem: k => store[k] ?? null,
      setItem: (k, v) => { store[k] = v; },
    },
  };
  ctx.convKey = () => '#' + ctx.channel;
  ctx.pingsMe = m => /@Operator/.test(m.payload.text);
  vm.createContext(ctx);
  vm.runInContext(
    grab('// Read cursor (pip resurrection', 'const badgeLabel')
    + grab('function unreadFor', 'function renderNavBadges'), ctx);
  return { ctx, store };
}

test('android: viewing a channel clears chip + mentions pip for good', () => {
  const { ctx, store } = androidWorld();
  ctx.markRead(); // render() while viewing roost-dev
  assert.equal(ctx.readAt['#roost-dev'], 9_000_000_001_000);
  ctx.channel = 'chat'; // switch away
  const counts = ctx.unreadCounts();
  assert.equal(counts.chan['roost-dev'][0], 0); assert.equal(counts.chan['roost-dev'][1], 0);
  assert.equal(counts.mention, 0);
  assert.equal(JSON.parse(store.roost_read)['#roost-dev'], 9_000_000_001_000);
});

test('android: no wall-clock cursor remains', () => {
  assert.doesNotMatch(android, /readAt\[key \|\| convKey\(\)\] = Date\.now\(\)/);
  assert.doesNotMatch(desktop, /readAt\[target\]=Date\.now\(\)\+clockOff/);
});
