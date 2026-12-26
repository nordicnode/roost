// Operator roost-73 screenshot 2026-12-25 12:27: clicking HAL's
// ledger job ("Notification toggle Operator click proof", blocked)
// landed on the Wontfix tab with search=<title> and 0 matches.
// Root: openLedgerJob searched by title text and inherited stale
// filters. Fix: exact-id deep link (#jobs?job=<id>) that wins
// over every other filter, correct state tab, expanded +
// highlighted + scrolled, clear banner, manual tab/filter change
// leaves exact mode. Nord ledger title was imperative jargon.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopVersion } from './helpers/hygiene.mjs';

const desk = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

test('syntax pin roost-79, exact-id deep link wired, never stranded', () => {
  assert.ok(desk.includes(`UI_VERSION = '${desktopVersion()}'`));
  assert.match(desk, /jobId:id/);
  assert.match(desk, /query:'',who:'',source:'',minPriority:1/);
  assert.doesNotMatch(desk, /query:j\?j\.title:id/);
  assert.match(desk, /q\.set\('job',jobsFilters\.jobId\)/);
  assert.doesNotMatch(desk, /q\.has\('job'\)/);
  assert.match(desk, /data-job-exact-clear/);
  assert.match(desk, /job-card exact|jobsFilters\.jobId===j\.id\?' exact'/);
  assert.match(desk, /scrollIntoView\(\{block:'center'\}\)/);
  assert.match(desk, /history\.pushState\(null,'',location\.href\)/);
  // Manual tab change leaves exact mode and drops stale search.
  assert.match(desk, /jobsFilters\.state=el\.dataset\.jobState;jobsFilters\.jobId='';\s*\n\s*jobsFilters\.query=''/);
  // Operator 13:05: exact stranded board 1 of 361. Exact is
  // explicit-deep-link only: never persisted/restored, bare
  // #jobs clears, manual board open clears, banner clear stays.
  assert.match(desk, /delete jf\.jobId/);
  assert.match(desk, /const \{jobId,\.\.\.persisted\}=jobsFilters/);
  assert.match(desk, /jobsFilters\.jobId=q\.get\('job'\)\|\|''/);
  assert.match(desk, /applyJobsHash\(qs\|\|''\)/);
  assert.match(desk, /if\(t==='jobs'&&!jobsExactExplicit\)jobsFilters\.jobId=''/);
  assert.match(desk, /jobsExactExplicit=true/);
  assert.match(desk, /data-job-exact-clear/);
});

test('filterJobs exact id wins over wrong tab/search/project', () => {
  const block = desk.match(/function filterJobs\(jobs,f\)\{[\s\S]*?\}\n(?=const jobWhen)/)[0];
  const JOB_STATES = ['pending_review','open','claimed','in_progress','blocked','review','done','stale','wontfix'];
  const jobOutcomePlain = () => '';
  const jobProject = j => j.project || 'general';
  const filterJobs = new Function('JOB_STATES','jobOutcomePlain','jobProject',
    block + ';return filterJobs')(JOB_STATES, jobOutcomePlain, jobProject);
  const jobs = [
    { id:'job-notification-toggle-operator-click-proof', title:'Notification toggle Operator click proof',
      state:'blocked', assignee:'HAL', priority:5, project:'roost', source:'manual:operator' },
    { id:'job-other', title:'Other', state:'wontfix', priority:5, project:'roost' },
  ];
  // The exact roost-73 failure shape: Wontfix tab + title search.
  const shown = filterJobs(jobs, { state:'wontfix',
    query:'Notification toggle Operator click proof', project:'osdf',
    who:'Bond', source:'pdf:x', minPriority:5,
    jobId:'job-notification-toggle-operator-click-proof' });
  assert.deepEqual(shown.map(j => j.id),
    ['job-notification-toggle-operator-click-proof']);
  // Deleted job: honest empty, banner explains (renderJobsBoard).
  assert.deepEqual(filterJobs(jobs, { jobId:'job-gone' }), []);
  assert.match(desk, /That exact job no longer exists/);
});

test('Nord title de-jargoned, desktop/history intact', () => {
  const block = desk.match(/\/\/ --- activity ledger \(test extracts this block\) ---([\s\S]*?)\/\/ --- end activity ledger ---/)[1];
  // Block lives in the UI template literal; simulate its escape
  // processing (roost-75 s-strip fix) before extracting.
  const rendered = new Function('return `' + block + '`')();
  const { plainWorkTitle } = new Function(rendered + ';return {plainWorkTitle}')();
  assert.equal(
    plainWorkTitle('Land Nord desktop history atomic candidate kill mid write live'),
    'Desktop history atomic save candidate that survives a kill mid-write');
  assert.equal(plainWorkTitle('Deploy Ten team modes relay stamping live'),
    'Team modes relay stamping');
  assert.equal(plainWorkTitle('Notification toggle Operator click proof'),
    'Notification toggle Operator click proof');
});
