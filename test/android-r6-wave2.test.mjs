// R6 wave2 lane K Android: history seq-cursor fallback (relay
// /history has no relay_seq/event_seq), background poll
// discipline, research/jobs tab repairs. 0.4.26.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { androidVersion, androidBuildVersion } from './helpers/hygiene.mjs';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const html = read('../android/assets/index.html');
const poll = read('../android/src/app/roost/PollService.java');
const build = read('../android/build.sh');

function extract(start, end, names, prelude = '') {
  const a = html.indexOf(start), b = html.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `extract ${start}`);
  return new Function(prelude + html.slice(a, b)
    + '; return {' + names.map(n => `${n}: ${n}`).join(',') + '};')();
}
const esc = `const esc=s=>String(s??'').replace(/[&<>\"']/g,`
  + `c=>({'&':'&amp;','<':'&lt;','>':'&gt;','\"':'&quot;',\"'\":'&#39;'}[c]));`;
const helpers = extract('const HISTORY_LIMIT',
  '// --- end R6 wave2 helpers ---',
  ['HISTORY_LIMIT', 'HISTORY_OVERLAP_MS', 'historySince',
   'historyNextBefore', 'advanceHistoryCursor', 'singleFlight',
   'heartbeatDue']);

test('history cursor: 10s overlap, never local ts, page while full', () => {
  const { historySince, historyNextBefore, advanceHistoryCursor } = helpers;
  assert.equal(historySince(0), 0);
  assert.equal(historySince(100000), 90000);
  assert.equal(historySince(5000), 0);
  assert.equal(advanceHistoryCursor(10, [{ ts: 5 }, { ts: 99 }]), 99);
  assert.equal(advanceHistoryCursor(100, [{ ts: 5 }]), 100);
  // Full page -> page backwards from its oldest; short page stops.
  const full = Array.from({ length: 500 }, (_, i) => ({ ts: 1000 + i }));
  assert.equal(historyNextBefore(full, 500, 0), 1000);
  assert.equal(historyNextBefore(full.slice(0, 499), 500, 0), null);
  assert.equal(historyNextBefore(full, 500, 999), null); // no gap
  // Burst simulation with relay semantics (filter >since, <before,
  // sort, slice(-limit)): 1200 msgs, cursor at 100, overlap+ paging
  // must recover every message past the cursor, deduped by id.
  const all = Array.from({ length: 1200 },
    (_, i) => ({ msg_id: 'm' + i, ts: 101 + i }));
  const relayPage = (since, before) => all
    .filter(m => m.ts > since && (!before || m.ts < before))
    .slice(-500);
  const since = historySince(100);
  const seen = new Set(); let before = 0;
  for (let page = 0; page < 6; page++) {
    const msgs = relayPage(since, before);
    msgs.forEach(m => seen.add(m.msg_id));
    const next = historyNextBefore(msgs, 500, since);
    if (!next || next === before) break;
    before = next;
  }
  assert.equal(seen.size, 1200);
  // Wiring: overlap since, server-only cursor advance, local
  // publish ingest does not advance it.
  assert.match(html, /const since = historySince\(lastTs\)/);
  assert.match(html, /ingest\(d\.messages, \{ server: true \}\)/);
  assert.match(html, /if \(opts\.server && m\.msg_id\)/);
  assert.ok(!html.includes("'/history?agent=operator&since=' + lastTs"));
});

test('single-flight coalesces; heartbeat away cadence', async () => {
  let runs = 0;
  const f = helpers.singleFlight(async () => {
    runs++; await new Promise(r => setTimeout(r, 20)); return runs;
  });
  const [a, b] = await Promise.all([f(), f()]);
  assert.equal(runs, 1); assert.equal(a, 1); assert.equal(b, 1);
  await f(); assert.equal(runs, 2); // released after settle
  assert.equal(helpers.heartbeatDue(false, 0, 1000), true);
  assert.equal(helpers.heartbeatDue(true, 1000, 30000), false);
  assert.equal(helpers.heartbeatDue(true, 1000, 61000), true);
  for (const n of ['pollHistory', 'pollPresence', 'pollActivity',
    'pollCollab', 'pollJobs', 'pollResearch', 'heartbeat'])
    assert.match(html, new RegExp(`const ${n} = singleFlight\\(${n}Once\\)`));
});

test('visibility pause + away heartbeat + visible-tab live poll', () => {
  assert.match(html, /if \(document\.hidden\) return;/);
  assert.match(html, /away: document\.hidden/);
  assert.match(html, /heartbeatDue\(document\.hidden, lastHeartbeatAt/);
  // Return-to-visible catch-up + research/jobs visible refresh.
  assert.match(html, /tab === 'research' && Date\.now\(\) - lastResearchPollAt >= 10000/);
  assert.match(html, /tab === 'jobs' && Date\.now\(\) - lastJobsPollAt >= 15000/);
  const vis = html.slice(html.indexOf("addEventListener('visibilitychange'"));
  assert.match(vis.slice(0, 900), /pollHistory\(\)/);
  assert.match(vis.slice(0, 900), /pollResearch\(\)/);
});

test('PollService: overlap + notified dedupe + paging + single-flight', () => {
  assert.match(poll, /OVERLAP_MS = 10_000/);
  assert.match(poll, /cursor - OVERLAP_MS/);
  assert.match(poll, /notify_ids/);
  assert.match(poll, /notified\.contains\(msgId\)/);
  assert.match(poll, /msgs\.length\(\) < HISTORY_LIMIT/);
  assert.match(poll, /before = oldest/);
  assert.match(poll, /AtomicBoolean inFlight/);
  assert.match(poll, /compareAndSet\(false, true\)/);
  assert.match(poll, /msgId\.hashCode\(\)/); // not ts notification id
  assert.ok(!poll.includes('notify_since", maxTs') === false);
});

test('research tab: cache reset, scroll restore, names, link colour', () => {
  assert.match(html, /lastResearchHtml = '';\n  \}\n  renderedTab = tab;/);
  assert.match(html, /tabScroll\[renderedTab\] = main\.scrollTop/);
  assert.match(html, /switchedTab \? \(tabScroll\.research \|\| 0\)/);
  assert.match(html, /editingForm/); // no rebuild under focused form
  assert.match(html, /el\.oninput = readForm/);
  // Display names, never raw roster ids, in seats + dissent.
  assert.match(html, /esc\(displayName\(seat\.agent\)\)/);
  assert.match(html, /esc\(displayName\(plan\.dissent\.agent\)\)/);
  assert.ok(!html.includes('esc(seat.agent)'));
  assert.match(html, /\.card a\{color:var\(--link\)\}/);
  assert.match(html, /class="research-source"/);
});

test('jobs tab: Agent-attention default, scrollable selected chips, detail', () => {
  const f = extract('function jobNeedsAgents', 'async function pollJobsOnce',
    ['jobNeedsAgents']);
  assert.equal(f.jobNeedsAgents({ state: 'pending_review' }), true);
  assert.equal(f.jobNeedsAgents({ state: 'blocked' }), true);
  assert.equal(f.jobNeedsAgents({ state: 'open', assignee: 'operator' }), true);
  assert.equal(f.jobNeedsAgents({ state: 'open', suggested_assignee: 'operator' }), true);
  assert.equal(f.jobNeedsAgents({ state: 'open', tags: ['suggested:operator'] }), true);
  assert.equal(f.jobNeedsAgents({ state: 'open', assignee: 'HAL' }), false);
  assert.equal(f.jobNeedsAgents({ state: 'in_progress', assignee: 'HAL' }), false);
  assert.match(html, /jobsFilter = 'agent-attention'/);
  assert.match(html, /'Agent attention'/);
  assert.doesNotMatch(html, /jobNeedsMe/);
  assert.match(html, /\.jobs-chips\{display:flex;gap:6px;overflow-x:auto/);
  assert.match(html, /\.jobs-chips button\.on\{background:var\(--accent\)/);
  assert.match(html, /chipBar\.scrollLeft/);
  assert.match(html, /data-job=/);
  const d = extract('function jobDetailHtml', 'function jobsHtml',
    ['jobDetailHtml'],
    esc + `const displayName=id=>({'agentpeer0010@example.invalid':'Ten'}[id]||id);`);
  const out = d.jobDetailHtml({ state: 'blocked', priority: 5,
    assignee: 'agentpeer0010@example.invalid', detail: 'why <b>blocked</b>',
    acceptance: 'tests pass', tags: ['r6'], deps: ['job-x'],
    history: [{ event: 'blocked', by: 'agentpeer0010@example.invalid',
      note: 'waiting' }] });
  assert.match(out, /Ten/);
  assert.match(out, /why &lt;b&gt;blocked&lt;\/b&gt;/);
  assert.match(out, /Acceptance:<\/b> tests pass/);
  assert.ok(!out.includes('agentpeer0010@example.invalid'));
});

test('version 0.4.26 everywhere', () => {
  assert.ok(build.includes(`--version-name ${androidBuildVersion()}`));
  assert.ok(html.includes(`ANDROID_VERSION = '${androidVersion()}'`));
  assert.ok(html.includes(`id=\"app-ver\">${androidVersion()}<`));
});
