// "Now ago" + classifier jargon + author/approver (Operator
// 2026-12-25 12:19 PST screenshot: Done 78, Completed "now ago"
// every row, outcome "HAL classifier correction approve truly
// done: ...", Completed by HAL on other agents' work, redundant
// Done chip on the Done tab).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createJobsApi } from '../pc-relay/jobs-api.mjs';

const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const T0 = 1798228800000;

test('jobs-api: author vs approver, plain outcome, raw preserved', () => {
  const seed = [{
    id: 'job-cls', title: 'Idle-pull integration', detail: '',
    source: 'manual:operator', priority: 5, acceptance: '', deps: [], tags: [],
    state: 'done', assignee: 'HAL', lease_until: null,
    created_at: T0, updated_at: T0 + 7200000, project: 'roost',
    history: [
      { at: T0, event: 'created', by: 'manual:operator' },
      { at: T0 + 600000, event: 'claimed', by: 'Ten' },
      { at: T0 + 3600000, event: 'review', by: 'Ten', note: 'PARTIAL proof' },
      { at: T0 + 5400000, event: 'review_changes_requested', by: 'Nord', verdict: 'changes', note: 'fold owed' },
      { at: T0 + 7000000, event: 'claimed', by: 'HAL' },
      { at: T0 + 7200000, event: 'done', by: 'HAL',
        note: 'HAL classifier correction approve truly done: Awareness live roost-49 idle-nudge proof.' },
    ],
  }, {
    id: 'job-self', title: 'Own work', detail: '', source: 'HAL',
    priority: 4, acceptance: '', deps: [], tags: [], state: 'done',
    assignee: 'Lark', lease_until: null, created_at: T0,
    updated_at: T0 + 3600000, project: 'roost',
    history: [
      { at: T0, event: 'created', by: 'HAL' },
      { at: T0 + 600000, event: 'claimed', by: 'Lark' },
      { at: T0 + 3600000, event: 'done', by: 'Lark', note: 'Done live: gates proven 8/8.' },
    ],
  }];
  const api = createJobsApi({ roster: ['HAL', 'Ten', 'Nord', 'Lark'],
    seedJobs: seed, now: () => T0 + 7200000 });
  const jobs = api.handle('GET', '/jobs', 'HAL', {}, {}).json.jobs;
  const cls = jobs.find(j => j.id === 'job-cls');
  assert.equal(cls.author, 'Ten');
  assert.equal(cls.completed_by, 'Ten');
  assert.equal(cls.approver, 'HAL');
  assert.equal(cls.outcome_note, 'Awareness live roost-49 idle-nudge proof.');
  assert.match(cls.outcome_raw, /classifier correction/);
  const self = jobs.find(j => j.id === 'job-self');
  assert.equal(self.author, 'Lark');
  assert.equal(self.completed_by, 'Lark');
  assert.equal(self.approver, null);
  assert.equal(self.outcome_note, 'gates proven 8/8.');
});

test('desktop: just now grammar, plain outcome, author, no Done chip', () => {
  assert.ok(!desktop.includes("return 'now'"), 'no bare now duration');
  assert.ok(!desktop.includes("jobDur(now-Number(ts))+' ago'"), 'no duration+ago');
  const block = desktop.slice(desktop.indexOf('// --- jobs state'), desktop.indexOf('// --- end jobs state ---')) + desktop.slice(desktop.indexOf('// --- jobs board fold'),
    desktop.indexOf('function paintJobs'));
  const rel = desktop.slice(desktop.indexOf('function relAgo'),
    desktop.indexOf('function agoLabel'));
  const render = new Function('short',
    (rel + block).replace(/\\\\s/g, '\\s') + ';return {renderJobsBoard, jobWhen, jobDur, relAgo};')(a => a);
  const now = T0 + 7200000;
  assert.equal(render.relAgo(0), 'just now');
  assert.equal(render.relAgo(59000), 'just now');
  assert.equal(render.relAgo(-3600000), 'just now', 'future/skew clamps');
  assert.equal(render.relAgo(60000), '1m ago');
  assert.equal(render.relAgo(3600000), '1h ago');
  assert.equal(render.jobWhen(now - 30000, now), 'just now');
  assert.equal(render.jobWhen(now + 30000, now), 'just now');
  assert.equal(render.jobDur(30000), '<1m');
  const jobs = [{ id: 'a', title: 'Idle-pull integration', state: 'done',
    priority: 5, assignee: 'HAL', author: 'Ten', completed_by: 'Ten',
    approver: 'HAL', completed_at: now - 20000, created_at: T0,
    outcome_note: 'HAL classifier correction approve truly done: Awareness live proof.',
    source: 'manual:operator', project: 'roost' }];
  const html = render.renderJobsBoard(jobs, { state: 'done' }, now);
  assert.ok(html.includes('just now'), 'completed just now');
  assert.ok(!html.includes('now ago'));
  assert.ok(html.includes('Awareness live proof.'));
  assert.ok(!html.includes('classifier correction'));
  assert.ok(html.includes('>Ten<'), 'completed by author');
  assert.ok(!html.includes('job-state done'), 'no redundant Done chip');
  assert.ok(!html.includes('>State<'), 'no State head on Done tab');
  const all = render.renderJobsBoard(jobs, { state: 'all' }, now);
  assert.ok(all.includes('job-state done'), 'All tab keeps state chip');
});
