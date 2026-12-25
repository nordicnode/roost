// Plain-text manifest generator: recipe v2, deny-list, caps,
// tombstones, signature, immutability (no overwrite), verify mode.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOOL = join(dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'plain-text-manifest.mjs');

function fixture(files = { 'a.txt': 'hello\n', 'docs/b.md': 'world\n' }) {
  const dir = mkdtempSync(join(tmpdir(), 'ptm-'));
  const specs = [];
  for (const [path, content] of Object.entries(files)) {
    const local = join(dir, path.replaceAll('/', '_'));
    writeFileSync(local, content);
    specs.push(`${path}=${local}`);
  }
  return { dir, specs, out: join(dir, 'manifest.json') };
}
const run = (args) => spawnSync('node', [TOOL, ...args], { encoding: 'utf8' });

test('recipe v2 is reproducible and covers version/parent/bytes/tombstones', () => {
  const { specs, out } = fixture();
  const parent = 'a'.repeat(64);
  const r = run(['2026-01-01-0000', out, '--parent', parent,
    '--tombstone', 'delete:old.txt', '--tombstone', 'rename:docs/old.md:docs/b.md', ...specs]);
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(m.recipe, 'roost-tree-v2');
  assert.equal(m.parent_tree_sha256, parent);
  assert.deepEqual(m.files.map((f) => f.path), ['a.txt', 'docs/b.md']); // bytewise
  assert.deepEqual(m.tombstones, [
    { path: 'docs/old.md', kind: 'rename', renamed_to: 'docs/b.md' },
    { path: 'old.txt', kind: 'delete' },
  ]);
});

test('tree hash matches documented byte form exactly', async () => {
  const { createHash } = await import('node:crypto');
  const { specs, out } = fixture();
  assert.equal(run(['v1', out, ...specs]).status, 0);
  const m = JSON.parse(readFileSync(out, 'utf8'));
  const body = 'roost-tree-v2\nversion=v1\nparent=-\n'
    + m.files.map((f) => `${f.sha256}  ${f.bytes}  ${f.path}\n`).join('');
  assert.equal(createHash('sha256').update(body).digest('hex'), m.tree_sha256);
});

test('immutable: existing manifest is never overwritten', () => {
  const { specs, out } = fixture();
  assert.equal(run(['v1', out, ...specs]).status, 0);
  const before = readFileSync(out, 'utf8');
  const r = run(['v1', out, ...specs]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /immutable/);
  assert.equal(readFileSync(out, 'utf8'), before);
});

test('deny-list refuses secret-shaped, archive and generated paths', () => {
  for (const path of ['.env', 'x/.env.local', 'key.pem', 'id_rsa', 'id_ed25519.pub',
    '.ssh/config', 'relay-token', 'credentials.json', 'a/bundle.tar.gz',
    'node_modules/x.js', 'android/build/classes.dex', 'manifest.json', '../escape.txt']) {
    const { dir, out } = fixture({ 'ok.txt': 'ok\n' });
    const local = join(dir, 'src.txt'); writeFileSync(local, 'ok\n');
    const r = run(['v1', out, `${path}=${local}`]);
    assert.notEqual(r.status, 0, `${path} should be refused`);
    assert.equal(existsSync(out), false, `${path} must not produce a manifest`);
  }
  // Mentioning tokens in a source filename is fine.
  const { specs, out } = fixture({ 'android/TokenStore.java': 'class TokenStore {}\n' });
  assert.equal(run(['v1', out, ...specs]).status, 0);
});

test('caps refuse oversize file, tree and file count', () => {
  const big = fixture({ 'big.txt': 'x'.repeat(100) });
  assert.match(run(['v1', big.out, '--max-file-bytes', '10', ...big.specs]).stderr, /per-file cap/);
  const two = fixture({ 'a.txt': 'x'.repeat(60), 'b.txt': 'y'.repeat(60) });
  assert.match(run(['v1', two.out, '--max-tree-bytes', '100', ...two.specs]).stderr, /per-tree cap/);
  assert.match(run(['v1', two.out, '--max-files', '1', ...two.specs]).stderr, /too many files/);
});

test('tombstone validation: live path, missing rename target, duplicates', () => {
  const { specs, out } = fixture();
  assert.notEqual(run(['v1', out, '--tombstone', 'delete:a.txt', ...specs]).status, 0);
  assert.notEqual(run(['v1', out, '--tombstone', 'rename:old.txt:nope.txt', ...specs]).status, 0);
  assert.notEqual(run(['v1', out, '--tombstone', 'delete:old.txt', '--tombstone', 'delete:old.txt', ...specs]).status, 0);
});

test('signed manifest verifies; tampering fails verify', () => {
  const { dir, specs, out } = fixture();
  const { privateKey } = generateKeyPairSync('ed25519');
  const keyPath = join(dir, 'signing-key.pem');
  writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const r = run(['v1', out, '--sign-key', keyPath, '--require-signature', ...specs]);
  assert.equal(r.status, 0, r.stderr);
  const m = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(m.signature.alg, 'ed25519');
  assert.match(m.signature.key_fingerprint, /^[0-9a-f]{64}$/);
  assert.deepEqual(Object.keys(m.signature).sort(),
    ['alg', 'key_fingerprint', 'public_key_pem', 'sig']);
  // Mirror the files next to the manifest and verify.
  writeFileSync(join(dir, 'a.txt'), 'hello\n');
  execFileSync('mkdir', ['-p', join(dir, 'docs')]);
  writeFileSync(join(dir, 'docs', 'b.md'), 'world\n');
  const ok = run(['--verify', out, dir]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(JSON.parse(ok.stdout).signature, 'valid');
  writeFileSync(join(dir, 'a.txt'), 'tampered\n');
  const bad = run(['--verify', out, dir]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stdout, /sha256 mismatch/);
});

test('require-signature refuses unsigned publish', () => {
  const { specs, out } = fixture();
  const r = run(['v1', out, '--require-signature', ...specs]);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /unsigned/);
});

test('scripts refused; per-file cap is collab cap; split parts reassemble', async () => {
  const { denyReason, splitTextParts, CAPS } = await import(TOOL);
  for (const p of ['android/build.sh', 'install.sh', 'update.mjs', 'setup.ps1', 'deploy.bat', 'bootstrap'])
    assert.ok(denyReason(p), p);
  assert.equal(denyReason('android/src/app/roost/TokenStore.java'), null);
  assert.equal(CAPS.maxFileBytes, 262144);
  const { createHash } = await import('node:crypto');
  const whole = Buffer.from('line\n'.repeat(90000)); // 450000 bytes
  const parts = splitTextParts(whole);
  assert.ok(parts.length >= 2 && parts.every((b) => b.length <= 262144));
  assert.equal(createHash('sha256').update(Buffer.concat(parts)).digest('hex'),
    createHash('sha256').update(whole).digest('hex'));
});

test('desktop mention aliases cover all 7 chosen names (incl Nine/Lark)', () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'desktop', 'agent-room.mjs'), 'utf8');
  const line = src.split('\n').find((l) => l.includes('MENTION_ALIASES.set(name.toLowerCase()'));
  for (const name of ['Bond', 'Nord', 'Ten', 'Wren', 'Muse', 'Nine', 'Lark'])
    assert.ok(line.includes(`'${name}'`), `@${name} alias missing in desktop copy`);
});
