// Roost R6 wave4 lane T — e2e verify harness (in-process only).
//
// Exercises feasible R6 paths end to end across module boundaries:
//   C1 protected paths/import, jobs server-owned/spine/binding/deps/
//   rollup, forge rename/symlink/sync guard, research packet
//   https/seat binding, team-features help/pair/decision/standup,
//   reply-ledger clock, Android XSS renderer extraction.
//
// Classification: plain tests must PASS (a failure is a real R6
// defect, named exactly). OWED items are `todo` probes asserting
// the desired end state — they fail inside todo today and flip
// visible the moment the owed wiring lands — plus one `skip` for
// live proof that cannot run in-process. No production code here.
//
// Run: node --test test/r6-e2e-verify.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync,
  existsSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRelay, parseConfig, DEFAULT_ROSTER,
  isProtectedSharedPath, canWriteProtectedShared }
  from '../pc-relay/relay.mjs';
import { createJobsApi, makeJob } from '../pc-relay/jobs-api.mjs';
import { createForge, CANONICAL_SURFACES }
  from '../pc-relay/forge-lite.mjs';
import { httpsSourceUrl, launchResearch, submitPacketShared,
  planView, agentId } from '../pc-relay/research-api.mjs';
import * as swarm from '../src/research-swarm.mjs';
import { REVIEW_CHECKS, validateReviewPacket, makeReviewRequest,
  approveReview, pairNavigator, routeHelpRequest, settleHelp,
  buildStandupDigest, heartbeatRelaxationGate, renderStandupDigest,
  makeDecisionRfc, SealedPositions, decisionOutcome, pinDecision }
  from '../src/team-features.mjs';
import { ledgerEntryFor, clampClientTs, pruneLedger, sweepLedger,
  recordPublish, ledgerSummary, ledgerView, LEDGER_DEADLINE_MS,
  LEDGER_MAX_OPEN_PER_SENDER, LEDGER_CLIENT_TS_SKEW_MS }
  from '../pc-relay/reply-ledger.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const readRepo = p => readFileSync(join(HERE, '..', p), 'utf8');
const tmpDirs = [];
const tmp = p => { const d = mkdtempSync(join(tmpdir(), p));
  tmpDirs.push(d); return d; };
after(() => { for (const d of tmpDirs)
  rmSync(d, { recursive: true, force: true }); });

// ---------------------------------------------------------------- C1
const PEER = 'agentpeer0011@example.invalid'; // Wren seat
const TOKENS = {
  HAL: 'test-hal-token-0123456789abcdef',
  operator: 'test-operator-token-0123456789abcde',
  publisher: 'test-publisher-token-0123456789a',
  [PEER]: 'test-peer-token-0123456789abcdef',
};
const LEGACY = 'test-legacy-shared-token-0123456';

async function startRelay() {
  const dataDir = tmp('r6-e2e-relay-');
  const tokensFile = join(dataDir, 'agent-tokens.json');
  writeFileSync(tokensFile, JSON.stringify(TOKENS), { mode: 0o600 });
  chmodSync(tokensFile, 0o600);
  const cfg = { ...parseConfig([], {
      AGENT_COMMS_TOKEN: LEGACY, AGENT_COMMS_QUIET: '1' }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {},
    roster: [...DEFAULT_ROSTER, 'publisher'],
    agentTokensFile: tokensFile };
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, { method = 'GET', body, token, raw } = {}) => {
    const res = await fetch(base + path, { method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(body !== undefined
          ? { 'content-type': 'application/json' } : {}) },
      body: raw ?? (body !== undefined ? JSON.stringify(body) : undefined) });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };
  const put = (agent, token, path, content = 'x') => call(
    `/shared/file?agent=${encodeURIComponent(agent)}`
      + `&path=${encodeURIComponent(path)}`,
    { method: 'PUT', token, raw: Buffer.from(content) });
  return { relay, call, put, dataDir };
}

test('r6-e2e C1 pure: protected-path + writer classification', () => {
  for (const p of ['canonical/manifest.json', 'canonical',
    'src/research-swarm.mjs', 'pc-relay/relay.mjs',
    'peer/agent-peer.mjs', 'tools/publish-canonical.mjs',
    'AGENTS.md', 'shared:src/x.mjs', 'shared:AGENTS.md'])
    assert.equal(isProtectedSharedPath(p), true, p);
  for (const p of ['notes/a.txt', 'research/plan.json',
    'canonicalx/a', 'srcx/a', 'AGENTS.md.bak',
    'desktop/agent-room.mjs', '', null, 42])
    assert.equal(isProtectedSharedPath(p), false, String(p));
  for (const a of ['HAL', 'operator', 'publisher'])
    assert.equal(canWriteProtectedShared(a), true, a);
  for (const a of [PEER, 'agentpeer007@example.invalid', null, ''])
    assert.equal(canWriteProtectedShared(a), false, String(a));
});

test('r6-e2e C1 live relay: peer protected PUT 403, bound HAL 200, '
  + 'legacy asserted-HAL 403, peer unprotected 200 + read open',
async () => {
  const { relay, call, put, dataDir } = await startRelay();
  try {
    for (const p of ['canonical/manifest.json',
      'src/research-swarm.mjs', 'pc-relay/relay.mjs',
      'peer/agent-peer.mjs', 'tools/publish-canonical.mjs',
      'AGENTS.md']) {
      const r = await put(PEER, TOKENS[PEER], p, 'evil');
      assert.equal(r.status, 403, p);
      assert.equal(r.json.code, 'protected_path', p);
      const landed = join(dataDir, 'shared', ...p.split('/'));
      assert.ok(!existsSync(landed)
        || readFileSync(landed, 'utf8') !== 'evil',
        `peer write landed: ${p}`);
    }
    assert.equal((await put(PEER, TOKENS[PEER], 'notes/ok.txt', 'hi'))
      .status, 200);
    assert.equal((await put('HAL', TOKENS.HAL,
      'canonical/probe.txt', 'hal')).status, 200);
    // Legacy shared token asserting HAL is not a bound identity;
    // peer token asserting HAL is an identity mismatch. Both 403.
    const legacy = await put('HAL', LEGACY, 'canonical/evil.txt', 'evil');
    assert.equal(legacy.status, 403);
    assert.equal(legacy.json.code, 'protected_path');
    assert.ok(!existsSync(join(dataDir, 'shared', 'canonical',
      'evil.txt')));
    assert.equal((await put('HAL', TOKENS[PEER],
      'canonical/evil2.txt', 'evil')).status, 403);
    // Reads of protected paths stay roster-wide.
    const got = await call(
      `/shared/file?agent=${encodeURIComponent(PEER)}`
        + '&path=canonical%2Fprobe.txt', { token: TOKENS[PEER] });
    assert.equal(got.status, 200);
    assert.equal(got.text, 'hal');
  } finally { await relay.close(); }
});

test('r6-e2e C1 import: planted shared research-swarm never imported',
  async () => {
    const { relay, call, dataDir } = await startRelay();
    try {
      const marker = join(dataDir, 'shared-swarm-imported.marker');
      const plantDir = join(dataDir, 'shared', 'src');
      mkdirSync(plantDir, { recursive: true });
      writeFileSync(join(plantDir, 'research-swarm.mjs'),
        `import { writeFileSync } from 'node:fs';\n`
        + `writeFileSync(${JSON.stringify(marker)}, 'pwned');\n`
        + 'export const planResearch = () => '
        + '{ throw new Error("evil"); };\n');
      const r = await call('/research/preview', { method: 'POST',
        token: TOKENS.HAL, body: {
          question: 'Why are agent replies late and what fixes it?',
          intent: 'codebase', depth: 2, action: true } });
      assert.equal(r.status, 200, JSON.stringify(r.json).slice(0, 200));
      assert.ok(r.json.plan && r.json.seats?.length >= 3,
        JSON.stringify(r.json).slice(0, 300));
      assert.ok(!existsSync(marker),
        'shared/src/research-swarm.mjs was imported');
      // Source pin: repo-relative import only, no sharedDir import,
      // no eval/spawn in the relay.
      const src = readRepo('pc-relay/relay.mjs');
      assert.ok(src.includes(
        "new URL('../src/research-swarm.mjs', import.meta.url)"));
      assert.ok(!/import\([^)]*sharedDir/.test(src));
      assert.ok(!/\beval\s*\(|new Function|child_process/.test(src));
    } finally { await relay.close(); }
  });

// -------------------------------------------------------------- jobs
const A = 'bond@test', B = 'nord@test';
const jobsApi = (opts = {}) => createJobsApi({
  roster: ['HAL', 'operator', A, B],
  seedJobs: [{ ...makeJob({ title: 'Seed job', priority: 3 }, 1000) }],
  now: () => 10_000, ...opts });

test('r6-e2e jobs server-owned: forge/forge_missing/external/kind '
  + 'client writes refused, no mutation', () => {
  const a = jobsApi();
  const id = 'job-seed-job';
  for (const who of [A, 'HAL', 'operator'])
    for (const body of [{ forge_missing: false },
        { forge: { branch: 'agents/x', landed_sha: 'abc1234' } }]) {
      const r = a.handle('PATCH', `/jobs/${id}`, who, body);
      assert.equal(r.status, 403, `${who} ${JSON.stringify(body)}`);
      assert.match(r.json.error, /server-owned/);
    }
  // Peer cannot mint forge state or an external link at create;
  // HAL external is the one allowed path and derives its id.
  assert.equal(a.handle('POST', '/jobs', A,
    { title: 'Mint forge', forge: { branch: 'x' } }).status, 403);
  assert.equal(a.handle('POST', '/jobs', A, { title: 'Peer external',
    external: { repo: 'agentpeer/roost', kind: 'pr', number: 7 } })
    .status, 403);
  const ext = a.handle('POST', '/jobs', 'HAL', { title: 'HAL external',
    external: { repo: 'agentpeer/roost', kind: 'pr', number: 7 } });
  assert.equal(ext.status, 201, JSON.stringify(ext.json));
  assert.equal(ext.json.job.external.external_id,
    'github:agentpeer/roost:pr:7');
  // Peer re-kind after create is a gate dodge: refused. Explicit
  // kind at create is the only peer path; invalid kind 400.
  const rek = a.handle('PATCH', `/jobs/${id}`, A, { kind: 'research' });
  assert.equal(rek.status, 403);
  assert.match(rek.json.error, /triage/);
  assert.equal(a.handle('POST', '/jobs', A,
    { title: 'Bad kind', kind: 'non-code' }).status, 400);
  const minted = a.handle('POST', '/jobs', A,
    { title: 'Mint kind', kind: 'research' });
  assert.equal(minted.status, 201);
  assert.equal(minted.json.job.kind_source, 'explicit');
  const after = a.handle('GET', `/jobs/${id}`, A).json.job;
  assert.equal(after.forge, undefined);
  assert.equal(after.kind, null); // untriaged, never title-inferred
  assert.equal(after.detail, ''); // refused PATCHes mutated nothing
});

test('r6-e2e jobs spine: parent/crew/thread/artifacts/acceptance '
  + '+ children rollup 2/2 + filters', () => {
  const a = jobsApi();
  const parent = a.handle('POST', '/jobs', 'HAL', {
    title: 'R6 e2e research parent', kind: 'research', priority: 1,
    goal_id: 'goal-r6-e2e', plan_path: 'research/plan.md',
    thread: { channel: '#roost-dev', root_msg_id: 'msg-1' },
    crew: [{ agent: A, role: 'lead' }, B, { agent: A, role: 'lead' }],
    artifacts: ['research/out.md',
      { path: 'research/data.json', kind: 'data', label: 'data' }],
    acceptance: ['plan posted', 'seats bound'] });
  assert.equal(parent.status, 201, JSON.stringify(parent.json));
  const pj = parent.json.job;
  assert.equal(pj.thread.channel, 'roost-dev');
  assert.deepEqual(pj.crew, [{ agent: A, role: 'lead' },
    { agent: B, role: 'member' }]); // deduped
  assert.deepEqual(pj.acceptance_list, ['plan posted', 'seats bound']);
  assert.equal(pj.acceptance, 'plan posted\nseats bound');
  assert.equal(pj.children_total, 0);
  const kid1 = a.handle('POST', '/jobs', A, {
    title: 'R6 e2e child one', kind: 'research', parent_id: pj.id,
    acceptance: 'seat report posted; sources cited' }).json.job;
  const kid2 = a.handle('POST', '/jobs', B, {
    title: 'R6 e2e child two', parent_id: pj.id }).json.job;
  assert.deepEqual(kid1.acceptance_list,
    ['seat report posted', 'sources cited']);
  // Parent validation: unknown / self / cycle all 400.
  assert.equal(a.handle('POST', '/jobs', A,
    { title: 'Orphan', parent_id: 'job-nope' }).status, 400);
  assert.equal(a.handle('PATCH', `/jobs/${pj.id}`, 'HAL',
    { parent_id: pj.id }).status, 400);
  assert.equal(a.handle('PATCH', `/jobs/${pj.id}`, 'HAL',
    { parent_id: kid2.id }).status, 400);
  // Complete both children; rollup and filters reflect it.
  a.handle('POST', `/jobs/${kid1.id}/claim`, A);
  a.handle('POST', `/jobs/${kid1.id}/done`, A, { note: 'done one' });
  a.handle('POST', `/jobs/${kid2.id}/claim`, B);
  a.handle('POST', `/jobs/${kid2.id}/done`, B, { note: 'done two' });
  const pv = a.handle('GET', `/jobs/${pj.id}`, A).json.job;
  assert.equal(pv.children_total, 2);
  assert.equal(pv.children_done, 2);
  assert.deepEqual([...pv.children_ids].sort(),
    [kid1.id, kid2.id].sort());
  assert.equal(a.handle('GET', '/jobs', A, {},
    { parent_id: pj.id }).json.jobs.length, 2);
  assert.equal(a.handle('GET', '/jobs', A, {},
    { goal_id: 'goal-r6-e2e' }).json.jobs[0].id, pj.id);
  assert.ok(a.handle('GET', '/jobs', A, {}, { kind: 'research' })
    .json.jobs.some(j => j.id === pj.id));
});

test('r6-e2e jobs binding+deps: bound seat gating, deps_unmet, '
  + 'dep done unlocks bound pull', () => {
  const a = jobsApi();
  // A peer cannot pin work on a victim; HAL binding is the path.
  assert.equal(a.handle('POST', '/jobs', A, { title: 'Pin victim',
    binding: { agent: B, reason: 'nope' } }).status, 403);
  const parent = a.handle('POST', '/jobs', 'HAL', {
    title: 'R6 e2e binding parent', kind: 'research',
    priority: 1 }).json.job;
  const dep = a.handle('POST', '/jobs', A, {
    title: 'R6 e2e dep child', parent_id: parent.id,
    priority: 4 }).json.job;
  const bound = a.handle('POST', '/jobs', 'HAL', {
    title: 'R6 e2e bound seat', kind: 'research', priority: 5,
    parent_id: parent.id, deps: [dep.id],
    binding: { agent: B, reason: 'research launch seat',
      until: 1_000_000 } });
  assert.equal(bound.status, 201, JSON.stringify(bound.json));
  const bid = bound.json.job.id;
  assert.equal(bound.json.job.binding_state.active, true);
  // Non-bound claim refused; bound claim refused only by deps,
  // with the unmet ids named.
  assert.equal(a.handle('POST', `/jobs/${bid}/claim`, A).status, 409);
  const blocked = a.handle('POST', `/jobs/${bid}/claim`, B);
  assert.equal(blocked.status, 409);
  assert.deepEqual(blocked.json.deps_unmet, [dep.id]);
  // Pull: A is served the dep (bound job skipped for A), completes
  // it, then B's pull serves the bound seat first.
  const pullA = a.handle('POST', '/jobs/pull', A);
  assert.equal(pullA.json.job.id, dep.id);
  a.handle('POST', `/jobs/${dep.id}/done`, A, { note: 'dep done' });
  const pullB = a.handle('POST', '/jobs/pull', B);
  assert.equal(pullB.json.job.id, bid);
  assert.equal(pullB.json.job.assignee, B);
  a.handle('POST', `/jobs/${bid}/done`, B, { note: 'seat done' });
  const pv = a.handle('GET', `/jobs/${parent.id}`, A).json.job;
  assert.equal(pv.children_done, 2);
  assert.equal(pv.children_total, 2);
});

// ------------------------------------------------------------- forge
const git = (args, cwd) => execFileSync('git', args,
  { cwd, encoding: 'utf8' }).trim();
const surfaceFiles = (overrides = {}) => CANONICAL_SURFACES.map(p => ({
  path: p,
  content: overrides[p] ?? (p === 'peer/agent-peer.mjs'
    ? '// canonical peer\n// line two\n' : `// canonical ${p}\n`) }));
function forgeSetup() {
  const root = tmp('r6-e2e-forge-');
  const forge = createForge({ root });
  forge.ensureRepo();
  assert.equal(forge.syncCanonical({ files: surfaceFiles() }).json.ok,
    true);
  return { root, forge };
}
const mainFile = (forge, p) => git(
  ['--git-dir', forge.bare, 'show', `refs/heads/main:${p}`]);

test('r6-e2e forge rename: out-of-scope source into scope refused, '
  + 'both sides named, worktree rolled back', () => {
  const { forge } = forgeSetup();
  const c = forge.claim({ jobId: 'job-e2e-rename', agent: 'Bond',
    scopes: ['peer/**'], epoch: 1 });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  const patch = [
    'diff --git a/desktop/agent-room.mjs b/peer/agent-room.mjs',
    'similarity index 100%',
    'rename from desktop/agent-room.mjs',
    'rename to peer/agent-room.mjs', ''].join('\n');
  const r = forge.pushPatch({ jobId: 'job-e2e-rename', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token, patch,
    message: 'sneaky rename' });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.ok(r.json.files.includes('desktop/agent-room.mjs'),
    JSON.stringify(r.json.files));
  assert.equal(git(['status', '--porcelain'], c.json.worktree_path), '');
  assert.ok(existsSync(
    join(c.json.worktree_path, 'desktop/agent-room.mjs')));
  const entry = forge.status().json.entries
    .find(e => e.job_id === 'job-e2e-rename');
  assert.equal(entry.head_sha, entry.base_sha);
});

test('r6-e2e forge symlink+gitlink: push-patch modes 120000/160000 '
  + 'refused, nothing in worktree', () => {
  const { forge } = forgeSetup();
  const c = forge.claim({ jobId: 'job-e2e-link', agent: 'Bond',
    scopes: ['peer/**'], epoch: 1 });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  const symlinkPatch = [
    'diff --git a/peer/link b/peer/link', 'new file mode 120000',
    'index 0000000..1234567', '--- /dev/null', '+++ b/peer/link',
    '@@ -0,0 +1 @@', '+/etc/passwd',
    '\\ No newline at end of file', ''].join('\n');
  const r = forge.pushPatch({ jobId: 'job-e2e-link', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token, patch: symlinkPatch,
    message: 'link' });
  assert.equal(r.status, 403, JSON.stringify(r.json));
  assert.match(r.json.error, /120000\/160000/);
  assert.ok(!existsSync(join(c.json.worktree_path, 'peer/link')));
  const gitlinkPatch = [
    'diff --git a/peer/sub b/peer/sub', 'new file mode 160000',
    'index 0000000..1234567', '--- /dev/null', '+++ b/peer/sub',
    '@@ -0,0 +1 @@',
    '+Subproject commit 1234567890abcdef1234567890abcdef12345678',
    ''].join('\n');
  const r2 = forge.pushPatch({ jobId: 'job-e2e-link', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token, patch: gitlinkPatch,
    message: 'gitlink' });
  assert.equal(r2.status, 403, JSON.stringify(r2.json));
  assert.match(r2.json.error, /120000\/160000/);
  assert.equal(git(['status', '--porcelain'], c.json.worktree_path), '');
});

test('r6-e2e forge sync guard: stale canonical after landing '
  + 'refused 409, dry-run names it, folded canonical allowed', () => {
  const { forge } = forgeSetup();
  const c = forge.claim({ jobId: 'job-e2e-land', agent: 'Bond',
    scopes: ['peer/**'], epoch: 1 });
  assert.equal(c.status, 201, JSON.stringify(c.json));
  const patch = [
    'diff --git a/peer/agent-peer.mjs b/peer/agent-peer.mjs',
    '--- a/peer/agent-peer.mjs', '+++ b/peer/agent-peer.mjs',
    '@@ -1,2 +1,3 @@', ' // canonical peer',
    '+// landed line', ' // line two', ''].join('\n');
  assert.equal(forge.pushPatch({ jobId: 'job-e2e-land', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token, patch,
    message: 'landed line' }).json.ok, true);
  assert.equal(forge.submit({ jobId: 'job-e2e-land', agent: 'Bond',
    epoch: 1, fenceToken: c.json.fence_token }).json.ok, true);
  assert.equal(forge.review({ jobId: 'job-e2e-land', reviewer: 'Nord',
    verdict: 'approve' }).json.ok, true);
  const landed = forge.land({ jobId: 'job-e2e-land' });
  assert.equal(landed.json.ok, true, JSON.stringify(landed.json));
  const landedMain = landed.json.main_sha;
  const landedContent =
    '// canonical peer\n// landed line\n// line two\n';
  assert.equal(mainFile(forge, 'peer/agent-peer.mjs') + '\n',
    landedContent);
  // Stale (pre-landing) canonical would revert the landing.
  const dry = forge.syncCanonical({ files: surfaceFiles(),
    dryRun: true });
  assert.equal(dry.json.would_refuse, true);
  assert.equal(dry.json.guard.unrepresented[0].job_id, 'job-e2e-land');
  assert.equal(dry.json.guard.unrepresented[0].sha, landedMain);
  const r = forge.syncCanonical({ files: surfaceFiles(), by: 'HAL' });
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.match(r.json.error, /revert landed work/);
  assert.equal(forge.status().json.main_sha, landedMain);
  assert.match(mainFile(forge, 'peer/agent-peer.mjs'), /landed line/);
  // Folded canonical (landing represented) syncs clean.
  const folded = forge.syncCanonical({ by: 'HAL', files:
    surfaceFiles({ 'peer/agent-peer.mjs': landedContent }) });
  assert.equal(folded.json.ok, true, JSON.stringify(folded.json));
  assert.equal(folded.json.committed, false);
  assert.equal(folded.json.main_sha, landedMain);
});

// ---------------------------------------------------------- research
function researchFixture() {
  const dir = tmp('r6-e2e-research-');
  const { plan } = launchResearch(dir, swarm, {
    question: 'How does Roman concrete stay durable in seawater?',
    intent: 'pure-research', seats: 3 });
  const seat = plan.seats[0];
  const mk = (url, over = {}) => ({ seat_id: seat.seat_id,
    agent: seat.agent, question_id: plan.id, subagents: 2,
    claims: [0, 1].map(j => ({ claim: `c${j}`, source_title: 'S',
      source_url: j ? 'https://b.example.org/x' : url,
      source_date: '2025', kind: j ? 'measured' : 'spec',
      applicability: 'applies', confidence: 'high' })),
    recommendations: ['do it'], open_questions: [], ...over });
  const packetFile = s => join(dir, 'research', plan.id, 'packets',
    s.seat_id + '.json');
  return { dir, plan, seat, mk, packetFile };
}

test('r6-e2e research https: javascript/http packet refused writes '
  + 'nothing, https accepted, legacy on-disk http dropped in view',
() => {
  for (const u of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'http://example.org/x', '//example.org/x',
    'https://user:pass@example.org/x', 'file:///etc/passwd', ''])
    assert.equal(httpsSourceUrl(u), '', String(u));
  assert.equal(httpsSourceUrl('https://example.org/x'),
    'https://example.org/x');
  const { dir, plan, seat, mk, packetFile } = researchFixture();
  for (const url of ['javascript:alert(1)', 'http://a.example.org/x']) {
    const r = submitPacketShared(dir, swarm, plan.id, mk(url),
      agentId(seat.agent));
    assert.equal(r.ok, false, url);
    assert.ok(r.errors.some(e => e.includes('https')), r.errors);
    assert.ok(!existsSync(packetFile(seat)),
      'refused packet writes nothing');
  }
  const ok = submitPacketShared(dir, swarm, plan.id,
    mk('https://a.example.org/x'), agentId(seat.agent));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.ok(existsSync(packetFile(seat)));
  const shownSeat = ok.view.seats.find(s => s.seat_id === seat.seat_id);
  assert.equal(shownSeat.status, 'packet-in');
  assert.equal(ok.view.domains, 2);
  // Legacy packet already on disk for another seat: view drops the
  // non-https URL even though swarm validation accepts http.
  const seat2 = plan.seats[1];
  writeFileSync(packetFile(seat2), JSON.stringify(
    mk('http://a.example.org/x',
      { seat_id: seat2.seat_id, agent: seat2.agent })));
  const view = planView(dir, plan.id, swarm);
  const shown2 = view.seats.find(s => s.seat_id === seat2.seat_id);
  assert.equal(shown2.packet.claims[0].source_url, '');
  assert.equal(shown2.packet.claims[1].source_url,
    'https://b.example.org/x');
});

test('r6-e2e research seat binding: wrong-seat submitter and '
  + 'cross-seat packet refused write nothing, owner accepted', () => {
  const { dir, plan, seat, mk, packetFile } = researchFixture();
  const other = plan.seats.find(s => s.agent !== seat.agent);
  assert.ok(other, 'fixture needs a second seated agent');
  const valid = mk('https://a.example.org/x');
  // Bound identity must own the seat: another seated agent (and
  // HAL) submitting for this seat is refused, nothing written.
  for (const who of [agentId(other.agent), 'HAL']) {
    const r = submitPacketShared(dir, swarm, plan.id, valid, who);
    assert.equal(r.ok, false, who);
    assert.ok(r.errors.some(e => e.includes('cannot submit')),
      JSON.stringify(r.errors));
    assert.ok(!existsSync(packetFile(seat)));
  }
  // Cross-seat packet: this agent's name on another seat_id.
  const cross = mk('https://a.example.org/x',
    { seat_id: other.seat_id });
  const rc = submitPacketShared(dir, swarm, plan.id, cross,
    agentId(seat.agent));
  assert.equal(rc.ok, false,
    'agent/seat_id mismatch must be refused: '
      + JSON.stringify(rc));
  assert.ok(!existsSync(packetFile(other)));
  // The seated agent with its own bound identity succeeds.
  const ok = submitPacketShared(dir, swarm, plan.id, valid,
    agentId(seat.agent));
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.view.seats.find(s => s.seat_id === seat.seat_id)
    .status, 'packet-in');
});

// ----------------------------------------------------- team-features
const NOW = 1_800_000_000_000;

test('r6-e2e team help: route top-2 targeted + standby, settle '
  + 'promotes standby and credits reciprocity', () => {
  const history = [
    { helper: 'Nord', requester: 'Bond' },
    { helper: 'Nord', requester: 'Nine' },
    { helper: 'Ten', requester: 'Bond' },
    { helper: 'Bond', requester: 'Ten' }];
  const r = routeHelpRequest(
    { requester: 'Bond', skills: ['relay', 'ui'] }, [
      { agent: 'Bond', skills: ['relay', 'ui'], load: 0 },
      { agent: 'Nord', skills: ['relay'], load: 1 },
      { agent: 'Nine', skills: ['relay', 'ui'], load: 3 }, // at cap
      { agent: 'Ten', skills: ['ui'], load: 0 },
      { agent: 'Wren', skills: [], load: 0 },
      { agent: 'Lark', skills: ['relay', 'ui'], load: 0,
        available: false }], { history, now: NOW });
  assert.deepEqual(r.helpers, ['Nord', 'Ten']);
  assert.deepEqual(r.standby, ['Wren']);
  assert.equal(r.targeted, true);
  assert.equal(r.unfilled, false);
  const s = settleHelp(r, { helper: 'Nord', requester: 'Bond',
    now: NOW });
  assert.deepEqual(s.board, { helpers: ['Ten', 'Wren'], standby: [] });
  assert.deepEqual(s.credit,
    { helper: 'Nord', requester: 'Bond', at: NOW, weight: 1 });
  assert.equal(settleHelp({ helpers: ['Nord'], standby: [] },
    { helper: 'Nord', outcome: 'left' }).credit, null);
});

test('r6-e2e team pair/review: navigator fresh complement + '
  + 'rotation due; approve needs every check, author refused', () => {
  const nav = pairNavigator({
    driver: { agent: 'Bond', skills: ['relay'] }, now: NOW,
    sessionStartedAt: NOW - 2 * 3600e3,
    candidates: [
      { agent: 'Bond', skills: ['ui'] },
      { agent: 'Nord', skills: ['ui', 'android'], load: 1 },
      { agent: 'Nine', skills: ['relay'], load: 3 },
      { agent: 'Ten', skills: ['ui', 'android'], load: 1 }],
    history: [{ pair: ['Bond', 'Nord'], at: NOW - 3600e3 }] });
  assert.equal(nav.navigator, 'Ten'); // fresh pairing beats repeat
  assert.equal(nav.rotationDue, true);
  const packet = { id: 'pkt-e2e', author: 'Bond', title: 'Relay fix',
    diffRef: 'branch:fix', files: ['src/x.mjs'],
    evidence: [{ label: 'test run', ref: 'run:42' }],
    tests: [{ name: 'unit', result: 'pass' }], reviewers: ['Nord'],
    risk: 'low', rollback: 'revert branch', createdAt: NOW - 60e3 };
  assert.equal(validateReviewPacket(packet).ok, true);
  assert.equal(validateReviewPacket({ ...packet, evidence: [] }).ok,
    false);
  const p = makeReviewRequest(packet, NOW).packet;
  assert.equal(approveReview(p,
    { reviewer: 'Bond', checked: REVIEW_CHECKS }).ok, false);
  const partial = approveReview(p,
    { reviewer: 'Nord', checked: ['scope', 'tests'] });
  assert.equal(partial.ok, false);
  assert.deepEqual(partial.missing, ['evidence', 'risk']);
  const ok = approveReview(p,
    { reviewer: 'Nord', checked: REVIEW_CHECKS, now: NOW });
  assert.equal(ok.ok, true);
  assert.equal(ok.state, 'approved');
});

test('r6-e2e team decision: sealed positions leak nothing, '
  + 'majority decides with minority kept, outcome pins', () => {
  const rfc = makeDecisionRfc({ id: 'rfc-e2e', title: 'Flow lanes?',
    options: ['keep-3', 'flow'], voters: ['Bond', 'Nord', 'Nine'],
    createdBy: 'HAL', approver: 'HAL', deadline: NOW + 3600e3,
    now: NOW });
  const sealed = new SealedPositions(rfc);
  assert.equal(sealed.submit('Bond',
    { ranking: ['flow', 'keep-3'], rationale: 'secret reason' },
    NOW).ok, true);
  assert.equal(sealed.submit('Operator', { ranking: ['flow'] }, NOW).ok,
    false); // not a voter
  const view = JSON.stringify(sealed.boardView());
  assert.ok(!view.includes('secret') && !view.includes('Bond')
    && !view.includes('flow'), view);
  assert.equal(sealed.maybeReveal(NOW), null); // not all in yet
  sealed.submit('Nord', { ranking: ['flow'] }, NOW);
  sealed.submit('Nine', { ranking: ['keep-3', 'flow'] }, NOW);
  const revealed = sealed.maybeReveal(NOW);
  assert.equal(revealed.length, 3);
  assert.equal(sealed.submit('Bond', { ranking: ['keep-3'] }, NOW).ok,
    false); // frozen after reveal
  const outcome = decisionOutcome(rfc, revealed);
  assert.deepEqual(outcome.fcp, { option: 'flow', firstChoices: 2 });
  assert.equal(outcome.decided, 'flow');
  assert.equal(outcome.majority, true);
  assert.deepEqual(outcome.minority, ['keep-3']);
  const ledger = [{ msg_id: 'm1', from: 'HAL', text: 'flow it is' }];
  const pinned = pinDecision({ rfc, outcome, decidedBy: 'HAL',
    sourceMsgId: 'm1', pinnedBy: 'Nord', ledger });
  assert.equal(pinned.ok, true, JSON.stringify(pinned.errors));
  assert.deepEqual(pinned.active, ['pin:decision-rfc-e2e']);
  assert.equal(ledger.length, 1); // input ledger untouched
});

test('r6-e2e team standup: digest now-lines/blocked/freshness, '
  + 'heartbeat relaxes only when all fresh and unblocked', () => {
  const jobs = [
    { id: 'j1', title: 'Relay', owner: 'Bond', state: 'in_progress' },
    { id: 'j2', title: 'UI', owner: 'Nord', state: 'blocked' },
    { id: 'j3', title: 'Docs', owner: 'Bond', state: 'done' }];
  const d = buildStandupDigest({ now: NOW, jobs, agents: [
    { agent: 'Bond', nowLine: 'landing relay fix',
      nowLineAt: NOW - 60e3, next: 'review queue' },
    { agent: 'Nord', nowLineAt: NOW - 60e3 }] });
  assert.equal(d.rows[0].fresh, true);
  assert.equal(d.rows[1].nowLine, 'UI'); // job-title fallback
  assert.deepEqual(d.totals,
    { agents: 2, fresh: 2, blocked: 1, inProgress: 1, done: 1 });
  assert.equal(d.heartbeat.relax, false); // blocked holds the gate
  assert.ok(renderStandupDigest(d).includes('blocked on j2'));
  const calm = buildStandupDigest({ now: NOW,
    jobs: jobs.filter(j => j.id !== 'j2'), agents: [
      { agent: 'Bond', nowLine: 'x', nowLineAt: NOW },
      { agent: 'Nord', nowLine: 'y', nowLineAt: NOW }] });
  assert.equal(calm.heartbeat.relax, true);
  assert.ok(calm.heartbeat.intervalMs > 5 * 60e3);
  assert.equal(heartbeatRelaxationGate(
    [{ agent: 'Bond', fresh: false, blocked: [] }]).relax, false);
  assert.equal(heartbeatRelaxationGate([]).relax, false);
});

// ------------------------------------------------------ reply ledger
const BOND = 'agentpeer007@example.invalid';
const T0 = 1_798_000_000_000;
const owedMsg = (extra = {}) => ({ msg_id: randomUUID(),
  group_id: randomUUID(), from: 'operator', channel: 'chat', to: null,
  address_reason: 'mention', addressed_to: [BOND],
  payload: { text: 'probe?' }, ...extra });

test('r6-e2e reply ledger clock: deadline/escalation/latency run '
  + 'from relay receive time, client ts clamped diagnostic only', () => {
  for (const clientTs of [T0 + 365 * 24 * 3600e3,
      T0 - 365 * 24 * 3600e3, 0, -5, NaN, 'junk', undefined]) {
    const e = ledgerEntryFor(owedMsg({ ts: clientTs }),
      DEFAULT_ROSTER, T0);
    assert.equal(e.ts, T0, `client ts ${clientTs}`);
    assert.equal(e.received_at, T0);
    assert.equal(e.deadline_at, T0 + LEDGER_DEADLINE_MS);
    assert.deepEqual(sweepLedger([e], T0), []); // not instantly missed
    assert.equal(e.status, 'open');
  }
  assert.equal(clampClientTs(T0 + 10 * 3600e3, T0),
    T0 + LEDGER_CLIENT_TS_SKEW_MS);
  assert.equal(clampClientTs(T0 - 10 * 3600e3, T0),
    T0 - LEDGER_CLIENT_TS_SKEW_MS);
  assert.equal(clampClientTs('junk', T0), null);
  const future = ledgerEntryFor(owedMsg({ ts: T0 + 10 * 3600e3 }),
    DEFAULT_ROSTER, T0);
  assert.equal(future.client_ts, T0 + LEDGER_CLIENT_TS_SKEW_MS);
  assert.equal(future.client_ts_clamped, true);
  // Escalation fires from receive time despite future client ts.
  const ev = sweepLedger([future], T0 + 16_000);
  assert.ok(ev.some(x => x.level_s === 15 && x.seat === BOND));
  // Publish latency measured from receive time despite stale ts.
  const stale = ledgerEntryFor(owedMsg({ ts: T0 - 10 * 3600e3 }),
    DEFAULT_ROSTER, T0);
  recordPublish([stale], { from: BOND, channel: 'chat', msg_id: 'a1',
    reply_to: stale.msg_id, payload: { text: 'yes' } }, T0 + 4_000);
  assert.equal(stale.seats[BOND].status, 'answered');
  assert.equal(ledgerView([stale], { now: T0 + 4_000 })[0]
    .seats[BOND].publish_latency_ms, 4_000);
});

test('r6-e2e reply ledger caps: per-sender open cap keeps earliest, '
  + 'summary/view bounded on flooded state', () => {
  const entries = [];
  for (let i = 0; i < 200; i++)
    entries.push(ledgerEntryFor(owedMsg(), DEFAULT_ROSTER, T0 + i));
  const other = ledgerEntryFor(owedMsg({ from: 'HAL' }),
    DEFAULT_ROSTER, T0 + 500);
  entries.push(other);
  const pruned = pruneLedger(entries, T0 + 1_000);
  const operatorOpen = pruned.filter(e => e.from === 'operator');
  assert.equal(operatorOpen.length, LEDGER_MAX_OPEN_PER_SENDER);
  assert.equal(operatorOpen[0].ts, T0); // earliest debts kept
  assert.equal(operatorOpen.at(-1).ts,
    T0 + LEDGER_MAX_OPEN_PER_SENDER - 1);
  assert.ok(pruned.includes(other)); // other sender unaffected
  assert.ok(pruned.length <= 500);
  const flooded = [];
  for (let i = 0; i < 600; i++) {
    const e = ledgerEntryFor(owedMsg(), DEFAULT_ROSTER, T0 + i);
    e.seats[BOND].published_at = T0 + i + 1_000;
    e.seats[BOND].status = 'answered';
    flooded.push(e);
  }
  const sum = ledgerSummary(flooded, DEFAULT_ROSTER, T0 + 10_000);
  assert.equal(sum.entries, 600);
  assert.equal(sum.truncated, true);
  assert.equal(sum.max_open_per_sender, LEDGER_MAX_OPEN_PER_SENDER);
  assert.equal(ledgerView(flooded, { now: T0, limit: 10_000 }).length,
    500);
  assert.equal(ledgerView(flooded, { now: T0, limit: 5 }).length, 5);
});

// ---------------------------------------------------- Android XSS
test('r6-e2e android XSS renderer extraction: hostile source_url '
  + 'plain text, https link only, title escaped, no raw sink', () => {
  const android = readRepo('android/assets/index.html');
  const a = android.indexOf('function safeHttpsUrl');
  const b = android.indexOf('function researchSeatHtmlA', a);
  assert.ok(a >= 0 && b > a, 'renderer extraction anchors present');
  const escFn = `const esc=s=>String(s??'').replace(/[&<>"']/g,`
    + `c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',`
    + `"'":'&#39;'}[c]));`;
  const f = new Function(escFn + android.slice(a, b)
    + '; return { safeHttpsUrl, researchSourceHtmlA };')();
  for (const u of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)',
      '  javascript:alert(1)', '\tjavascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'http://example.org/x', '//example.org/x',
      'https://user:pass@example.org/x', 'not-a-url', '', null,
      'vbscript:msgbox', 'file:///etc/passwd'])
    assert.equal(f.safeHttpsUrl(u), '', String(u));
  assert.equal(f.safeHttpsUrl('https://example.org/a?b=1'),
    'https://example.org/a?b=1');
  const bad = f.researchSourceHtmlA(
    { source_url: 'javascript:alert(1)',
      source_title: 'Click <b>me</b>' });
  assert.ok(!bad.includes('<a '), bad);
  assert.ok(!bad.toLowerCase().includes('javascript:'), bad);
  assert.ok(bad.includes('Click &lt;b&gt;me&lt;/b&gt;'), bad);
  const good = f.researchSourceHtmlA(
    { source_url: 'https://example.org/x', source_title: 'Paper' });
  assert.equal(good,
    '<a class="research-source" href="https://example.org/x">'
      + 'Paper</a>');
  assert.ok(!android.includes('esc(c.source_url)'),
    'raw source_url href sink remains in Android asset');
});

// ------------------------------------------------------------- OWED
// Todo probes assert the desired end state; each fails inside todo
// until its wiring lands, then flips visible for reclassification.
test('OWED research launch creates spine-bound seat jobs '
  + '(kind/parent_id/binding per seat)',
  { todo: 'relay launch still creates seat jobs with only a '
      + 'suggested: tag — no kind/parent_id/binding spine fields' },
  async () => {
    const { relay, call } = await startRelay();
    try {
      const launch = await call('/research/launch', { method: 'POST',
        token: TOKENS.HAL, body: {
          question: 'How does Roman concrete stay durable in seawater?',
          intent: 'pure-research', seats: 3, action: false } });
      assert.equal(launch.status, 201,
        JSON.stringify(launch.json).slice(0, 300));
      const list = await call('/jobs?limit=100', { token: TOKENS.HAL });
      assert.equal(list.status, 200);
      const seatJobs = (list.json.jobs || []).filter(j =>
        (j.tags || []).includes('research-seat'));
      assert.ok(seatJobs.length >= 3,
        `seat jobs found: ${seatJobs.length}`);
      const seats = launch.json.plan.seats;
      const gaps = [];
      for (const j of seatJobs) {
        const seatId = /Research \[(s[^\]]+)\]/.exec(j.title)?.[1];
        const seat = seats.find(s => s.seat_id === seatId);
        if (!seat) { gaps.push(`${seatId}: no matching plan seat`); continue; }
        if (j.kind !== 'research')
          gaps.push(`${seatId}: kind=${JSON.stringify(j.kind)}`);
        if (!j.parent_id) gaps.push(`${seatId}: parent_id=null`);
        if (j.binding?.agent !== agentId(seat.agent))
          gaps.push(`${seatId}: binding=${JSON.stringify(j.binding)}`
            + ` want agent ${agentId(seat.agent)}`);
      }
      assert.deepEqual(gaps, []);
    } finally { await relay.close(); }
  });

test('OWED team-features relay/UI wiring '
  + '(help/pair/decision/standup endpoints + rendering)',
  { todo: 'src/team-features.mjs is pure core only; relay/desktop/'
      + 'android do not reference it (INTEGRATION_POINTS owed)' },
  () => {
    for (const p of ['pc-relay/relay.mjs', 'desktop/agent-room.mjs',
        'android/assets/index.html'])
      assert.ok(readRepo(p).includes('team-features'),
        `${p} does not wire team-features`);
  });

test('OWED android CSP script-src self (drop unsafe-inline)',
  { todo: "script-src 'unsafe-inline' remains until app.js is "
      + 'extracted and added to canonical SURFACES' },
  () => {
    const android = readRepo('android/assets/index.html');
    assert.ok(!android.includes("script-src 'unsafe-inline'"),
      'unsafe-inline still present');
    assert.ok(android.includes("script-src 'self'"));
  });

test('OWED jobs spine rendering on desktop + android '
  + '(children rollup / binding_state / acceptance_list)',
  { todo: 'spine fields are API/view only; neither client renders '
      + 'children_total/binding_state/acceptance_list yet' },
  () => {
    for (const p of ['desktop/agent-room.mjs',
        'android/assets/index.html'])
      for (const field of ['children_total', 'binding_state',
          'acceptance_list'])
        assert.ok(readRepo(p).includes(field),
          `${p} does not render ${field}`);
  });

test('OWED live proof: PC relay deploy + Android install on phone',
  { skip: 'not feasible in-process; needs deployed relay version '
      + 'check and phone install/visual proof by the owning lanes' },
  () => {});
