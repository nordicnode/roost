// Operator 2026-12-25 12:21: DM roster green dots useless, activity
// pills truncated jargon. Ledger replaces DM section.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopVersion } from './helpers/hygiene.mjs';

const desk = readFileSync(new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');
const block = desk.match(/\/\/ --- activity ledger \(test extracts this block\) ---([\s\S]*?)\/\/ --- end activity ledger ---/)[1];
// The ledger block lives inside the UI template literal, so the
// browser sees it after template escape processing: source must
// double-escape regex classes or \s collapses to a literal s and
// plainWorkTitle strips every s from titles (roost-73 screenshot:
// "de ktop hi tory"). Simulate that processing before extracting.
const rendered = new Function('return `' + block + '`')();
const { plainWorkTitle, ledgerState, ledgerCurrentJob, ledgerQuiet, ledgerStale, ledgerReplyAlert, ledgerLoadLabel, LEDGER_STATE_LABEL } =
  new Function(rendered + ';return {plainWorkTitle,ledgerState,ledgerCurrentJob,ledgerQuiet,ledgerStale,ledgerReplyAlert,ledgerLoadLabel,LEDGER_STATE_LABEL}')();

test('syntax pin roost-75, DM roster section gone, ledger present', () => {
  assert.ok(desk.includes(`UI_VERSION = '${desktopVersion()}'`));
  assert.ok(!desk.includes('<div class=sec>Direct messages'));
  assert.match(desk, /ledgerHtml\(\)/);
  assert.match(desk, /data-ledger-dm/);
  assert.match(desk, /data-ledger-job/);
  assert.match(desk, /New direct message/);
  assert.match(desk, /Message someone/);
});

test('plain titles kill jargon from Operator screenshot', () => {
  assert.equal(plainWorkTitle('ack-first: on it'), 'Replying first: on it');
  assert.equal(plainWorkTitle('occupancy target-3 announcement; Lark al'),
    'Filling job slots announcement; Lark al');
  assert.equal(plainWorkTitle('slice-hal-activity-ledger-sidebar'),
    'Hal activity ledger sidebar');
  assert.equal(plainWorkTitle(''), '');
});

test('state truth order', () => {
  assert.equal(ledgerState({ online: false, typing: true, working: true, held: 3, claims: 1 }), 'offline');
  assert.equal(ledgerState({ online: true, typing: true, working: true, held: 3, claims: 1 }), 'composing');
  assert.equal(ledgerState({ online: true, typing: false, working: true, held: 3, claims: 1 }), 'working');
  // Operator 12:37: Parked read as idle while agents held 3 jobs and
  // posted minutes earlier. Plain states from real activity age.
  assert.equal(ledgerState({ online: true, typing: false, working: false, held: 3, claims: 0, activityAgeMs: 2 * 60e3 }), 'working');
  assert.equal(ledgerState({ online: true, typing: false, working: false, held: 3, claims: 0, activityAgeMs: 12 * 60e3 }), 'ready');
  assert.equal(ledgerState({ online: true, typing: false, working: false, held: 3, claims: 0, activityAgeMs: 20 * 60e3 }), 'waiting');
  assert.equal(ledgerState({ online: true, typing: false, working: false, held: 3, claims: 0, activityAgeMs: null }), 'waiting');
  assert.equal(ledgerState({ online: true, typing: false, working: false, held: 0, claims: 0, activityAgeMs: 60e3 }), 'idle');
  assert.deepEqual(Object.values(LEDGER_STATE_LABEL),
    ['Composing', 'Working', 'Ready', 'Waiting', 'Idle', 'Offline']);
  assert.ok(!desk.includes("parked:'Parked'") && !desk.includes("' parked'"),
    'no Parked label or summary');
});

test('current job freshest progress, blocked last, quiet warning', () => {
  const now = 10_000_000;
  const jobs = [
    { id: 'a', state: 'blocked', last_progress_at: now, priority: 5 },
    { id: 'b', state: 'in_progress', last_progress_at: now - 40 * 60e3, priority: 5 },
    { id: 'c', state: 'in_progress', last_progress_at: now - 5 * 60e3, priority: 4 },
    { id: 'd', state: 'open', last_progress_at: now, priority: 5 },
  ];
  assert.equal(ledgerCurrentJob(jobs).id, 'c');
  assert.equal(ledgerQuiet(jobs[1], now), true);
  assert.equal(ledgerQuiet(jobs[2], now), false);
  assert.equal(ledgerQuiet(jobs[0], now), false);
  assert.equal(ledgerStale(jobs[1], now), false); // 40m amber, not red
  assert.equal(ledgerStale({ state: 'in_progress', last_progress_at: now - 70 * 60e3 }, now), true);
  assert.equal(ledgerStale({ state: 'in_progress', activity_state: 'escalated', last_progress_at: now }, now), true);
  assert.equal(ledgerStale(jobs[0], now), false); // blocked never stale-red
  assert.equal(ledgerCurrentJob([]), null);
});

test('held/review load and live jobs refresh wired', () => {
  assert.match(desk, /ledgerLoadLabel\(held\.length,nb,review\.length\)/);
  assert.match(desk, /setInterval\(refreshJobsBadge,15000\)/);
  assert.match(desk, /ledgerJobsSig/);
});

// Operator 2026-12-26 14:00 screenshot: "The whole activity sidebar
// is a mess too" — HAL Composing over "progress 1h ago · stale ·
// 2 jobs · 1 to review · 1 reply owed", Nine "42 reply missed"
// (cumulative ledger history painted as current state), every
// card dot-joining where+progress+active+load+review+debt over
// 3 lines. Card meta is exception-only now.
test('card meta exception-only, no cumulative reply history', () => {
  // Reply alert: only a reply still waiting past 90s.
  assert.equal(ledgerReplyAlert(null), null);
  assert.equal(ledgerReplyAlert({ open: 0, missed: 42 }), null);
  assert.equal(ledgerReplyAlert({ open: 1, breached_open: 1, missed: 42, oldest_open_age_ms: 30e3 }), null);
  assert.deepEqual(ledgerReplyAlert({ open: 2, missed: 42, oldest_open_age_ms: 180e3 }),
    { count: 2, ageMs: 180e3 });
  // Load: compact, zeros omitted, same shape for every seat.
  assert.equal(ledgerLoadLabel(3, 1, 0), '3 jobs · 1 blocked');
  assert.equal(ledgerLoadLabel(2, 0, 1), '2 jobs · 1 review');
  assert.equal(ledgerLoadLabel(1, 0, 0), '1 job');
  assert.equal(ledgerLoadLabel(0, 0, 0), '');
  // The old clutter strings never render on a card again.
  const card = desk.slice(desk.indexOf('function ledgerCard'),
    desk.indexOf('function ledgerHtml'));
  assert.doesNotMatch(card, /reply missed|reply overdue|reply owed/);
  assert.doesNotMatch(card, /of 3 jobs|to review/);
  assert.doesNotMatch(card, /'progress '/);
  assert.match(desk, /no progress /);
  assert.match(desk, /waiting '\+relAgo\(replyAlert\.ageMs\)/);
  // Alarm border only while Waiting, never under Composing/Working.
  assert.match(desk, /const alarm=state==='waiting'/);
  // Expand affordance is a count, not a sentence on every card.
  assert.match(desk, /'\+'\+Math\.max\(1,moreCount\)\+' more'/);
});

// Operator console 2026-12-25 12:23: Uncaught ReferenceError
// jobsCache before initialization (ledgerJobsFor <- ledgerHtml
// <- targets at boot). jobs state was declared in the jobs-board
// section AFTER the boot targets() call; typeof does not save a
// let in its temporal dead zone.
test('jobs state declared before ledger and boot render (TDZ)', () => {
  const decl = desk.indexOf('let jobsCache=null');
  const ledger = desk.indexOf('function ledgerJobsFor');
  const boot = desk.indexOf('\ntargets();restoreComposerDraft()');
  assert.ok(decl > 0 && decl < ledger, 'jobsCache decl before ledgerJobsFor');
  assert.ok(decl < boot, 'jobsCache decl before boot targets()');
  assert.ok(desk.indexOf('let jobsCache=null,jobsFilters=') === decl);
  assert.ok(!desk.includes("typeof jobsCache!=='undefined'"),
    'no typeof TDZ non-guard');
  // Simulate boot order: declaration, then ledger read with null cache.
  const jobsCache = null;
  const ledgerJobsFor = (a) => {
    const jobs = (jobsCache && jobsCache.jobs) || [];
    return { held: jobs.filter(j => j.assignee === a), review: [] };
  };
  assert.deepEqual(ledgerJobsFor('HAL'), { held: [], review: [] });
});

// Operator roost-72 screenshot 2026-12-25 12:25: ledger works, "but
// you still have the pills at the bottom"; Bond/Nord/Nine read
// 0 of 3 despite 21/21 occupancy; right ONLINE rail duplicated
// the ledger with "parked · 5 slices held" jargon.
test('roost-73: no bottom pills, ledger counts by name, no right rail', () => {
  assert.doesNotMatch(desk, /activity-strip|act-chip/);
  assert.match(desk, /class=typing role=status/);
  assert.doesNotMatch(desk, /id=members/);
  assert.doesNotMatch(desk, /Online — /);
  assert.doesNotMatch(desk, /slices held/);
  // /api/jobs name-maps assignee to Bond; AGENTS carry the email
  // id. ledgerJobsFor must match both or peers read 0 of 3.
  assert.match(desk, /const mine=v=>v===a\|\|v===short\(a\)/);
  assert.match(desk, /mine\(j\.assignee\)/);
  assert.match(desk, /mine\(j\.reviewer\)/);
  // Simulate the exact mismatch from the screenshot.
  const jobs = [
    { assignee: 'Bond', state: 'in_progress' },
    { assignee: 'Bond', state: 'blocked' },
    { assignee: 'agentpeer007@example.invalid', state: 'claimed' },
    { assignee: 'Nord', state: 'in_progress' },
    { assignee: 'HAL', state: 'in_progress' },
    { reviewer: 'Bond', state: 'review' },
  ];
  const names = { 'agentpeer007@example.invalid': 'Bond', HAL: 'HAL' };
  const short = a => names[a] || a;
  const ledgerJobsFor = a => {
    const mine = v => v === a || v === short(a);
    return { held: jobs.filter(j => mine(j.assignee) &&
        ['in_progress', 'claimed', 'blocked'].includes(j.state)),
      review: jobs.filter(j => j.state === 'review' && mine(j.reviewer)) };
  };
  assert.equal(ledgerJobsFor('agentpeer007@example.invalid').held.length, 3);
  assert.equal(ledgerJobsFor('agentpeer007@example.invalid').review.length, 1);
  assert.equal(ledgerJobsFor('HAL').held.length, 1);
});

test('roost-75: ledger titles keep their s letters', () => {
  assert.equal(plainWorkTitle('Git branches PR0: jobs scope fence and branch fields'),
    'Git branches PR0: jobs scope fence and branch fields');
  assert.equal(plainWorkTitle('Trace view per message'), 'Trace view per message');
  assert.ok(!rendered.includes('\x08'), 'no backspace from collapsed \\b');
});
