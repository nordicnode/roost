// Done/state presentation (Operator 2026-12-25 11:46 PST screenshot:
// Done tab all Lark, Created 13h, Claimed/Activity "unknown",
// Lease —, titles truncated). Root: one in-progress column set
// for every state + outcome facts trapped in stripped history.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createJobsApi } from '../pc-relay/jobs-api.mjs';

const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const T0 = 1798179781936;
const seed = [{
  id: 'job-ack', title: 'Ack-cursor default flip with guard', detail: '',
  source: 'pdf:roost-review', priority: 5, acceptance: '', deps: [], tags: [],
  state: 'done', assignee: 'gjlg@example.invalid', lease_until: null,
  created_at: T0, updated_at: T0 + 5170000, project: 'roost',
  history: [
    { at: T0, event: 'created', by: 'pdf:roost-review' },
    { at: T0 + 5169000, event: 'claimed', by: 'gjlg@example.invalid' },
    { at: T0 + 5170000, event: 'done', by: 'gjlg@example.invalid', note: 'ack default live, gates proven' },
  ],
}, {
  id: 'job-rev', title: 'Review me', detail: '', source: 'HAL', priority: 4,
  acceptance: '', deps: [], tags: [], state: 'review', assignee: 'Bond',
  lease_until: null, created_at: T0, updated_at: T0 + 3600000, project: 'roost',
  history: [
    { at: T0, event: 'created', by: 'HAL' },
    { at: T0 + 600000, event: 'claimed', by: 'Bond' },
    { at: T0 + 3600000, event: 'review', by: 'Bond', note: 'PARTIAL proof abc1234' },
    { at: T0 + 4200000, event: 'review_kept', by: 'Lark', verdict: 'keep', note: 'still partial' },
  ],
}];

test('relay derives completed/outcome/worked/imported from history', () => {
  const api = createJobsApi({ roster:['HAL','Bond','Lark','gjlg@example.invalid'], seedJobs: seed, now: () => T0 + 13 * 3600000 });
  const jobs = api.handle('GET','/jobs','HAL',{},{}).json.jobs;
  const done = jobs.find(j => j.id === 'job-ack');
  assert.equal(done.completed_at, T0 + 5170000);
  assert.equal(done.completed_by, 'gjlg@example.invalid');
  assert.match(done.outcome_note, /ack default live/);
  assert.equal(done.claimed_duration_ms, 1000);
  assert.equal(done.imported, true);
  assert.equal(done.claimed_since_source, null);
  assert.equal(done.last_progress_source, null);
  const rev = jobs.find(j => j.id === 'job-rev');
  assert.equal(rev.submitted_by, 'Bond');
  assert.equal(rev.reviewed_by, 'Lark');
  assert.equal(rev.review_verdict, 'keep');
  assert.equal(rev.claimed_duration_ms, 3000000);
});

test('desktop: state columns, no unknown wall, wrapped titles, collapsible feed', () => {
  assert.ok(!desktop.includes('unknown progress'));
  assert.match(desktop, /\.job-row h4\{[^}]*white-space:normal/);
  assert.match(desktop, /<details class=jobs-feed/);
  const block = desktop.slice(desktop.indexOf('// --- jobs state'), desktop.indexOf('// --- end jobs state ---')) + desktop.slice(desktop.indexOf('// --- jobs board fold'),
    desktop.indexOf('function paintJobs'));
  const render = new Function('short', block + ';return renderJobsBoard;')(a => a);
  const now = T0 + 13 * 3600000;
  const jobs = [
    { id: 'a', title: 'Ack-cursor default flip with guard', state: 'done', priority: 5,
      assignee: 'Lark', completed_by: 'Lark', completed_at: T0 + 5170000,
      claimed_duration_ms: 3600000, outcome_note: 'ack default live, gates proven',
      source: 'pdf:roost-review', project: 'roost', created_at: T0, imported: true },
    { id: 'b', title: 'Live one', state: 'in_progress', priority: 5, assignee: 'Nine',
      source: 'HAL', project: 'roost', created_at: now - 3600000,
      claimed_since: now - 1800000, last_progress_at: now - 300000,
      lease_until: now + 600000 },
  ];
  const doneHtml = render(jobs, { state: 'done' }, now);
  for (const s of ['Completed by', 'Completed', 'Outcome',
    'Imported', '13h ago', 'ack default live', 'Ack-cursor default flip with guard'])
    assert.ok(doneHtml.includes(s), s);
  assert.ok(!doneHtml.includes('unknown') && !doneHtml.includes('>Lease<'));
  assert.ok(doneHtml.includes('<details class=jobs-feed aria-label') || doneHtml.includes('<details class=jobs-feed '));
  assert.ok(!doneHtml.includes('<details class=jobs-feed open'), 'feed collapsed on Done');
  const liveHtml = render(jobs, { state: 'in_progress' }, now);
  for (const s of ['Claimed', 'Activity', 'Lease', 'Lease 10m left'])
    assert.ok(liveHtml.includes(s), s);
  const halHtml = render(jobs, { state: 'pending_review' }, now);
  assert.ok(halHtml.includes('<details class=jobs-feed open'), 'feed open on HAL review');
});
