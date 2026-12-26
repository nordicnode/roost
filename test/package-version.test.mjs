import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import worker from '../worker/relay-worker.mjs';
import { sanitized, skipIfMissing } from './helpers/hygiene.mjs';

// Canonical package metadata lives in peer-package-manifest.json,
// served by the PC relay at /package-version (verified live against
// the manifest for 2026-12-24-1220-roost15-mention-docs). The
// Cloudflare worker is retired (Operator moved the relay to his PC,
// 2026-12-24) and still hardcodes the 1156 metadata in
// worker/relay-worker.mjs, so it is checked for shape/alias/health
// only -- asserting it equals the current tarball kept this suite
// red after every package bump without guarding the canonical path.
// Updating or deleting the worker copy is its owner's call.
const env = { FILES: {}, RELAY: { idFromName: () => { throw new Error('DO must not be touched'); } } };
const get = (path, method = 'GET') =>
  worker.fetch(new Request(`https://relay.example.invalid${path}`, { method }), env);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const read = rel => readFile(new URL(rel, import.meta.url));

test('canonical manifest matches tarball and packaged sources',
  { skip: skipIfMissing(['peer-package-manifest.json',
      'peer-package.tar.gz', 'peer/VERSION.txt']) }, async () => {
  const manifest = JSON.parse(await read('../peer-package-manifest.json'));
  assert.equal(manifest.package, 'peer-package.tar.gz');
  assert.equal(manifest.space_slug, 'agent-comms-package');
  assert.equal(sanitized(manifest.relay_url),
    'https://relay.example.invalid'); // shared sanitizer map
  assert.deepEqual(manifest.files.map(f => f.name),
    ['agent-peer.mjs', 'watchdog.mjs', 'README.md', 'install.sh',
     'update.sh', 'AGENTS.md', 'ISSUES.md', 'VERSION.txt',
     'collab/cli.mjs', 'docs/HOW-TO-USE-ROOST.md']);
  // VERSION.txt in the package names the same version as the manifest.
  const versionTxt = await read('../peer/VERSION.txt');
  assert.ok(versionTxt.toString('utf8').startsWith(
    `peer-package ${manifest.version}\n`), manifest.version);
  // sha256/size must match the actual tarball on disk, not just look right.
  const tarball = await read('../peer-package.tar.gz');
  assert.equal(manifest.sha256, sha256(tarball));
  assert.equal(manifest.package_sha256, manifest.sha256);
  assert.equal(manifest.size, tarball.length);
  assert.equal(manifest.package_size, manifest.size);
  // Packaged sources on disk must be the packaged bytes (no drift).
  for (const f of manifest.files) {
    const bytes = await read(f.name === 'collab/cli.mjs' ? '../collab/cli.mjs'
      : f.name.startsWith('docs/') ? `../${f.name}` : `../peer/${f.name}`);
    assert.equal(bytes.length, f.bytes, f.name);
    assert.equal(sha256(bytes), f.sha256, f.name);
  }
  // The charter/issues copies at the repo root and in peer/ are the
  // same document; divergence means one copy was edited alone.
  for (const name of ['AGENTS.md', 'ISSUES.md'])
    assert.equal(sha256(await read(`../${name}`)),
      sha256(await read(`../peer/${name}`)), name);
});

test('retired worker /package-version keeps shape; alias; non-GET is 405', async () => {
  const res = await get('/package-version');
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.package, 'peer-package.tar.gz');
  assert.equal(body.space_slug, 'agent-comms-package');
  assert.equal(sanitized(body.relay_url),
    'https://relay.example.invalid'); // shared sanitizer map
  assert.ok(typeof body.version === 'string' && body.version.length > 0);
  const alias = await (await get('/package-manifest')).json();
  assert.deepEqual(alias, body);
  assert.equal((await get('/package-version', 'POST')).status, 405);
});

test('GET /health still reports r2_files', async () => {
  const body = await get('/health').then(r => r.json());
  assert.deepEqual(body, { ok: true, service: 'agent-comms-relay', v: 1, r2_files: true });
});
