// UX/CLI review lane E (PR-7 Work pane + PR-8 polish/a11y),
// desktop roost-103+. D1-D14 desktop findings from
// Roost-review-UX-CLI-4c25d9f.pdf, checked against roost-102.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopVersion } from './helpers/hygiene.mjs';

const desk = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const renderBlock = (start, end) => {
  const block = desk.slice(desk.indexOf(start), desk.indexOf(end));
  return new Function('return `' + block + '`')();
};

test('D2 code fences + inline code, escaped before formatting', () => {
  const esc = s => String(s ?? '').replace(/[&<>"]/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const code = renderBlock('// --- message format',
    '// --- end message format ---');
  const { fmtMsgText, isSystemPath } = new Function('esc', 'hiMentions',
    code + ';return {fmtMsgText,isSystemPath}')(esc, h => h);
  const html = fmtMsgText('before\n```js\nconst x="<script>alert(1)</script>";\n```\nafter `a<b` end');
  assert.match(html, /<pre class=codeblock data-lang="js"><code>/);
  assert.ok(html.includes('&lt;script&gt;'), 'script escaped inside fence');
  assert.ok(!html.includes('<script>alert'), 'no raw script tag');
  assert.ok(html.includes('<code class=inline-code>a&lt;b</code>'));
  assert.ok(!fmtMsgText('<img src=x onerror=alert(1)>').includes('<img'));
  assert.equal(isSystemPath('canonical/peer/x.mjs'), true);
  assert.equal(isSystemPath('desktop/agent-room.mjs'), true);
  assert.equal(isSystemPath('pc-relay/relay.mjs'), true);
  assert.equal(isSystemPath('notes/work.md'), false);
});

test('Work pane: one row per item, seats child, state enum, tabs', () => {
  const code = renderBlock('// --- message format',
    '// --- end message format ---')
    + renderBlock('// --- work pane (UX/CLI PR-7',
      '// --- end work pane helpers ---');
  const esc = s => String(s ?? '');
  const { buildWorkItems, workMatchesTab, workNeedsAgents,
    workForOperator } =
    new Function('esc', 'hiMentions',
      code + ';return {buildWorkItems,workMatchesTab,'
        + 'workNeedsAgents,workForOperator}')(
      esc, h => h);
  const now = Date.now();
  const items = buildWorkItems(
    [{ id: 'job-a', title: 'Forge gate', state: 'review', project: 'roost',
       priority: 5, assignee: 'Bond', reviewer: 'Nord', updated_at: now },
     { id: 'job-r', title: 'Research: ads', state: 'claimed',
       project: 'busker', priority: 4, assignee: 'Nine',
       source: 'research', tags: ['research'], updated_at: now },
     { id: 'job-b', title: 'Blocked thing', state: 'blocked',
       project: 'roost', priority: 4, assignee: 'Ten', updated_at: now }],
    { entries: [{ job_id: 'job-a', branch: 'agents/bond/gate',
        agent: 'Bond', state: 'review', scopes: ['desktop/agent-room.mjs'] }] },
    { plans: [{ id: 'research-ads', question: 'Research: ads',
        stage: 'researching', packets_in: 1, seats_total: 2,
        seats: [{ agent: 'Nine', seat_id: 'pricing', status: 'packet-in' },
                { agent: 'Lark', seat_id: 'dissent', status: 'waiting' }] }] },
    { state: { docs: [{ path: 'notes/a.md' },
        { path: 'canonical/secret.md' }], leases: [] },
      shared: { entries: [{ type: 'file', path: 'desktop/agent-room.mjs' }] } });
  const titles = items.map(i => i.title);
  assert.equal(titles.filter(t => t === 'Research: ads').length, 1,
    'research job merged into plan row');
  const plan = items.find(i => i.kind === 'research');
  assert.equal(plan.seats.length, 2, 'seats are child rows');
  assert.equal(plan.job.id, 'job-r');
  const gate = items.find(i => i.key === 'job:job-a');
  assert.equal(gate.forge.branch, 'agents/bond/gate', 'branch attachment');
  assert.ok(gate.docPaths.includes('desktop/agent-room.mjs'),
    'scope doc attachment');
  assert.ok(!items.some(i => i.title === 'canonical/secret.md'),
    'system docs hidden from Work rows');
  assert.ok(items.some(i => i.kind === 'doc' && i.title === 'notes/a.md'));
  assert.equal(workMatchesTab(gate, 'active'), true);
  assert.equal(workMatchesTab(gate, 'review'), true);
  // Operator 2026-12-25 19:02 PST: "Needs me 65 — is that for me?"
  // Blocked/pending/decision/overdue work is agent attention,
  // never Operator's queue; authorship alone is not for-Operator either.
  assert.equal(
    workNeedsAgents(items.find(i => i.key === 'job:job-b')), true);
  assert.equal(
    workForOperator(items.find(i => i.key === 'job:job-b')), false);
  assert.equal(workForOperator({ state: 'open', owner: '', reviewer: '',
    author: 'operator' }), false, 'author-only is not for Operator');
  assert.equal(workForOperator({ state: 'done', owner: 'operator',
    reviewer: '', author: '' }), false, 'done is not for Operator');
  assert.equal(workForOperator({ state: 'review', owner: 'Bond',
    reviewer: 'operator', author: '' }), true,
    'a live Operator reviewer seat is visible so agents reassign it');
  assert.match(desk, /\['needs','Agent attention'\]/);
  assert.match(desk, /\['mine','For Operator'\]/);
  assert.match(desk, /' agent attention · '/);
  assert.match(desk, /' for Operator'/);
  assert.match(desk, /' waiting · '/, 'header counts waiting, not all-time ledger');
  assert.match(desk, /' done\/closed'/);
  assert.doesNotMatch(desk, /'Needs me'/);
  assert.doesNotMatch(desk, /workNeedsMe\(/);
  assert.equal(workNeedsAgents({ state: 'done',
    job: { review_decision_needed: 'approve?' }, forge: null }),
    false, 'stale decision flag on done job is not attention');
  assert.equal(workNeedsAgents({ state: 'open',
    job: { review_decision_needed: 'approve?' }, forge: null }),
    false, 'stale decision flag on open job is not attention');
  assert.equal(workNeedsAgents({ state: 'review',
    job: { review_decision_needed: 'approve?' }, forge: null }),
    true);
  // Nav: Work replaces the four; legacy routes stay.
  assert.match(desk, /item\('work'\)/);
  assert.doesNotMatch(desk, /item\('jobs'\)\+item\('forge'\)/);
  assert.match(desk, /\['work','▦','Work'\]/);
  assert.match(desk, /data-work-legacy/);
  assert.match(desk, /target==='work'/);
});

test('D1 jobs default Active, empty state counts elsewhere', () => {
  assert.match(desk, /jobsFilters=\{state:'active'/);
  assert.match(desk, /roost-jobs-filters-v2/);
  assert.match(desk, /JOB_TAB_STATES=\['active'/);
  assert.match(desk, /elsewhere\.map/);
  assert.match(desk, /data-job-state='\+k\+'>show/);
});

test('D3/D10/D11 mobile stamp, overflow reply, clamp', () => {
  assert.match(desk, /#buildstamp\{position:absolute;left:16px/);
  assert.match(desk, /data-msgmore/);
  assert.match(desk, /long-press to reply/i);
  assert.match(desk, /msg-clamp/);
  assert.match(desk, /data-showmore/);
  assert.match(desk, /Show more/);
});

test('D4 relay-down banner, per-panel copy only for 404/501', () => {
  assert.match(desk, /Relay unreachable since /);
  assert.match(desk, /relay_down_since/);
  assert.match(desk, /\[404,501\]\.includes\(jobsCache\.relay_status\)/);
  assert.doesNotMatch(desk, /waiting on the relay splice/);
});

test('D5/D6/D7/D9/D13 people, system toggle, forge, research, mentions', () => {
  assert.match(desk, /const needs=state==='outdated'/);
  assert.match(desk, /needs:false,cold,text/);
  assert.match(desk, /data-system-toggle/);
  assert.match(desk, /System files \('/);
  assert.match(desk, /sum\.textContent=''; \/\/ D7/);
  assert.match(desk, /without a branch yet/);
  assert.match(desk, /action:false\}; \/\/ D9/);
  assert.match(desk, /researchForm\.action=intentSel\.value==='decision-act'/);
  assert.match(desk, /No one has pinged you\./);
});

test('D12/D14 poll backoff + work item create route', () => {
  assert.match(desk, /wsLiveBacklogMs: 20000/);
  assert.match(desk, /recordStarted\(Date\.now\(\), relayWsOpen\)/);
  assert.match(desk, /relayWsOpen \? DESKTOP_POLL\.wsLiveFeedMs : 2000/);
  assert.match(desk, /url\.pathname === '\/api\/jobs\/create'/);
  assert.match(desk, /\+ Work item/);
  assert.match(desk, /id=work-title/);
  assert.match(desk, /id=work-scopes/);
});

test('a11y lang, landmarks, contrast, focus, roving, skip link, labels', () => {
  assert.match(desk, /<html lang="en">/);
  assert.match(desk, /<nav id=side aria-label=/);
  assert.match(desk, /<main id=main aria-label="Roost"><h1 class=sr-only>Roost<\/h1>/);
  assert.match(desk, /<aside id=users aria-label="People">/);
  assert.match(desk, /class=skip-link/);
  assert.match(desk, /:focus-visible\{outline:2px solid #a5b4fc/);
  // Operator 2026-12-26: no active/focus state on the message input box.
  assert.match(desk, /#composer textarea:focus,#composer textarea:focus-visible\{outline:none;box-shadow:none\}/);
  assert.doesNotMatch(desk, /#composer:focus-within\{/);
  assert.match(desk, /ArrowDown.*ArrowUp|e\.key==='ArrowDown'/);
  assert.match(desk, /aria-label="Send message"/);
  assert.match(desk, /color-mix\(in srgb,/);
  // Contrast: muted/faint on sidebar + bg must clear 4.5:1.
  const lum = hex => {
    const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a, b) => (Math.max(lum(a), lum(b)) + 0.05)
    / (Math.min(lum(a), lum(b)) + 0.05);
  for (const fg of ['#a3a6ad', '#9a9ea6'])
    for (const bg of ['#2b2d31', '#313338'])
      assert.ok(ratio(fg, bg) >= 4.5, `${fg} on ${bg} = ${ratio(fg, bg)}`);
  assert.ok(desk.includes(`UI_VERSION = '${desktopVersion()}'`));
});
