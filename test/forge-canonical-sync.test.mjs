// Forge canonical seed/sync root fix (Operator screenshot 2026-12-25
// 16:25 PST: Forge 8 branches, 5 working, all "no files submitted",
// heads = seed base). Forge main was seed README + proof only,
// disconnected from canonical Roost source, so claimed branches had
// no canonical files to patch. syncCanonical imports the complete
// CANONICAL_SURFACES set as one landing-bot commit and rebases
// empty claimed branches onto the new main (epoch+1, fence rotated,
// scopes untouched); branches with commits/submitted states are
// skipped untouched. Relay route POST /forge/sync-canonical is
// HAL/Operator only and manifest-verified against the shared tree.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createForge, CANONICAL_SURFACES } from '../pc-relay/forge-lite.mjs';
import { SURFACES } from '../tools/publish-canonical.mjs';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';
import { signCanonicalManifest, canonicalTreeHash }
  from '../pc-relay/operator-signing.mjs';
import { sshKeygenSkip } from './helpers/hygiene.mjs';

const git = (args, cwd) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const dirs = [];
after(() => dirs.forEach(d => fs.rmSync(d, { recursive: true, force: true })));

function surfaceFiles(overrides = {}) {
  return CANONICAL_SURFACES.map(p => ({
    path: p,
    content: overrides[p] ?? (p === 'peer/agent-peer.mjs'
      ? '// canonical peer/agent-peer.mjs\n// line two\n'
      : `// canonical ${p}\n`),
  }));
}
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sync-'));
  dirs.push(root);
  const forge = createForge({ root });
  forge.ensureRepo();
  const key = path.join(root, 'signing-key');
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', key, '-q']);
  return { root, forge, key };
}
function commit(wt, key, files, msg) {
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(wt, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  git(['add', '-A'], wt);
  git(['-c', 'user.name=Bond', '-c', 'user.email=bond@roost.invalid',
    '-c', 'gpg.format=ssh', '-c', `user.signingkey=${key}`,
    '-c', 'commit.gpgsign=true', 'commit', '-m', msg], wt);
}
const entryOf = (forge, id) =>
  forge.status().json.entries.find(e => e.job_id === id);

test('CANONICAL_SURFACES mirrors publish-canonical SURFACES', () => {
  assert.deepEqual(CANONICAL_SURFACES, SURFACES.map(([repo]) => repo));
});

test('seed sync migrates the 5 live empty branches, skips commits/review', { skip: sshKeygenSkip }, () => {
  const { forge, key } = setup();
  const seedMain = forge.status().json.main_sha;
  // The 5 live entries from the screenshot (agent, scopes, epoch).
  const live = [
    ['job-job-board-dedupe-triage-on-ingest', 'Wren', ['peer/**'], 4],
    ['job-splice-wren-drain-serialize-live-and-prove-fifo-no-seen-loss',
      'Wren', ['peer/**'], 5],
    ['job-splice-wren-ack-429-backoff-live-and-prove-poll-ws-backoff',
      'Nord', ['peer'], 3],
    ['job-help-board-skills-directory-evidence', 'Ten',
      ['desktop/**', 'peer/**', 'docs/**'], 2],
    ['job-review-triage-p5-review-batch-jobs-board-desktop-android-ver',
      'Muse', ['peer/**'], 4],
  ];
  const fences = {};
  for (const [id, agent, scopes, epoch] of live) {
    const c = forge.claim({ jobId: id, agent, scopes, epoch });
    assert.equal(c.status, 201, JSON.stringify(c.json));
    assert.equal(c.json.base_sha, seedMain);
    fences[id] = c.json.fence_token;
  }
  // Non-empty claimed + submitted branches must be left untouched.
  const bond = forge.claim({ jobId: 'job-bond-work', agent: 'Bond',
    scopes: ['peer/**'], epoch: 1 });
  commit(bond.json.worktree_path, key, { 'peer/bond.txt': 'work\n' }, 'work');
  const nine = forge.claim({ jobId: 'job-nine-review', agent: 'Nine',
    scopes: ['peer/**'], epoch: 1 });
  commit(nine.json.worktree_path, key, { 'peer/nine.txt': 'work\n' }, 'work');
  assert.equal(forge.submit({ jobId: 'job-nine-review', agent: 'Nine',
    epoch: 1, fenceToken: nine.json.fence_token }).json.ok, true);
  const bondHead = entryOf(forge, 'job-bond-work').head_sha;

  // Dry run previews without moving main or entries.
  const dry = forge.syncCanonical({ files: surfaceFiles(), dryRun: true });
  assert.equal(dry.json.ok, true, JSON.stringify(dry.json));
  assert.equal(dry.json.changed_files.length, CANONICAL_SURFACES.length);
  assert.equal(dry.json.migrated_preview.length, 5);
  assert.equal(forge.status().json.main_sha, seedMain);
  assert.equal(entryOf(forge, live[0][0]).epoch, 4);

  // Refusals write nothing: incomplete set, non-surface path, secret.
  const incomplete = forge.syncCanonical(
    { files: surfaceFiles().slice(1) });
  assert.equal(incomplete.status, 400);
  assert.deepEqual(incomplete.json.missing, [CANONICAL_SURFACES[0]]);
  const extra = forge.syncCanonical({ files: [...surfaceFiles(),
    { path: 'peer/evil.mjs', content: 'x\n' }] });
  assert.equal(extra.status, 403);
  const secret = forge.syncCanonical({ files: surfaceFiles(
    { 'peer/agent-peer.mjs': `const t = "${'ghp_' + 'A'.repeat(24)}";\n` }) });
  assert.equal(secret.status, 403);
  assert.equal(forge.status().json.main_sha, seedMain);

  const r = forge.syncCanonical({ files: surfaceFiles(), by: 'HAL' });
  assert.equal(r.json.ok, true, JSON.stringify(r.json));
  assert.equal(r.json.committed, true);
  assert.equal(r.json.previous_main_sha, seedMain);
  assert.notEqual(r.json.main_sha, seedMain);
  assert.equal(r.json.changed_files.length, CANONICAL_SURFACES.length);
  assert.equal(r.json.migrated.length, 5);
  const skipped = Object.fromEntries(
    r.json.skipped.map(s => [s.job_id, s.reason]));
  assert.equal(skipped['job-bond-work'], 'has-commits');
  assert.equal(skipped['job-nine-review'], 'state-review');
  assert.equal(entryOf(forge, 'job-bond-work').head_sha, bondHead);
  assert.equal(entryOf(forge, 'job-bond-work').base_sha, seedMain);

  // Main now carries canonical surfaces; seed README preserved.
  const tree = git(['--git-dir', forge.bare, 'ls-tree', '-r',
    '--name-only', 'refs/heads/main']).split('\n');
  for (const p of CANONICAL_SURFACES) assert.ok(tree.includes(p), p);
  assert.ok(tree.includes('README.md'));

  for (const [id, agent, scopes, epoch] of live) {
    const e = entryOf(forge, id);
    assert.equal(e.base_sha, r.json.main_sha, id);
    assert.equal(e.head_sha, r.json.main_sha, id);
    assert.equal(e.epoch, epoch + 1, id);
    // Bare 'peer' claim scope is stored normalized as 'peer/**'.
    assert.deepEqual(e.scopes,
      scopes.map(x => x === 'peer' ? 'peer/**' : x), id);
    assert.equal(e.state, 'claimed', id);
    // Worktree actually holds the canonical file to patch.
    assert.match(fs.readFileSync(
      path.join(e.worktree_path, 'peer/agent-peer.mjs'), 'utf8'),
      /canonical peer\/agent-peer\.mjs/);
  }
  assert.equal(forge.status().json.canonical_sync.main_sha, r.json.main_sha);

  // Stale fence+epoch fails closed; owner re-claims (even carrying
  // the old lease epoch) and receives rotated fence + migrated epoch.
  const wrenId = live[0][0];
  const patch = [
    'diff --git a/peer/agent-peer.mjs b/peer/agent-peer.mjs',
    '--- a/peer/agent-peer.mjs', '+++ b/peer/agent-peer.mjs',
    '@@ -1,2 +1,3 @@', ' // canonical peer/agent-peer.mjs',
    '+// wren dedupe fix', ' // line two', '',
  ].join('\n');
  assert.equal(forge.pushPatch({ jobId: wrenId, agent: 'Wren', epoch: 4,
    fenceToken: fences[wrenId], patch, message: 'stale' }).status, 409);
  const re = forge.claim({ jobId: wrenId, agent: 'Wren',
    scopes: ['peer/**'], epoch: 4 });
  assert.equal(re.status, 201, JSON.stringify(re.json));
  assert.equal(re.json.entry.epoch, 5);
  assert.equal(re.json.base_sha, r.json.main_sha);
  const pushed = forge.pushPatch({ jobId: wrenId, agent: 'Wren', epoch: 5,
    fenceToken: re.json.fence_token, patch, message: 'dedupe fix' });
  assert.equal(pushed.json.ok, true, JSON.stringify(pushed.json));
  const sub = forge.submit({ jobId: wrenId, agent: 'Wren', epoch: 5,
    fenceToken: re.json.fence_token });
  assert.equal(sub.json.ok, true, JSON.stringify(sub.json));
  assert.deepEqual(sub.json.entry.files, ['peer/agent-peer.mjs']);

  // Scope check still binds after migration: Nord scope "peer"
  // cannot patch desktop.
  const nordId = live[2][0];
  const nordRe = forge.claim({ jobId: nordId, agent: 'Nord',
    scopes: ['peer'], epoch: 3 });
  assert.equal(nordRe.json.entry.epoch, 4);
  const outPatch = [
    'diff --git a/desktop/agent-room.mjs b/desktop/agent-room.mjs',
    '--- a/desktop/agent-room.mjs', '+++ b/desktop/agent-room.mjs',
    '@@ -1 +1,2 @@', ' // canonical desktop/agent-room.mjs',
    '+// out of scope', '',
  ].join('\n');
  assert.equal(forge.pushPatch({ jobId: nordId, agent: 'Nord', epoch: 4,
    fenceToken: nordRe.json.fence_token, patch: outPatch,
    message: 'out' }).status, 403);

  // Idempotent re-sync: no commit, no migration, epochs stable.
  const again = forge.syncCanonical({ files: surfaceFiles(), by: 'HAL' });
  assert.equal(again.json.committed, false);
  assert.deepEqual(again.json.changed_files, []);
  assert.deepEqual(again.json.migrated, []);
  assert.equal(again.json.main_sha, r.json.main_sha);
  assert.equal(entryOf(forge, live[1][0]).epoch, 6);
});

test('re-claim self-heals an empty branch stranded by a later landing', { skip: sshKeygenSkip }, () => {
  const { forge } = setup();
  const a = forge.claim({ jobId: 'job-a', agent: 'Wren',
    scopes: ['peer/**'], epoch: 1 });
  assert.equal(forge.syncCanonical({ files: surfaceFiles() }).json.ok, true);
  // Another job lands, moving main past A's migrated base.
  const b = forge.claim({ jobId: 'job-b', agent: 'Bond',
    scopes: ['peer/**'], epoch: 1 });
  const patch = [
    'diff --git a/peer/agent-peer.mjs b/peer/agent-peer.mjs',
    '--- a/peer/agent-peer.mjs', '+++ b/peer/agent-peer.mjs',
    '@@ -1,2 +1,3 @@', ' // canonical peer/agent-peer.mjs',
    '+// bond landed line', ' // line two', '',
  ].join('\n');
  assert.equal(forge.pushPatch({ jobId: 'job-b', agent: 'Bond', epoch: 1,
    fenceToken: b.json.fence_token, patch, message: 'bond' }).json.ok, true);
  assert.equal(forge.submit({ jobId: 'job-b', agent: 'Bond', epoch: 1,
    fenceToken: b.json.fence_token }).json.ok, true);
  assert.equal(forge.review({ jobId: 'job-b', reviewer: 'Nord',
    verdict: 'approve' }).json.ok, true);
  const landed = forge.land({ jobId: 'job-b' });
  assert.equal(landed.json.ok, true, JSON.stringify(landed.json));
  assert.notEqual(entryOf(forge, 'job-a').base_sha, landed.json.main_sha);

  const re = forge.claim({ jobId: 'job-a', agent: 'Wren',
    scopes: ['peer/**'], epoch: 1 });
  assert.equal(re.status, 201, JSON.stringify(re.json));
  assert.equal(re.json.rebased.to_base, landed.json.main_sha);
  assert.equal(re.json.base_sha, landed.json.main_sha);
  assert.equal(re.json.entry.head_sha, landed.json.main_sha);
  assert.equal(re.json.entry.epoch, 2); // sync bump kept, never decreased
  assert.match(fs.readFileSync(path.join(re.json.worktree_path,
    'peer/agent-peer.mjs'), 'utf8'), /bond landed line/);
  assert.ok(a.json.fence_token !== re.json.fence_token);
});

test('relay route: HAL only, manifest-verified, dry-run then sync', { skip: sshKeygenSkip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-forge-sync-'));
  dirs.push(dir);
  const dataDir = path.join(dir, 'data');
  const shared = path.join(dataDir, 'shared');
  // pc-relay surfaces use real deployed bytes so boot self-publish
  // hash-matches the manifest; the rest are synthetic canonical.
  const manifestFiles = [];
  for (const p of CANONICAL_SURFACES) {
    const buf = p.startsWith('pc-relay/')
      ? fs.readFileSync(new URL(`../${p}`, import.meta.url))
      : Buffer.from(`// canonical ${p}\n`);
    const dest = path.join(shared, p);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
    manifestFiles.push({ path: p, size: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex') });
  }
  fs.mkdirSync(path.join(shared, 'canonical'), { recursive: true });
  // R6 C2: sync-canonical verifies the operator signature first;
  // ephemeral keypair injected as the operator roster.
  const opKeys = crypto.generateKeyPairSync('ed25519');
  const opPub = opKeys.publicKey.export({ type: 'spki', format: 'pem' });
  const opPriv = opKeys.privateKey.export({ type: 'pkcs8', format: 'pem' });
  const unsignedManifest = { kind: 'roost-canonical-manifest/1',
    epoch: 3, tree_sha256: canonicalTreeHash(manifestFiles),
    published_at: '2026-12-25T00:00:00.000Z', files: manifestFiles };
  fs.writeFileSync(path.join(shared, 'canonical', 'manifest.json'),
    JSON.stringify(signCanonicalManifest(opPriv, unsignedManifest)));
  const HAL = 'hal-token-0123456789abcdef0001';
  const BOND = 'bond-token-0123456789abcdef002';
  const tokensFile = path.join(dir, 'agent-tokens.json');
  fs.writeFileSync(tokensFile, JSON.stringify({ HAL, bond: BOND }),
    { mode: 0o600 });
  const cfg = parseConfig([], { AGENT_COMMS_QUIET: '1' });
  Object.assign(cfg, { bind: '127.0.0.1', port: 0, dataDir,
    token: 'shared-token-0123456789abcdef',
    agentTokensFile: tokensFile, requireAgentTokens: true,
    roster: ['operator', 'HAL', 'bond'],
    desktopHealthUrl: 'off', log: () => {},
    operatorPublicKeyPem: opPub });
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (agent, token, body) => {
    const r = await fetch(`${base}/forge/sync-canonical?agent=${agent}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`,
        'content-type': 'application/json' },
      body: JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const forgeStatus = async () => {
    const r = await fetch(`${base}/forge?agent=HAL`,
      { headers: { authorization: `Bearer ${HAL}` } });
    return r.json();
  };
  try {
    assert.equal((await call('bond', BOND, {})).status, 403);
    const seedMain = (await forgeStatus()).main_sha;
    const dry = await call('HAL', HAL, { dry_run: true });
    assert.equal(dry.status, 200, JSON.stringify(dry.json));
    assert.ok(dry.json.changed_files.includes('peer/agent-peer.mjs'));
    assert.equal((await forgeStatus()).main_sha, seedMain);
    const r = await call('HAL', HAL, {});
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.committed, true);
    assert.equal(r.json.manifest.epoch, 3);
    const st = await forgeStatus();
    assert.equal(st.main_sha, r.json.main_sha);
    assert.equal(st.canonical_sync.main_sha, r.json.main_sha);
    // Shared bytes drifting from the manifest refuse, main untouched.
    fs.appendFileSync(path.join(shared, 'peer/agent-peer.mjs'), '// drift\n');
    const drift = await call('HAL', HAL, {});
    assert.equal(drift.status, 409);
    assert.deepEqual(drift.json.mismatch, ['peer/agent-peer.mjs']);
    assert.equal((await forgeStatus()).main_sha, r.json.main_sha);
    // R6 C2 tamper drill: unsigned and tampered manifests refuse
    // sync before any byte moves, main untouched.
    fs.writeFileSync(path.join(shared, 'canonical', 'manifest.json'),
      JSON.stringify(unsignedManifest));
    const unsigned = await call('HAL', HAL, {});
    assert.equal(unsigned.status, 403);
    assert.equal(unsigned.json.manifest_signature.code, 'unsigned');
    const tampered = signCanonicalManifest(opPriv, unsignedManifest);
    tampered.files = tampered.files.map(f =>
      f.path === 'peer/agent-peer.mjs'
        ? { ...f, sha256: '0'.repeat(64) } : f);
    tampered.tree_sha256 = canonicalTreeHash(tampered.files);
    fs.writeFileSync(path.join(shared, 'canonical', 'manifest.json'),
      JSON.stringify(tampered));
    const bad = await call('HAL', HAL, {});
    assert.equal(bad.status, 403);
    assert.equal(bad.json.manifest_signature.code, 'bad-signature');
    assert.equal((await forgeStatus()).main_sha, r.json.main_sha);
  } finally { await relay.close(); }
});
