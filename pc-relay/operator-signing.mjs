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

export function intentCardPayload(c) {
  return {
    kind: 'roost-typed-intent/1',
    key_id: OPERATOR_KEY_ID,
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

// Intent gate: signature, expiry, and single-use nonce. `seen` is a
// Set-like with has/add (relay persists it); a consumed nonce can
// never authorize twice.
export function checkIntentCard(publicKeyPem, card, signatureB64,
  seen, now = Date.now()) {
  const payload = intentCardPayload(card || {});
  if (!payload.nonce || payload.nonce === 'undefined')
    return { ok: false, reason: 'nonce required' };
  if (!verifyPayload(publicKeyPem, payload, signatureB64))
    return { ok: false, reason: 'signature does not verify' };
  const exp = Date.parse(payload.expires_at);
  if (!Number.isFinite(exp) || exp <= now)
    return { ok: false, reason: 'intent expired' };
  if (seen.has(payload.nonce))
    return { ok: false, reason: 'nonce already consumed' };
  seen.add(payload.nonce);
  return { ok: true, payload };
}
