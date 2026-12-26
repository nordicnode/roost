// Mechanical outdated-client enforcement (Operator 2026-12-25 16:38
// PST): epoch move must TELL everyone — broadcast + DM each behind
// seat, reminders, SLA breach escalation, close only on Current
// (or epoch-bound equivalence) + Warm successor-ready.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planClientUpdate, equivalenceValid, seatDone,
  EQUIVALENCE_CAPABILITIES } from '../pc-relay/client-update.mjs';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';

const H = c => c.repeat(64);
const T0 = Date.parse('2026-12-26T00:34:54.000Z');
const CANON = { epoch: 4, tree_sha256: H('1'), peer_sha256: H('a'),
  charter_sha256: H('b'), hal_sha256: H('c'),
  last_release_at: new Date(T0).toISOString(),
  published_at: new Date(T0).toISOString() };
const seat = (name, over = {}) => ({ agent: name.toLowerCase(),
  name, kind: 'peer', version_state: 'outdated',
  outdated_reasons: ['peer', 'daemon', 'charter'],
  equivalence: false, warm_state: 'warm', successor_ready: true,
  ...over });
const current = name => seat(name, { version_state: 'current',
  outdated_reasons: [] });

test('epoch move broadcasts everyone + DMs each behind seat only', () => {
  const seats = [current('Ten'), seat('Bond'), seat('Nine',
    { kind: 'local-self' })];
  const { state, actions } = planClientUpdate(null, CANON, seats, T0);
  const b = actions.filter(a => a.type === 'broadcast');
  assert.equal(b.length, 1);
  assert.match(b[0].text, /@everyone client epoch 4 moved/);
  assert.match(b[0].text, /@Bond/); assert.match(b[0].text, /@Nine/);
  assert.doesNotMatch(b[0].text, /2 seat\(s\) behind: @Ten/);
  const dms = actions.filter(a => a.type === 'dm');
  assert.deepEqual(dms.map(d => d.agent).sort(), ['bond', 'nine']);
  assert.match(dms.find(d => d.agent === 'bond').text,
    /fold peer aaaaaaaa \+ charter bbbbbbbb/);
  assert.match(dms.find(d => d.agent === 'bond').text,
    /restart your daemon/);
  assert.match(dms.find(d => d.agent === 'nine').text, /equivalence/);
  assert.equal(state.summary.done, 1);
  // Same epoch again: no rebroadcast, no repeat initial DM.
  const again = planClientUpdate(state, CANON, seats, T0 + 60_000);
  assert.equal(again.actions.filter(a => a.type === 'broadcast').length, 0);
  assert.equal(again.actions.filter(a => a.type === 'dm').length, 0);
});

test('reminders at 5/10m, breach escalation at 15m, repeat after', () => {
  let { state } = planClientUpdate(null, CANON, [seat('Bond')], T0);
  let r = planClientUpdate(state, CANON, [seat('Bond')], T0 + 5 * 60000);
  assert.deepEqual(r.actions.map(a => a.level), ['remind-1']);
  r = planClientUpdate(r.state, CANON, [seat('Bond')], T0 + 10 * 60000);
  assert.deepEqual(r.actions.map(a => a.level), ['remind-2']);
  r = planClientUpdate(r.state, CANON, [seat('Bond')], T0 + 15 * 60000);
  assert.ok(r.actions.some(a => a.type === 'dm' && a.level === 'breach-1'));
  assert.ok(r.actions.some(a => a.type === 'escalate-channel'));
  assert.ok(r.actions.some(a => a.type === 'dm' && a.agent === 'HAL'));
  assert.equal(r.state.seats.bond.status, 'breached');
  r = planClientUpdate(r.state, CANON, [seat('Bond')], T0 + 16 * 60000);
  assert.equal(r.actions.length, 0); // no spam inside repeat window
  r = planClientUpdate(r.state, CANON, [seat('Bond')], T0 + 30 * 60000);
  assert.ok(r.actions.some(a => a.level === 'breach-2'));
});

test('close requires Current + Warm successor; cold-current stays open', () => {
  const cold = current('Bond');
  cold.warm_state = 'cold'; cold.successor_ready = false;
  assert.equal(seatDone(cold), false);
  let { state, actions } = planClientUpdate(null, CANON, [cold], T0);
  assert.match(actions.find(a => a.type === 'dm').text, /re-park/);
  assert.equal(state.summary.open, 1);
  const done = planClientUpdate(state, CANON, [current('Bond')],
    T0 + 60000);
  assert.ok(done.actions.some(a => a.type === 'complete'));
  assert.equal(done.state.summary.done, 1);
  const again = planClientUpdate(done.state, CANON, [current('Bond')],
    T0 + 120000);
  assert.equal(again.actions.length, 0);
});

test('unreported seat is told; new epoch re-tells everyone behind', () => {
  const un = seat('Lark', { version_state: 'unreported',
    outdated_reasons: [], kind: 'local-self' });
  let { state, actions } = planClientUpdate(null, CANON, [un], T0);
  assert.equal(actions.filter(a => a.type === 'dm').length, 1);
  const next = { ...CANON, epoch: 5, tree_sha256: H('2'),
    last_release_at: new Date(T0 + 3600000).toISOString() };
  const r = planClientUpdate(state, next, [seat('Bond')],
    T0 + 3600000);
  assert.ok(r.actions.some(a => a.type === 'broadcast'
    && /epoch 5/.test(a.text)));
  assert.ok(r.actions.some(a => a.type === 'dm' && a.level === 'initial'));
});

test('equivalence: epoch-bound, charter current, all capabilities', () => {
  const info = { charter_hash: H('b'),
    equivalence: { epoch: 4, capabilities: EQUIVALENCE_CAPABILITIES } };
  assert.equal(equivalenceValid(info, CANON), true);
  assert.equal(equivalenceValid({ ...info,
    equivalence: { epoch: 3, capabilities: EQUIVALENCE_CAPABILITIES } },
    CANON), false);
  assert.equal(equivalenceValid({ ...info, charter_hash: H('9') },
    CANON), false);
  assert.equal(equivalenceValid({ ...info, equivalence: { epoch: 4,
    capabilities: ['warm-wait'] } }, CANON), false);
});

// Relay integration: manifest epoch present at boot -> scan tells
// fleet; equivalence heartbeat reads People Current.
const TOKEN = 'test-token-0123456789abcdef';
const NINE = 'agentpeer009@example.invalid';
const BOND = 'agentpeer007@example.invalid';
const tmpDirs = [];
after(() => { for (const d of tmpDirs)
  rmSync(d, { recursive: true, force: true }); });

test('relay scan broadcasts+DMs; equivalence reads Current+Warm', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'client-update-'));
  tmpDirs.push(dataDir);
  mkdirSync(join(dataDir, 'shared', 'canonical'), { recursive: true });
  writeFileSync(join(dataDir, 'shared', 'canonical', 'manifest.json'),
    JSON.stringify({ ...CANON, files: [],
      desktop_version: '2026-12-25-roost-95',
      android_version: '0.4.17', hosted_version: 'hosted-1',
      relay_version: '2026-12-25-roost-81',
      desktop_sha256: H('d'), hosted_sha256: H('e'),
      android_sha256: H('f') }));
  const cfg = { ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {} };
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, body) => {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${TOKEN}`,
        ...(body === undefined ? {}
          : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  try {
    // Nine own-client: equivalence attestation + charter + warm.
    const now = Date.now();
    await call('/heartbeat', { agent: NINE, client: 'local-self',
      client_info: { kind: 'local-self', client_hash: H('7'),
        charter_hash: H('b'), started_at: now - 60000,
        equivalence: { epoch: 4,
          capabilities: EQUIVALENCE_CAPABILITIES } },
      warm_info: { generation: 3, parked_since: now - 60000,
        bound_at: now + 3600000, successor_ready: true,
        successor_generation: 4, refreshed_at: now } });
    const p = (await call(`/presence?agent=${encodeURIComponent(NINE)}`)).json;
    assert.equal(p.version_state, 'current');
    assert.equal(p.outdated, false);
    assert.equal(p.client_info.equivalence_current, true);
    const scan = await call('/client-update/scan', {});
    assert.equal(scan.json.ok, true);
    assert.ok(scan.json.actions.some(a => a.type === 'broadcast'));
    assert.ok(scan.json.actions.some(a => a.type === 'dm'
      && a.agent === BOND));
    assert.ok(!scan.json.actions.some(a => a.type === 'dm'
      && a.agent === NINE));
    const view = await call('/client-update');
    assert.equal(view.json.epoch, 4);
    assert.equal(view.json.seats.Nine.status, 'done');
    const health = await (await fetch(base + '/health')).json();
    assert.equal(health.client_update.epoch, 4);
    // Second scan: no duplicate broadcast/initial DMs.
    const scan2 = await call('/client-update/scan', {});
    assert.equal(scan2.json.actions.filter(
      a => a.type === 'broadcast').length, 0);
  } finally { await relay.close(); }
});
