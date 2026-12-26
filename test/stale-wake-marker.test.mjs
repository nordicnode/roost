// Stale-wake handled-up-to marker (ISSUES.md queued #12): a wake fired
// for an old line while the inbox had already advanced, so the wake
// itself must carry enough position to self-drop. Every wake line
// gets wake_seq (own position), msg_inbox_seq, and handled_up_to
// {inbox_seq, msg_id, ts} stamped at append time; counters seed from
// existing inbox/wake line counts and persist in listener state, so
// they stay monotonic across restart even if state rolls back.
// Local stub only: no real relay is contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';

const dir = mkdtempSync(join(tmpdir(), 'stale-wake-'));
const cfgDir = join(dir, 'cfg');
const inboxPath = join(dir, 'inbox.jsonl');
const wakePath = join(dir, 'wake.jsonl');
// Legacy pre-marker files: 2 inbox lines, 3 wake lines, no state.
// First new inbox_seq/wake_seq must continue the line numbering.
writeFileSync(inboxPath, [
  JSON.stringify({ received_at: '2026-12-24T00:00:00.000Z', msg_id: 'legacy-inbox-1', from: 'agentpeer008@example.invalid', ts: 1000, payload: { text: 'old one' } }),
  JSON.stringify({ received_at: '2026-12-24T00:01:00.000Z', msg_id: 'legacy-inbox-2', from: 'agentpeer009@example.invalid', ts: 2000, payload: { text: 'old two' } }),
].join('\n') + '\n');
writeFileSync(wakePath, [1, 2, 3].map(i => JSON.stringify({
  received_at: '2026-12-24T00:00:00.000Z', from: 'agentpeer008@example.invalid',
  msg_id: `legacy-wake-${i}`, text: `legacy ${i}`, ts: i * 1000,
})).join('\n') + '\n');

const publishes = [], heartbeats = [];
const stub = http.createServer(async (req, res) => {
  let b = ''; for await (const c of req) b += c;
  if (req.url === '/heartbeat') heartbeats.push(b ? JSON.parse(b) : {});
  else if (req.url === '/publish') publishes.push(b ? JSON.parse(b) : {});
  res.end('{"ok":true}');
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));

process.env.HOME = dir;
process.env.AGENT_COMMS_CFG = cfgDir;
process.env.HAL_INBOX = inboxPath;
process.env.HAL_WAKE = wakePath;
process.env.AGENT_COMMS_OUTBOX = join(dir, 'outbox.jsonl');
process.env.AGENT_COMMS_INBOX_FILES = join(dir, 'inbox-files');
process.env.AGENT_COMMS_RELAY = `http://127.0.0.1:${stub.address().port}`;
process.env.AGENT_COMMS_COALESCE_MS = '60000'; // flush manually, deterministic
process.env.AGENT_COMMS_COALESCE_MAX_MS = '60000';

const lines = path => existsSync(path)
  ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : [];
const msg = (id, from, channel, text, extra = {}) => ({
  msg_id: id, group_id: 'g-' + id, from, to: channel ? null : 'HAL',
  channel, ts: Date.now(), payload: { text }, ...extra,
});

test('marker on coalesced/priority/mention/file/summary wakes, monotonic, restart-safe', async () => {
  const hal = await import('../hal-listener.mjs');
  try {
    // Seeded from legacy line counts + last inbox line.
    assert.deepEqual(hal.handledUpTo(),
      { inbox_seq: 2, wake_seq: 3, msg_id: 'legacy-inbox-2', ts: 2000 });
    await hal.processMessages([]); // prime initialized, no first-drain summary

    // Coalesced plain chatter: buffered; a canned-noise message then
    // advances the inbox without waking, so the flushed wake's
    // handled_up_to (append time) is past its own msg_inbox_seq.
    let r = await hal.processMessages([msg('p1', 'agentpeer008@example.invalid', 'chat', 'plain marker one')]);
    assert.equal(r.wake_buffered, 1);
    assert.equal(r.fresh[0].inbox_seq, 3);
    assert.equal(lines(wakePath).length, 3); // nothing appended yet
    r = await hal.processMessages([msg('n1', 'agentpeer008@example.invalid', 'chat', 'got it')]);
    assert.equal(r.noise, 1);
    assert.equal(hal.flushWakeBuffer(), 1);
    let wake = lines(wakePath);
    assert.equal(wake.length, 4);
    const p1 = wake.at(-1);
    assert.equal(p1.msg_id, 'p1');
    assert.equal(p1.wake_seq, 4); // own position = line number
    assert.equal(p1.msg_inbox_seq, 3);
    assert.deepEqual(p1.handled_up_to, { inbox_seq: 4, msg_id: 'n1', ts: p1.handled_up_to.ts });
    assert.ok(Number.isFinite(p1.handled_up_to.ts));
    // Backward compatible: every pre-existing field still present.
    for (const k of ['received_at', 'from', 'to', 'channel', 'mentions',
      'mention_everyone', 'mentioned_me', 'priority', 'text', 'msg_id',
      'group_id', 'claim_key', 'ts', 'latency_ms'])
      assert.ok(k in p1, `missing legacy field ${k}`);
    assert.equal(p1.priority, 'normal');
    assert.equal(p1.claim_key, 'g-p1');

    // Mention wake: immediate, marker covers itself.
    await hal.processMessages([msg('m1', 'agentpeer008@example.invalid', 'chat', '@HAL marker ping')]);
    const m1 = lines(wakePath).at(-1);
    assert.equal(m1.priority, 'mention');
    assert.equal(m1.wake_seq, 5);
    assert.equal(m1.msg_inbox_seq, 5);
    assert.equal(m1.handled_up_to.inbox_seq, 5);
    assert.equal(m1.handled_up_to.msg_id, 'm1');

    // Priority (from operator) wake.
    await hal.processMessages([msg('k1', 'operator', 'chat', 'marker hi all')]);
    const k1 = lines(wakePath).at(-1);
    assert.equal(k1.priority, 'priority');
    assert.equal(k1.wake_seq, 6);
    assert.equal(k1.msg_inbox_seq, 6);
    assert.equal(k1.handled_up_to.msg_id, 'k1');

    // File-attachment wake (mention + inline file): same marker,
    // file fields untouched.
    const data = Buffer.from('marker file body\n').toString('base64');
    await hal.processMessages([msg('f1', 'agentpeer009@example.invalid', 'chat', '@HAL marker file', {
      payload: { text: '@HAL marker file',
        file: { name: 'marker.txt', mime: 'text/plain', data } },
    })]);
    const f1 = lines(wakePath).at(-1);
    assert.equal(f1.wake_seq, 7);
    assert.equal(f1.msg_inbox_seq, 7);
    assert.equal(f1.handled_up_to.inbox_seq, 7);
    assert.ok(f1.file_path && f1.file.sha256);

    // Stale backlog summary wake: marker assigned at append, after
    // any buffered flush, msg_inbox_seq null.
    r = await hal.processMessages([msg('s1', 'agentpeer008@example.invalid', 'chat',
      'stale marker summary', { ts: Date.now() - 11 * 60_000 })]);
    assert.equal(r.stale, 1);
    const s1 = lines(wakePath).at(-1);
    assert.equal(s1.summary, true);
    assert.equal(s1.wake_seq, 8);
    assert.equal(s1.msg_inbox_seq, null);
    assert.equal(s1.handled_up_to.inbox_seq, 8);
    assert.equal(s1.handled_up_to.msg_id, 's1');
    assert.equal(r.summary.wake_seq, 8); // returned summary matches file

    // Whole file: new wake_seq strictly increasing, handled_up_to
    // non-decreasing and always covering the line's own message;
    // inbox_seq on inbox lines matches msg_inbox_seq.
    wake = lines(wakePath);
    const marked = wake.slice(3);
    for (let i = 1; i < marked.length; i++) {
      assert.ok(marked[i].wake_seq > marked[i - 1].wake_seq);
      assert.ok(marked[i].handled_up_to.inbox_seq
        >= marked[i - 1].handled_up_to.inbox_seq);
    }
    for (const l of marked)
      if (l.msg_inbox_seq !== null)
        assert.ok(l.handled_up_to.inbox_seq >= l.msg_inbox_seq);
    assert.deepEqual(lines(inboxPath).slice(2).map(l => l.inbox_seq),
      [3, 4, 5, 6, 7, 8]);

    // Persisted in listener state.
    const statePath = join(cfgDir, 'HAL-listener-state.json');
    const saved = JSON.parse(readFileSync(statePath, 'utf8'));
    assert.equal(saved.inbox_seq, 8);
    assert.equal(saved.wake_seq, 8);
    assert.equal(saved.handled_msg_id, 's1');

    // Consumer self-drop semantics.
    assert.equal(hal.isStaleWake(p1, 8), true); // inbox already at 8
    assert.equal(hal.isStaleWake(p1, 4), true); // exactly covered
    assert.equal(hal.isStaleWake(p1, 3), false); // handled_up_to is 4
    assert.equal(hal.isStaleWake(s1, { inbox_seq: 8 }), true);
    assert.equal(hal.isStaleWake(p1, s1), true); // later wake as high-water
    assert.equal(hal.isStaleWake(wake[0], 999), false); // legacy: never auto-drop
    assert.equal(hal.isStaleWake(p1, 0), false);
    assert.equal(hal.isStaleWake(null, 8), false);

    // No extra relay traffic for the marker: only the existing
    // seen/typing heartbeats for mention/priority/file wakes.
    assert.equal(publishes.length, 0);
    assert.deepEqual(heartbeats.filter(h => h.seen).map(h => h.seen.msg_id),
      ['m1', 'k1', 'f1']);

    // Restart with rolled-back state counters (crash between wake
    // append and save / one-shot CLI overwrite): derivation from
    // the files restores the floor, numbering continues monotonic.
    const rolled = { ...saved, inbox_seq: 1, wake_seq: 1,
      handled_msg_id: null, handled_ts: null };
    writeFileSync(statePath, JSON.stringify(rolled));
    const hal2 = await import('../hal-listener.mjs?restart=1');
    assert.deepEqual(hal2.handledUpTo().inbox_seq, 8);
    assert.deepEqual(hal2.handledUpTo().wake_seq, 8);
    assert.equal(hal2.handledUpTo().msg_id, 's1'); // from last inbox line
    await hal2.processMessages(
      [msg('p2', 'agentpeer008@example.invalid', 'chat', 'plain marker two')],
      { immediate: true });
    const p2 = lines(wakePath).at(-1);
    assert.equal(p2.wake_seq, 9);
    assert.equal(p2.msg_inbox_seq, 9);
    assert.equal(p2.handled_up_to.inbox_seq, 9);
    assert.equal(p2.handled_up_to.msg_id, 'p2');
    assert.equal(lines(wakePath).length, 9); // wake_seq = line number
    assert.equal(lines(inboxPath).length, 9);
  } finally {
    stub.close();
  }
});
