// Collab event history is immutable (HAL e2e 2026-12-25): sequenced
// events aliased live presence/proposal objects, so a presence
// event read back with the author's later patch range and a tray
// event read back as already superseded. collabEvent deep-clones.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';

const TOKEN = 'test-token-0123456789abcdef';
const tmpDirs = [];
after(() => { for (const d of tmpDirs) rmSync(d, { recursive: true, force: true }); });

test('collab events do not alias live presence/proposal state', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'collab-history-'));
  tmpDirs.push(dataDir);
  const relay = createRelay({ ...parseConfig([], { AGENT_COMMS_TOKEN: TOKEN }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {} });
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, body) => {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: `Bearer ${TOKEN}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  try {
    const doc = 'proof/history.md';
    await call('/collab/presence', { agent: 'HAL', status: 'editing',
      intent: 'history probe', path: doc, range: { start: 0, end: 10 } });
    const opened = (await call('/collab/open',
      { agent: 'HAL', path: doc, content: '# t\nstatus: draft\ntail: end\n' })).json;
    const claim = (await call('/collab/claim',
      { agent: 'HAL', path: doc, start: 0, end: 20, intent: 'probe' })).json;
    const patch = (await call('/collab/patch', { agent: 'HAL', path: doc,
      base_version: 0, base_hash: opened.hash,
      lease_id: claim.lease.id, epoch: claim.lease.epoch,
      ops: [{ start: 4, end: 17, text: 'status: patched-longer' }],
      intent: 'probe', idempotency_key: 'hist-1' })).json;
    assert.equal(patch.applied, true, JSON.stringify(patch));
    // Stale overlapping patch trays, then a superseding patch decides it.
    const tray = (await call('/collab/patch', { agent: 'HAL', path: doc,
      base_version: 0, base_hash: opened.hash,
      ops: [{ start: 4, end: 17, text: 'status: stale' }],
      intent: 'stale probe', idempotency_key: 'hist-2' })).json;
    assert.equal(tray.status, 'conflict', JSON.stringify(tray));
    const cur = (await call('/collab/open', { agent: 'HAL', path: doc })).json;
    const sup = (await call('/collab/patch', { agent: 'HAL', path: doc,
      base_version: cur.version, base_hash: cur.hash,
      supersedes: tray.proposal.id,
      lease_id: claim.lease.id, epoch: claim.lease.epoch,
      ops: [{ start: cur.content.indexOf('tail: end'),
        end: cur.content.indexOf('tail: end') + 9, text: 'tail: done' }],
      intent: 'supersede probe', idempotency_key: 'hist-3' })).json;
    assert.equal(sup.applied, true, JSON.stringify(sup));

    const ev = (await call('/collab/events?since=0&limit=100')).json;
    const presence = ev.events.find(e => e.kind === 'collab.presence');
    assert.deepEqual(presence.presence.range, { start: 0, end: 10 },
      'presence event keeps its original range');
    assert.equal(presence.presence.seq, presence.seq);
    const trayEv = ev.events.find(e => e.kind === 'patch.tray');
    assert.equal(trayEv.proposal.status, 'conflict',
      'tray event stays conflict, not rewritten to superseded');
    assert.equal(trayEv.proposal.decided_at, null);
    assert.equal(trayEv.proposal.seq, trayEv.seq);
    const supEv = ev.events.find(e => e.kind === 'patch.superseded');
    assert.equal(supEv.proposal.status, 'superseded');
    assert.equal(supEv.proposal.decided_seq, supEv.seq);
  } finally { await relay.close(); }
});
