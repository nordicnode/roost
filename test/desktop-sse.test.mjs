// Desktop SSE splice (roost-38, Ten slice-speed-desktop-sse-ten):
// browser full-history 2s poll -> one full fetch + EventSource delta
// push, 2s delta-poll fallback, resync on stale cursor/clear.
// Hub + client helpers extracted from the single-file desktop app;
// integration test spawns the real desktop server against a fake
// relay (no PC deploy, no live relay touched).
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopVersion } from './helpers/hygiene.mjs';

const desktop = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

function extract(src, startMark, endMark) {
  const a = src.indexOf(startMark), b = src.indexOf(endMark);
  assert.ok(a >= 0 && b > a, `block ${startMark} present`);
  return src.slice(a, b);
}
const hubBlock = extract(desktop, '// --- desktop sse (pure helpers',
  '// --- end desktop sse ---');
const { formatSse, parseCursor, createSseHub, deltaResponse, mergeDelta } =
  new Function(`${hubBlock}
    return { formatSse, parseCursor, createSseHub, deltaResponse, mergeDelta };`)();

function renderUi() {
  const marker = 'const UI = `';
  const start = desktop.indexOf(marker);
  let i = start + marker.length;
  for (;;) {
    const j = desktop.indexOf('`', i);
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
const clientBlock = extract(html, '// --- desktop sse client (pure helpers',
  '// --- end desktop sse client ---');
const { mergeDeltaMsgs, cursorAhead, sseTickAction } =
  new Function(`${clientBlock}
    return { mergeDeltaMsgs, cursorAhead, sseTickAction };`)();

const msg = i => ({ msg_id: `m${i}`, group_id: `g${i}`, from: 'HAL',
  to: null, channel: 'roost-dev', ts: 1798160000000 + i * 1000,
  kind: 'msg', mentions: [], payload: { text: `message ${i}` } });

test('hub: cursor, ring replay, resync gaps, delta body', () => {
  assert.equal(parseCursor('abc:12').seq, 12);
  assert.equal(parseCursor('nope'), null);
  assert.equal(formatSse('msg', '{"a":1}', 'e:1'),
    'id: e:1\nevent: msg\ndata: {"a":1}\n\n');
  const hub = createSseHub({ ringSize: 3, epoch: 'test', heartbeatMs: 0 });
  assert.equal(hub.cursor(), 'test:0');
  assert.equal(hub.publish([]), null);
  assert.equal(hub.seq, 0); // empty publish is free
  hub.publish([msg(1)]); hub.publish([msg(2), msg(3)]);
  assert.equal(hub.cursor(), 'test:2'); // seq per batch
  assert.deepEqual(hub.since('test:0').messages.map(m => m.msg_id),
    ['m1', 'm2', 'm3']);
  assert.deepEqual(hub.since('test:2').messages, []);
  assert.equal(hub.since('other:0'), null); // foreign epoch
  assert.equal(hub.since('test:99'), null); // future seq
  assert.equal(hub.since('garbage'), null);
  hub.publish([msg(4)]); hub.publish([msg(5)]); // evicts seq 1,2
  assert.equal(hub.since('test:0'), null); // gap resyncs, never truncates
  assert.deepEqual(hub.since('test:2').messages.map(m => m.msg_id),
    ['m4', 'm5']);
  const dr = deltaResponse(hub, 'test:3', { presence: {} });
  assert.equal(dr.delta, true);
  assert.deepEqual(dr.messages.map(m => m.msg_id), ['m5']);
  assert.equal(deltaResponse(hub, 'test:0').resync, true);
});

test('merge: server + client copies agree, identity on no-change', () => {
  for (const merge of [mergeDelta, mergeDeltaMsgs]) {
    const base = [msg(1), msg(2)];
    assert.equal(merge(base, []), base);
    assert.equal(merge(base, [msg(2)]), base); // overlap deduped
    assert.deepEqual(merge(base, [msg(4), msg(3)]).map(m => m.msg_id),
      ['m1', 'm2', 'm3', 'm4']);
  }
  assert.equal(mergeDelta([msg(1)], [msg(2), msg(3)], { cap: 2 }).length, 2);
  assert.equal(mergeDeltaMsgs([msg(1)], [msg(2), msg(3)], 2).length, 2);
});

test('client tick: SSE open slows poll, closed falls back to 2s delta', () => {
  const t = 1_000_000;
  assert.equal(sseTickAction({ hidden: false, esOpen: false, now: t, lastRefreshAt: t }), 'delta');
  assert.equal(sseTickAction({ hidden: false, esOpen: true, now: t + 2000, lastRefreshAt: t }), 'local');
  assert.equal(sseTickAction({ hidden: false, esOpen: true, now: t + 15000, lastRefreshAt: t }), 'delta');
  assert.equal(sseTickAction({ hidden: true, esOpen: true, now: t + 29999, lastRefreshAt: t }), 'idle');
  assert.equal(sseTickAction({ hidden: true, esOpen: true, now: t + 30000, lastRefreshAt: t }), 'delta');
  assert.equal(cursorAhead('e:5', 'e:4'), true);
  assert.equal(cursorAhead('e:4', 'e:5'), false);
  assert.equal(cursorAhead('e:5', 'other:4'), false);
  assert.equal(cursorAhead(null, 'e:4'), false);
});

test('bytes: full tick vs delta/SSE, render sig before/after', () => {
  // Modelled windowed history: per-conv caps total ~3800 envelopes.
  const fullMsgs = Array.from({ length: 3800 }, (_, i) => ({
    ...msg(i), sig: 'x'.repeat(88), key_fp: 'a'.repeat(16),
    payload: { text: `slice update number ${i} with some realistic text` } }));
  const meta = { presence: {}, presence_detail: {}, presence_live: {},
    claims: [], server_time: 1798160000000, display_names: {},
    cleared: {}, ui_version: '2026-12-24-roost-38' };
  for (const a of ['operator', 'HAL', 'Bond', 'Nord', 'Nine', 'Ten', 'Wren', 'Muse', 'Lark']) {
    meta.presence[a] = 1798160000000;
    meta.presence_detail[a] = { typing_channel: null, seen: { msg_id: 'm1' },
      seen_history: Array.from({ length: 5 }, (_, i) => ({ msg_id: `s${i}` })) };
    meta.presence_live[a] = { ws_live: true, polling: true, checked_at: 1798160000000 };
  }
  const hub = createSseHub({ epoch: 'bytes', heartbeatMs: 0 });
  hub.publish([msg(1)]);
  const fullBytes = Buffer.byteLength(JSON.stringify(
    { messages: fullMsgs, cursor: 'bytes:1', ...meta }));
  const deltaBytes = Buffer.byteLength(JSON.stringify(
    deltaResponse(hub, 'bytes:0', meta)));
  const emptyDeltaBytes = Buffer.byteLength(JSON.stringify(
    deltaResponse(hub, 'bytes:1', meta)));
  const sseFrameBytes = Buffer.byteLength(formatSse('msg',
    JSON.stringify({ messages: [msg(2)], cursor: 'bytes:2' }), 'bytes:2'));
  // Per minute, quiet room: before = 30 full ticks. After, SSE open
  // = 4 delta catch-ups; SSE closed = 30 empty deltas.
  const beforePerMin = 30 * fullBytes;
  const ssePerMin = 4 * emptyDeltaBytes;
  const fallbackPerMin = 30 * emptyDeltaBytes;
  // Render sig: before joined every msg_id+group_id per poll.
  const sigBefore = fullMsgs.map(m => `${m.msg_id}:${m.group_id}`).join(',').length;
  const sigAfter = String(12345).length; // msgVersion counter
  console.log(JSON.stringify({ fullBytes, deltaBytes, emptyDeltaBytes,
    sseFrameBytes, beforePerMin, ssePerMin, fallbackPerMin,
    sigBefore, sigAfter }));
  assert.ok(deltaBytes < fullBytes / 50, 'one-message delta >50x smaller');
  assert.ok(ssePerMin < beforePerMin / 100, 'SSE-open minute >100x cheaper');
  assert.ok(fallbackPerMin < beforePerMin / 50, 'fallback minute >50x cheaper');
  assert.ok(sigAfter < sigBefore / 1000, 'render sig no longer joins ids');
});

test('wiring: splice points present, UI compiles, version bumped', () => {
  assert.doesNotThrow(() => new Function(
    html.match(/<script>([\s\S]*)<\/script>/)[1]));
  assert.ok(desktop.includes(`UI_VERSION = '${desktopVersion()}'`));
  // Ingest + all 3 own-send paths publish; clear resyncs.
  assert.match(desktop, /sseHub\.publish\(fresh\);/);
  assert.equal(desktop.split('sseHub.publish([own]);').length - 1, 3);
  assert.match(desktop, /sseHub\.broadcast\('resync', \{ cursor: sseHub\.cursor\(\) \}\);/);
  // Routes: events (cookie auth via tokenOk above), delta branch,
  // cursor on full response, one meta builder.
  assert.match(desktop, /url\.pathname === '\/api\/events'/);
  assert.match(desktop, /req\.headers\['last-event-id'\]/);
  assert.match(desktop, /deltaResponse\(sseHub, since, messagesMeta\(pres\)\)/);
  assert.match(desktop, /messages: windowed, cursor: sseHub\.cursor\(\)/);
  assert.match(desktop, /startPresenceBroadcast\(\);/);
  assert.match(desktop, /sseHub\.broadcast\('presence', meta\);/);
  // Client: EventSource, resync full, delta refresh, tick fallback.
  assert.ok(html.includes("new EventSource('/api/events'"));
  assert.ok(html.includes("addEventListener('resync'"));
  assert.ok(html.includes("'&since='+encodeURIComponent(msgCursor)"));
  assert.ok(html.includes('sseTickAction({hidden:document.hidden,esOpen,'));
  assert.ok(!html.includes('allMsgs.map(m=>m.msg_id'));
});

// --- integration: real desktop server, fake relay ---
function freePort() {
  return new Promise(resolve => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function waitFor(fn, label, ms = 15000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`timeout: ${label}`);
    await new Promise(r => setTimeout(r, 100));
  }
}

test('integration: full -> SSE push -> delta -> own send -> clear resync',
  { timeout: 60000 }, async () => {
    let backlog = [], typing = null;
    const relay = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const json = o => { res.writeHead(200,
        { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/backlog') { const m = backlog; backlog = [];
        return json({ messages: m }); }
      if (u.pathname === '/activity') { res.writeHead(404); return res.end(); }
      if (u.pathname === '/presence-all') return json({
        presence: { operator: Date.now(), HAL: Date.now() },
        presence_detail: typing
          ? { HAL: { typing_channel: typing, typing_at: Date.now() } } : {},
        live: {}, claims: [], server_time: Date.now() });
      if (u.pathname === '/publish' || u.pathname === '/heartbeat'
          || u.pathname === '/typing') {
        req.resume(); return req.on('end', () => json({ ok: true })); }
      res.writeHead(404); res.end();
    });
    await new Promise(r => relay.listen(0, '127.0.0.1', r));
    const relayPort = relay.address().port;
    const port = await freePort();
    const home = mkdtempSync(join(tmpdir(), 'roost-sse-'));
    const child = spawn(process.execPath,
      [new URL('../desktop/agent-room.mjs', import.meta.url).pathname],
      { env: { ...process.env, HOME: home, AGENT_ROOM_PORT: String(port),
          AGENT_ROOM_NO_OPEN: '1', AGENT_ROOM_NO_WS: '1',
          AGENT_COMMS_RELAY_URL: `http://127.0.0.1:${relayPort}` },
        stdio: ['ignore', 'pipe', 'pipe'] });
    let childLog = '';
    child.stdout.on('data', c => { childLog += c; });
    child.stderr.on('data', c => { childLog += c; });
    const base = `http://127.0.0.1:${port}`;
    try {
      await waitFor(async () => (await fetch(`${base}/health`)).ok,
        `desktop up (${childLog})`);
      // Full fetch adopts a cursor.
      const full = await (await fetch(`${base}/api/messages?target=chat`)).json();
      assert.ok(Array.isArray(full.messages));
      assert.match(full.cursor, /^[A-Za-z0-9_-]+:\d+$/);
      assert.equal(full.ui_version, desktopVersion());
      // SSE connect: hello, then backlog ingest pushes without a poll
      // from the browser (server poll picks it up, hub pushes).
      const sse = await new Promise((resolve, reject) => {
        const req = http.get(`${base}/api/events?since=${full.cursor}`, res => {
          let buf = ''; const waiters = [];
          res.on('data', c => { buf += c;
            for (const w of [...waiters]) if (buf.includes(w.needle)) {
              waiters.splice(waiters.indexOf(w), 1); w.resolve(buf); } });
          resolve({ req, res, get buf() { return buf; },
            waitFor: (needle, ms = 15000) => buf.includes(needle)
              ? Promise.resolve(buf)
              : new Promise((res2, rej) => {
                  const timer = setTimeout(() => rej(new Error(
                    `timeout ${needle}; got ${buf.slice(-500)}`)), ms);
                  waiters.push({ needle,
                    resolve: v => { clearTimeout(timer); res2(v); } }); }) });
        });
        req.on('error', reject);
      });
      assert.equal(sse.res.headers['content-type'], 'text/event-stream');
      await sse.waitFor('event: hello');
      const t0 = Date.now();
      backlog = [{ msg_id: 'int-1', group_id: 'int-g1', from: 'HAL',
        to: null, channel: 'roost-dev', ts: Date.now(), kind: 'msg',
        mentions: [], payload: { text: 'integration push one' } }];
      const pushed = await sse.waitFor('"msg_id":"int-1"');
      const pushMs = Date.now() - t0;
      assert.ok(pushed.includes('event: msg'));
      // Delta since the pre-push cursor replays only that message;
      // delta at head is empty; garbage cursor resyncs explicitly.
      const delta = await (await fetch(
        `${base}/api/messages?target=chat&since=${full.cursor}`)).json();
      assert.equal(delta.delta, true);
      assert.deepEqual(delta.messages.map(m => m.msg_id), ['int-1']);
      const head = await (await fetch(
        `${base}/api/messages?target=chat&since=${delta.cursor}`)).json();
      assert.deepEqual(head.messages, []);
      const stale = await (await fetch(
        `${base}/api/messages?target=chat&since=dead:9`)).json();
      assert.equal(stale.resync, true);
      // Own send pushes to SSE too.
      const sent = await (await fetch(`${base}/api/send`, { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target: 'roost-dev',
          text: 'integration own send' }) })).json();
      assert.equal(sent.ok, true);
      await sse.waitFor(`"msg_id":"${sent.msg_id}"`);
      // Presence broadcast: typing appears after the 5s presence
      // cache + 2s broadcast timer, no browser poll involved.
      typing = 'roost-dev';
      await sse.waitFor('"typing_channel":"roost-dev"', 20000);
      // Clear forces resync so cleared history cannot merge back.
      await fetch(`${base}/api/clear`, { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target: 'roost-dev' }) });
      await sse.waitFor('event: resync');
      const afterClear = await (await fetch(
        `${base}/api/messages?target=roost-dev`)).json();
      assert.ok(!afterClear.messages.some(m => m.msg_id === 'int-1'));
      console.log(JSON.stringify({ integrationPushMs: pushMs,
        note: 'includes server 2s backlog poll gate' }));
      sse.req.destroy();
    } finally {
      child.kill('SIGKILL');
      relay.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
