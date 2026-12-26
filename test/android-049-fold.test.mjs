// Android 0.4.9 fold: Bond reader v5 find-nav + v6 perf, Nord glance
// search/attention (empty/sectionkey already 0.4.8), Muse reply
// fingerprint + comment thread filter, Ten staged caption freeze/retry.
// Behavioural: runs the shipped blocks from android/assets/index.html.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { androidVersion, androidBuildVersion } from './helpers/hygiene.mjs';

const html = readFileSync(
  new URL('../android/assets/index.html', import.meta.url), 'utf8');
const build = readFileSync(
  new URL('../android/build.sh', import.meta.url), 'utf8');
const esc = s => String(s ?? '').replace(/[&<>"]/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const seg = (a, b) => html.slice(html.indexOf(a), html.indexOf(b));

function reader() {
  return new Function('esc',
    seg('// --- mobile doc reader model',
        '// --- mobile collab glance helpers') +
    '; return { summarizeDoc, searchSections, findOccurrences,' +
    ' stepFindNav, findPhrase };')(esc);
}
function nord() {
  return new Function('esc',
    seg('// --- Nord glance search/filter',
        'async function loadCollabHist') +
    '; return { queryTerms, filterGlanceDocs, filterGlance,' +
    ' sortGlanceCards, rankGlanceCards, filterThreads };')(esc);
}
function fingerprint() {
  return new Function(
    seg('// --- Muse reply-target fingerprint',
        'async function publish') +
    '; return { sendAttemptFingerprint, attemptDecision, makeAttempt,' +
    ' targetFitsConversation };')();
}

test('0.4.9 version everywhere', () => {
  assert.ok(html.includes(`id="app-ver">${androidVersion()}<`));
  assert.ok(build.includes(`--version-name ${androidBuildVersion()}`));
});

test('Bond find-nav: occurrences, wrap, label, deleted-hit recovery', () => {
  const { summarizeDoc, findOccurrences, stepFindNav } = reader();
  const sum = summarizeDoc('x.md',
    '# T\ntoken one\n\n## A\ntoken two token\n');
  assert.equal(findOccurrences(sum, 'token').length, 3);
  let r = stepFindNav(sum, 'token', null, 1, []);
  assert.equal(r.label, '1 of 3');
  r = stepFindNav(sum, 'token', r.state, 1, r.openKeys);
  assert.equal(r.label, '2 of 3');
  assert.equal(r.section_key, 't/a');
  r = stepFindNav(sum, 'token', r.state, 1, r.openKeys);
  r = stepFindNav(sum, 'token', r.state, 1, r.openKeys);
  assert.equal(r.label, '1 of 3'); assert.equal(r.wrapped, true);
  // Prev from start wraps to last; no hits is honest 0 of 0.
  assert.equal(stepFindNav(sum, 'token', null, -1, []).label, '3 of 3');
  assert.equal(stepFindNav(sum, 'zzz', null, 1, []).label, '0 of 0');
  // Renderer wiring: find bar + summary cache keyed by version.
  assert.match(html, /id="findNext"/);
  assert.match(html, /sum\.version !== d\.version/);
});

test('Bond v6 perf shape: lazy preview, snippet after limit', () => {
  const { summarizeDoc, searchSections } = reader();
  const big = '# Title\n' + Array.from({ length: 4000 },
    (_, i) => 'line ' + i + ' token').join('\n');
  const sum = summarizeDoc('big.md', big);
  assert.equal(sum.lineCount, 4001);
  assert.ok(sum.preview.length <= 140);
  const hits = searchSections(sum, 'token', { limit: 1 });
  assert.equal(hits.length, 1);
  assert.ok(hits[0].snippet.includes('token'));
  assert.match(html, /sectionNormCache = new WeakMap/);
  assert.match(html, /findCache = new WeakMap/);
});

test('Nord glance search: AND, ranking, matched sections, overflow', () => {
  const { filterGlanceDocs, filterGlance, queryTerms } = nord();
  assert.deepEqual(queryTerms('Mobile-glance mobile'), ['mobile', 'glance']);
  const docs = [
    { path: 'roost-dev/mobile-glance-nord.md', version: 2,
      sections: [{ section_key: 'a', title: 'Glance search' }] },
    { path: 'docs/glance.md', version: 1, sections: [] },
    { path: 'roost-dev/relay-token.md', version: 1, sections: [] },
  ];
  const r = filterGlanceDocs(docs, 'glance search');
  assert.equal(r.total, 1); // AND across basename + section title
  assert.deepEqual(r.hits[0].matchedSectionKeys, ['a']);
  // Denied paths never surface via search.
  assert.equal(filterGlanceDocs(docs, 'token').total, 0);
  // Tray/leases narrow on the same terms.
  const g = filterGlance({ docs, tray: [{ path: 'docs/glance.md' },
    { path: 'other.md' }], leases: [], recent: [] }, 'glance');
  assert.equal(g.tray.length, 1);
  assert.match(html, /of ' \+ docSearch\.total \+ ' matches/);
});

test('Nord attention: tray > mentions > unread > recent, stable', () => {
  const { sortGlanceCards, rankGlanceCards } = nord();
  const cards = [
    { path: 'b.md', unreadCount: 99, updatedAt: 9999 },
    { path: 'a.md', trayCount: 1 },
    { path: 'c.md', mentionCount: 1 },
  ];
  assert.deepEqual(sortGlanceCards(cards).map(c => c.path),
    ['a.md', 'c.md', 'b.md']);
  assert.deepEqual(rankGlanceCards(cards)[0].reasons, ['tray:1']);
  assert.match(html, /sortGlanceCards\(changed\.map/);
});

test('Muse fingerprint: target/staged/conversation collisions', () => {
  const { sendAttemptFingerprint, attemptDecision, makeAttempt,
    targetFitsConversation } = fingerprint();
  const base = { draftKey: '#chat', text: 'hi',
    target: { msg_id: 'm1', from: 'HAL', channel: 'chat' },
    channel: 'chat' };
  const a = makeAttempt(base);
  assert.equal(attemptDecision(a, makeAttempt(base)).action,
    'reuse-msg-id');
  // Changed reply target / exact text / staged set = new msg_id.
  assert.equal(attemptDecision(a, makeAttempt({ ...base,
    target: { msg_id: 'm2', from: 'HAL', channel: 'chat' } })).action,
    'new-msg-id');
  assert.notEqual(sendAttemptFingerprint(base),
    sendAttemptFingerprint({ ...base, text: 'hi ' }));
  assert.notEqual(
    sendAttemptFingerprint({ ...base, index: 0,
      staged: [{ name: 'a.png', size: 1 }] }),
    sendAttemptFingerprint({ ...base, index: 0,
      staged: [{ name: 'b.png', size: 1 }] }));
  // Cross-channel target fingerprints like no target, never rethreads.
  assert.equal(targetFitsConversation(base.target,
    { channel: 'roost-dev' }), false);
  assert.equal(sendAttemptFingerprint({ ...base, channel: 'roost-dev' }),
    sendAttemptFingerprint({ ...base, channel: 'roost-dev',
      target: null }));
});

test('Muse thread filter: open reply resurfaces, counts, empty', () => {
  const { filterThreads } = nord();
  const comments = [
    { id: 'c1', path: 'a.md', author: 'HAL', text: 'root',
      resolved: true, ts: 1 },
    { id: 'c2', path: 'a.md', author: 'Nord', text: '@Operator look',
      reply_to: 'c1', resolved: false, ts: 2 },
    { id: 'c3', path: 'b.md', author: 'operator', text: 'mine',
      resolved: true, ts: 3 },
  ];
  const open = filterThreads(comments,
    { filter: 'open', me: 'operator', myNames: ['Operator'] });
  assert.equal(open.threads.length, 1); // resolved root + open reply
  assert.equal(open.counts.all, 2);
  assert.equal(open.counts.mentions, 1);
  assert.equal(open.counts.mine, 1);
  assert.equal(filterThreads([], {}).empty, 'no-comments');
  assert.match(html, /data-thread-filter/);
});

test('Ten staged: caption freeze anchor, persist/restore/retry wiring', () => {
  // The one-line splice, exactly once; old attempted-guard gone.
  assert.equal(html.split(
    "if (entry.caption == null) entry.caption = i === 0 ? text : '';")
    .length - 1, 1);
  assert.ok(!html.includes('if (!entry.attempted) entry.caption'));
  for (const s of ['indexedDB.open(\'roost-staged\'', 'restoreStaged()',
    'deleteStaged(entry.msg_id)', 'clearStagedStore()',
    'entry.uploaded', 'pendingByKey'])
    assert.ok(html.includes(s), s);
  // No single-file pending path left behind.
  assert.ok(!html.includes('pendingFile'));
});
