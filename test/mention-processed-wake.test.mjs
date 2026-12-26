// Mention-matrix + processed-wake friction fixes:
// - Operator in a channel mentioning only other people is normal,
//   coalesced chatter for a non-mentioned recipient (wake to:null).
// - Operator with no mention, @everyone, @me, and DMs stay
//   priority/mention and append immediately.
// - Every wake append (immediate, coalesced flush, stale summary)
//   atomically rewrites processed-wake.json: peer canonical
//   ~/workspace/agent-comms/ (doctor v7, not ~/.config/agent-comms/
//   beside wake.jsonl), HAL beside hal-wake.jsonl,
//   AGENT_COMMS_PROCESSED_WAKE overrides either. UX/CLI F2:
//   appended_lines is the monotonic restart-safe append count;
//   processed_lines is worker-committed (warm-wait peek/commit)
//   and appends PRESERVE it (legacy seed = committed floor).
// Local stubs only: no real relay is contacted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { readFileSync, writeFileSync, mkdtempSync, existsSync,
  mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';

const execFileP = promisify(execFile);
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const lines = path => existsSync(path)
  ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean)
    .map(l => JSON.parse(l)) : [];
const marker = path => JSON.parse(readFileSync(path, 'utf8'));
function assertMarker(path, appendedLines, processedLines = appendedLines) {
  const m = marker(path);
  assert.ok('processed_lines' in m && 'appended_lines' in m
    && 'updated_at' in m, Object.keys(m).join(','));
  assert.equal(m.appended_lines, appendedLines);
  assert.equal(m.processed_lines, processedLines,
    'appends preserve committed processed_lines (F2)');
  assert.ok(Number.isFinite(Date.parse(m.updated_at)), m.updated_at);
  assert.equal(new Date(m.updated_at).toISOString(), m.updated_at);
  // Atomic tmp+rename leaves no temp file behind.
  assert.deepEqual(readdirSync(dirname(path))
    .filter(f => f.includes('processed-wake.json.tmp')), []);
  return m;
}

test('peer + HAL share isPriorityWake and processed-wake append sites', () => {
  const peer = readFileSync(join(ROOT, 'peer/agent-peer.mjs'), 'utf8');
  const hal = readFileSync(join(ROOT, 'hal-listener.mjs'), 'utf8');
  const fn = s => s.match(/function isPriorityWake\(m\) \{[\s\S]*?\n\}/)[0];
  assert.equal(fn(peer), fn(hal)); // inline copies stay in sync
  for (const s of [peer, hal]) {
    // Definition + immediate + coalesced flush + summary call sites;
    // the only raw WAKE append left is inside appendWake itself.
    // Definition + immediate + flush + summary + journal recovery
    // + journal-fallback (+ HAL stale-summary twin): every wake
    // append funnels through appendWake/appendDurable (fsync).
    assert.ok((s.match(/appendWake\(/g) || []).length >= 6);
    assert.equal((s.match(/appendFileSync\(WAKE/g) || []).length, 0);
    assert.match(s, /appendDurable\(WAKE, text\)/);
    assert.match(s, /AGENT_COMMS_PROCESSED_WAKE/);
    assert.match(s, /appended_lines: processedWakeLines/);
    assert.match(s, /to: channel \? null : m\.to \?\? null/);
  }
  // Peer derives the canonical workspace from homedir() (daemon lives
  // in ~/.local/share, wake in ~/.config: neither is the workspace).
  assert.match(peer,
    /join\(homedir\(\), 'workspace', 'agent-comms', 'processed-wake\.json'\)/);
  // HAL writes beside hal-wake.jsonl (= canonical workspace install).
  assert.match(hal, /join\(dirname\(WAKE\), 'processed-wake\.json'\)/);
});

// --- HAL behavioral matrix (importable; coalesce flushed manually) ---
const halDir = mkdtempSync(join(tmpdir(), 'mention-processed-hal-'));
const halWake = join(halDir, 'hal-wake.jsonl');
const halProcessed = join(halDir, 'processed-wake.json');
// Legacy wake file (2 lines) with the marker already ahead at 5:
// the next append must continue from 5, never reset to the line count.
writeFileSync(halWake, [1, 2].map(i => JSON.stringify({
  received_at: '2026-12-24T00:00:00.000Z', from: 'agentpeer008@example.invalid',
  msg_id: `legacy-${i}`, text: `legacy ${i}`, ts: i * 1000 })).join('\n') + '\n');
writeFileSync(halProcessed, JSON.stringify(
  { processed_lines: 5, updated_at: '2026-12-24T00:00:00.000Z' }) + '\n');
const halHeartbeats = [];
const halStub = http.createServer(async (req, res) => {
  let b = ''; for await (const c of req) b += c;
  if (req.url === '/heartbeat') halHeartbeats.push(b ? JSON.parse(b) : {});
  res.end('{"ok":true}');
});
await new Promise(r => halStub.listen(0, '127.0.0.1', r));
process.env.HOME = halDir;
process.env.AGENT_COMMS_CFG = join(halDir, 'cfg');
process.env.HAL_INBOX = join(halDir, 'hal-inbox.jsonl');
process.env.HAL_WAKE = halWake;
process.env.AGENT_COMMS_OUTBOX = join(halDir, 'outbox.jsonl');
process.env.AGENT_COMMS_INBOX_FILES = join(halDir, 'inbox-files');
process.env.AGENT_COMMS_RELAY = `http://127.0.0.1:${halStub.address().port}`;
process.env.AGENT_COMMS_COALESCE_MS = '60000';
process.env.AGENT_COMMS_COALESCE_MAX_MS = '60000';
delete process.env.AGENT_COMMS_PROCESSED_WAKE; // prove beside-wake default

test('HAL mention matrix + processed-wake on coalesced/immediate/summary', async () => {
  const hal = await import('../hal-listener.mjs');
  try {
    await hal.processMessages([]); // prime initialized
    // Channel copies deliberately addressed to HAL: wake must say to:null.
    const msg = (id, from, channel, text, extra = {}) => ({
      msg_id: id, group_id: 'g-' + id, from, to: 'HAL', channel,
      ts: Date.now(), payload: { text }, ...extra });

    // Operator mentioning only others (text, then metadata-only): normal,
    // buffered/coalesced, no wake append and no marker write yet.
    let r = await hal.processMessages(
      [msg('o1', 'operator', 'chat', '@009 @0010 can you two look at this')]);
    assert.equal(r.wake_buffered, 1);
    r = await hal.processMessages([msg('o2', 'operator', 'roost-dev',
      'metadata ping for someone else',
      { mentions: ['agentpeer009@example.invalid'], mention_everyone: false })]);
    assert.equal(r.wake_buffered, 1);
    assert.equal(lines(halWake).length, 2);
    assert.equal(marker(halProcessed).processed_lines, 5);
    assert.equal(hal.flushWakeBuffer(), 2); // one coalesced append
    let wake = lines(halWake);
    assert.deepEqual(wake.slice(2).map(l => [l.msg_id, l.priority, l.to,
      l.mentioned_me]), [['o1', 'normal', null, false],
      ['o2', 'normal', null, false]]);
    assert.deepEqual(wake[2].mentions,
      ['agentpeer009@example.invalid', 'agentpeer0010@example.invalid']);
    assert.equal(wake[2].channel, 'chat');
    assertMarker(halProcessed, 7, 5); // appended 5+2, committed preserved

    // Operator, no mention: priority, immediate.
    await hal.processMessages([msg('k1', 'operator', 'chat', 'hi all, no ping')]);
    assert.equal(lines(halWake).at(-1).priority, 'priority');
    assert.equal(lines(halWake).at(-1).to, null);
    assertMarker(halProcessed, 8, 5);

    // Operator @everyone and @me (+others): mention, immediate.
    await hal.processMessages([msg('k2', 'operator', 'chat', '@everyone standup')]);
    let last = lines(halWake).at(-1);
    assert.deepEqual([last.priority, last.mentioned_me, last.mention_everyone,
      last.to], ['mention', true, true, null]);
    assertMarker(halProcessed, 9, 5);
    await hal.processMessages([msg('k3', 'operator', 'chat', '@HAL @009 take this')]);
    last = lines(halWake).at(-1);
    assert.deepEqual([last.priority, last.mentioned_me, last.to],
      ['mention', true, null]);
    assertMarker(halProcessed, 10, 5);

    // Operator DM: priority, recipient preserved, no channel.
    await hal.processMessages([msg('k4', 'operator', null, 'dm for you')]);
    last = lines(halWake).at(-1);
    assert.deepEqual([last.priority, last.to, last.channel],
      ['priority', 'HAL', null]);
    assertMarker(halProcessed, 11, 5);

    // Plain peer chatter coalesces; a following peer DM flushes it
    // first (order preserved) and appends immediately.
    r = await hal.processMessages(
      [msg('p1', 'agentpeer008@example.invalid', 'chat', 'plain chatter')]);
    assert.equal(r.wake_buffered, 1);
    await hal.processMessages(
      [msg('p2', 'agentpeer008@example.invalid', null, 'peer dm')]);
    wake = lines(halWake);
    assert.deepEqual(wake.slice(-2).map(l => [l.msg_id, l.priority, l.to]),
      [['p1', 'normal', null], ['p2', 'priority', 'HAL']]);
    assertMarker(halProcessed, 13, 5);

    // Seen-truth: every fresh drain is seen, observe included.
    assert.deepEqual(halHeartbeats.filter(h => h.seen).map(h => h.seen.msg_id),
      ['o1', 'o2', 'k1', 'k2', 'k3', 'k4', 'p1', 'p2']);

    // Stale backlog summary wake also advances the marker.
    r = await hal.processMessages([msg('s1', 'agentpeer008@example.invalid',
      'chat', 'stale summary please', { ts: Date.now() - 11 * 60_000 })]);
    assert.equal(r.stale, 1);
    assert.equal(lines(halWake).at(-1).summary, true);
    assertMarker(halProcessed, 14, 5);

    // Stale ping is silent too (2026-12-24 duplicate variations):
    // summary only with do_not_reply, never a per-message wake a
    // worker answers hours later.
    r = await hal.processMessages([msg('s2', 'operator', 'chat',
      '@HAL stale ping please answer', { ts: Date.now() - 30 * 60_000,
        mentions: ['HAL'], mention_everyone: false })]);
    assert.equal(r.stale, 1); assert.equal(r.wake, 0);
    const sum = lines(halWake).at(-1);
    assert.equal(sum.summary, true);
    assert.equal(sum.do_not_reply, true);
    assert.equal(sum.stale_silent, true);
    assertMarker(halProcessed, 15, 5);

    // Restart: marker (15) is ahead of the wake file (12 lines);
    // the next append continues at 16, never resets lower.
    const hal2 = await import('../hal-listener.mjs?restart=mention-processed');
    await hal2.processMessages([msg('k5', 'operator', 'chat', 'after restart')]);
    assert.equal(lines(halWake).at(-1).msg_id, 'k5');
    assertMarker(halProcessed, 16, 5);
  } finally { halStub.close(); }
});

// --- peer behavioral matrix via --once subprocesses (each = restart) ---
async function peerStub() {
  const batches = [];
  const server = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/backlog'))
      return res.end(JSON.stringify({ messages: batches.shift() || [] }));
    res.end('{"ok":true}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, batches, url: `http://127.0.0.1:${server.address().port}` };
}

test('peer --once mention matrix + canonical processed-wake, restart-safe', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mention-processed-peer-'));
  const cfg = join(home, '.config', 'agent-comms');
  const wakePath = join(cfg, 'wake.jsonl');
  const processedPath = join(home, 'workspace', 'agent-comms',
    'processed-wake.json'); // canonical doctor path, no env override
  mkdirSync(cfg, { recursive: true });
  mkdirSync(dirname(processedPath), { recursive: true });
  writeFileSync(wakePath, [1, 2, 3].map(i => JSON.stringify(
    { msg_id: `legacy-${i}`, from: 'operator', text: `legacy ${i}` }))
    .join('\n') + '\n');
  writeFileSync(processedPath, JSON.stringify(
    { processed_lines: 10, updated_at: '2026-12-24T00:00:00.000Z' }) + '\n');
  const relay = await peerStub();
  const env = { ...process.env, HOME: home,
    AGENT_ID: 'agentpeer008@example.invalid',
    AGENT_COMMS_RELAY: relay.url, AGENT_COMMS_RELAY_URL: relay.url };
  delete env.AGENT_COMMS_PROCESSED_WAKE;
  delete env.AGENT_COMMS_CFG;
  const msg = (id, from, channel, text, extra = {}) => ({
    msg_id: id, group_id: 'g-' + id, from,
    to: channel ? 'agentpeer008@example.invalid' : 'agentpeer008@example.invalid',
    channel, ts: Date.now(), payload: { text }, ...extra });
  const once = async batch => {
    relay.batches.push(batch);
    const { stdout } = await execFileP(process.execPath,
      [join(ROOT, 'peer/agent-peer.mjs'), '--once'],
      { env, timeout: 20_000 });
    return JSON.parse(stdout.trim().split('\n').at(-1));
  };
  try {
    await once([]); // prime initialized; no wake, marker untouched
    assert.equal(marker(processedPath).processed_lines, 10);
    assert.equal(lines(wakePath).length, 3);

    const cases = [
      // [message, priority, to, processed after]
      [msg('o1', 'operator', 'chat', '@009 @0010 look please'),
        'normal', null, 11], // others-only: normal even from Operator
      [msg('k1', 'operator', 'chat', 'hi all, no ping'), 'priority', null, 12],
      [msg('k2', 'operator', 'chat', '@everyone standup'), 'mention', null, 13],
      [msg('k3', 'operator', 'chat', '@008 take this'), 'mention', null, 14],
      [msg('k4', 'operator', null, 'dm for you'),
        'priority', 'agentpeer008@example.invalid', 15],
    ];
    for (const [m, priority, to, processed] of cases) {
      await once([m]); // --once flushes, but the label is the matrix
      const last = lines(wakePath).at(-1);
      assert.equal(last.msg_id, m.msg_id);
      assert.deepEqual([last.priority, last.to], [priority, to], m.msg_id);
      assertMarker(processedPath, processed, 10); // appended monotonic, committed preserved
    }
    assert.deepEqual(lines(wakePath)[3].mentions,
      ['agentpeer009@example.invalid', 'agentpeer0010@example.invalid']);
    assert.equal(lines(wakePath)[3].mentioned_me, false);

    // Stale summary wake advances the marker too.
    const r = await once([msg('s1', 'agentpeer009@example.invalid', 'chat',
      'stale peer summary', { ts: Date.now() - 11 * 60_000 })]);
    assert.equal(r.stale, 1);
    assert.equal(lines(wakePath).at(-1).summary, true);
    assertMarker(processedPath, 16, 10);

    // Corrupt marker: seed falls back to the wake-file line count (9).
    writeFileSync(processedPath, 'not json\n');
    await once([msg('k5', 'operator', 'chat', 'marker recovery')]);
    assert.equal(lines(wakePath).length, 10);
    assertMarker(processedPath, 10);

    // Explicit override wins and its directory is created; the
    // canonical marker is left alone.
    const custom = join(home, 'elsewhere', 'processed-wake.json');
    relay.batches.push([msg('k6', 'operator', 'chat', 'override path')]);
    await execFileP(process.execPath,
      [join(ROOT, 'peer/agent-peer.mjs'), '--once'],
      { env: { ...env, AGENT_COMMS_PROCESSED_WAKE: custom },
        timeout: 20_000 });
    assertMarker(custom, 11); // seeded from 10 wake lines + 1
    assert.equal(marker(processedPath).processed_lines, 10);
  } finally { relay.server.close(); }
});

test('peer daemon coalesces Operator others-only channel post', async () => {
  const home = mkdtempSync(join(tmpdir(), 'mention-coalesce-peer-'));
  const wakePath = join(home, '.config', 'agent-comms', 'wake.jsonl');
  const processedPath = join(home, 'workspace', 'agent-comms',
    'processed-wake.json');
  // Existing install (already drained): a first-drain daemon would
  // summary the backlog instead of coalescing the fresh post.
  mkdirSync(join(home, '.config', 'agent-comms'), { recursive: true });
  writeFileSync(join(home, '.config', 'agent-comms',
    'agentpeer008_example_invalid-state.json'),
    JSON.stringify({ seq: 0, initialized: true, seen: [], seenKeys: [] }));
  let served = false;
  const server = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/backlog')) {
      if (!served) {
        served = true;
        return res.end(JSON.stringify({ messages: [{
          msg_id: 'o1', group_id: 'g-o1', from: 'operator',
          to: 'agentpeer008@example.invalid', channel: 'chat', ts: Date.now(),
          payload: { text: '@009 @0010 daemon coalesce check' } }] }));
      }
      await sleep(250); // throttle the long-poll re-issue loop
      return res.end('{"messages":[]}');
    }
    res.end('{"ok":true}');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const env = { ...process.env, HOME: home,
    AGENT_ID: 'agentpeer008@example.invalid',
    AGENT_COMMS_RELAY: `http://127.0.0.1:${server.address().port}`,
    AGENT_COMMS_RELAY_URL: `http://127.0.0.1:${server.address().port}`,
    AGENT_COMMS_COALESCE_MS: '600', AGENT_COMMS_COALESCE_MAX_MS: '1500' };
  delete env.AGENT_COMMS_PROCESSED_WAKE;
  delete env.AGENT_COMMS_CFG;
  const child = spawn(process.execPath,
    [join(ROOT, 'peer/agent-peer.mjs'), 'daemon'],
    { env, stdio: 'ignore' });
  try {
    const deadline = Date.now() + 10_000;
    while (!served && Date.now() < deadline) await sleep(50);
    assert.ok(served, 'daemon polled the stub backlog');
    await sleep(200); // inside the 600ms quiet window: still buffered
    assert.equal(lines(wakePath).length, 0);
    assert.equal(existsSync(processedPath), false);
    while (!lines(wakePath).length && Date.now() < deadline) await sleep(50);
    const wake = lines(wakePath);
    assert.equal(wake.length, 1);
    assert.deepEqual([wake[0].priority, wake[0].to, wake[0].mentioned_me],
      ['normal', null, false]);
    assertMarker(processedPath, 1); // canonical path created on flush
  } finally {
    child.kill('SIGTERM');
    await Promise.race([new Promise(r => child.once('exit', r)), sleep(3000)]);
    try { child.kill('SIGKILL'); } catch {}
    server.close();
  }
});
