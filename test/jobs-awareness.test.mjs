// Job-board awareness (Operator 2026-12-25 01:09): open P5s nudge
// idle peers via HAL DM wake, throttled/deduped; busy peer (live
// slice claim) not nudged; parked claim does not count as work.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';
import { pdfText, extractJobs } from '../pc-relay/job-ingest.mjs';
import zlib from 'node:zlib';
import { jobSeedFixturePath } from './helpers/hygiene.mjs';

const dirs = [];
after(() => dirs.forEach(d => rmSync(d, { recursive: true, force: true })));

async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'relay-jobs-aware-'));
  dirs.push(dir);
  const tokens = { HAL: 'hal-tok-0123456789abcdef00001',
    bond: 'bond-tok-0123456789abcdef0002',
    nord: 'nord-tok-0123456789abcdef0003' };
  const tokensFile = join(dir, 'agent-tokens.json');
  writeFileSync(tokensFile, JSON.stringify(tokens), { mode: 0o600 });
  const cfg = parseConfig([], { AGENT_COMMS_QUIET: '1',
    AGENT_COMMS_JOBS_SCAN_MS: '3600000' });
  Object.assign(cfg, { bind: '127.0.0.1', port: 0,
    dataDir: join(dir, 'data'), token: 'shared-0123456789abcdef',
    agentTokensFile: tokensFile, requireAgentTokens: true,
    roster: ['operator', 'HAL', 'bond', 'nord'],
    jobsSeedPath: jobSeedFixturePath(), // committed fixture, not live seed
    desktopHealthUrl: 'off', log: () => {} });
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, { token = tokens.HAL, method = 'GET', body } = {}) => {
    const r = await fetch(base + path, { method,
      headers: { authorization: `Bearer ${token}`,
        ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  return { relay, call, tokens };
}

test('idle peer nudged once, zero-occupancy busy peer nudged too, throttle dedupes', async () => {
  const { relay, call, tokens } = await start();
  try {
    // nord busy with a live work slice; bond only parked.
    await call('/claim', { token: tokens.nord, method: 'POST',
      body: { agent: 'nord', key: 'slice-nord-real-work-nord',
        channel: 'roost-dev', ttl_ms: 1800000 } });
    await call('/claim', { token: tokens.bond, method: 'POST',
      body: { agent: 'bond', key: 'slice-parked-local-self-bond',
        channel: 'roost-dev', ttl_ms: 1800000 } });
    const r1 = relay.notifyJobsAwareness('test');
    assert.ok(r1.p5 > 0, `fixture seed has open P5s, got ${r1.p5}`);
    // Enforcement auto-assigns both peers to the 3/3 cap during
    // the scan; the parked (idle) bond still gets the board
    // nudge, busy nord gets assignment DMs instead.
    assert.deepEqual([...r1.nudged].sort(), ['bond']);
    assert.equal(r1.occupancy.bond, 3);
    assert.equal(r1.occupancy.nord, 3);
    const backlog = relay.state.backlog.bond ?? [];
    const nudge = backlog.find(m => m.payload?.jobs_nudge);
    assert.ok(nudge, 'bond backlog carries jobs_nudge DM');
    // D8: system identity (never a HAL DM), CLI verbs, local time.
    assert.equal(nudge.from, 'system');
    assert.equal(nudge.from_name, 'Roost system');
    assert.match(nudge.payload.text, /as of .* PT/);
    assert.match(nudge.payload.text, /job-pull --project/);
    assert.doesNotMatch(nudge.payload.text, /POST \/jobs\/pull/);
    assert.doesNotMatch(nudge.payload.text,
      /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
    const nordDm = (relay.state.backlog.nord ?? [])
      .find(m => m.payload?.jobs_enforcement);
    assert.ok(nordDm, 'nord backlog carries enforcement DM');
    assert.equal(nordDm.from, 'system');
    // Throttle: immediate rescan nudges nobody again.
    assert.deepEqual(relay.notifyJobsAwareness('test').nudged, []);
  } finally { await relay.close(); }
});

test('creating a P5 job triggers awareness via mutation hook', async () => {
  const { relay, call, tokens } = await start();
  try {
    // F10: only present seats are nudged/assigned — heartbeat first.
    for (const a of ['bond', 'nord'])
      await call('/heartbeat', { token: tokens[a], method: 'POST',
        body: { agent: a } });
    const created = await call('/jobs', { method: 'POST',
      body: { title: 'Awareness mutation proof job', priority: 5 } });
    assert.ok(created.status < 300, JSON.stringify(created.json));
    await new Promise(r => setTimeout(r, 150));
    const nudges = ['bond', 'nord'].flatMap(a =>
      (relay.state.backlog[a] ?? []).filter(m => m.payload?.jobs_nudge));
    assert.ok(nudges.length >= 1, 'mutation nudged at least one idle peer');
  } finally { await relay.close(); }
});

test('upload MD lands pending HAL review deduped, peer refused, bad type refused', async () => {
  const { relay, call, tokens } = await start();
  try {
    const md = '# Fixes\n- Critical security hole in login must fix now\n'
      + '- Add a visible badge when open P5 jobs exist\n'
      + '- Add a visible badge when open P5 jobs exist\n'
      + 'The relay should ensure uploads are stored safely on disk.\n';
    const up = body => call('/jobs/upload?agent=HAL',
      { method: 'POST', body });
    const r = await up({ filename: 'plan.md',
      content_base64: Buffer.from(md).toString('base64') });
    assert.equal(r.status, 201, JSON.stringify(r.json));
    assert.equal(r.json.status, 'sent_to_hal_review');
    assert.ok(r.json.pending_review >= 2, JSON.stringify(r.json));
    assert.equal(r.json.created, 0, 'nothing opens before HAL review');
    assert.ok(r.json.ingest_id.startsWith('ingest-'));
    const again = await up({ filename: 'plan.md',
      content_base64: Buffer.from(md).toString('base64') });
    assert.equal(again.json.pending_review, 0, 're-upload all dupes');
    assert.ok(again.json.dupes_skipped >= 2);
    const peer = await call('/jobs/upload?agent=bond',
      { token: tokens.bond, method: 'POST',
        body: { filename: 'x.md',
          content_base64: Buffer.from('- hi there job item here').toString('base64') } });
    assert.equal(peer.status, 403);
    const bad = await up({ filename: 'x.exe',
      content_base64: Buffer.from('MZ').toString('base64') });
    assert.equal(bad.status, 400);
    const fakePdf = await up({ filename: 'x.pdf',
      content_base64: Buffer.from('not pdf').toString('base64') });
    assert.equal(fakePdf.status, 400);
  } finally { await relay.close(); }
});

test('pdf text layer: one Tj run per line, bullets stay separate jobs', () => {
  const lines = [
    '- Critical security hole in login must fix now please',
    '- Add a visible badge when open P5 jobs exist here',
    'The relay should ensure uploads are stored safely.'];
  const stream = lines.map((l, i) =>
    `BT /F1 12 Tf 50 ${750 - i * 30} Td (${l}) Tj ET`).join('\n');
  const comp = zlib.deflateSync(Buffer.from(stream));
  const pdf = Buffer.concat([
    Buffer.from('%PDF-1.4\n4 0 obj\n<< /Length ' + comp.length
      + ' /Filter /FlateDecode >>\nstream\n'),
    comp, Buffer.from('\nendstream\nendobj\n%%EOF\n')]);
  const { text, pages } = pdfText(pdf);
  assert.equal(pages, 1);
  assert.equal(text.trim().split('\n').length, 3, text);
  const jobs = extractJobs(text, 'proof.pdf');
  assert.equal(jobs.length, 3, JSON.stringify(jobs));
  assert.equal(jobs[0].priority, 5);
  assert.ok(jobs.every(j => j.source === 'upload:proof.pdf'));
});
