// HAL ack fold (2026-12-24): hal-listener was the last legacy-drain
// client — GET /backlog?agent=HAL (no ack=1) deleted on read, and the
// WS connect push drained too. Now every read is ack=1 (relay deletes
// nothing), processMessages durably appends inbox/wake + saves the
// seen-set first, and only then POST /backlog/ack deletes exactly the
// returned ids. Ack failure is non-fatal: ids redeliver next poll and
// the seen-set dedupes (no loss, no double wake). Stub relay only,
// implementing the real ack semantics (pc-relay/relay.mjs): ack=1 read
// non-destructive, per-id ack delete, legacy read would drain.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, existsSync,
  mkdirSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const halSrc = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
const dir = mkdtempSync(join(tmpdir(), 'hal-ack-fold-'));
const inboxPath = join(dir, 'hal-inbox.jsonl');
const wakePath = join(dir, 'hal-wake.jsonl');
const lines = p => existsSync(p)
  ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean)
    .map(l => JSON.parse(l)) : [];

// Stub relay with a real per-agent backlog queue.
let queue = [], ackMode = 'ok', backlogMode = 'ok';
const requests = [];
const stub = http.createServer(async (req, res) => {
  let b = ''; for await (const c of req) b += c;
  const body = b ? JSON.parse(b) : {};
  const url = new URL(req.url, 'http://stub');
  const rec = { method: req.method, path: url.pathname,
    query: Object.fromEntries(url.searchParams), body };
  requests.push(rec);
  const json = (status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(obj));
  };
  if (url.pathname === '/backlog' && req.method === 'GET') {
    if (backlogMode === 'fail') return json(500, { ok: false });
    if (backlogMode === 'malformed') return json(200, { ok: true });
    if (url.searchParams.get('ack') !== '1') {
      rec.legacyDrain = true; // real relay would delete here
      const drained = queue; queue = [];
      return json(200, { ok: true, messages: drained });
    }
    return json(200, { ok: true, messages: [...queue] }); // deletes nothing
  }
  if (url.pathname === '/backlog/ack' && req.method === 'POST') {
    // Durable-before-ack proof: snapshot which ids are already in the
    // inbox file at the moment the ack POST arrives.
    rec.inboxIdsAtAck = lines(inboxPath).map(l => l.msg_id);
    if (ackMode === 'fail') return json(500, { ok: false });
    if (ackMode === 'hangup') return req.socket.destroy();
    const before = queue.length;
    queue = queue.filter(m => !body.ids.includes(m.msg_id));
    return json(200, { ok: true, acked: before - queue.length,
      pending: queue.length });
  }
  return json(200, { ok: true }); // heartbeat / claim / etc.
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
process.env.HOME = dir;
process.env.AGENT_COMMS_CFG = join(dir, 'cfg');
process.env.HAL_INBOX = inboxPath;
process.env.HAL_WAKE = wakePath;
process.env.AGENT_COMMS_OUTBOX = join(dir, 'outbox.jsonl');
process.env.AGENT_COMMS_INBOX_FILES = join(dir, 'inbox-files');
process.env.AGENT_COMMS_RELAY = `http://127.0.0.1:${stub.address().port}`;
delete process.env.AGENT_COMMS_RELAY_TOKEN;
delete process.env.AGENT_COMMS_PROCESSED_WAKE;

const hal = await import('../hal-listener.mjs');
const msg = (id, from, text, extra = {}) => ({ msg_id: id,
  group_id: 'g-' + id, from, to: null, channel: 'chat',
  ts: Date.now(), payload: { text }, ...extra });
const ackPosts = () => requests.filter(r => r.path === '/backlog/ack');
const backlogGets = () => requests.filter(r => r.path === '/backlog');

test('source: ack=1 on poll + WS, ack POST after processMessages', () => {
  assert.match(halSrc, /`\/backlog\?agent=\$\{ME\}&ack=1/);
  assert.doesNotMatch(halSrc, /`\/backlog\?agent=\$\{ME\}\$\{/);
  const poll = halSrc.slice(halSrc.indexOf('export async function pollOnce'));
  assert.ok(poll.indexOf('await processMessages(r.messages, opts)')
    < poll.indexOf('await ackBacklog(r.messages.map'),
    'poll acks only after durable process');
  const ws = halSrc.slice(halSrc.indexOf("addEventListener('message'"));
  assert.ok(ws.indexOf('await processMessages([m])')
    < ws.indexOf('await ackBacklog([m.msg_id])'),
    'WS acks only after durable process');
  // WS connect push legacy-drains without ack=1 (relay.mjs wsAck).
  assert.equal(hal.relayWsUrl('http://127.0.0.1:8765', 'HAL'),
    'ws://127.0.0.1:8765/ws?agent=HAL&ack=1');
  const withToken = new URL(hal.relayWsUrl('https://pc.example.ts.net/', 'HAL', 's e c'));
  assert.equal(withToken.searchParams.get('ack'), '1');
  assert.equal(withToken.searchParams.get('agent'), 'HAL');
});

test('poll: ack=1 read, exact ids acked after inbox append, queue cleared', async () => {
  queue = []; requests.length = 0;
  const empty = await hal.pollOnce({ heartbeat: false, immediate: true });
  assert.equal(empty.backlog_ack.skipped, true);
  assert.equal(ackPosts().length, 0, 'empty backlog sends no ack POST');

  // Duplicate copy, own message, and a missing-id row ride along:
  // ack exactly the returned ids, deduped; missing id never acked.
  queue = [
    msg('a1', 'operator', '@HAL status please'),
    msg('a2', 'agentpeer008@example.invalid', 'plain chatter a2'),
    msg('a1', 'operator', '@HAL status please'),
    msg('a3', 'HAL', 'own echo'),
    { from: 'operator', channel: 'chat', ts: Date.now(),
      payload: { text: 'no id row' } },
  ];
  requests.length = 0;
  const out = await hal.pollOnce({ heartbeat: false, immediate: true, waitMs: 20000 });
  const get = backlogGets().at(-1);
  assert.deepEqual(get.query, { agent: 'HAL', ack: '1', wait: '20000' });
  assert.equal(get.legacyDrain, undefined);
  assert.equal(ackPosts().length, 1);
  assert.deepEqual(ackPosts()[0].body, { agent: 'HAL', ids: ['a1', 'a2', 'a3'] });
  assert.deepEqual(out.backlog_ack, { ok: true, ids: ['a1', 'a2', 'a3'], status: 200 });
  // Inbox appends for fresh ids landed BEFORE the ack POST arrived.
  assert.ok(ackPosts()[0].inboxIdsAtAck.includes('a1'));
  assert.ok(ackPosts()[0].inboxIdsAtAck.includes('a2'));
  assert.equal(queue.length, 1, 'only the missing-id row stays unacked');
  assert.equal(queue[0].msg_id, undefined);
  queue = [];
});

test('ack failure (500 + hangup): no throw, redelivery dedupes, then acks', async () => {
  queue = [msg('b1', 'operator', '@HAL b1 please')];
  for (const mode of ['fail', 'hangup']) {
    ackMode = mode; requests.length = 0;
    const out = await hal.pollOnce({ heartbeat: false, immediate: true });
    assert.equal(out.backlog_ack.ok, false, `${mode}: ack failure reported, not thrown`);
    assert.deepEqual(out.backlog_ack.ids, ['b1']);
    assert.equal(queue.length, 1, `${mode}: id stays in relay backlog`);
    assert.equal(backlogGets().at(-1).query.ack, '1');
  }
  // Third poll redelivers b1; seen-set absorbs it (no second wake /
  // inbox line), and the now-healthy ack clears the queue.
  ackMode = 'ok'; requests.length = 0;
  const out = await hal.pollOnce({ heartbeat: false, immediate: true });
  assert.equal(out.fresh.length, 0);
  assert.ok(out.duplicates >= 1, 'redelivery deduped by seen-set');
  assert.deepEqual(ackPosts().at(-1).body, { agent: 'HAL', ids: ['b1'] });
  assert.equal(queue.length, 0);
  assert.equal(lines(wakePath).filter(l => l.msg_id === 'b1').length, 1);
  assert.equal(lines(inboxPath).filter(l => l.msg_id === 'b1').length, 1);
});

test('backlog read failure / malformed: rejects, acks nothing, queue intact', async () => {
  queue = [msg('c0', 'operator', '@HAL c0')];
  for (const mode of ['fail', 'malformed']) {
    backlogMode = mode; requests.length = 0;
    await assert.rejects(
      hal.pollOnce({ heartbeat: false, immediate: true }),
      mode === 'fail' ? /backlog HTTP 500/ : /malformed/);
    assert.equal(ackPosts().length, 0, `${mode}: no ack POST`);
    assert.equal(queue.length, 1);
  }
  backlogMode = 'ok'; queue = [];
});

test('process throw: nothing acked, batch stays for redelivery', async () => {
  queue = [msg('c1', 'agentpeer008@example.invalid', 'plain chatter c1')];
  requests.length = 0;
  const saved = readFileSync(inboxPath, 'utf8');
  renameSync(inboxPath, inboxPath + '.bak');
  mkdirSync(inboxPath); // appendFileSync(INBOX) now throws EISDIR
  try {
    await assert.rejects(hal.pollOnce({ heartbeat: false, immediate: true }));
    assert.equal(ackPosts().length, 0, 'no ack when durable process throws');
    assert.equal(queue.length, 1, 'batch remains in relay backlog');
  } finally {
    rmSync(inboxPath, { recursive: true, force: true });
    writeFileSync(inboxPath, saved);
    rmSync(inboxPath + '.bak', { force: true });
  }
  queue = [];
  stub.close();
});
