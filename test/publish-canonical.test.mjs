import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SURFACES, MANIFEST_PATH, FREEZE_PATH, FOLD_LEDGER_PATH,
  treeHash, versionOf, driftOf, manifestDriftOf, regressionOf,
  charterTwinOf, classifyChange, changedVsManifest, freezeState,
  planRelease, foldSla, isDaemonAffecting }
  from '../tools/publish-canonical.mjs';

test('surfaces mirror repo paths, no secrets/scripts', () => {
  for (const [repo, shared] of SURFACES) {
    assert.equal(repo, shared);
    assert.ok(!/\.(pem|key|sh)$/.test(repo), repo);
    assert.ok(!repo.includes('token'), repo);
  }
  const paths = SURFACES.map(([, s]) => s);
  for (const p of ['AGENTS.md', 'peer/agent-peer.mjs', 'peer/AGENTS.md',
    'desktop/agent-room.mjs', 'pc-relay/relay.mjs', 'collab/cli.mjs'])
    assert.ok(paths.includes(p), p);
  assert.equal(MANIFEST_PATH, 'canonical/manifest.json');
});

test('tree hash is order-independent and content-sensitive', () => {
  const a = [{ path: 'b', sha256: '11', size: 2 }, { path: 'a', sha256: '22', size: 1 }];
  assert.equal(treeHash(a), treeHash([...a].reverse()));
  assert.notEqual(treeHash(a), treeHash([{ ...a[0], sha256: '33' }, a[1]]));
});

test('version extraction', () => {
  assert.equal(versionOf("const RELAY_VERSION = '2026-12-25-roost-69';", 'RELAY_VERSION'),
    '2026-12-25-roost-69');
  assert.equal(versionOf('nothing', 'UI_VERSION'), null);
});

test('drift: missing and stale count, current does not', () => {
  const local = [{ path: 'a', sha256: '1' }, { path: 'b', sha256: '2' },
    { path: 'c', sha256: '3' }];
  const shared = new Map([['a', '1'], ['b', 'old']]);
  assert.deepEqual(driftOf(local, shared).map(d => d.path), ['b', 'c']);
  assert.equal(driftOf(local, shared)[1].shared, null);
});

// 2026-12-25 charter flip: canonical published f9419aa6 from one tree,
// then a stale a67c8c9a tree republished over it. One hash must win.
const MANIFEST = { published_at: '2026-12-25T22:11:00.000Z',
  files: [{ path: 'AGENTS.md', sha256: 'f941' },
    { path: 'peer/AGENTS.md', sha256: 'f941' },
    { path: 'desktop/agent-room.mjs', sha256: 'desk1' }] };
const T0 = Date.parse('2026-12-25T22:01:00.000Z'); // before manifest
const T1 = Date.parse('2026-12-25T22:20:00.000Z'); // after manifest

test('regression: stale local charter cannot overwrite newer canonical', () => {
  const local = [{ path: 'AGENTS.md', sha256: 'a67', mtimeMs: T0 }];
  const shared = new Map([['AGENTS.md', 'f941']]);
  const r = regressionOf(local, shared, MANIFEST);
  assert.equal(r.length, 1);
  assert.equal(r[0].reason, 'stale-base');
  assert.equal(r[0].manifest, 'f941');
});

test('regression: fresh edit or deliberate revert after manifest passes', () => {
  const local = [{ path: 'AGENTS.md', sha256: 'a67', mtimeMs: T1 }];
  assert.deepEqual(regressionOf(local, new Map([['AGENTS.md', 'f941']]), MANIFEST), []);
});

test('regression: current copy and manifest-refresh-only pass', () => {
  const local = [{ path: 'AGENTS.md', sha256: 'f941', mtimeMs: T0 }];
  assert.deepEqual(regressionOf(local, new Map([['AGENTS.md', 'f941']]), MANIFEST), []);
  // local == shared but manifest stale: publishing only refreshes manifest
  const local2 = [{ path: 'AGENTS.md', sha256: 'a67', mtimeMs: T0 }];
  assert.deepEqual(regressionOf(local2, new Map([['AGENTS.md', 'a67']]), MANIFEST), []);
});

test('regression: shared moved by boot self-publish, stale local refused', () => {
  const local = [{ path: 'desktop/agent-room.mjs', sha256: 'desk1', mtimeMs: T0 }];
  const shared = new Map([['desktop/agent-room.mjs', 'desk2']]);
  const r = regressionOf(local, shared, MANIFEST);
  assert.equal(r.length, 1);
  assert.equal(r[0].reason, 'shared-moved');
});

test('regression: no manifest yet, first publish allowed', () => {
  const local = [{ path: 'AGENTS.md', sha256: 'a67', mtimeMs: T0 }];
  assert.deepEqual(regressionOf(local, new Map(), null), []);
});

test('manifest drift: manifest disagreeing with shared is drift', () => {
  const shared = new Map([['AGENTS.md', 'a67'], ['peer/AGENTS.md', 'f941'],
    ['desktop/agent-room.mjs', 'desk1']]);
  assert.deepEqual(manifestDriftOf(shared, MANIFEST).map(d => d.path), ['AGENTS.md']);
  assert.deepEqual(manifestDriftOf(shared, null), []);
});

test('charter twin: both copies one hash or flagged', () => {
  assert.equal(charterTwinOf([{ path: 'AGENTS.md', sha256: 'x' },
    { path: 'peer/AGENTS.md', sha256: 'x' }]), null);
  assert.deepEqual(charterTwinOf([{ path: 'AGENTS.md', sha256: 'a67' },
    { path: 'peer/AGENTS.md', sha256: 'f941' }]),
    { 'AGENTS.md': 'a67', 'peer/AGENTS.md': 'f941' });
});

// --- canonical churn root fix (war-room refold 2, 2026-12-25):
// canonical moved 23:47Z, 23:52Z, 23:58Z charter-only; fleet never
// Current, final 1/8 purely on the charter move.
const PREV = { epoch: 7, published_at: '2026-12-25T23:52:35.000Z',
  last_release_at: '2026-12-25T23:52:35.000Z',
  charter_sha256: 'fa1ca918', charter_pending_sha256: null,
  files: [{ path: 'AGENTS.md', sha256: 'fa1ca918' },
    { path: 'peer/AGENTS.md', sha256: 'fa1ca918' },
    { path: 'peer/agent-peer.mjs', sha256: 'ebbde4b7' }] };
const T_2358 = Date.parse('2026-12-25T23:58:40.000Z');
const T_AFTER = Date.parse('2026-12-26T00:20:00.000Z');

test('classify: charter/docs/tools inert, daemon surfaces release', () => {
  assert.equal(isDaemonAffecting('AGENTS.md'), false);
  assert.equal(isDaemonAffecting('docs/FILE-SHARING.md'), false);
  assert.equal(isDaemonAffecting('tools/publish-canonical.mjs'), false);
  assert.equal(isDaemonAffecting('peer/README.md'), false);
  for (const p of ['peer/agent-peer.mjs', 'hal-listener.mjs',
    'pc-relay/relay.mjs', 'desktop/agent-room.mjs',
    'src/social-ping-guard.mjs', 'collab/cli.mjs',
    'android/assets/index.html'])
    assert.equal(isDaemonAffecting(p), true, p);
  assert.equal(classifyChange(['AGENTS.md', 'peer/AGENTS.md'])
    .charter_only, true);
  assert.equal(FREEZE_PATH, 'canonical/proof-freeze.json');
  assert.equal(FOLD_LEDGER_PATH, 'canonical/fold-ledger.json');
});

test('coalesce: 23:58 charter-only publish inside window defers', () => {
  const plan = planRelease({ changedPaths: ['AGENTS.md', 'peer/AGENTS.md'],
    prevManifest: PREV, localCharter: '0414699b', nowMs: T_2358 });
  assert.equal(plan.action, 'defer-coalesce');
  assert.equal(plan.epoch, 7);
  assert.ok(plan.retry_after_ms > 0);
  assert.equal(plan.window_opens_at, '2026-12-26T00:07:35.000Z');
});

test('coalesce: second daemon publish inside window also batches', () => {
  const plan = planRelease({ changedPaths: ['peer/agent-peer.mjs'],
    prevManifest: PREV, localCharter: 'fa1ca918', nowMs: T_2358 });
  assert.equal(plan.action, 'defer-coalesce');
  const urgent = planRelease({ changedPaths: ['peer/agent-peer.mjs'],
    prevManifest: PREV, localCharter: 'fa1ca918', nowMs: T_2358,
    urgent: true });
  assert.equal(urgent.action, 'publish');
  assert.equal(urgent.kind, 'release');
  assert.equal(urgent.epoch, 8);
});

test('charter-only after window lands pending, epoch+effective held', () => {
  const plan = planRelease({ changedPaths: ['AGENTS.md', 'peer/AGENTS.md'],
    prevManifest: PREV, localCharter: '0414699b', nowMs: T_AFTER });
  assert.equal(plan.action, 'publish');
  assert.equal(plan.kind, 'charter-pending');
  assert.equal(plan.epoch, 7);
  assert.equal(plan.charter_sha256, 'fa1ca918'); // People target held
  assert.equal(plan.charter_pending_sha256, '0414699b');
  assert.equal(plan.promote_charter, false);
});

test('daemon publish promotes pending charter and bumps epoch once', () => {
  const prev = { ...PREV, charter_pending_sha256: '0414699b' };
  const plan = planRelease({ changedPaths: ['peer/agent-peer.mjs'],
    prevManifest: prev, localCharter: '0414699b', nowMs: T_AFTER });
  assert.equal(plan.kind, 'release');
  assert.equal(plan.epoch, 8);
  assert.equal(plan.charter_sha256, '0414699b');
  assert.equal(plan.charter_pending_sha256, null);
  assert.equal(plan.promote_charter, true);
});

test('--release closes batch after window; inside window it defers', () => {
  // Ten outdated 2026-12-26: epochs closed with --release faster
  // than the 15m fold SLA, so a seat always read Outdated.
  // --release marks a deliberate batch close; only --urgent
  // bypasses the coalesce window.
  const inside = planRelease({ changedPaths: ['AGENTS.md', 'peer/AGENTS.md'],
    prevManifest: PREV, localCharter: '0414699b', nowMs: T_2358,
    release: true });
  assert.equal(inside.action, 'defer-coalesce');
  const plan = planRelease({ changedPaths: ['AGENTS.md', 'peer/AGENTS.md'],
    prevManifest: PREV, localCharter: '0414699b', nowMs: T_AFTER,
    release: true });
  assert.equal(plan.action, 'publish');
  assert.equal(plan.epoch, 8);
  assert.equal(plan.charter_sha256, '0414699b');
  assert.equal(plan.charter_pending_sha256, null);
});

test('inert-only lands inside window, epoch held; noop stays noop', () => {
  const plan = planRelease({ changedPaths: ['docs/FILE-SHARING.md'],
    prevManifest: PREV, localCharter: 'fa1ca918', nowMs: T_2358 });
  assert.equal(plan.action, 'publish');
  assert.equal(plan.kind, 'inert');
  assert.equal(plan.epoch, 7);
  const noop = planRelease({ changedPaths: [], prevManifest: PREV,
    localCharter: 'fa1ca918', nowMs: T_2358 });
  assert.equal(noop.action, 'noop');
  assert.equal(noop.epoch, 7);
});

test('proof freeze refuses publish unless urgent; expiry frees', () => {
  const freeze = { kind: 'roost-proof-freeze/1',
    frozen_at: '2026-12-25T23:55:00.000Z',
    until: '2026-12-26T00:25:00.000Z', by: 'HAL', reason: 'census' };
  assert.equal(freezeState(freeze, T_2358).active, true);
  assert.equal(freezeState(freeze, T_AFTER + 3600_000).active, false);
  const refused = planRelease({ changedPaths: ['peer/agent-peer.mjs'],
    prevManifest: PREV, localCharter: 'fa1ca918', nowMs: T_AFTER,
    freeze });
  assert.equal(refused.action, 'refuse-freeze');
  const urgent = planRelease({ changedPaths: ['peer/agent-peer.mjs'],
    prevManifest: PREV, localCharter: 'fa1ca918', nowMs: T_AFTER,
    freeze, urgent: true });
  assert.equal(urgent.action, 'publish');
  // --release does NOT bypass a proof freeze; only --urgent does.
  const rel = planRelease({ changedPaths: ['AGENTS.md'],
    prevManifest: PREV, localCharter: '0414699b', nowMs: T_AFTER,
    freeze, release: true });
  assert.equal(rel.action, 'refuse-freeze');
});

test('legacy manifest (no epoch) starts epoch 1, release bumps to 2', () => {
  const legacy = { published_at: '2026-12-25T23:58:40.000Z',
    charter_sha256: '0414699b', files: [] };
  const plan = planRelease({ changedPaths: ['AGENTS.md'],
    prevManifest: legacy, localCharter: 'newcharter', nowMs: T_AFTER });
  assert.equal(plan.epoch, 1);
  assert.equal(plan.charter_pending_sha256, 'newcharter');
  const first = planRelease({ changedPaths: ['AGENTS.md'],
    prevManifest: null, localCharter: 'abc', nowMs: T_AFTER });
  assert.equal(first.epoch, 1);
  assert.equal(first.charter_sha256, 'abc');
});

test('changedVsManifest: boot self-published daemon is unpublished', () => {
  const local = [{ path: 'AGENTS.md', sha256: 'fa1ca918' },
    { path: 'peer/agent-peer.mjs', sha256: 'newpeer' }];
  assert.deepEqual(changedVsManifest(local, PREV),
    ['peer/agent-peer.mjs']);
  assert.deepEqual(changedVsManifest(local, null),
    ['AGENTS.md', 'peer/agent-peer.mjs']);
});

test('fold SLA: charter-pending never breaches, daemon past SLA does', () => {
  const manifest = { ...PREV, charter_pending_sha256: '0414699b' };
  const live = {
    HAL: { version_state: 'current', outdated_reasons: [] },
    'agentpeer007@example.invalid': { version_state: 'outdated',
      outdated_reasons: ['peer', 'charter'] },
    'agentpeer008@example.invalid': { version_state: 'outdated',
      outdated_reasons: ['charter'] },
    'agentpeer009@example.invalid': { version_state: 'unreported',
      outdated_reasons: [] },
  };
  const within = foldSla({ manifest, live, nowMs: T_2358 });
  assert.equal(within.summary.current, 1);
  assert.equal(within.summary.within_sla, 1);
  assert.equal(within.summary.charter_pending, 1);
  assert.equal(within.summary.breach, 0);
  const past = foldSla({ manifest, live,
    nowMs: T_2358 + 20 * 60_000 });
  assert.equal(past.epoch, 7);
  assert.equal(past.summary.breach, 1); // Bond peer reason only
  assert.equal(past.summary.charter_pending, 1); // Nord never breaches
  assert.ok(past.summary.unreported_past_sla >= 1);
  assert.equal(past.rows.find(r =>
    r.seat === 'agentpeer008@example.invalid').sla_state, 'charter-pending');
});

test('numArg: absent flag is the default, never zero', async () => {
  const { numArg } = await import('../tools/publish-canonical.mjs');
  assert.equal(numArg([], '--sla-minutes', 15), 15);
  assert.equal(numArg(['--sla-minutes', '5'], '--sla-minutes', 15), 5);
  assert.equal(numArg(['--sla-minutes', 'x'], '--sla-minutes', 15), 15);
  assert.equal(numArg(['--coalesce-minutes', '0'],
    '--coalesce-minutes', 15), 0);
});
