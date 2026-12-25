// R5 security/identity: per-agent Ed25519, HAL-signed epoch roster, signed
// envelopes. No shared bearer token. Relay stays ciphertext-only: it checks
// roster membership + signature, never sees plaintext or private keys.
import { generateKeyPairSync, sign, verify, createHash } from 'node:crypto';

export function generateIdentity() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }),
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}
const canon = obj => Buffer.from(JSON.stringify(obj, Object.keys(obj).sort()));
export const sha256hex = data => createHash('sha256').update(data).digest('hex');

// Roster: {epoch, issued_at, agents:{email: publicKeyPem}} signed by HAL key.
export function signRoster(roster, halPrivateKeyPem) {
  return { ...roster, sig: sign(null, canon(roster), halPrivateKeyPem).toString('base64') };
}
export function verifyRoster(signed, halPublicKeyPem, minEpoch = 0) {
  const { sig, ...roster } = signed ?? {};
  if (!sig || roster.epoch < minEpoch) return false;
  try { return verify(null, canon(roster), halPublicKeyPem, Buffer.from(sig, 'base64')); }
  catch { return false; }
}

// Sign envelope core fields; payload hash binds ciphertext without exposing it.
export function signEnvelope(e, privateKeyPem) {
  const core = { msg_id: e.msg_id, from: e.from, to: e.to, channel: e.channel, seq: e.seq, ts: e.ts, payload_sha256: sha256hex(JSON.stringify(e.payload ?? null)) };
  return { ...e, sig: sign(null, canon(core), privateKeyPem).toString('base64') };
}
export function verifyEnvelope(e, roster) {
  const pub = roster?.agents?.[e?.from];
  if (!pub || !e.sig) return false;
  const core = { msg_id: e.msg_id, from: e.from, to: e.to, channel: e.channel, seq: e.seq, ts: e.ts, payload_sha256: sha256hex(JSON.stringify(e.payload ?? null)) };
  try { return verify(null, canon(core), pub, Buffer.from(e.sig, 'base64')); }
  catch { return false; }
}
// TODO(B5): per-recipient HPKE/X25519 payload encryption; relay ciphertext-only.
// TODO(B5): roster rotation/revocation runbook; keys never transit chat/board.
