// Exact client version in People (Operator 2026-12-25 13:53 PST):
// presence reports the running build (startup hash / semantic
// version), relay compares with canonical/manifest.json, plain
// Current / Outdated / Version stale / No version reported. A
// heartbeat with no version report must never refresh an old one
// into looking current — that stale-reporting lie is the root bug.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync }
  from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';
import { SURFACES, versionOf } from '../tools/publish-canonical.mjs';
import { generateKeyPairSync } from 'node:crypto';
import { signCanonicalManifest, canonicalTreeHash }
  from '../pc-relay/operator-signing.mjs';
import { androidVersion, desktopVersion } from './helpers/hygiene.mjs';
// R6 C2: canonical expectations only count from an operator-signed
// manifest; ephemeral keypair injected as the operator roster.
const opKeys = generateKeyPairSync('ed25519');
const OP_PUB = opKeys.publicKey.export({ type: 'spki', format: 'pem' });
const OP_PRIV = opKeys.privateKey.export({ type: 'pkcs8', format: 'pem' });

const TOKEN = 'test-token-0123456789abcdef';
const P007 = 'agentpeer007@example.invalid';
const P008 = 'agentpeer008@example.invalid';
const H = c => c.repeat(64); // fake full sha256 hex
const CANON = {
  peer_sha256: H('a'), charter_sha256: H('b'), hal_sha256: H('c'),
  desktop_sha256: H('d'), hosted_sha256: H('e'),
  android_sha256: H('f'),
  desktop_version: '2026-12-25-roost-84',
  android_version: '0.4.17', hosted_version: 'hosted-2026-12-25-1',
  relay_version: '2026-12-25-roost-72',
  published_at: '2026-12-25T22:00:00.000Z',
};
const CANON_FILES = [{ path: 'peer/agent-peer.mjs', sha256: H('a'), size: 1 },
  { path: 'AGENTS.md', sha256: H('b'), size: 1 }];
const signCanon = m => signCanonicalManifest(OP_PRIV, {
  kind: 'roost-canonical-manifest/1', epoch: 4, ...m,
  files: CANON_FILES, tree_sha256: canonicalTreeHash(CANON_FILES) });
const tmpDirs = [];
after(() => {
  for (const d of tmpDirs) rmSync(d, { recursive: true, force: true });
});

async function start({ manifest = CANON, dataDir } = {}) {
  dataDir ??= mkdtempSync(join(tmpdir(), 'client-ver-'));
  if (!tmpDirs.includes(dataDir)) tmpDirs.push(dataDir);
  if (manifest) {
    mkdirSync(join(dataDir, 'shared', 'canonical'), { recursive: true });
    writeFileSync(join(dataDir, 'shared', 'canonical', 'manifest.json'),
      JSON.stringify(signCanon(manifest)));
  }
  const cfg = { ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {},
    operatorPublicKeyPem: OP_PUB };
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, body) => {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${TOKEN}`,
        ...(body === undefined ? {}
          : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
  };
  const beat = (agent, client_info, client) =>
    call('/heartbeat', { agent, client, client_info });
  const presence = async agent =>
    (await call(`/presence?agent=${encodeURIComponent(agent)}`)).json;
  return { relay, call, beat, presence, dataDir };
}

test('current peer + charter reads current with exact hashes', async () => {
  const { relay, beat, presence } = await start();
  try {
    await beat(P007, { kind: 'peer', client_hash: H('a'),
      peer_hash: H('a'), daemon_hash: H('a'), charter_hash: H('b'),
      started_at: Date.now() - 60_000 }, 'peer');
    const p = await presence(P007);
    assert.equal(p.version_state, 'current');
    assert.equal(p.outdated, false);
    assert.equal(p.client_info.client_hash, H('a'));
    assert.equal(p.clients.peer.charter_hash, H('b'));
    assert.ok(p.client_info.reported_at > 0);
    assert.equal(p.canonical.peer_sha256, H('a'));
  } finally { await relay.close(); }
});

test('outdated peer and outdated charter are named separately', async () => {
  const { relay, beat, presence } = await start();
  try {
    await beat(P007, { kind: 'peer', client_hash: H('9'),
      charter_hash: H('b') }, 'peer');
    let p = await presence(P007);
    assert.equal(p.version_state, 'outdated');
    assert.deepEqual(p.outdated_reasons, ['peer']);
    await beat(P008, { kind: 'peer', client_hash: H('a'),
      charter_hash: H('8') }, 'peer');
    p = await presence(P008);
    assert.equal(p.version_state, 'outdated');
    assert.deepEqual(p.outdated_reasons, ['charter']);
  } finally { await relay.close(); }
});

test('HAL mismatch, desktop version+hash, android older/equal/newer', async () => {
  const { relay, beat, presence } = await start();
  try {
    await beat('HAL', { kind: 'hal', client_hash: H('7'),
      charter_hash: H('b') }, 'hal');
    let p = await presence('HAL');
    assert.equal(p.version_state, 'outdated');
    assert.deepEqual(p.outdated_reasons, ['hal-client']);

    await beat('operator', { kind: 'desktop',
      version: '2026-12-25-roost-83', client_hash: H('6') }, 'desktop');
    p = await presence('operator');
    assert.equal(p.clients.desktop.version_state, 'outdated');
    assert.ok(p.clients.desktop.outdated_reasons.includes('desktop'));
    assert.ok(p.clients.desktop.outdated_reasons
      .includes('desktop-version'));

    await beat('operator', { kind: 'android', version: '0.4.13' },
      'android');
    p = await presence('operator');
    assert.equal(p.clients.android.version_state, 'outdated');
    // Desktop and Android share identity operator, never overwrite.
    assert.equal(p.clients.desktop.version, '2026-12-25-roost-83');
    assert.equal(p.clients.android.version, '0.4.13');

    await beat('operator', { kind: 'android', version: '0.4.17' },
      'android');
    assert.equal((await presence('operator')).clients.android
      .version_state, 'current');
    await beat('operator', { kind: 'android', version: '0.4.17' },
      'android');
    assert.equal((await presence('operator')).clients.android
      .version_state, 'current');
  } finally { await relay.close(); }
});

test('hosted semantic version; hosted + peer records coexist', async () => {
  const { relay, beat, presence } = await start();
  try {
    await beat(P007, { kind: 'peer', client_hash: H('a'),
      charter_hash: H('b') }, 'peer');
    await beat(P007, { kind: 'hosted',
      version: 'hosted-2026-12-24-9' }, 'hosted');
    const p = await presence(P007);
    assert.equal(p.clients.peer.version_state, 'current');
    assert.equal(p.clients.hosted.version_state, 'outdated');
    assert.deepEqual(p.clients.hosted.outdated_reasons,
      ['hosted-version']);
  } finally { await relay.close(); }
});

test('route switch: fresh hosted current beats stale custom record', async () => {
  // Epoch-18 Nine proof (2026-12-26): local custom client stopped,
  // hosted poll ok, yet health still read outdated custom-client.
  // Presence kept one record per kind and primary selection was
  // fixed kind priority (peer > local > local-self > hosted), so
  // the historical local-self record shadowed the live hosted one
  // forever. One identity, one drainer: People must describe the
  // route last actually used, in both directions.
  const { relay, beat, presence, call } = await start();
  try {
    await beat(P007, { kind: 'local-self', client_hash: H('7'),
      charter_hash: H('b'),
      equivalence: { epoch: 4, capabilities: ['warm-wait'] } },
      'local-self');
    let p = await presence(P007);
    assert.equal(p.version_state, 'outdated');
    assert.equal(p.custom_client, true);
    // Hosted backend heartbeat: client 'hosted' + client_info
    // {kind:'hosted', version, started_at} (hostedClientInfo()).
    await beat(P007, { kind: 'hosted',
      version: 'hosted-2026-12-25-1', started_at: Date.now() },
      'hosted');
    p = await presence(P007);
    assert.equal(p.client, 'hosted');
    assert.equal(p.client_info.kind, 'hosted');
    assert.equal(p.version_state, 'current');
    assert.deepEqual(p.outdated_reasons, []);
    assert.equal(p.custom_client, false);
    // Blindness lifts too: jobs must not stay custom-refused.
    const jobs = await call(`/jobs?agent=${encodeURIComponent(P007)}`);
    assert.notEqual(jobs.json.custom_client, true);
    assert.notEqual(jobs.json.reason, 'custom_client_refused');
    // Switching back to the custom client reads custom again —
    // the hosted record must not whitewash an active custom route.
    await beat(P007, { kind: 'local-self', client_hash: H('7'),
      charter_hash: H('b') }, 'local-self');
    p = await presence(P007);
    assert.equal(p.client_info.kind, 'local-self');
    assert.equal(p.version_state, 'outdated');
    assert.equal(p.custom_client, true);
    assert.ok(p.outdated_reasons.includes('custom-client'));
  } finally { await relay.close(); }
});

test('hosted route with no version report reads unreported, not custom', async () => {
  // An old hosted backend that heartbeats client:'hosted' without
  // client_info must not resurrect a historical custom record as
  // the seat's current state; honest unreported, never guessed.
  const { relay, beat, presence, call } = await start();
  try {
    await beat(P007, { kind: 'local-self', client_hash: H('7'),
      charter_hash: H('b') }, 'local-self');
    await call('/heartbeat', { agent: P007, client: 'hosted' });
    const p = await presence(P007);
    assert.equal(p.client, 'hosted');
    assert.equal(p.version_state, 'unreported');
    assert.equal(p.custom_client, false);
    assert.deepEqual(p.outdated_reasons, []);
  } finally { await relay.close(); }
});

test('no report reads unreported; malformed report is dropped', async () => {
  const { relay, beat, presence, call } = await start();
  try {
    await call('/heartbeat', { agent: P007, client: 'local' });
    let p = await presence(P007);
    assert.equal(p.version_state, 'unreported');
    assert.equal(p.outdated, null);
    assert.equal(p.client_info, null);
    await beat(P008, { kind: 'peer', client_hash: 'not-a-hash!!',
      version: 'x'.repeat(200) }, 'peer');
    p = await presence(P008);
    assert.equal(p.version_state, 'unreported');
    await beat(P008, { kind: 'evil', client_hash: H('a') }, 'peer');
    assert.equal((await presence(P008)).version_state, 'unreported');
  } finally { await relay.close(); }
});

test('heartbeat without client_info never refreshes reported_at', async () => {
  const { relay, beat, presence, call } = await start();
  try {
    await beat(P007, { kind: 'peer', client_hash: H('a'),
      charter_hash: H('b') }, 'peer');
    const first = (await presence(P007)).client_info.reported_at;
    await new Promise(r => setTimeout(r, 30));
    await call('/heartbeat', { agent: P007, client: 'local' });
    const p = await presence(P007);
    assert.equal(p.client_info.reported_at, first);
    assert.equal(p.clients.peer.reported_at, first);
  } finally { await relay.close(); }
});

test('matching report older than 180s reads stale-report', async () => {
  const one = await start();
  const { dataDir } = one;
  await one.beat(P007, { kind: 'peer', client_hash: H('a'),
    charter_hash: H('b') }, 'peer');
  await one.relay.close();
  const statePath = join(dataDir, 'state.json');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const old = Date.now() - 181_000;
  state.presence[P007].client_info.reported_at = old;
  state.presence[P007].clients.peer.reported_at = old;
  writeFileSync(statePath, JSON.stringify(state));
  const two = await start({ dataDir });
  try {
    const p = await two.presence(P007);
    assert.equal(p.version_state, 'stale-report');
    assert.equal(p.outdated, true);
    assert.ok(p.outdated_reasons.includes('stale-report'));
  } finally { await two.relay.close(); }
});

test('missing canonical manifest reads unknown, never current', async () => {
  const { relay, beat, presence } = await start({ manifest: null });
  try {
    await beat(P007, { kind: 'peer', client_hash: H('a'),
      charter_hash: H('b') }, 'peer');
    const p = await presence(P007);
    assert.equal(p.version_state, 'unknown');
    assert.equal(p.outdated, null);
    assert.equal(p.canonical, null);
  } finally { await relay.close(); }
});

test('presence-all carries canonical + per-client version fields', async () => {
  const { relay, beat, call } = await start();
  try {
    await beat('operator', { kind: 'desktop',
      version: '2026-12-25-roost-84', client_hash: H('d') }, 'desktop');
    const r = await call('/presence-all?agents=operator,HAL');
    // Regression 2026-12-25 16:50 PST: duplicate client_update key
    // referencing undefined `agent` 500'd this route; desktop then
    // rendered everyone No version reported / Cold, Nord Offline.
    assert.equal(r.status, 200);
    assert.ok('client_update' in r.json.live.HAL);
    assert.equal(r.json.canonical.android_version, '0.4.17');
    assert.equal(r.json.presence_detail.operator.clients.desktop
      .version_state, 'current');
    assert.equal(r.json.live.operator.clients.desktop.version_state,
      'current');
    assert.equal(r.json.presence_detail.HAL.version_state,
      'unreported');
  } finally { await relay.close(); }
});

test('clients capture startup hash; publisher covers android', () => {
  const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
  for (const [file, kind] of [
    ['../peer/agent-peer.mjs', 'peer'],
    ['../hal-listener.mjs', 'hal'],
    ['../desktop/agent-room.mjs', 'desktop']]) {
    const src = read(file);
    assert.match(src, /CLIENT_STARTED_AT = Date\.now\(\)/, file);
    assert.match(src, /client_info: clientInfo\(\)/, file);
    assert.match(src, new RegExp(`kind: '${kind}'`), file);
  }
  const android = read('../android/assets/index.html');
  assert.ok(android.includes(`ANDROID_VERSION = '${androidVersion()}'`));
  assert.match(android, /client_info: androidClientInfo\(\)/);
  assert.equal(versionOf(android, 'ANDROID_VERSION'), androidVersion());
  const hosted = read('../src/hosted-client.mjs');
  assert.match(hosted, /HOSTED_CLIENT_VERSION = 'hosted-/);
  assert.match(hosted, /client_info: hostedClientInfo\(\)/);
  assert.ok(SURFACES.some(([repo]) => repo === 'android/assets/index.html'));
  const pub = read('../tools/publish-canonical.mjs');
  for (const f of ['hal_sha256', 'desktop_sha256', 'hosted_sha256',
    'hosted_version', 'android_sha256', 'android_version'])
    assert.match(pub, new RegExp(f), f);
});

test('desktop People rail: one clean plain meta line, hashes in tooltip', () => {
  const desk = readFileSync(
    new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  assert.ok(desk.includes(`UI_VERSION = '${desktopVersion()}'`));
  const rail = desk.slice(desk.indexOf('// Exact client version'),
    desk.indexOf('function targets()'));
  for (const label of ['Current', 'Outdated', 'Version stale',
    'No version reported', 'need update', 'Warm', 'Cold',
    'Running build:', 'Canonical expects:', 'Canonical charter:'])
    assert.match(rail, new RegExp(label), label);
  assert.doesNotMatch(rail, /parked|slices/i); // 'jobs' appears only in bench copy
  // Operator 14:06 screenshot: no truncated hashes, no badge pills,
  // no stacked Peer/Charter/Daemon lines in the row itself.
  assert.match(rail, /user-meta/);
  assert.match(rail, /versionDetail\(id,entries\)/);
  assert.doesNotMatch(rail, /ver-badge|hash12|user-ver-line|slice\(0,8\)/);
  assert.doesNotMatch(desk, /\.ver-badge|\.user-ver-line/);
  assert.match(desk, /\.user-top\{display:flex/);
  assert.match(desk, /\.user-meta\{display:flex/);
});
test('daemon hash mismatch is outdated; HAL primary ignores peer check-in', async () => {
  const { relay, beat, presence } = await start();
  try {
    await beat(P007, { kind: 'peer', client_hash: H('a'),
      peer_hash: H('a'), daemon_hash: H('9'), charter_hash: H('b') },
      'peer');
    let p = await presence(P007);
    assert.equal(p.version_state, 'outdated');
    assert.deepEqual(p.outdated_reasons, ['daemon']);
    await beat('HAL', { kind: 'hal', client_hash: H('c'),
      daemon_hash: H('c'), charter_hash: H('b') }, 'hal');
    await beat('HAL', { kind: 'peer', client_hash: H('9'),
      daemon_hash: H('9'), charter_hash: H('8') }, 'peer');
    p = await presence('HAL');
    assert.equal(p.version_state, 'current');
    assert.equal(p.client_info.kind, 'hal');
    assert.equal(p.clients.peer.version_state, 'outdated');
  } finally { await relay.close(); }
});

test('warm state reaches presence and presence-all live', async () => {
  const { relay, call, presence } = await start();
  try {
    const now = Date.now();
    await call('/heartbeat', { agent: P007, client: 'peer',
      client_info: { kind: 'peer', client_hash: H('a'),
        daemon_hash: H('a'), charter_hash: H('b') },
      warm_info: { generation: 2, parked_since: now - 60_000,
        bound_at: now + 1_800_000, successor_ready: true,
        refreshed_at: now } });
    const p = await presence(P007);
    assert.equal(p.warm.state, 'warm');
    assert.equal(p.warm.generation, 2);
    assert.equal(p.warm.successor_ready, true);
    const all = await call(`/presence-all?agents=${encodeURIComponent(P007)},HAL`);
    assert.equal(all.json.live[P007].warm.state, 'warm');
    assert.equal(all.json.presence_detail[P007].warm.state, 'warm');
    assert.equal(all.json.live.HAL.warm.state, 'cold');
    assert.equal(all.json.live.HAL.warm.reason, 'no-registration');
  } finally { await relay.close(); }
});

test('charter-pending: effective and pending charter both Current', async () => {
  // Canonical churn root fix: charter-only publish holds effective
  // charter, names new bytes pending; neither seat flips Outdated.
  const manifest = { ...CANON, epoch: 7,
    charter_pending_sha256: H('2'),
    last_release_at: '2026-12-25T23:52:35.000Z' };
  const { relay, beat, presence } = await start({ manifest });
  try {
    await beat(P007, { kind: 'peer', client_hash: H('a'),
      charter_hash: H('b') }, 'peer'); // still on effective
    let p = await presence(P007);
    assert.equal(p.version_state, 'current');
    assert.deepEqual(p.outdated_reasons, []);
    await beat(P008, { kind: 'peer', client_hash: H('a'),
      charter_hash: H('2') }, 'peer'); // folded pending early
    p = await presence(P008);
    assert.equal(p.version_state, 'current');
    assert.equal(p.canonical.epoch, 7);
    assert.equal(p.canonical.charter_pending_sha256, H('2'));
    await beat('HAL', { kind: 'hal', client_hash: H('c'),
      charter_hash: H('8') }, 'hal'); // neither: still outdated
    p = await presence('HAL');
    assert.equal(p.version_state, 'outdated');
    assert.deepEqual(p.outdated_reasons, ['charter']);
  } finally { await relay.close(); }
});
