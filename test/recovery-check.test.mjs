// recovery-check: offline duplicate check before resending a pending HAL
// message after a relay outage. HAL sends do not echo into wake/inbox and
// outbox carries no text, so peer phrase hits are discussion only and
// failed/pending outbox attempts are UNCERTAIN, never proof either way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyze, parseJsonl, parseArgs, normalize, foldOutbox }
  from '../tools/recovery-check.mjs';

const f = records => ({ records, lines: records.length, malformed: 0 });
const wake = (over = {}) => ({ received_at: '2026-12-24T11:40:00.000Z',
  from: 'HAL', to: null, channel: 'chat', text: 'Ruling: at-most-once for now, loss-not-dup.',
  msg_id: 'm1', group_id: 'g1', ts: 1798112400000, ...over });
const inbox = (over = {}) => ({ received_at: '2026-12-24T11:40:01.000Z', v: 1,
  msg_id: 'm1', group_id: 'g1', from: 'HAL', to: null, channel: 'chat',
  payload: { text: 'Ruling: at-most-once for now, loss-not-dup.' },
  ts: 1798112400000, ...over });
const out = (over = {}) => ({ ts: '2026-12-24T11:38:00.099Z', msg_id: 'm1',
  group_id: 'g1', reply_to: null, channel: 'chat', to: null,
  status: 'pending', ...over });
const run = (files, opts = {}) => analyze({
  files: { wake: f([]), inbox: f([]), outbox: f([]), ...files },
  phrases: ['at-most-once', 'loss-not-dup'], since: '2026-12-24T11:35:00Z', ...opts });

test('normalize folds case and punctuation', () => {
  assert.equal(normalize('At-Most-Once,  FOR now!'), 'at most once for now');
});

test('parseJsonl tolerates malformed and partial lines', () => {
  const r = parseJsonl('{"a":1}\nnot json\n\n{"b":2}\n{"torn":');
  assert.equal(r.records.length, 2);
  assert.equal(r.malformed, 2);
  assert.equal(r.lines, 4);
});

test('HAL echo in wake+inbox is FOUND_SENT, copies deduped by msg_id', () => {
  const r = run({ wake: f([wake()]), inbox: f([inbox()]),
    outbox: f([out(), out({ status: 'failed', http_status: 500, attempts: 2 })]) });
  assert.equal(r.verdict, 'FOUND_SENT');
  assert.equal(r.exit_code, 2);
  assert.equal(r.hal_matches.length, 1);
  assert.equal(r.hal_matches[0].copies, 2);
  assert.deepEqual(r.hal_matches[0].sources.sort(), ['inbox', 'wake']);
  assert.equal(r.hal_matches[0].outbox[0].final_status, 'failed');
});

test('fanout copies (distinct msg_id, same group+text) collapse to one', () => {
  const r = run({ wake: f([wake(), wake({ msg_id: 'm2', channel: null, to: 'x' })]) });
  assert.equal(r.hal_matches.length, 1);
  assert.equal(r.hal_matches[0].copies, 2);
  assert.deepEqual(r.hal_matches[0].msg_ids, ['m1', 'm2']);
});

test('same text under reused group_id long afterwards stays distinct', () => {
  const r = run({ wake: f([wake(),
    wake({ msg_id: 'm2', received_at: '2026-12-25T11:40:00.000Z', ts: 1798198800000 })]) });
  assert.equal(r.hal_matches.length, 2);
});

test('peer phrase hit is discussion only; failed outbox makes UNCERTAIN', () => {
  const r = run({
    wake: f([wake({ from: 'agentpeer0011@example.invalid', msg_id: 'p1', group_id: 'gp' })]),
    outbox: f([out(), out({ status: 'failed', http_status: 500, attempts: 2 })]) });
  assert.equal(r.verdict, 'UNCERTAIN');
  assert.equal(r.exit_code, 3);
  assert.equal(r.hal_matches.length, 0);
  assert.equal(r.peer_matches.length, 1);
  assert.equal(r.uncertain_attempts.length, 1);
  assert.equal(r.uncertain_attempts[0].http_status, 500);
});

test('peer hit alone with clean outbox is NOT_FOUND (safe to deliver)', () => {
  const r = run({
    wake: f([wake({ from: 'agentpeer0011@example.invalid', msg_id: 'p1', group_id: 'gp' })]),
    outbox: f([out(), out({ status: 'sent', http_status: 200, attempts: 1 })]) });
  assert.equal(r.verdict, 'NOT_FOUND');
  assert.equal(r.exit_code, 0);
});

test('--since excludes uncertain attempts from before the outage', () => {
  const r = run({ outbox: f([out({ ts: '2026-12-24T10:00:00Z' }),
    out({ ts: '2026-12-24T10:00:01Z', status: 'failed', http_status: 500 })]) });
  assert.equal(r.verdict, 'NOT_FOUND');
  assert.equal(r.uncertain_attempts.length, 0);
});

test('pending-only attempt (no final row) is uncertain', () => {
  const r = run({ outbox: f([out()]) });
  assert.equal(r.verdict, 'UNCERTAIN');
  assert.equal(r.uncertain_attempts[0].final_status, 'pending');
});

test('supplied --id with outbox sent is FOUND_SENT without phrase hit', () => {
  const r = run({ outbox: f([out(), out({ status: 'sent', http_status: 200 })]) },
    { phrases: [], ids: ['g1'] });
  assert.equal(r.verdict, 'FOUND_SENT');
  assert.equal(r.id_attempts.length, 1);
});

test('all phrases must match by default; --any relaxes', () => {
  const files = { wake: f([wake({ text: 'at-most-once only' })]) };
  assert.equal(run(files).verdict, 'NOT_FOUND');
  assert.equal(run(files, { any: true }).verdict, 'FOUND_SENT');
});

test('foldOutbox keeps final status per msg_id', () => {
  const [a] = foldOutbox([out(), out({ status: 'failed', http_status: 500, attempts: 2 })]);
  assert.deepEqual(a.statuses, ['pending', 'failed']);
  assert.equal(a.final_status, 'failed');
});

test('empty phrase and bad --since are errors, not silent matches', () => {
  assert.throws(() => run({}, { phrases: ['---'] }), /empty --phrase/);
  assert.throws(() => run({}, { since: 'whenever' }), /bad --since/);
  assert.throws(() => parseArgs(['--nope']), /unknown argument/);
});

test('CLI: --help, exit codes, malformed lines, missing files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'recovery-check-'));
  const tool = fileURLToPath(new URL('../tools/recovery-check.mjs', import.meta.url));
  const cli = args => spawnSync(process.execPath, [tool, ...args], { encoding: 'utf8' });
  assert.match(cli(['--help']).stdout, /UNCERTAIN\s+3/);
  assert.equal(cli([]).status, 1);

  writeFileSync(join(dir, 'wake.jsonl'),
    JSON.stringify(wake({ from: 'agentpeer0011@example.invalid', msg_id: 'p1', group_id: 'gp' })) + '\n{"torn":');
  writeFileSync(join(dir, 'outbox.jsonl'),
    [out(), out({ status: 'failed', http_status: 500, attempts: 2 })]
      .map(o => JSON.stringify(o)).join('\n') + '\n');
  const r = cli(['--phrase', 'at-most-once', '--phrase', 'loss-not-dup',
    '--since', '2026-12-24T11:35:00Z', '--wake', join(dir, 'wake.jsonl'),
    '--inbox', join(dir, 'absent.jsonl'), '--outbox', join(dir, 'outbox.jsonl'), '--json']);
  assert.equal(r.status, 3);
  const j = JSON.parse(r.stdout);
  assert.equal(j.verdict, 'UNCERTAIN');
  assert.equal(j.files.wake.malformed, 1);
  assert.equal(j.files.inbox.missing, true);
  assert.equal(j.peer_matches.length, 1);
});
