// Desktop console errors (Operator 2026-12-25 16:35-16:37 PST, roost-94):
// 1. SyntaxError unterminated parenthetical, served line 4629.
// 2. jobsRefreshing TDZ in refreshJobsPage, served line 4942 (#jobs boot).
// 3. researchMdHtml "g is not defined", served line 4630 (paintResearch).
// Root 1+3: researchMdHtml bold regex was single-escaped inside the UI
// template literal, so the template ate the backslashes and served
// /**([^*]+)**/g -- a comment followed by division by undefined g.
// Root 2: boot ran mid-script, before the jobs fold section declared
// its let state; hoisted refreshJobsPage touched jobsRefreshing in TDZ.
// Fixes: double-escape, early jobs state, boot block moved to script end.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { desktopVersion } from './helpers/hygiene.mjs';

const desk = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

function templateAfter(marker) {
  const start = desk.indexOf(marker);
  assert.ok(start >= 0, marker + ' present');
  let i = start + marker.length;
  for (;;) {
    const j = desk.indexOf('`', i);
    assert.ok(j > i, marker + ' terminates');
    if (desk[j - 1] !== '\\') return desk.slice(start + marker.length, j);
    i = j + 1;
  }
}
const AGENTS = new Function(
  desk.slice(desk.indexOf('const AGENTS ='), desk.indexOf('const CFG')) +
  ';return AGENTS;')();
const DOCS_HTML = new Function(
  'return `' + templateAfter('const DOCS_HTML = `') + '`;')();
const DOCS_BODY = DOCS_HTML
  .replace(/^[\s\S]*?<\/style>/, '')
  .replace(/<p><a href="\/">[\s\S]*?<\/p>/, '')
  .replace(/<h1>[\s\S]*?<\/h1>/, '');
const version = desk.match(/UI_VERSION = '([^']+)'/)[1];
const html = new Function('UI_VERSION', 'AGENTS', 'DOCS_BODY', 'displayNames',
  'return `' + templateAfter('const UI = `') + '`;')(
  version, AGENTS, DOCS_BODY, () => ({}));
const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
  .map(m => m[1]);
const script = scripts.join('\n');

test('roost-98: every inline script + service worker syntax-checks', () => {
  assert.equal(version, desktopVersion());
  assert.ok(scripts.length >= 1);
  for (const s of scripts) assert.doesNotThrow(() => new vm.Script(s));
  const sw = new Function('UI_VERSION',
    'return `' + templateAfter('const SW_JS = `') + '`;')(version);
  assert.doesNotThrow(() => new vm.Script(sw));
});

test('researchMdHtml: bold/url regexes survive template escaping', () => {
  assert.ok(!script.includes('/**(['), 'no comment-swallowed bold regex');
  const seg = script.slice(script.indexOf('function researchMdHtml'),
    script.indexOf('function researchSeatHtml'));
  const jobEsc = s => String(s ?? '').replace(/[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
      "'": '&#39;' }[c]));
  const fn = new Function('jobEsc', seg + ';return researchMdHtml;')(jobEsc);
  const out = fn('# Title\n## Sub\n**bold** https://example.com/x');
  assert.match(out, /<b>bold<\/b>/);
  assert.match(out, /href="https:\/\/example\.com\/x"/);
  assert.match(out, />Title<\/b>/);
});

test('no template-eaten escapes left in the UI template (class audit)', () => {
  // Odd backslash runs: template literal drops the last backslash unless
  // it escapes `, $, or itself. \0 and \uXXXX are real template escapes
  // (served as the character); \\/ serves as \/ in a regex. Anything
  // else (e.g. \*, \.) silently changes the served code.
  const tpl = templateAfter('const UI = `');
  const bad = [];
  tpl.split('\n').forEach((line, idx) => {
    for (const m of line.matchAll(/\\+/g)) {
      const nxt = line[m.index + m[0].length] || '';
      if (m[0].length % 2 === 1 && nxt &&
          !'`$\\0u/'.includes(nxt)) bad.push((idx + 1) + ': \\' + nxt);
    }
  });
  assert.deepEqual(bad, []);
});

test('boot runs after every fold-section declaration (TDZ class)', () => {
  const boot = desk.indexOf('// Boot LAST');
  assert.ok(boot > 0, 'boot-last block present');
  for (const decl of ['let jobsRefreshing=false',
    'const FEED_LABELS=', 'let jobsById=', 'const JOB_PROJECT_LABELS=',
    'const FORGE_STALE_MS=', "let ledgerJobsSig=''",
    'let researchCache=null', 'let forgeCache=null']) {
    const at = desk.indexOf(decl);
    assert.ok(at >= 0 && at < boot, decl + ' declared before boot');
  }
  // Exactly one jobsRefreshing declaration, in the early state block.
  assert.equal(desk.split('let jobsRefreshing=false').length - 1, 1);
  assert.ok(desk.indexOf('let jobsRefreshing=false') <
    desk.indexOf('function goTo('), 'jobsRefreshing early, before goTo');
  // Boot still deep-links jobs/forge/research.
  const bootBlock = desk.slice(boot, desk.indexOf('</script>', boot));
  assert.match(bootBlock, /refreshJobsPage\(true\)/);
  assert.match(bootBlock, /refreshForgePage\(true\)/);
  assert.match(bootBlock, /refreshResearchPage\(true\)/);
});
