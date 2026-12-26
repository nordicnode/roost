// Warm -> main task handoff (Operator 2026-12-25 13:59 PST): warm
// replies and hands the task over; main spawns/orchestrates; warm
// relays completion. Pins dedupe, state machine, stale surfacing,
// and both clients' CLI verbs end to end in an isolated CFG.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeHandoff, foldHandoffs, pendingHandoffs,
  doneUnrelayed, staleHandoffs, handoffId }
  from '../src/task-handoff.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('id derives from msg_id: duplicate wake dedupes', () => {
  const a = makeHandoff({ msg_id: 'm1', task: 'fix scroll' });
  const b = makeHandoff({ msg_id: 'm1', task: 'fix scroll please' });
  assert.equal(a.id, b.id);
  assert.notEqual(handoffId({ msg_id: 'm2', task: 'x' }), a.id);
  assert.equal(makeHandoff({ task: '  ' }), null);
});

test('fold: pending -> spawned -> done -> relayed, no resurrection', () => {
  const rec = makeHandoff({ msg_id: 'm1', task: 'fix scroll', now: 1000 });
  const events = [rec,
    { id: rec.id, kind: 'task-handoff-spawned', at: 2000, spawned_ref: 'sub-1' },
    { id: rec.id, kind: 'task-handoff-done', at: 3000, result: 'landed' },
    { id: rec.id, kind: 'task-handoff-spawned', at: 4000, spawned_ref: 'sub-2' },
    { id: rec.id, kind: 'task-handoff-relayed', at: 5000 }];
  const [r] = foldHandoffs(events);
  assert.equal(r.state, 'done');
  assert.equal(r.spawned_ref, 'sub-1');
  assert.equal(r.result, 'landed');
  assert.equal(r.relayed_at, 5000);
  assert.equal(pendingHandoffs([r]).length, 0);
  assert.equal(doneUnrelayed([r]).length, 0);
});

test('stale pending surfaces past 5 minutes', () => {
  const rec = makeHandoff({ msg_id: 'm9', task: 'x', now: 0 });
  assert.equal(staleHandoffs([rec], 299_999).length, 0);
  assert.equal(staleHandoffs([rec], 300_001).length, 1);
});

for (const client of ['hal-listener.mjs', 'peer/agent-peer.mjs']) {
  test(`${client} CLI: handoff lifecycle in isolated CFG`, () => {
    const cfg = mkdtempSync(join(tmpdir(), 'th-'));
    const env = { ...process.env, AGENT_COMMS_CFG: cfg,
      AGENT_ID: 'agentpeer008@example.invalid' };
    const run = (...args) => JSON.parse(execFileSync('node',
      [join(ROOT, client), ...args], { env, encoding: 'utf8' }));
    const created = run('task-handoff', '--channel', 'roost-dev',
      '--msg-id', 'msg-42', '--from', 'Operator',
      '--acceptance', 'scrolls', 'fix the forge scroll');
    assert.equal(created.ok, true);
    assert.equal(created.handoff.state, 'pending');
    const dupe = run('task-handoff', '--msg-id', 'msg-42', 'fix it');
    assert.equal(dupe.deduped, true);
    assert.equal(dupe.handoff.id, created.handoff.id);
    const id = created.handoff.id;
    assert.equal(run('task-handoffs', '--pending').count, 1);
    assert.equal(run('task-handoff-ack', id, '--spawned', 'sub-7')
      .handoff.state, 'spawned');
    assert.equal(run('task-handoffs', '--pending').count, 0);
    assert.equal(run('task-handoff-done', id, 'landed roost-82')
      .handoff.state, 'done');
    assert.equal(run('task-handoffs', '--done-unrelayed').count, 1);
    run('task-handoff-relayed', id);
    assert.equal(run('task-handoffs', '--done-unrelayed').count, 0);
    const lines = readFileSync(join(cfg, 'task-handoffs.jsonl'), 'utf8')
      .trim().split('\n');
    assert.equal(lines.length, 4); // create+spawned+done+relayed, dupe wrote none
  });
}

test('charter + digest carry the rule in both copies/clients', () => {
  for (const p of ['AGENTS.md', 'peer/AGENTS.md']) {
    const s = readFileSync(join(ROOT, p), 'utf8');
    assert.match(s, /Warm hands the task to main; warm never does the work/);
    assert.match(s, /task-handoffs --pending/);
    assert.doesNotMatch(s, /then do the work and follow up/);
  }
  for (const p of ['hal-listener.mjs', 'peer/agent-peer.mjs']) {
    const s = readFileSync(join(ROOT, p), 'utf8');
    const digest = /CHARTER_DIGEST = '([^']*)'/.exec(s)[1];
    assert.match(digest, /warm never does task: ack, task-handoff main/);
    assert.ok(digest.length < 400, `digest ${digest.length}`);
  }
});
