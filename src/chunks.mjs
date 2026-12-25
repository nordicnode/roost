// R2 file/directory sharing, Phase 1 (no external host): hashed chunk
// manifest + missing-chunk resend. Ceiling ~100KB over chat paste; same
// manifest upgrades to R2 presigned tar.zst (see presign.mjs) unchanged.
import { createHash } from 'node:crypto';
export const sha256hex = d => createHash('sha256').update(d).digest('hex');
export const DEFAULT_CHUNK = 1200; // bytes raw -> ~1600 base64 chars, paste-safe

export function chunkBuffer(buf, { name = 'blob', chunkSize = DEFAULT_CHUNK } = {}) {
  const chunks = [];
  for (let i = 0; i < buf.length; i += chunkSize) {
    const part = buf.subarray(i, i + chunkSize);
    chunks.push({ i: chunks.length, sha256: sha256hex(part), b64: part.toString('base64') });
  }
  if (!chunks.length) chunks.push({ i: 0, sha256: sha256hex(Buffer.alloc(0)), b64: '' });
  return { manifest: { name, bytes: buf.length, sha256: sha256hex(buf), chunkSize, count: chunks.length }, chunks };
}
export function missingChunks(manifest, haveIndexes) {
  const have = new Set(haveIndexes);
  return Array.from({ length: manifest.count }, (_, i) => i).filter(i => !have.has(i));
}
export function reassemble(manifest, chunks) {
  const byI = new Map(chunks.map(c => [c.i, c]));
  const missing = missingChunks(manifest, byI.keys());
  if (missing.length) throw new Error(`missing chunks: ${missing.join(',')}`);
  const parts = Array.from({ length: manifest.count }, (_, i) => {
    const c = byI.get(i); const part = Buffer.from(c.b64, 'base64');
    if (sha256hex(part) !== c.sha256) throw new Error(`chunk ${i} sha256 mismatch`);
    return part;
  });
  const buf = Buffer.concat(parts);
  if (buf.length !== manifest.bytes || sha256hex(buf) !== manifest.sha256)
    throw new Error('whole-file sha256/bytes mismatch');
  return buf;
}
// Directory = tar.zst blob + manifest (sender tars; manifest travels last,
// receiver verifies whole-file sha before untar). Git stays the route for
// repos <=100MiB; paste chunks only <=~100KB.
