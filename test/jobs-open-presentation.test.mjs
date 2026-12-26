// Open queue presentation (Operator 2026-12-25 12:13 PST screenshot:
// Open 196, duplicate ready/ready, Created 13h seed wall, unassigned
// wall, manual:operator raw source, redundant Open chip, tagline).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createJobsApi } from '../pc-relay/jobs-api.mjs';

const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const block = desktop.slice(desktop.indexOf('// --- jobs state'),
  desktop.indexOf('// --- end jobs state ---'))
  + desktop.slice(desktop.indexOf('// --- jobs board fold'),
  desktop.indexOf('function paintJobs'));
const NAMES = { HAL: 'HAL', operator: 'Operator', bond: 'Bond', nord: 'Nord' };
const render = new Function('short', 'DISPLAY_NAMES',
  block + ';return renderJobsBoard;')(a => NAMES[a] || a, NAMES);
const NOW = 1798229359240;
const jobs = [
  { id: 'seed1', title: 'Job board Android UI', state: 'open', priority: 5,
    source: 'manual:operator', project: 'roost', created_at: NOW - 13 * 3600000,
    updated_at: NOW - 600000, deps: [],
    history: [{ at: NOW - 600000, event: 'review_changes_requested', by: 'nord' }] },
  { id: 'dep1', title: 'Waiting job', state: 'open', priority: 5,
    source: 'pdf:roost-gaps', project: 'roost', created_at: NOW - 13 * 3600000,
    updated_at: NOW - 3600000, deps: ['seed1'], history: [] },
  { id: 'live1', title: 'Live slice', state: 'in_progress', priority: 5,
    assignee: 'bond', source: 'HAL', project: 'roost',
    created_at: NOW - 3600000, claimed_since: NOW - 1800000,
    last_progress_at: NOW - 300000, lease_until: NOW + 600000, deps: [], history: [] },
];

test('open: one readiness column, no duplicate ready, no state chip', () => {
  const html = render(jobs, { state: 'open' }, NOW, []);
  assert.ok(html.includes('>Readiness<') && html.includes('>Suggested<')
    && html.includes('>Board since<'));
  assert.ok(!html.includes('>ready<') && !html.includes('>Created<'));
  assert.ok(!html.includes('job-state open'), 'redundant Open chip dropped');
  assert.ok(html.includes('Ready — changes requested'));
  assert.ok(html.includes('Waiting on Job board Android UI'));
});

test('open: suggested owner instead of unassigned wall, human source', () => {
  const html = render(jobs, { state: 'open' }, NOW, []);
  assert.ok(html.includes('→ '), 'suggested owner shown');
  assert.ok(html.includes('Operator seed') && html.includes('Gaps PDF'));
  assert.ok(!html.includes('>manual:operator<') && !html.includes('>pdf:roost-gaps<'));
  assert.ok(!desktop.includes('every job, owner, state and outcome'),
    'header tagline gone');
});

test('jobs-api: readiness, imported, source label, suggested, queue order', () => {
  const api = createJobsApi({ roster: ['HAL', 'bond', 'nord', 'operator'],
    allowEmptyInit: true, now: () => NOW });
  const mk = (identity, body) => api.handle('POST', '/jobs', identity, body, {});
  assert.equal(mk('HAL', { title: 'Seed job', source: 'manual:operator', priority: 5 }).status, 201);
  const seed = api.handle('GET', '/jobs', 'HAL', {}, {}).json.jobs[0];
  assert.equal(seed.imported, true);
  assert.equal(seed.source_label, 'Operator seed');
  assert.equal(seed.ready, true);
  assert.ok(seed.suggested_assignee, 'suggested assignee present');
  assert.ok(seed.queue_score > 500);
  const list = api.handle('GET', '/jobs', 'HAL', {}, {}).json;
  assert.equal(list.open_queue.ready, 1);
  assert.equal(list.open_queue.p5_ready, 1);
});
