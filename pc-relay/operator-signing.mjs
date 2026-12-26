// Operator signing (Operator 2026-12-25 12:40 PST: "You decide" on key
// custody). HAL decision: the operator Ed25519 private key lives ONLY
// on Operator's PC in a restricted file
// (~/.config/agent-comms-relay/operator-signing-key.pem, 0600, dir
// 0700), generated on the PC and never copied off it. No workspace
// backup copy: a second copy doubles exposure and needs a passphrase
// someone must hold; key loss is recoverable by rotating the public
// roster and re-signing releases, which is cheap. The public key
// roster is shared (pc-relay/operator-public-key.json + shared/).
// Signing happens only via the PC route (operator-sign.mjs over SSH,
// HAL coordinator); the relay only verifies. No secret ever travels
// in chat, shared files, or the repo.
import { createHash, createPublicKey, sign, verify } from 'node:crypto';

export const OPERATOR_KEY_ID = 'roost-operator-1';

// Canonical JSON: sorted keys recursively, no whitespace. Both signer
// (PC) and verifier (relay/peers) must produce identical bytes.
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object')
    return JSON.stringify(value);
  if (Array.isArray(value))
    return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).sort();
  return '{' + keys.map(k =>
    JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function fingerprint(publicKeyPem) {
  const der = createPublicKey(publicKeyPem)
    .export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

// Signed payloads are domain-separated so a release signature can
// never be replayed as an intent card or vice versa.
export function releaseManifestPayload(m) {
  return {
    kind: 'roost-release-manifest/1',
    key_id: OPERATOR_KEY_ID,
    version: String(m.version),
    artifact_sha256: String(m.artifact_sha256),
    min_relay: m.min_relay ? String(m.min_relay) : null,
    issued_at: String(m.issued_at),
  };
}

// Intent cards are audience-bound (R6): a card minted for one
// consumer (default the relay) cannot be replayed at another, and
// the audience is inside the signed payload, not caller-asserted.
export const INTENT_AUDIENCE = 'roost-relay';
export const INTENT_MAX_TTL_MS = 60 * 60e3;
export function intentCardPayload(c) {
  return {
    kind: 'roost-typed-intent/1',
    key_id: OPERATOR_KEY_ID,
    audience: String(c.audience || INTENT_AUDIENCE),
    intent: String(c.intent),
    scope: c.scope ?? {},
    nonce: String(c.nonce),
    expires_at: String(c.expires_at),
    issued_at: String(c.issued_at),
  };
}

export function signPayload(privateKeyPem, payload) {
  return sign(null, Buffer.from(canonicalJson(payload)),
    privateKeyPem).toString('base64');
}

export function verifyPayload(publicKeyPem, payload, signatureB64) {
  try {
    return verify(null, Buffer.from(canonicalJson(payload)),
      publicKeyPem, Buffer.from(String(signatureB64), 'base64'));
  } catch { return false; }
}

// Release gate: unsigned, tampered, wrong-key, and downgrade
// manifests are refused. currentVersion is the installed version
// string; comparison is numeric dotted (roost-66 style suffix ok).
export function checkReleaseManifest(publicKeyPem, manifest,
  signatureB64, currentVersion = null) {
  const payload = releaseManifestPayload(manifest || {});
  if (!/^[0-9a-f]{64}$/.test(payload.artifact_sha256))
    return { ok: false, reason: 'artifact_sha256 must be 64 hex' };
  if (!verifyPayload(publicKeyPem, payload, signatureB64))
    return { ok: false, reason: 'signature does not verify' };
  if (currentVersion != null) {
    const num = v => (String(v).match(/\d+/g) || []).map(Number);
    const a = num(payload.version), b = num(currentVersion);
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      if ((a[i] || 0) < (b[i] || 0))
        return { ok: false, reason: 'downgrade refused' };
      if ((a[i] || 0) > (b[i] || 0)) break;
    }
  }
  return { ok: true, payload };
}

// --- canonical manifest gate (R6 C2, 2026-12-25) ---
// canonical/manifest.json is the fleet fold target: epoch, tree hash
// and every surface hash a client is told to run. It lived in the
// agent-writable shared tree unsigned, with this module unused for
// it, so any seat that could PUT the manifest could move the whole
// fleet onto arbitrary bytes (C1 protected the write path; this
// closes the trust path). Now publish-canonical signs the manifest
// with the operator key via the PC route (operator-sign.mjs
// sign-canonical over SSH; the private key never leaves Operator's PC)
// and every consumer verifies BEFORE acting: relay
// canonicalVersions()/client-update, forge sync-canonical, and any
// client fold that imports this module. Unsigned, tampered,
// wrong-key and downgrade manifests are refused. The only unsigned
// path is the explicit, documented bootstrap mode (publisher
// --bootstrap-unsigned / relay ROOST_CANONICAL_BOOTSTRAP_UNSIGNED=1)
// for the one transition that signs the pre-C2 manifest, or key-loss
// recovery; bootstrap never accepts a signed-but-invalid manifest
// and never accepts a downgrade below an accepted signed epoch.
export const CANONICAL_MANIFEST_KIND = 'roost-canonical-manifest/1';

// The signed payload is the WHOLE manifest minus its signature
// block, domain-separated. Signing a field subset would leave the
// rest (charter_pending, per-client hashes, release ledger)
// tamperable under a valid signature.
export function canonicalManifestPayload(manifest) {
  const { signature, ...rest } =
    (manifest && typeof manifest === 'object' && !Array.isArray(manifest))
      ? manifest : {};
  return { kind: 'roost-canonical-manifest-signature/1',
    key_id: OPERATOR_KEY_ID, manifest: rest };
}

export function signCanonicalManifest(privateKeyPem, manifest) {
  const payload = canonicalManifestPayload(manifest);
  return { ...payload.manifest,
    signature: { key_id: OPERATOR_KEY_ID, algorithm: 'ed25519',
      value: signPayload(privateKeyPem, payload) } };
}

// Tree hash recomputed from the manifest's own file list, same
// construction as tools/publish-canonical.mjs treeHash(): a signed
// manifest whose tree_sha256 disagrees with its files is malformed
// even if the signature verifies (signer bug / spliced manifest).
export function canonicalTreeHash(files) {
  const lines = (Array.isArray(files) ? files : [])
    .map(e => `${e.path} ${e.sha256} ${e.size}`).sort();
  return createHash('sha256')
    .update(Buffer.from(lines.join('\n') + '\n', 'utf8')).digest('hex');
}

const HEX64 = /^[0-9a-f]{64}$/;
// accepted = {epoch, tree_sha256, published_at} of the newest
// signed manifest a consumer has already acted on (relay persists
// it), or null. Anti-downgrade: a lower epoch is refused, and a
// published_at older than the accepted manifest's is refused
// (replay of an older signed manifest). Same epoch with a NEWER
// published_at is the legitimate charter-pending/inert publish
// (epoch held, tree moves, signed); same epoch + same published_at
// + different tree has no ordering and is refused as a rewrite.
// opts.bootstrapUnsigned accepts a manifest
// with NO signature block (explicit bootstrap only, see above) but
// still enforces shape, tree hash and anti-downgrade.
function antiDowngrade(manifest, accepted, fail) {
  if (accepted && Number.isInteger(accepted.epoch)) {
    if (manifest.epoch < accepted.epoch)
      return fail('downgrade',
        `canonical manifest epoch ${manifest.epoch} is below accepted `
        + `signed epoch ${accepted.epoch}; downgrade refused`);
    const pubMs = Date.parse(manifest.published_at ?? '');
    const accMs = Date.parse(accepted.published_at ?? '');
    if (Number.isFinite(pubMs) && Number.isFinite(accMs)
        && pubMs < accMs)
      return fail('downgrade',
        'canonical manifest published_at predates the accepted '
        + 'signed manifest; replay/downgrade refused');
    if (manifest.epoch === accepted.epoch && accepted.tree_sha256
        && manifest.tree_sha256 !== accepted.tree_sha256
        && !(Number.isFinite(pubMs) && Number.isFinite(accMs)
          && pubMs > accMs))
      return fail('downgrade',
        `canonical manifest epoch ${manifest.epoch} tree differs from `
        + 'the accepted signed tree for that epoch with no newer '
        + 'published_at; same-epoch rewrite refused');
  }
  return null;
}
export function checkCanonicalManifest(publicKeyPem, manifest,
    accepted = null, opts = {}) {
  const fail = (code, reason) => ({ ok: false, code, reason,
    epoch: Number.isInteger(manifest?.epoch) ? manifest.epoch : null,
    tree_sha256: typeof manifest?.tree_sha256 === 'string'
      ? manifest.tree_sha256 : null });
  if (!manifest || typeof manifest !== 'object'
      || Array.isArray(manifest))
    return fail('malformed', 'canonical manifest is not an object');
  if (manifest.kind !== CANONICAL_MANIFEST_KIND)
    return fail('malformed',
      `canonical manifest kind must be ${CANONICAL_MANIFEST_KIND}`);
  if (!Number.isInteger(manifest.epoch) || manifest.epoch < 0)
    return fail('malformed', 'canonical manifest epoch must be an integer >= 0');
  if (!HEX64.test(String(manifest.tree_sha256 || '')))
    return fail('malformed', 'canonical manifest tree_sha256 must be 64 hex');
  if (!Array.isArray(manifest.files) || !manifest.files.length)
    return fail('malformed', 'canonical manifest files must be a non-empty array');
  const seenPaths = new Set();
  for (const f of manifest.files) {
    if (!f || typeof f.path !== 'string' || !f.path
        || f.path.startsWith('/') || f.path.split('/').includes('..')
        || !HEX64.test(String(f.sha256 || ''))
        || !Number.isInteger(f.size) || f.size < 0)
      return fail('malformed',
        `canonical manifest file entry malformed: ${f?.path ?? '?'}`);
    if (seenPaths.has(f.path))
      return fail('malformed',
        `canonical manifest duplicate file path: ${f.path}`);
    seenPaths.add(f.path);
  }
  if (canonicalTreeHash(manifest.files) !== manifest.tree_sha256)
    return fail('tree-mismatch',
      'canonical manifest tree_sha256 does not match its file list');
  const sig = manifest.signature;
  if (!sig || typeof sig !== 'object' || !sig.value) {
    if (opts.bootstrapUnsigned === true) {
      // Bootstrap accepts unsigned, never a downgrade: run the same
      // anti-downgrade gate before returning ok.
      const down = antiDowngrade(manifest, accepted, fail);
      if (down) return down;
      return { ok: true, bootstrap: true, signed: false,
        epoch: manifest.epoch, tree_sha256: manifest.tree_sha256,
        published_at: manifest.published_at ?? null,
        reason: 'unsigned canonical manifest accepted ONLY via '
          + 'explicit bootstrap mode' };
    }
    return fail('unsigned',
      'unsigned canonical manifest refused; sign it via the PC '
      + 'operator route (publish-canonical) or use the explicit '
      + 'bootstrap mode for the one pre-C2 transition');
  }
  if (sig.key_id !== OPERATOR_KEY_ID || sig.algorithm !== 'ed25519')
    return fail('wrong-key',
      `canonical manifest signature key_id/algorithm must be `
      + `${OPERATOR_KEY_ID}/ed25519`);
  if (!publicKeyPem)
    return fail('no-key', 'operator public key unavailable; '
      + 'cannot verify canonical manifest');
  if (!verifyPayload(publicKeyPem, canonicalManifestPayload(manifest),
      sig.value))
    return fail('bad-signature',
      'canonical manifest signature does not verify (tampered or '
      + 'wrong key); refused');
  const down = antiDowngrade(manifest, accepted, fail);
  if (down) return down;
  return { ok: true, bootstrap: false, signed: true,
    key_id: OPERATOR_KEY_ID, epoch: manifest.epoch,
    tree_sha256: manifest.tree_sha256,
    published_at: manifest.published_at ?? null };
}

// Intent gate: signature, audience, bounded expiry, and
// single-use nonce. `seen` is a Map (nonce -> expires_at ms,
// preferred) or a legacy Set (relay persists it as a JSON array).
// New Set entries are stored as `nonce@expiresMs` so the relay's
// existing persistence gains pruning with no format migration;
// plain legacy entries have unknown expiry and are kept (they can
// never be pruned safely, but no new ones are minted). Expired
// nonces are pruned on every check: after expiry the card itself
// is refused, so remembering its nonce buys nothing and the store
// must not grow forever.
export function pruneIntentNonces(seen, now = Date.now()) {
  let pruned = 0;
  if (!seen) return 0;
  if (seen instanceof Map) {
    for (const [nonce, exp] of seen)
      if (!(Number(exp) > now)) { seen.delete(nonce); pruned++; }
    return pruned;
  }
  for (const entry of [...seen]) {
    const m = /^(.*)@(\d+)$/.exec(String(entry));
    if (m && Number(m[2]) <= now) { seen.delete(entry); pruned++; }
  }
  return pruned;
}
const nonceConsumed = (seen, nonce) => seen instanceof Map
  ? seen.has(nonce)
  : seen.has(nonce)
    || [...seen].some(x => String(x).startsWith(`${nonce}@`));
const nonceRecord = (seen, nonce, exp) => {
  if (seen instanceof Map) seen.set(nonce, exp);
  else seen.add(`${nonce}@${exp}`);
};
export function checkIntentCard(publicKeyPem, card, signatureB64,
  seen, now = Date.now(), opts = {}) {
  const payload = intentCardPayload(card || {});
  const pruned = pruneIntentNonces(seen, now);
  const fail = reason => ({ ok: false, reason, pruned });
  if (!payload.intent || payload.intent === 'undefined')
    return fail('intent required');
  if (!payload.nonce || payload.nonce === 'undefined'
      || payload.nonce.length > 128 || payload.nonce.includes('@'))
    return fail('nonce required (<=128 chars, no @)');
  if (!verifyPayload(publicKeyPem, payload, signatureB64))
    return fail('signature does not verify');
  const audience = String(opts.audience || INTENT_AUDIENCE);
  if (payload.audience !== audience)
    return fail(`audience mismatch: card is for ${payload.audience}, `
      + `not ${audience}`);
  const issued = Date.parse(payload.issued_at);
  const exp = Date.parse(payload.expires_at);
  if (!Number.isFinite(issued) || !Number.isFinite(exp))
    return fail('issued_at/expires_at must be valid timestamps');
  if (issued > now + 60e3)
    return fail('intent issued in the future');
  if (exp <= issued)
    return fail('intent expires_at must be after issued_at');
  if (exp - issued > (opts.maxTtlMs ?? INTENT_MAX_TTL_MS))
    return fail('intent ttl exceeds maximum '
      + `${Math.round((opts.maxTtlMs ?? INTENT_MAX_TTL_MS) / 60e3)}m; `
      + 'mint a short-lived card');
  if (exp <= now) return fail('intent expired');
  if (nonceConsumed(seen, payload.nonce))
    return fail('nonce already consumed');
  nonceRecord(seen, payload.nonce, exp);
  return { ok: true, payload, pruned };
}
