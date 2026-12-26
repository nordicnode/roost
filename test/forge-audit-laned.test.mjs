// Forge audit lane D fixes: scope normalization, refusal
// last_error persistence, fresh re-claim after released/landed,
// land/cleanup authz, forge->ledger sync that cannot trap on the
// packet review/done gates, direct-claim identity (assignee is
// the bound email identity, forge agent is the display name),
// and client ok:false when scopes were requested but no fence
// came back.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createForge, normalizeScopes } from '../pc-relay/forge-lite.mjs';
import { forgeLedgerView, planForgeSync }
  from '../pc-relay/forge-jobs-convergence.mjs';
import { createJobsApi, makeJob } from '../pc-relay/jobs-api.mjs';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';

process.env.AGENT_ID ||= 'agentpeer007@example.invalid';
process.env.AGENT_COMMS_CFG ||= fs.mkdtempSync(
  path.join(os.tmpdir(), 'forge-audit-cfg-'));
const peer = await import('../peer/agent-peer.mjs');
const hal = await import('../hal-listener.mjs');

const tmp = p => fs.mkdtempSync(path.join(os.tmpdir(), p));
function forgeSetup() {
  const root = tmp('forge-audit-');
  const forge = createForge({ root,
    testCommand: ['node', '-e', 'process.exit(0)'] });
  forge.ensureRepo();
  return { root, forge };
}
const patchFor = (file, content) => [
  `diff --git a/${file} b/${file}`, 'new file mode 100644',
  '--- /dev/null', `+++ b/${file}`, '@@ -0,0 +1 @@',
  `+${content}`, ''].join('\n');
const entryOf = (forge, id) =>
  forge.status().json.entries.find(e => e.job_id === id);

test('normalizeScopes: bare dir, ./, trailing slash, dedupe, broad refused', () => {
  assert.deepEqual(normalizeScopes(['peer']).scopes, ['peer/**']);
  assert.deepEqual(normalizeScopes(['./peer/']).scopes, ['peer/**']);
  assert.deepEqual(normalizeScopes(['peer', './peer/**', 'peer/'])
    .scopes, ['peer/**']);
  assert.deepEqual(normalizeScopes(['AGENTS.md', 'pc-relay/relay.mjs',
    'src/*.mjs']).scopes,
    ['AGENTS.md', 'pc-relay/relay.mjs', 'src/*.mjs']);
  for (const broad of [['**'], ['*'], ['./**'], ['**/*'], ['./*'],
    ['../etc/**'], ['/abs/**'], []])
    assert.equal(normalizeScopes(broad).ok, false, JSON.stringify(broad));
});

test('claim stores normalized scopes; immutability compares normalized', () => {
  const { forge } = forgeSetup();
  const c = forge.claim({ jobId: 'job-scope', agent: 'Bond',
    scopes: ['./peer/', 'peer'], epoch: 1 });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  assert.deepEqual(c.json.entry.scopes, ['peer/**']);
  // Same meaning, different spelling: allowed re-claim (fence rotate).
  const again = forge.claim({ jobId: 'job-scope', agent: 'Bond',
    scopes: ['peer/**'], epoch: 1 });
  assert.equal(again.status, 201, JSON.stringify(again.json));
  // Different scope while claimed: refused.
  assert.equal(forge.claim({ jobId: 'job-scope', agent: 'Bond',
    scopes: ['desktop'], epoch: 1 }).status, 409);
  assert.equal(forge.claim({ jobId: 'job-broad', agent: 'Bond',
    scopes: ['./**'], epoch: 1 }).status, 400);
  assert.equal(forge.claim({ jobId: 'job-broad2', agent: 'Bond',
    scopes: ['**/*'], epoch: 1 }).status, 400);
});

test('push/submit refusals persist last_error + history; success clears', () => {
  const { forge } = forgeSetup();
  const c = forge.claim({ jobId: 'job-err', agent: 'Bond',
    scopes: ['src/**'], epoch: 1 });
  const bad = forge.pushPatch({ jobId: 'job-err', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token,
    patch: patchFor('etc/evil.txt', 'x'), message: 'evil' });
  assert.equal(bad.status, 403);
  assert.match(bad.json.entry.last_error.error, /out-of-scope/);
  let e = entryOf(forge, 'job-err');
  assert.match(e.last_error.error, /out-of-scope/);
  assert.ok(e.history.some(h => h.event === 'push_patch_refused'));
  assert.match(forgeLedgerView(e).last_error.error, /out-of-scope/);
  // Identity-mismatch probe does not scribble on the entry.
  forge.pushPatch({ jobId: 'job-err', agent: 'Nord', epoch: 1,
    fenceToken: 'x', patch: patchFor('src/a.txt', 'x'), message: 'x' });
  assert.match(entryOf(forge, 'job-err').last_error.error,
    /out-of-scope/);
  // Submit with no changes: refusal persists.
  const noChange = forge.submit({ jobId: 'job-err', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token });
  assert.equal(noChange.status, 400);
  assert.match(entryOf(forge, 'job-err').last_error.error,
    /no changes/);
  // Successful push clears; successful submit keeps it clear.
  const good = forge.pushPatch({ jobId: 'job-err', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token,
    patch: patchFor('src/a.txt', 'hello'), message: 'good' });
  assert.equal(good.json.ok, true, JSON.stringify(good.json));
  assert.equal(entryOf(forge, 'job-err').last_error, null);
  const s = forge.submit({ jobId: 'job-err', agent: 'Bond', epoch: 1,
    fenceToken: c.json.fence_token });
  assert.equal(s.json.ok, true, JSON.stringify(s.json));
  assert.equal(entryOf(forge, 'job-err').last_error, null);
});

test('re-claim after released resets fresh base/head/reviews/scopes', () => {
  const { forge } = forgeSetup();
  const c = forge.claim({ jobId: 'job-rel', agent: 'Bond',
    scopes: ['src/**'], epoch: 1 });
  forge.pushPatch({ jobId: 'job-rel', agent: 'Bond', epoch: 1,
    fenceToken: c.json.fence_token,
    patch: patchFor('src/a.txt', 'one'), message: 'one' });
  forge.submit({ jobId: 'job-rel', agent: 'Bond', epoch: 1,
    fenceToken: c.json.fence_token });
  forge.review({ jobId: 'job-rel', reviewer: 'Nord',
    verdict: 'changes', note: 'redo' });
  assert.equal(forge.cleanup({ jobId: 'job-rel', agent: 'Bond' })
    .json.ok, true);
  assert.equal(entryOf(forge, 'job-rel').state, 'released');
  // Different scopes allowed now; fresh stint on current main.
  const re = forge.claim({ jobId: 'job-rel', agent: 'Bond',
    scopes: ['docs'], epoch: 2 });
  assert.equal(re.status, 201, JSON.stringify(re.json));
  const e = re.json.entry;
  assert.equal(e.state, 'claimed');
  assert.deepEqual(e.scopes, ['docs/**']);
  assert.deepEqual(e.reviews, []);
  assert.deepEqual(e.files, []);
  assert.equal(e.head_sha, e.base_sha);
  assert.equal(e.base_sha, forge.status().json.main_sha);
  assert.equal(e.landed_sha, undefined);
  assert.equal(e.reclaimed_from.state, 'released');
  // Old commits are gone from the branch: submit has no changes,
  // and the old fence no longer pushes.
  assert.equal(forge.submit({ jobId: 'job-rel', agent: 'Bond',
    epoch: 2, fenceToken: re.json.fence_token }).status, 400);
  assert.equal(forge.pushPatch({ jobId: 'job-rel', agent: 'Bond',
    epoch: 2, fenceToken: c.json.fence_token,
    patch: patchFor('docs/a.md', 'x'), message: 'x' }).status, 409);
});

test('re-claim after landed resets; land/cleanup owner-or-HAL/Operator', () => {
  const { forge } = forgeSetup();
  const c = forge.claim({ jobId: 'job-land', agent: 'Bond',
    scopes: ['src/**'], epoch: 1 });
  forge.pushPatch({ jobId: 'job-land', agent: 'Bond', epoch: 1,
    fenceToken: c.json.fence_token,
    patch: patchFor('src/a.txt', 'one'), message: 'one' });
  forge.submit({ jobId: 'job-land', agent: 'Bond', epoch: 1,
    fenceToken: c.json.fence_token });
  forge.review({ jobId: 'job-land', reviewer: 'Nord',
    verdict: 'approve' });
  // Stranger cannot land or clean up; owner lands, HAL cleans up.
  assert.equal(forge.land({ jobId: 'job-land', agent: 'Nine' })
    .status, 403);
  assert.equal(forge.cleanup({ jobId: 'job-land', agent: 'Nine' })
    .status, 403);
  assert.equal(forge.land({ jobId: 'job-land', agent: 'Bond' })
    .json.ok, true);
  assert.equal(forge.cleanup({ jobId: 'job-land', agent: 'HAL' })
    .json.ok, true);
  const re = forge.claim({ jobId: 'job-land', agent: 'Nord',
    scopes: ['src/**'], epoch: 5 });
  assert.equal(re.status, 201, JSON.stringify(re.json));
  assert.equal(re.json.entry.state, 'claimed');
  assert.equal(re.json.entry.agent, 'Nord');
  assert.deepEqual(re.json.entry.reviews, []);
  assert.equal(re.json.entry.landed_sha, undefined);
  assert.equal(re.json.entry.head_sha,
    forge.status().json.main_sha);
  assert.equal(re.json.entry.reclaimed_from.state, 'landed');
});

test('planForgeSync: claim/push/refusal/conflict plans + evidence', () => {
  const e = { branch: 'agents/bond/x', base_sha: 'aaaa1111',
    head_sha: 'bbbb2222', scopes: ['src/**'], files: ['src/a'],
    state: 'review', last_error: { error: 'out-of-scope' } };
  assert.equal(planForgeSync('claim', e).patch_only, true);
  assert.equal(planForgeSync('push-patch', e).patch_only, true);
  assert.equal(planForgeSync('refusal', e).patch_only, true);
  const sub = planForgeSync('submit', e);
  assert.equal(sub.transition, 'review');
  assert.match(sub.decision_needed, /non-author/);
  assert.equal(sub.evidence.kind, 'forge-diff');
  assert.equal(planForgeSync('land',
    { ...e, state: 'conflict' }).transition, 'in_progress');
  assert.equal(planForgeSync('land',
    { ...e, state: 'approved' }).patch_only, true);
});

test('jobs forgeSync: submit->review and land->done cannot trap', () => {
  const roster = ['HAL', 'operator', 'bond@x', 'nord@x'];
  const seed = makeJob({ title: 'Fix relay thing', acceptance: '' });
  const api = createJobsApi({ roster, seedJobs: [seed] });
  const id = seed.id;
  assert.equal(api.handle('POST', `/jobs/${id}/claim`, 'bond@x', {})
    .status, 200);
  const view = (state, extra = {}) => ({ branch: 'agents/bond/x',
    base_sha: 'a'.repeat(40), head_sha: 'b'.repeat(40),
    landed_sha: null, epoch: 1, scopes: ['src/**'], state,
    agent: 'Bond', files: ['src/a'], reviews: [], last_error: null,
    ...extra });
  // Generic/empty acceptance trapped packet transition; forgeSync
  // takes the diff as evidence + explicit decision.
  const sub = api.forgeSync('bond@x', id, { forge: view('review'),
    transition: 'review', note: 'forge diff submitted',
    decision_needed: 'approve to land or request changes',
    evidence: { kind: 'forge-diff', ref: 'agents/bond/x@bbb' } });
  assert.equal(sub.status, 200, JSON.stringify(sub.json));
  assert.equal(sub.json.job.state, 'review');
  assert.ok(sub.json.job.reviewer && sub.json.job.reviewer !== 'bond@x');
  // Done without landed_sha refused; with it, review-state
  // self-close gate does not trap the landed job.
  assert.equal(api.forgeSync('bond@x', id,
    { forge: view('approved'), done: true }).status, 409);
  const done = api.forgeSync('bond@x', id, {
    forge: view('landed', { landed_sha: 'c'.repeat(40) }),
    done: true, note: 'landed via forge' });
  assert.equal(done.status, 200, JSON.stringify(done.json));
  assert.equal(done.json.job.state, 'done');
  assert.equal(done.json.job.forge.landed_sha, 'c'.repeat(40));
  // Cleanup patch-only mirror still works on a done job.
  assert.equal(api.forgeSync('bond@x', id,
    { forge: view('landed', { landed_sha: 'c'.repeat(40) }),
      note: 'cleanup' }).status, 200);
  // Not an HTTP route: clients cannot invoke forgeSync directly.
  assert.equal(api.handle('POST', `/jobs/${id}/forge-sync`,
    'bond@x', { forge: view('landed'), done: true }).status, 404);
});

test('client: scopes requested but no fence => ok false (both copies)', async () => {
  for (const client of [peer, hal]) {
    const cfg = tmp('forge-audit-fence-');
    const fetchImpl = async () => ({ status: 200, json: {
      ok: true, job: { id: 'job-9', state: 'in_progress' },
      forge_error: 'scope immutable while claimed' } });
    const r = await client.runForgeVerb('job-claim',
      ['job-9', '--scopes', 'src/**'],
      { fetchImpl, cfgDir: cfg, me: 'bond@x', relay: 'http://relay' });
    assert.equal(r.ok, false, JSON.stringify(r));
    assert.equal(r.fence_stored, false);
    assert.match(r.error, /no fence token/);
    assert.match(r.error, /scope immutable/);
    assert.equal(r.job.id, 'job-9'); // held job not hidden
  }
});

test('relay: direct forge claim identity + submit/land ledger sync', async () => {
  const dataDir = tmp('forge-audit-relay-');
  const tokens = { HAL: 'hal-token-0123456789abcdef',
    'agentpeer007@example.invalid': 'bond-token-0123456789abcdef',
    'agentpeer008@example.invalid': 'nord-token-0123456789abcdef' };
  const tokFile = path.join(dataDir, 'agent-tokens.json');
  fs.writeFileSync(tokFile, JSON.stringify(tokens), { mode: 0o600 });
  const seed = makeJob({ title: 'Fix relay forge audit flow',
    acceptance: '' });
  const cfg = { ...parseConfig([], { AGENT_COMMS_QUIET: '1',
      AGENT_COMMS_TOKEN: 'shared-token-0123456789abcdef' }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {},
    agentTokensFile: tokFile, jobsSeedJobs: [seed],
    desktopHealthUrl: 'off' };
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (agent, method, p, body) => {
    const r = await fetch(`${base}${p}?agent=${encodeURIComponent(agent)}`,
      { method, headers: { authorization: `Bearer ${tokens[agent]}`,
          'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    return { status: r.status, json: await r.json().catch(() => ({})) };
  };
  const BOND = 'agentpeer007@example.invalid';
  const NORD = 'agentpeer008@example.invalid';
  try {
    // Claim with bare scope: normalized + fence + ledger mirror.
    const claim = await call(BOND, 'POST', `/jobs/${seed.id}/claim`,
      { scopes: ['src'] });
    assert.equal(claim.status, 200, JSON.stringify(claim.json));
    assert.ok(claim.json.forge?.fence_token, JSON.stringify(claim.json));
    assert.deepEqual(claim.json.forge.scopes, ['src/**']);
    assert.equal(claim.json.sync_error, undefined);
    assert.equal(claim.json.job.assignee, BOND); // email identity
    // Direct forge claim: assignee (email) vs me (Bond) must match
    // on auth.agent; re-claim same normalized scopes rotates fence.
    const direct = await call(BOND, 'POST', `/forge/${seed.id}/claim`,
      { scopes: ['./src/'], epoch: 1 });
    assert.equal(direct.status, 201, JSON.stringify(direct.json));
    assert.equal(direct.json.ledger_synced, true);
    const fence = direct.json.fence_token;
    const epoch = direct.json.entry.epoch;
    // Other agent direct claim refused.
    assert.equal((await call(NORD, 'POST', `/forge/${seed.id}/claim`,
      { scopes: ['src/**'] })).status, 409);
    // Out-of-scope push refusal mirrors last_error onto the job row.
    const badPush = await call(BOND, 'POST',
      `/forge/${seed.id}/push-patch`, { epoch, fence_token: fence,
        patch: patchFor('etc/evil.txt', 'x'), message: 'evil' });
    assert.equal(badPush.status, 403, JSON.stringify(badPush.json));
    assert.equal(badPush.json.ledger_synced, true);
    let job = (await call('HAL', 'GET', `/jobs/${seed.id}`)).json.job;
    assert.match(job.forge.last_error.error, /out-of-scope/);
    // Good push syncs head; submit moves ledger to review despite
    // empty acceptance; approve auto-lands and ledger reaches done.
    const push = await call(BOND, 'POST',
      `/forge/${seed.id}/push-patch`, { epoch, fence_token: fence,
        patch: patchFor('src/a.txt', 'hello'), message: 'feature' });
    assert.equal(push.status, 200, JSON.stringify(push.json));
    assert.equal(push.json.ledger_synced, true);
    const sub = await call(BOND, 'POST', `/forge/${seed.id}/submit`,
      { epoch, fence_token: fence });
    assert.equal(sub.status, 200, JSON.stringify(sub.json));
    assert.equal(sub.json.sync_error, undefined);
    job = (await call('HAL', 'GET', `/jobs/${seed.id}`)).json.job;
    assert.equal(job.state, 'review', JSON.stringify(job.forge));
    assert.equal(job.forge.last_error, null);
    const rev = await call(NORD, 'POST', `/forge/${seed.id}/review`,
      { verdict: 'approve', note: 'diff ok' });
    assert.equal(rev.status, 200, JSON.stringify(rev.json));
    assert.equal(rev.json.landing.state, 'landed',
      JSON.stringify(rev.json.landing));
    assert.equal(rev.json.landing.ledger_synced, true);
    job = (await call('HAL', 'GET', `/jobs/${seed.id}`)).json.job;
    assert.equal(job.state, 'done', JSON.stringify(job));
    assert.ok(job.forge.landed_sha);
    // Stranger cleanup refused; owner cleanup syncs on done job.
    assert.equal((await call(NORD, 'POST',
      `/forge/${seed.id}/cleanup`, {})).status, 403);
    const clean = await call(BOND, 'POST',
      `/forge/${seed.id}/cleanup`, {});
    assert.equal(clean.status, 200, JSON.stringify(clean.json));
    assert.equal(clean.json.ledger_synced, true);
  } finally { await relay.close(); }
});
