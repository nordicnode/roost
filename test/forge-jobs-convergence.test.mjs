import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyJob, convergedState, planClaim,
  forgeLedgerView, planForgeSync } from '../pc-relay/forge-jobs-convergence.mjs';

test('classify: code vs non-code, explicit kind/tags win', () => {
  assert.equal(classifyJob({ title: 'Fix typing indicator relay splice' }), 'code');
  assert.equal(classifyJob({ title: 'Always-on host decision packet' }), 'non-code');
  assert.equal(classifyJob({ title: 'anything', kind: 'code' }), 'code');
  assert.equal(classifyJob({ title: 'Fix relay', tags: ['research'] }), 'non-code');
  assert.equal(classifyJob({ title: 'x', forge: { branch: 'agents/nine/x' } }), 'code');
});

test('converged state: forge wins for code, done needs landed_sha', () => {
  const job = { title: 'Fix relay', state: 'in_progress' };
  assert.equal(convergedState(job, { branch: 'b', state: 'review' }), 'in_review');
  assert.equal(convergedState(job, { branch: 'b', state: 'approved' }), 'approved');
  assert.equal(convergedState(job, { branch: 'b', state: 'queued' }), 'landing');
  assert.equal(convergedState(job, { branch: 'b', state: 'conflict' }), 'conflict');
  assert.equal(convergedState({ ...job, state: 'done' },
    { branch: 'b', state: 'review' }), 'in_review'); // Done·PARTIAL class
  assert.equal(convergedState({ ...job, state: 'done' },
    { branch: 'b', state: 'landed', landed_sha: 'abc' }), 'done');
  assert.equal(convergedState({ title: 'Host decision', state: 'done' }), 'done');
  assert.equal(convergedState({ title: 'x', state: 'pending_review' }),
    'pending_hal_review');
});

test('planClaim: code+scopes creates forge, non-code ledger, enforce refuses', () => {
  const code = { title: 'Fix relay', lease_epoch: 2 };
  assert.deepEqual(planClaim(code, { scopes: ['pc-relay/**'] }),
    { kind: 'code', forge: true, scopes: ['pc-relay/**'], epoch: 3 });
  assert.equal(planClaim({ title: 'Host decision' }).forge, false);
  assert.equal(planClaim(code).forge_missing, true);
  assert.equal(planClaim(code, { enforceForge: true }).refuse, true);
});

test('forgeLedgerView never carries fence token', () => {
  const v = forgeLedgerView({ branch: 'agents/hal/x', base_sha: 'a',
    head_sha: 'b', epoch: 1, scopes: ['x/**'], state: 'review',
    agent: 'HAL', fence_hash: 'secret', reviews: [] });
  assert.equal(v.branch, 'agents/hal/x');
  assert.equal(JSON.stringify(v).includes('secret'), false);
  assert.equal(forgeLedgerView({}), null);
});

test('planForgeSync mirrors submit/review/land', () => {
  assert.equal(planForgeSync('submit',
    { branch: 'b', head_sha: '123456789', files: ['a.mjs'] }).transition,
    'review');
  assert.equal(planForgeSync('review', { state: 'approved' }).patch_only, true);
  assert.equal(planForgeSync('review', { state: 'claimed' }).transition,
    'in_progress');
  const land = planForgeSync('land',
    { state: 'landed', landed_sha: 'a71be869ff', branch: 'b' });
  assert.equal(land.done, true);
  assert.match(land.note, /a71be869/);
  // Land attempt that did not land still mirrors (patch-only,
  // last_error/state truth) instead of silently diverging.
  assert.equal(planForgeSync('land', { state: 'approved' })
    .patch_only, true);
  assert.equal(planForgeSync('land', { state: 'conflict' })
    .transition, 'in_progress');
  assert.equal(planForgeSync('claim', { branch: 'b' }).patch_only, true);
  assert.equal(planForgeSync('push-patch', { branch: 'b' })
    .patch_only, true);
});
