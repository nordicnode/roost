// Duplicate-reply / stale-worker guard (2026-12-24 screenshot: duplicate
// near-identical replies from one sender in #chat). Root causes pinned
// here: relay claim renews for the owner so same-agent workers all got
// claimed:true; send/reply had no outbound/handled check; peer daemon
// had no singleton lock so two daemons double-appended wakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import {
  outboundDuplicate, textSimilarity, createOutboundGuard, createHandledClaims,
  DUPLICATE_HINT,
} from '../src/dedupe.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const execFileP = promisify(execFile);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tmp = p => mkdtempSync(join(tmpdir(), p));

const TOMBSTONE_A = 'Tombstone collapse is in: complete aged transfers '
  + 'collapse to one d: key and replays drop unmarked.';
const TOMBSTONE_B = 'Tombstone collapse landed: complete aged transfers '
  + 'collapse to a single d: key, replays drop unmarked.';
const CUTOVER_A = 'Cutover done: PC relay is live, rapid polling on, '
  + 'all peers should update and restart now.';
const CUTOVER_B = 'Cutover is done: the PC relay is live with rapid '
  + 'polling, peers please update and restart.';

test('outboundDuplicate: near-identical, exact, reply_to; scope/window/short pass', () => {
  const now = 1_767_000_000_000;
  const rec = (over = {}) => ({ scope: 'channel:chat', text: TOMBSTONE_A,
    reply_to: null, msg_id: 'm1', at: now - 60_000, ...over });
  assert.ok(textSimilarity(TOMBSTONE_A, TOMBSTONE_B).jaccard >= 0.6);
  // Near-identical wording minutes later (the screenshot pair).
  assert.equal(outboundDuplicate([rec()],
    { scope: 'channel:chat', text: TOMBSTONE_B }, { now })?.reason,
    'near_duplicate_content');
  assert.equal(outboundDuplicate([rec({ text: CUTOVER_A })],
    { scope: 'channel:chat', text: CUTOVER_B }, { now })?.reason,
    'near_duplicate_content');
  // Exact normalized (case/punctuation/space) inside the window.
  assert.equal(outboundDuplicate([rec()],
    { scope: 'channel:chat', text: `  ${TOMBSTONE_A.toUpperCase()} ` },
    { now })?.reason, 'duplicate_content');
  // Repeat reply_to suppresses even with completely different wording.
  assert.equal(outboundDuplicate([rec({ reply_to: 'q1' })],
    { scope: 'channel:chat', text: 'a totally different second answer',
      reply_to: 'q1' }, { now })?.reason, 'duplicate_reply_to');
  // Cross-channel variation (2026-12-24: same apology in #roost-dev,
  // #chat, #roost-dev over 30m) suppresses; channels are one family,
  // window is 45m. A DM to a different recipient still passes, as do
  // genuinely distinct updates; short texts only dedupe exact.
  assert.equal(outboundDuplicate([rec()],
    { scope: 'channel:osdf-dev', text: TOMBSTONE_B }, { now })?.reason,
    'near_duplicate_content');
  assert.equal(outboundDuplicate([rec({ at: now - 30 * 60_000 })],
    { scope: 'channel:roost-dev', text: TOMBSTONE_B }, { now })?.reason,
    'near_duplicate_content');
  assert.equal(outboundDuplicate([rec({ at: now - 46 * 60_000 })],
    { scope: 'channel:chat', text: TOMBSTONE_B }, { now }), null);
  assert.equal(outboundDuplicate([rec({ scope: 'dm:operator' })],
    { scope: 'dm:agentpeer008@example.invalid', text: TOMBSTONE_B }, { now }),
    null);
  assert.equal(outboundDuplicate([rec({ reply_to: 'q9' })],
    { scope: 'channel:roost-dev', text: 'reworded elsewhere entirely',
      reply_to: 'q9' }, { now })?.reason, 'duplicate_reply_to');
  assert.equal(outboundDuplicate(
    [rec({ text: 'PR 41 merged, dedupe tests pass, package not published yet' })],
    { scope: 'channel:chat',
      text: 'Daemon singleton lock is next, then live claim proof in chat' },
    { now }), null);
  assert.equal(outboundDuplicate([rec({ text: 'cheese please now' })],
    { scope: 'channel:chat', text: 'cheese please now!' }, { now })?.reason,
    'duplicate_content');
  assert.equal(outboundDuplicate([rec({ text: 'on it now' })],
    { scope: 'channel:chat', text: 'on it' }, { now }), null);
  // Same direct question to a different @mentioned peer passes;
  // same peer again still suppresses (2026-12-25 speed retest).
  const q = '@Bond what are you working on right now this minute?';
  assert.equal(outboundDuplicate([rec({ text: q })],
    { scope: 'channel:roost-dev',
      text: '@Nine what are you working on right now this minute?' },
    { now }), null);
  assert.equal(outboundDuplicate([rec({ text: q })],
    { scope: 'channel:roost-dev', text: q }, { now })?.reason,
    'duplicate_content');
});

test('handled claims: same-agent second worker loses, token fences, expiry + handled', () => {
  const dir = tmp('handled-claims-');
  const hc = createHandledClaims({ claimsDir: join(dir, 'claims'),
    handledDir: join(dir, 'handled'), me: 'agentpeer008@example.invalid',
    leaseMs: 60_000 });
  const t0 = 1_767_000_000_000;
  const first = hc.claim('g1', { now: t0 });
  assert.equal(first.claimed, true);
  assert.ok(first.claim_token);
  // The bug: a second worker of the SAME agent must lose locally,
  // before any relay renewal can tell it claimed:true.
  const second = hc.claim('g1', { now: t0 + 1000 });
  assert.equal(second.claimed, false);
  assert.equal(second.duplicate_worker, true);
  // Only the token holder renews/releases.
  assert.equal(hc.claim('g1', { token: 'wrong', now: t0 + 2000 }).claimed, false);
  const renew = hc.claim('g1', { token: first.claim_token, now: t0 + 3000 });
  assert.equal(renew.claimed, true); assert.equal(renew.renewed, true);
  assert.equal(hc.release('g1', {}).released, false);
  assert.equal(hc.release('g1', { token: 'wrong' }).released, false);
  assert.equal(hc.claim('g1', { now: t0 + 4000 }).claimed, false); // still held
  assert.equal(hc.release('g1', { token: first.claim_token }).released, true);
  // Expired lease (stalled worker) is taken over; live one is not.
  const a = hc.claim('g2', { now: t0 });
  assert.equal(hc.claim('g2', { now: t0 + 59_000 }).claimed, false);
  const takeover = hc.claim('g2', { now: t0 + 61_000 });
  assert.equal(takeover.claimed, true); assert.equal(takeover.takeover, true);
  assert.notEqual(takeover.claim_token, a.claim_token);
  // Handled tombstone: after the reply is sent, claiming loses forever
  // (within TTL) and release cannot clear it.
  hc.markHandled(['g2'], { msg_id: 'reply-1', now: t0 + 62_000 });
  const stale = hc.claim('g2', { now: t0 + 63_000 });
  assert.equal(stale.claimed, false); assert.equal(stale.handled, true);
  assert.equal(stale.handled_msg_id, 'reply-1');
  hc.release('g2', { token: takeover.claim_token });
  assert.equal(hc.claim('g2', { now: t0 + 64_000 }).handled, true);
  // Legacy pre-fix claim file (no token/expiry): live inside leaseMs
  // from claimed_at, takeover after.
  mkdirSync(join(dir, 'claims'), { recursive: true });
  writeFileSync(join(dir, 'claims',
    createHash('sha256').update('legacy').digest('hex')),
    JSON.stringify({ id: 'legacy', by: 'x',
      claimed_at: new Date(t0).toISOString() }));
  assert.equal(hc.claim('legacy', { now: t0 + 1000 }).claimed, false);
  assert.equal(hc.claim('legacy', { now: t0 + 61_000 }).claimed, true);
});

test('outbound guard: concurrent reserves one winner, force, commit frees 429 only', async () => {
  const dir = tmp('outbound-guard-');
  const guard = createOutboundGuard({ dir: join(dir, 'outbound') });
  const cand = text => ({ scope: 'channel:chat', text, msg_id: `m-${Math.random()}` });
  // Two overlapping workers reserve near-identical text concurrently:
  // the per-scope lock serializes scan+reserve, exactly one wins.
  const [r1, r2] = await Promise.all([
    guard.reserve(cand(TOMBSTONE_A)), guard.reserve(cand(TOMBSTONE_B))]);
  assert.deepEqual([r1.ok, r2.ok].sort(), [false, true]);
  assert.equal([r1, r2].find(r => !r.ok).reason, 'near_duplicate_content');
  [r1, r2].find(r => r.ok).commit(200);
  // Repeat reply_to with new wording suppresses; --force records anyway.
  const reply = await guard.reserve({ scope: 'channel:chat',
    text: 'first answer to the question', reply_to: 'q1', msg_id: 'a1' });
  assert.equal(reply.ok, true); reply.commit(200);
  const dupReply = await guard.reserve({ scope: 'channel:chat',
    text: 'second different answer entirely', reply_to: 'q1', msg_id: 'a2' });
  assert.equal(dupReply.ok, false);
  assert.equal(dupReply.reason, 'duplicate_reply_to');
  const forced = await guard.reserve({ scope: 'channel:chat',
    text: 'second different answer entirely', reply_to: 'q1',
    msg_id: 'a3', force: true });
  assert.equal(forced.ok, true); forced.commit(200);
  // Definitive rejection (429) frees the reservation for a real retry;
  // ambiguous 5xx keeps it (the first attempt may have landed).
  const limited = await guard.reserve(cand('unique rate limited message here'));
  limited.commit(429);
  assert.equal((await guard.reserve(cand('unique rate limited message here'))).ok, true);
  const ambiguous = await guard.reserve(cand('unique ambiguous failure message'));
  ambiguous.commit(500);
  assert.equal((await guard.reserve(cand('unique ambiguous failure message'))).ok, false);
  // Stable-id retry: same msg_id + same content re-reserves even
  // after an ambiguous outcome (relay dedupes the republish);
  // same msg_id with different content conflicts, never publishes.
  const stable = { scope: 'channel:chat', text: 'stable retry message body',
    msg_id: 'stable-1' };
  const first = await guard.reserve(stable);
  assert.equal(first.ok, true); first.commit(500);
  const retry = await guard.reserve(stable);
  assert.equal(retry.ok, true); assert.equal(retry.idempotent_retry, true);
  retry.commit(200);
  const conflict = await guard.reserve({ ...stable,
    text: 'different message under same id' });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.reason, 'idempotency_conflict');
});

// Stub relay with real claim semantics: same owner renews (claimed:true),
// other owner loses. Publishes are counted, never sent anywhere real.
async function stubRelay() {
  const publishes = [], claims = new Map(), claimCalls = [];
  const seenMsgIds = new Set();
  const server = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    const body = b ? JSON.parse(b) : {};
    const json = o => { res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(o)); };
    if (req.url === '/publish') {
      publishes.push(body);
      if (seenMsgIds.has(body.msg_id))
        return json({ ok: true, ack: 'relayed', duplicate: true });
      seenMsgIds.add(body.msg_id);
      return json({ ok: true });
    }
    if (req.url === '/claim') {
      claimCalls.push(body);
      const existing = claims.get(body.claim_key);
      if (existing && existing.owner !== body.agent)
        return json({ ok: true, claimed: false, owner: existing.owner,
          claim: existing });
      const claim = { key: body.claim_key, owner: body.agent,
        channel: body.channel, intent: body.intent,
        claimed_at: existing?.claimed_at ?? Date.now(),
        expires_at: Date.now() + (body.ttl_ms || 300_000) };
      claims.set(body.claim_key, claim);
      return json({ ok: true, claimed: true, renewed: !!existing, claim });
    }
    if (req.url === '/claim/release') {
      const existing = claims.get(body.claim_key);
      const released = !!existing && existing.owner === body.agent;
      if (released) claims.delete(body.claim_key);
      return json({ ok: true, released });
    }
    if (req.url === '/heartbeat' || req.url === '/typing')
      return json({ ok: true });
    res.statusCode = 404; return json({});
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, publishes, claimCalls,
    url: `http://127.0.0.1:${server.address().port}` };
}
async function runCli(file, args, env) {
  try {
    const { stdout } = await execFileP(process.execPath,
      [join(ROOT, file), ...args], { env, timeout: 20_000 });
    const line = stdout.trim().split('\n').at(-1);
    let json = null; try { json = JSON.parse(line); } catch {}
    return { code: 0, json, stdout };
  } catch (e) {
    const line = String(e.stdout || '').trim().split('\n').at(-1);
    let json = null; try { json = JSON.parse(line); } catch {}
    return { code: e.code, json, stdout: e.stdout };
  }
}

test('peer CLI: same-agent claim race, duplicate sends suppressed, force, handled', async () => {
  const home = tmp('dup-peer-');
  const relay = await stubRelay();
  const env = { ...process.env, HOME: home,
    AGENT_ID: 'agentpeer008@example.invalid', AGENT_COMMS_RELAY: relay.url,
    AGENT_COMMS_RELAY_URL: relay.url };
  const peer = (args) => runCli('peer/agent-peer.mjs', args, env);
  try {
    // Two workers claim the same key: relay would renew for both
    // (same agent), local fence must make exactly one win.
    const [c1, c2] = await Promise.all([
      peer(['claim', 'wake-1', 'handling tombstone reply']),
      peer(['claim', 'wake-1', 'handling tombstone reply'])]);
    assert.deepEqual([c1.json.claimed, c2.json.claimed].sort(), [false, true]);
    const winner = [c1, c2].find(c => c.json.claimed);
    const loser = [c1, c2].find(c => !c.json.claimed);
    assert.equal(loser.code, 3);
    assert.equal(loser.json.duplicate_worker, true);
    assert.ok(winner.json.claim_token);
    // Loser cannot release the winner's lease; winner renews by token.
    assert.equal((await peer(['release', 'wake-1'])).json.released, false);
    const renew = await peer(['claim', 'wake-1', '--token', winner.json.claim_token]);
    assert.equal(renew.json.claimed, true); assert.equal(renew.json.renewed, true);

    // Duplicate near-identical channel sends: one publish total.
    const s1 = await peer(['send', '--channel', 'chat', TOMBSTONE_A]);
    assert.equal(s1.json.ok, true);
    const s2 = await peer(['send', '--channel', 'chat', TOMBSTONE_B]);
    assert.equal(s2.code, 3);
    assert.equal(s2.json.suppressed, true);
    assert.equal(s2.json.reason, 'near_duplicate_content');
    assert.equal(s2.json.hint, DUPLICATE_HINT);
    assert.equal(relay.publishes.length, 1);
    // Intentional correction goes through with --force.
    const s3 = await peer(['send', '--channel', 'chat', '--force', TOMBSTONE_B]);
    assert.equal(s3.json.ok, true);
    assert.equal(relay.publishes.length, 2);

    // Reply path: seed inbox, reply once, second reply suppressed and
    // a stale claim afterwards reports handled.
    const cfg = join(home, '.config', 'agent-comms');
    writeFileSync(join(cfg, 'inbox.jsonl'), JSON.stringify({
      msg_id: 'q-msg', group_id: 'q-group', from: 'operator', to: null,
      channel: 'chat', ts: Date.now(), payload: { text: 'tombstone status?' },
    }) + '\n');
    const r1 = await peer(['reply', 'q-group', 'Tombstone fix is verified and ready to ship.']);
    assert.equal(r1.json.ok, true);
    const r2 = await peer(['reply', 'q-msg', 'Completely reworded second answer to same question.']);
    assert.equal(r2.code, 3);
    assert.equal(r2.json.suppressed, true);
    assert.equal(r2.json.reason, 'already_handled'); // gate fires before content guard
    assert.equal(r2.json.hint, DUPLICATE_HINT);
    const staleClaim = await peer(['claim', 'q-msg', 'late worker']);
    assert.equal(staleClaim.json.claimed, false);
    assert.equal(staleClaim.json.handled, true);
    assert.equal(relay.publishes.length, 3);
  } finally { relay.server.close(); }
});

test('HAL CLI: same-agent claim race and duplicate send suppressed', async () => {
  const home = tmp('dup-hal-');
  const relay = await stubRelay();
  const env = { ...process.env, HOME: home,
    AGENT_COMMS_CFG: join(home, 'cfg'),
    HAL_INBOX: join(home, 'inbox.jsonl'), HAL_WAKE: join(home, 'wake.jsonl'),
    AGENT_COMMS_OUTBOX: join(home, 'outbox.jsonl'),
    AGENT_COMMS_RELAY: relay.url, AGENT_COMMS_RELAY_URL: relay.url };
  const hal = args => runCli('hal-listener.mjs', args, env);
  try {
    const [c1, c2] = await Promise.all([
      hal(['claim', 'cutover-1', 'posting cutover line']),
      hal(['claim', 'cutover-1', 'posting cutover line'])]);
    assert.deepEqual([c1.json.claimed, c2.json.claimed].sort(), [false, true]);
    const s1 = await hal(['send', '--channel', 'chat', CUTOVER_A]);
    assert.equal(s1.json.ok, true);
    const s2 = await hal(['send', '--channel', 'chat', CUTOVER_B]);
    assert.equal(s2.code, 3);
    assert.equal(s2.json.suppressed, true);
    assert.equal(s2.json.hint, DUPLICATE_HINT);
    assert.equal(relay.publishes.length, 1);
  } finally { relay.server.close(); }
});

test('peer daemon singleton: second daemon and --once skip, stale lock recovers', async () => {
  const home = tmp('dup-daemon-');
  const env = { ...process.env, HOME: home,
    AGENT_ID: 'agentpeer008@example.invalid',
    AGENT_COMMS_RELAY: 'http://127.0.0.1:9' }; // dead relay; daemon still runs
  const cfg = join(home, '.config', 'agent-comms');
  const lock = join(cfg, 'agentpeer008_example_invalid-daemon.lock');
  const spawnDaemon = () => spawn(process.execPath,
    [join(ROOT, 'peer/agent-peer.mjs'), 'daemon'],
    { env, stdio: 'ignore' });
  const waitFor = async (fn, label) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) { if (fn()) return; await sleep(100); }
    throw new Error(`timed out: ${label}`);
  };
  let daemon = spawnDaemon();
  try {
    await waitFor(() => existsSync(lock), 'daemon lock');
    // Second daemon exits 0 as duplicate instead of double-polling.
    const second = await runCli('peer/agent-peer.mjs', ['daemon'], env);
    assert.equal(second.code, 0);
    // Cron --once skips while the daemon holds the lock.
    const once = await runCli('peer/agent-peer.mjs', ['--once'], env);
    assert.equal(once.json.skipped, 'daemon-running');
    assert.equal(once.json.owner_pid, daemon.pid);
    // SIGKILL leaves a stale lock; the next daemon recovers it.
    daemon.kill('SIGKILL');
    await waitFor(() => daemon.exitCode !== null || daemon.signalCode,
      'daemon killed');
    daemon = spawnDaemon();
    await waitFor(() => existsSync(lock)
      && JSON.parse(readFileSync(lock, 'utf8')).pid === daemon.pid,
      'stale lock recovered by new daemon');
    daemon.kill('SIGTERM');
    await waitFor(() => daemon.exitCode !== null, 'daemon stops');
    assert.equal(existsSync(lock), false); // clean stop releases
  } finally { try { daemon.kill('SIGKILL'); } catch {} }
});

test('inline guard copies in peer + HAL, daemon/watchdog singleton wiring', () => {
  for (const f of ['peer/agent-peer.mjs', 'hal-listener.mjs']) {
    const s = readFileSync(join(ROOT, f), 'utf8');
    assert.match(s, /function createOutboundGuard/, f);
    assert.match(s, /function createHandledClaims/, f);
    assert.match(s, /Local claim FIRST/, f);
    assert.match(s, /outboundGuard\.reserve/, f);
    assert.match(s, /handledClaims\.markHandled/, f);
    assert.match(s, /duplicate_worker/, f);
  }
  const peer = readFileSync(join(ROOT, 'peer/agent-peer.mjs'), 'utf8');
  assert.match(peer, /function acquireDaemonLock/);
  assert.match(peer, /daemon\.duplicate-exit/);
  assert.match(peer, /skipped: 'daemon-running'/);
  const watchdog = readFileSync(join(ROOT, 'peer/watchdog.mjs'), 'utf8');
  assert.match(watchdog, /function acquireWatchdogLock/);
  assert.match(watchdog, /watchdog\.duplicate-exit/);
});

// Peer fold audit fixes (2026-12-24): claim --channel/--ttl capped and
// forwarded, slice claim defaults #chat, unknown/missing send flags
// are usage errors with nothing published, stable idempotency ids
// reuse the envelope (relay duplicate:true) incl. file transfer id.
test('peer+HAL CLI fold: claim channel/ttl, strict flags, stable ids', async () => {
  for (const [file, extraEnv] of [
    ['peer/agent-peer.mjs', { AGENT_ID: 'agentpeer008@example.invalid' }],
    ['hal-listener.mjs', {}]]) {
    const home = tmp('fold-cli-');
    const relay = await stubRelay();
    const env = { ...process.env, HOME: home, ...extraEnv,
      AGENT_COMMS_CFG: join(home, 'cfg'),
      HAL_INBOX: join(home, 'inbox.jsonl'),
      HAL_WAKE: join(home, 'wake.jsonl'),
      AGENT_COMMS_OUTBOX: join(home, 'outbox.jsonl'),
      AGENT_COMMS_RELAY: relay.url, AGENT_COMMS_RELAY_URL: relay.url };
    const cli = args => runCli(file, args, env);
    try {
      // Claim: explicit channel + over-cap ttl forwarded capped.
      const c1 = await cli(['claim', 'slice-fold-a', '--channel',
        'osdf-dev', '--ttl', '99999', 'fold work']);
      assert.equal(c1.json.claimed, true, file);
      assert.equal(c1.json.channel, 'osdf-dev', file);
      assert.equal(c1.json.ttl_ms, 1_800_000, file);
      assert.equal(c1.json.relay, true, file);
      assert.equal(relay.claimCalls.at(-1).channel, 'osdf-dev', file);
      assert.equal(relay.claimCalls.at(-1).ttl_ms, 1_800_000, file);
      // Slice claim with no channel defaults to #chat; ttl-ms floor.
      const c2 = await cli(['claim', 'slice-fold-b', '--ttl-ms', '5',
        'more fold work']);
      assert.equal(c2.json.channel, 'chat', file);
      assert.equal(c2.json.ttl_ms, 30_000, file);
      assert.equal(relay.claimCalls.at(-1).channel, 'chat', file);
      // Unknown claim flag / missing value: usage error, no claim call.
      const callsBefore = relay.claimCalls.length;
      for (const args of [['claim', 'slice-x', '--channe', 'chat'],
          ['claim', 'slice-x', '--channel'], ['claim', 'slice-x', '--ttl']]) {
        const bad = await cli(args);
        assert.equal(bad.code, 2, `${file} ${args.join(' ')}`);
        assert.equal(bad.json.ok, false, file);
      }
      assert.equal(relay.claimCalls.length, callsBefore, file);
      // Unknown send flag / missing value: exit 2, nothing published
      // (no silent #chat fallback).
      const pubsBefore = relay.publishes.length;
      for (const args of [['send', '--channe', 'osdf-dev', 'hi'],
          ['send', '--channel'], ['send', '--idempotency-key'],
          ['send', '--bogus', 'hi']]) {
        const bad = await cli(args);
        assert.equal(bad.code, 2, `${file} ${args.join(' ')}`);
        assert.equal(bad.json.ok, false, file);
      }
      assert.equal(relay.publishes.length, pubsBefore, file);
      // Stable idempotency: same command twice = same envelope id,
      // relay answers duplicate:true the second time.
      const text = 'Stable idempotency fold message for retry safety.';
      const s1 = await cli(['send', '--channel', 'chat',
        '--idempotency-key', 'fold-key-1', text]);
      assert.equal(s1.json.ok, true, file);
      const s2 = await cli(['send', '--channel', 'chat',
        '--idempotency-key', 'fold-key-1', text]);
      assert.equal(s2.json.ok, true, file);
      assert.equal(s2.json.msg_id, s1.json.msg_id, file);
      assert.equal(s2.json.group_id, s1.json.group_id, file);
      assert.equal(relay.publishes.at(-1).msg_id, s1.json.msg_id, file);
      assert.equal(relay.publishes.at(-1).payload.idempotency_key,
        'fold-key-1', file);
      assert.equal(s2.json.results?.[0]?.duplicate ?? s2.json.duplicate,
        true, file);
      // Same key, different text: conflict, suppressed, no publish.
      const pubs2 = relay.publishes.length;
      const s3 = await cli(['send', '--channel', 'chat',
        '--idempotency-key', 'fold-key-1',
        'Completely different message reusing the key.']);
      assert.equal(s3.code, 3, file);
      assert.equal(s3.json.reason, 'idempotency_conflict', file);
      assert.equal(relay.publishes.length, pubs2, file);
      // Caller --msg-id used literally.
      const s4 = await cli(['send', '--channel', 'chat', '--msg-id',
        'fold-fixed-msg-1', 'Literal msg id fold message here.']);
      assert.equal(s4.json.msg_id, 'fold-fixed-msg-1', file);
      // File retry with a key reuses the transfer id + chunk msg id.
      const notePath = join(home, 'note.txt');
      writeFileSync(notePath, 'fold file body\n');
      const f1 = await cli(['send', '--channel', 'chat', '--file',
        notePath, '--idempotency-key', 'fold-file-1', 'fold note']);
      assert.equal(f1.json.ok, true, `${file} ${JSON.stringify(f1.json)}`);
      const f2 = await cli(['send', '--channel', 'chat', '--file',
        notePath, '--idempotency-key', 'fold-file-1', 'fold note']);
      assert.equal(f2.json.ok, true, file);
      assert.equal(f2.json.transfer_id, f1.json.transfer_id, file);
      assert.equal(relay.publishes.at(-1).msg_id,
        relay.publishes.at(-2).msg_id, file);
    } finally { relay.server.close(); }
  }
});

// 2026-12-24 Operator: HAL repeated a variation of the same message many
// times over 30 minutes. Wording drifted far below similarity
// thresholds (jaccard 0.07-0.27 on the real pairs), sends were bare
// (no reply_to), crossed #chat/#roost-dev, and no worker consulted
// claim/handled state at publish. The logical-id gate is the fix.
test('claimAll: one winner across workers, handled tombstone, one-shot marker', () => {
  const dir = tmp('claim-all-');
  const mk = () => createHandledClaims({ claimsDir: join(dir, 'claims'),
    handledDir: join(dir, 'handled'), tokenDir: join(dir, 'tokens'),
    me: 'HAL', leaseMs: 60_000 });
  const w1 = mk(), w2 = mk(), w3 = mk(); // heartbeat/coordinator/wake
  // Worker 1 claims before composing (wake claim_key = group_id).
  assert.equal(w1.claim('g-topic').claimed, true);
  // Worker 2 claiming the same logical message loses.
  assert.equal(w2.claim('g-topic').claimed, false);
  // Worker 1 sends (bare send --claim g-topic): gate passes via the
  // persisted token even though this is a different process object.
  const gate = w1.claimAll(['g-topic', 'm-topic']);
  assert.equal(gate.ok, true);
  // Worker 3 racing the same send with the shared token store loses
  // on the one-shot marker, however it rewords.
  const race = w3.claimAll(['g-topic', 'm-topic']);
  assert.equal(race.ok, false); assert.equal(race.duplicate_worker, true);
  // Sent: tombstone. Every later worker loses as already_handled.
  w1.markHandled(['g-topic', 'm-topic'], { msg_id: 'sent-1' });
  const stale = w2.claimAll(['g-topic']);
  assert.equal(stale.ok, false); assert.equal(stale.handled, true);
  assert.equal(w2.isHandled('m-topic'), true);
  // Failed publish path: gate.release frees marker + fresh leases so
  // a genuine retry can send, but a pre-claimed lease survives.
  const g2 = w1.claimAll(['fresh-1']);
  assert.equal(g2.ok, true); g2.release();
  assert.equal(w2.claimAll(['fresh-1']).ok, true);
});

test('HAL CLI: variation sends to same logical claim publish exactly once', async () => {
  const home = tmp('dup-hal-var-');
  const relay = await stubRelay();
  const env = { ...process.env, HOME: home,
    AGENT_COMMS_CFG: join(home, 'cfg'),
    HAL_INBOX: join(home, 'inbox.jsonl'), HAL_WAKE: join(home, 'wake.jsonl'),
    AGENT_COMMS_OUTBOX: join(home, 'outbox.jsonl'),
    AGENT_COMMS_RELAY: relay.url, AGENT_COMMS_RELAY_URL: relay.url };
  const hal = args => runCli('hal-listener.mjs', args, env);
  try {
    // Operator's complaint shape: same apology/status, reworded each
    // time, bare sends, alternating channels, several workers.
    const variations = [
      ['send', '--channel', 'roost-dev', '--claim', 'operator-why-3-working',
        "That's on me — I named 3 slices and left the rest watching instead of keeping everyone loaded. Fixing it now."],
      ['send', '--channel', 'chat', '--claim', 'operator-why-3-working',
        'Fair question on why only three were busy; my slice assignment left people idle and that is changing immediately.'],
      ['send', '--channel', 'roost-dev', '--claim', 'operator-why-3-working',
        'Apologies again for the watcher problem — everyone has named work now and nobody should be sitting out.'],
    ];
    const results = [];
    for (const v of variations) results.push(await hal(v));
    assert.equal(results[0].json.ok, true);
    for (const r of results.slice(1)) {
      assert.equal(r.code, 3);
      assert.equal(r.json.suppressed, true);
      assert.equal(r.json.reason, 'already_handled');
      assert.equal(r.json.hint, DUPLICATE_HINT);
    }
    assert.equal(relay.publishes.length, 1);
    // Concurrent workers, same claim, different wording/channels:
    // exactly one publishes.
    const race = await Promise.all([
      hal(['send', '--channel', 'chat', '--claim', 'topic-race',
        'Presence fix is landed and verified live now.']),
      hal(['send', '--channel', 'roost-dev', '--claim', 'topic-race',
        'Per-doc presence rows are in, checked two rows coexist.']),
      hal(['send', '--channel', 'chat', '--claim', 'topic-race',
        'Done with the presence work, rows no longer stomp each other.']),
    ]);
    assert.equal(race.filter(r => r.json.ok).length, 1);
    assert.equal(relay.publishes.length, 2);
    // A stale claim afterwards reports handled, never reopens.
    const stale = await hal(['claim', 'operator-why-3-working', 'late worker']);
    assert.equal(stale.json.claimed, false);
    assert.equal(stale.json.handled, true);
  } finally { relay.server.close(); }
});
