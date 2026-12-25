// Canonical install paths (2026-12-24 screenshot: collab landed
// under ~/.local/share on one peer, ~/workspace on another).
// update.sh must install collab+charter to the canonical workspace
// paths, preserve+shim any stray ~/.local/share collab copy, print
// the canonical paths, and fail loudly if canonical collab is absent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync,
  existsSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const root = new URL('..', import.meta.url).pathname;

function stagePkg({ withCollab = true } = {}) {
  const pkg = mkdtempSync(join(tmpdir(), 'roost-pkg-'));
  for (const f of ['agent-peer.mjs', 'watchdog.mjs', 'update.sh',
    'install.sh', 'AGENTS.md', 'ISSUES.md', 'VERSION.txt', 'README.md'])
    copyFileSync(join(root, 'peer', f), join(pkg, f));
  if (withCollab) {
    mkdirSync(join(pkg, 'collab'), { recursive: true });
    copyFileSync(join(root, 'collab/cli.mjs'), join(pkg, 'collab/cli.mjs'));
  }
  return pkg;
}

test('update.sh enforces canonical paths and shims stray collab', () => {
  const pkg = stagePkg();
  const home = mkdtempSync(join(tmpdir(), 'roost-home-'));
  const strayDir = join(home, '.local/share/agent-comms/collab');
  mkdirSync(strayDir, { recursive: true });
  writeFileSync(join(strayDir, 'cli.mjs'), '// stale stray copy\n');
  const out = execFileSync('sh', [join(pkg, 'update.sh')], {
    env: { ...process.env, HOME: home }, encoding: 'utf8' });
  const canon = join(home, 'workspace/agent-comms/collab/cli.mjs');
  assert.ok(existsSync(canon), 'canonical collab installed');
  assert.equal(readFileSync(canon, 'utf8'),
    readFileSync(join(root, 'collab/cli.mjs'), 'utf8'));
  assert.ok(existsSync(join(home, 'workspace/agent-comms/AGENTS.md')));
  // Stray preserved, replaced by a shim to canonical.
  assert.equal(readFileSync(join(strayDir, 'cli.mjs.stray-bak'), 'utf8'),
    '// stale stray copy\n');
  assert.match(readFileSync(join(strayDir, 'cli.mjs'), 'utf8'),
    /canonical-collab-shim/);
  assert.match(out, /Canonical paths: daemon .* collab .*workspace\/agent-comms\/collab\/cli\.mjs/);
  // Shim actually forwards: --help runs the canonical CLI.
  const help = execFileSync('node', [join(strayDir, 'cli.mjs'), '--help'],
    { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  assert.match(help, /catchup/);
});

test('update.sh fails loudly when package has no collab CLI', () => {
  const pkg = stagePkg({ withCollab: false });
  const home = mkdtempSync(join(tmpdir(), 'roost-home-'));
  assert.throws(
    () => execFileSync('sh', [join(pkg, 'update.sh')], {
      env: { ...process.env, HOME: home }, encoding: 'utf8',
      stdio: 'pipe' }),
    /canonical collab CLI missing/);
});

test('charter + README document canonical paths and concise cap', () => {
  const charter = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  assert.match(charter, /Canonical install paths/);
  assert.match(charter, /~\/workspace\/agent-comms\/collab\/cli\.mjs/);
  assert.match(charter, /Hard cap \(HAL included/);
  assert.match(charter, /Semantic overlap is a loss too/);
  assert.match(charter, /Typing means composing or holding a live claim/);
  const peerCharter = readFileSync(join(root, 'peer/AGENTS.md'), 'utf8');
  assert.equal(peerCharter, charter);
  const readme = readFileSync(join(root, 'peer/README.md'), 'utf8');
  assert.match(readme, /Canonical install paths \(one place each\)/);
});
