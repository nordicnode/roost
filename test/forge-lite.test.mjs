import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createForge, globMatch } from '../pc-relay/forge-lite.mjs';
import { sshKeygenSkip } from './helpers/hygiene.mjs';

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-lite-'));
  const forge = createForge({ root, testCommand: ['node', '-e',
    "const fs=require('fs'); if(!fs.existsSync('src/feature.txt')) process.exit(1); console.log('merged tests ok')"] });
  forge.ensureRepo();
  const key = path.join(root, 'signing-key');
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', key, '-q']);
  return { root, forge, key };
}
function commit(wt, key, files, msg, signed = true) {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(wt, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  git(['add', '-A'], wt);
  const args = ['-c', 'user.name=Bond', '-c', 'user.email=bond@roost.invalid'];
  if (signed) args.push('-c', 'gpg.format=ssh', '-c', `user.signingkey=${key}`, '-c', 'commit.gpgsign=true');
  git([...args, 'commit', '-m', msg], wt);
}
test('glob scopes', () => {
  assert.equal(globMatch('src/**', 'src/a/b.mjs'), true);
  assert.equal(globMatch('src/*.mjs', 'src/a/b.mjs'), false);
  assert.equal(globMatch('docs/x.md', 'docs/x.md'), true);
});
test('forge-lite end to end: claim, signed in-scope, review, land, cleanup', { skip: sshKeygenSkip }, () => {
  const { forge, key } = setup();
  const c = forge.claim({ jobId: 'job-feature', agent: 'Bond', scopes: ['src/**'], epoch: 3 });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  assert.match(c.json.branch, /^agents\/bond\//);
  commit(c.json.worktree_path, key, { 'src/feature.txt': 'hello\n' }, 'feature');
  const s = forge.submit({ jobId: 'job-feature', agent: 'Bond', epoch: 3, fenceToken: c.json.fence_token });
  assert.equal(s.json.ok, true, JSON.stringify(s.json));
  assert.match(s.json.diff.patch, /hello/);
  assert.equal(forge.review({ jobId: 'job-feature', reviewer: 'Bond', verdict: 'approve' }).status, 403);
  assert.equal(forge.review({ jobId: 'job-feature', reviewer: 'Nord', verdict: 'approve' }).json.ok, true);
  const l = forge.land({ jobId: 'job-feature' });
  assert.equal(l.json.ok, true, JSON.stringify(l.json));
  assert.equal(l.json.test.ran, true);
  assert.equal(forge.cleanup({ jobId: 'job-feature' }).json.ok, true);
  assert.equal(forge.status().json.entries[0].state, 'landed');
});
test('refusals: out of scope, unsigned, stale epoch, direct main, secret', { skip: sshKeygenSkip }, () => {
  const { forge, key } = setup();
  let c = forge.claim({ jobId: 'job-a', agent: 'Bond', scopes: ['src/**'], epoch: 1 });
  commit(c.json.worktree_path, key, { 'etc/evil.txt': 'x\n' }, 'out');
  assert.equal(forge.submit({ jobId: 'job-a', agent: 'Bond', epoch: 1, fenceToken: c.json.fence_token }).status, 403);
  c = forge.claim({ jobId: 'job-b', agent: 'Nine', scopes: ['src/**'], epoch: 1 });
  commit(c.json.worktree_path, key, { 'src/x.txt': 'x\n' }, 'unsigned', false);
  const u = forge.submit({ jobId: 'job-b', agent: 'Nine', epoch: 1, fenceToken: c.json.fence_token });
  assert.equal(u.status, 403); assert.match(u.json.error, /unsigned/);
  assert.equal(forge.validatePush({ jobId: 'job-b', agent: 'Nine', epoch: 99, fenceToken: c.json.fence_token }).status, 409);
  assert.equal(forge.validatePush({ jobId: 'job-b', agent: 'Nine', epoch: 1, fenceToken: c.json.fence_token, ref: 'refs/heads/main' }).status, 403);
  c = forge.claim({ jobId: 'job-c', agent: 'Ten', scopes: ['src/**'], epoch: 1 });
  commit(c.json.worktree_path, key, { 'src/.env': 'TOKEN=x\n' }, 'secret');
  assert.equal(forge.submit({ jobId: 'job-c', agent: 'Ten', epoch: 1, fenceToken: c.json.fence_token }).status, 403);
  assert.equal(forge.claim({ jobId: 'job-d', agent: 'Ten', scopes: ['**'], epoch: 1 }).status, 400);
});
test('conflict refused, format-patch lane', { skip: sshKeygenSkip }, () => {
  const { forge, key } = setup();
  const a = forge.claim({ jobId: 'job-one', agent: 'Bond', scopes: ['src/**'], epoch: 1 });
  const b = forge.claim({ jobId: 'job-two', agent: 'Nord', scopes: ['src/**'], epoch: 1 });
  commit(a.json.worktree_path, key, { 'src/feature.txt': 'one\n' }, 'one');
  commit(b.json.worktree_path, key, { 'src/feature.txt': 'two\n' }, 'two');
  assert.match(forge.formatPatch('job-two').json.patch, /two/);
  forge.submit({ jobId: 'job-one', agent: 'Bond', epoch: 1, fenceToken: a.json.fence_token });
  forge.review({ jobId: 'job-one', reviewer: 'Nord', verdict: 'approve' });
  assert.equal(forge.land({ jobId: 'job-one' }).json.ok, true);
  forge.submit({ jobId: 'job-two', agent: 'Nord', epoch: 1, fenceToken: b.json.fence_token });
  forge.review({ jobId: 'job-two', reviewer: 'Bond', verdict: 'approve' });
  const l = forge.land({ jobId: 'job-two' });
  assert.equal(l.status, 409); assert.match(l.json.error, /conflict/);
});
