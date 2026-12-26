// Job board full page (Operator 2026-12-25 12:08 PST screenshot:
// Done 61 / Review 125 in a small modal, source truncated,
// PARTIAL outcome on Done, Worked dash wall, panels dominating).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
// JOB_STATES/jobsFilters live in the early jobs-state block
// (roost-72 TDZ fix), filterJobs/renderJobsBoard in the fold.
const stateBlock = desktop.slice(desktop.indexOf('// --- jobs state'),
  desktop.indexOf('// --- end jobs state ---'));
const block = stateBlock + desktop.slice(desktop.indexOf('// --- jobs board fold'),
  desktop.indexOf('function paintJobs'));
const render = new Function('short', block + ';return renderJobsBoard;')(a => a);
const NOW = 1798229359240;
const jobs = [
  { id: 'a', title: 'Hook detector byte/rotation correctness', state: 'done',
    priority: 5, assignee: 'Bond', completed_by: 'Bond',
    completed_at: NOW - 3600000, claimed_duration_ms: 377,
    outcome_note: 'PARTIAL 22/22 shared proof; live hook owed',
    source: 'pdf:roost-review', project: 'roost', created_at: NOW - 13 * 3600000, imported: true },
  { id: 'b', title: 'Always-on host decision packet', state: 'review',
    priority: 5, assignee: 'Nord', submitted_by: 'Nord',
    submitted_at: NOW - 11 * 3600000, review_due_at: NOW - 3600000,
    reviewer: 'Wren', review_verdict: 'keep', review_keep_until: NOW + 3600000,
    source: 'pdf:roost-gaps', project: 'roost', created_at: NOW - 13 * 3600000 },
  { id: 'c', title: 'Live slice', state: 'in_progress', priority: 5,
    assignee: 'Nine', source: 'HAL', project: 'roost',
    created_at: NOW - 3600000, claimed_since: NOW - 1800000,
    last_progress_at: NOW - 300000, lease_until: NOW + 600000 },
];

test('full-page route, no modal', () => {
  assert.ok(!desktop.includes('jobs-overlay') && !desktop.includes('aria-modal=true aria-label="Job board"'));
  for (const s of ["item('work')", "target==='jobs'", 'jobs-page',
    'refreshJobsPage', 'applyJobsHash', 'jobsHash', "['work','▦','Work']",
    '← Chat', "e.key==='/'", 'ArrowDown'])
    assert.ok(desktop.includes(s), s);
});

test('forge + feed collapsed by default, side by side', () => {
  const html = render(jobs, { state: 'done' }, NOW, []);
  assert.ok(html.includes('jobs-panels'));
  assert.ok(!html.includes('<details class=jobs-feed open'), 'both panels collapsed on Done');
  const hal = render(jobs, { state: 'pending_review' }, NOW, []);
  assert.ok(hal.includes('<details class=jobs-feed open'), 'feed opens on HAL review');
});

test('done: PARTIAL flagged, no Worked dash column, source readable', () => {
  const html = render(jobs, { state: 'done' }, NOW, []);
  assert.ok(html.includes('job-partial') && html.includes('⚠'), 'PARTIAL flagged in outcome, no redundant Done chip');
  assert.ok(!html.includes('job-state done'));
  assert.ok(!html.includes('>Worked<'));
  assert.ok(html.includes('sourcecell" title="pdf:roost-review">Review PDF</span>'));
  assert.ok(html.includes('title="pdf:roost-review"'), 'full source in tooltip');
});

test('review: due shown once, no duplicate waiting age', () => {
  const html = render(jobs, { state: 'review' }, NOW, []);
  assert.ok(html.includes('Review due') && html.includes('OVERDUE 1h'));
  assert.ok(!html.includes('>Waiting<'));
});

test('search finds PARTIAL done jobs by outcome', () => {
  const html = render(jobs, { state: 'done', query: 'partial' }, NOW, []);
  assert.ok(html.includes('Hook detector'));
});

test('activity cell plain: quiet progress 20m ago, never active · 20m', () => {
  const html = render([{ id: 'nord', title: 'Land Nord desktop history atomic candidate',
    state: 'in_progress', priority: 5, assignee: 'Nord', source: 'batch:x',
    project: 'roost', created_at: NOW - 11 * 3600000,
    claimed_since: NOW - 49 * 60000, last_progress_at: NOW - 20 * 60000,
    progress_age_ms: 20 * 60000, activity_state: 'quiet',
    lease_until: NOW + 27 * 60000 }],
    { state: 'in_progress' }, NOW, []);
  assert.ok(html.includes('quiet · progress 20m ago'), html.slice(0, 400));
  assert.ok(!html.includes('active · 20m'));
  assert.ok(html.includes('Lease 27m left'), 'lease separate column');
});
