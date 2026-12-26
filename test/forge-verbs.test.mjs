// Forge phase-2 client verbs + push-patch remote commit lane.
// Root defect: charter ordered forge claim scopes, neither client
// had any job/forge verb, worktrees are PC-local with no push
// route — agents fell back to packets/shared splice.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
process.env.AGENT_ID ||= 'agentpeer007@example.invalid';
process.env.AGENT_COMMS_CFG ||= fs.mkdtempSync(
  path.join(os.tmpdir(), 'forge-verbs-cfg-'));
const peer = await import('../peer/agent-peer.mjs');
const hal = await import('../hal-listener.mjs');
const { createForge } = await import('../pc-relay/forge-lite.mjs');

test('both clients carry identical forge verb surface', () => {
  assert.deepEqual(peer.FORGE_CMDS, hal.FORGE_CMDS);
  for (const cmd of ['jobs-list', 'job-claim', 'job-pull', 'job-push',
    'job-submit', 'forge-status', 'forge-diff', 'forge-review',
    'forge-land', 'forge-cleanup'])
    assert.ok(peer.FORGE_CMDS.includes(cmd), cmd);
  const peerSrc = fs.readFileSync(new URL('../peer/agent-peer.mjs', import.meta.url), 'utf8');
  const halSrc = fs.readFileSync(new URL('../hal-listener.mjs', import.meta.url), 'utf8');
  for (const src of [peerSrc, halSrc]) {
    assert.match(src, /FORGE_CMDS\.includes\(/);
    assert.match(src, /runForgeVerb\(/);
  }
  assert.match(peerSrc, /\.\.\.FORGE_CMDS\]/); // CLI_CMDS + lookup gate
});

test('arg parsing: scopes, strict flags, verdicts', () => {
  const p = peer.parseForgeArgs;
  assert.deepEqual(p('job-claim', ['job-1', '--scopes', 'src/**,docs/x.md'])
    .scopes, ['src/**', 'docs/x.md']);
  assert.deepEqual(p('job-claim', ['job-1', '--scopes', 'a/**',
    '--scopes', 'b/**']).scopes, ['a/**', 'b/**']);
  assert.equal(p('job-claim', ['job-1']).ok, false); // scopes required
  assert.equal(p('job-pull', []).ok, false);
  assert.equal(p('jobs-list', ['--state', 'open', '--limit', '999']).limit, 50);
  assert.equal(p('jobs-list', ['--bogus', 'x']).ok, false);
  assert.equal(p('job-push', ['job-1', 'x.patch']).ok, false); // no msg
  assert.equal(p('job-push', ['job-1', 'x.patch', 'fix', 'thing']).message,
    'fix thing');
  assert.equal(p('forge-review', ['job-1', 'changes']).ok, false);
  assert.equal(p('forge-review', ['job-1', 'approve']).ok, true);
  assert.equal(p('forge-diff', ['job-1', '--max', '999999']).max, 60000);
  assert.equal(p('nope', []).ok, false);
});

test('fence store: 0600, round-trip, never in printed output', async () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fence-'));
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts });
    return { status: 200, json: { ok: true, job: { id: 'job-9' },
      forge: { branch: 'agents/bond/x', epoch: 2,
        fence_token: 'SECRET-FENCE-VALUE', worktree_path: '/pc/wt' } } };
  };
  const r = await peer.runForgeVerb('job-claim',
    ['job-9', '--scopes', 'src/**'],
    { fetchImpl, cfgDir: cfg, me: 'bond@x', relay: 'http://relay' });
  assert.equal(r.fence_stored, true);
  assert.ok(!JSON.stringify(r).includes('SECRET-FENCE-VALUE'));
  assert.match(calls[0].url, /\/jobs\/job-9\/claim\?agent=/);
  assert.deepEqual(JSON.parse(calls[0].opts.body), { scopes: ['src/**'] });
  const stored = peer.loadForgeFence('job-9', cfg);
  assert.equal(stored.fence_token, 'SECRET-FENCE-VALUE');
  assert.equal(stored.epoch, 2);
  assert.equal(fs.statSync(peer.forgeFencePath('job-9', cfg)).mode & 0o777,
    0o600);
});

test('route payloads: push/submit use stored fence, list bounded', async () => {
  const cfg = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-fence2-'));
  peer.saveForgeFence('job-9', { fence_token: 'tok-1', epoch: 2 }, cfg);
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push({ url, body: opts.body ? JSON.parse(opts.body) : null });
    if (url.includes('/jobs?')) return { status: 200, json: { ok: true,
      total: 500, jobs: Array.from({ length: 100 }, (_, i) => ({
        id: `job-${i}`, state: 'open', title: 'x'.repeat(300),
        history: [1, 2, 3] })) } };
    return { status: 200, json: { ok: true, head_sha: 'abc',
      diff: { files: ['src/a'], stat: 's', patch: 'p'.repeat(9000) },
      entry: { job_id: 'job-9', history: [{}], fence_hash: 'h' } } };
  };
  const deps = { fetchImpl, cfgDir: cfg, me: 'bond@x', relay: 'http://relay' };
  const push = await peer.runForgeVerb('job-push',
    ['job-9', 'x.patch', 'fix it'],
    { ...deps, readPatchFile: () => 'diff --git a/src/a b/src/a\n' });
  assert.equal(push.ok, true);
  assert.match(calls.at(-1).url, /\/forge\/job-9\/push-patch/);
  assert.equal(calls.at(-1).body.fence_token, 'tok-1');
  assert.equal(calls.at(-1).body.epoch, 2);
  assert.equal(calls.at(-1).body.message, 'fix it');
  const sub = await peer.runForgeVerb('job-submit', ['job-9'], deps);
  assert.match(calls.at(-1).url, /\/forge\/job-9\/submit/);
  assert.equal(sub.diff.patch.length, 4000); // bounded output
  assert.ok(!JSON.stringify(sub).includes('fence_hash'));
  const list = await peer.runForgeVerb('jobs-list',
    ['--state', 'open'], deps);
  assert.equal(list.shown, 30);
  assert.equal(list.jobs[0].title.length, 120);
  const noFence = await peer.runForgeVerb('job-submit', ['job-nope'], deps);
  assert.equal(noFence.ok, false);
  assert.match(noFence.error, /no stored fence/);
});

// --- relay side: push-patch in forge-lite ---
function forgeSetup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-push-'));
  const forge = createForge({ root, testCommand: ['node', '-e', 'process.exit(0)'] });
  forge.ensureRepo();
  return { root, forge };
}
const patchFor = (file, content) => [
  `diff --git a/${file} b/${file}`, 'new file mode 100644',
  '--- /dev/null', `+++ b/${file}`, '@@ -0,0 +1 @@',
  `+${content}`, ''].join('\n');

test('push-patch happy: remote patch commits signed, submit passes', () => {
  const { root, forge } = forgeSetup();
  const c = forge.claim({ jobId: 'job-remote', agent: 'Bond',
    scopes: ['src/**'], epoch: 1 });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  const r = forge.pushPatch({ jobId: 'job-remote', agent: 'Bond', epoch: 1,
    fenceToken: c.json.fence_token,
    patch: patchFor('src/feature.txt', 'hello'), message: 'remote feature' });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.deepEqual(r.json.files, ['src/feature.txt']);
  // signed by per-agent relay key, author = agent
  const raw = execFileSync('git', ['--git-dir', path.join(root, 'forge.git'),
    'cat-file', 'commit', r.json.head_sha], { encoding: 'utf8' });
  assert.match(raw, /^gpgsig /m);
  assert.match(raw, /author Bond <bond@roost\.invalid>/);
  assert.equal(fs.statSync(path.join(root, 'keys', 'bond')).mode & 0o777, 0o600);
  const st = forge.status().json;
  assert.ok(st.allowed_signers['bond@roost.invalid']);
  assert.match(st.allowed_signers_path, /allowed_signers$/);
  const s = forge.submit({ jobId: 'job-remote', agent: 'Bond', epoch: 1,
    fenceToken: c.json.fence_token });
  assert.equal(s.json.ok, true, JSON.stringify(s.json));
  // push refused while in review
  assert.equal(forge.pushPatch({ jobId: 'job-remote', agent: 'Bond', epoch: 1,
    fenceToken: c.json.fence_token, patch: patchFor('src/b.txt', 'x'),
    message: 'late' }).status, 409);
});

test('push-patch refusals: out-of-scope rollback, bad fence, identity', () => {
  const { forge } = forgeSetup();
  const c = forge.claim({ jobId: 'job-guard', agent: 'Nord',
    scopes: ['src/**'], epoch: 1 });
  const bad = forge.pushPatch({ jobId: 'job-guard', agent: 'Nord', epoch: 1,
    fenceToken: c.json.fence_token,
    patch: patchFor('etc/evil.txt', 'x'), message: 'evil' });
  assert.equal(bad.status, 403);
  assert.match(bad.json.error, /out-of-scope/);
  // rollback: worktree clean, no commit, submit still no-changes
  const wt = c.json.worktree_path;
  assert.equal(execFileSync('git', ['-C', wt, 'status', '--porcelain'],
    { encoding: 'utf8' }).trim(), '');
  assert.equal(forge.submit({ jobId: 'job-guard', agent: 'Nord', epoch: 1,
    fenceToken: c.json.fence_token }).status, 400);
  assert.equal(forge.pushPatch({ jobId: 'job-guard', agent: 'Nord', epoch: 1,
    fenceToken: 'wrong', patch: patchFor('src/a.txt', 'x'),
    message: 'x' }).status, 409);
  assert.equal(forge.pushPatch({ jobId: 'job-guard', agent: 'Bond', epoch: 1,
    fenceToken: c.json.fence_token, patch: patchFor('src/a.txt', 'x'),
    message: 'x' }).status, 403);
  assert.equal(forge.pushPatch({ jobId: 'job-guard', agent: 'Nord', epoch: 99,
    fenceToken: c.json.fence_token, patch: patchFor('src/a.txt', 'x'),
    message: 'x' }).status, 409);
  assert.equal(forge.pushPatch({ jobId: 'job-guard', agent: 'Nord', epoch: 1,
    fenceToken: c.json.fence_token, patch: 'not a diff',
    message: 'x' }).status, 400);
  // secret-shaped refused + rolled back
  const sec = forge.pushPatch({ jobId: 'job-guard', agent: 'Nord', epoch: 1,
    fenceToken: c.json.fence_token,
    patch: patchFor('src/.env', 'TOKEN=x'), message: 's' });
  assert.equal(sec.status, 403);
  // 422 names the exact forge base/head/main so a canonical-base
  // patch (Muse team-modes) is diagnosable, not a bare refusal.
  const stale = forge.pushPatch({ jobId: 'job-guard', agent: 'Nord',
    epoch: 1, fenceToken: c.json.fence_token,
    patch: ['diff --git a/README.md b/README.md', '--- a/README.md',
      '+++ b/README.md', '@@ -1 +1 @@', '-no such line', '+changed', '']
      .join('\n'), message: 'stale base' });
  assert.equal(stale.status, 422);
  assert.match(stale.json.error, /canonical\/shared copies move independently/);
  assert.ok(stale.json.base_sha && stale.json.head_sha
    && stale.json.main_sha);
  assert.deepEqual(stale.json.patch_files, ['README.md']);
  assert.equal(execFileSync('git', ['-C', wt, 'status', '--porcelain'],
    { encoding: 'utf8' }).trim(), '');
});
