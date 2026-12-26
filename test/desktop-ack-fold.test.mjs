// Desktop ack fold (roost-44, worker gate 2026-12-24): Operator's
// desktop was the last legacy drainer -- backlog poll and WS connect
// deleted his queue on read. Now both read ack=1 (deletes nothing)
// and POST /backlog/ack per-id only after ingest durably saved.
// Ack failure = redelivery, seen-set dedupe absorbs the replay.
// Pure helpers extracted from the single-file client (importing it
// starts the server), same pattern as desktop-poll-budget.test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { desktopVersion } from './helpers/hygiene.mjs';

const desktop = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

function extract(startMarker, endMarker, names) {
  const start = desktop.indexOf(startMarker);
  const end = desktop.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, startMarker);
  return new Function(`${desktop.slice(start, end)}\nreturn { ${names} };`)();
}
const { desktopBacklogPath, backlogAckIds, ackIngestedBacklog } = extract(
  '// --- desktop ack', '// --- end desktop ack ---',
  'desktopBacklogPath, backlogAckIds, ackIngestedBacklog');
const { relayWsUrl } = extract(
  '// --- desktop websocket', '// --- end desktop websocket ---',
  'relayWsUrl');

test('syntax clean, build stamp at roost-75', () => {
  execFileSync(process.execPath,
    ['--check', new URL('../desktop/agent-room.mjs', import.meta.url).pathname]);
  assert.ok(desktop.includes(`UI_VERSION = '${desktopVersion()}'`));
});

test('backlog poll path is ack=1 (non-destructive), agent encoded', () => {
  assert.equal(desktopBacklogPath('operator'), '/backlog?agent=operator&ack=1');
  assert.equal(desktopBacklogPath('a b@c'), '/backlog?agent=a%20b%40c&ack=1');
});

test('WS url carries ack=1 (non-destructive backlog push)', () => {
  assert.equal(relayWsUrl('http://127.0.0.1:8766', 'operator', ''),
    'ws://127.0.0.1:8766/ws?agent=operator&ack=1');
  const u = new URL(relayWsUrl('https://pc.example.ts.net/', 'operator', 's e c'));
  assert.equal(u.searchParams.get('ack'), '1');
  assert.equal(u.searchParams.get('agent'), 'operator');
});

test('ack ids: exact returned msg_ids, deduped, junk filtered', () => {
  assert.deepEqual(backlogAckIds([
    { msg_id: 'a' }, { msg_id: 'b' }, { msg_id: 'a' },
    { msg_id: '' }, { msg_id: 42 }, {}, null, { msg_id: 'c' },
  ]), ['a', 'b', 'c']);
  assert.deepEqual(backlogAckIds([]), []);
  assert.deepEqual(backlogAckIds(null), []);
});

test('ack posts exact ids to /backlog/ack, save strictly before POST', async () => {
  const order = [], calls = [];
  const ok = await ackIngestedBacklog(
    [{ msg_id: 'm1' }, { msg_id: 'm2' }, { msg_id: 'm1' }],
    { agent: 'operator',
      saveFn: () => order.push('save'),
      fetchFn: async (path, opts) => {
        order.push('fetch'); calls.push([path, opts]);
        return { ok: true };
      } });
  assert.equal(ok, true);
  assert.deepEqual(order, ['save', 'fetch']); // durable before delete
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], '/backlog/ack');
  assert.equal(calls[0][1].method, 'POST');
  assert.equal(calls[0][1].headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(calls[0][1].body),
    { agent: 'operator', ids: ['m1', 'm2'] });
});

test('clean state skips redundant save; dirty state flushes first', async () => {
  let saves = 0, fetches = 0;
  const deps = dirty => ({ agent: 'operator', isDirty: () => dirty,
    saveFn: () => { saves += 1; },
    fetchFn: async () => { fetches += 1; return { ok: true }; } });
  // Ingest already saved fresh messages: no second full-state write.
  assert.equal(await ackIngestedBacklog([{ msg_id: 'x' }], deps(false)), true);
  assert.deepEqual([saves, fetches], [0, 1]);
  // Ingest save threw / batch partially pushed: flush before ack.
  assert.equal(await ackIngestedBacklog([{ msg_id: 'x' }], deps(true)), true);
  assert.deepEqual([saves, fetches], [1, 2]);
});

test('ack failure is non-fatal: throw, HTTP error, save failure', async () => {
  const msgs = [{ msg_id: 'm1' }];
  // Network throw: resolves false, caller continues; redelivery.
  assert.equal(await ackIngestedBacklog(msgs, { agent: 'operator',
    saveFn: () => {}, fetchFn: async () => { throw new Error('down'); } }),
    false);
  // HTTP error status: false, no throw.
  assert.equal(await ackIngestedBacklog(msgs, { agent: 'operator',
    saveFn: () => {}, fetchFn: async () => ({ ok: false, status: 500 }) }),
    false);
  // Save failure: must NOT ack ahead of durability -- fetch untouched.
  let fetched = false;
  assert.equal(await ackIngestedBacklog(msgs, { agent: 'operator',
    saveFn: () => { throw new Error('disk'); },
    fetchFn: async () => { fetched = true; return { ok: true }; } }),
    false);
  assert.equal(fetched, false);
});

test('failed ack redelivers: same exact ids ack cleanly next round', async () => {
  const msgs = [{ msg_id: 'm1' }, { msg_id: 'm2' }];
  const bodies = [];
  let attempt = 0;
  const fetchFn = async (path, opts) => {
    bodies.push(JSON.parse(opts.body));
    attempt += 1;
    if (attempt === 1) throw new Error('relay blip');
    return { ok: true };
  };
  const deps = { agent: 'operator', saveFn: () => {}, fetchFn };
  assert.equal(await ackIngestedBacklog(msgs, deps), false);
  assert.equal(await ackIngestedBacklog(msgs, deps), true);
  assert.deepEqual(bodies, [
    { agent: 'operator', ids: ['m1', 'm2'] },
    { agent: 'operator', ids: ['m1', 'm2'] },
  ]);
});

test('empty backlog: no save, no ack POST', async () => {
  let touched = 0;
  const deps = { agent: 'operator',
    saveFn: () => { touched += 1; },
    fetchFn: async () => { touched += 1; return { ok: true }; } };
  assert.equal(await ackIngestedBacklog([], deps), true);
  assert.equal(await ackIngestedBacklog([{ no_id: true }], deps), true);
  assert.equal(touched, 0);
});

test('wiring: poll ack=1 -> ingest (save inside) -> ack exact ids', () => {
  assert.match(desktop, /relayFetch\(desktopBacklogPath\(ME\)\)/);
  // No legacy destructive backlog read left anywhere in the client.
  assert.doesNotMatch(desktop, /\/backlog\?agent=\$\{encodeURIComponent\(ME\)\}`/);
  const ingestAt = desktop.indexOf(
    'const fresh = await enqueueIngest(backlogMessages, notify);');
  const ackAt = desktop.indexOf('await ackDesktopBacklog(backlogMessages);');
  assert.ok(ingestAt > 0 && ackAt > ingestAt, 'ack strictly after ingest');
  // Ingest still saves durably when fresh messages land, and marks
  // dirty on push so a failed save blocks the ack (flush-or-no-ack).
  assert.match(desktop, /fresh\.push\(m\); state\.messages\.push\(m\); stateDirty = true;/);
  assert.match(desktop, /if \(fresh\.length\) \{\n    pruneStateMessages\(\);\n    save\(\);/);
  // Async coalesced save (epoch 17): ack awaits save(), and a
  // save() during an in-flight write chains until the snapshot
  // including the caller's ingest has landed.
  assert.match(desktop, /if \(!isDirty \|\| isDirty\(\)\) await saveFn\?\.\(\);/);
  assert.match(desktop,
    /return saveInFlight\.then\(\(\) => stateDirty \? save\(\) : undefined\);/);
  // Seen-set dedupe absorbs redelivery after a failed ack.
  assert.match(desktop, /const candidates = \(messages \|\| \[\]\)\.filter\(m => m\?\.msg_id && !seen\.has\(m\.msg_id\)\);/);
  // roost-104 CPU root fix: all-seen batches do zero dedupe work and
  // shown keys are incremental, never rebuilt per batch.
  assert.match(desktop, /if \(!candidates\.length\) return \[\];/);
  assert.match(desktop, /let shownKeysCache = null;/);
  assert.doesNotMatch(desktop, /const shownKeys = new Map\(\);\n  for \(const m of dedupeForDisplay\(state\.messages\)\)\n    for \(const \{ key \} of dedupeKeys\(m\)\) shownKeys\.set/);
});

test('wiring: WS frames acked after ingest; activity never acked', () => {
  assert.match(desktop,
    /void enqueueIngest\(\[m\], true\)\n\s+\.then\(\(\) => ackDesktopBacklog\(\[m\]\)\)/);
  // dm_activity observer copies return before any ack path.
  const dmAt = desktop.indexOf("m?.kind === 'dm_activity'");
  const frameAckAt = desktop.indexOf('.then(() => ackDesktopBacklog([m]))');
  assert.ok(dmAt > 0 && frameAckAt > dmAt);
  assert.doesNotMatch(desktop, /ackDesktopBacklog\(\[m\.message\]\)/);
  // Activity fetch unchanged: merged via ingest, never acked (those
  // ids are not in Operator's backlog).
  assert.match(desktop, /relayFetch\(`\/activity\?agent=\$\{encodeURIComponent\(ME\)\}`\)/);
  assert.doesNotMatch(desktop, /ackDesktopBacklog\(ad\.messages\)/);
  // Ack wrapper binds ME + authenticated relayFetch + save/dirty.
  assert.match(desktop, /agent: ME, fetchFn: relayFetch, saveFn: save,/);
  assert.match(desktop, /isDirty: \(\) => stateDirty/);
});
