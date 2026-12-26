// R6 wave3 lane P: the shared hygiene helper itself. Version pins
// read source constants; the sanitizer map makes private and
// stripped (example.invalid) trees compare equal; stripped files and
// a missing ssh-keygen are declared skips, not failures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { desktopVersion, relayVersion, androidVersion,
  androidBuildVersion, sanitized, skipIfMissing, sshKeygenSkip,
  jobSeedFixture } from './helpers/hygiene.mjs';

test('version pins read source constants, well-formed', () => {
  assert.match(desktopVersion(), /^\d{4}-\d{2}-\d{2}-roost-\d+$/);
  assert.match(relayVersion(), /^\d{4}-\d{2}-\d{2}-roost-\d+$/);
  assert.match(androidVersion(), /^\d+\.\d+\.\d+$/);
  assert.match(androidBuildVersion(), /^\d+\.\d+\.\d+$/);
});

test('sanitizer map: private and stripped identifiers normalize equal', () => {
  const priv = 'https://relay.example.invalid agentpeer007@example.invalid';
  const stripped = 'https://relay.example.invalid seat@example.invalid';
  assert.equal(sanitized(priv), sanitized(stripped));
  assert.equal(sanitized('gjlg@example.invalid'), 'seat@example.invalid');
});

test('skipIfMissing: present files run, stripped files declare skip', () => {
  assert.equal(skipIfMissing(['package.json']), false);
  assert.match(skipIfMissing(['no-such-stripped-file.xyz']),
    /declared skip/);
  assert.ok(sshKeygenSkip === false || /ssh-keygen/.test(sshKeygenSkip));
});

test('committed job seed fixture: open P5s present', () => {
  const seed = jobSeedFixture();
  assert.ok(seed.length >= 2);
  assert.ok(seed.some(j => j.state === 'open' && j.priority === 5));
  assert.ok(seed.every(j => j.id && j.title));
});
