#!/usr/bin/env node
// PC-only operator signer. Runs on Operator's PC via SSH from the HAL
// coordinator; the private key never leaves the PC. Usage:
//   operator-sign.mjs init            generate key if absent, print public roster JSON
//   operator-sign.mjs public          print public roster JSON
//   operator-sign.mjs sign-release    stdin JSON manifest -> {payload, signature}
//   operator-sign.mjs sign-intent     stdin JSON card -> {payload, signature}
// Key: ~/.config/agent-comms-relay/operator-signing-key.pem (0600).
import { generateKeyPairSync, createPublicKey } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync }
  from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { OPERATOR_KEY_ID, fingerprint, releaseManifestPayload,
  intentCardPayload, signPayload } from './operator-signing.mjs';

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
  const payload = cmd === 'sign-release'
    ? releaseManifestPayload(input) : intentCardPayload(input);
  console.log(JSON.stringify(
    { payload, signature: signPayload(ensureKey(), payload) }));
} else {
  console.error('usage: init|public|sign-release|sign-intent');
  process.exit(2);
}
