// GitHub fold tests: external link, sync upsert/close-on-merge,
// HAL-approved export, dedupe, no-clobber, pure sync module.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createJobsApi, normalizeExternal, makeJob }
  from '../pc-relay/jobs-api.mjs';
import { syncItemFromGitHub, ciRollup, reviewRollup, planSync,
  exportIssuePayload, findExportedIssue, boardStateFor }
  from '../pc-relay/github-jobs-sync.mjs';

const roster = ['HAL', 'operator', 'agentpeer007@example.invalid'];
const api = () => createJobsApi({ roster, allowEmptyInit: true });
const issue = (n, extra = {}) => ({ title: `Issue ${n}`, detail: 'body',
  external: { repo: 'agentpeer/roost', kind: 'issue', number: n,
    state: 'open', ...extra } });

test('normalizeExternal validates + derives id/url', () => {
  const e = normalizeExternal({ repo: 'agentpeer/Roost', kind: 'pr', number: 7 });
  assert.equal(e.external_id, 'github:agentpeer/roost:pr:7');
  assert.equal(e.url, 'https://github.com/agentpeer/roost/pull/7');
  assert.throws(() => normalizeExternal({ repo: 'x', number: 1 }), /owner\/name/);
  assert.throws(() => normalizeExternal({ repo: 'a/b', number: -1 }), /positive/);
  assert.throws(() => normalizeExternal({ repo: 'a/b', number: 1,
    url: 'https://evil.example/x' }), /github\.com/);
  assert.throws(() => normalizeExternal({ repo: 'a/b', number: 1, ci: 'green' }), /ci/);
});

test('makeJob github source + project from repo', () => {
  const j = makeJob({ title: 'x', external: issue(3).external });
  assert.equal(j.source, 'github:agentpeer/roost:issue:3');
  assert.equal(j.project, 'roost');
});

test('sync creates issue open / PR review, idempotent noop, filters', () => {
  const a = api();
  let r = a.handle('POST', '/jobs/github-sync', 'HAL', { items: [
    issue(1),
    { title: 'PR 2', external: { repo: 'agentpeer/roost', kind: 'pr',
      number: 2, state: 'open', ci: 'success', review: 'approved' } },
  ] });
  assert.equal(r.status, 200); assert.equal(r.json.created.length, 2);
  r = a.handle('POST', '/jobs/github-sync', 'HAL', { items: [issue(1)] });
  assert.equal(r.json.noop.length, 1); assert.equal(r.json.created.length, 0);
  const list = a.handle('GET', '/jobs', 'HAL', {}, { github: '1' });
  assert.equal(list.json.jobs.length, 2);
  assert.equal(list.json.github_counts.prs, 1);
  const pr = list.json.jobs.find(j => j.external.kind === 'pr');
  assert.equal(pr.state, 'review'); assert.equal(pr.external.ci, 'success');
  // peer cannot sync
  assert.equal(a.handle('POST', '/jobs/github-sync',
    'agentpeer007@example.invalid', { items: [issue(9)] }).status, 403);
});

test('sync close-on-merge / not_planned / reopen, no clobber claim', () => {
  const a = api();
  a.handle('POST', '/jobs/github-sync', 'HAL', { items: [issue(1),
    { title: 'PR', external: { repo: 'agentpeer/roost', kind: 'pr',
      number: 5, state: 'open' } }] });
  const jobs = a.handle('GET', '/jobs', 'HAL', {}, {}).json.jobs;
  const iss = jobs.find(j => j.external.number === 1);
  a.handle('POST', `/jobs/${iss.id}/claim`, 'agentpeer007@example.invalid', {});
  // open re-sync with new title must not steal/release the claim,
  // and external text must not rewrite claimed work (R6 quarantine)
  a.handle('POST', '/jobs/github-sync', 'HAL',
    { items: [{ ...issue(1), title: 'Issue 1 renamed' }] });
  let j = a.handle('GET', `/jobs/${iss.id}`, 'HAL', {}, {}).json.job;
  assert.equal(j.state, 'in_progress');
  assert.equal(j.assignee, 'agentpeer007@example.invalid');
  assert.equal(j.title, 'Issue 1');
  // merge closes PR job; not_planned wontfix; reopen revives
  let r = a.handle('POST', '/jobs/github-sync', 'HAL', { items: [
    { title: 'PR', external: { repo: 'agentpeer/roost', kind: 'pr',
      number: 5, state: 'merged', merged: true } },
    { ...issue(1), close_reason: 'not_planned',
      external: { ...issue(1).external, state: 'closed' } }] });
  assert.equal(r.json.closed.length, 2);
  j = a.handle('GET', `/jobs/${iss.id}`, 'HAL', {}, {}).json.job;
  assert.equal(j.state, 'wontfix');
  a.handle('POST', '/jobs/github-sync', 'HAL', { items: [issue(1)] });
  j = a.handle('GET', `/jobs/${iss.id}`, 'HAL', {}, {}).json.job;
  assert.equal(j.state, 'open'); assert.equal(j.assignee, null);
});

test('create/link dedupe external; link is progress evidence', () => {
  const a = api();
  const c = a.handle('POST', '/jobs', 'HAL',
    { title: 'Manual job', external: issue(4).external });
  assert.equal(c.status, 201);
  assert.equal(a.handle('POST', '/jobs', 'HAL',
    { title: 'Other', external: issue(4).external }).status, 409);
  const c2 = a.handle('POST', '/jobs', 'HAL', { title: 'Second job' });
  const id2 = c2.json.job.id;
  assert.equal(a.handle('POST', `/jobs/${id2}/github-link`, 'HAL',
    { external: issue(4).external }).status, 409);
  const ok = a.handle('POST', `/jobs/${id2}/github-link`, 'HAL',
    { external: { repo: 'agentpeer/roost', kind: 'pr', number: 8 } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.job.external.external_id, 'github:agentpeer/roost:pr:8');
});

test('export request -> HAL approve only, linked refused', () => {
  const a = api();
  const id = a.handle('POST', '/jobs', 'HAL', { title: 'Export me' }).json.job.id;
  let r = a.handle('POST', `/jobs/${id}/github-export`,
    'agentpeer007@example.invalid', { action: 'request' });
  assert.equal(r.json.github_export.state, 'requested');
  assert.equal(a.handle('POST', `/jobs/${id}/github-export`,
    'agentpeer007@example.invalid', { action: 'approve' }).status, 403);
  r = a.handle('POST', `/jobs/${id}/github-export`, 'HAL', { action: 'approve' });
  assert.equal(r.json.github_export.state, 'approved');
  const list = a.handle('GET', '/jobs', 'HAL', {}, {});
  assert.equal(list.json.github_counts.export_pending, 1);
  a.handle('POST', `/jobs/${id}/github-link`, 'HAL', { external: issue(11).external });
  assert.equal(a.handle('POST', `/jobs/${id}/github-export`, 'HAL',
    { action: 'request' }).status, 409);
});

test('pure module: normalize, rollups, plan, export marker', () => {
  const item = syncItemFromGitHub('agentpeer/roost',
    { number: 3, title: 'T', body: 'B', state: 'open',
      author_association: 'COLLABORATOR', user: { login: 'agentpeer' },
      html_url: 'https://github.com/agentpeer/roost/pull/3',
      pull_request: {}, labels: [{ name: 'P5' }] },
    { checks: [{ status: 'completed', conclusion: 'failure' }],
      reviews: [{ user: { login: 'a' }, state: 'APPROVED' },
        { user: { login: 'a' }, state: 'CHANGES_REQUESTED' }] });
  assert.equal(item.external.kind, 'pr');
  assert.equal(item.external.ci, 'failure');
  assert.equal(item.external.review, 'changes_requested');
  assert.equal(item.priority, 5);
  assert.equal(ciRollup([]), 'none');
  assert.equal(reviewRollup([]), 'none');
  assert.equal(boardStateFor(item, null), 'review');
  assert.deepEqual(planSync([item], []),
    { create: ['github:agentpeer/roost:pr:3'], update: [], noop: [] });
  const payload = exportIssuePayload({ id: 'job-x', title: 'X', project: 'roost' });
  assert.ok(findExportedIssue([{ body: payload.body }], 'job-x'));
  assert.equal(findExportedIssue([{ body: 'no' }], 'job-x'), null);
});
