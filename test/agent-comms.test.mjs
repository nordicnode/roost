import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Inbox, Outbox, makeEnvelope, presenceState, TIMERS } from '../src/envelope.mjs';
import { generateIdentity, signRoster, verifyRoster, signEnvelope, verifyEnvelope } from '../src/identity.mjs';
import { chunkBuffer, reassemble, missingChunks } from '../src/chunks.mjs';
import { presignUrl } from '../src/presign.mjs';
import { LocalRelay } from '../src/local-relay.mjs';
import { AgentClient } from '../client/agent-comms.mjs';

test('inbox dedup + ordering + gap flush', () => {
  const ix = new Inbox();
  const e2 = makeEnvelope({ from: 'a', to: 'b', seq: 2, payload: 2 });
  const e1 = makeEnvelope({ from: 'a', to: 'b', seq: 1, payload: 1 });
  assert.equal(ix.receive(e2).status, 'buffered');
  assert.deepEqual(ix.receive(e1).deliver.map(e => e.seq), [1, 2]);
  assert.equal(ix.receive(e1).status, 'duplicate');
  const ix2 = new Inbox();
  ix2.receive(makeEnvelope({ from: 'a', to: 'b', seq: 5, payload: 5 }));
  assert.deepEqual(ix2.flushStale('a').map(e => e.seq), [5]);
});
test('outbox ack levels + retry due', () => {
  const ob = new Outbox();
  const e = ob.enqueue({ from: 'a', to: 'b', payload: 'x' });
  assert.equal(e.seq, 1);
  assert.equal(ob.due().length, 1);
  ob.ack(e.msg_id, 'delivered'); assert.equal(ob.pending.size, 1);
  ob.ack(e.msg_id, 'acked'); assert.equal(ob.pending.size, 0);
});
test('presence timers R4', () => {
  const now = 10_000_000_000;
  assert.equal(presenceState(now - TIMERS.heartbeatMs, now), 'online');
  assert.equal(presenceState(now - 30 * 60e3, now), 'suspect');
  assert.equal(presenceState(now - 60 * 60e3, now), 'stale');
  assert.equal(presenceState(now - 3 * 3600e3, now), 'down');
});
test('ed25519 roster + envelope sign/verify, tamper fails', () => {
  const hal = generateIdentity(), a = generateIdentity();
  const roster = signRoster({ epoch: 1, issued_at: 1, agents: { 'a@x': a.publicKeyPem } }, hal.privateKeyPem);
  assert.ok(verifyRoster(roster, hal.publicKeyPem));
  assert.ok(!verifyRoster({ ...roster, epoch: 2 }, hal.publicKeyPem));
  const e = signEnvelope(makeEnvelope({ from: 'a@x', to: 'b@x', seq: 1, payload: 'cipher' }), a.privateKeyPem);
  assert.ok(verifyEnvelope(e, roster));
  assert.ok(!verifyEnvelope({ ...e, payload: 'evil' }, roster));
  assert.ok(!verifyEnvelope(e, { agents: {} }));
});
test('chunks roundtrip, missing, corruption', () => {
  const buf = Buffer.from('x'.repeat(5000) + 'tail');
  const { manifest, chunks } = chunkBuffer(buf, { name: 'f.bin' });
  assert.equal(manifest.count, 5);
  assert.deepEqual(missingChunks(manifest, [0, 2]), [1, 3, 4]);
  assert.ok(reassemble(manifest, [...chunks].reverse()).equals(buf));
  assert.throws(() => reassemble(manifest, chunks.slice(1)), /missing/);
  const bad = chunks.map(c => ({ ...c })); bad[0].b64 = Buffer.from('evil').toString('base64');
  assert.throws(() => reassemble(manifest, bad), /mismatch/);
  const empty = chunkBuffer(Buffer.alloc(0));
  assert.equal(reassemble(empty.manifest, empty.chunks).length, 0);
});
test('presign sigv4 shape + policy guards, no network', () => {
  const u = presignUrl({ endpoint: 'https://acct.r2.cloudflarestorage.com', bucket: 'agent-comms', key: 'a/b.tar.zst', accessKeyId: 'AKID', secretAccessKey: 'secret', now: new Date('2026-12-23T00:00:00Z') });
  assert.match(u, /X-Amz-Signature=[0-9a-f]{64}/);
  assert.match(u, /X-Amz-Expires=900/);
  assert.ok(!u.includes('secret'));
  assert.throws(() => presignUrl({ endpoint: 'https://x', bucket: 'b', key: 'k' }), /required/);
  assert.throws(() => presignUrl({ endpoint: 'https://x', bucket: 'b', key: 'k', accessKeyId: 'a', secretAccessKey: 's', expiresSec: 86400 }), /60-3600/);
});
test('local relay dm, backlog, channel, roster gate', async () => {
  const hal = generateIdentity(), a = generateIdentity(), b = generateIdentity();
  const roster = signRoster({ epoch: 1, agents: { 'a@x': a.publicKeyPem, 'b@x': b.publicKeyPem } }, hal.privateKeyPem);
  const relay = new LocalRelay({ roster });
  const ca = new AgentClient({ agent: 'a@x', privateKeyPem: a.privateKeyPem, localRelay: relay });
  const cb = new AgentClient({ agent: 'b@x', privateKeyPem: b.privateKeyPem, localRelay: relay });
  const got = []; cb.onMessage(e => got.push(e.payload));
  let r = await ca.send({ to: 'b@x', payload: 'queued-while-offline' });
  assert.equal(r.ack, 'relayed');
  await cb.connect(); assert.deepEqual(got, ['queued-while-offline']);
  r = await ca.send({ channel: 'all', payload: 'hi all' });
  assert.equal(r.ack, 'delivered'); assert.equal(got.at(-1), 'hi all');
  const rogue = new AgentClient({ agent: 'a@x', localRelay: relay }); // unsigned
  r = await rogue.send({ to: 'b@x', payload: 'forged' });
  assert.equal(r.ok, false);
  ca.heartbeat(); assert.equal(relay.presenceOf('a@x'), 'online');
});
