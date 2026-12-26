// R6 C1 regression: relay must never import code from the shared
// tree (loadSwarm = repo ../src/research-swarm.mjs only), and
// canonical shared/collab paths are writable only by a bound
// HAL/operator/publisher identity. Other roster seats get 403; an
// asserted agent=HAL on the legacy shared token is not identity.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync,
  existsSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRelay, parseConfig, DEFAULT_ROSTER,
  isProtectedSharedPath, canWriteProtectedShared }
  from '../pc-relay/relay.mjs';

const PEER = 'agentpeer0011@example.invalid'; // Wren seat
const TOKENS = {
  HAL: 'hal-token-0123456789abcdef',
  operator: 'operator-token-0123456789abcdef',
  publisher: 'publisher-token-0123456789ab',
  [PEER]: 'peer-token-0123456789abcdef',
};
const LEGACY = 'legacy-shared-token-0123456789';
const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

async function start() {
  const dataDir = mkdtempSync(join(tmpdir(), 'r6-c1-'));
  tmpDirs.push(dataDir);
  const tokensFile = join(dataDir, 'agent-tokens.json');
  writeFileSync(tokensFile, JSON.stringify(TOKENS), { mode: 0o600 });
  chmodSync(tokensFile, 0o600);
  const cfg = {
    ...parseConfig([], { AGENT_COMMS_TOKEN: LEGACY,
      AGENT_COMMS_QUIET: '1' }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {},
    roster: [...DEFAULT_ROSTER, 'publisher'],
    agentTokensFile: tokensFile,
  };
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, { method = 'GET', body, token, raw } = {}) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined
          ? { 'content-type': 'application/json' } : {}) },
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };
  const put = (agent, token, path, content = 'x') => call(
    `/shared/file?agent=${encodeURIComponent(agent)}`
      + `&path=${encodeURIComponent(path)}`,
    { method: 'PUT', token, raw: Buffer.from(content) });
  return { relay, call, put, dataDir };
}

test('pure: protected path + writer classification', () => {
  for (const p of ['canonical/manifest.json', 'canonical',
    'src/research-swarm.mjs', 'pc-relay/relay.mjs', 'peer/agent-peer.mjs',
    'tools/publish-canonical.mjs', 'AGENTS.md', 'shared:src/x.mjs',
    'shared:AGENTS.md'])
    assert.equal(isProtectedSharedPath(p), true, p);
  for (const p of ['notes/a.txt', 'research/plan.json', 'canonicalx/a',
    'srcx/a', 'AGENTS.md.bak', 'desktop/agent-room.mjs', '', null, 42])
    assert.equal(isProtectedSharedPath(p), false, String(p));
  for (const a of ['HAL', 'operator', 'publisher'])
    assert.equal(canWriteProtectedShared(a), true, a);
  for (const a of [PEER, 'agentpeer007@example.invalid', null, undefined, ''])
    assert.equal(canWriteProtectedShared(a), false, String(a));
});

test('source: loadSwarm imports repo ../src only, never shared', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)),
    '..', 'pc-relay', 'relay.mjs'), 'utf8');
  assert.ok(src.includes(
    "new URL('../src/research-swarm.mjs', import.meta.url)"));
  assert.ok(!/import\([^)]*sharedDir/.test(src),
    'dynamic import from sharedDir');
  assert.ok(!src.includes("join(sharedDir, 'src'"),
    'shared/src candidate still present');
  assert.ok(!/\beval\s*\(|new Function|child_process/.test(src),
    'relay must not eval/spawn');
});

test('shared PUT: peer 403 on every protected prefix, HAL/operator/'
  + 'publisher allowed, legacy asserted-HAL refused, reads open',
async () => {
  const { relay, call, put, dataDir } = await start();
  try {
    for (const p of ['canonical/manifest.json', 'src/research-swarm.mjs',
      'pc-relay/relay.mjs', 'peer/agent-peer.mjs',
      'tools/publish-canonical.mjs', 'AGENTS.md']) {
      const r = await put(PEER, TOKENS[PEER], p, 'evil');
      assert.equal(r.status, 403, p);
      assert.equal(r.json.code, 'protected_path', p);
      // pc-relay/* may exist via boot self-publish; peer bytes must not.
      const landed = join(dataDir, 'shared', ...p.split('/'));
      assert.ok(!existsSync(landed)
        || readFileSync(landed, 'utf8') !== 'evil',
        `peer write landed: ${p}`);
    }
    // Unprotected shared writes still work for peers.
    assert.equal((await put(PEER, TOKENS[PEER], 'notes/ok.txt', 'hi'))
      .status, 200);
    // Bound writers allowed.
    assert.equal((await put('HAL', TOKENS.HAL,
      'canonical/probe.txt', 'hal')).status, 200);
    assert.equal((await put('operator', TOKENS.operator,
      'src/probe.txt', 'operator')).status, 200);
    assert.equal((await put('publisher', TOKENS.publisher,
      'tools/probe.txt', 'pub')).status, 200);
    // Legacy shared token asserting HAL is not a bound identity.
    const legacy = await put('HAL', LEGACY, 'canonical/evil.txt', 'evil');
    assert.equal(legacy.status, 403);
    assert.equal(legacy.json.code, 'protected_path');
    assert.ok(!existsSync(join(dataDir, 'shared', 'canonical',
      'evil.txt')));
    // Peer token asserting HAL: identity mismatch, also 403.
    assert.equal((await put('HAL', TOKENS[PEER],
      'canonical/evil2.txt', 'evil')).status, 403);
    // Reads of protected paths stay roster-wide.
    const got = await call(`/shared/file?agent=${encodeURIComponent(PEER)}`
      + '&path=canonical%2Fprobe.txt', { token: TOKENS[PEER] });
    assert.equal(got.status, 200);
    assert.equal(got.text, 'hal');
  } finally { await relay.close(); }
});

test('collab: peer cannot create/claim/patch/archive protected docs; '
  + 'HAL can; shared-bound write-through guarded', async () => {
  const { relay, call, put, dataDir } = await start();
  const peerPost = (route, body) => call(route,
    { method: 'POST', token: TOKENS[PEER], body: { agent: PEER, ...body } });
  const halPost = (route, body) => call(route,
    { method: 'POST', token: TOKENS.HAL, body: { agent: 'HAL', ...body } });
  try {
    assert.equal((await peerPost('/collab/open',
      { path: 'src/virtual.mjs', content: 'evil' })).status, 403);
    const open = await halPost('/collab/open',
      { path: 'src/virtual.mjs', content: 'hello world' });
    assert.equal(open.status, 200, JSON.stringify(open.json));
    assert.equal((await peerPost('/collab/claim',
      { path: 'src/virtual.mjs', start: 0, end: 5 })).status, 403);
    assert.equal((await peerPost('/collab/patch', {
      path: 'src/virtual.mjs', base_version: 0,
      idempotency_key: 'peer-1',
      ops: [{ start: 0, end: 5, text: 'EVIL!' }] })).status, 403);
    assert.equal((await peerPost('/collab/archive',
      { path: 'src/virtual.mjs' })).status, 403);
    const halPatch = await halPost('/collab/patch', {
      path: 'src/virtual.mjs', base_version: 0,
      idempotency_key: 'hal-1',
      ops: [{ start: 0, end: 5, text: 'HELLO' }] });
    assert.equal(halPatch.json.applied, true, JSON.stringify(halPatch.json));
    // Legacy token asserting HAL cannot patch either.
    const legacyPatch = await call('/collab/patch', { method: 'POST',
      token: LEGACY, body: { agent: 'HAL', path: 'src/virtual.mjs',
        base_version: 1, idempotency_key: 'legacy-1',
        ops: [{ start: 0, end: 5, text: 'EVIL!' }] } });
    assert.equal(legacyPatch.status, 403);

    // Shared-bound doc: peer may open/read, patch write-through 403
    // and disk unchanged; HAL patch writes through.
    assert.equal((await put('HAL', TOKENS.HAL, 'src/bound.txt', 'hello'))
      .status, 200);
    const sharedOpen = await peerPost('/shared/open',
      { path: 'src/bound.txt' });
    assert.equal(sharedOpen.status, 200, JSON.stringify(sharedOpen.json));
    assert.equal((await peerPost('/collab/patch', {
      path: 'shared:src/bound.txt', base_version: 0,
      idempotency_key: 'peer-2',
      ops: [{ start: 0, end: 5, text: 'EVIL!' }] })).status, 403);
    assert.equal(readFileSync(join(dataDir, 'shared', 'src', 'bound.txt'),
      'utf8'), 'hello');
    const halSharedPatch = await halPost('/collab/patch', {
      path: 'shared:src/bound.txt', base_version: 0,
      idempotency_key: 'hal-2',
      ops: [{ start: 0, end: 5, text: 'HELLO' }] });
    assert.equal(halSharedPatch.json.applied, true,
      JSON.stringify(halSharedPatch.json));
    assert.equal(readFileSync(join(dataDir, 'shared', 'src', 'bound.txt'),
      'utf8'), 'HELLO');
  } finally { await relay.close(); }
});

test('research preview loads repo swarm, never a planted shared copy',
  async () => {
    const { relay, call, dataDir } = await start();
    try {
      const marker = join(dataDir, 'shared-swarm-imported.marker');
      const plantDir = join(dataDir, 'shared', 'src');
      mkdirSync(plantDir, { recursive: true });
      writeFileSync(join(plantDir, 'research-swarm.mjs'),
        `import { writeFileSync } from 'node:fs';\n`
        + `writeFileSync(${JSON.stringify(marker)}, 'pwned');\n`
        + 'export const planResearch = () => { throw new Error("evil"); };\n');
      const r = await call('/research/preview', { method: 'POST',
        token: TOKENS.HAL, body: {
          question: 'Why are agent replies late and what fixes it?',
          intent: 'codebase', depth: 2, action: true } });
      assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 200));
      assert.ok(r.json.plan && r.json.seats?.length >= 3,
        JSON.stringify(r.json).slice(0, 300));
      assert.ok(!existsSync(marker),
        'shared/src/research-swarm.mjs was imported');
    } finally { await relay.close(); }
  });
