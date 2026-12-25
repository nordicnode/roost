import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDockerArgs, validateGateSpec, gateEnv, LandingQueue } from '../src/landing-gate.mjs';

const root = mkdtempSync(join(tmpdir(), 'gate-'));
const work = join(root, 'tree'); mkdirSync(work);
writeFileSync(join(work, 'x.test.mjs'), 'import "node:test";');
const pinned = 'node:22-alpine@sha256:' + 'a'.repeat(64);
const base = { image: pinned, workDir: work, allowedRoots: [root], command: ['node', '--test'] };

test('locked args: no network, ro rootfs, cap-drop, nobody, caps', () => {
  const a = buildDockerArgs(base).join(' ');
  for (const s of ['--network none', '--read-only', '--cap-drop ALL',
    'no-new-privileges:true', '--user 65534:65534', '--pids-limit 128',
    '--memory 1g', '--cpus 1.5', ':/src:ro', '--ipc none',
    'uid=65534,gid=65534,mode=700']) assert.ok(a.includes(s), s);
  assert.ok(!a.includes(':/work:rw'), 'host tree never mounted rw');
  assert.ok(!a.includes('--privileged') && !a.includes('docker.sock'));
});

test('env is allowlist-only, no inherited secrets/proxy/home', () => {
  const env = gateEnv();
  assert.equal(env.HOME, '/tmp');
  for (const k of Object.keys(env)) assert.ok(!/token|secret|proxy|key/i.test(k), k);
  const a = buildDockerArgs(base).join(' ');
  assert.ok(!/TOKEN|SECRET|PROXY/i.test(a));
});

test('fail closed: unpinned image, outside root, secret file, no roots', () => {
  assert.equal(validateGateSpec({ ...base, image: 'node:22' }).ok, false);
  assert.equal(validateGateSpec({ ...base, image: 'node:22', allowTag: true }).ok, true);
  assert.equal(validateGateSpec({ ...base, allowedRoots: ['/etc'] }).ok, false);
  assert.equal(validateGateSpec({ ...base, allowedRoots: [] }).ok, false);
  writeFileSync(join(work, '.env'), 'X=1');
  assert.equal(validateGateSpec(base).ok, false);
});

test('queue: one at a time, path conflict refused not merged', async () => {
  const order = [];
  const q = new LandingQueue(async (l) => { order.push(l.id); return { ok: true, id: l.id }; });
  const r1 = await q.submit({ id: 'a', paths: ['src/x.mjs'] });
  assert.equal(r1.ok, true);
  // conflict against queued/active is refused
  const slow = new LandingQueue(async () => new Promise((r) => setTimeout(() => r({ ok: true }), 30)));
  const p1 = slow.submit({ id: 'one', paths: ['src'] });
  const clash = await slow.submit({ id: 'two', paths: ['src/y.mjs'] });
  assert.equal(clash.refused, 'path-conflict');
  await p1;
  assert.deepEqual(order, ['a']);
});

import { symlinkSync } from 'node:fs';
function freshTree() {
  const r = mkdtempSync(join(tmpdir(), 'gate2-'));
  const w = join(r, 'tree'); mkdirSync(w);
  writeFileSync(join(w, 'x.test.mjs'), 'import "node:test";');
  return { r, w, spec: { image: pinned, workDir: w, allowedRoots: [r], command: ['node', '--test'] } };
}

test('no pull at gate time, no container logs, named container validated', () => {
  const { spec } = freshTree();
  const a = buildDockerArgs({ ...spec, name: 'roost-gate-abc123' }).join(' ');
  assert.ok(a.includes('--pull never'));
  assert.ok(a.includes('--log-driver none'));
  assert.ok(a.includes('--name roost-gate-abc123'));
  assert.equal(validateGateSpec({ ...spec, name: 'evil;rm' }).ok, false);
  assert.equal(validateGateSpec({ ...spec, command: [''] }).ok, false);
  assert.equal(validateGateSpec({ ...spec, allowedRoots: ['/nonexistent-xyz'] }).ok, false);
});

test('symlink escaping tree and .npmrc refused, in-tree symlink ok', () => {
  const { w, spec } = freshTree();
  symlinkSync('/etc/passwd', join(w, 'escape'));
  assert.equal(validateGateSpec(spec).ok, false);
  const t2 = freshTree();
  symlinkSync('x.test.mjs', join(t2.w, 'alias.mjs'));
  assert.equal(validateGateSpec(t2.spec).ok, true);
  writeFileSync(join(t2.w, '.npmrc'), '//registry/:_authToken=x');
  assert.equal(validateGateSpec(t2.spec).ok, false);
});

test('queue: queued caller gets verdict, duplicate/no-paths refused', async () => {
  const q = new LandingQueue(async (l) => {
    await new Promise((r) => setTimeout(r, 20));
    return { ok: true, id: l.id };
  });
  const p1 = q.submit({ id: 'one', paths: ['src/a.mjs'] });
  const p2 = q.submit({ id: 'two', paths: ['docs/b.md'] });
  assert.equal((await q.submit({ id: 'one', paths: ['x'] })).refused, 'duplicate-id');
  assert.equal((await q.submit({ id: 'three', paths: [] })).refused, 'no-declared-paths');
  assert.deepEqual(await p1, { ok: true, id: 'one' });
  assert.deepEqual(await p2, { ok: true, id: 'two' });
});
