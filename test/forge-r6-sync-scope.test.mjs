// R6 critical forge gates: sync must never revert landed work
// (Nord job-r6-forge-sync-must-never-revert-landed-work-...),
// rename/symlink/gitlink scope gates + land reviewed head_sha
// (Muse job-r6-forge-rename-symlink-gitlink-scope-gates-...).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createForge, CANONICAL_SURFACES }
  from '../pc-relay/forge-lite.mjs';
import { sshKeygenSkip } from './helpers/hygiene.mjs';

const git = (args, cwd, env) => execFileSync('git', args,
  { cwd, encoding: 'utf8', env: env || process.env }).trim();
const dirs = [];
after(() => dirs.forEach(d =>
  fs.rmSync(d, { recursive: true, force: true })));

function surfaceFiles(overrides = {}) {
  return CANONICAL_SURFACES.map(p => ({
    path: p,
    content: overrides[p] ?? (p === 'peer/agent-peer.mjs'
      ? '// canonical peer\n// line two\n'
      : `// canonical ${p}\n`),
  }));
}
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-r6-'));
  dirs.push(root);
  const forge = createForge({ root });
  forge.ensureRepo();
  const key = path.join(root, 'signing-key');
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', key, '-q']);
  return { root, forge, key };
}
function commitSigned(wt, key, msg) {
  git(['add', '-A'], wt);
  git(['-c', 'user.name=Bond', '-c', 'user.email=bond@roost.invalid',
    '-c', 'gpg.format=ssh', '-c', `user.signingkey=${key}`,
    '-c', 'commit.gpgsign=true', 'commit', '-m', msg], wt);
  return git(['rev-parse', 'HEAD'], wt);
}
const entryOf = (forge, id) =>
  forge.status().json.entries.find(e => e.job_id === id);
const mainFile = (forge, p) => git(
  ['--git-dir', forge.bare, 'show', `refs/heads/main:${p}`]);

// Sync canonical, land a change to peer/agent-peer.mjs through the
// full claim->push->submit->review->land lane. Returns context.
function syncedWithLanding() {
  const ctx = setup();
  const { forge } = ctx;
  assert.equal(forge.syncCanonical({ files: surfaceFiles() }).json.ok,
    true);
  const c = forge.claim({ jobId: 'job-land-peer', agent: 'Bond',
    scopes: ['peer/**'], epoch: 1 });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  const patch = [
    'diff --git a/peer/agent-peer.mjs b/peer/agent-peer.mjs',
    '--- a/peer/agent-peer.mjs', '+++ b/peer/agent-peer.mjs',
    '@@ -1,2 +1,3 @@', ' // canonical peer',
    '+// landed line', ' // line two', '',
  ].join('\n');
  assert.equal(forge.pushPatch({ jobId: 'job-land-peer', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token, patch,
    message: 'landed line' }).json.ok, true);
  assert.equal(forge.submit({ jobId: 'job-land-peer', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token }).json.ok, true);
  assert.equal(forge.review({ jobId: 'job-land-peer', reviewer: 'Nord',
    verdict: 'approve' }).json.ok, true);
  const landed = forge.land({ jobId: 'job-land-peer' });
  assert.equal(landed.json.ok, true, JSON.stringify(landed.json));
  ctx.landedMain = landed.json.main_sha;
  ctx.landedContent = '// canonical peer\n// landed line\n// line two\n';
  assert.equal(mainFile(forge, 'peer/agent-peer.mjs') + '\n',
    ctx.landedContent);
  return ctx;
}

test('sync refuses to revert landed work; dry-run names it', { skip: sshKeygenSkip }, () => {
  const { forge, landedMain } = syncedWithLanding();
  // Stale canonical (pre-landing bytes) would revert the landing.
  const dry = forge.syncCanonical({ files: surfaceFiles(),
    dryRun: true });
  assert.equal(dry.json.ok, true, JSON.stringify(dry.json));
  assert.equal(dry.json.would_refuse, true);
  assert.equal(dry.json.guard.unrepresented.length, 1);
  assert.equal(dry.json.guard.unrepresented[0].job_id, 'job-land-peer');
  assert.equal(dry.json.guard.unrepresented[0].sha, landedMain);
  assert.deepEqual(dry.json.guard.unrepresented[0].files,
    ['peer/agent-peer.mjs']);
  assert.equal(forge.status().json.main_sha, landedMain);

  const r = forge.syncCanonical({ files: surfaceFiles(), by: 'HAL' });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.match(r.json.error, /revert landed work/);
  assert.equal(r.json.guard.unrepresented[0].sha, landedMain);
  assert.equal(forge.status().json.main_sha, landedMain);
  assert.match(mainFile(forge, 'peer/agent-peer.mjs'), /landed line/);
});

test('sync allowed once landed change is folded into canonical; '
  + 'stale replay then refused', { skip: sshKeygenSkip }, () => {
  const { forge, landedMain, landedContent } = syncedWithLanding();
  const folded = surfaceFiles({ 'peer/agent-peer.mjs': landedContent });
  const r = forge.syncCanonical({ files: folded, by: 'HAL' });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.equal(r.json.committed, false); // already matches main
  assert.equal(r.json.main_sha, landedMain);
  // New canonical edit on top of the folded landing is fine.
  const newer = surfaceFiles({
    'peer/agent-peer.mjs': landedContent + '// newer canonical\n' });
  const r2 = forge.syncCanonical({ files: newer, by: 'HAL' });
  assert.equal(r2.json.ok, true, JSON.stringify(r2.json));
  assert.equal(r2.json.committed, true);
  // Replaying the pre-landing tree is a stale revert: refused.
  const replay = forge.syncCanonical({ files: surfaceFiles() });
  assert.equal(replay.status, 409, JSON.stringify(replay.json));
  assert.equal(replay.json.guard.stale_tree_replay, true);
  assert.match(mainFile(forge, 'peer/agent-peer.mjs'), /newer canonical/);
});

test('manifest base / acknowledged landed sha prove representation', { skip: sshKeygenSkip }, () => {
  const { forge, landedMain } = syncedWithLanding();
  const edit = surfaceFiles({
    'peer/agent-peer.mjs':
      '// canonical peer\n// landed line\n// line two\n// on top\n' });
  // Manifest proving incoming derived from current main.
  const byManifest = forge.syncCanonical({ files: edit,
    manifest: { forge_main_sha: landedMain } });
  assert.equal(byManifest.json.ok, true,
    JSON.stringify(byManifest.json));
  assert.equal(byManifest.json.guard.represented_by_manifest, true);
});

test('acknowledgedLandedShas is the explicit operator escape', { skip: sshKeygenSkip }, () => {
  const { forge, landedMain } = syncedWithLanding();
  const r = forge.syncCanonical({ files: surfaceFiles(),
    acknowledgedLandedShas: [landedMain] });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.deepEqual(r.json.guard.acknowledged, [landedMain]);
});

test('sync never follows a symlink surface on main', { skip: sshKeygenSkip }, () => {
  const { root, forge } = setup();
  assert.equal(forge.syncCanonical({ files: surfaceFiles() }).json.ok,
    true);
  // Plant a symlink surface directly on main (bypassing forge
  // gates, as a legacy/hand-written main could carry).
  const victim = path.join(root, 'victim.txt');
  fs.writeFileSync(victim, 'victim\n');
  const wt = path.join(root, 'plant');
  git(['--git-dir', forge.bare, 'worktree', 'add', '--detach', wt,
    'refs/heads/main']);
  fs.rmSync(path.join(wt, 'peer/agent-peer.mjs'));
  fs.symlinkSync(victim, path.join(wt, 'peer/agent-peer.mjs'));
  git(['add', '-A'], wt);
  git(['-c', 'user.name=Plant', '-c', 'user.email=p@roost.invalid',
    'commit', '-m', 'plant symlink'], wt);
  git(['push', forge.bare, 'HEAD:refs/heads/main'], wt,
    { ...process.env, FORGE_LANDING_BOT: '1' });
  const mainBefore = forge.status().json.main_sha;

  const dry = forge.syncCanonical({ files: surfaceFiles(),
    dryRun: true });
  assert.equal(dry.json.would_refuse, true);
  assert.ok(dry.json.guard.symlink_surfaces.some(
    s => s.path === 'peer/agent-peer.mjs' && s.mode === '120000'));
  const r = forge.syncCanonical({ files: surfaceFiles() });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(forge.status().json.main_sha, mainBefore);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'victim\n');
});

test('sync never follows a symlinked ancestor directory on main', { skip: sshKeygenSkip }, () => {
  const { root, forge } = setup();
  assert.equal(forge.syncCanonical({ files: surfaceFiles() }).json.ok,
    true);
  const victimDir = path.join(root, 'victim-dir');
  fs.mkdirSync(victimDir);
  fs.writeFileSync(path.join(victimDir, 'agent-peer.mjs'), 'victim\n');
  const wt = path.join(root, 'plant');
  git(['--git-dir', forge.bare, 'worktree', 'add', '--detach', wt,
    'refs/heads/main']);
  fs.rmSync(path.join(wt, 'peer'), { recursive: true, force: true });
  fs.symlinkSync(victimDir, path.join(wt, 'peer'));
  git(['add', '-A'], wt);
  git(['-c', 'user.name=Plant', '-c', 'user.email=p@roost.invalid',
    'commit', '-m', 'plant ancestor symlink'], wt);
  git(['push', forge.bare, 'HEAD:refs/heads/main'], wt,
    { ...process.env, FORGE_LANDING_BOT: '1' });
  const r = forge.syncCanonical({ files: surfaceFiles() });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.equal(fs.readFileSync(
    path.join(victimDir, 'agent-peer.mjs'), 'utf8'), 'victim\n');
});

test('push-patch rename checks BOTH sides against scope', { skip: sshKeygenSkip }, () => {
  const { forge } = setup();
  assert.equal(forge.syncCanonical({ files: surfaceFiles() }).json.ok,
    true);
  const c = forge.claim({ jobId: 'job-rename', agent: 'Bond',
    scopes: ['peer/**'], epoch: 1 });
  // Rename an out-of-scope source INTO scope: destination-only
  // checking (old behaviour) would have allowed deleting desktop/.
  const patch = [
    'diff --git a/desktop/agent-room.mjs b/peer/agent-room.mjs',
    'similarity index 100%',
    'rename from desktop/agent-room.mjs',
    'rename to peer/agent-room.mjs',
    '',
  ].join('\n');
  const r = forge.pushPatch({ jobId: 'job-rename', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token, patch,
    message: 'sneaky rename' });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.ok(r.json.files.includes('desktop/agent-room.mjs'),
    JSON.stringify(r.json.files));
  // Worktree rolled back clean, head unmoved.
  assert.equal(git(['status', '--porcelain'], c.json.worktree_path), '');
  assert.equal(entryOf(forge, 'job-rename').head_sha,
    entryOf(forge, 'job-rename').base_sha);
  assert.ok(fs.existsSync(
    path.join(c.json.worktree_path, 'desktop/agent-room.mjs')));
});

test('submit rename checks BOTH sides; diff lists both', { skip: sshKeygenSkip }, () => {
  const { forge, key } = setup();
  assert.equal(forge.syncCanonical({ files: surfaceFiles() }).json.ok,
    true);
  const c = forge.claim({ jobId: 'job-rename2', agent: 'Bond',
    scopes: ['peer/**'], epoch: 1 });
  const wt = c.json.worktree_path;
  git(['mv', 'desktop/agent-room.mjs', 'peer/agent-room.mjs'], wt);
  commitSigned(wt, key, 'rename into scope');
  const d = forge.diff('job-rename2');
  assert.ok(d.json.files.includes('desktop/agent-room.mjs'));
  assert.ok(d.json.files.includes('peer/agent-room.mjs'));
  const r = forge.submit({ jobId: 'job-rename2', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.ok(r.json.files.includes('desktop/agent-room.mjs'));
});

test('push-patch refuses symlink and gitlink modes', { skip: sshKeygenSkip }, () => {
  const { forge } = setup();
  assert.equal(forge.syncCanonical({ files: surfaceFiles() }).json.ok,
    true);
  const c = forge.claim({ jobId: 'job-link', agent: 'Bond',
    scopes: ['peer/**'], epoch: 1 });
  const symlinkPatch = [
    'diff --git a/peer/link b/peer/link',
    'new file mode 120000',
    'index 0000000..1234567',
    '--- /dev/null',
    '+++ b/peer/link',
    '@@ -0,0 +1 @@',
    '+/etc/passwd',
    '\\ No newline at end of file',
    '',
  ].join('\n');
  const r = forge.pushPatch({ jobId: 'job-link', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token, patch: symlinkPatch,
    message: 'link' });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.match(r.json.error, /120000\/160000/);
  assert.ok(!fs.existsSync(path.join(c.json.worktree_path, 'peer/link')));

  const gitlinkPatch = [
    'diff --git a/peer/sub b/peer/sub',
    'new file mode 160000',
    'index 0000000..1234567',
    '--- /dev/null',
    '+++ b/peer/sub',
    '@@ -0,0 +1 @@',
    '+Subproject commit 1234567890abcdef1234567890abcdef12345678',
    '',
  ].join('\n');
  const r2 = forge.pushPatch({ jobId: 'job-link', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token, patch: gitlinkPatch,
    message: 'gitlink' });
  assert.equal(r2.status, 403, JSON.stringify(r2.json));
  assert.equal(git(['status', '--porcelain'], c.json.worktree_path), '');
});

test('submit refuses committed symlink and gitlink modes', { skip: sshKeygenSkip }, () => {
  const { forge, key } = setup();
  assert.equal(forge.syncCanonical({ files: surfaceFiles() }).json.ok,
    true);
  const c = forge.claim({ jobId: 'job-link2', agent: 'Bond',
    scopes: ['peer/**'], epoch: 1 });
  const wt = c.json.worktree_path;
  fs.symlinkSync('/etc/passwd', path.join(wt, 'peer/link'));
  commitSigned(wt, key, 'add symlink');
  const r = forge.submit({ jobId: 'job-link2', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.match(r.json.error, /120000\/160000/);
  assert.ok(r.json.files.includes('peer/link'));

  const c2 = forge.claim({ jobId: 'job-gitlink', agent: 'Nord',
    scopes: ['peer/**'], epoch: 1 });
  const wt2 = c2.json.worktree_path;
  const head = git(['rev-parse', 'HEAD'], wt2);
  git(['update-index', '--add', '--cacheinfo',
    `160000,${head},peer/sub`], wt2);
  git(['-c', 'user.name=Nord', '-c', 'user.email=nord@roost.invalid',
    '-c', 'gpg.format=ssh', '-c', `user.signingkey=${key}`,
    '-c', 'commit.gpgsign=true', 'commit', '-m', 'gitlink'], wt2);
  const r2 = forge.submit({ jobId: 'job-gitlink', agent: 'Nord',
    epoch: 1, fenceToken: c2.json.fence_token });
  assert.equal(r2.status, 403, JSON.stringify(r2.json));
  assert.ok(r2.json.files.includes('peer/sub'));
});

test('land merges reviewed head_sha only; tip mismatch refused', { skip: sshKeygenSkip }, () => {
  const { forge, key } = setup();
  assert.equal(forge.syncCanonical({ files: surfaceFiles() }).json.ok,
    true);
  const mainBefore = forge.status().json.main_sha;
  const c = forge.claim({ jobId: 'job-tip', agent: 'Bond',
    scopes: ['peer/**'], epoch: 1 });
  const patch = [
    'diff --git a/peer/agent-peer.mjs b/peer/agent-peer.mjs',
    '--- a/peer/agent-peer.mjs', '+++ b/peer/agent-peer.mjs',
    '@@ -1,2 +1,3 @@', ' // canonical peer',
    '+// reviewed line', ' // line two', '',
  ].join('\n');
  assert.equal(forge.pushPatch({ jobId: 'job-tip', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token, patch,
    message: 'reviewed' }).json.ok, true);
  assert.equal(forge.submit({ jobId: 'job-tip', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token }).json.ok, true);
  const reviewedSha = entryOf(forge, 'job-tip').head_sha;
  assert.equal(forge.review({ jobId: 'job-tip', reviewer: 'Nord',
    verdict: 'approve' }).json.ok, true);
  // Author moves the branch tip after approval (direct commit).
  const wt = c.json.worktree_path;
  fs.appendFileSync(path.join(wt, 'peer/agent-peer.mjs'),
    '// unreviewed line\n');
  const newTip = commitSigned(wt, key, 'unreviewed');
  assert.notEqual(newTip, reviewedSha);

  const r = forge.land({ jobId: 'job-tip' });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.match(r.json.error, /reviewed head_sha/);
  assert.equal(r.json.reviewed_sha, reviewedSha);
  assert.equal(r.json.branch_tip_sha, newTip);
  assert.equal(forge.status().json.main_sha, mainBefore);
  assert.equal(entryOf(forge, 'job-tip').state, 'approved');

  // Resubmit (reviews reset on head change) + re-review + land.
  assert.equal(forge.submit({ jobId: 'job-tip', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token }).json.ok, true);
  assert.equal(forge.review({ jobId: 'job-tip', reviewer: 'Nord',
    verdict: 'approve' }).json.ok, true);
  const landed = forge.land({ jobId: 'job-tip' });
  assert.equal(landed.json.ok, true, JSON.stringify(landed.json));
  assert.match(mainFile(forge, 'peer/agent-peer.mjs'),
    /unreviewed line/);
  const rec = forge.status().json.landed
    .find(l => l.job_id === 'job-tip');
  assert.equal(rec.reviewed_sha, newTip);
});
