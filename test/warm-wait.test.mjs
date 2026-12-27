// Warm-turn-latency root (2026-12-25): no canonical wait verb
// existed, so warm-registered workers improvised sleep/poll loops
// and published 17-64s after daemon seen/typing (~3s). warm-wait
// blocks on the wake file, returns on new lines, self-refreshes
// registration; registerWarm is generation-fenced so a stale
// predecessor cannot overwrite its successor and a successor never
// inherits the predecessor's bound/successor_ready.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, appendFileSync, readFileSync }
  from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { planWarmRegistration, WARM_WAIT_REFRESH_MS }
  from '../src/warm-responder.mjs';

const PEER = new URL('../peer/agent-peer.mjs', import.meta.url).pathname;
const HAL = new URL('../hal-listener.mjs', import.meta.url).pathname;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function peerEnv(dir) {
  return { ...process.env, AGENT_ID: 'warm-wait-test@example.com',
    AGENT_COMMS_CFG: dir,
    AGENT_COMMS_PROCESSED_WAKE: join(dir, 'processed-wake.json') };
}
function runPeer(dir, args) {
  try {
    const out = execFileSync(process.execPath, [PEER, ...args],
      { env: peerEnv(dir), encoding: 'utf8', timeout: 20_000 });
    return { code: 0, json: JSON.parse(out.trim().split('\n').at(-1)) };
  } catch (e) {
    return { code: e.status,
      json: JSON.parse(String(e.stdout).trim().split('\n').at(-1)) };
  }
}

test('planWarmRegistration fences stale gen, resets on new gen', () => {
  const prev = { generation: 3, parked_since: 100, bound_at: 999,
    successor_ready: true, successor_generation: 4, refreshed_at: 500 };
  const stale = planWarmRegistration(prev, { generation: 2 }, 1000);
  assert.equal(stale.ok, false);
  assert.equal(stale.error, 'stale-generation');
  assert.equal(stale.warm, prev);
  const next = planWarmRegistration(prev, { generation: 4 }, 1000);
  assert.equal(next.ok, true);
  assert.equal(next.warm.bound_at, null); // not predecessor's bound
  assert.equal(next.warm.successor_ready, false); // not inherited
  assert.equal(next.warm.successor_generation, null);
  assert.equal(next.warm.parked_since, 1000);
  const refresh = planWarmRegistration(prev, { generation: 3 }, 1000);
  assert.equal(refresh.warm.bound_at, 999); // same gen preserves
  assert.equal(refresh.warm.successor_ready, true);
  assert.equal(WARM_WAIT_REFRESH_MS, 20_000);
});

test('peer warm-wait returns on new wake line, refreshes registry',
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'warm-wait-'));
    writeFileSync(join(dir, 'wake.jsonl'),
      JSON.stringify({ msg_id: 'a', text: 'old' }) + '\n');
    const bound = Date.now() + 600_000;
    const child = spawn(process.execPath,
      [PEER, 'warm-wait', '--generation', '2', '--bound-at', String(bound),
        '--after-line', '1', '--timeout-ms', '15000'],
      { env: peerEnv(dir) });
    let out = '';
    child.stdout.on('data', d => { out += d; });
    await sleep(600); // let it register + block
    const reg = JSON.parse(readFileSync(
      join(dir, 'warm-responder.json'), 'utf8'));
    assert.equal(reg.generation, 2);
    assert.equal(reg.bound_at, bound);
    const t0 = Date.now();
    appendFileSync(join(dir, 'wake.jsonl'),
      JSON.stringify({ msg_id: 'b', text: 'ping' }) + '\n');
    const code = await new Promise(r => child.on('close', r));
    const detectMs = Date.now() - t0;
    assert.equal(code, 0);
    const r = JSON.parse(out.trim().split('\n').at(-1));
    assert.equal(r.ok, true);
    assert.equal(r.timed_out, false);
    assert.equal(r.cursor, 2);
    assert.equal(r.lines.length, 1);
    assert.equal(r.lines[0].msg_id, 'b');
    assert.ok(detectMs < 3000, `detect ${detectMs}ms`);
  });

test('peer warm-wait timeout + committed marker skips old lines', () => {
  // F2 peek/commit: default cursor is the processed marker, not
  // EOF. Committed marker at line 1 => timeout at EOF; with NO
  // marker nothing is processed, so the old line replays (a fresh
  // successor must not skip unhandled wakes).
  const dir = mkdtempSync(join(tmpdir(), 'warm-wait-'));
  writeFileSync(join(dir, 'wake.jsonl'),
    JSON.stringify({ msg_id: 'a' }) + '\n');
  let r = runPeer(dir, ['warm-wait', '--timeout-ms', '2000']);
  assert.equal(r.json.timed_out, false);
  assert.deepEqual(r.json.lines.map(l => l.msg_id), ['a']);
  writeFileSync(join(dir, 'processed-wake.json'), JSON.stringify({
    processed_lines: 1, appended_lines: 1, wake_file_lines: 1,
    lines_dropped_total: 0 }));
  r = runPeer(dir, ['warm-wait', '--timeout-ms', '300']);
  assert.equal(r.code, 0);
  assert.equal(r.json.timed_out, true);
  assert.equal(r.json.cursor, 1);
  assert.deepEqual(r.json.lines, []);
});

test('peer registerWarm fencing via CLI: stale refused, new resets',
  () => {
    const dir = mkdtempSync(join(tmpdir(), 'warm-wait-'));
    const bound = Date.now() + 600_000;
    let r = runPeer(dir, ['warm-register', '--generation', '3',
      '--bound-at', String(bound), '--successor-ready']);
    assert.equal(r.json.ok, true);
    r = runPeer(dir, ['warm-register', '--generation', '2']);
    assert.equal(r.code, 3);
    assert.equal(r.json.ok, false);
    assert.equal(r.json.error, 'stale-generation');
    assert.equal(r.json.warm.generation, 3); // untouched
    r = runPeer(dir, ['warm-register', '--generation', '4']);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.warm.bound_at, null);
    assert.equal(r.json.warm.successor_ready, false);
  });

test('peer warm-wait trim reset returns surviving lines', () => {
  const dir = mkdtempSync(join(tmpdir(), 'warm-wait-'));
  writeFileSync(join(dir, 'wake.jsonl'),
    JSON.stringify({ msg_id: 'only' }) + '\n');
  const r = runPeer(dir, ['warm-wait', '--after-line', '500',
    '--timeout-ms', '5000']);
  assert.equal(r.json.reset, true);
  assert.equal(r.json.cursor, 1);
  assert.equal(r.json.lines[0].msg_id, 'only');
});

test('HAL mirror carries warm-wait + fencing + typing cap', () => {
  const hal = readFileSync(HAL, 'utf8');
  const peer = readFileSync(PEER, 'utf8');
  for (const src of [hal, peer]) {
    assert.match(src, /export async function warmWait/);
    assert.match(src, /stale-generation/);
    assert.match(src, /WARM_WAIT_REFRESH_MS = 20_000/);
    assert.match(src, /'typing', 1500\)/);
  }
  execFileSync(process.execPath, ['--check', HAL]);
  execFileSync(process.execPath, ['--check', PEER]);
});

test('parseWarmWaitArgs strict: gen0/dup/fractional refused, normal parses (peer+HAL)', async () => {
  process.env.AGENT_ID ||= 'warm-wait-test@example.com';
  process.env.AGENT_COMMS_CFG ||= mkdtempSync(join(tmpdir(), 'warm-args-'));
  const peer = await import('../peer/agent-peer.mjs');
  const hal = await import('../hal-listener.mjs');
  for (const parse of [peer.parseWarmWaitArgs, hal.parseWarmWaitArgs]) {
    assert.equal(parse(['--generation', '0']), null);
    assert.equal(parse(['--generation', '1.5']), null);
    assert.equal(parse(['--generation', '2', '--generation', '3']), null);
    assert.equal(parse(['--generation', '2', '--bound-in-ms', '0']), null);
    assert.equal(parse(['--generation', '2', '--successor-generation', '0']), null);
    assert.equal(parse(['--generation', '-1']), null);
    assert.equal(parse(['--generation', '2', '--successor-ready',
      '--successor-not-ready']), null);
    const ok = parse(['--generation', '2', '--bound-in-ms', '60000',
      '--after-line', '0', '--successor-ready']);
    assert.equal(ok.generation, 2);
    assert.equal(ok.after_line, 0);
    assert.equal(ok.successor_ready, true);
    assert.ok(ok.bound_at > Date.now());
  }
});

test('observe/system lines coalesce inside warm-wait, no model turn', async () => {
  const { coalesceWakeBatch, wakeLineActionable } =
    await import('../src/warm-responder.mjs');
  assert.equal(wakeLineActionable({ msg_id: 'x', wake_action: 'observe' }), false);
  assert.equal(wakeLineActionable({ msg_id: 'x', wake_action: 'reply' }), true);
  assert.equal(wakeLineActionable({ msg_id: 'x', wake_action: 'observe', research_launch: {} }), true);
  const batch = coalesceWakeBatch([
    ...Array.from({ length: 9 }, (_, i) => ({ msg_id: `o${i}`, from: 'system', wake_action: 'observe' })),
    { msg_id: 'o8', from: 'system', wake_action: 'observe' }, // dup
    { msg_id: 'r1', wake_action: 'reply' }]);
  assert.equal(batch.lines[0].msg_id, 'r1'); // actionable first
  assert.equal(batch.observed_count, 9);
  assert.equal(batch.dropped_observe, 7); // keep last 2
  assert.equal(batch.deduped_count, 1);

  // Live peer CLI: observe-only append must NOT return early;
  // a following reply line returns at once with counts attached.
  const dir = mkdtempSync(join(tmpdir(), 'warm-coalesce-'));
  writeFileSync(join(dir, 'wake.jsonl'), '');
  const child = spawn(process.execPath,
    [PEER, 'warm-wait', '--after-line', '0', '--timeout-ms', '15000',
      '--coalesce-ms', '60000'],
    { env: peerEnv(dir) });
  let out = ''; child.stdout.on('data', d => { out += d; });
  await sleep(600);
  appendFileSync(join(dir, 'wake.jsonl'),
    JSON.stringify({ msg_id: 's1', from: 'system', wake_action: 'observe', text: 'job notice' }) + '\n');
  await sleep(900);
  assert.equal(out, '', 'observe-only line broke the wait');
  const t0 = Date.now();
  appendFileSync(join(dir, 'wake.jsonl'),
    JSON.stringify({ msg_id: 'r9', wake_action: 'reply', claim_free: true, text: 'ping' }) + '\n');
  const code = await new Promise(r => child.on('close', r));
  assert.equal(code, 0);
  assert.ok(Date.now() - t0 < 3000, 'actionable line was delayed');
  const r = JSON.parse(out.trim().split('\n').at(-1));
  assert.equal(r.lines[0].msg_id, 'r9');
  assert.equal(r.observed_count, 1);
  assert.equal(r.system_count, 1);
  assert.equal(r.cursor, 2);
});

test('observe-only batch flushes at coalesce window, not lost', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'warm-coalesce-'));
  writeFileSync(join(dir, 'wake.jsonl'),
    JSON.stringify({ msg_id: 's1', from: 'system', wake_action: 'observe', text: 'notice' }) + '\n');
  const t0 = Date.now();
  const r = runPeer(dir, ['warm-wait', '--after-line', '0',
    '--timeout-ms', '15000', '--coalesce-ms', '800']);
  assert.equal(r.json.timed_out, false);
  assert.equal(r.json.lines.length, 1);
  assert.ok(Date.now() - t0 >= 700, 'flushed before coalesce window');
});
