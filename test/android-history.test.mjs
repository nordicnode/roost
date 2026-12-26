// slice-android-app: GET /history is the Android app's read path.
// It must be non-destructive (phone polling as operator must not steal
// the desktop's backlog), operator-only, and must not leak agent-agent
// DMs (those belong to /activity).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';

const TOKEN = 'test-token-0123456789abcdef';
let seq = 0;
const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

test('history: non-destructive, operator-only, no agent-agent DMs', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'roost-history-'));
  dirs.push(dataDir);
  const relay = createRelay({ ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {} });
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, body) => {
    const r = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${TOKEN}`,
        ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const env = (from, extra = {}) => ({ v: 1, msg_id: randomUUID(),
    group_id: randomUUID(), from, to: null, channel: 'chat',
    seq: ++seq, kind: 'msg', payload: { text: 'hi' },
    reply_to: null, ts: Date.now() + seq, ack: 'sent', ...extra });
  try {
    await call('/publish', env('HAL', { payload: { text: 'channel hello' } }));
    await call('/publish', env('HAL', { channel: null, to: 'operator',
      kind: 'dm', payload: { text: 'dm to operator' } }));
    await call('/publish', env('HAL', { channel: null,
      to: 'agentpeer008@example.invalid', kind: 'dm',
      payload: { text: 'agent dm secret' } }));
    await call('/publish', env('operator', { payload: { text: 'operator own' } }));

    const h = await call('/history?agent=operator');
    assert.equal(h.status, 200);
    const texts = h.json.messages.map(m => m.payload.text);
    assert.ok(texts.includes('channel hello'));
    assert.ok(texts.includes('dm to operator'));
    assert.ok(texts.includes('operator own'));
    assert.ok(!texts.includes('agent dm secret'));

    // Non-destructive: history again + operator backlog still intact.
    const h2 = await call('/history?agent=operator');
    assert.equal(h2.json.messages.length, h.json.messages.length);
    const backlog = await call('/backlog?agent=operator');
    assert.ok(backlog.json.messages.length >= 2,
      'desktop backlog must survive phone history reads');

    // since filter + operator-only gate.
    const since = h.json.messages[0].ts;
    const h3 = await call(`/history?agent=operator&since=${since}`);
    assert.ok(h3.json.messages.every(m => m.ts > since));
    // before cursor pages backwards for "load earlier": newest
    // messages strictly older than the cursor, limit honoured.
    const newest = h.json.messages.at(-1).ts;
    const earlier = await call(
      `/history?agent=operator&before=${newest}&limit=2`);
    assert.equal(earlier.status, 200);
    assert.ok(earlier.json.messages.length <= 2);
    assert.ok(earlier.json.messages.every(m => m.ts < newest));
    assert.ok(!earlier.json.messages
      .some(m => m.payload.text === 'agent dm secret'));
    assert.equal((await call('/history?agent=HAL')).status, 403);
    assert.equal((await call('/history?agent=nobody')).status, 403);
  } finally { await relay.close?.(); }
});
