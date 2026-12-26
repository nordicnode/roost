// Attachment fanout (Lark 2026-12-25): HAL's assignment named a
// brief file in text with no attachment and no shared-put, so Lark's
// wake envelope had no file and shared-get 404'd. Root fixes pinned
// here: (1) relay stamps file metadata top-level on every fanout
// shape (backlog full/lean, context, parent) so polling/socket/
// own-client seats see it without keying on kind (publish rewrites
// kind file->channel) or digging payload; (2) wake/lean-wake lines
// carry file metadata even for observe wakes and context entries;
// (3) sender guard refuses text presenting a bare brief filename
// with nothing attached/shared.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';
import { leanWakeLine } from '../src/warm-responder.mjs';
process.env.AGENT_ID ||= 'HAL';
const peer = await import('../peer/agent-peer.mjs');
const hal = await import('../hal-listener.mjs');

const TOKEN = 'test-token-0123456789abcdef';
const LARK = 'gjlg@example.invalid';
const tmpDirs = [];
after(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

async function start() {
  const dataDir = mkdtempSync(join(tmpdir(), 'attach-fanout-'));
  tmpDirs.push(dataDir);
  const relay = createRelay({ ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {} });
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, body) => {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${TOKEN}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  return { relay, call };
}

test('file fanout: backlog full/lean, context and parent all carry file metadata', async () => {
  const { relay, call } = await start();
  try {
    const content = Buffer.from('# brief\nhello lark\n');
    const file = { name: 'BRIEF.md', mime: 'text/markdown',
      sha256: createHash('sha256').update(content).digest('hex'),
      size: content.length, data: content.toString('base64') };
    const msg = { v: 1, msg_id: randomUUID(), group_id: randomUUID(),
      from: 'HAL', to: null, channel: 'roost-dev', seq: 1, kind: 'file',
      payload: { text: '@everyone brief BRIEF.md attached', file },
      mentions: [], mention_everyone: true, reply_to: null,
      ts: Date.now(), ack: 'sent' };
    assert.equal((await call('/publish', msg)).status, 200);

    for (const q of ['', '&lean=1']) {
      const r = await call(`/backlog?agent=${encodeURIComponent(LARK)}${q}`);
      const m = r.json.messages.find(x => x.msg_id === msg.msg_id);
      assert.ok(m, `backlog${q} has the file message`);
      assert.equal(m.payload.file.data, file.data, 'inline bytes kept');
      assert.equal(m.has_file, true, `backlog${q} top-level has_file`);
      assert.equal(m.file.name, 'BRIEF.md');
      assert.equal(m.file.sha256, file.sha256);
      assert.equal(m.file.data, undefined, 'top-level meta has no bytes');
    }

    // A reply's context + parent must show the attachment too: a seat
    // that only sees the reply thread still knows a file exists.
    const reply = { v: 1, msg_id: randomUUID(), group_id: randomUUID(),
      from: LARK, to: null, channel: 'roost-dev', seq: 1, kind: 'channel',
      payload: { text: '@HAL checking the brief' },
      reply_to: msg.msg_id, ts: Date.now() + 1, ack: 'sent' };
    assert.equal((await call('/publish', reply)).status, 200);
    const hb = await call('/backlog?agent=HAL&ack=0');
    const rm = hb.json.messages.find(x => x.msg_id === reply.msg_id);
    assert.equal(rm.parent?.file?.name, 'BRIEF.md', 'parent carries file');
    assert.equal(rm.parent?.has_file, true);
    const ctx = (rm.context || []).find(c => c.msg_id === msg.msg_id);
    assert.equal(ctx?.file?.name, 'BRIEF.md', 'context carries file');
    assert.equal(ctx?.file?.data, undefined);
  } finally { await relay.close(); }
});

test('wake shapes: observe lean wake and context keep file metadata', () => {
  const file = { name: 'BRIEF.md', mime: 'text/markdown',
    sha256: 'a'.repeat(64), size: 19, saved: true, path: '/tmp/BRIEF.md' };
  for (const mod of [{ leanWakeLine }, peer, hal]) {
    const obs = mod.leanWakeLine({ msg_id: 'm1', channel: 'roost-dev',
      from: 'HAL', text: 'brief attached', wake_action: 'observe',
      file, file_path: file.path });
    assert.equal(obs.file?.name, 'BRIEF.md', 'observe wake keeps file');
    assert.equal(obs.has_file, true);
    const lean = mod.leanWakeLine({ msg_id: 'm2', channel: 'roost-dev',
      from: 'HAL', text: 'reply', wake_action: 'reply', claim_free: true,
      context: [{ from: 'HAL', text: 'brief BRIEF.md attached', file }] });
    assert.equal(lean.context[0].file?.name, 'BRIEF.md',
      'lean context keeps file');
  }
  // Wake file fallback: payload metadata surfaces even when the
  // inline save never ran / failed (no _file).
  for (const mod of [peer, hal]) {
    const meta = mod.fileMetaOfMessage({ payload: { file: { ...file,
      data: 'aGVsbG8=' } } });
    assert.equal(meta.name, 'BRIEF.md');
    assert.equal(meta.data, undefined, 'wake meta never carries bytes');
    assert.equal(mod.fileMetaOfMessage({ payload: { text: 'hi' } }), null);
  }
});

test('sender guard: bare brief filename with nothing attached is refused', () => {
  for (const mod of [peer, hal]) {
    assert.equal(mod.unattachedBriefViolation(
      '@everyone lanes assigned. Full brief FORGE-ASSIGNMENTS-2026-12-25.md — report here'),
      'FORGE-ASSIGNMENTS-2026-12-25.md');
    assert.equal(mod.unattachedBriefViolation(
      'brief at roost-dev/FORGE-ASSIGNMENTS-2026-12-25.md, shared-get it'),
      null, 'shared path named is fine');
    assert.equal(mod.unattachedBriefViolation(
      'the AGENTS.md charter says claim first'), null,
      'ordinary filename mention is fine');
    assert.equal(mod.unattachedBriefViolation('no files here'), null);
  }
});
