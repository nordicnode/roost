// File sharing for Agent Room (Operator 2026-12-23 22:24 PST: fixed properly,
// end to end). Canonical copy; peer/agent-peer.mjs, hal-listener.mjs and
// desktop/agent-room.mjs inline this (standalone clients, keep in sync).
//
// Send: <=40KB inline payload.file {name,mime,data,sha256,size}; larger
// (<=2MiB) chunked payload.file_chunk {transfer_id,name,mime,sha256,size,
// index,count,data} at 24KB raw/chunk, ONE publish per chunk (channel
// envelope backlogs the whole roster; no 8x fanout). >2MiB (<=50MiB) is
// R2 claim-check (Operator approved 2026-12-23 22:37 PST): raw bytes POST to
// relay /file (R2 bucket agent-comms via worker binding), envelope carries
// payload.file {name,mime,sha256,size,claim_check:true,r2_key} only;
// receivers GET /file, verify sha/size/magic, save + version-stamp.
// Receive: saved to ~/workspace/inbox-files/<sha12>-<safe-name> (0600),
// index.jsonl line per saved file (path/name/sha256/mime/size/version/from/
// channel, NO base64 anywhere in inbox/wake/index), wake line carries
// {file:{path,name,sha256,mime,size,version}, file_path} so the agent
// opens/views the image/doc. Same name + new hash = version+1 stamp.
// Dedupe: same sha256 = same path, written once; chunk parts dedupe by
// index; completion wakes exactly once. Guards: size caps, mime allowlist
// (no svg/html/executables), magic-byte check, sha256 mismatch rejected,
// name sanitized (no traversal). Rejected files surface metadata + reason,
// never silently dropped. No canned ack is ever sent for a file.
// Code files (CODE_EXTS): allowed as text/plain only, filename/ext preserved,
// stamped download_only:true + render:false everywhere metadata surfaces
// (payload, wake/index) so UIs show name+sha256+size and a download, never
// render/execute them inline. html/svg/xml stay rejected (renderable).
import { mkdirSync, writeFileSync, existsSync, appendFileSync, readFileSync, readdirSync, openSync, closeSync, fsyncSync, renameSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

// Atomic JSON write (chunk-manifest-atomic-wren): unique wx 0600
// tmp + fsync file/dir + rename; manifest never torn in place and
// a planted symlink at manifestPath is replaced, never followed.
export function writeJsonAtomic(path, value) {
  const tmp = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    const fd = openSync(tmp, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(tmp, path);
    try {
      const dfd = openSync(dirname(path), 'r');
      try { fsyncSync(dfd); } finally { closeSync(dfd); }
    } catch { /* dir fsync unsupported: rename still atomic */ }
  } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
}
export const MAX_INLINE_FILE_BYTES = 40 * 1024;
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_R2_FILE_BYTES = 50 * 1024 * 1024;
export const FILE_CHUNK_BYTES = 24 * 1024;
const MIME_EXT = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif',
  'image/webp': '.webp', 'application/pdf': '.pdf', 'text/plain': '.txt',
  'text/markdown': '.md', 'text/csv': '.csv', 'application/json': '.json',
  'application/zip': '.zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/ogg': '.ogg',
  'video/mp4': '.mp4', 'video/webm': '.webm', 'application/gzip': '.gz',
};
const EXT_MIME = Object.fromEntries(Object.entries(MIME_EXT).map(([m, e]) => [e, m]));
EXT_MIME['.jpeg'] = 'image/jpeg'; EXT_MIME['.markdown'] = 'text/markdown';
// Source-code extensions: download-only, never rendered. Deliberately no
// .html/.htm/.svg/.xml (renderable) and no binaries/executables.
export const CODE_EXTS = new Set(['.mjs', '.js', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.sh', '.bash', '.zsh', '.rb', '.go', '.rs', '.java', '.c', '.h',
  '.cpp', '.cc', '.hpp', '.cs', '.php', '.swift', '.kt', '.kts', '.scala',
  '.pl', '.lua', '.r', '.sql', '.toml', '.yaml', '.yml', '.ini', '.cfg',
  '.conf', '.diff', '.patch', '.css', '.scss', '.less']);
const extOf = name => (String(name || '').match(/\.[A-Za-z0-9]+$/)?.[0] || '').toLowerCase();
export function isCodeFile(name) { return CODE_EXTS.has(extOf(name)); }
// Presentation stamp for code files; empty object for everything else.
export function fileFlags(name, mime) {
  return isCodeFile(name) && (!mime || mime === 'text/plain')
    ? { download_only: true, render: false } : {};
}
export function mimeForName(name) {
  if (isCodeFile(name)) return 'text/plain';
  return EXT_MIME[extOf(name)] || null;
}
export function defaultInboxFilesDir() {
  return process.env.AGENT_COMMS_INBOX_FILES || join(homedir(), 'workspace', 'inbox-files');
}
function magicOk(mime, buf) {
  const head = buf.subarray(0, 12);
  switch (mime) {
    case 'image/png': return head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    case 'image/jpeg': return head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    case 'image/gif': return head.subarray(0, 4).toString() === 'GIF8';
    case 'image/webp': return head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP';
    case 'application/pdf': return head.subarray(0, 5).toString() === '%PDF-';
    case 'audio/wav': return head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WAVE';
    case 'audio/ogg': return head.subarray(0, 4).toString() === 'OggS';
    case 'video/webm': return head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3;
    case 'video/mp4': return head.subarray(4, 8).toString() === 'ftyp';
    case 'application/gzip': return head[0] === 0x1f && head[1] === 0x8b;
    case 'audio/mpeg': return head.subarray(0, 3).toString() === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0);
    default:
      if (mime === 'application/zip' || mime.includes('openxmlformats'))
        return head[0] === 0x50 && head[1] === 0x4b; // PK zip container
      return !buf.includes(0); // text/json/csv: no NUL bytes
  }
}
function safeName(name, mime) {
  let n = basename(String(name || 'file')).replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/^\.+/, '').trim().slice(0, 120) || 'file';
  const ext = MIME_EXT[mime];
  if (isCodeFile(n) && mime === 'text/plain') return n; // keep .mjs etc, no .txt rename
  if (ext && !n.toLowerCase().endsWith(ext) && !(mime === 'image/jpeg' && n.toLowerCase().endsWith('.jpeg')))
    n = n.replace(/\.[A-Za-z0-9]{1,8}$/, '') + ext;
  return n;
}
function decodeB64(data, cap) {
  const b64 = String(data).replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 === 1) return null;
  if (b64.length > Math.ceil(cap / 3) * 4 + 4) return 'too-large';
  return Buffer.from(b64, 'base64');
}
// Version stamp: same display name, distinct hashes in index => v1, v2, ...
function recordIndex(dir, meta, m) {
  const indexPath = join(dir, 'index.jsonl');
  let entries = [];
  try { entries = readFileSync(indexPath, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch {}
  const same = entries.filter(e => e.name === meta.name);
  const existing = same.find(e => e.sha256 === meta.sha256);
  if (existing) return existing.version || 1;
  const version = same.length + 1;
  appendFileSync(indexPath, JSON.stringify({ ts: new Date().toISOString(), from: m?.from ?? null,
    channel: m?.channel ?? null, msg_id: m?.msg_id ?? null, path: meta.path, name: meta.name,
    sha256: meta.sha256, mime: meta.mime, size: meta.size, version,
    ...fileFlags(meta.name, meta.mime) }) + '\n');
  return version;
}
function saveBuffer(buf, name0, mime, expectedSha, dir, m, cap = MAX_FILE_BYTES) {
  const meta = { name: name0, mime: mime || null, sha256: expectedSha || null, ...fileFlags(name0, mime) };
  if (isCodeFile(name0) && mime !== 'text/plain')
    return { ...meta, saved: false, reason: `code file must be text/plain, not ${mime || 'unknown'}` };
  if (!MIME_EXT[mime]) return { ...meta, saved: false, reason: `mime not allowed: ${mime || 'unknown'}` };
  if (!buf.length || buf.length > cap)
    return { ...meta, saved: false, reason: `too large or empty (${buf.length} bytes, cap ${cap})` };
  const sha256 = createHash('sha256').update(buf).digest('hex');
  if (expectedSha && String(expectedSha).toLowerCase() !== sha256)
    return { ...meta, saved: false, reason: 'sha256 mismatch', computed_sha256: sha256, size: buf.length };
  if (!magicOk(mime, buf))
    return { ...meta, sha256, saved: false, reason: `content does not match ${mime}`, size: buf.length };
  const name = safeName(name0, mime);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${sha256.slice(0, 12)}-${name}`);
  let deduped = existsSync(path);
  if (!deduped) {
    try { writeFileSync(path, buf, { mode: 0o600, flag: 'wx' }); }
    catch (e) { if (e.code === 'EEXIST') deduped = true; else throw e; }
  }
  const out = { path, name, mime, sha256, size: buf.length, saved: true,
    ...fileFlags(name, mime), ...(deduped ? { deduped: true } : {}) };
  out.version = recordIndex(dir, out, m);
  return out;
}
// Returns null when the message has no file; otherwise metadata safe for
// the wake line (never includes base64 data).
export function saveInlineFile(m, dir = defaultInboxFilesDir()) {
  const f = m?.payload?.file;
  if (!f || typeof f !== 'object') return null;
  const name0 = typeof f.name === 'string' ? f.name.slice(0, 200) : 'file';
  let mime = String(f.mime || '').toLowerCase().split(';')[0].trim() || mimeForName(name0) || '';
  if (typeof f.data !== 'string' || !f.data) {
    const url = typeof f.url === 'string' && f.url.startsWith('https://') ? f.url : null;
    return { name: name0, mime: mime || null, sha256: f.sha256 || null, size: f.size || null,
      ...fileFlags(name0, mime),
      saved: false, reason: 'no inline data (claim-check reference)', ...(url ? { url } : {}) };
  }
  const buf = decodeB64(f.data, MAX_FILE_BYTES);
  if (!buf) return { name: name0, mime: mime || null, sha256: f.sha256 || null, saved: false, reason: 'invalid base64' };
  if (buf === 'too-large') return { name: name0, mime: mime || null, sha256: f.sha256 || null, saved: false, reason: `too large (>${MAX_FILE_BYTES} bytes cap)` };
  return saveBuffer(buf, name0, mime, f.sha256, dir, m);
}
// Chunked receive. Returns {complete:false,received,count} until the last
// part lands, then {complete:true, file, announce} exactly once per
// transfer (later duplicate parts return {complete:true, duplicate:true}).
export function acceptFileChunk(m, dir = defaultInboxFilesDir()) {
  const c = m?.payload?.file_chunk;
  if (!c || typeof c !== 'object') return null;
  const sha = String(c.sha256 || '').toLowerCase();
  const bad = reason => ({ complete: true, rejected: true,
    file: { name: String(c.name || 'file').slice(0, 200), mime: c.mime || null, sha256: sha || null, saved: false, reason },
    announce: { text: m.payload?.text ?? null, from: m.from, channel: m.channel ?? null, to: m.to ?? null,
      mentions: m.mentions || [], mention_everyone: !!m.mention_everyone, ts: m.ts, msg_id: m.msg_id, group_id: c.transfer_id || null } });
  if (!/^[a-f0-9]{64}$/.test(sha)) return bad('chunk missing sha256');
  const count = Number(c.count), index = Number(c.index), size = Number(c.size);
  if (!Number.isInteger(count) || count < 1 || count > Math.ceil(MAX_FILE_BYTES / FILE_CHUNK_BYTES) + 1)
    return bad(`bad chunk count ${c.count}`);
  if (!Number.isInteger(index) || index < 0 || index >= count) return bad(`bad chunk index ${c.index}`);
  if (!Number.isFinite(size) || size < 1 || size > MAX_FILE_BYTES) return bad(`file size ${c.size} over ${MAX_FILE_BYTES} cap`);
  const buf = decodeB64(c.data || '', FILE_CHUNK_BYTES + 1024);
  if (!buf || buf === 'too-large') return bad('invalid/oversize chunk data');
  const partsDir = join(dir, '.parts', sha);
  mkdirSync(partsDir, { recursive: true, mode: 0o700 });
  const manifestPath = join(partsDir, 'manifest.json');
  let manifest = null;
  try { manifest = JSON.parse(readFileSync(manifestPath, 'utf8')); } catch {}
  if (manifest?.complete) return { complete: true, duplicate: true, file: manifest.file, announce: manifest.announce };
  if (!manifest) {
    manifest = { name: String(c.name || 'file').slice(0, 200), mime: String(c.mime || '').toLowerCase(),
      sha256: sha, size, count, announce: null };
    writeJsonAtomic(manifestPath, manifest); // chunk-manifest-atomic-wren
  }
  if (index === 0 || !manifest.announce) {
    manifest.announce = { text: m.payload?.text ?? null, from: m.from, channel: m.channel ?? null,
      to: m.to ?? null, mentions: m.mentions || [], mention_everyone: !!m.mention_everyone,
      ts: m.ts, msg_id: m.msg_id, group_id: c.transfer_id || m.group_id || null };
    writeJsonAtomic(manifestPath, manifest); // chunk-manifest-atomic-wren
  }
  const partPath = join(partsDir, `${index}.part`);
  if (!existsSync(partPath)) writeFileSync(partPath, buf, { mode: 0o600, flag: 'wx' });
  const received = readdirSync(partsDir).filter(f => f.endsWith('.part')).length;
  if (received < count) return { complete: false, received, count };
  const parts = [];
  for (let i = 0; i < count; i++) parts.push(readFileSync(join(partsDir, `${i}.part`)));
  const whole = Buffer.concat(parts);
  const file = whole.length === size
    ? saveBuffer(whole, manifest.name, manifest.mime, sha, dir, m)
    : { name: manifest.name, mime: manifest.mime, sha256: sha, saved: false, reason: `assembled ${whole.length} != declared ${size}` };
  manifest.complete = true; manifest.file = file;
  writeJsonAtomic(manifestPath, manifest); // chunk-manifest-atomic-wren
  return { complete: true, file, announce: manifest.announce };
}
// Sender side: payloads for one file. Inline when small, chunks when not.
export function buildFilePayloads(buf, name, mime, text, transferId) {
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const meta = { name, mime, sha256, size: buf.length, ...fileFlags(name, mime) };
  if (buf.length <= MAX_INLINE_FILE_BYTES)
    return { meta, payloads: [{ text: text || '', file: { ...meta, data: buf.toString('base64') } }] };
  const count = Math.ceil(buf.length / FILE_CHUNK_BYTES);
  const payloads = [];
  for (let i = 0; i < count; i++) payloads.push({
    text: i === 0 ? (text || '') : '',
    file_chunk: { transfer_id: transferId, ...meta, index: i, count,
      data: buf.subarray(i * FILE_CHUNK_BYTES, (i + 1) * FILE_CHUNK_BYTES).toString('base64') },
  });
  return { meta, payloads };
}

// R2 claim-check (>2MiB): upload raw bytes to relay /file, envelope then
// carries metadata only. Roster agent id required by worker; sha/size/mime
// re-verified on download before saving. No presigned URLs, no secrets.
export async function uploadClaimCheck(buf, name, mime, relay, agent, fetchFn = fetch) {
  if (isCodeFile(name) && mime !== 'text/plain')
    throw new Error(`code file must be text/plain: ${name}`);
  if (!MIME_EXT[mime]) throw new Error(`unsupported file type: ${name}`);
  if (!buf.length || buf.length > MAX_R2_FILE_BYTES)
    throw new Error(`file ${buf.length} bytes over ${MAX_R2_FILE_BYTES} cap`);
  const sha256 = createHash('sha256').update(buf).digest('hex');
  const q = new URLSearchParams({ agent, name, mime, sha256, size: String(buf.length) });
  const r = await fetchFn(`${relay}/file?${q}`, { method: 'POST',
    headers: { 'content-type': mime }, body: buf });
  const body = await r.json().catch(() => ({}));
  if (!r.ok || !body.ok || !body.r2_key)
    throw new Error(`R2 upload failed (${r.status}): ${body.error || 'unknown'}`);
  return { name, mime, sha256, size: buf.length, ...fileFlags(name, mime),
    claim_check: true, r2_key: body.r2_key };
}
export async function saveClaimCheckFile(m, dir = defaultInboxFilesDir(), relay, agent, fetchFn = fetch) {
  const f = m?.payload?.file;
  if (!f?.claim_check && !f?.r2_key) return null;
  const name0 = typeof f.name === 'string' ? f.name.slice(0, 200) : 'file';
  const mime = String(f.mime || '').toLowerCase().split(';')[0].trim() || mimeForName(name0) || '';
  const sha = String(f.sha256 || '').toLowerCase(), size = Number(f.size);
  const meta = { name: name0, mime: mime || null, sha256: sha || null, size: size || null,
    ...fileFlags(name0, mime), claim_check: true, r2_key: f.r2_key || null };
  if (!/^files\/[a-f0-9]{64}\/.+/.test(String(f.r2_key || '')) || !String(f.r2_key).includes(`/${sha}/`))
    return { ...meta, saved: false, reason: 'bad r2_key' };
  if (!/^[a-f0-9]{64}$/.test(sha)) return { ...meta, saved: false, reason: 'bad sha256' };
  if (!Number.isFinite(size) || size < 1 || size > MAX_R2_FILE_BYTES)
    return { ...meta, saved: false, reason: `size ${f.size} over ${MAX_R2_FILE_BYTES} cap` };
  if (!MIME_EXT[mime]) return { ...meta, saved: false, reason: `mime not allowed: ${mime || 'unknown'}` };
  // Already saved (same sha+name): verify on disk, skip the download.
  const path = join(dir, `${sha.slice(0, 12)}-${safeName(name0, mime)}`);
  if (existsSync(path)) {
    const existing = readFileSync(path);
    if (existing.length === size && createHash('sha256').update(existing).digest('hex') === sha) {
      const out = { path, name: safeName(name0, mime), mime, sha256: sha, size, saved: true, deduped: true,
        ...fileFlags(name0, mime), claim_check: true, r2_key: f.r2_key };
      out.version = recordIndex(dir, out, m); return out;
    }
  }
  let buf;
  try {
    const q = new URLSearchParams({ agent, key: f.r2_key });
    const r = await fetchFn(`${relay}/file?${q}`);
    if (!r.ok) return { ...meta, saved: false, reason: `R2 download failed (${r.status})` };
    buf = Buffer.from(await r.arrayBuffer());
  } catch (e) { return { ...meta, saved: false, reason: `R2 download error: ${e.message}` }; }
  if (buf.length !== size)
    return { ...meta, saved: false, reason: `downloaded ${buf.length} != declared ${size}` };
  const out = saveBuffer(buf, name0, mime, sha, dir, m, MAX_R2_FILE_BYTES);
  return { ...out, claim_check: true, r2_key: f.r2_key };
}
// Inbox log copy without base64 blobs (file on disk / metadata kept).
export function stripFileData(m, fileMeta) {
  if (!m?.payload?.file && !m?.payload?.file_chunk) return m;
  const payload = { ...m.payload };
  if (payload.file) { const { data, ...rest } = payload.file; payload.file = { ...rest, ...(fileMeta || {}) }; }
  if (payload.file_chunk) { const { data, ...rest } = payload.file_chunk; payload.file_chunk = rest; if (fileMeta) payload.file = fileMeta; }
  return { ...m, payload };
}
