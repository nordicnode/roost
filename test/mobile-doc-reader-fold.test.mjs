// Android 0.4.7 fold: Bond mobile-doc-reader v2 (section_key)
// + Nord mobile-collab-summary folder cards into the 0.4.6
// people-card glance. Summary first, detail behind a tap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { androidVersion, androidBuildVersion } from './helpers/hygiene.mjs';

const html = readFileSync(
  new URL('../android/assets/index.html', import.meta.url), 'utf8');
const build = readFileSync(
  new URL('../android/build.sh', import.meta.url), 'utf8');

function helpers() {
  const seg = html.slice(html.indexOf('// --- mobile doc reader model'),
    html.indexOf('// --- mobile collab glance helpers'));
  const glance = html.slice(html.indexOf('// --- mobile collab glance helpers'),
    html.indexOf('async function loadCollabHist'));
  const denied = html.slice(html.indexOf('const deniedDoc'),
    html.indexOf('function diffOp'));
  const fn = new Function(denied + seg + glance +
    '; return { summarizeDoc, splitSections, defaultOpenSectionKeys,' +
    ' pruneOpenSectionKeys, resolveSection, resolveSectionIndex,' +
    ' filterSections, docsByFolder };');
  return fn();
}

test('version everywhere (0.4.9 fold on top)', () => {
  assert.ok(html.includes(`id="app-ver">${androidVersion()}<`));
  assert.ok(build.includes(`--version-name ${androidBuildVersion()}`));
});

test('Bond reader: summary, sections, section_key stable', () => {
  const { summarizeDoc, defaultOpenSectionKeys, pruneOpenSectionKeys,
    resolveSection, resolveSectionIndex, filterSections } = helpers();
  const doc = '# Title\nintro line\n\n## Alpha\nbody a\n\n## Beta\n```\n# not a heading\n```\nbody b\n';
  const sum = summarizeDoc('roost-dev/x.md', doc);
  assert.equal(sum.title, 'Title');
  assert.equal(sum.folder, 'roost-dev');
  assert.equal(sum.name, 'x.md');
  assert.ok(sum.preview.includes('intro'));
  assert.deepEqual(sum.sections.map(s => s.section_key),
    ['title', 'title/alpha', 'title/beta']);
  assert.ok(sum.sections[2].body.includes('# not a heading'));
  // Open state by key survives an insert above (index would drift).
  const open = defaultOpenSectionKeys(sum);
  const sum2 = summarizeDoc('roost-dev/x.md',
    '# Title\nintro line\n\n## New\ninserted\n\n## Alpha\nbody a\n\n## Beta\nbody b\n');
  assert.deepEqual(pruneOpenSectionKeys(sum2, [...open, 'gone/key']), open);
  assert.equal(resolveSection(sum2, 'title/beta').title, 'Beta');
  assert.equal(resolveSectionIndex(sum2, 'title/beta'), 3);
  assert.equal(resolveSection(sum2, 'nope'), null);
  // Duplicates suffixed, headingless long doc chunks.
  const dup = summarizeDoc('a.md', '# T\n\n## Same\n1\n\n## Same\n2\n');
  assert.deepEqual(dup.sections.map(s => s.section_key),
    ['t', 't/same', 't/same-2']);
  const chunk = summarizeDoc('log.txt',
    Array.from({ length: 90 }, (_, i) => 'line ' + i).join('\n'));
  assert.deepEqual(chunk.sections.map(s => s.section_key),
    ['lines-1-40', 'lines-41-80', 'lines-81-90']);
  assert.equal(filterSections(sum, 'not a heading')[0].section_key, 'title/beta');
  // Model emits data only, no markup.
  assert.ok(!JSON.stringify(sum).includes('<details'));
});

test('Nord cards: folder groups capped, denied hidden', () => {
  const { docsByFolder } = helpers();
  const docs = [
    { path: 'roost-dev/a.md', version: 1 },
    { path: 'roost-dev/b.md', version: 2 },
    { path: 'android/assets/index.html', version: 30 },
    { path: 'top.md', version: 0 },
    { path: 'roost-dev/relay-token.txt', version: 1 },
    { path: '.env', version: 1 },
    { path: 'x/secret.key', version: 1 },
  ];
  const groups = docsByFolder(docs);
  assert.equal(groups[0].name, 'roost-dev');
  assert.equal(groups[0].items.length, 2);
  const all = groups.flatMap(g => g.items.map(d => d.path));
  assert.ok(!all.some(p => /token|\.env|\.key/.test(p)));
  assert.ok(groups.some(g => g.name === 'top level'));
  // Renderer: groups collapsed + capped, search flat capped 30.
  assert.match(html, /details class="folder-group"/);
  assert.match(html, /folderGroups\.slice\(0, 12\)/);
  assert.match(html, /sortGlanceCards\(gr\.items\.map[\s\S]*?\.slice\(0, 30\)/); // 0.4.9 attention-sorted, still capped
  assert.match(html, /\.slice\(0, 30\)/);
});

test('reader renderer: summary first, no pre wall by default', () => {
  const seg = html.slice(html.indexOf("tab === 'collab'"),
    html.indexOf('restoreMsgImgs(main, oldImgs)'));
  assert.match(seg, /doc-summary/);
  assert.match(seg, /data-section-card=/);
  assert.match(seg, /data-section=/); // outline tap
  assert.match(seg, /collabOpenSections\.has\(sec\.section_key\)/);
  assert.match(seg, /pruneOpenSectionKeys\(sum/);
  assert.match(seg, /id="docSearch"/);
  assert.match(seg, /filterSections\(sum, collabDocQuery\)/);
  assert.match(seg, /View full text/); // Nord toggle
  assert.match(seg, /Showing first 200,000 chars/);
  // Full pre only behind the toggle.
  assert.match(seg, /collabDocFull\s*\?\s*`<pre class="doc">/);
  // 0.4.6 glance kept: people first, changed files.
  assert.ok(seg.indexOf('People — who') < seg.indexOf('Changed files'));
  // Tap targets.
  assert.match(html, /\.outline button\{[^}]*min-height:44px/);
  assert.match(html, /details\.sec-card>summary\{[^}]*min-height:52px/);
  assert.match(html, /details\.folder-group>summary\{[^}]*min-height:48px/);
  // Reset + seed on open.
  assert.match(html, /collabOpenSections = new Set\(defaultOpenSectionKeys\(/);
});
