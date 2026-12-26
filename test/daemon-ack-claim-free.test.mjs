// Roost realtime splice (2026-12-24, HAL-side): daemon ack-in-daemon
// (Muse fixture) + claim_free (Wren fixture) + charter digest (Muse
// fixture), spliced into hal-listener.mjs. Seen ack is queued when a
// fresh priority message is annotated and flushed on a 0ms timer /
// before the wake append — no longer held behind the whole batch
// (file downloads, open-ask arbitration). Directed wakes carry
// claim_free:true + charter_v/digest; observe carries neither digest
// nor claim. Seen on receipt; typing for claim_free addressed wakes from anyone
// (Operator war room 2026-12-25; peer->HAL 2026-12-26), never receipt alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';

const halSrc = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('source: ack queued in-loop, flushed before wake, typing claim-free anyone', () => {
  const loop = halSrc.indexOf('queueDaemonAck(m)');
  const flush = halSrc.indexOf('flushDaemonAck(); // ack initiated');
  const queue = halSrc.indexOf('for (const m of wake) if (queueWake');
  assert.ok(loop > 0 && flush > loop && queue > flush,
    'ack queued in batch loop, flushed before queueWake appends');
  assert.doesNotMatch(halSrc, /seenTargets|seenPosts/);
  const ackFn = halSrc.slice(halSrc.indexOf('function flushDaemonAck'));
  const ackBody = ackFn.slice(0, ackFn.indexOf('\n}\n'));
  assert.doesNotMatch(ackBody, /m\.from !== 'operator'/);
  assert.match(ackBody, /postTyping\(ch, true, 'typing'\)/);
  assert.match(halSrc, /claim_free: typeof m\.claim_free === 'boolean'/);
});

test('behavioral: ack beats slow arbitration + wake; claim_free/digest stamps', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daemon-ack-'));
  const heartbeats = [];
  const stub = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    const body = b ? JSON.parse(b) : {};
    if (req.url === '/heartbeat') heartbeats.push({ at: Date.now(), body });
    if (req.url === '/claim') { // slow open-ask arbitration
      await sleep(400);
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ ok: true, claimed: true,
        claim: { key: body.claim_key, channel: body.channel } }));
    }
    res.setHeader('content-type', 'application/json');
    res.end('{"ok":true}');
  });
  await new Promise(r => stub.listen(0, '127.0.0.1', r));
  const wakePath = join(dir, 'wake.jsonl');
  process.env.HOME = dir;
  process.env.HAL_INBOX = join(dir, 'inbox.jsonl');
  process.env.HAL_WAKE = wakePath;
  process.env.AGENT_COMMS_RELAY = `http://127.0.0.1:${stub.address().port}`;
  const wakeLines = () => existsSync(wakePath)
    ? readFileSync(wakePath, 'utf8').trim().split('\n').filter(Boolean)
      .map(l => JSON.parse(l)) : [];
  try {
    const hal = await import('../hal-listener.mjs');
    assert.equal(hal.claimFreeFor({ wake_action: 'reply' }), true);
    assert.equal(hal.claimFreeFor({ wake_action: 'claim-first' }), false);
    assert.equal(hal.claimFreeFor({ wake_action: 'observe' }), false);
    assert.ok(hal.CHARTER_DIGEST.length < 400);
    await hal.processMessages([]); // prime initialized (not first drain)
    const msg = (id, from, text, extra = {}) => ({ msg_id: id,
      group_id: 'g-' + id, from, to: null, channel: 'chat',
      ts: Date.now(), payload: { text }, ...extra });

    // Directed @HAL + slow open-ask in ONE batch: ack for the directed
    // message must land while arbitration is still pending and before
    // any wake line is appended (old code acked after the whole loop).
    const t0 = Date.now();
    const pending = hal.processMessages([
      msg('d1', 'operator', '@HAL status please'),
      msg('oa1', 'agentpeer008@example.invalid',
        'open ask: slice-speed-example-nord or slice-speed-other-nord'),
    ]);
    await sleep(120);
    const early = heartbeats.filter(h => h.body.seen);
    assert.equal(early.length, 1, 'one coalesced ack heartbeat');
    assert.ok(early[0].at - t0 < 300, `ack at ${early[0].at - t0}ms, arbitration still pending`);
    assert.deepEqual(early[0].body.seen_list.map(x => x.msg_id), ['d1', 'oa1']); // seen-truth roost-54: every fresh drain is seen
    assert.equal('typing_channel' in early[0].body, false);
    assert.equal(wakeLines().length, 0, 'ack initiated before wake append');
    await pending;
    const d1 = wakeLines().find(l => l.msg_id === 'd1');
    assert.equal(d1.wake_action, 'reply');
    assert.equal(d1.claim_free, true);
    assert.equal(d1.charter_digest, hal.CHARTER_DIGEST);
    const charter = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
    assert.equal(d1.charter_v,
      createHash('sha256').update(charter).digest('hex').slice(0, 8));

    // Claim-first (Operator room post): not claim-free, digest present.
    heartbeats.length = 0;
    await hal.processMessages([msg('k1', 'operator', 'anyone around?')]);
    const k1 = wakeLines().at(-1);
    assert.equal(k1.wake_action, 'claim-first');
    assert.equal(k1.claim_free, false);
    assert.equal(k1.charter_digest, hal.CHARTER_DIGEST);
    assert.equal(heartbeats.filter(h => h.body.seen).length, 1);

    // Observe chatter: no ack, no digest, claim_free false.
    heartbeats.length = 0;
    await hal.processMessages(
      [msg('o1', 'agentpeer008@example.invalid', 'plain chatter')],
      { immediate: true });
    const o1 = wakeLines().at(-1);
    assert.equal(o1.wake_action, 'observe');
    assert.equal(o1.claim_free, false);
    assert.equal('charter_digest' in o1, false);
    assert.equal('charter_v' in o1, false);
    assert.equal(heartbeats.filter(h => h.body.seen).length, 0);

    // Burst of 3 directed: still ONE ack heartbeat, seen_list of 3.
    heartbeats.length = 0;
    await hal.processMessages([
      msg('b1', 'operator', '@HAL one'), msg('b2', 'operator', '@HAL two'),
      msg('b3', 'operator', '@HAL three')]);
    const burst = heartbeats.filter(h => h.body.seen);
    assert.equal(burst.length, 1);
    assert.deepEqual(burst[0].body.seen_list.map(x => x.msg_id),
      ['b1', 'b2', 'b3']);

    // Stale priority backlog: silent summary, NO seen ack (seen-now
    // for an old message would be a lie; old code acked stale too).
    heartbeats.length = 0;
    const r = await hal.processMessages([msg('s1', 'operator', '@HAL old one',
      { ts: Date.now() - 60 * 60_000 })]);
    assert.equal(r.stale, 1);
    assert.equal(heartbeats.filter(h => h.body.seen).length, 0);
  } finally { stub.close(); }
});
