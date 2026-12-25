// Claim-check files on the PC relay: local content-addressed storage,
// no Cloudflare Worker / R2 dependence on the PC path. file_key is the
// canonical name; r2_key remains only as a legacy alias in both
// directions. (The worker itself is not deleted — it is simply no
// longer part of this path, and nothing here asserts its R2 binding.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';

const TOKEN = 'test-token-0123456789abcdef';
const MAX_FILE_BYTES = 50 * 1024 * 1024;

async function start() {
  const dataDir = mkdtempSync(join(tmpdir(), 'pc-files-'));
  const cfg = {
    ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN, AGENT_COMMS_QUIET: '1' }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {},
  };
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, { method = 'GET', body, raw, token = TOKEN } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, headers: res.headers };
  };
  return { relay, base, call, dataDir };
}

test('PC local claim-check: >3MiB roundtrip, file_key + legacy r2_key alias', async () => {
  const { relay, call, base, dataDir } = await start();
  try {
    const health = await call('/health', { token: null });
    assert.equal(health.json.files, true);
    assert.equal(health.json.r2_files, false);
    assert.equal(health.json.storage, 'local');

    const data = Buffer.alloc(3.5 * 1024 * 1024, 7); // >3MiB
    const sha = createHash('sha256').update(data).digest('hex');
    const q = new URLSearchParams({ agent: 'HAL', name: 'shot.png',
      mime: 'image/png', sha256: sha, size: String(data.length) });
    const up = await call(`/file?${q}`, { method: 'POST', raw: data });
    assert.equal(up.status, 200, up.text);
    assert.equal(up.json.file_key, `files/${sha}/shot.png`);
    assert.equal(up.json.r2_key, up.json.file_key); // legacy alias emitted
    assert.equal(up.json.storage, 'local');
    // Bytes live on the PC disk, content-addressed — no bucket involved.
    const onDisk = join(dataDir, 'files', sha, 'shot.png');
    assert.ok(existsSync(onDisk));
    assert.equal(createHash('sha256').update(readFileSync(onDisk)).digest('hex'),
      sha);
    // Dedupe + download by canonical and legacy parameter names.
    const again = await call(`/file?${q}`, { method: 'POST', raw: data });
    assert.equal(again.json.deduped, true);
    assert.equal(again.json.file_key, up.json.file_key);
    for (const param of ['file_key', 'r2_key', 'key']) {
      const dl = await fetch(`${base}/file?agent=operator&${param}=${
        encodeURIComponent(up.json.file_key)}`,
        { headers: { authorization: `Bearer ${TOKEN}` } });
      assert.equal(dl.status, 200, param);
      assert.equal(createHash('sha256')
        .update(Buffer.from(await dl.arrayBuffer())).digest('hex'), sha);
    }
    // Envelope with only file_key validates; backlog carries both names.
    const env = { v: 1, msg_id: randomUUID(), group_id: randomUUID(),
      from: 'HAL', to: null, channel: 'chat', seq: 1, kind: 'file',
      payload: { text: 'big', file: { claim_check: true,
        file_key: up.json.file_key, sha256: sha, size: data.length,
        mime: 'image/png', name: 'shot.png' } },
      reply_to: null, ts: Date.now(), ack: 'sent' };
    assert.equal((await call('/publish', { method: 'POST', body: env }))
      .json.ok, true);
    const backlog = await call('/backlog?agent=operator');
    const msg = backlog.json.messages.find(m => m.msg_id === env.msg_id);
    assert.equal(msg.payload.file.file_key, up.json.file_key);
    assert.equal(msg.payload.file.r2_key, up.json.file_key);
    // Legacy r2_key-only envelope still validates.
    const legacy = { ...env, msg_id: randomUUID(), seq: 2,
      payload: { text: 'legacy', file: { claim_check: true,
        r2_key: up.json.file_key, sha256: sha, size: data.length,
        mime: 'image/png', name: 'shot.png' } } };
    assert.equal((await call('/publish', { method: 'POST', body: legacy }))
      .json.ok, true);
  } finally { await relay.close(); }
});

test('PC claim-check guards: oversize declared, bad sha/mime/key, auth', async () => {
  const { relay, call } = await start();
  try {
    const sha = 'b'.repeat(64);
    const over = new URLSearchParams({ agent: 'HAL', name: 'x.png',
      mime: 'image/png', sha256: sha, size: String(MAX_FILE_BYTES + 1) });
    const overRes = await call(`/file?${over}`,
      { method: 'POST', raw: Buffer.from('abc') });
    assert.equal(overRes.status, 400);
    assert.match(overRes.json.error, /cap/);
    const badSha = new URLSearchParams({ agent: 'HAL', name: 'x.png',
      mime: 'image/png', sha256: '0'.repeat(64), size: '3' });
    assert.equal((await call(`/file?${badSha}`,
      { method: 'POST', raw: Buffer.from('abc') })).status, 400);
    const badMime = new URLSearchParams({ agent: 'HAL', name: 'x.svg',
      mime: 'image/svg+xml', sha256: sha, size: '3' });
    assert.equal((await call(`/file?${badMime}`,
      { method: 'POST', raw: Buffer.from('abc') })).status, 400);
    assert.equal((await call('/file?agent=operator&file_key='
      + encodeURIComponent('files/../state.json'))).status, 400);
    assert.equal((await call(`/file?agent=operator&file_key=files/${sha}/x.png`,
      { token: null })).status, 401);
    assert.equal((await call(
      `/file?agent=agent24@example.invalid&file_key=files/${sha}/x.png`))
      .status, 403);
  } finally { await relay.close(); }
});

test('PC path has no worker/R2 dependence; desktop uses file_key naming', () => {
  const relay = readFileSync(
    new URL('../pc-relay/relay.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(relay, /env\.FILES|r2_buckets|R2Bucket/);
  assert.match(relay, /file_key/);
  assert.match(relay, /r2_files: false/);
  assert.match(relay, /storage: 'local'/);
  const desktop = readFileSync(
    new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  assert.match(desktop, /body\.file_key \|\| body\.r2_key/);
  assert.match(desktop, /MAX_CLAIM_CHECK_FILE_BYTES/);
  assert.doesNotMatch(desktop, /R2 (upload|download) (failed|error)/);
  // Worker still exists (not deleted); it is just off the PC path.
  assert.ok(existsSync(new URL('../worker/relay-worker.mjs', import.meta.url)));
});
