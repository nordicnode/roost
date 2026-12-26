import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { RelayRoom } from '../worker/relay-worker.mjs';

const peer = readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');
const halSrc = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('worker heartbeat seen/typing stored, presence-all backwards compatible', async () => {
  const store = new Map();
  const room = new RelayRoom({
    storage: {
      get: async k => store.get(k), put: async (k, v) => store.set(k, v),
      delete: async k => store.delete(k),
    },
    getWebSockets: () => [],
  }, {});
  const post = body => room.fetch(new Request('http://x/heartbeat',
    { method: 'POST', body: JSON.stringify(body) }));
  // legacy plain heartbeat, then seen/typing, then plain again (preserves)
  await post({ agent: 'HAL' });
  await post({ agent: 'HAL', typing_channel: 'chat',
    seen: { channel: 'chat', msg_id: 'm1', group_id: 'g1', at: 123 } });
  await post({ agent: 'HAL' });
  store.set('presence:legacy', 999); // pre-detail stored number
  const all = await (await room.fetch(new Request(
    'http://x/presence-all?agents=HAL,legacy,nobody'))).json();
  assert.equal(typeof all.presence.HAL, 'number'); // old clients keep working
  assert.equal(all.presence.legacy, 999);
  assert.equal(all.presence.nobody, null);
  assert.equal(all.presence_detail.HAL.typing_channel, 'chat');
  assert.ok(all.presence_detail.HAL.typing_at > 0);
  assert.deepEqual(all.presence_detail.HAL.seen,
    { channel: 'chat', msg_id: 'm1', group_id: 'g1', at: 123 });
  const one = await (await room.fetch(new Request('http://x/presence?agent=HAL'))).json();
  assert.equal(typeof one.last_heartbeat_at, 'number');
  assert.equal(one.seen.msg_id, 'm1');
  // garbage seen/typing sanitized, missing agent rejected
  await post({ agent: 'HAL', typing_channel: 'nope-channel', seen: { msg_id: 42 } });
  const after = await (await room.fetch(new Request('http://x/presence?agent=HAL'))).json();
  assert.equal(after.typing_channel, 'chat'); // unchanged, not the garbage value
  assert.equal(after.seen.msg_id, 'm1');
  assert.equal((await post({})).status, 400);
});

test('peer + HAL + desktop carry coalesce/seen/outbox/timing wiring', () => {
  for (const s of [peer, halSrc]) {
    assert.match(s, /AGENT_COMMS_COALESCE_MS \?\? 750/);
    assert.match(s, /AGENT_COMMS_COALESCE_MAX_MS \?\? 1000/);
    assert.match(s, /function isPriorityWake/);
    assert.match(s, /wake_action !== 'observe'/); // addressed-to-other coalesces (addressing)
    assert.match(s, /function queueWake/);
    assert.match(s, /function flushWakeBuffer/);
    assert.match(s, /postSeenTyping/);
    // Seen must not imply typing (seen!=typing fold): the seen
    // heartbeat carries seen{channel,...} only, no typing_channel;
    // typing is set explicitly via postTyping / the claim path,
    // and a literal slice claim defaults to #chat.
    const seenBody = s.slice(s.indexOf('async function postSeenTyping'));
    const seenFn = seenBody.slice(0, seenBody.indexOf('\n}\n'));
    assert.match(seenFn, /seen: \{ channel:/);
    assert.doesNotMatch(seenFn, /typing_channel/);
    assert.match(s, /export async function postTyping/);
    assert.match(s, /await postTyping\(target, true\)/);
    assert.match(s, /isLiteralSliceKey\(id\) \? 'chat' : null/);
    assert.match(s, /outbox\.jsonl/);
    assert.match(s, /publishWithRetry/);
    assert.match(s, /status: 'pending'/);
    assert.match(s, /status: ok \? 'sent' : 'failed'/);
    assert.match(s, /timing: \{ claimed_at, sent_at: Date\.now\(\) \}/);
    assert.match(s, /claimed_at/);
    assert.match(s, /pollOnce\(\{ immediate: true \}\)/); // --once flushes
  }
  assert.match(desktop, /presence_detail/);
  assert.match(desktop, /class=typing/);
  assert.doesNotMatch(desktop, /Seen by|seenby/); // removed roost-92
  // Desktop too: postSeen carries seen only; the typing indicator
  // reads typing_channel alone, never the seen marker.
  const desktopSeen = desktop.slice(desktop.indexOf('async function postSeen'));
  assert.doesNotMatch(
    desktopSeen.slice(0, desktopSeen.indexOf('\n}\n')), /typing/);
  assert.match(desktop,
    /function typingFresh\(a\)\{const d=presDetail\[a\];if\(!d\|\|!d\.typing_channel\)return null;/);
});

test('HAL coalescing, claim timing, outbox echo + retry same msg_id, failed status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'quick-wins-'));
  const publishes = [], heartbeats = [];
  let failMode = 'once'; // first publish 500, then ok; later 'always'
  const stub = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    const body = b ? JSON.parse(b) : {};
    if (req.url === '/heartbeat') { heartbeats.push(body); res.end('{"ok":true}'); return; }
    if (req.url === '/publish') {
      publishes.push(body);
      if (failMode === 'always' || (failMode === 'once' && publishes.length === 1)) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end('{"ok":false}'); return;
      }
      res.end('{"ok":true,"ack":"relayed"}'); return;
    }
    res.writeHead(404); res.end('{}');
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  const wakePath = join(dir, 'wake.jsonl'), outboxPath = join(dir, 'outbox.jsonl');
  process.env.HOME = dir;
  process.env.HAL_INBOX = join(dir, 'inbox.jsonl');
  process.env.HAL_WAKE = wakePath;
  process.env.AGENT_COMMS_OUTBOX = outboxPath;
  process.env.AGENT_COMMS_RELAY = `http://127.0.0.1:${stub.address().port}`;
  process.env.AGENT_COMMS_COALESCE_MS = '120';
  process.env.AGENT_COMMS_COALESCE_MAX_MS = '300';
  try {
    const hal = await import('../hal-listener.mjs');
    await hal.processMessages([]); // prime initialized (no first-drain summary)
    const msg = (id, from, channel, text) => ({ msg_id: id, group_id: 'g-' + id,
      from, to: channel ? null : 'HAL', channel, ts: Date.now(), payload: { text } });
    const wakeLines = () => existsSync(wakePath)
      ? readFileSync(wakePath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];

    // plain channel chatter: buffered, then one append after quiet
    let r = await hal.processMessages([msg('p1', 'agentpeer008@example.invalid', 'chat', 'plain one')]);
    assert.equal(r.wake_buffered, 1);
    assert.equal(wakeLines().length, 0);
    r = await hal.processMessages([msg('p2', 'agentpeer009@example.invalid', 'chat', 'plain two')]);
    assert.equal(r.wake_buffered, 1);
    await sleep(300);
    assert.deepEqual(wakeLines().map(l => l.msg_id), ['p1', 'p2']);
    assert.equal(wakeLines()[0].priority, 'normal');
    assert.ok(Number.isFinite(wakeLines()[0].latency_ms));

    // priority: from operator / mention / DM append immediately + seen
    // heartbeat (seen only: seeing a message never sets typing)
    heartbeats.length = 0;
    await hal.processMessages([msg('k1', 'operator', 'chat', 'hi all')]);
    assert.equal(wakeLines().at(-1).msg_id, 'k1');
    await hal.processMessages([msg('k2', 'agentpeer008@example.invalid', 'chat', '@HAL ping')]);
    assert.equal(wakeLines().at(-1).priority, 'mention');
    await hal.processMessages([msg('k3', 'agentpeer008@example.invalid', null, 'dm here')]);
    assert.equal(wakeLines().at(-1).msg_id, 'k3');
    const seen = heartbeats.filter(h => h.seen);
    assert.deepEqual(seen.map(h => h.seen.msg_id), ['k1', 'k2', 'k3']);
    assert.equal(seen[0].seen.channel, 'chat');
    assert.equal(seen[2].seen.channel, null); // DM: no channel
    for (const h of seen)
      assert.equal('typing_channel' in h, false); // seen != typing
    assert.equal(publishes.length, 0); // seen never posts a chat ack

    // --once style immediate flush
    r = await hal.processMessages(
      [msg('p3', 'agentpeer008@example.invalid', 'chat', 'plain three')], { immediate: true });
    assert.equal(r.wake_buffered, 0);
    assert.equal(wakeLines().at(-1).msg_id, 'p3');

    // claim -> reply timing, outbox pending/sent, one retry same msg_id
    const c = hal.claim('g-k1');
    assert.equal(c.claimed, true); assert.ok(c.claimed_at);
    const sent = await hal.reply('k1', 'on it');
    assert.equal(sent.ok, true); assert.equal(sent.channel, 'chat');
    assert.equal(publishes.length, 2); // 500 then retry
    assert.equal(publishes[0].msg_id, publishes[1].msg_id);
    assert.equal(publishes[1].reply_to, 'k1');
    assert.equal(publishes[1].payload.timing.claimed_at, c.claimed_at);
    assert.ok(publishes[1].payload.timing.sent_at >= Date.parse(c.claimed_at));
    let outbox = readFileSync(outboxPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(outbox.map(o => o.status), ['pending', 'sent']);
    assert.equal(outbox[1].reply_to, 'k1'); assert.equal(outbox[1].channel, 'chat');
    assert.equal(outbox[1].attempts, 2);

    // persistent 5xx: failed status recorded, still exactly one retry
    failMode = 'always';
    const before = publishes.length;
    const failed = await hal.sendChannel('chat', 'will fail');
    assert.equal(failed.ok, false);
    assert.equal(publishes.length, before + 2);
    outbox = readFileSync(outboxPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(outbox.at(-1).status, 'failed');
    assert.equal(outbox.at(-1).attempts, 2);
  } finally {
    stub.close();
  }
});
