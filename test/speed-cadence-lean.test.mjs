// Roost speed cadence/ack/lean (2026-12-24, baseline
// SPEED-BASELINE-2026-12-24-1807PT.md): observe wakes waited a 4s
// quiet / 8s max coalesce (median 4.61s) and context was ~52% of
// wake bytes, ~44% of it repeating the previous wake. Now: 750ms/1s
// coalesce defaults in both clients, observe wakes carry no context,
// reply/claim-first context is {from,text} only, no address_basis
// alias, peer seen-ack bypasses the 5s cosmetic gate (429 still
// defers), long-poll re-issues immediately with no no-poll gap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const peer = readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');
const halSrc = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('cadence constants: coalesce <=1s, long-poll re-issue, urgent ack', () => {
  for (const s of [peer, halSrc]) {
    assert.match(s, /AGENT_COMMS_COALESCE_MS \?\? 750/);
    assert.match(s, /AGENT_COMMS_COALESCE_MAX_MS \?\? 1000/);
    assert.match(s, /context: leanContext/);
    assert.doesNotMatch(s, /address_basis: \(m\._addressing/);
    // Immediate long-poll re-issue, schedule-gated (no busy-loop).
    assert.match(s, /setTimeout\(\(\) => void safety\(\), 0\)/);
  }
  // Peer: WS-healthy cadence equals the long-poll wait (no 10s gap),
  // 1s tick, seen-ack urgent + 2s cap.
  assert.match(peer, /tickMs: 1000, wsDownMs: 2000, wsHealthyMs: 20000/);
  assert.match(peer, /longPollWaitMs: 20000/);
  assert.equal(peer.match(/seenTypingGate\.acquireUrgent\(\)/g).length, 2);
  // HAL: 1s tick, same 20s long-poll.
  assert.match(halSrc, /tickMs: 1000, wsDownMs: 2000, wsHealthyMs: 2000/);
  assert.match(halSrc, /longPollMs: 20000/);
});

test('HAL behavioral: observe flush <=1s lean, claim-first context lean, seen immediate', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'speed-lean-'));
  const heartbeats = [];
  const stub = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    if (req.url === '/heartbeat') heartbeats.push(b ? JSON.parse(b) : {});
    res.end('{"ok":true}');
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  const wakePath = join(dir, 'wake.jsonl');
  process.env.HOME = dir;
  process.env.HAL_INBOX = join(dir, 'inbox.jsonl');
  process.env.HAL_WAKE = wakePath;
  process.env.AGENT_COMMS_RELAY = `http://127.0.0.1:${stub.address().port}`;
  delete process.env.AGENT_COMMS_COALESCE_MS; // defaults under test
  delete process.env.AGENT_COMMS_COALESCE_MAX_MS;
  delete process.env.AGENT_COMMS_COALESCE;
  try {
    const hal = await import('../hal-listener.mjs');
    await hal.processMessages([]); // prime initialized
    const msg = (id, from, text) => ({ msg_id: id, group_id: 'g-' + id,
      from, to: null, channel: 'chat', ts: Date.now(), payload: { text } });
    const wakeLines = () => existsSync(wakePath)
      ? readFileSync(wakePath, 'utf8').trim().split('\n').filter(Boolean)
        .map(l => JSON.parse(l)) : [];

    // Observe chatter: buffered, then flushed by the 750ms quiet
    // timer (well under the old 4s; assert inside 1.5s with slack).
    const t0 = Date.now();
    const r = await hal.processMessages(
      [msg('o1', 'agentpeer008@example.invalid', 'plain chatter one')]);
    assert.equal(r.wake_buffered, 1);
    assert.equal(wakeLines().length, 0);
    while (!wakeLines().length && Date.now() - t0 < 3000) await sleep(25);
    const flushedMs = Date.now() - t0;
    assert.equal(wakeLines().length, 1);
    assert.ok(flushedMs < 1500, `observe flush ${flushedMs}ms (was ~4000ms)`);
    const obs = wakeLines()[0];
    assert.equal(obs.wake_action, 'observe');
    assert.equal(obs.do_not_reply, true);
    assert.deepEqual(obs.context, []); // lean: no duplicated history
    assert.equal('address_basis' in obs, false);
    assert.equal(obs.address_reason, 'room'); // canonical field kept

    // Claim-first (Operator room post): immediate wake, lean context
    // antecedent {from,text} only, seen ack posted in the same drain.
    heartbeats.length = 0;
    await hal.processMessages([msg('k1', 'operator', 'status please')]);
    const act = wakeLines().at(-1);
    assert.equal(act.msg_id, 'k1');
    assert.equal(act.wake_action, 'claim-first');
    assert.ok(act.context.length >= 1);
    for (const c of act.context)
      assert.deepEqual(Object.keys(c).sort(), ['from', 'text']);
    assert.equal(act.context.at(-1).text, 'plain chatter one');
    assert.equal('address_basis' in act, false);
    const seen = heartbeats.filter(h => h.seen);
    assert.equal(seen.at(-1).seen.msg_id, 'k1'); // ack, not typing
    assert.equal('typing_channel' in seen.at(-1), false);
  } finally { stub.close(); }
});

test('label honesty: every HAL/peer heartbeat sends client local', () => {
  // Operator 18:47: some still show hosted. Root: bare heartbeats omitted
  // client, relay kept sticky prev (HAL hosted, peers null).
  assert.equal(halSrc.match(/agent: ME, client: 'local'/g).length, 3);
  assert.equal(peer.match(/agent: ME, client: 'local'/g).length, 3);
  assert.doesNotMatch(halSrc, /JSON\.stringify\(\{ agent: ME \}\)/);
  assert.doesNotMatch(peer, /agent: ME, \.\.\.displayNameField\(\) \}\)/);
});
