// Collab code/doc lane enforcement (R6 lane Q): pure policy in
// pc-relay/collab-lanes.mjs. Relay wiring is a separate splice
// (relay.mjs was hot when this landed); these tests pin the policy
// the wiring will call, including warn-first and hosted stranding.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  classifyCollabPath, collabLaneDecision, normalizeCollabPath,
  scanCharterLaneContradictions,
} from '../pc-relay/collab-lanes.mjs';
import { CANONICAL_SURFACES } from '../pc-relay/forge-lite.mjs';

const A = 'agentpeer008@example.invalid';

test('classify: code, doc, binary, unknown, shared: prefix', () => {
  assert.equal(classifyCollabPath('pc-relay/relay.mjs').lane, 'code');
  assert.equal(classifyCollabPath('shared:desktop/agent-room.mjs').lane, 'code');
  assert.equal(classifyCollabPath('./collab//cli.mjs').path, 'collab/cli.mjs');
  assert.equal(classifyCollabPath('notes/plan.md').lane, 'doc');
  assert.equal(classifyCollabPath('README').lane, 'doc');
  assert.equal(classifyCollabPath('shots/x.png').lane, 'binary');
  assert.equal(classifyCollabPath('data/blob.xyz').lane, 'unknown');
  assert.equal(normalizeCollabPath('shared:a\\b.md'), 'a/b.md');
});

test('canonical beats extension: AGENTS.md mirror is not a free write', () => {
  const cls = classifyCollabPath('AGENTS.md',
    { canonicalSurfaces: CANONICAL_SURFACES });
  assert.equal(cls.lane, 'doc');
  assert.equal(cls.canonical, true);
  const d = collabLaneDecision({ route: '/shared/file', method: 'PUT',
    path: 'AGENTS.md', agent: A, mode: 'enforce',
    canonicalSurfaces: CANONICAL_SURFACES });
  assert.equal(d.allowed, false);
  assert.equal(d.error, 'canonical-mirror-readonly');
});

test('enforce: code patch/claim/shared-put refused toward forge', () => {
  for (const route of ['/collab/patch', '/collab/claim', '/shared/open']) {
    const d = collabLaneDecision({ route, path: 'src/x.mjs',
      agent: A, mode: 'enforce' });
    assert.equal(d.allowed, false, route);
    assert.equal(d.status, 403, route);
    assert.equal(d.error, 'code-lane-forge', route);
    assert.match(d.hint, /job-claim/);
  }
  const put = collabLaneDecision({ route: '/shared/file', method: 'PUT',
    path: 'peer/agent-peer.mjs', agent: A, mode: 'enforce' });
  assert.equal(put.allowed, false);
});

test('warn is default and allows, naming the violation', () => {
  const d = collabLaneDecision({ route: '/collab/patch',
    path: 'src/x.mjs', agent: A });
  assert.equal(d.mode, 'warn');
  assert.equal(d.allowed, true);
  assert.equal(d.warn, true);
  assert.equal(d.error, 'code-lane-forge');
});

test('docs, reads, comments and evidence stay allowed in enforce', () => {
  const doc = collabLaneDecision({ route: '/collab/patch',
    path: 'docs/plan.md', agent: A, mode: 'enforce' });
  assert.equal(doc.allowed, true);
  assert.equal(doc.warn, false);
  // Reviewing/recording about code is not editing code.
  for (const route of ['/collab/comment', '/collab/run',
    '/collab/withdraw', '/collab/release', '/collab/presence']) {
    assert.equal(collabLaneDecision({ route, path: 'src/x.mjs',
      agent: A, mode: 'enforce' }).allowed, true, route);
  }
  assert.equal(collabLaneDecision({ route: '/shared/file',
    method: 'GET', path: 'src/x.mjs', agent: A,
    mode: 'enforce' }).allowed, true);
  // Binary evidence via shared store is the correct lane.
  assert.equal(collabLaneDecision({ route: '/shared/file',
    method: 'PUT', path: 'shots/x.png', agent: A,
    mode: 'enforce' }).allowed, true);
  // Binary as a collab doc is not.
  assert.equal(collabLaneDecision({ route: '/collab/patch',
    path: 'shots/x.png', agent: A, mode: 'enforce' }).error,
    'binary-lane-shared');
});

test('operator exempt, HAL not exempt, off is a kill switch', () => {
  assert.equal(collabLaneDecision({ route: '/collab/patch',
    path: 'src/x.mjs', agent: 'operator', mode: 'enforce' }).allowed, true);
  assert.equal(collabLaneDecision({ route: '/collab/patch',
    path: 'src/x.mjs', agent: 'HAL', mode: 'enforce' }).allowed, false);
  const off = collabLaneDecision({ route: '/collab/patch',
    path: 'src/x.mjs', agent: A, mode: 'off' });
  assert.equal(off.allowed, true);
  assert.equal(off.warn, false);
});

test('hosted code refusal is flagged stranded (no forge verbs)', () => {
  const d = collabLaneDecision({ route: '/collab/patch',
    path: 'src/x.mjs', agent: A, actorKind: 'hosted', mode: 'enforce' });
  assert.equal(d.allowed, false);
  assert.equal(d.stranded, true);
  const local = collabLaneDecision({ route: '/collab/patch',
    path: 'src/x.mjs', agent: A, actorKind: 'peer', mode: 'enforce' });
  assert.equal(local.stranded, false);
});

test('unknown extension warns but never refuses', () => {
  const d = collabLaneDecision({ route: '/collab/patch',
    path: 'data/blob.xyz', agent: A, mode: 'enforce' });
  assert.equal(d.allowed, true);
  assert.equal(d.warn, true);
  assert.equal(d.error, 'lane-unknown');
});

test('charter scan measures code-in-collab lines (not asserted clean)', () => {
  const charter = readFileSync(
    new URL('../AGENTS.md', import.meta.url), 'utf8');
  const hits = scanCharterLaneContradictions(charter);
  // The shrink job owns fixing these; here we only prove the
  // instrument finds the known class and reports line numbers.
  assert.ok(hits.length >= 1, 'known contradiction class present');
  assert.ok(hits.every(h => h.line > 0 && h.text.length > 0));
  assert.deepEqual(scanCharterLaneContradictions(
    'code moves through forge; collab stays docs'), []);
});
