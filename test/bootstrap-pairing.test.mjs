// Bootstrap pairing: owner mints a one-time code locally on the PC,
// Roost Space backend redeems it server-side for the relay credential.
// The literal token never passes through an agent's tool args/context.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createRelay, parseConfig, mintBootstrapCode, redeemBootstrapCode,
  BOOTSTRAP_TTL_MS,
} from '../pc-relay/relay.mjs';

const TOKEN = 'test-token-0123456789abcdef';
const tmp = () => mkdtempSync(join(tmpdir(), 'roost-bootstrap-'));

test('mint stores only a hash, 0600, with 10-minute expiry', () => {
  const dir = tmp();
  const now = 1_000_000;
  const { code, expiresAt } = mintBootstrapCode(dir, now);
  assert.match(code, /^ROOST-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}$/);
  assert.equal(expiresAt, now + BOOTSTRAP_TTL_MS);
  const path = join(dir, 'bootstrap.json');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const stored = readFileSync(path, 'utf8');
  assert.ok(!stored.includes(code.replaceAll('-', '')));
  assert.ok(!stored.includes(TOKEN));
});

test('redeem is single-use and normalization-tolerant', () => {
  const dir = tmp();
  const { code } = mintBootstrapCode(dir);
  assert.equal(redeemBootstrapCode(dir, code.toLowerCase()).ok, true);
  assert.equal(existsSync(join(dir, 'bootstrap.json')), false);
  assert.equal(redeemBootstrapCode(dir, code).ok, false);
});

test('wrong codes burn attempts; 5th failure consumes the code', () => {
  const dir = tmp();
  const { code } = mintBootstrapCode(dir);
  for (let i = 0; i < 5; i++)
    assert.equal(redeemBootstrapCode(dir, 'ROOST-WRONG-WRONG-WRONG').ok, false);
  assert.equal(existsSync(join(dir, 'bootstrap.json')), false);
  assert.equal(redeemBootstrapCode(dir, code).ok, false);
});

test('expired code is refused and consumed; new mint replaces old', () => {
  const dir = tmp();
  const first = mintBootstrapCode(dir, 0);
  assert.equal(
    redeemBootstrapCode(dir, first.code, BOOTSTRAP_TTL_MS + 1).ok, false);
  const a = mintBootstrapCode(dir);
  const b = mintBootstrapCode(dir);
  assert.equal(redeemBootstrapCode(dir, a.code).ok, false);
  assert.equal(redeemBootstrapCode(dir, b.code).ok, true);
});

test('HTTP redeem returns credential once, unauthenticated, then 403', async () => {
  const dataDir = tmp();
  const cfg = {
    ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {},
  };
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const redeem = code => fetch(`${base}/bootstrap/redeem`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  try {
    const { code } = mintBootstrapCode(dataDir);
    const bad = await redeem('ROOST-WRONG-WRONG-WRONG');
    assert.equal(bad.status, 403);
    assert.ok(!(await bad.text()).includes(TOKEN));
    const ok = await redeem(code);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.paired, true);
    assert.equal(body.credential, TOKEN);
    const again = await redeem(code);
    assert.equal(again.status, 403);
    assert.ok(!(await again.text()).includes(TOKEN));
    const get = await fetch(`${base}/bootstrap/redeem`);
    assert.equal(get.status, 405);
  } finally { await relay.close(); }
});

// --- hosted 401 root fix (2026-12-26): per-seat provisioning ---
// Nine's hosted cutover 401'd because requireAgentTokens rejects
// the Space backend's legacy shared credential and seatless
// bootstrap redeem was disabled in require mode. Seat codes and
// the allowlisted exchange provision per-agent tokens instead;
// the shared credential still gets no API access in require mode.
import { writeFileSync, chmodSync } from 'node:fs';
const NINE = 'agentpeer009@example.invalid';
const LARK = 'gjlg@example.invalid';
const NINE_TOKEN = 'nine-agent-token-0123456789';
const LARK_TOKEN = 'lark-agent-token-0123456789';

async function requireModeRelay(extraEnv = {}) {
  const dataDir = tmp();
  const tokensFile = join(dataDir, 'agent-tokens.json');
  writeFileSync(tokensFile, JSON.stringify({
    [NINE]: NINE_TOKEN, [LARK]: LARK_TOKEN }), { mode: 0o600 });
  chmodSync(tokensFile, 0o600);
  const cfg = {
    ...parseConfig([], {
      AGENT_COMMS_TOKEN: TOKEN,
      AGENT_COMMS_AGENT_TOKENS_FILE: tokensFile,
      AGENT_COMMS_REQUIRE_AGENT_TOKENS: '1',
      ...extraEnv }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {},
  };
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  return { relay, dataDir, base: `http://127.0.0.1:${addr.port}` };
}
const post = (base, path, body, headers = {}) => fetch(base + path, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

test('seat code redeems for that seat token under require mode', async () => {
  const { relay, dataDir, base } = await requireModeRelay();
  try {
    const { code } = mintBootstrapCode(dataDir, Date.now(), NINE);
    // Wrong seat slot: refused, code NOT consumed.
    const wrong = await post(base, '/bootstrap/redeem',
      { code, agent: LARK });
    assert.equal(wrong.status, 403);
    assert.ok(!(await wrong.text()).includes(NINE_TOKEN));
    const ok = await post(base, '/bootstrap/redeem',
      { code, agent: NINE });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.agent, NINE);
    assert.equal(body.credential, NINE_TOKEN);
    // Single-use, and the seat token actually authenticates bound.
    assert.equal((await post(base, '/bootstrap/redeem',
      { code, agent: NINE })).status, 403);
    const beat = await post(base, '/heartbeat',
      { agent: NINE, client: 'hosted' },
      { authorization: `Bearer ${NINE_TOKEN}` });
    assert.equal(beat.status, 200);
    // Bound to Nine only: asserting Lark with Nine's token refuses.
    const spoof = await post(base, '/heartbeat',
      { agent: LARK, client: 'hosted' },
      { authorization: `Bearer ${NINE_TOKEN}` });
    assert.equal(spoof.status, 403);
  } finally { await relay.close(); }
});

test('seatless code and shared token stay refused in require mode', async () => {
  const { relay, dataDir, base } = await requireModeRelay();
  try {
    const { code } = mintBootstrapCode(dataDir);
    const r = await post(base, '/bootstrap/redeem', { code });
    assert.equal(r.status, 501);
    assert.ok(!(await r.text()).includes(TOKEN));
    // The 2026-12-26 failure shape: hosted heartbeat on the shared
    // credential is still a hard 401, not a silent legacy pass.
    const beat = await post(base, '/heartbeat',
      { agent: NINE, client: 'hosted' },
      { authorization: `Bearer ${TOKEN}` });
    assert.equal(beat.status, 401);
  } finally { await relay.close(); }
});

test('hosted exchange: allowlisted seats only, header + shared credential', async () => {
  const { relay, base } = await requireModeRelay({
    ROOST_HOSTED_EXCHANGE_AGENTS: `${NINE},${LARK}` });
  try {
    const exch = (agent, headers) => post(base, '/bootstrap/exchange',
      { agent }, headers);
    const good = { authorization: `Bearer ${TOKEN}`,
      'x-roost-hosted-exchange': '1' };
    const ok = await exch(LARK, good);
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.agent, LARK);
    assert.equal(body.credential, LARK_TOKEN);
    // No explicit hosted header: refused, no credential leaked.
    const noHeader = await exch(NINE,
      { authorization: `Bearer ${TOKEN}` });
    assert.equal(noHeader.status, 403);
    assert.ok(!(await noHeader.text()).includes(NINE_TOKEN));
    // Wrong credential: 401.
    assert.equal((await exch(NINE, {
      authorization: 'Bearer not-the-shared-credential',
      'x-roost-hosted-exchange': '1' })).status, 401);
    // A seat token is not the shared credential: cannot exchange.
    assert.equal((await exch(LARK, {
      authorization: `Bearer ${NINE_TOKEN}`,
      'x-roost-hosted-exchange': '1' })).status, 401);
    // Non-allowlisted seat: refused even with the shared credential.
    const other = await exch('HAL', good);
    assert.equal(other.status, 403);
  } finally { await relay.close(); }
});

test('hosted exchange disabled by default (no allowlist)', async () => {
  const { relay, base } = await requireModeRelay();
  try {
    const r = await post(base, '/bootstrap/exchange', { agent: NINE },
      { authorization: `Bearer ${TOKEN}`,
        'x-roost-hosted-exchange': '1' });
    assert.equal(r.status, 501);
    assert.ok(!(await r.text()).includes(NINE_TOKEN));
  } finally { await relay.close(); }
});

test('CLI bootstrap-code --agent Nine mints a seat code; bad seat refuses', async () => {
  const { execFileSync } = await import('node:child_process');
  const dir = tmp();
  const relayPath = new URL('../pc-relay/relay.mjs', import.meta.url).pathname;
  const out = execFileSync(process.execPath,
    [relayPath, 'bootstrap-code', '--agent', 'Nine',
      '--data-dir', dir], { encoding: 'utf8' });
  assert.match(out, /^ROOST-[A-Z2-9]{5}-[A-Z2-9]{5}-[A-Z2-9]{5}\n/);
  assert.match(out, /for Nine/);
  const record = JSON.parse(readFileSync(join(dir, 'bootstrap.json'), 'utf8'));
  assert.equal(record.agent, NINE);
  assert.throws(() => execFileSync(process.execPath,
    [relayPath, 'bootstrap-code', '--agent', 'Nobody',
      '--data-dir', dir], { encoding: 'utf8', stdio: 'pipe' }));
});
