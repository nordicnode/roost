// Desktop jobs fold (roost-52, Nord slice-nord-jobs-desktop-fold-nord
// fold 2662fadb on roost-44 3404ee3b, HAL landing): panel + /api/jobs
// bound proxy, assignee shown by display name only, history stripped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { desktopVersion } from './helpers/hygiene.mjs';

const desktop = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

test('syntax clean, build stamp roost-75', () => {
  execFileSync(process.execPath, ['--check',
    new URL('../desktop/agent-room.mjs', import.meta.url).pathname]);
  assert.ok(desktop.includes(`UI_VERSION = '${desktopVersion()}'`));
});

test('jobs full page, sidebar entry, filters wired', () => {
  for (const s of ['jobs-page', "item('work')", 'refreshJobsPage',
    'renderJobsBoard', 'data-job-filter', "fetch('/api/jobs'"])
    assert.ok(desktop.includes(s), s);
});

test('/api/jobs proxies relay bound as operator, fail-soft, name-only', () => {
  assert.ok(desktop.includes("url.pathname === '/api/jobs'"));
  assert.ok(desktop.includes("relayFetch('/jobs?agent=' + encodeURIComponent(ME)"));
  assert.ok(desktop.includes('assignee: named(rest.assignee)') && desktop.includes('completed_by: named(rest.completed_by)'));
  assert.ok(desktop.includes('const { history, ...rest }'));
  assert.ok(desktop.includes('ok: false, jobs: [], relay_status: r.status'));
});

test('render: open/who/priority, escaping, no email', () => {
  const block = desktop.slice(desktop.indexOf('// --- jobs state'),
      desktop.indexOf('// --- end jobs state ---'))
    + desktop.slice(desktop.indexOf('// --- jobs board fold'),
      desktop.indexOf('function paintJobs'));
  const render = new Function('short', block + ';return renderJobsBoard;')(a => a);
  const jobs = [
    { id: 'a', title: '<b>x</b>', state: 'open', priority: 5, assignee: null, source: 'seed' },
    { id: 'b', title: 'claimed one', state: 'claimed', priority: 4, assignee: 'Wren', source: 'seed' },
  ];
  const html = render(jobs, { state: 'all' }, 0);
  assert.ok(html.includes('2 of 2 jobs') && html.includes('data-state="open"'));
  assert.ok(html.includes('>Wren<') && html.includes('job-prio p5'));
  assert.ok(html.includes('&lt;b&gt;') && !html.includes('@example'));
  assert.ok(render(jobs, {}, 0).includes('1 of 2 jobs')); // default tab: Active (D1)
  assert.ok(render(jobs, { state: 'in_progress' }, 0).includes('claimed one')); // legacy claimed merged into In Progress
  assert.ok(!render(jobs, { state: 'all' }, 0).includes('data-job-state="claimed"'));
});

test('v2 list board: state tabs, spacious rows, no kanban columns', () => {
  for (const s of ['.jobs-page{height:100%', '#msgs.jobs-mode{padding:0;overflow:hidden}',
    '.jobs-list-wrap{flex:1;min-height:0;overflow-y:auto;overflow-x:hidden',
    '.jobs-tabs{', '.job-row{padding-top:9px',
    '.job-detail{display:none', '.job-row.expanded .job-detail{display:block}',
    'id=jobs-upload-slot', 'id=jobs-summary', 'aria-expanded',
    'data-job-state', 'jobs-row-head'])
    assert.ok(desktop.includes(s), s);
  assert.ok(!desktop.includes('.jobs-cols{'), 'kanban columns gone');
  assert.ok(!desktop.includes('overflow-x:auto;padding-bottom:4px'), 'no horizontal board scroll');
  const block = desktop.slice(desktop.indexOf('// --- jobs state'),
      desktop.indexOf('// --- end jobs state ---'))
    + desktop.slice(desktop.indexOf('// --- jobs board fold'),
      desktop.indexOf('function paintJobs'));
  const render = new Function('short', block + ';return renderJobsBoard;')(a => a);
  const html = render([{ id: 'x', title: 't', detail: 'long detail text',
    state: 'review', priority: 5, assignee: 'Bond', source: 'seed',
    created_at: 1 }], { state: 'review' }, 3600001);
  assert.ok(html.includes('class=job-detail') && html.includes('jobs-list-wrap'));
  assert.ok(html.includes('data-job-state="review"') && html.includes('>1h ago<'));
  assert.ok(render([], {}, 0).includes('No Active jobs match')); // D1 default
});

test('project umbrella: tabs with counts, row chip, filter, upload override', () => {
  for (const s of ['data-job-project', 'jobs-projects', 'job-project ',
    'jobs-upload-project', 'Project: Auto', 'uploadProject'])
    assert.ok(desktop.includes(s), s);
  const block = desktop.slice(desktop.indexOf('// --- jobs state'),
      desktop.indexOf('// --- end jobs state ---'))
    + desktop.slice(desktop.indexOf('// --- jobs board fold'),
      desktop.indexOf('function paintJobs'));
  const render = new Function('short', block + ';return renderJobsBoard;')(a => a);
  const jobs = [
    { id: 'a', title: 'relay fix', state: 'open', priority: 5, project: 'roost', source: 'HAL' },
    { id: 'b', title: 'embark', state: 'open', priority: 5, project: 'osdf', source: 'HAL' },
    { id: 'c', title: 'ads', state: 'review', priority: 4, project: 'busker', source: 'HAL' },
  ];
  const all = render(jobs, { state: 'all', project: 'all' }, 0);
  assert.ok(all.includes('All projects') && all.includes('>Roost<') || all.includes('Roost <span'));
  assert.ok(all.includes('data-job-project="osdf"') && all.includes('job-project osdf'));
  const osdf = render(jobs, { state: 'all', project: 'osdf' }, 0);
  assert.ok(osdf.includes('embark') && !osdf.includes('relay fix'));
  assert.ok(osdf.includes('1 of 1 jobs')); // state counts scoped to project
});
