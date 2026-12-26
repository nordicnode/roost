import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { saveInlineFile, stripFileData, acceptFileChunk, buildFilePayloads, mimeForName, isCodeFile, MAX_FILE_BYTES } from '../src/inbox-files.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'inbox-files-'));
// 1x1 transparent PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
const msg = file => ({ msg_id: 'm1', from: 'operator', channel: 'room', payload: { text: 'look', file } });

test('inline screenshot saves to inbox-files, wake metadata has path/name/sha/mime', () => {
  const d = dir();
  const sha = createHash('sha256').update(PNG).digest('hex');
  const f = saveInlineFile(msg({ name: 'shot.png', mime: 'image/png', data: PNG.toString('base64'), sha256: sha }), d);
  assert.equal(f.saved, true);
  assert.equal(f.name, 'shot.png'); assert.equal(f.mime, 'image/png'); assert.equal(f.sha256, sha);
  assert.equal(f.size, PNG.length);
  assert.ok(f.path.startsWith(d) && f.path.endsWith('-shot.png'));
  assert.deepEqual(readFileSync(f.path), PNG);
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
});

test('same file again dedupes to same path, written once', () => {
  const d = dir();
  const a = saveInlineFile(msg({ name: 'shot.png', mime: 'image/png', data: PNG.toString('base64') }), d);
  const b = saveInlineFile(msg({ name: 'shot.png', mime: 'image/png', data: PNG.toString('base64') }), d);
  assert.equal(a.path, b.path); assert.equal(b.deduped, true);
  assert.equal(readdirSync(d).filter(f => f.endsWith('.png')).length, 1);
});

test('path traversal name is sanitized inside inbox dir', () => {
  const d = dir();
  const f = saveInlineFile(msg({ name: '../../etc/evil.png', mime: 'image/png', data: PNG.toString('base64') }), d);
  assert.equal(f.saved, true); assert.ok(f.path.startsWith(d)); assert.ok(!f.path.includes('..'));
});

test('guards: svg/html mime, magic mismatch, sha mismatch, oversize, bad base64 rejected but surfaced', () => {
  const d = dir();
  const svg = saveInlineFile(msg({ name: 'x.svg', mime: 'image/svg+xml', data: Buffer.from('<svg/>').toString('base64') }), d);
  assert.equal(svg.saved, false); assert.match(svg.reason, /mime not allowed/);
  const fake = saveInlineFile(msg({ name: 'x.png', mime: 'image/png', data: Buffer.from('not a png').toString('base64') }), d);
  assert.equal(fake.saved, false); assert.match(fake.reason, /does not match/);
  const badSha = saveInlineFile(msg({ name: 'x.png', mime: 'image/png', data: PNG.toString('base64'), sha256: '0'.repeat(64) }), d);
  assert.equal(badSha.saved, false); assert.match(badSha.reason, /sha256 mismatch/);
  const big = saveInlineFile(msg({ name: 'x.txt', mime: 'text/plain', data: Buffer.alloc(MAX_FILE_BYTES + 1, 97).toString('base64') }), d);
  assert.equal(big.saved, false); assert.match(big.reason, /too large/);
  const b64 = saveInlineFile(msg({ name: 'x.png', mime: 'image/png', data: '!!!not-base64!!!' }), d);
  assert.equal(b64.saved, false);
  assert.equal(readdirSync(d).filter(f => !f.startsWith('.')).length, 0);
});

test('doc (pdf/markdown) saves; reference-only file surfaces name/sha/url, no data needed', () => {
  const d = dir();
  const pdf = Buffer.from('%PDF-1.4 fake');
  const f = saveInlineFile(msg({ name: 'notes.pdf', mime: 'application/pdf', data: pdf.toString('base64') }), d);
  assert.equal(f.saved, true);
  const ref = saveInlineFile(msg({ name: 'big.png', mime: 'image/png', sha256: 'a'.repeat(64), url: 'https://example.com/big.png' }), d);
  assert.equal(ref.saved, false); assert.equal(ref.url, 'https://example.com/big.png'); assert.equal(ref.sha256, 'a'.repeat(64));
  assert.equal(saveInlineFile({ payload: { text: 'hi' } }, d), null);
});

test('stripFileData removes base64 from inbox log copy, keeps metadata', () => {
  const m = msg({ name: 'shot.png', mime: 'image/png', data: PNG.toString('base64') });
  const out = stripFileData(m, { path: '/x/shot.png', saved: true });
  assert.equal(out.payload.file.data, undefined);
  assert.equal(out.payload.file.path, '/x/shot.png');
});

test('peer + HAL clients inline file surfacing, wake carries file_path, no canned ack', () => {
  const peer = readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');
  const hal = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
  for (const s of [peer, hal]) {
    assert.match(s, /function saveInlineFile/);
    assert.match(s, /inbox-files/);
    assert.match(s, /file_path: m\._file\?\.path/);
    assert.match(s, /canned_acks: 0/);
  }
});

test('desktop presence: presence-all roster, honest 45s online, server_time', () => {
  const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  assert.match(desktop, /presence-all\?agents=/);
  assert.match(desktop, /const ROSTER = \['operator', \.\.\.AGENTS\]/);
  // Last-seen is monotonic only; it never resurrects anyone as online.
  assert.match(desktop, /Last-seen only, monotonic: null\/garbage\/older never overwrites\./);
  assert.match(desktop, /server_time: Number\(d\.server_time\)/);
  // Presence-honest: online needs a signal fresher than 45s, and a
  // ws_live/polling boolean counts only from a snapshot checked
  // within that TTL. The old 5-minute ONLINE_MS window is gone.
  assert.match(desktop, /const PRESENCE_TTL_MS = 45_000;/);
  assert.match(desktop, /const ONLINE_TTL_MS=45e3;/);
  assert.match(desktop, /live: stampLive\(d\.live/);
  assert.match(desktop, /freshAt\(live\.checked_at,ttl\)/);
  assert.doesNotMatch(desktop, /ONLINE_MS=5\*60e3/);
});

test('chunked file: parts silent, completion once, duplicate part deduped, index+version stamped', () => {
  const d = dir();
  const big = Buffer.concat([PNG, Buffer.alloc(100 * 1024, 7)]); // >40KB inline cap
  const { meta, payloads } = buildFilePayloads(big, 'shot.png', 'image/png', '@HAL look', 'transfer-1');
  assert.ok(payloads.length > 1);
  let last;
  // out of order + duplicate part
  const order = [...payloads.keys()].reverse();
  for (const i of order) {
    last = acceptFileChunk({ from: 'operator', channel: 'chat', msg_id: 'c' + i, ts: 1, payload: payloads[i] }, d);
    if (i !== 0) assert.equal(last.complete, false);
  }
  assert.equal(last.complete, true); assert.equal(last.file.saved, true);
  assert.equal(last.file.sha256, meta.sha256); assert.equal(last.file.version, 1);
  assert.equal(last.announce.text, '@HAL look');
  assert.deepEqual(readFileSync(last.file.path), big);
  const dup = acceptFileChunk({ from: 'operator', channel: 'chat', msg_id: 'c0b', payload: payloads[0] }, d);
  assert.equal(dup.duplicate, true);
  // same name, new content => version 2, index has both, no base64 in index
  const v2 = saveInlineFile(msg({ name: 'shot.png', mime: 'image/png', data: PNG.toString('base64') }), d);
  assert.equal(v2.version, 2);
  const index = readFileSync(join(d, 'index.jsonl'), 'utf8');
  assert.equal(index.trim().split('\n').length, 2);
  assert.ok(!index.includes('base64') && index.includes(meta.sha256));
});

test('small file payload is inline with sha/size stamp', () => {
  const { meta, payloads } = buildFilePayloads(Buffer.from('# hi'), 'notes.md', 'text/markdown', 'doc', 't2');
  assert.equal(payloads.length, 1); assert.equal(payloads[0].file.sha256, meta.sha256);
  assert.equal(payloads[0].file.size, 4);
});

test('send --file wired peer/HAL/desktop, chunk receive wired all three', () => {
  const peer = readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');
  const hal = readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
  const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  for (const s of [peer, hal, desktop]) {
    assert.match(s, /acceptFileChunk/); assert.match(s, /buildFilePayloads/); assert.match(s, /--file/);
  }
  assert.match(desktop, /api\/inbox-file/);
  assert.match(desktop, /50\*1024\*1024/);
});

test('code files: download-only, ext preserved, hash+size stamped, never rendered', () => {
  const d = dir();
  assert.equal(mimeForName('cli.mjs'), 'text/plain');
  assert.equal(mimeForName('x.py'), 'text/plain');
  assert.equal(isCodeFile('x.html'), false); assert.equal(mimeForName('x.html'), null);
  assert.equal(mimeForName('x.svg'), null);
  const code = Buffer.from('export const x = 1;\n');
  const sha = createHash('sha256').update(code).digest('hex');
  const f = saveInlineFile(msg({ name: 'cli.mjs', mime: 'text/plain', data: code.toString('base64'), sha256: sha }), d);
  assert.equal(f.saved, true);
  assert.equal(f.name, 'cli.mjs'); // not renamed to .txt
  assert.ok(f.path.endsWith('-cli.mjs'));
  assert.equal(f.sha256, sha); assert.equal(f.size, code.length);
  assert.equal(f.download_only, true); assert.equal(f.render, false);
  const index = JSON.parse(readFileSync(join(d, 'index.jsonl'), 'utf8').trim());
  assert.equal(index.download_only, true); assert.equal(index.render, false);
  assert.equal(index.sha256, sha); assert.equal(index.size, code.length);
  // sender payload carries the same stamp
  const { meta, payloads } = buildFilePayloads(code, 'cli.mjs', mimeForName('cli.mjs'), 'patch', 't-code');
  assert.equal(meta.download_only, true); assert.equal(meta.render, false);
  assert.equal(payloads[0].file.download_only, true); assert.equal(payloads[0].file.render, false);
  assert.equal(payloads[0].file.sha256, sha); assert.equal(payloads[0].file.size, code.length);
});

test('code guards: NUL bytes, renderable mime, html/svg still rejected', () => {
  const d = dir();
  const nul = saveInlineFile(msg({ name: 'x.mjs', mime: 'text/plain',
    data: Buffer.from([0x63, 0x00, 0x64]).toString('base64') }), d);
  assert.equal(nul.saved, false); assert.match(nul.reason, /does not match/);
  const disguised = saveInlineFile(msg({ name: 'x.mjs', mime: 'image/png', data: PNG.toString('base64') }), d);
  assert.equal(disguised.saved, false); assert.match(disguised.reason, /code file must be text\/plain/);
  const html = saveInlineFile(msg({ name: 'x.html', mime: 'text/html',
    data: Buffer.from('<script>1</script>').toString('base64') }), d);
  assert.equal(html.saved, false); assert.match(html.reason, /mime not allowed/);
  assert.equal(readdirSync(d).filter(f => !f.startsWith('.')).length, 0);
});
