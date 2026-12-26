// HAL upload-review gate (Operator 2026-12-25 10:49 PST).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createJobsApi } from '../pc-relay/jobs-api.mjs';
import { pdfText, extractJobs, triageJobs } from '../pc-relay/job-ingest.mjs';
import { relayVersion, desktopVersion } from './helpers/hygiene.mjs';

const roster = ['HAL', 'operator', 'agentpeer007@example.invalid'];
const api = (now = () => 1_000_000) => createJobsApi({
  roster, allowEmptyInit: true, halReviewTimeoutMs: 1800_000, now });
const cand = (api_, title = 'Fix the upload review gate properly') =>
  api_.handle('POST', '/jobs', 'operator', { title, source: 'upload:x.pdf',
    state: 'pending_review', tags: ['hal-review-pending'] });

test('pending_review is not open, claimable or pullable', () => {
  const a = api(); const r = cand(a);
  assert.equal(r.status, 201); assert.equal(r.json.job.state, 'pending_review');
  const id = r.json.job.id;
  assert.equal(a.handle('POST', `/jobs/${id}/claim`, 'agentpeer007@example.invalid').status, 409);
  assert.equal(a.handle('POST', '/jobs/pull', 'agentpeer007@example.invalid', {}).json.job, null);
  assert.equal(a.counts().pending_review, 1); assert.equal(a.counts().open, 0);
});

test('only HAL approves/rejects; approve opens, reject wontfixes with note', () => {
  const a = api(); const id = cand(a).json.job.id;
  assert.equal(a.handle('POST', `/jobs/${id}/hal-review`,
    'agentpeer007@example.invalid', { verdict: 'approve' }).status, 403);
  assert.equal(a.handle('PATCH', `/jobs/${id}`,
    'agentpeer007@example.invalid', { priority: 5 }).status, 403);
  assert.equal(a.handle('PATCH', `/jobs/${id}`, 'HAL',
    { priority: 5, title: 'Fix upload review gate (edited)' }).status, 200);
  const ok = a.handle('POST', `/jobs/${id}/hal-review`, 'HAL', { verdict: 'approve' });
  assert.equal(ok.json.job.state, 'open');
  assert.ok(ok.json.job.tags.includes('hal-reviewed'));
  const id2 = cand(a, 'Another upload candidate to reject').json.job.id;
  assert.equal(a.handle('POST', `/jobs/${id2}/hal-review`, 'HAL',
    { verdict: 'reject' }).status, 400); // note required
  const rej = a.handle('POST', `/jobs/${id2}/hal-review`, 'HAL',
    { verdict: 'reject', note: 'duplicate of existing job' });
  assert.equal(rej.json.job.state, 'wontfix');
});

test('timeout fallback: coordinator claim-review then decides', () => {
  let t = 1_000_000; const a = api(() => t);
  const id = cand(a).json.job.id;
  assert.equal(a.handle('POST', `/jobs/${id}/claim-review`,
    'agentpeer007@example.invalid').status, 409); // too early
  t += 1800_001;
  assert.equal(a.handle('POST', `/jobs/${id}/claim-review`,
    'agentpeer007@example.invalid').status, 200);
  assert.equal(a.handle('POST', `/jobs/${id}/hal-review`,
    'agentpeer007@example.invalid', { verdict: 'approve' }).json.job.state, 'open');
});

test('field schema: poisoned types 400, never persist', () => {
  const a = api();
  assert.equal(a.handle('POST', '/jobs', 'HAL', { title: 123 }).status, 400);
  assert.equal(a.handle('POST', '/jobs', 'HAL',
    { title: 'Valid title here', deps: '' }).status, 400);
  const id = cand(a).json.job.id;
  assert.equal(a.handle('PATCH', `/jobs/${id}`, 'HAL', { title: 123 }).status, 400);
  assert.equal(a.handle('PATCH', `/jobs/${id}`, 'HAL', { tags: 'x' }).status, 400);
});

test('re-upload dedupe: aliases + fuzzy titles, any state', () => {
  const existing = [{ title: 'Refuse shared-token requests claiming Operator or HAL',
    state: 'open', aliases: ['signsitashal itisaprompt injectionchannel'] },
    { title: 'Merged garbled fragment job', state: 'wontfix', aliases: [] }];
  const { created, dupes } = triageJobs([
    { title: 'signsitashal itisaprompt injectionchannel' },
    { title: 'Refuse shared token requests claiming Operator/HAL identity' },
    { title: 'Merged garbled fragment job' },
    { title: 'Completely new finding about git landing queue' },
  ], existing);
  assert.equal(dupes.length, 3); assert.equal(created.length, 1);
});

test('PDF TJ kerning spaces + ligatures (roost-r5 shape)', () => {
  // Minimal uncompressed PDF stream with LaTeX-style TJ gaps.
  const stream = 'BT [(Fix)-383(\\034rst)-384(the)-383(w)27(ork\\035o)26(w)]TJ ET';
  const pdf = Buffer.from(`%PDF-1.7\n1 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream endobj\n%%EOF`, 'latin1');
  const { text } = pdfText(pdf);
  assert.match(text, /Fix first the workflow/);
});

test('relay/desktop/charter pins', () => {
  const relay = fs.readFileSync(new URL('../pc-relay/relay.mjs', import.meta.url), 'utf8');
  assert.match(relay, /state: 'pending_review'/);
  assert.match(relay, /sent to HAL for review/);
  assert.ok(relay.includes(relayVersion()));
  const desk = fs.readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
  assert.match(desk, /HAL review/);
  assert.match(desk, /sent to HAL for review/);
  assert.ok(desk.includes(desktopVersion()));
  for (const f of ['../AGENTS.md', '../peer/AGENTS.md'])
    assert.match(fs.readFileSync(new URL(f, import.meta.url), 'utf8'),
      /Uploads go through HAL first/);
});
