// Upload verify 2026-12-25 (Operator: "is the job upload thing
// sorted out properly now?"): decompression caps + Android
// HAL-review wording. Live proof in
// JOBS-UPLOAD-VERIFY-2026-12-25.md.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { pdfText, sniffUpload } from '../pc-relay/job-ingest.mjs';

const pdfWithStream = comp => Buffer.concat([
  Buffer.from('%PDF-1.4\n2 0 obj<</Length ' + comp.length
    + '/Filter/FlateDecode>>stream\n', 'latin1'),
  comp,
  Buffer.from('\nendstream endobj\n%%EOF', 'latin1')]);

test('pdf decompression bomb refused bounded, not inflated', () => {
  // ~9MiB of text compresses tiny; per-stream cap is 8MiB.
  const bomb = zlib.deflateSync(Buffer.alloc(9 * 1024 * 1024, 65));
  assert.ok(bomb.length < 100 * 1024);
  assert.throws(() => pdfText(pdfWithStream(bomb)),
    /decompression cap/);
});

test('normal pdf stream still extracts with kerning spaces', () => {
  const stream = 'BT [(Fix) -400 (critical) -400 (widget)] TJ ET';
  const { text, pages } = pdfText(
    pdfWithStream(zlib.deflateSync(Buffer.from(stream))));
  assert.equal(pages, 1);
  assert.match(text, /Fix critical widget/);
});

test('sniff caps: oversize, binary text, pdf magic mismatch', () => {
  assert.equal(sniffUpload('a.txt',
    Buffer.alloc(10 * 1024 * 1024 + 1)).ok, false);
  assert.equal(sniffUpload('a.txt',
    Buffer.from([104, 0, 105])).ok, false);
  assert.equal(sniffUpload('a.txt',
    Buffer.from('%PDF-1.4 hi')).ok, false);
  assert.equal(sniffUpload('a.md', Buffer.from('# hi')).ok, true);
});

test('android upload wording is agent-review, not jobs created', () => {
  const html = fs.readFileSync(new URL(
    '../android/assets/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('sent to agent review'));
  assert.ok(html.includes('an agent approves before jobs open'));
  assert.ok(html.includes('already reviewed by an agent'));
  assert.ok(!html.includes("r.created + ' jobs created'"));
});

test('relay wraps pdf extraction errors as 400', () => {
  const relay = fs.readFileSync(new URL(
    '../pc-relay/relay.mjs', import.meta.url), 'utf8');
  assert.match(relay,
    /pdfText\(buf\)[\s\S]{0,200}catch \(e\) \{ return errJson\(res, 400/);
});
