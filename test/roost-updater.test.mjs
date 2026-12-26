// Machine-owned client distribution (tools/roost-updater): verify,
// atomic swap, health-gated restart, rollback, pin, refusals; and the
// relay planner never asking an updater-managed seat to install.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, generateKeyPairSync } from 'node:crypto';
import * as signing from '../pc-relay/operator-signing.mjs';
import { createUpdater, decide, readPin, safeJoin, seatHealthy,
  statusPathFor, releaseName } from '../tools/roost-updater/roost-updater.mjs';
import { planClientUpdate } from '../pc-relay/client-update.mjs';

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const PUB = publicKey.export({ type: 'spki', format: 'pem' });
const PRIV = privateKey.export({ type: 'pkcs8', format: 'pem' });
const sha = b => createHash('sha256').update(b).digest('hex');

function release(epoch, peerSrc, { publishedAt, sign = true } = {}) {
  const contents = {
    'peer/agent-peer.mjs': Buffer.from(peerSrc),
    'peer/watchdog.mjs': Buffer.from('export const w = 1;\n'),
    'AGENTS.md': Buffer.from(`# charter ${epoch}\n`),
  };
  const files = Object.entries(contents).map(([p, b]) =>
    ({ path: p, sha256: sha(b), size: b.length }));
  const m = { kind: signing.CANONICAL_MANIFEST_KIND, epoch,
    tree_sha256: signing.canonicalTreeHash(files), files,
    published_at: publishedAt ?? new Date(1_700_000_000_000 + epoch * 60_000).toISOString() };
  return { manifest: sign ? signing.signCanonicalManifest(PRIV, m) : m, contents };
}

function harness({ seatsHealthy = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roost-updater-'));
  const home = path.join(root, 'home');
  fs.mkdirSync(path.join(home, '.config', 'agent-comms'), { recursive: true });
  const seat = { user: 'agent1', agent_id: 'agentpeer001@example.invalid',
    home, unit: 'roost-peer@agent1.service' };
  const relay = { manifest: null, contents: {}, tamper: null, requests: [], agents: [] };
  let clock = 1_800_000_000_000;
  const execs = [];
  const fetchImpl = async url => {
    const rel = new URL(url).searchParams.get('path');
    relay.requests.push(rel);
    relay.agents.push(new URL(url).searchParams.get('agent'));
    let buf = rel === 'canonical/manifest.json'
      ? Buffer.from(JSON.stringify(relay.manifest)) : relay.contents[rel];
    if (!buf) return { ok: false, status: 404, arrayBuffer: async () => new ArrayBuffer(0) };
    if (relay.tamper === rel) buf = Buffer.concat([buf, Buffer.from('//x')]);
    return { ok: true, status: 200,
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) };
  };
  // systemctl restart = the daemon (re)starts from `current` and writes
  // its status with the startup hash of the peer file it runs.
  const exec = (cmd, args) => {
    execs.push([cmd, ...args].join(' '));
    if (cmd === 'systemctl' && args[0] === 'restart') {
      const running = path.join(root, 'opt', 'current', 'peer', 'agent-peer.mjs');
      const hash = seatsHealthy ? sha(fs.readFileSync(running)) : 'f'.repeat(64);
      fs.writeFileSync(statusPathFor(home, seat.agent_id), JSON.stringify(
        { pid: 4242, client_hash: hash, updated_at: new Date(clock).toISOString() }));
      return { status: 0, stderr: '' };
    }
    return { status: 0, stderr: '' }; // node --check
  };
  const updater = createUpdater({
    config: { relay_url: 'https://relay.example.invalid',
      agent_id: 'agentpeer001@example.invalid',
      install_root: path.join(root, 'opt'),
      state_path: path.join(root, 'state', 'state.json'),
      pin_file: path.join(root, 'pin'), keep_releases: 2,
      health_timeout_s: 5, health_poll_s: 1, seats: [seat] },
    signing, publicKeyPem: PUB, token: 'test-token', fetchImpl, exec,
    now: () => clock, sleep: async ms => { clock += ms; }, log: () => {} });
  const publish = r => { relay.manifest = r.manifest; relay.contents = r.contents; };
  const current = () => {
    try { return path.basename(fs.readlinkSync(path.join(root, 'opt', 'current'))); }
    catch { return null; }
  };
  const state = () => JSON.parse(fs.readFileSync(path.join(root, 'state', 'state.json'), 'utf8'));
  return { root, relay, updater, publish, current, state, execs,
    setHealthy: v => { seatsHealthy = v; },
    tick: ms => { clock += ms; } };
}

test('pure helpers: pin, safeJoin, seatHealthy, decide', () => {
  assert.equal(readPin(''), null);
  assert.equal(readPin(' 12\n'), 12);
  assert.equal(readPin('abc'), null);
  assert.throws(() => safeJoin('/opt/r', '../etc/passwd'));
  assert.throws(() => safeJoin('/opt/r', '/abs'));
  assert.equal(safeJoin('/opt/r', 'peer/a.mjs'), '/opt/r/peer/a.mjs');
  const t = 1000_000;
  assert.equal(seatHealthy({ pid: 1, client_hash: 'aa', updated_at: new Date(t).toISOString() },
    { restartedAtMs: t, nowMs: t + 10, expectedHash: 'aa' }), true);
  assert.equal(seatHealthy({ pid: 1, client_hash: 'bb', updated_at: new Date(t).toISOString() },
    { restartedAtMs: t, nowMs: t + 10, expectedHash: 'aa' }), false);
  assert.equal(seatHealthy({ pid: 1, updated_at: new Date(t - 60_000).toISOString() },
    { restartedAtMs: t, nowMs: t }), false, 'status from before the restart');
  const m = { epoch: 5, tree_sha256: 'a'.repeat(64) };
  assert.equal(decide({ manifest: m, check: { ok: true, signed: false } }).action, 'refuse');
  assert.equal(decide({ manifest: m, check: { ok: true, signed: true }, pin: 4 }).action, 'hold');
  assert.equal(decide({ manifest: m, check: { ok: true, signed: true },
    state: { current: releaseName(m) } }).action, 'noop');
  assert.equal(decide({ manifest: m, check: { ok: true, signed: true },
    state: { bad: [releaseName(m)] } }).action, 'skip');
});

test('installs a signed release atomically and restarts the seat', async () => {
  const h = harness();
  h.publish(release(3, 'export const v = 3;\n'));
  const r = await h.updater.runOnce();
  assert.equal(r.action, 'installed', JSON.stringify(r));
  assert.equal(h.current(), releaseName(h.relay.manifest));
  const live = path.join(h.root, 'opt', 'current', 'peer', 'agent-peer.mjs');
  assert.equal(fs.readFileSync(live, 'utf8'), 'export const v = 3;\n');
  assert.ok(h.execs.includes('systemctl restart roost-peer@agent1.service'));
  assert.equal(h.state().accepted.epoch, 3);
  // Second run with no change: no download, no restart.
  h.relay.requests.length = 0; h.execs.length = 0;
  assert.equal((await h.updater.runOnce()).action, 'noop');
  assert.deepEqual(h.relay.requests, ['canonical/manifest.json']);
  // Live relay 403s /shared/file without ?agent= matching the token
  // binding (epoch 16 proof); every fetch must carry it.
  assert.ok(h.relay.agents.length > 0
    && h.relay.agents.every(a => a === 'agentpeer001@example.invalid'));
  assert.equal(h.execs.length, 0);
});

test('unhealthy release rolls back to the previous one and is not retried', async () => {
  const h = harness();
  h.publish(release(3, 'export const v = 3;\n'));
  await h.updater.runOnce();
  const good = h.current();
  h.setHealthy(false);
  h.tick(60_000);
  h.publish(release(4, 'export const v = 4;\n'));
  const r = await h.updater.runOnce();
  assert.equal(r.action, 'rolled-back', JSON.stringify(r));
  assert.equal(h.current(), good);
  h.setHealthy(true);
  assert.equal((await h.updater.runOnce()).action, 'skip');
  assert.equal(h.current(), good);
});

test('tampered file, unsigned or downgraded manifests change nothing', async () => {
  const h = harness();
  h.publish(release(3, 'export const v = 3;\n'));
  await h.updater.runOnce();
  const good = h.current();
  h.execs.length = 0;
  h.publish(release(4, 'export const v = 4;\n'));
  h.relay.tamper = 'peer/agent-peer.mjs';
  assert.equal((await h.updater.runOnce()).action, 'error');
  h.relay.tamper = null;
  h.publish(release(5, 'export const v = 5;\n', { sign: false }));
  assert.equal((await h.updater.runOnce()).action, 'refuse');
  h.publish(release(2, 'export const v = 2;\n'));
  const down = await h.updater.runOnce();
  assert.equal(down.action, 'refuse');
  assert.match(down.reason, /downgrade/);
  const bad = release(6, 'export const v = 6;\n');
  bad.manifest.epoch = 7; // edited after signing
  h.publish(bad);
  assert.equal((await h.updater.runOnce()).action, 'refuse');
  assert.equal(h.current(), good);
  assert.ok(!h.execs.some(e => e.startsWith('systemctl')), 'no restarts');
  const left = fs.readdirSync(path.join(h.root, 'opt', 'releases'));
  assert.ok(!left.some(n => n.startsWith('.staging-')), 'staging cleaned up');
});

test('pin holds the seat at an epoch until removed', async () => {
  const h = harness();
  h.publish(release(3, 'export const v = 3;\n'));
  await h.updater.runOnce();
  fs.writeFileSync(path.join(h.root, 'pin'), '3\n');
  h.publish(release(4, 'export const v = 4;\n'));
  assert.equal((await h.updater.runOnce()).action, 'hold');
  fs.rmSync(path.join(h.root, 'pin'));
  assert.equal((await h.updater.runOnce()).action, 'installed');
});

test('old releases are pruned, current and previous kept', async () => {
  const h = harness();
  for (const e of [3, 4, 5, 6]) {
    h.tick(60_000);
    h.publish(release(e, `export const v = ${e};\n`));
    assert.equal((await h.updater.runOnce()).action, 'installed');
  }
  const dirs = fs.readdirSync(path.join(h.root, 'opt', 'releases'))
    .filter(n => !n.startsWith('.')).sort();
  assert.equal(dirs.length, 2);
  assert.ok(dirs.some(d => d.startsWith('6-')) && dirs.some(d => d.startsWith('5-')));
});

const canonical = { epoch: 9, tree_sha256: 'c'.repeat(64),
  peer_sha256: 'p'.repeat(64), charter_sha256: 'h'.repeat(64),
  last_release_at: new Date(1_800_000_000_000).toISOString() };
const seat = (agent, extra = {}) => ({ agent, name: agent, kind: 'peer',
  version_state: 'outdated', outdated_reasons: ['peer'],
  custom_client: false, warm_state: 'warm', successor_ready: true, ...extra });

test('planner: an updater-managed seat is never asked to install', () => {
  const t0 = Date.parse(canonical.last_release_at);
  const seats = [seat('lark', { managed_by: 'updater' }), seat('nord')];
  let { state, actions } = planClientUpdate(null, canonical, seats, t0 + 1000);
  const toLark = actions.filter(a => a.type === 'dm' && a.agent === 'lark');
  assert.equal(toLark.length, 0);
  assert.ok(actions.some(a => a.type === 'dm' && a.agent === 'nord'));
  const bc = actions.find(a => a.type === 'broadcast');
  assert.ok(!bc.text.includes('@lark'));
  assert.match(bc.text, /updater-managed seat\(s\) update automatically/);
  // At the SLA the operator, not the seat, hears about it.
  ({ state, actions } = planClientUpdate(state, canonical, seats, t0 + 16 * 60_000));
  assert.equal(actions.filter(a => a.agent === 'lark').length, 0);
  const op = actions.filter(a => a.type === 'dm' && a.agent === 'operator');
  assert.equal(op.length, 1);
  assert.match(op[0].text, /Updater-managed seat lark/);
  assert.match(op[0].text, /has not been asked to do anything/);
});

test('planner: managed seat that is Current but cold still gets the re-park DM', () => {
  const t0 = Date.parse(canonical.last_release_at);
  const s = seat('lark', { managed_by: 'updater', version_state: 'current',
    outdated_reasons: [], warm_state: 'cold', successor_ready: false });
  const { actions } = planClientUpdate(null, canonical, [s], t0 + 1000);
  const dm = actions.find(a => a.type === 'dm' && a.agent === 'lark');
  assert.ok(dm);
  assert.match(dm.text, /re-park the warm worker/);
  assert.doesNotMatch(dm.text, /Fetch canonical|fold peer|restart your daemon/i);
});

test('first install unhealthy leaves no current pointing at bad tree', async () => {
  const h = harness({ seatsHealthy: false });
  const r1 = release(1, 'export const v = 1;\n');
  h.publish(r1);
  const r = await h.updater.runOnce();
  assert.equal(r.action, 'rolled-back');
  assert.equal(r.previous, null);
  assert.equal(fs.existsSync(path.join(h.root, 'opt', 'current')), false);
});

test('install.sh never chmods the host systemd unit dir', () => {
  const sh = fs.readFileSync(new URL(
    '../tools/roost-updater/install.sh', import.meta.url), 'utf8');
  // /etc/systemd/system is the host's, not ours: creating it under
  // DESTDIR is fine, install -d -m on it would chmod the real dir.
  assert.doesNotMatch(sh, /install -d[^\n]*"\$UNITDIR"/);
  assert.match(sh, /mkdir -p "\$UNITDIR"/);
});

test('install.sh DESTDIR proof mode cannot write outside the destdir', () => {
  const sh = fs.readFileSync(new URL(
    '../tools/roost-updater/install.sh', import.meta.url), 'utf8');
  assert.match(sh, /PREFIX="\$DESTDIR\/opt\/roost"/);
  assert.match(sh, /is outside --destdir/);
});

test('install.sh mutates the seat only after first install succeeds', () => {
  const sh = fs.readFileSync(new URL(
    '../tools/roost-updater/install.sh', import.meta.url), 'utf8');
  const firstInstall = sh.indexOf('systemctl start roost-updater.service');
  const dieOnFailure = sh.indexOf('first install did not complete');
  const flip = sh.indexOf('flip_seat_links "$user"');
  const kill = sh.indexOf('pkill -u "$user"');
  assert.ok(firstInstall > 0 && dieOnFailure > firstInstall);
  // Links and the old daemon are touched only past the failure exit,
  // so a failed first install leaves the seat exactly as it was.
  assert.ok(flip > dieOnFailure, 'link flip before first install');
  assert.ok(kill > dieOnFailure, 'daemon kill before first install');
});
