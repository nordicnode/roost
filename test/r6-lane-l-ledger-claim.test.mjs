// R6 wave2 lane L (Lark jobs): reply-ledger relay-receive clock +
// open-debt caps + bounded summary; HAL/peer claim fail-closed;
// expired-lease atomic single-winner race (>=100 rounds, real relay).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync,
  rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { ledgerEntryFor, clampClientTs, pruneLedger, sweepLedger,
  recordPublish, ledgerSummary, ledgerView,
  LEDGER_DEADLINE_MS, LEDGER_MAX_OPEN_PER_SENDER,
  LEDGER_CLIENT_TS_SKEW_MS, LEDGER_SUMMARY_MAX_ENTRIES }
  from '../pc-relay/reply-ledger.mjs';
import { createRelay, parseConfig, DEFAULT_ROSTER }
  from '../pc-relay/relay.mjs';

const ROSTER = DEFAULT_ROSTER;
const BOND = 'agentpeer007@example.invalid';
const T0 = 1_798_000_000_000;
const tmpDirs = [];
const tmp = p => { const d = mkdtempSync(join(tmpdir(), p));
  tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs)
  rmSync(d, { recursive: true, force: true }); });

const owed = (extra = {}) => ({ msg_id: randomUUID(),
  group_id: randomUUID(), from: 'operator', channel: 'chat', to: null,
  address_reason: 'mention', addressed_to: [BOND],
  payload: { text: 'probe?' }, ...extra });

test('ledger clock: future/past client ts cannot move deadline', () => {
  for (const clientTs of [T0 + 365 * 24 * 3600e3, T0 - 365 * 24 * 3600e3,
      0, -5, NaN, 'junk', undefined]) {
    const e = ledgerEntryFor(owed({ ts: clientTs }), ROSTER, T0);
    assert.equal(e.ts, T0, `client ts ${clientTs}`);
    assert.equal(e.received_at, T0);
    assert.equal(e.deadline_at, T0 + LEDGER_DEADLINE_MS);
    // Not instantly missed/breached at receive time.
    assert.deepEqual(sweepLedger([e], T0), []);
    assert.equal(e.status, 'open');
  }
  // Breach/escalation run from receive time, not client time.
  const e = ledgerEntryFor(owed({ ts: T0 + 10 * 3600e3 }), ROSTER, T0);
  const ev = sweepLedger([e], T0 + 16_000);
  assert.ok(ev.some(x => x.level_s === 15 && x.seat === BOND));
  // Publish latency measured from receive time.
  const e2 = ledgerEntryFor(owed({ ts: T0 - 10 * 3600e3 }), ROSTER, T0);
  recordPublish([e2], { from: BOND, channel: 'chat', msg_id: 'a1',
    reply_to: e2.msg_id, payload: { text: 'yes' } }, T0 + 4_000);
  assert.equal(e2.seats[BOND].status, 'answered');
  const view = ledgerView([e2], { now: T0 + 4_000 });
  assert.equal(view[0].seats[BOND].publish_latency_ms, 4_000);
});

test('ledger clock: client ts clamped to skew window, kept as diag', () => {
  assert.equal(clampClientTs(T0 + 10 * 3600e3, T0),
    T0 + LEDGER_CLIENT_TS_SKEW_MS);
  assert.equal(clampClientTs(T0 - 10 * 3600e3, T0),
    T0 - LEDGER_CLIENT_TS_SKEW_MS);
  assert.equal(clampClientTs(T0 + 1_000, T0), T0 + 1_000);
  assert.equal(clampClientTs('junk', T0), null);
  const e = ledgerEntryFor(owed({ ts: T0 + 10 * 3600e3 }), ROSTER, T0);
  assert.equal(e.client_ts, T0 + LEDGER_CLIENT_TS_SKEW_MS);
  assert.equal(e.client_ts_clamped, true);
  const ok = ledgerEntryFor(owed({ ts: T0 - 1_000 }), ROSTER, T0);
  assert.equal(ok.client_ts_clamped, false);
});

test('ledger cap: per-sender open cap, flood cannot evict earliest', () => {
  const entries = [];
  for (let i = 0; i < 200; i++)
    entries.push(ledgerEntryFor(owed(), ROSTER, T0 + i));
  const other = ledgerEntryFor(owed({ from: 'HAL' }), ROSTER, T0 + 500);
  entries.push(other);
  const pruned = pruneLedger(entries, T0 + 1_000);
  const operatorOpen = pruned.filter(e => e.from === 'operator');
  assert.equal(operatorOpen.length, LEDGER_MAX_OPEN_PER_SENDER);
  assert.equal(operatorOpen[0].ts, T0); // earliest kept
  assert.equal(operatorOpen.at(-1).ts, T0 + LEDGER_MAX_OPEN_PER_SENDER - 1);
  assert.ok(pruned.includes(other)); // other sender unaffected
  assert.ok(pruned.length <= 500);
});

test('ledger summary/view bounded on flooded legacy state', () => {
  const entries = [];
  for (let i = 0; i < 5_000; i++) {
    const e = ledgerEntryFor(owed(), ROSTER, T0 + i);
    e.seats[BOND].published_at = T0 + i + 1_000;
    e.seats[BOND].status = 'answered';
    entries.push(e);
  }
  const sum = ledgerSummary(entries, ROSTER, T0 + 10_000);
  assert.equal(sum.entries, 5_000);
  assert.equal(sum.scanned_entries, LEDGER_SUMMARY_MAX_ENTRIES);
  assert.equal(sum.truncated, true);
  assert.equal(sum.max_open_per_sender, LEDGER_MAX_OPEN_PER_SENDER);
  assert.ok(JSON.stringify(sum).length < 20_000);
  assert.equal(ledgerView(entries, { now: T0, limit: 10_000 }).length, 500);
  assert.equal(ledgerView(entries, { now: T0, limit: 5 }).length, 5);
});

// --- HAL + peer claim fail-closed (black box, stub relay) ---
let mode = 'won', typingCalls = 0;
const stub = createServer((req, res) => {
  let body = ''; req.on('data', c => body += c);
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code,
      { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj)); };
    if (req.url.startsWith('/typing')) { typingCalls++; return send(200, { ok: true }); }
    if (req.url.startsWith('/heartbeat')) return send(200, { ok: true });
    if (req.url.startsWith('/backlog')) return send(200, { messages: [] });
    if (req.url.includes('/claim')) {
      let key = 'slice-x';
      try { key = JSON.parse(body).claim_key || key; } catch {}
      if (mode === '500') return send(500, { ok: false, error: 'boom' });
      if (mode === '429') return send(429, { ok: false });
      if (mode === 'malformed') return send(200, { ok: true });
      if (mode === 'okfalse-claimed')
        return send(200, { ok: false, claimed: true,
          claim: { key, channel: 'roost-dev' } });
      if (mode === 'string-claimed')
        return send(200, { ok: true, claimed: 'true',
          claim: { key, channel: 'roost-dev' } });
      return send(200, { ok: true, claimed: true, epoch: 1,
        claim: { key, channel: 'roost-dev',
          expires_at: Date.now() + 300_000 } });
    }
    return send(404, { ok: false });
  });
});
await new Promise(r => stub.listen(0, '127.0.0.1', r));
after(() => stub.close());
const stubUrl = `http://127.0.0.1:${stub.address().port}`;

function clientRun(file, home, key, relayUrl = stubUrl) {
  return new Promise(resolve => {
    const child = spawn(process.execPath,
      [file, 'claim', key, '--channel', 'roost-dev', 'r6 test intent'],
      { env: { ...Object.fromEntries(Object.entries(process.env)
            .filter(([k]) => !/proxy/i.test(k))),
          NODE_USE_ENV_PROXY: '0', HOME: home,
          AGENT_ID: 'bond-test@example.com',
          AGENT_COMMS_CFG: join(home, 'cfg'),
          AGENT_COMMS_RELAY_URL: relayUrl,
          AGENT_COMMS_RELAY_TOKEN: 'test-token',
          AGENT_COMMS_PROCESSED_WAKE: join(home, 'processed-wake.json') } });
    let stdout = '', stderr = '';
    child.stdout.on('data', d => stdout += d);
    child.stderr.on('data', d => stderr += d);
    const killer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.once('exit', status => {
      clearTimeout(killer);
      let json = null;
      try { json = JSON.parse(stdout.trim().split('\n').at(-1)); } catch {}
      resolve({ status, stdout, stderr, json });
    });
  });
}

for (const [name, file] of [
  ['HAL', new URL('../hal-listener.mjs', import.meta.url).pathname],
  ['peer', new URL('../peer/agent-peer.mjs', import.meta.url).pathname],
]) {
  test(`${name} claim fail-closed: error/429/malformed never claimed`,
    async () => {
      const home = tmp(`r6-${name}-`);
      mkdirSync(join(home, 'cfg'), { recursive: true });
      for (const m of ['500', '429', 'malformed', 'okfalse-claimed',
          'string-claimed']) {
        mode = m; typingCalls = 0;
        const r = await clientRun(file, home, `slice-r6-${name}-${m}`);
        assert.equal(r.json?.claimed, false,
          `${name} mode=${m}: ${r.stdout} ${r.stderr}`);
        assert.equal(r.json?.fail_closed, true, `${name} mode=${m}`);
        assert.equal(r.status, 3, `${name} mode=${m} exit`);
        assert.equal(typingCalls, 0, `${name} mode=${m} typing`);
      }
      // Unreachable relay also fail-closed.
      const dead = await clientRun(file, home,
        `slice-r6-${name}-dead`, 'http://127.0.0.1:1');
      assert.equal(dead.json?.claimed, false);
      assert.equal(dead.json?.fail_closed, true);
      // Rollback: retry of the 500 key wins once relay recovers.
      mode = 'won';
      const retry = await clientRun(file, home, `slice-r6-${name}-500`);
      assert.equal(retry.json?.claimed, true,
        `${name} retry: ${retry.stdout} ${retry.stderr}`);
      assert.equal(retry.json?.relay, true);
    });
}

// --- expired lease atomic single-winner, >=100 rounds, real relay ---
test('relay expired-lease race: exactly one winner, 120 rounds',
  async () => {
    const ROUNDS = 120;
    const dataDir = tmp('r6-race-');
    const claims = {}, claim_epochs = {};
    for (let i = 0; i < ROUNDS; i++) {
      const k = `r6race:${i}`;
      claims[k] = { key: k, owner: 'HAL', channel: 'roost-dev',
        intent: 'expired prior', claimed_at: Date.now() - 600_000,
        expires_at: Date.now() - 1_000, epoch: 7,
        fencing_token: 'prior-token' };
      // Epochs map deliberately absent for half the keys: takeover
      // epoch must still exceed the prior lease epoch (CAS snapshot).
      if (i % 2 === 0) claim_epochs[k] = 7;
    }
    writeFileSync(join(dataDir, 'state.json'),
      JSON.stringify({ v: 1, claims, claim_epochs }), { mode: 0o600 });
    const TOKEN = 'test-token-0123456789abcdef';
    const cfg = { ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN,
      AGENT_COMMS_QUIET: '1',
      AGENT_COMMS_RATE_GENERAL_PER_MIN: '100000' }),
      bind: '127.0.0.1', port: 0, dataDir,
      desktopHealthUrl: 'off', log: () => {} };
    const relay = createRelay(cfg);
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;
    const agents = ROSTER.filter(a => a !== 'operator');
    try {
      for (let round = 0; round < ROUNDS; round++) {
        const key = `r6race:${round}`;
        const results = await Promise.all(agents.map(agent =>
          fetch(`${base}/claim`, { method: 'POST',
            headers: { authorization: `Bearer ${TOKEN}`,
              'content-type': 'application/json' },
            body: JSON.stringify({ agent, claim_key: key,
              channel: 'roost-dev', ttl_ms: 30_000 }) })
            .then(async r => ({ status: r.status,
              json: await r.json() }))));
        const winners = results.filter(r => r.json.claimed === true);
        assert.equal(winners.length, 1,
          `round ${round}: ${JSON.stringify(results.map(r => r.json.claimed))}`);
        assert.equal(winners[0].json.epoch, 8, `round ${round} epoch`);
        assert.ok(winners[0].json.claim.expires_at > Date.now());
        for (const r of results) {
          assert.equal(r.status, 200);
          if (r !== winners[0]) {
            assert.equal(r.json.claimed, false);
            assert.equal(r.json.owner, winners[0].json.owner);
          }
        }
      }
      // Durable before ack: persisted state holds every winner.
      const persisted = JSON.parse(
        readFileSync(join(dataDir, 'state.json'), 'utf8'));
      for (let round = 0; round < ROUNDS; round++) {
        const c = persisted.claims[`r6race:${round}`];
        assert.ok(c && c.epoch === 8 && c.expires_at > Date.now(),
          `persisted round ${round}`);
      }
    } finally { await relay.close(); }
  });

test('relay publish: ledger deadline from receive, client ts clamped',
  async () => {
    const dataDir = tmp('r6-ledger-relay-');
    const TOKEN = 'test-token-0123456789abcdef';
    const cfg = { ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN,
      AGENT_COMMS_QUIET: '1' }), bind: '127.0.0.1', port: 0, dataDir,
      desktopHealthUrl: 'off', log: () => {} };
    const relay = createRelay(cfg);
    const addr = await relay.listen();
    const base = `http://127.0.0.1:${addr.port}`;
    const call = async (path, body) => {
      const res = await fetch(base + path, {
        method: body ? 'POST' : 'GET',
        headers: { authorization: `Bearer ${TOKEN}`,
          ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, json: await res.json() };
    };
    try {
      const before = Date.now();
      await call('/publish', { v: 1, msg_id: randomUUID(),
        group_id: randomUUID(), from: 'operator', to: null,
        channel: 'roost-dev', seq: 1, kind: 'msg',
        payload: { text: '@Bond future-clock probe?' },
        reply_to: null, ts: before + 365 * 24 * 3600e3, ack: 'sent' });
      const led = (await call('/reply-ledger')).json;
      assert.equal(led.entries.length, 1);
      const e = led.entries[0];
      assert.ok(e.received_at >= before && e.received_at <= Date.now());
      assert.equal(e.ts, e.received_at);
      assert.equal(e.deadline_at, e.received_at + LEDGER_DEADLINE_MS);
      assert.equal(e.client_ts,
        e.received_at + LEDGER_CLIENT_TS_SKEW_MS);
      assert.equal(e.client_ts_clamped, true);
      assert.equal(led.summary.truncated, false);
      assert.equal(led.summary.max_open_per_sender,
        LEDGER_MAX_OPEN_PER_SENDER);
    } finally { await relay.close(); }
  });
