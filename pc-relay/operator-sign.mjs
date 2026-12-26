#!/usr/bin/env node
// PC-only operator signer. Runs on Operator's PC via SSH from the HAL
// coordinator; the private key never leaves the PC. Usage:
//   operator-sign.mjs init            generate key if absent, print public roster JSON
//   operator-sign.mjs public          print public roster JSON
//   operator-sign.mjs sign-release    stdin JSON manifest -> {payload, signature}
//   operator-sign.mjs sign-intent     stdin JSON card -> {payload, signature}
//   operator-sign.mjs sign-canonical  stdin canonical manifest JSON
//                                     -> {payload, signature, manifest}
//     (R6 C2: publish-canonical pipes the manifest here over SSH and
//     verifies the returned signature against the public roster
//     before anything is PUT; the manifest is signed whole, minus
//     any existing signature block.)
// Key: ~/.config/agent-comms-relay/operator-signing-key.pem (0600).
import { generateKeyPairSync, createPublicKey, randomBytes }
  from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync }
  from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { OPERATOR_KEY_ID, fingerprint, releaseManifestPayload,
  intentCardPayload, canonicalManifestPayload, signCanonicalManifest,
  signPayload, INTENT_AUDIENCE, INTENT_MAX_TTL_MS }
  from './operator-signing.mjs';

const dir = join(homedir(), '.config', 'agent-comms-relay');
const keyPath = process.env.ROOST_OPERATOR_KEY
  || join(dir, 'operator-signing-key.pem');

function ensureKey() {
  if (existsSync(keyPath)) return readFileSync(keyPath, 'utf8');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { privateKey } = generateKeyPairSync('ed25519');
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' });
  writeFileSync(keyPath, pem, { mode: 0o600, flag: 'wx' });
  chmodSync(keyPath, 0o600);
  return pem;
}

function roster(privatePem) {
  const publicPem = createPublicKey(privatePem)
    .export({ type: 'spki', format: 'pem' });
  return { key_id: OPERATOR_KEY_ID, algorithm: 'ed25519',
    public_key_pem: publicPem, fingerprint_sha256: fingerprint(publicPem),
    custody: 'private key only on Operator PC restricted file; signing via PC route only' };
}

const cmd = process.argv[2];
if (cmd === 'init' || cmd === 'public') {
  console.log(JSON.stringify(roster(ensureKey()), null, 2));
} else if (cmd === 'sign-release' || cmd === 'sign-intent') {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  if (cmd === 'sign-intent') {
    // Mint safe defaults (R6): audience-bound, short-lived,
    // unguessable nonce. Explicit fields win; over-long ttl is
    // refused here so the signer never mints a card the verifier
    // would reject.
    const issued = input.issued_at ? Date.parse(input.issued_at)
      : Date.now();
    const expires = input.expires_at ? Date.parse(input.expires_at)
      : issued + 10 * 60e3;
    if (!Number.isFinite(issued) || !Number.isFinite(expires)
        || expires <= issued || expires - issued > INTENT_MAX_TTL_MS) {
      console.error('sign-intent: expires_at must be after issued_at '
        + `within ${INTENT_MAX_TTL_MS / 60e3}m`);
      process.exit(2);
    }
    input.audience ||= INTENT_AUDIENCE;
    input.issued_at = new Date(issued).toISOString();
    input.expires_at = new Date(expires).toISOString();
    input.nonce ||= randomBytes(16).toString('hex');
  }
  const payload = cmd === 'sign-release'
    ? releaseManifestPayload(input) : intentCardPayload(input);
  console.log(JSON.stringify(
    { payload, signature: signPayload(ensureKey(), payload) }));
} else if (cmd === 'sign-canonical') {
  const input = JSON.parse(readFileSync(0, 'utf8'));
  const manifest = signCanonicalManifest(ensureKey(), input);
  console.log(JSON.stringify({
    payload: canonicalManifestPayload(input),
    signature: manifest.signature.value, manifest }));
} else {
  console.error('usage: init|public|sign-release|sign-intent|sign-canonical');
  process.exit(2);
}
