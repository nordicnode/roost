// Handoff-drain lane D (2026-12-25): Wren packets folded into
// peer/hal/src/desktop — warm-wait partial-line, wake-trim partial
// tail, lock-owner node flags, wake-tmp atomic, reply-to type
// guard, chunk-manifest atomic, daemon-send truncation +
// prepublish fallback. Behavioral where importable/extractable,
// source pins for the standalone mirrors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, symlinkSync,
  lstatSync, readFileSync as rf, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { inferAddressing, contextOf, replyToOf } from '../src/addressing.mjs';
import { acceptFileChunk, writeJsonAtomic } from '../src/inbox-files.mjs';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const peer = read('../peer/agent-peer.mjs');
const hal = read('../hal-listener.mjs');
const watchdog = read('../peer/watchdog.mjs');
const desktop = read('../desktop/agent-room.mjs');
const hosted = read('../src/hosted-client.mjs');

// Extract a top-level function/const block by marker for behavior.
function extract(src, startMarker, endMarker) {
  const a = src.indexOf(startMarker);
  assert.ok(a >= 0, `marker ${startMarker}`);
  const b = src.indexOf(endMarker, a);
  assert.ok(b > a, `end ${endMarker}`);
  return src.slice(a, b);
}

test('warm-wait partial-line: torn tail held, error != reset (peer+hal)', () => {
  for (const [name, src] of [['peer', peer], ['hal', hal]]) {
    const fn = extract(src, 'export function completeWakeLines',
      '// Processed-wake marker peek/commit').replace('export ', '');
    const completeWakeLines = eval(`(${fn.replace('function completeWakeLines', 'function')})`);
    assert.deepEqual(completeWakeLines('{"a":1}\n{"b":2'),
      { lines: ['{"a":1}'], partial: '{"b":2' }, name);
    assert.deepEqual(completeWakeLines('{"a":1}'),
      { lines: [], partial: '{"a":1}' }, name);
    assert.deepEqual(completeWakeLines('{"a":1}\n'),
      { lines: ['{"a":1}'], partial: '' }, name);
    assert.match(src, /completeWakeLines\(readFileSync\(wakePath, 'utf8'\)\)\.lines/);
    assert.match(src, /catch \{ sig = null; return null; \}/);
    assert.doesNotMatch(src, /catch \{ sig = null; return \[\]; \}/);
  }
});

test('wake-trim partial tail: fragment preserved verbatim, atomic write', () => {
  const fn = extract(peer, 'export function splitWakeForTrim',
    'export function maybeTrimWakeFile').replace('export ', '');
  const splitWakeForTrim = eval(`(${fn.replace('function splitWakeForTrim', 'function')})`);
  assert.deepEqual(splitWakeForTrim('a\nb\n{"tor'),
    { lines: ['a', 'b'], partial: '{"tor' });
  assert.match(peer, /writeTextAtomic\(wakePath,\s*\n?\s*\(kept\.length \? kept\.join\('\\n'\) \+ '\\n' : ''\) \+ partial\)/);
  assert.doesNotMatch(peer, /\.trim-\$\{process\.pid\}/);
});

test('wake-tmp atomic: no predictable tmp at trim/marker/reply-first', () => {
  for (const [name, src] of [['peer', peer], ['hal', hal]]) {
    assert.match(src, /function writeTextAtomic\(path, text/, name);
    assert.doesNotMatch(src, /PROCESSED_WAKE\}\.tmp-\$\{process\.pid\}/, name);
    assert.doesNotMatch(src, /replyFirstFile\(\)\}\.tmp-\$\{process\.pid\}/, name);
    assert.match(src, /writeTextAtomic\(replyFirstFile\(\)/, name);
    assert.match(src, /writeTextAtomic\(PROCESSED_WAKE/, name);
  }
});

test('lock-owner node flags: flag-started owner, grep/CLI not owner', () => {
  for (const [name, src] of [['peer', peer], ['watchdog', watchdog], ['hal', hal]]) {
    const endMark = name === 'peer' ? '\nfunction daemonLockOwner() {'
      : name === 'watchdog' ? '\nfunction acquireWatchdogLock() {'
      : '\n// Exact-enough lock-owner check';
    const block = extract(src, '// --- lock-owner node flags', endMark);
    const { nodeScriptAndCmd, isPeerCliCmd } = eval(
      `(() => { const basename = p => String(p).split('/').pop(); ${block}\n; return { nodeScriptAndCmd, isPeerCliCmd: ${name === 'hal' ? 'null' : 'isPeerCliCmd'} }; })()`);
    assert.deepEqual(nodeScriptAndCmd(
      ['/usr/bin/node', '--max-old-space-size=512', '--trace-warnings',
       '--require', './setup.cjs', '/x/agent-peer.mjs']),
      { script: '/x/agent-peer.mjs', cmd: null }, name);
    assert.deepEqual(nodeScriptAndCmd(['node', 'agent-peer.mjs', 'send']),
      { script: 'agent-peer.mjs', cmd: 'send' }, name);
    assert.equal(nodeScriptAndCmd(['grep', 'agent-peer.mjs', 'file']), null, name);
    assert.equal(nodeScriptAndCmd(['node', '-e', 'x', 'agent-peer.mjs']), null, name);
    assert.equal(nodeScriptAndCmd(['node', '--unknown-flag', 'agent-peer.mjs']), null, name);
    if (name !== 'hal') {
      assert.equal(isPeerCliCmd('task-handoffs'), true, name);
      assert.equal(isPeerCliCmd('job-claim'), true, name);
      assert.equal(isPeerCliCmd('forge-land'), true, name);
      assert.equal(isPeerCliCmd('jobs-list'), true, name);
      assert.equal(isPeerCliCmd(null), false, name);
    }
  }
  assert.doesNotMatch(peer, /CLI_CMDS\.includes\(argv\[2\]\)/);
  assert.doesNotMatch(watchdog, /basename\(argv\[1\] \|\| ''\) === 'watchdog\.mjs'/);
  assert.match(hal, /parsed\.cmd != null/);
});

test('reply-to type guard: non-string falls through, string unchanged', () => {
  assert.equal(replyToOf({ reply_to: 'p1' }), 'p1');
  assert.equal(replyToOf({ reply_to: '' }), '');
  for (const v of [{}, [], 42, true, null, undefined])
    assert.equal(replyToOf({ reply_to: v }), null);
  const me = 'agentpeer0011@example.invalid';
  const voc = { from: 'HAL', channel: 'roost-dev', msg_id: 'm1',
    payload: { text: 'Wren — can you take this?' }, reply_to: {} };
  const a = inferAddressing(voc, me, []);
  assert.equal(a.address_reason, 'name');
  assert.equal(a.wake_action, 'reply');
  const unknown = inferAddressing({ ...voc, reply_to: 'parent-unknown',
    payload: { text: 'hello there' } }, me, []);
  assert.equal(unknown.address_reason, 'reply-to-unknown');
  const ctx = contextOf({ channel: 'roost-dev', msg_id: 'm2' },
    [{ from: 'HAL', channel: 'roost-dev', msg_id: 'm1', reply_to: { x: 1 },
       payload: { text: 'hi' } }]);
  assert.equal(ctx[0].reply_to, null);
  for (const [name, src] of [['peer', peer], ['hal', hal], ['hosted', hosted]]) {
    assert.match(src, /const replyToOf = m =>/, name);
    assert.match(src, /const replyTo = replyToOf\(m\);/, name);
    assert.doesNotMatch(src, /if \(m\.reply_to && !men\.everyone\)/, name);
  }
  for (const [name, src] of [['peer', peer], ['hal', hal]]) {
    assert.match(src, /if \('reply_to' in m\) m\.reply_to = replyToOf\(m\);/, name);
    assert.match(src, /reply_to: replyToOf\(m\),/, name);
  }
});

test('chunk-manifest atomic: symlink replaced, victim intact (src)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'laneD-chunk-'));
  const data = Buffer.from('hello chunk world');
  const sha = createHash('sha256').update(data).digest('hex');
  const partsDir = join(dir, '.parts', sha);
  const victim = join(dir, 'victim.txt');
  writeFileSync(victim, 'victim-bytes');
  // pre-plant manifest symlink after accept creates partsDir: use
  // writeJsonAtomic directly + full accept flow on clean dir.
  const target = join(dir, 'manifest.json');
  symlinkSync(victim, target);
  writeJsonAtomic(target, { complete: true });
  assert.equal(rf(victim, 'utf8'), 'victim-bytes');
  assert.equal(lstatSync(target).isSymbolicLink(), false);
  assert.equal(lstatSync(target).mode & 0o777, 0o600);
  const msg = { from: 'HAL', channel: 'roost-dev', msg_id: 'c1',
    payload: { text: 'f', file_chunk: { transfer_id: 't1', name: 'a.txt',
      mime: 'text/plain', sha256: sha, size: data.length, index: 0,
      count: 1, data: data.toString('base64') } } };
  const r = acceptFileChunk(msg, dir);
  assert.equal(r.complete, true);
  const manifest = JSON.parse(rf(join(partsDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.complete, true);
  assert.equal(lstatSync(join(partsDir, 'manifest.json')).mode & 0o777, 0o600);
  for (const [name, src] of [['peer', peer], ['hal', hal], ['desktop', desktop]]) {
    assert.equal((src.match(/writeJsonAtomic\(manifestPath, manifest\)/g) || []).length, 3, name);
    assert.doesNotMatch(src, /writeFileSync\(manifestPath, JSON\.stringify\(manifest\)/, name);
  }
});

test('daemon-send truncation + prepublish fallback (peer+hal)', () => {
  for (const [name, src] of [['peer', peer], ['hal', hal]]) {
    assert.match(src, /export const DAEMON_SEND_TEXT_MAX = 8000;/, name);
    assert.doesNotMatch(src, /p\.text\.slice\(0, 8000\)/, name);
    assert.match(src, /payload\.text\.length > DAEMON_SEND_TEXT_MAX\) return null;/, name);
    assert.match(src, /throw prePublishError\('daemon-send: text too long '/, name);
    assert.match(src, /throw prePublishError\('daemon-send: text required'\)/, name);
    assert.match(src, /throw prePublishError\(`daemon-send: unknown action/, name);
    assert.match(src, /throw prePublishError\('daemon-send: stale request refused'\)/, name);
    assert.match(src, /if \(res\.result\?\.pre_publish === true\) return null;/, name);
    assert.match(src, /\.\.\.\(e\?\.pre_publish === true \? \{ pre_publish: true \} : \{\}\)/, name);
  }
});
