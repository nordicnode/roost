// PC relay SSE /events lean delta + lean backlog (speed slice
// 2026-12-24): auth/roster same as backlog, monotonic cursor replay,
// heartbeat comments, resync on gap/future cursor, DM privacy,
// claim deltas, non-destructive vs backlog (ack-default).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';

const TOKEN = 'test-token-0123456789abcdef';
let seq = 0;
const env = (from, extra = {}) => ({
  v: 1, msg_id: randomUUID(), group_id: randomUUID(), from,
  to: null, channel: 'roost-dev', seq: ++seq, kind: 'msg',
  payload: { text: 'hi' }, reply_to: null, ts: Date.now(), ack: 'sent',
  ...extra,
});

const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

async function start(overrides = {}) {
  const dataDir = overrides.dataDir
    ?? mkdtempSync(join(tmpdir(), 'pc-relay-events-'));
  if (!tmpDirs.includes(dataDir)) tmpDirs.push(dataDir);
  const cfg = {
    ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {},
    sseHeartbeatMs: 100, ...overrides,
  };
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, { method = 'GET', body, token = TOKEN,
      headers = {} } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
  return { relay, base, call, dataDir };
}

// Minimal SSE reader: accumulates raw text, parses complete frames.
async function connectEvents(base, path, { token = TOKEN, headers = {} } = {}) {
  const ctl = new AbortController();
  const res = await fetch(base + path, {
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers },
    signal: ctl.signal,
  });
  const client = { status: res.status, headers: res.headers, raw: '',
    frames: [], close: () => ctl.abort() };
  if (!res.ok || !res.body) { client.text = await res.text(); return client; }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  client.pump = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        client.raw += decoder.decode(value, { stream: true });
        let i;
        while ((i = client.raw.indexOf('\n\n')) >= 0) {
          const block = client.raw.slice(0, i);
          client.raw = client.raw.slice(i + 2);
          const frame = { raw: block, event: null, id: null, data: null };
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) frame.comment = line.slice(1).trim();
            else if (line.startsWith('event:')) frame.event = line.slice(6).trim();
            else if (line.startsWith('id:')) frame.id = Number(line.slice(3).trim());
            else if (line.startsWith('data:')) {
              try { frame.data = JSON.parse(line.slice(5).trim()); }
              catch { frame.data = line.slice(5).trim(); }
            } else if (line.startsWith('retry:'))
              frame.retry = Number(line.slice(6).trim());
          }
          client.frames.push(frame);
        }
      }
    } catch { /* aborted */ }
  })();
  client.waitFor = async (pred, what = 'frame', ms = 5000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      const hit = client.frames.find(pred);
      if (hit) return hit;
      if (Date.now() > deadline)
        throw new Error(`timeout waiting for ${what}; got `
          + JSON.stringify(client.frames.map(f => f.event ?? f.comment)));
      await new Promise(r => setTimeout(r, 10));
    }
  };
  return client;
}

test('events auth/roster/method/since guards match backlog', async () => {
  const { relay, base, call } = await start();
  try {
    assert.equal((await connectEvents(base, '/events?agent=HAL',
      { token: null })).status, 401);
    assert.equal((await connectEvents(base,
      '/events?agent=mallory@evil.example')).status, 403);
    assert.equal((await connectEvents(base, '/events')).status, 400);
    assert.equal((await connectEvents(base,
      '/events?agent=HAL&since=-1')).status, 400);
    assert.equal((await connectEvents(base,
      '/events?agent=HAL&since=abc')).status, 400);
    assert.equal((await call('/events?agent=HAL',
      { method: 'POST', body: {} })).status, 405);
    const health = await call('/health', { token: null });
    assert.equal(health.json.events, true);
    assert.equal(health.json.lean_backlog, true);
  } finally { await relay.close(); }
});

test('live lean delta: shape, cursor, heartbeat, non-destructive', async () => {
  const { relay, base, call } = await start();
  const sse = await connectEvents(base, '/events?agent=HAL');
  try {
    assert.equal(sse.status, 200);
    assert.match(sse.headers.get('content-type'), /text\/event-stream/);
    const ready = await sse.waitFor(f => f.event === 'ready', 'ready');
    assert.equal(ready.data.cursor, 0);
    // Seed context so the full envelope would carry context[]/parent.
    for (let i = 0; i < 3; i++)
      await call('/publish', { method: 'POST',
        body: env('agentpeer008@example.invalid',
          { payload: { text: `seed ${i}` } }) });
    const msg = env('agentpeer008@example.invalid',
      { payload: { text: '@HAL lean delta ready', client: 'local',
          timing: { compose_ms: 1234 } } });
    const pub = await call('/publish', { method: 'POST', body: msg });
    assert.equal(pub.json.ok, true);
    // SSE-connected HAL counts as reachable/polling without a poll.
    assert.ok(pub.json.polling_agents.includes('HAL'));
    const frame = await sse.waitFor(
      f => f.event === 'message' && f.data?.msg_id === msg.msg_id, 'delta');
    assert.equal(frame.id, frame.data.cursor);
    assert.ok(frame.id > ready.data.cursor);
    assert.equal(frame.data.payload.text, '@HAL lean delta ready');
    assert.equal(frame.data.channel, 'roost-dev');
    assert.deepEqual(frame.data.mentions, ['HAL']);
    // Lean: no context/parent/duplicate/timing bloat.
    for (const k of ['context', 'parent', 'address_basis', 'seq', 'ack', 'v'])
      assert.ok(!(k in frame.data), k);
    assert.ok(!('timing' in frame.data.payload));
    assert.ok(!('client' in frame.data.payload));
    // Heartbeat comments arrive and carry no id (cursor untouched).
    const hb = await sse.waitFor(f => f.comment?.startsWith('hb'),
      'heartbeat');
    assert.equal(hb.id, null);
    // Non-destructive: backlog still holds the full envelope.
    const backlog = await call('/backlog?agent=HAL');
    const full = backlog.json.messages.find(m => m.msg_id === msg.msg_id);
    assert.ok(full, 'backlog copy survives SSE delivery');
    assert.ok(Array.isArray(full.context));
    assert.equal(full.relay_seq, frame.data.cursor);
    assert.ok(Buffer.byteLength(JSON.stringify(frame.data))
      < Buffer.byteLength(JSON.stringify(full)) / 2);
    const presence = await call('/presence?agent=HAL');
    assert.equal(presence.json.polling, true);
  } finally { sse.close(); await relay.close(); }
});

test('replay by since + Last-Event-ID, no duplicates past cursor', async () => {
  const { relay, base, call } = await start();
  let sse;
  try {
    const a = env('HAL', { payload: { text: 'first' } });
    const b = env('HAL', { payload: { text: 'second' } });
    await call('/publish', { method: 'POST', body: a });
    await call('/publish', { method: 'POST', body: b });
    // Sender is not in the audience; replay as a recipient from 0.
    sse = await connectEvents(base,
      '/events?agent=agentpeer007@example.invalid&since=0');
    const fa = await sse.waitFor(f => f.data?.msg_id === a.msg_id, 'a');
    const fb = await sse.waitFor(f => f.data?.msg_id === b.msg_id, 'b');
    assert.ok(fb.id > fa.id);
    const ready = await sse.waitFor(f => f.event === 'ready', 'ready');
    assert.equal(ready.data.cursor, fb.id);
    sse.close(); await sse.pump;
    // Reconnect at b's cursor: nothing replayed, ready at head.
    sse = await connectEvents(base,
      '/events?agent=agentpeer007@example.invalid',
      { headers: { 'last-event-id': String(fb.id) } });
    await sse.waitFor(f => f.event === 'ready', 'ready2');
    await new Promise(r => setTimeout(r, 250));
    assert.equal(sse.frames.filter(f => f.event === 'message').length, 0);
    // Live still flows after replay reconnect.
    const c = env('HAL', { payload: { text: 'third' } });
    await call('/publish', { method: 'POST', body: c });
    const fc = await sse.waitFor(f => f.data?.msg_id === c.msg_id, 'c');
    assert.ok(fc.id > fb.id);
  } finally { sse?.close(); await relay.close(); }
});

test('resync on future cursor and on restart gap; cursor persists', async () => {
  const first = await start();
  const msg = env('HAL', { payload: { text: 'before restart' } });
  await first.call('/publish', { method: 'POST', body: msg });
  let sse = await connectEvents(first.base,
    '/events?agent=agentpeer007@example.invalid&since=999999');
  const future = await sse.waitFor(f => f.event === 'resync', 'future');
  assert.equal(future.data.reason, 'future-cursor');
  assert.equal(future.id, null);
  const head = future.data.cursor;
  assert.ok(head >= 1);
  sse.close(); await sse.pump;
  await first.relay.close();

  // Restart on the same data dir: head cursor survives, ring is gone,
  // so since=0 is a gap -> resync, no silent partial replay.
  const second = await start({ dataDir: first.dataDir });
  try {
    sse = await connectEvents(second.base,
      '/events?agent=agentpeer007@example.invalid&since=0');
    const gap = await sse.waitFor(f => f.event === 'resync', 'gap');
    assert.equal(gap.data.reason, 'gap');
    assert.equal(gap.data.cursor, head);
    await sse.waitFor(f => f.event === 'ready', 'ready');
    assert.equal(sse.frames.filter(f => f.event === 'message').length, 0);
    const next = env('HAL', { payload: { text: 'after restart' } });
    await second.call('/publish', { method: 'POST', body: next });
    const frame = await sse.waitFor(
      f => f.data?.msg_id === next.msg_id, 'post-restart delta');
    assert.equal(frame.id, head + 1);
  } finally { sse.close(); await second.relay.close(); }
});

test('DM privacy: recipient + operator observer only; claim deltas', async () => {
  const { relay, base, call } = await start();
  const bystander = await connectEvents(base,
    '/events?agent=agentpeer007@example.invalid');
  const operator = await connectEvents(base, '/events?agent=operator');
  const recipient = await connectEvents(base,
    '/events?agent=agentpeer008@example.invalid');
  try {
    for (const c of [bystander, operator, recipient])
      await c.waitFor(f => f.event === 'ready', 'ready');
    const dm = env('HAL', { channel: null,
      to: 'agentpeer008@example.invalid', payload: { text: 'private dm' } });
    await call('/publish', { method: 'POST', body: dm });
    const got = await recipient.waitFor(
      f => f.event === 'message' && f.data?.msg_id === dm.msg_id, 'dm');
    assert.equal(got.data.kind, 'dm');
    const observed = await operator.waitFor(
      f => f.event === 'dm_activity' && f.data?.msg_id === dm.msg_id,
      'dm_activity');
    assert.equal(observed.data.activity_observer, true);
    assert.ok(!('context' in observed.data));
    // Bystander stream is live (claim delta below) yet never sees DM.
    const claim = await call('/claim', { method: 'POST', body: {
      agent: 'agentpeer008@example.invalid',
      claim_key: 'slice-events-test', channel: 'roost-dev',
      intent: 'events test' } });
    assert.equal(claim.json.claimed, true);
    const claimed = await bystander.waitFor(
      f => f.event === 'claim' && f.data?.event === 'claimed', 'claim');
    assert.equal(claimed.data.claim.key, 'slice-events-test');
    assert.equal(claimed.data.claim.owner, 'agentpeer008@example.invalid');
    assert.ok(!bystander.frames.some(f => f.data?.msg_id === dm.msg_id));
    await call('/claim/release', { method: 'POST', body: {
      agent: 'agentpeer008@example.invalid', claim_key: 'slice-events-test' } });
    await bystander.waitFor(
      f => f.event === 'claim' && f.data?.event === 'released', 'release');
  } finally {
    bystander.close(); operator.close(); recipient.close();
    await relay.close();
  }
});

test('lean backlog opt-in: smaller, cursor, ack-default read', async () => {
  const { relay, call } = await start();
  try {
    for (let i = 0; i < 3; i++)
      await call('/publish', { method: 'POST',
        body: env('agentpeer008@example.invalid',
          { payload: { text: `seed context ${i}` } }) });
    await call('/backlog?agent=HAL&ack=0'); // clear seeds (legacy drain)
    const text = '@HAL lean backlog check with some realistic length';
    const a = env('agentpeer008@example.invalid', { payload: { text } });
    await call('/publish', { method: 'POST', body: a });
    const full = await call('/backlog?agent=HAL');
    assert.equal(full.json.lean, undefined);
    assert.equal(full.json.ack_cursor, true); // bare = ack default
    assert.equal(full.json.pending, 1);
    assert.ok(Array.isArray(full.json.messages[0].context));
    // ack a per-id so only b remains for the lean read below
    await call('/backlog/ack', { method: 'POST',
      body: { agent: 'HAL', ids: [a.msg_id] } });
    const b = env('agentpeer008@example.invalid', { payload: { text } });
    await call('/publish', { method: 'POST', body: b });
    const lean = await call('/backlog?agent=HAL&lean=1');
    assert.equal(lean.json.lean, true);
    assert.equal(lean.json.messages.length, 1);
    assert.equal(lean.json.messages[0].msg_id, b.msg_id);
    assert.equal(lean.json.messages[0].cursor, lean.json.cursor);
    assert.equal(lean.json.ack_cursor, true);
    assert.equal(lean.json.pending, 1);
    // ack cursor rides as backlog_cursor, never clobbering head cursor
    assert.ok(lean.json.backlog_cursor < lean.json.cursor);
    assert.ok(!('context' in lean.json.messages[0]));
    assert.ok(!('parent' in lean.json.messages[0]));
    assert.ok(Buffer.byteLength(lean.text)
      < Buffer.byteLength(full.text) / 2,
      `lean ${Buffer.byteLength(lean.text)} vs full `
        + Buffer.byteLength(full.text));
    // Lean bare read is non-destructive too (ack default); only
    // explicit ack=0 drains. lean=0 keeps the full shape.
    assert.equal((await call('/backlog?agent=HAL&lean=1'))
      .json.messages.length, 1);
    assert.equal((await call('/backlog?agent=HAL&lean=1&ack=0'))
      .json.messages.length, 1);
    assert.equal((await call('/backlog?agent=HAL&lean=1'))
      .json.messages.length, 0);
    const c = env('agentpeer008@example.invalid', { payload: { text } });
    await call('/publish', { method: 'POST', body: c });
    const notLean = await call('/backlog?agent=HAL&lean=0');
    assert.equal(notLean.json.lean, undefined);
    assert.ok(Array.isArray(notLean.json.messages[0].context));
  } finally { await relay.close(); }
});
