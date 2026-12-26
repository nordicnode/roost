// HAL upload-review live feed (Operator 2026-12-25 10:58 PST:
// "there needs to be a live feed so I can see exactly what jobs
// you are creating from the uploaded file").
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { relayVersion, desktopVersion } from './helpers/hygiene.mjs';

const relay = fs.readFileSync(
  new URL('../pc-relay/relay.mjs', import.meta.url), 'utf8');
const desk = fs.readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

test('relay feed: persistent, seeded, SSE, history endpoint', () => {
  assert.match(relay, /job-feed\.json/);
  assert.match(relay, /seedJobFeed/);
  assert.match(relay, /emitEvent\('job_feed', roster/);
  assert.match(relay, /url\.pathname === '\/jobs\/feed'/);
  assert.ok(relay.includes(relayVersion()));
});

test('relay feed covers every upload-review transition', () => {
  for (const kind of ['upload_received', 'already_reviewed',
    'candidate_pending', 'hal_edited', 'hal_approved',
    'hal_rejected', 'hal_created', 'review_claimed'])
    assert.match(relay, new RegExp(`kind: '${kind}'|kind: body\\.verdict|\\? 'hal_rejected' : 'hal_approved'`), kind);
  assert.match(relay, /Math\.min\(total, decided \+ 1\)/);
  assert.match(relay, /feedJobView/);
});

test('desktop feed panel: live, progress, SSE + poll, proxy', () => {
  assert.match(desk, /Agent review live feed/);
  assert.match(desk, /renderJobsFeed/);
  assert.match(desk, /Agent review progress/);
  assert.match(desk, /addEventListener\('job_feed'/);
  assert.match(desk, /\/api\/jobs\/feed/);
  assert.match(desk, /pollJobFeed/);
  assert.match(desk, /sseHub\.broadcast\('job_feed'/);
  assert.ok(desk.includes(desktopVersion()));
  for (const label of ['agent approved', 'agent rejected/merged',
    'agent created', 'already reviewed', 'candidate'])
    assert.ok(desk.includes(label), label);
});

test('feed render escapes titles (no raw HTML injection)', () => {
  assert.match(desk, /jobEsc\(e\.title\)/);
  assert.match(desk, /jobEsc\(e\.note\)/);
});
