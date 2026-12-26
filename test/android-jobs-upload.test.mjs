// Android jobs tab + upload (Nord ba9f732e fold + Operator 2026-12-25
// upload): Jobs nav/P5 badge, PDF/MD/TXT picker posting to relay
// /jobs/upload?agent=operator via apiJson/native proxy, 10MiB + ext
// guards client-side (relay re-enforces), status escaped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const html = fs.readFileSync(
  new URL('../android/assets/index.html', import.meta.url), 'utf8');

test('jobs wired: Work/More card, poll, filter, needs badge', () => {
  assert.ok(html.includes('data-goto="jobs"')); // Work/More card
  assert.ok(html.includes("apiJson('/jobs?agent=operator')"));
  assert.ok(html.includes("tab === 'jobs'"));
  assert.ok(html.includes("work: 'Work'"));
  assert.ok(html.includes("needsN")); // Work badge = needs-me
  assert.ok(html.includes('pollJobs().then(render)'));
  assert.ok(html.includes('}, 60000);'));
});

test('upload picker posts base64 to relay upload as operator', () => {
  assert.ok(html.includes('id="jobs-file"'));
  assert.ok(html.includes('accept=".pdf,.md,.markdown,.txt"'));
  assert.ok(html.includes("apiJson('/jobs/upload?agent=operator'"));
  assert.ok(html.includes('content_base64: btoa(bin)'));
  assert.ok(html.includes('10 * 1024 * 1024'));
  assert.ok(html.includes('only PDF, MD or TXT files'));
  assert.ok(html.includes('uploadJobsFile(jf.files[0])'));
  assert.ok(html.includes('esc(jobsUploadStatus)'));
  // JS never reads a token for this: native proxy attaches it.
  assert.ok(!html.includes('getToken'));
});

test('jobsHtml escapes titles and shows upload above error', () => {
  const esc = s => String(s).replace(/[&<>"]/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const start = html.indexOf('let jobsList');
  const end = html.indexOf('function render() {', start);
  const src = html.slice(start, end);
  const fn = new Function('esc', 'displayName', 'apiJson', 'render',
    'singleFlight',
    src + '; return { jobsHtml, set: (l, e) => { jobsList = l; jobsError = e; jobsFilter = "all"; } };')(
    esc, x => String(x).split('@')[0], async () => ({ jobs: [] }), () => {},
    f => f);
  fn.set([{ id: 'job-a', title: '<b>Alpha</b>', priority: 5,
    state: 'open', assignee: null }], '');
  const out = fn.jobsHtml();
  assert.ok(out.includes('&lt;b&gt;Alpha&lt;/b&gt;'));
  assert.ok(out.includes('id="jobs-file"'));
  fn.set([], 'boom <x>');
  const err = fn.jobsHtml();
  assert.ok(err.indexOf('id="jobs-file"') < err.indexOf('Jobs unavailable'));
  assert.ok(err.includes('boom &lt;x&gt;'));
});
