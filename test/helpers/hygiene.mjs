// Shared test hygiene helpers (R6 wave3 lane P).
//
// Why: dozens of tests hard-coded build stamps (UI_VERSION /
// RELAY_VERSION / ANDROID_VERSION), the real relay host, fleet seat
// emails, the live 64-job seed, and files that are stripped from the
// public package. Every version bump / sanitized export turned the
// suite red for stale-string reasons, hiding real failures.
//
// Rules this helper enforces:
// - Version pins read the source constant, never a copied literal.
//   A test that wants "the stamp is present and well-formed" asserts
//   against desktopVersion()/relayVersion()/androidVersion().
// - Real identifiers are compared through SANITIZER_MAP: both the
//   private tree (real host/emails) and a stripped public tree
//   (relay.example.invalid / seat@example.invalid) normalize to the
//   same placeholder, so one assertion serves both.
// - Files stripped from the public package (tarball, manifest, live
//   seed, ...) produce a declared skip via skipIfMissing(), never an
//   ENOENT failure. Committed fixtures under test/fixtures/ are the
//   preferred replacement where a test needs the data itself.
// - External tools a test shells out to (ssh-keygen for forge commit
//   signing) produce a declared skip when absent, via sshKeygenSkip.
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const readSource = rel => readFileSync(join(ROOT, rel), 'utf8');
export const sourceExists = rel => existsSync(join(ROOT, rel));

// Extract `const NAME = '...'` (first occurrence) from a source file.
export function sourceVersion(rel, name) {
  const m = readSource(rel).match(
    new RegExp(`const ${name}\\s*=\\s*'([^']+)'`));
  if (!m) throw new Error(`${name} constant not found in ${rel}`);
  return m[1];
}
export const desktopVersion = () =>
  sourceVersion('desktop/agent-room.mjs', 'UI_VERSION');
export const relayVersion = () =>
  sourceVersion('pc-relay/relay.mjs', 'RELAY_VERSION');
export const androidVersion = () =>
  sourceVersion('android/assets/index.html', 'ANDROID_VERSION');
// android/build.sh carries the APK version-name separately; tests
// that cross-check the two read both from source.
export function androidBuildVersion() {
  const m = readSource('android/build.sh').match(/--version-name\s+(\S+)/);
  if (!m) throw new Error('--version-name not found in android/build.sh');
  return m[1];
}

// --- Sanitizer map -------------------------------------------------
// One shared map: real private identifiers AND their stripped-tree
// example.invalid stand-ins both normalize to the placeholder, so
// asserting on sanitized(text) is tree-independent.
export const SANITIZER_MAP = [
  // Relay funnel host (private) / relay.example.invalid (stripped).
  [/[a-z0-9-]+\.tail[0-9a-f]+\.ts\.net/gi, 'relay.example.invalid'],
  [/relay\.example\.invalid/gi, 'relay.example.invalid'],
  // Retired Cloudflare worker host.
  [/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/gi, 'relay.example.invalid'],
  // Fleet seat emails (private) / seat@example.invalid (stripped).
  [/agentpeer[0-9]+@example\.invalid/gi, 'seat@example.invalid'],
  [/gjlg@example\.invalid/gi, 'seat@example.invalid'],
  [/seat@example\.invalid/gi, 'seat@example.invalid'],
  // Tailscale CGNAT addresses.
  [/\b100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]+\.[0-9]+\b/g,
    '192.0.2.1'],
];
export function sanitized(text) {
  let out = String(text);
  for (const [re, replacement] of SANITIZER_MAP)
    out = out.replace(re, replacement);
  return out;
}

// --- Declared skips ------------------------------------------------
// For node:test options: test('name', { skip: skipIfMissing([...]) },
// fn). Returns false when everything is present (test runs), else a
// human-readable declared-skip reason naming the stripped files.
export function skipIfMissing(rels) {
  const missing = rels.filter(rel => !sourceExists(rel));
  return missing.length
    ? `stripped/absent in this tree: ${missing.join(', ')} ` +
      '(declared skip, R6 test hygiene)'
    : false;
}

export function hasCommand(cmd) {
  try {
    execFileSync(process.platform === 'win32' ? 'where' : 'which',
      [cmd], { stdio: 'ignore' });
    return true;
  } catch { return false; }
}
// Forge signing tests shell out to ssh-keygen; on a host without it
// they must skip declared, not fail with ENOENT in setup().
export const sshKeygenSkip = hasCommand('ssh-keygen') ? false
  : 'ssh-keygen not on PATH (declared skip: forge commit-signing ' +
    'tests need it, R6 test hygiene)';

// --- Committed fixtures --------------------------------------------
export const fixturePath = name => join(ROOT, 'test', 'fixtures', name);
export const readFixture = name =>
  JSON.parse(readFileSync(fixturePath(name), 'utf8'));
// Minimal committed job-board seed: tests that only need "some open
// P5s exist" use this instead of the live pc-relay/job-board-seed.json
// (which changes with the board and is stripped from public trees).
export const jobSeedFixture = () => readFixture('job-board-seed.json');
export const jobSeedFixturePath = () => fixturePath('job-board-seed.json');
