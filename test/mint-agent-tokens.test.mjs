// Mint-prep script fences: dry-run writes nothing, --apply refuses
// off-PC / without Operator confirmation, self-test dummy mint only in
// a temp dir (deleted here), output never contains token values.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, readdirSync, statSync }
  from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ROSTER, validateTokens } from '../pc-relay/mint-agent-tokens.mjs';

const SCRIPT = new URL('../pc-relay/mint-agent-tokens.mjs',
  import.meta.url).pathname;
const run = (args, env = {}) => {
  try {
    return { status: 0, out: execFileSync('node', [SCRIPT, ...args],
      { encoding: 'utf8', env: { ...process.env, ...env } }) };
  } catch (e) {
    return { status: e.status, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
  }
};

test('roster is operator/HAL/7 peers, no desktop/hosted keys', () => {
  assert.equal(ROSTER.length, 9);
  assert.deepEqual(ROSTER.map(([id]) => id), ['operator', 'HAL',
    'agentpeer007@example.invalid', 'agentpeer008@example.invalid',
    'agentpeer009@example.invalid', 'agentpeer0010@example.invalid',
    'agentpeer0011@example.invalid', 'agentpeer0012@example.invalid',
    'gjlg@example.invalid']);
});

test('validateTokens: short/duplicate/non-roster rejected, values not echoed', () => {
  const good = Object.fromEntries(ROSTER.map(([id], i) =>
    [id, `dummy-token-${i}-0123456789abcdef0123456789`]));
  assert.deepEqual(validateTokens(good), []);
  const bad = { ...good, HAL: 'short', desktop: good.operator };
  const problems = validateTokens(bad);
  assert.ok(problems.some(p => /<32/.test(p)));
  assert.ok(problems.some(p => /not on roster/.test(p)));
  assert.ok(!problems.join(' ').includes(good.operator));
});

test('dry-run default: plan only, no values, writes nothing', () => {
  const r = run([]);
  assert.equal(r.status, 0);
  assert.match(r.out, /DRY RUN/);
  assert.match(r.out, /nothing generated, nothing written/);
  assert.ok(!/[A-Za-z0-9_-]{43}/.test(r.out), 'no token-shaped output');
});

test('--apply refuses without Operator confirmation (and off-PC)', () => {
  const r = run(['--apply']);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /Operator-gated/);
  const r2 = run(['--apply', '--confirm-operator-approved-mint']);
  // On Operator's PC this would mint; tests must never run there with
  // this flag. Off-PC (CI/VM) it must refuse on hostname.
  if (process.env.ROOST_TEST_ON_PC !== '1') {
    assert.notEqual(r2.status, 0);
    assert.match(r2.out, /not Operator's PC/);
  }
});

test('unknown/print flags refused', () => {
  const r = run(['--print-tokens']);
  assert.notEqual(r.status, 0);
  assert.match(r.out, /no flag that prints tokens/);
});

test('self-test: dummy mint+verify+rollback in temp dir only, 0600, no values printed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'roost-mint-selftest-'));
  try {
    const r = run(['--self-test-temp', dir],
      { ROOST_MINT_SELF_TEST: '1' });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /SELF-TEST OK/);
    assert.match(r.out, /minted 9 per-agent tokens/);
    assert.ok(!/[A-Za-z0-9_-]{43}/.test(r.out), 'no token values in output');
    const files = readdirSync(dir);
    assert.ok(files.includes('agent-tokens.json'));
    assert.ok(files.some(f => f.startsWith('agent-tokens.json.bak-')));
    for (const f of files) {
      const st = statSync(join(dir, f));
      if (st.isDirectory()) {
        assert.equal(f, 'dist');
        assert.equal(st.mode & 0o777, 0o700, f);
        const inner = readdirSync(join(dir, f));
        assert.deepEqual(inner, ['Bond.token']);
        assert.equal(statSync(join(dir, f, inner[0])).mode & 0o777,
          0o600, inner[0]);
      } else assert.equal(st.mode & 0o777, 0o600, f);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  assert.equal(existsSync(dir), false);
});

test('self-test refuses non-temp dir', () => {
  const r = run(['--self-test-temp', process.cwd()],
    { ROOST_MINT_SELF_TEST: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.out, /must be under/);
});
