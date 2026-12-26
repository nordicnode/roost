// Android 0.4.8 fold: Bond reader v3 ranked search + v4 deep-link,
// Nord glance section_key chips + empty states. Spliced from collab
// roost-dev/mobile-doc-reader-bond.mjs v4,
// mobile-collab-glance-sectionkey-wire-nord.mjs v0 and
// mobile-collab-glance-empty-states-nord.mjs v0.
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

function reader() {
  const seg = html.slice(html.indexOf('// --- mobile doc reader model'),
    html.indexOf('// --- mobile collab glance helpers'));
  return new Function('esc', seg +
    '; return { summarizeDoc, searchSections, filterSections,' +
    ' applyDeepLink, deepLinkSectionKey, highlightSnippet };')(esc);
}
function nord() {
  const seg = html.slice(html.indexOf('// --- Nord glance'),
    html.indexOf('async function loadCollabHist'));
  return new Function('esc', seg +
    '; return { sectionDeepLink, encodeDeepLink, decodeDeepLink,' +
    ' resolveGlanceTarget, glanceSectionChipsHtml,' +
    ' glanceSectionState, glanceEmptyHtml, glanceAllEmpty };')(esc);
}

test('0.4.9 version everywhere', () => {
  assert.ok(html.includes(`id="app-ver">${androidVersion()}<`));
  assert.ok(build.includes(`--version-name ${androidBuildVersion()}`));
});

test('Bond search: ranked multi-term AND, folded, snippet+line', () => {
  const { summarizeDoc, searchSections, filterSections,
    highlightSnippet } = reader();
  const sum = summarizeDoc('roost-dev/x.md',
    '# Title\ncafé opening\n\n## Alpha\nbody token here\ntoken token\n' +
    '\n## Token guide\nplain body\n');
  // Title hit outranks repeated body hits.
  const hits = searchSections(sum, 'token');
  assert.equal(hits[0].section_key, 'title/token-guide');
  assert.equal(hits[0].titleHit, true);
  // Multi-term AND narrows; diacritics fold (cafe finds café).
  assert.deepEqual(searchSections(sum, 'token guide')
    .map(h => h.section_key), ['title/token-guide']);
  assert.equal(searchSections(sum, 'cafe')[0].section_key, 'title');
  assert.equal(filterSections(sum, 'cafe body').length, 0);
  // Snippet carries the matching line, its number and ranges.
  const alpha = hits.find(h => h.section_key === 'title/alpha');
  assert.ok(alpha.snippet.includes('token'));
  assert.equal(alpha.matchLine, 5);
  assert.ok(alpha.ranges.length >= 1);
  assert.match(highlightSnippet(alpha.snippet, alpha.ranges),
    /<mark>token<\/mark>/);
  // Highlight escapes markup in the snippet itself.
  assert.equal(highlightSnippet('<b>token</b>',
    [{ start: 3, end: 8 }]), '&lt;b&gt;<mark>token</mark>&lt;/b&gt;');
  // Empty query = document order, score 0.
  assert.deepEqual(searchSections(sum, '').map(h => h.index), [0, 1, 2]);
});

test('Bond deep-link: hit seeds open+scroll, miss opens nothing', () => {
  const { summarizeDoc, applyDeepLink, deepLinkSectionKey } = reader();
  const sum = summarizeDoc('roost-dev/x.md',
    '# Title\nintro\n\n## Alpha\nbody\n');
  const hit = applyDeepLink(sum,
    { path: 'roost-dev/x.md', section_key: 'title/alpha',
      startLine: 99, endLine: 100 }, ['title']);
  assert.equal(hit.section.title, 'Alpha');
  assert.deepEqual(hit.openKeys, ['title', 'title/alpha']);
  assert.equal(hit.scrollLine, 4); // fresh range, not the stored 99
  assert.equal(hit.stable, true);
  // Gone key: no section, existing open keys kept, no stale range.
  const miss = applyDeepLink(sum, 'roost-dev/x.md#title/gone', ['title']);
  assert.equal(miss.section, null);
  assert.equal(miss.reason, 'gone');
  assert.deepEqual(miss.openKeys, ['title']);
  assert.equal(applyDeepLink(sum,
    { path: 'other.md', section_key: 'title' }).reason, 'path-mismatch');
  assert.equal(deepLinkSectionKey('a%2Fb.md#title%2Falpha'),
    'title/alpha');
  assert.equal(deepLinkSectionKey('bad%zz#x%zz'), null);
  // Chunk keys are range-derived: stable:false.
  const chunk = summarizeDoc('log.txt',
    Array.from({ length: 90 }, (_, i) => 'line ' + i).join('\n'));
  assert.equal(applyDeepLink(chunk, 'lines-41-80').stable, false);
});

test('Nord chips: section_key token round-trips, gone resolves null', () => {
  const { summarizeDoc } = reader();
  const { sectionDeepLink, encodeDeepLink, decodeDeepLink,
    resolveGlanceTarget, glanceSectionChipsHtml } = nord();
  const sum = summarizeDoc('roost-dev/x.md',
    '# Title\nintro\n\n## Alpha\nbody\n');
  const link = sectionDeepLink(sum.path, sum.sections[1]);
  assert.deepEqual(decodeDeepLink(encodeDeepLink(link)),
    { path: 'roost-dev/x.md', section_key: 'title/alpha' });
  assert.equal(resolveGlanceTarget(sum, encodeDeepLink(link)).index, 1);
  assert.equal(resolveGlanceTarget(sum, 'roost-dev/x.md#title/gone'),
    null);
  const chips = glanceSectionChipsHtml(sum, { openKeys: ['title'] });
  assert.match(chips, /data-doc="roost-dev\/x\.md"/);
  assert.match(chips, /data-section-key="title\/alpha"/);
  assert.match(chips, /aria-expanded="true"/);
});

test('Nord empty states: error > loading > filtered > empty', () => {
  const { glanceSectionState, glanceEmptyHtml, glanceAllEmpty } = nord();
  assert.equal(glanceSectionState('docs', { items: [], error: 'x' }).kind,
    'error');
  assert.equal(glanceSectionState('docs', { items: null }).kind, 'loading');
  const filtered = glanceSectionState('docs',
    { items: [], total: 9, filter: 'zzz' });
  assert.equal(filtered.kind, 'filtered');
  assert.match(glanceEmptyHtml(filtered), /data-action="clear-filter"/);
  assert.match(glanceEmptyHtml(filtered), /No docs match/);
  const empty = glanceSectionState('docs', { items: [] });
  assert.equal(empty.kind, 'empty');
  assert.equal(glanceEmptyHtml(
    glanceSectionState('docs', { items: [1] })), '');
  assert.equal(glanceSectionState('nope', { items: [] }), null);
  assert.ok(glanceAllEmpty([empty,
    glanceSectionState('runs', { items: [] })]));
  assert.ok(!glanceAllEmpty([empty, filtered]));
});

test('renderer wiring: search, chips, empty, roostOpenDoc', () => {
  const seg = html.slice(html.indexOf("tab === 'collab'"),
    html.indexOf('restoreMsgImgs(main, oldImgs)'));
  assert.match(seg, /searchSections\(sum, collabDocQuery\)/);
  assert.match(seg, /highlightSnippet\(sec\.snippet, sec\.ranges\)/);
  assert.match(seg, /match L/);
  assert.match(seg, /data-deep-link=/);
  assert.match(seg, /This doc is empty/);
  assert.match(seg, /clear-doc-search/);
  assert.match(seg, /glanceSectionChipsHtml\(collabSummaries\[d\.path\]/);
  assert.match(seg, /glanceAllEmpty\(glanceStates\)/);
  assert.match(seg, /glanceEmptyHtml\(glanceSectionState\('docs'/);
  assert.match(seg, /data-action="clear-filter"|clear-filter/);
  assert.match(html, /window\.roostOpenDoc = /);
  assert.match(html, /pendingDocLink/);
  assert.match(html, /applyDeepLink\(sum, link/);
  assert.match(html, /That section is gone or renamed/);
  // Chip tap targets stay >=44px.
  assert.match(html, /\.chips \.chip\{min-height:44px/);
});
