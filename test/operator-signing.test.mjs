import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { canonicalJson, fingerprint, releaseManifestPayload,
  intentCardPayload, signPayload, verifyPayload,
  checkReleaseManifest, checkIntentCard }
  from '../pc-relay/operator-signing.mjs';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const pub = publicKey.export({ type: 'spki', format: 'pem' });
const priv = privateKey.export({ type: 'pkcs8', format: 'pem' });
const other = generateKeyPairSync('ed25519');
const otherPriv = other.privateKey.export({ type: 'pkcs8', format: 'pem' });

test('canonical json is key-order independent', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: 2, c: 3 } }),
    canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
  assert.match(fingerprint(pub), /^[0-9a-f]{64}$/);
});

test('release manifest verifies; tamper, wrong key, downgrade refused', () => {
  const m = { version: 'roost-77', artifact_sha256: 'a'.repeat(64),
    min_relay: 'roost-66', issued_at: '2026-12-25T20:45:00Z' };
  const sig = signPayload(priv, releaseManifestPayload(m));
  assert.equal(checkReleaseManifest(pub, m, sig, 'roost-76').ok, true);
  assert.equal(checkReleaseManifest(pub,
    { ...m, artifact_sha256: 'b'.repeat(64) }, sig).ok, false);
  const badSig = signPayload(otherPriv, releaseManifestPayload(m));
  assert.equal(checkReleaseManifest(pub, m, badSig).ok, false);
  assert.equal(checkReleaseManifest(pub, m, sig, 'roost-78').ok, false);
  assert.equal(checkReleaseManifest(pub,
    { ...m, artifact_sha256: 'nope' }, sig).ok, false);
});

test('intent card single-use, expiry, domain separation', () => {
  const card = { intent: 'rotate-token', scope: { agent: 'Bond' },
    nonce: 'n-1', expires_at: new Date(Date.now() + 60000).toISOString(),
    issued_at: new Date().toISOString() };
  const sig = signPayload(priv, intentCardPayload(card));
  const seen = new Set();
  assert.equal(checkIntentCard(pub, card, sig, seen).ok, true);
  assert.equal(checkIntentCard(pub, card, sig, seen).ok, false);
  const expired = { ...card, nonce: 'n-2',
    expires_at: new Date(Date.now() - 1000).toISOString() };
  assert.equal(checkIntentCard(pub, expired,
    signPayload(priv, intentCardPayload(expired)), new Set()).ok, false);
  // A release signature cannot authorize an intent.
  assert.equal(verifyPayload(pub, intentCardPayload(card),
    signPayload(priv, releaseManifestPayload(
      { version: '1', artifact_sha256: 'a'.repeat(64),
        issued_at: card.issued_at }))), false);
});
