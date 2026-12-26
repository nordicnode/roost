// UX/CLI review lane A (PR-1 + PR-4, 2026-12-25): F1 buffered wake
// acked-then-lost, F2 warm-wait default cursor + exclusive lease,
// F6 unknown verb/--help starts daemon, F15 reply local-inbox
// dependency, F16 generated usage incl job-progress/blocked/done/
// release/review. Fake relay only; no live relay touched.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync }
  from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { planWarmRegistration } from '../src/warm-responder.mjs';

const PEER = new URL('../peer/agent-peer.mjs', import.meta.url).pathname;
const HAL = new URL('../hal-listener.mjs', import.meta.url).pathname;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ME = 'uxcli-test@example.com';
const safe = ME.replace(/[^a-z0-9]/gi, '_');

function fakeRelay({ backlogMsg = null, historyMsg = null } = {}) {
  const rec = { acks: [], publishes: [], history: [], backlogHits: 0 };
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', d => { body += d; });
    req.on('end', () => {
      const json = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      let parsed = null;
      try { parsed = JSON.parse(body || 'null'); } catch {}
      if (u.pathname === '/health')
        return json(200, { ok: true, service: 'fake' });
      if (u.pathname === '/heartbeat') return json(200, { ok: true });
      if (u.pathname === '/typing') return json(200, { ok: true });
      if (u.pathname === '/claims') return json(200, { ok: true, claims: [] });
      if (u.pathname === '/backlog') {
        rec.backlogHits++;
        return json(200, { ok: true,
          messages: backlogMsg ? [backlogMsg] : [] });
      }
      if (u.pathname === '/backlog/ack') {
        rec.acks.push({ ids: parsed?.ids || [], at: Date.now() });
        return json(200, { ok: true });
      }
      if (u.pathname === '/history') {
        rec.history.push(u.search);
        if (historyMsg && (u.searchParams.get('msg_id') === historyMsg.msg_id
            || u.searchParams.get('msg_id') === historyMsg.group_id))
          return json(200, { ok: true, messages: [historyMsg] });
        return json(404, { ok: false, error: 'message not in history',
          messages: [] });
      }
      if (u.pathname === '/publish') {
        rec.publishes.push(parsed);
        return json(200, { ok: true, msg_id: parsed?.msg_id });
      }
      return json(404, { ok: false, error: `no route ${u.pathname}` });
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () =>
    resolve({ server, rec,
      url: `http://127.0.0.1:${server.address().port}` })));
}
function envFor(dir, relayUrl, extra = {}) {
  return { ...process.env, AGENT_ID: ME, AGENT_COMMS_CFG: dir,
    AGENT_COMMS_RELAY_URL: relayUrl,
    AGENT_COMMS_RELAY_TOKEN: 'fake-token',
    AGENT_COMMS_PROCESSED_WAKE: join(dir, 'processed-wake.json'),
    HAL_INBOX: join(dir, 'inbox.jsonl'),
    HAL_WAKE: join(dir, 'wake.jsonl'),
    AGENT_COMMS_OUTBOX: join(dir, 'outbox.jsonl'),
    AGENT_COMMS_COALESCE_MS: '750', AGENT_COMMS_COALESCE_MAX_MS: '1000',
    ...extra };
}
function runCli(file, dir, relayUrl, args, extra = {}) {
  return new Promise(resolve => {
    execFile(process.execPath, [file, ...args],
      { env: envFor(dir, relayUrl, extra), timeout: 15_000 },
      (err, stdout, stderr) => resolve({
        code: err ? (err.code ?? 1) : 0,
        stdout: String(stdout), stderr: String(stderr) }));
  });
}
const lastJson = out => JSON.parse(out.trim().split('\n').at(-1));
function seedState(dir, me = ME) {
  const s = me.replace(/[^a-z0-9]/gi, '_');
  writeFileSync(join(dir, `${s}-state.json`), JSON.stringify({
    seq: 0, initialized: true, seen: [], seenKeys: [],
    inbox_seq: 0, wake_seq: 0 }));
}
async function waitFor(fn, ms = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (fn()) return true;
    await sleep(50);
  }
  return fn();
}
const chatter = id => ({ msg_id: id, group_id: `g-${id}`,
  from: 'agentpeer007@example.invalid', to: null, channel: 'chat',
  mentions: [], mention_everyone: false, ts: Date.now(),
  payload: { text: 'plain chatter, nobody addressed' } });

// F1: kill inside the coalesce window; restart must recover the
// wake (journal) and the relay ack must not precede the durable
// wake append. Peer + HAL mirror.
for (const [name, file, me] of [['peer', PEER, ME], ['HAL', HAL, 'HAL']]) {
  test(`F1 ${name}: buffered wake survives SIGKILL in coalesce window`,
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'uxcli-f1-'));
      seedState(dir, me);
      const msg = chatter(`f1-${name}-1`);
      const { server, rec, url } = await fakeRelay({ backlogMsg: msg });
      try {
        const child = spawn(process.execPath, [file, 'daemon'],
          { env: envFor(dir, url), stdio: ['ignore', 'pipe', 'pipe'] });
        // Wait until the message is inbox-appended (buffered), then
        // kill well inside the 750ms coalesce window.
        const inbox = join(dir, 'inbox.jsonl');
        assert.ok(await waitFor(() => existsSync(inbox)
          && readFileSync(inbox, 'utf8').includes(msg.msg_id)),
          'inbox append seen');
        const ackedBeforeWake = rec.acks.some(a => a.ids.includes(msg.msg_id));
        const wakeAtKill = existsSync(join(dir, 'wake.jsonl'))
          && readFileSync(join(dir, 'wake.jsonl'), 'utf8')
            .includes(msg.msg_id);
        child.kill('SIGKILL');
        await new Promise(r => child.on('close', r));
        assert.equal(ackedBeforeWake && !wakeAtKill, false,
          'ack must not precede durable wake append');
        // Restart: journal recovery appends the wake even though
        // the seen-set already contains the msg_id (redelivery
        // dedupes, so recovery is the only path back).
        const child2 = spawn(process.execPath, [file, 'daemon'],
          { env: envFor(dir, url), stdio: ['ignore', 'pipe', 'pipe'] });
        try {
          assert.ok(await waitFor(() => existsSync(join(dir, 'wake.jsonl'))
            && readFileSync(join(dir, 'wake.jsonl'), 'utf8')
              .includes(msg.msg_id)), 'wake recovered after restart');
          assert.ok(await waitFor(() =>
            rec.acks.some(a => a.ids.includes(msg.msg_id))),
            'ack lands after durable wake');
        } finally {
          child2.kill('SIGKILL');
          await new Promise(r => child2.on('close', r));
        }
      } finally { server.close(); }
    });
}

// F2: default cursor = processed marker (peek), commit only on
// next --ack/--after-line; unprocessed line is re-delivered.
test('F2 peer warm-wait default cursor peeks from processed marker',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uxcli-f2-'));
    writeFileSync(join(dir, 'wake.jsonl'),
      [1, 2, 3].map(i => JSON.stringify({ msg_id: `w${i}` })).join('\n')
      + '\n');
    writeFileSync(join(dir, 'processed-wake.json'), JSON.stringify({
      processed_lines: 2, wake_file_lines: 3, lines_dropped_total: 0 }));
    const { server, url } = await fakeRelay();
    try {
      // No --after-line: must return line 3, not skip to EOF.
      let r = await runCli(PEER, dir, url,
        ['warm-wait', '--timeout-ms', '2000']);
      let j = lastJson(r.stdout);
      assert.equal(j.timed_out, false);
      assert.deepEqual(j.lines.map(l => l.msg_id), ['w3']);
      assert.equal(j.cursor, 3);
      // Peek: marker unchanged until commit.
      let marker = JSON.parse(readFileSync(
        join(dir, 'processed-wake.json'), 'utf8'));
      assert.equal(marker.processed_lines, 2, 'peek must not commit');
      // Successor after crash (no commit) sees w3 again.
      r = await runCli(PEER, dir, url, ['warm-wait', '--timeout-ms', '2000']);
      j = lastJson(r.stdout);
      assert.deepEqual(j.lines.map(l => l.msg_id), ['w3']);
      // Commit via --ack <cursor_abs>: marker advances, next wait
      // times out at EOF.
      const ack = j.cursor_abs ?? j.cursor;
      r = await runCli(PEER, dir, url,
        ['warm-wait', '--timeout-ms', '300', '--ack', String(ack)]);
      j = lastJson(r.stdout);
      assert.equal(j.timed_out, true);
      marker = JSON.parse(readFileSync(
        join(dir, 'processed-wake.json'), 'utf8'));
      assert.equal(marker.processed_lines, 3, 'ack commits marker');
    } finally { server.close(); }
  });

test('F2 HAL warm-wait default cursor peeks from processed marker',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uxcli-f2h-'));
    writeFileSync(join(dir, 'wake.jsonl'),
      [1, 2].map(i => JSON.stringify({ msg_id: `h${i}` })).join('\n')
      + '\n');
    writeFileSync(join(dir, 'processed-wake.json'), JSON.stringify({
      processed_lines: 1, wake_file_lines: 2, lines_dropped_total: 0 }));
    const { server, url } = await fakeRelay();
    try {
      const r = await runCli(HAL, dir, url,
        ['warm-wait', '--timeout-ms', '2000']);
      const j = lastJson(r.stdout);
      assert.equal(j.timed_out, false);
      assert.deepEqual(j.lines.map(l => l.msg_id), ['h2']);
    } finally { server.close(); }
  });

// F2 lease: same-generation second worker refused while lease
// fresh + owner alive; newer generation takes over; expired or
// dead-owner lease is stealable.
test('F2 planWarmRegistration exclusive lease same-generation', () => {
  const now = 1_800_000_000_000;
  const first = planWarmRegistration(null,
    { generation: 5, lease_owner: 'pid:111' }, now);
  assert.equal(first.ok, true);
  assert.equal(first.warm.lease_owner, 'pid:111');
  const second = planWarmRegistration(first.warm,
    { generation: 5, lease_owner: 'pid:222',
      lease_owner_alive: true }, now + 1000);
  assert.equal(second.ok, false);
  assert.equal(second.error, 'warm-lease-held');
  const refresh = planWarmRegistration(first.warm,
    { generation: 5, lease_owner: 'pid:111',
      lease_owner_alive: true }, now + 1000);
  assert.equal(refresh.ok, true);
  const dead = planWarmRegistration(first.warm,
    { generation: 5, lease_owner: 'pid:222',
      lease_owner_alive: false }, now + 1000);
  assert.equal(dead.ok, true);
  assert.equal(dead.warm.lease_owner, 'pid:222');
  const newer = planWarmRegistration(first.warm,
    { generation: 6, lease_owner: 'pid:222',
      lease_owner_alive: true }, now + 1000);
  assert.equal(newer.ok, true);
  assert.equal(newer.warm.lease_owner, 'pid:222');
});

test('F2 peer registerWarm same-generation live lease refused via CLI',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uxcli-lease-'));
    const { server, url } = await fakeRelay();
    try {
      // Seed a fresh lease owned by this (live) test process.
      writeFileSync(join(dir, 'warm-responder.json'), JSON.stringify({
        generation: 7, parked_since: Date.now(),
        bound_at: Date.now() + 600_000, successor_ready: false,
        successor_generation: null, refreshed_at: Date.now(),
        lease_owner: `pid:${process.pid}`,
        lease_expires_at: Date.now() + 60_000 }));
      const r = await runCli(PEER, dir, url,
        ['warm-register', '--generation', '7']);
      assert.equal(r.code, 3);
      const j = lastJson(r.stdout);
      assert.equal(j.ok, false);
      assert.equal(j.error, 'warm-lease-held');
    } finally { server.close(); }
  });

// F6/F16: unknown verb / --help / help exit 2 with generated
// usage, no daemon; usage lists job-progress/blocked/done/
// release/review + daemon; HAL health is a verb, not a daemon.
for (const [name, file] of [['peer', PEER], ['HAL', HAL]]) {
  test(`F6/F16 ${name}: unknown/--help exit 2, generated usage`,
    async () => {
      const dir = mkdtempSync(join(tmpdir(), 'uxcli-f6-'));
      const { server, url } = await fakeRelay();
      try {
        for (const args of [['foo'], ['--help'], ['help'], []]) {
          const r = await runCli(file, dir, url, args);
          assert.equal(r.code, 2, `${name} ${args} exit`);
          const j = lastJson(r.stdout);
          assert.equal(j.ok, false);
          assert.ok(Array.isArray(j.verbs), 'verbs listed');
          for (const v of ['daemon', 'job-progress', 'job-blocked',
              'job-done', 'job-release', 'job-review', 'job-claim',
              'job-pull', 'job-push', 'warm-wait', 'reply', 'health'])
            assert.ok(j.verbs.includes(v), `${name} usage has ${v}`);
          assert.match(j.usage, /job-progress/);
          assert.match(j.usage, /job-blocked/);
        }
        const h = await runCli(file, dir, url, ['health']);
        assert.equal(h.code, 0, `${name} health exit`);
        assert.match(h.stdout, /fake/);
      } finally { server.close(); }
    });
}

// F15: reply to an id never polled locally resolves channel via
// GET /history?msg_id= and publishes there; unknown id hint does
// not misroute to #chat.
for (const [name, file] of [['peer', PEER], ['HAL', HAL]]) {
  test(`F15 ${name}: reply falls back to /history?msg_id=`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uxcli-f15-'));
    const meId = name === 'HAL' ? 'HAL' : 'agentpeer008@example.invalid';
    seedState(dir, meId);
    const orig = { msg_id: 'hist-1', group_id: 'g-hist-1',
      from: 'operator', to: null, channel: 'roost-dev',
      mentions: [meId], addressed_to: [meId], claim_free: true,
      ts: Date.now(), payload: { text: 'over here, for you' } };
    const { server, rec, url } = await fakeRelay({ historyMsg: orig });
    try {
      const r = await runCli(file, dir, url,
        ['reply', 'hist-1', 'answering in the right channel'],
        { AGENT_ID: meId });
      const j = lastJson(r.stdout);
      assert.equal(j.ok, true, r.stdout + r.stderr);
      assert.ok(rec.history.some(s => s.includes('msg_id=hist-1')),
        'history lookup made');
      assert.equal(rec.publishes.length, 1);
      assert.equal(rec.publishes[0].channel, 'roost-dev');
      assert.equal(rec.publishes[0].reply_to, 'hist-1');
      const bad = await runCli(file, dir, url,
        ['reply', 'nope-404', 'hi'], { AGENT_ID: meId });
      const bj = lastJson(bad.stdout);
      assert.equal(bj.ok, false);
      assert.doesNotMatch(String(bj.error), /use send --channel chat/);
      assert.match(String(bj.error), /history|not found|no message/i);
    } finally { server.close(); }
  });
}
