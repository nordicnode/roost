// Canonical self-publish regression (2026-12-25): relay boot mirrors
// deployed pc-relay files into shared/pc-relay/* hash-exact, so the
// shared tree can never again serve stale relay source. Desktop leg
// is source-pinned (boot PUT with CAS) — live proof on PC restart.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';
import { desktopVersion } from './helpers/hygiene.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const sha = p => createHash('sha256').update(readFileSync(p)).digest('hex');
const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

test('relay boot self-publishes pc-relay surfaces hash-exact', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-canon-'));
  dirs.push(dir);
  // Pre-seed a stale mirror: boot must overwrite it, not keep it.
  const { mkdirSync } = await import('node:fs');
  mkdirSync(join(dir, 'data', 'shared', 'pc-relay'), { recursive: true });
  writeFileSync(join(dir, 'data', 'shared', 'pc-relay', 'relay.mjs'), 'STALE');
  const tokensFile = join(dir, 'agent-tokens.json');
  writeFileSync(tokensFile, JSON.stringify({ HAL: 'hal-token-0123456789abcdef0001' }),
    { mode: 0o600 });
  const cfg = parseConfig([], { AGENT_COMMS_QUIET: '1' });
  Object.assign(cfg, { bind: '127.0.0.1', port: 0,
    dataDir: join(dir, 'data'), token: 'shared-token-0123456789abcdef',
    agentTokensFile: tokensFile, requireAgentTokens: true,
    roster: ['operator', 'HAL'], desktopHealthUrl: 'off', log: () => {} });
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  try {
    for (const name of ['relay.mjs', 'jobs-api.mjs', 'forge-lite.mjs']) {
      assert.equal(
        sha(join(dir, 'data', 'shared', 'pc-relay', name)),
        sha(join(ROOT, 'pc-relay', name)), name);
    }
    const r = await fetch(
      `http://127.0.0.1:${addr.port}/shared/tree?agent=HAL&path=pc-relay`,
      { headers: { authorization: 'Bearer hal-token-0123456789abcdef0001' } });
    assert.equal(r.status, 200);
    const entry = (await r.json()).entries
      .find(e => e.path === 'pc-relay/relay.mjs');
    assert.equal(entry.sha256, sha(join(ROOT, 'pc-relay', 'relay.mjs')));
  } finally {
    await relay.close?.().catch(() => {});
  }
});

test('desktop boot self-publish is wired with CAS', () => {
  const desk = readFileSync(join(ROOT, 'desktop', 'agent-room.mjs'), 'utf8');
  assert.match(desk, /canonical self-publish/);
  assert.match(desk, /desktop\/agent-room\.mjs/);
  assert.match(desk, /if-match/);
  assert.ok(desk.includes(`UI_VERSION = '${desktopVersion()}'`));
});
