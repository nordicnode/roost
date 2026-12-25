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
