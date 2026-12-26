// R2 presigned-URL interface (S3 SigV4 query signing, R2-compatible).
// READY BUT NOT PROVISIONED: no bucket, no keys, no deploy. HAL mints
// 15-60min URLs at send time; URLs are bearer secrets — never chat/board/log.
// Keys are injected by caller from secure storage; never stored here.
import { createHash, createHmac } from 'node:crypto';
const hmac = (k, d) => createHmac('sha256', k).update(d).digest();
const sha256hex = d => createHash('sha256').update(d).digest('hex');

export function presignUrl({ endpoint, bucket, key, method = 'GET', expiresSec = 900,
  accessKeyId, secretAccessKey, region = 'auto', now = new Date() }) {
  if (!endpoint || !bucket || !key || !accessKeyId || !secretAccessKey)
    throw new Error('presign: endpoint/bucket/key/credentials required (not provisioned)');
  if (expiresSec < 60 || expiresSec > 3600) throw new Error('presign: expiry must be 60-3600s (HAL policy 15-60m)');
  const host = new URL(endpoint).host;
  const date = now.toISOString().replace(/[:-]|\.\d{3}/g, '').slice(0, 15) + 'Z';
  const day = date.slice(0, 8), scope = `${day}/${region}/s3/aws4_request`;
  const path = `/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`;
  const q = new URLSearchParams({
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': `${accessKeyId}/${scope}`,
    'X-Amz-Date': date, 'X-Amz-Expires': String(expiresSec),
    'X-Amz-SignedHeaders': 'host',
  });
  const canonReq = [method, path, [...q.entries()].sort().map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&'),
    `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', date, scope, sha256hex(canonReq)].join('\n');
  const kSigning = hmac(hmac(hmac(hmac('AWS4' + secretAccessKey, day), region), 's3'), 'aws4_request');
  const sig = createHmac('sha256', kSigning).update(toSign).digest('hex');
  return `${endpoint.replace(/\/$/, '')}${path}?${q}&X-Amz-Signature=${sig}`;
}
// R2 economics (R2 lane): free 10GB, zero egress; 100GB fanout ~$1.35
// vs B2 $4.63 / S3 $56.30. Provisioning = Operator decision (signup/key holder).
