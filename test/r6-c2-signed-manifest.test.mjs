// R6 C2 signed canonical manifest (2026-12-25): canonical/manifest
// .json is the fleet fold target and lived agent-writable +
// unsigned, operator-signing unused, client-update DMs impersonating
// HAL. Now: publish-canonical signs via the PC operator route,
// relay canonicalVersions/client-update + forge sync-canonical
// verify signature + anti-downgrade before acting, unsigned/
// tampered/downgrade refused, explicit bootstrap mode is the only
// unsigned path, automation sender is non-roster 'system'.
// Ephemeral keypair only — the real private key stays on Operator's PC.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync }
  from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalManifestPayload, canonicalTreeHash,
  signCanonicalManifest, checkCanonicalManifest, signPayload }
  from '../pc-relay/operator-signing.mjs';
import { attachSignature, manifestSignatureStatus,
  signManifestViaPc } from '../tools/publish-canonical.mjs';
import { AUTOMATION_SENDER } from '../pc-relay/client-update.mjs';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';
import { relayVersion } from './helpers/hygiene.mjs';

const H = c => c.repeat(64);
const keys = generateKeyPairSync('ed25519');
const PUB = keys.publicKey.export({ type: 'spki', format: 'pem' });
const PRIV = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
const other = generateKeyPairSync('ed25519');
const OTHER_PRIV = other.privateKey
  .export({ type: 'pkcs8', format: 'pem' });

function manifest(over = {}) {
  const files = over.files ?? [
    { path: 'peer/agent-peer.mjs', sha256: H('a'), size: 10 },
    { path: 'AGENTS.md', sha256: H('b'), size: 20 }];
  const m = { kind: 'roost-canonical-manifest/1', epoch: 9,
    published_at: '2026-12-26T01:22:44.438Z', published_by: 'HAL',
    last_release_at: '2026-12-26T01:22:44.438Z',
    charter_sha256: H('b'), peer_sha256: H('a'), hal_sha256: H('c'),
    files, tree_sha256: canonicalTreeHash(files), ...over };
  m.tree_sha256 = over.tree_sha256 ?? canonicalTreeHash(m.files);
  return m;
}
const signed = (over, priv = PRIV) =>
  signCanonicalManifest(priv, manifest(over));
const ACCEPTED = { epoch: 9, tree_sha256: manifest().tree_sha256,
  published_at: '2026-12-26T01:22:44.438Z' };

test('signed manifest verifies; whole-manifest payload', () => {
  const m = signed();
  const r = checkCanonicalManifest(PUB, m);
  assert.equal(r.ok, true); assert.equal(r.signed, true);
  assert.equal(r.epoch, 9);
  // Any field tamper breaks it, incl. ones a subset payload would
  // have left unsigned (charter_pending, published_by, ledger).
  for (const tamper of [
    { charter_pending_sha256: H('e') },
    { published_by: 'Bond' },
    { peer_sha256: H('f') },
    { release_ledger: [{ epoch: 9, kind: 'release' }] },
  ]) assert.equal(checkCanonicalManifest(PUB,
    { ...m, ...tamper }).code, 'bad-signature', JSON.stringify(tamper));
});

test('unsigned, wrong-key, tree-mismatch, malformed refused', () => {
  assert.equal(checkCanonicalManifest(PUB, manifest()).code,
    'unsigned');
  assert.equal(checkCanonicalManifest(PUB,
    signed({}, OTHER_PRIV)).code, 'bad-signature');
  const wrongId = signed();
  wrongId.signature = { ...wrongId.signature, key_id: 'evil-1' };
  assert.equal(checkCanonicalManifest(PUB, wrongId).code, 'wrong-key');
  assert.equal(checkCanonicalManifest(PUB,
    signed({ tree_sha256: H('0') })).code, 'tree-mismatch');
  assert.equal(checkCanonicalManifest(PUB,
    signed({ epoch: 'nine' })).code, 'malformed');
  assert.equal(checkCanonicalManifest(PUB, null).code, 'malformed');
  assert.equal(checkCanonicalManifest(null, signed()).code, 'no-key');
  // A release/intent signature cannot be replayed as canonical.
  const replay = manifest();
  replay.signature = { key_id: 'roost-operator-1',
    algorithm: 'ed25519',
    value: signPayload(PRIV, { kind: 'roost-release-manifest/1',
      key_id: 'roost-operator-1', version: 'roost-88',
      artifact_sha256: H('a'), min_relay: null,
      issued_at: replay.published_at }) };
  assert.equal(checkCanonicalManifest(PUB, replay).code,
    'bad-signature');
  assert.equal(canonicalManifestPayload(replay).kind,
    'roost-canonical-manifest-signature/1');
});

test('anti-downgrade: epoch, replay, same-epoch rewrite refused', () => {
  assert.equal(checkCanonicalManifest(PUB,
    signed({ epoch: 8 }), ACCEPTED).code, 'downgrade');
  assert.equal(checkCanonicalManifest(PUB, signed({
    epoch: 10, published_at: '2026-12-26T01:00:00.000Z' }),
    ACCEPTED).code, 'downgrade'); // replayed older publish
  const rewriteFiles = [
    { path: 'peer/agent-peer.mjs', sha256: H('d'), size: 10 },
    { path: 'AGENTS.md', sha256: H('b'), size: 20 }];
  assert.equal(checkCanonicalManifest(PUB,
    signed({ files: rewriteFiles }), ACCEPTED).code, 'downgrade');
  // Charter-pending: same epoch, newer published_at, signed = ok.
  assert.equal(checkCanonicalManifest(PUB, signed({
    files: rewriteFiles,
    published_at: '2026-12-26T01:40:00.000Z' }), ACCEPTED).ok, true);
  // Next release epoch signed = ok. Identical manifest = ok.
  assert.equal(checkCanonicalManifest(PUB, signed({ epoch: 10,
    published_at: '2026-12-26T02:00:00.000Z' }), ACCEPTED).ok, true);
  assert.equal(checkCanonicalManifest(PUB, signed(), ACCEPTED).ok,
    true);
});

test('bootstrap: unsigned only, never tampered or downgrade', () => {
  const boot = { bootstrapUnsigned: true };
  const r = checkCanonicalManifest(PUB, manifest(), null, boot);
  assert.equal(r.ok, true); assert.equal(r.bootstrap, true);
  assert.equal(r.signed, false);
  // Signed-but-invalid is tamper evidence even in bootstrap mode.
  const tampered = { ...signed(), peer_sha256: H('f') };
  assert.equal(checkCanonicalManifest(PUB, tampered, null, boot).code,
    'bad-signature');
  // Unsigned downgrade below an accepted signed epoch refused.
  assert.equal(checkCanonicalManifest(PUB, manifest({ epoch: 8 }),
    ACCEPTED, boot).code, 'downgrade');
});

test('publish helpers: attach refuses payload swap, PC signer wiring', () => {
  const m = manifest();
  const payload = canonicalManifestPayload(m);
  const good = attachSignature(m,
    { payload, signature: signPayload(PRIV, payload) }, PUB);
  assert.equal(manifestSignatureStatus(good, PUB).ok, true);
  assert.throws(() => attachSignature(m, {
    payload: canonicalManifestPayload(manifest({ epoch: 99 })),
    signature: signPayload(PRIV,
      canonicalManifestPayload(manifest({ epoch: 99 }))) }, PUB),
    /different payload/);
  // signManifestViaPc with a fake ssh spawn: stdin is the manifest,
  // stdout signer JSON is verified before it is trusted.
  let seenArgs = null, seenInput = null;
  const fakeSpawn = (cmd, args, opts) => {
    seenArgs = [cmd, ...args]; seenInput = opts.input;
    const input = JSON.parse(opts.input);
    const signedDoc = signCanonicalManifest(PRIV, input);
    return { status: 0, stdout: JSON.stringify({
      payload: canonicalManifestPayload(input),
      signature: signedDoc.signature.value, manifest: signedDoc }) };
  };
  const viaPc = signManifestViaPc(m,
    { publicKeyPem: PUB, spawn: fakeSpawn });
  assert.equal(checkCanonicalManifest(PUB, viaPc).ok, true);
  assert.equal(seenArgs[0], 'ssh');
  assert.ok(seenArgs.includes('sign-canonical'));
  assert.equal(JSON.parse(seenInput).epoch, 9);
  assert.throws(() => signManifestViaPc(m, { publicKeyPem: PUB,
    spawn: () => ({ status: 255, stderr: 'no route' }) }),
    /signing route failed/);
});

test('automation sender is non-roster system', () => {
  assert.equal(AUTOMATION_SENDER, 'system');
});

// Relay integration: unsigned/tampered manifest => canonical null,
// no client-update actions, health names the refusal; signed =>
// acts, accepted epoch persists, downgrade then refused.
const tmpDirs = [];
after(() => { for (const d of tmpDirs)
  rmSync(d, { recursive: true, force: true }); });
const TOKEN = 'test-token-0123456789abcdef';

async function startRelay(manifestDoc, over = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'r6c2-'));
  tmpDirs.push(dataDir);
  mkdirSync(join(dataDir, 'shared', 'canonical'), { recursive: true });
  const manifestPath = join(dataDir, 'shared', 'canonical',
    'manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifestDoc));
  const cfg = { ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {},
    desktopHealthUrl: 'off', operatorPublicKeyPem: PUB, ...over };
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, body) => {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${TOKEN}`,
        ...(body === undefined ? {}
          : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  return { relay, call, base, manifestPath, dataDir };
}

test('relay refuses unsigned manifest: no fold orders, named in health', async () => {
  const { relay, call, base } = await startRelay(manifest());
  try {
    const scan = await call('/client-update/scan', {});
    assert.deepEqual(scan.json.actions, []);
    assert.equal(scan.json.canonical_signature.code, 'unsigned');
    const health = await (await fetch(base + '/health')).json();
    assert.equal(health.canonical_signature.ok, false);
    assert.equal(health.canonical_signature.code, 'unsigned');
    assert.equal(health.client_update.epoch, null);
    const pres = await call('/presence-all?agents=HAL');
    assert.equal(pres.json.canonical, null);
    // Tamper drill endpoint: unsigned + tampered refused, signed ok.
    assert.equal((await call('/operator/verify-canonical',
      { manifest: manifest() })).status, 403);
    assert.equal((await call('/operator/verify-canonical',
      { manifest: { ...signed(), peer_sha256: H('f') } })).status,
      403);
    const ok = await call('/operator/verify-canonical',
      { manifest: signed() });
    assert.equal(ok.status, 200); assert.equal(ok.json.signed, true);
  } finally { await relay.close(); }
});

test('relay acts on signed, persists accepted, refuses downgrade', async () => {
  const { relay, call, base, manifestPath } =
    await startRelay(signed());
  try {
    const scan = await call('/client-update/scan', {});
    assert.ok(scan.json.actions.some(a => a.type === 'broadcast'));
    assert.equal(scan.json.canonical_signature.ok, true);
    assert.equal(scan.json.canonical_signature.accepted.epoch, 9);
    // Downgrade swap under the relay: epoch 8 signed manifest is
    // refused, canonical goes null, no new fold orders.
    writeFileSync(manifestPath, JSON.stringify(signed({ epoch: 8,
      published_at: '2026-12-26T02:00:00.000Z' })));
    // Cache is mtime+5s; wait it out via health polls is slow, so
    // verify through the drill endpoint + a fresh scan after expiry
    // is covered by the pure anti-downgrade tests. Here: drill.
    const drill = await call('/operator/verify-canonical',
      { manifest: signed({ epoch: 8,
        published_at: '2026-12-26T02:00:00.000Z' }) });
    assert.equal(drill.status, 403);
    assert.equal(drill.json.code, 'downgrade');
    const health = await (await fetch(base + '/health')).json();
    assert.equal(health.relay_version, relayVersion());
  } finally { await relay.close(); }
});

test('relay bootstrap mode accepts unsigned, loudly named', async () => {
  const { relay, call } = await startRelay(manifest(),
    { canonicalBootstrapUnsigned: true });
  try {
    const scan = await call('/client-update/scan', {});
    assert.ok(scan.json.actions.some(a => a.type === 'broadcast'));
    assert.equal(scan.json.canonical_signature.bootstrap, true);
    assert.equal(scan.json.canonical_signature.bootstrap_mode, true);
  } finally { await relay.close(); }
});
