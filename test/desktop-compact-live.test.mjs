// Desktop compact/live fixes (Operator screenshot 2026-12-24 09:14 PST):
// claim/intent wall at the bottom of #chat, duplicate 008 replies,
// truncated presence statuses, stale member lines, and HAL replies
// reading "delivered 0 live" because the desktop had no relay
// WebSocket. Pure helpers are extracted from the single-file desktop
// client (importing it would start the server).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { desktopVersion } from './helpers/hygiene.mjs';

const desktop = readFileSync(
  new URL('../desktop/agent-room.mjs', import.meta.url), 'utf8');

function extract(startMarker, endMarker, prelude = '', ret) {
  const start = desktop.indexOf(startMarker);
  const end = desktop.indexOf(endMarker);
  assert.ok(start >= 0 && end > start, `${startMarker} block present`);
  return new Function(`${prelude}\n${desktop.slice(start, end)}\nreturn ${ret};`)();
}

// --- display dedupe: consecutive near-identical collapse ---
const { dedupeForDisplay, nearIdenticalText } = extract(
  '// --- dedupe (inline copy', '// --- end dedupe ---',
  `const ME = 'operator';
   const convOf = m => m.channel || m.to || 'activity';
   const mentionsOf = m => ({ mentions: m.mentions || [],
     everyone: m.mention_everyone === true });`,
  '{ dedupeForDisplay, nearIdenticalText }');

const P008 = 'agentpeer008@example.invalid';
let seq = 0;
const msg = (from, text, ts, over = {}) => ({
  msg_id: `m-${++seq}`, from, to: null, channel: 'chat',
  payload: { text }, ts, ...over,
});
const LONG = 'Yep, I can see the screenshot and the claim bar is taking '
  + 'over the bottom of the chat window, fixing that now.';

test('duplicate replies minutes apart collapse to the first', () => {
  const t0 = 1_000_000;
  const out = dedupeForDisplay([
    msg(P008, LONG, t0),
    msg(P008, LONG, t0 + 3 * 60_000), // past 15s/60s fanout windows
    msg(P008, `${LONG} Almost done.`, t0 + 4 * 60_000), // near-identical
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].payload.text, LONG);
});

test('distinct consecutive messages are never hidden', () => {
  const t0 = 2_000_000;
  const cases = [
    // different numbers = a real update
    [msg(P008, `${LONG} Tests 10/10.`, t0),
     msg(P008, `${LONG} Tests 9/10.`, t0 + 60_000)],
    // negation flip
    [msg(P008, LONG, t0),
     msg(P008, LONG.replace('fixing that now', 'not fixing that now'),
       t0 + 60_000)],
    // short repeats can be distinct answers
    [msg(P008, 'yes', t0), msg(P008, 'yes please', t0 + 60_000)],
    // another sender in between breaks consecutiveness
    [msg(P008, LONG, t0), msg('HAL', 'ok', t0 + 1000),
     msg(P008, LONG, t0 + 60_000)],
    // same text in a different conversation
    [msg(P008, LONG, t0),
     msg(P008, LONG, t0 + 60_000, { channel: 'osdf-dev' })],
    // Operator's own repeats stay
    [msg('operator', LONG, t0, { mine: true }),
     msg('operator', LONG, t0 + 60_000, { mine: true })],
    // outside the 10 minute window
    [msg(P008, LONG, t0), msg(P008, LONG, t0 + 11 * 60_000)],
    // files never collapse on text
    [msg(P008, LONG, t0, { payload: { text: LONG, file: { name: 'a.png' } } }),
     msg(P008, LONG, t0 + 60_000,
       { payload: { text: LONG, file: { name: 'b.png' } } })],
  ];
  for (const [i, input] of cases.entries())
    assert.equal(dedupeForDisplay(input).length, input.length, `case ${i}`);
  assert.equal(nearIdenticalText('hello?', 'hello'), false);
});

// --- compact claims (UI block; unescape template-literal doubling) ---
const claimsBlock = (() => {
  const start = desktop.indexOf('// --- compact claims');
  const end = desktop.indexOf('// --- end compact claims ---');
  assert.ok(start >= 0 && end > start);
  // The block lives inside the UI template literal: \\s in the file
  // renders as \s in the browser.
  return desktop.slice(start, end).replace(/\\\\/g, '\\');
})();
function compactWith({ claims, allMsgs = [], now }) {
  return new Function('claims', 'allMsgs', 'clockOff', 'chanOf',
    `${claimsBlock}\nreturn { compactClaims, claimFor, activeClaims };`)(
    claims, allMsgs, now - Date.now(),
    m => m.channel || m.to || null);
}

test('claim bar: unexpired only, grouped, one line (no +N row)', () => {
  const now = 10_000_000;
  const claim = (owner, intent, claimed_at, expires_at = now + 60_000) =>
    ({ owner, intent, claimed_at, expires_at, channel: 'chat' });
  const { compactClaims } = compactWith({ now, claims: [
    claim(P008, 'handling: morning all, what is broken?', now - 5000),
    claim('HAL', 'handling: morning all, what is broken?', now - 4000),
    claim('agentpeer007@example.invalid', 'fixing desktop claims', now - 3000),
    claim('agentpeer0012@example.invalid', 'relay ack breakdown', now - 2000),
    claim('agentpeer0010@example.invalid', 'typing indicator polish', now - 1000),
    claim('gjlg@example.invalid', 'expired work', now - 9000, now - 1),
    { ...claim('agentpeer009@example.invalid', 'other channel', now - 500),
      channel: 'osdf-dev' },
  ] });
  const { shown, more, groups, owners } = compactClaims('chat');
  assert.equal(shown.length, 1); // bar renders exactly one line
  assert.equal(groups.length, 4); // full list lives in the title
  assert.equal(more.length, 3);
  assert.equal(owners.length, 5);
  assert.equal(shown[0].intent, 'typing indicator polish');
  const grouped = groups
    .find(g => g.intent.startsWith('handling:'));
  assert.deepEqual(grouped.owners.sort(), ['HAL', P008].sort());
  assert.ok(!groups.some(g => g.intent === 'expired work'));
});

test('claim bar groups semantic duplicates (008/0012 screenshot)', () => {
  const now = 30_000_000;
  const { compactClaims } = compactWith({ now, claims: [
    { owner: P008, key: 'slice-collab-install-path-check', channel: 'chat',
      intent: 'verify collab CLI path/catchup from my install and report friction',
      claimed_at: now - 2000, expires_at: now + 60_000 },
    { owner: 'agentpeer0012@example.invalid', key: 'slice-collab-path-check',
      channel: 'chat',
      intent: 'verify collab cli discoverability across install paths and catchup from 0012',
      claimed_at: now - 1000, expires_at: now + 60_000 },
    { owner: 'HAL', key: 'slice-build-stamp', channel: 'chat',
      intent: 'visible build stamp', claimed_at: now - 500,
      expires_at: now + 60_000 },
  ] });
  const { groups, owners, shown } = compactClaims('chat');
  assert.equal(groups.length, 2); // duplicate slices = one group
  assert.deepEqual(groups.find(g => g.owners.includes(P008)).owners.sort(),
    [P008, 'agentpeer0012@example.invalid'].sort());
  assert.equal(owners.length, 3);
  assert.equal(shown.length, 1);
});

test('fulfilled handling claim hides once owner has posted', () => {
  const now = 20_000_000;
  const claims = [
    { owner: P008, intent: 'handling: are you there?', channel: 'chat',
      claimed_at: now - 120_000, expires_at: now + 180_000 },
    { owner: 'HAL', intent: 'building the relay fix', channel: 'chat',
      claimed_at: now - 120_000, expires_at: now + 180_000 },
  ];
  const allMsgs = [
    { from: P008, channel: 'chat', ts: now - 60_000 }, // replied: done
    { from: 'HAL', channel: 'chat', ts: now - 60_000 }, // intent post
  ];
  const { compactClaims, claimFor } = compactWith({ now, claims, allMsgs });
  const { shown } = compactClaims('chat');
  assert.deepEqual(shown.map(g => g.owners), [['HAL']]);
  assert.equal(claimFor(P008), null); // no stale member line
  assert.ok(claimFor('HAL')); // real work claim survives its intent post
});

// --- presence honesty: online only on a fresh (<45s) signal ---
const presenceBlock = (() => {
  const start = desktop.indexOf('// --- presence honesty');
  const end = desktop.indexOf('// --- end presence honesty ---');
  assert.ok(start >= 0 && end > start);
  return desktop.slice(start, end).replace(/\\\\/g, '\\');
})();
function presenceWith({ pres = {}, presDetail = {}, presLive = {},
    allMsgs = [], now }) {
  return new Function('pres', 'presDetail', 'presLive', 'allMsgs',
    'clockOff',
    `${presenceBlock}\nreturn { online, typingFresh, lastSeenAt, memberStatus, ONLINE_TTL_MS };`)(
    pres, presDetail, presLive, allMsgs, now - Date.now());
}

test('online: fresh heartbeat/ws/poll/typing/message only, 45s TTL', () => {
  const now = 50_000_000, A = 'agentpeer008@example.invalid';
  const on = over => presenceWith({ now, ...over }).online(A);
  assert.equal(presenceWith({ now }).ONLINE_TTL_MS, 45_000);
  // Heartbeat (local peer): fresh counts, 46s and hours-old do not.
  assert.equal(on({ pres: { [A]: now - 44_000 } }), true);
  assert.equal(on({ pres: { [A]: now - 46_000 } }), false);
  assert.equal(on({ pres: { [A]: now - 3 * 3600_000 } }), false);
  // ws_live/polling booleans count only from a fresh snapshot:
  // a stale checked_at (relay/desktop outage, last-known merge)
  // must not keep a dead agent online.
  assert.equal(on({ presLive: { [A]: { ws_live: true,
    checked_at: now - 5_000 } } }), true);
  assert.equal(on({ presLive: { [A]: { ws_live: true,
    checked_at: now - 46_000 } } }), false);
  assert.equal(on({ presLive: { [A]: { ws_live: true } } }), false);
  assert.equal(on({ presLive: { [A]: { polling: true,
    checked_at: now - 3 * 3600_000, last_poll_at: now - 3 * 3600_000 } } }),
    false);
  // Poll timestamp itself, fresh vs stale.
  assert.equal(on({ presLive: { [A]: { polling: false,
    last_poll_at: now - 10_000 } } }), true);
  assert.equal(on({ presLive: { [A]: { polling: false,
    last_poll_at: now - 60_000 } } }), false);
  // Typing: fresh counts toward online; 60s-old typing (indicator
  // TTL is 90s) alone does not.
  assert.equal(on({ presDetail: { [A]: { typing_channel: 'chat',
    typing_at: now - 10_000 } } }), true);
  assert.equal(on({ presDetail: { [A]: { typing_channel: 'chat',
    typing_at: now - 60_000 } } }), false);
  // A just-posted message counts; the old 5-minute window is gone.
  assert.equal(on({ allMsgs: [{ from: A, ts: now - 30_000 }] }), true);
  assert.equal(on({ allMsgs: [{ from: A, ts: now - 5 * 60_000 }] }), false);
  // Operator is the local user; unknown agents are offline, not online.
  assert.equal(presenceWith({ now }).online('operator'), true);
  assert.equal(on({}), false);
  // Hosted peers (009/gjlg, charter-known) count as seen for 210s
  // between ~2-minute check-ins, with no hosted flag needed in the
  // payload -- and still go stale honestly after that window.
  for (const H of ['agentpeer009@example.invalid', 'gjlg@example.invalid']) {
    const hon = over => presenceWith({ now, ...over }).online(H);
    assert.equal(hon({ pres: { [H]: now - 46_000 } }), true, H);
    assert.equal(hon({ pres: { [H]: now - 152_000 } }), true, H);
    assert.equal(hon({ pres: { [H]: now - 211_000 } }), false, H);
    assert.equal(hon({}), false, H);
  }
});

test('member status: offline last-seen, no stale claim/typing, full text', () => {
  const now = 60_000_000, A = 'gjlg@example.invalid';
  const stale = presenceWith({ now, pres: { [A]: now - 12 * 60_000 } });
  assert.equal(stale.online(A), false);
  // Stale hosted reads as hosted with its last check-in, never as
  // plain offline -- and no stale claim/typing rides along.
  assert.equal(stale.memberStatus(A,
    { intent: 'handling: old work' }, true),
    'hosted · last check-in 12m ago');
  assert.equal(presenceWith({ now }).memberStatus(A, null, false),
    'hosted · no check-in yet');
  assert.equal(presenceWith({ now }).memberStatus(
    'agentpeer009@example.invalid', null, false),
    'hosted · no check-in yet');
  const live = presenceWith({ now, pres: { [A]: now - 5_000 } });
  // roost-54: claim intent never shows in the member list (it
  // lives on collab/board); online + claim reads as plain role.
  assert.equal(live.memberStatus(A,
    { intent: 'handling: reply to operator in chat about presence' }, false),
    'Agent');
  assert.equal(live.memberStatus(A, null, true), 'typing…');
  assert.equal(live.memberStatus('HAL', null, false), 'offline');
});

test('claim bar dedupes owner+intent and one row per owner', () => {
  const now = 70_000_000, A = 'agentpeer0010@example.invalid';
  const claim = (owner, intent, claimed_at) =>
    ({ owner, intent, claimed_at, expires_at: now + 60_000,
      channel: 'chat' });
  const { compactClaims } = compactWith({ now, claims: [
    // Screenshot duplicate: same owner, two different intents.
    claim(A, 'HAL collab rename prototype reply', now - 1000),
    claim(A, 'reply to 007 pairing / 0012 route', now - 2000),
    // Same owner+intent under handling:/case/ellipsis variants.
    claim(P008, 'handling: reply to operator in chat', now - 3000),
    claim(P008, 'Reply to Operator in chat…', now - 4000),
    claim(P008, 'reply to operator in chat', now - 5000),
    // Truncated snippet of an intent the owner already shows.
    claim('HAL', 'fixing desktop presence honesty now', now - 6000),
    claim('HAL', 'fixing desktop presence…', now - 500),
  ] });
  const { shown, groups, owners } = compactClaims('chat');
  const rows = groups;
  // One rendered line; owners listed once even with two claims.
  assert.equal(shown.length, 1);
  assert.equal(owners.filter(a => a === A).length, 1);
  assert.ok(rows.some(g => g.owners.includes(A)
    && g.intent === 'reply to 007 pairing / 0012 route'));
  // Owner+intent variants collapse to a single row total.
  assert.equal(rows.filter(g => g.owners.includes(P008)).length, 1);
  assert.equal(rows.filter(g => g.owners.includes('HAL')).length, 1);
  assert.equal(rows.find(g => g.owners.includes('HAL')).intent,
    'fixing desktop presence honesty now');
});

// --- server-side live expiry (pure block, not in the UI template) ---
const { stampLive, expireLive, PRESENCE_TTL_MS } = extract(
  '// --- presence expiry', '// --- end presence expiry ---', '',
  '{ stampLive, expireLive, PRESENCE_TTL_MS }');

test('live entries expire 45s after their confirming snapshot', () => {
  const now = 80_000_000;
  assert.equal(PRESENCE_TTL_MS, 45_000);
  const stamped = stampLive(
    { a: { ws_live: true }, b: { polling: true }, junk: null }, now);
  assert.deepEqual(Object.keys(stamped).sort(), ['a', 'b']);
  assert.equal(stamped.a.checked_at, now);
  assert.deepEqual(Object.keys(expireLive(stamped, now + 44_000)).sort(),
    ['a', 'b']);
  assert.deepEqual(expireLive(stamped, now + 46_000), {});
  // Unstamped last-known booleans are dropped, never trusted.
  assert.deepEqual(expireLive({ a: { ws_live: true } }, now), {});
  assert.deepEqual(expireLive(null, now), {});
});

// --- relay websocket helpers ---
const { relayWsUrl, wsReconnectDelayMs, applyClaimFrame, canonicalClaimKey, isLiteralSliceKey } = extract(
  '// --- desktop websocket', '// --- end desktop websocket ---', '',
  '{ relayWsUrl, wsReconnectDelayMs, applyClaimFrame, canonicalClaimKey, isLiteralSliceKey }');

test('relay WS url: scheme, agent, token query, no token when empty', () => {
  assert.equal(relayWsUrl('http://127.0.0.1:8766', 'operator', ''),
    'ws://127.0.0.1:8766/ws?agent=operator&ack=1');
  assert.equal(relayWsUrl('https://pc.example.ts.net/', 'operator', 's e c'),
    'wss://pc.example.ts.net/ws?agent=operator&ack=1&token=s+e+c');
  const mid = () => 0.5;
  assert.deepEqual([1, 2, 3, 99].map(f => wsReconnectDelayMs(f, mid)),
    [1000, 2000, 4000, 30000]);
});

test('wiring: WS subscription, shared ingest, seen-on-view, live presence', () => {
  // Socket starts with the server, frames ingest (WS drain would
  // otherwise lose backlog), ack/pong frames ignored, poll remains.
  assert.match(desktop, /startRelayWs\(\); \/\/ live subscription/);
  assert.match(desktop, /new WebSocket\(relayWsUrl\(RELAY, ME, relayToken\(\)\)\)/);
  assert.match(desktop, /void enqueueIngest\(\[m\], true\)\n\s+\.then\(\(\) => ackDesktopBacklog\(\[m\]\)\)/); // roost-44 ack after ingest
  assert.match(desktop, /if \(!m\?\.msg_id \|\| !m\.from \|\| !m\.payload\) return;/);
  assert.match(desktop, /const fresh = await enqueueIngest\(backlogMessages, notify\);/); // roost-44 ack=1 poll
  assert.match(desktop, /AGENT_ROOM_NO_WS/);
  assert.doesNotMatch(desktop, /console\.log\([^)]*relayWsUrl/);
  // Seen: receipt + viewed conversation, deduped by msg_id.
  assert.match(desktop, /api\/messages\?target='\+encodeURIComponent\(target\)/);
  assert.match(desktop, /convOf\(m\) === view/);
  assert.match(desktop, /!seenPostedIds\.has\(m\.msg_id\)/);
  // Presence: relay live map reaches the UI and drives online().
  assert.match(desktop, /presence_live: pres\.live \|\| \{\}/);
  assert.match(desktop, /live\.ws_live\|\|live\.polling/);
  assert.match(desktop, /if\(r\.presence_live\)presLive=r\.presence_live;/); // roost-38 applyMeta
  // Claims: server drops expired; roost-54 renders NO claim bar
  // or intent wall in chat (internal: collab/board only), typing
  // indicator capped at 4 names + rest count.
  assert.match(desktop, /Number\(c\.expires_at\) > Date\.now\(\)/);
  assert.doesNotMatch(desktop, /class=claims/);
  assert.doesNotMatch(desktop, /class=claim-line/);
  assert.doesNotMatch(desktop, /is on it/);
  assert.match(desktop, /typing\.slice\(0,4\)/);
  // Member status: full available width, clean ellipsis + title,
  // no fixed 150px truncation.
  assert.doesNotMatch(desktop, /max-width:150px/);
  assert.match(desktop, /\.mem \.who\{flex:1;min-width:0\}/);
  assert.match(desktop, /title="'\+esc\(status\)\+'"/);
  assert.ok(desktop.includes(`UI_VERSION = '${desktopVersion()}'`));
  // Build stamp: full ui_version visible in a tiny fixed corner pill,
  // click-through, lifted above the mobile nav on small screens.
  assert.match(desktop, /<div id=buildstamp aria-label="Roost build \$\{UI_VERSION\}">\$\{UI_VERSION\}<\/div>/);
  assert.match(desktop, /#buildstamp\{position:fixed;right:8px;bottom:8px;z-index:70;pointer-events:none;[^}]*font-size:10px/);
  assert.match(desktop, /#buildstamp\{bottom:calc\(64px \+ env\(safe-area-inset-bottom\)\)\}/);
  // Presence honesty wiring: booleans only from a fresh snapshot,
  // live map replaced wholesale + stamped, fallback stamps only on
  // a confirmed agent, stale roster gets its own Offline section,
  // member status wraps instead of ellipsising.
  assert.match(desktop, /const PRESENCE_TTL_MS = 45_000;/);
  assert.match(desktop, /const ONLINE_TTL_MS=45e3;/);
  assert.doesNotMatch(desktop, /ONLINE_MS=5\*60e3/);
  assert.match(desktop, /live\.checked_at/);
  assert.match(desktop, /live: stampLive\(d\.live/);
  assert.match(desktop, /if \(confirmed\) presCache/);
  assert.match(desktop, /expireLive\(presCache\.live\)/);
  assert.match(desktop, /Offline — '\+off\.length/);
  // Roost-15: rail status clamps to 2 lines (was a text wall); the
  // full status text stays in the title tooltip, never truncated.
  assert.match(desktop, /\.mem \.who small\{[^}]*-webkit-line-clamp:2[^}]*overflow:hidden;overflow-wrap:anywhere\}/);
});

test('relay claim WS frames fold into the live claim list', () => {
  const now = 30_000_000;
  const claim = { key: 'slice-x', owner: P008, channel: 'chat',
    intent: 'fixing x', claimed_at: now, expires_at: now + 60_000, epoch: 1 };
  let claims = applyClaimFrame([], { kind: 'claim', event: 'claimed', claim }, now);
  assert.deepEqual(claims, [claim]);
  // renew/replace same key, expired entries pruned
  const renewed = { ...claim, expires_at: now + 120_000 };
  claims = applyClaimFrame(
    [...claims, { key: 'old', owner: 'HAL', expires_at: now - 1 }],
    { kind: 'claim', event: 'claimed', claim: renewed }, now);
  assert.deepEqual(claims, [renewed]);
  // release removes it; unrelated frames are ignored
  claims = applyClaimFrame(claims,
    { kind: 'claim', event: 'released', claim: renewed }, now);
  assert.deepEqual(claims, []);
  assert.deepEqual(applyClaimFrame(claims, { kind: 'pong' }, now), []);
  // wiring: socket handler routes claim frames before envelope check
  assert.match(desktop, /if \(m\?\.kind === 'claim'\) \{/);
  assert.match(desktop, /claims: applyClaimFrame\(presCache\.claims, m\)/);
});

test('desktop shared tree pane + file_key naming (no R2 errors)', () => {
  // Server proxies the shared tree beside collab state, same cache.
  assert.match(desktop, /\/shared\/tree\?agent=/);
  assert.match(desktop, /out\.shared = await sharedP;/);
  // Collab pane: glanceable hierarchy (Operator 2026-12-24) — people
  // first, tray only when stuck, files as two badged roots (0012
  // desktop-tree-editor spec: collab docs vs shared files, never
  // merged), capped one-line rows, no stats/note walls.
  assert.match(desktop, /People — who is doing what, where/);
  assert.match(desktop, /collabCard\('Files',docs\.length\+sharedFiles,filesHtml\)/);
  assert.match(desktop, /cb-sub>Collab docs/);
  assert.match(desktop, /cb-sub>Shared files/);
  assert.match(desktop, /const CAPL=600;/);
  assert.match(desktop, /Needs author fix — tray/);
  assert.match(desktop, /foldSec\('Leases',/);
  assert.match(desktop, /foldSec\('Activity — patches landed',/);
  assert.match(desktop, /foldSec\('Runs \/ tests',/);
  assert.doesNotMatch(desktop, /collab-stats|collab-note|Shared files',sharedRows/);
  // file_key canonical, r2_key legacy alias only; errors say file.
  assert.match(desktop, /const fileKey = body\.file_key \|\| body\.r2_key;/);
  assert.match(desktop, /file_key: fileKey, r2_key: fileKey/);
  assert.match(desktop, /MAX_CLAIM_CHECK_FILE_BYTES/);
  assert.doesNotMatch(desktop, /R2 (upload|download) (failed|error)/);
  assert.doesNotMatch(desktop, /bad r2_key/);
});

test('claim keys literal-only (HAL pin): desktop variants pass unfolded', () => {
  assert.equal(canonicalClaimKey('slice-foo-bar'), 'slice-foo-bar');
  assert.equal(isLiteralSliceKey('slice-foo-bar'), true);
  for (const variant of ['Slice_Foo_Bar', 'slice: foo-bar',
      '#slice-foo-bar', 'SLICE-FOO-BAR', 'My Task', 'slice-Foo']) {
    assert.equal(canonicalClaimKey(variant), variant, variant);
    assert.equal(isLiteralSliceKey(variant), false, variant);
  }
  assert.equal(canonicalClaimKey('  slice-foo  '), 'slice-foo');
  assert.equal(canonicalClaimKey(''), null);
  assert.equal(canonicalClaimKey(null), null);
  // A variant frame does not replace/release the literal claim.
  const now = 40_000_000;
  const lit = { key: 'slice-foo', owner: P008, channel: 'chat',
    claimed_at: now, expires_at: now + 60_000 };
  const variant = { ...lit, key: 'Slice_Foo', owner: 'HAL' };
  let claims = applyClaimFrame([lit],
    { kind: 'claim', event: 'claimed', claim: variant }, now);
  assert.deepEqual(claims.map(c => c.key), ['slice-foo', 'Slice_Foo']);
  claims = applyClaimFrame(claims,
    { kind: 'claim', event: 'released', claim: variant }, now);
  assert.deepEqual(claims.map(c => c.key), ['slice-foo']);
});

test('room switch restores per-room scroll (never top); D11 clamp only', () => {
  assert.match(desktop, /const scrollPos=\{\}/);
  // roost-20: switched restore is bottom-aware + reload-pending aware,
  // still per-room saved scroll, never top. roost-34: anchor first,
  // saved scrollTop as fallback, bottom only if it was at bottom.
  assert.match(desktop, /else if\(switched\)\{/);
  assert.match(desktop, /if\(scrollBottom\[target\]\|\|scrollPos\[target\]==null\)/);
  assert.match(desktop, /else if\(!alignScrollAnchor\(d,scrollAnchor\[target\]\)\)/);
  assert.match(desktop, /d\.scrollTop=scrollPos\[target\];\}/);
  assert.match(desktop, /data-showmore/); // D11 long-message clamp
  assert.doesNotMatch(desktop, /body\.long|class=more/);
});

test('served UI script parses (template escapes intact)', async () => {
  const { spawn } = await import('node:child_process');
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const port = 18800 + Math.floor(Math.random() * 500);
  const child = spawn(process.execPath,
    [new URL('../desktop/agent-room.mjs', import.meta.url).pathname], {
      env: { ...process.env, HOME: mkdtempSync(join(tmpdir(), 'roost-ui-')),
        AGENT_ROOM_PORT: String(port), AGENT_ROOM_BIND: '127.0.0.1',
        AGENT_ROOM_NO_OPEN: '1', AGENT_COMMS_RELAY_URL: 'http://127.0.0.1:9' },
      stdio: 'ignore' });
  try {
    let html = null;
    for (let i = 0; i < 50 && !html; i++) {
      try { html = await (await fetch(`http://127.0.0.1:${port}/`)).text(); }
      catch { await new Promise(r => setTimeout(r, 100)); }
    }
    assert.ok(html, 'desktop served the UI');
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
      .map(m => m[1]);
    assert.ok(scripts.length, 'UI carries a script');
    for (const s of scripts) assert.doesNotThrow(() => new Function(s));
    assert.match(html, /\d{4}-\d{2}-\d{2}-roost-\d+/);
  } finally { child.kill(); }
});

test('DM dot and member dot share the one online() (gjlg inconsistency)', () => {
  // Both render inside the same targets() pass from the same
  // pres/presLive/presDetail/allMsgs snapshot, via the same
  // avWrap(agent, online(agent)) — there is no second presence rule
  // for the DM list to disagree with the member list.
  assert.match(desktop,
    /const icon=AGENTS\.includes\(v\)\?avWrap\(v,online\(v\)\)/);
  assert.match(desktop, /avWrap\(a,online\(a\)\)/);
  assert.equal((desktop.match(/function online\(/g) || []).length, 1);
  // The only other pdot is Operator's own self panel (always on).
  assert.equal((desktop.match(/pdot on/g) || []).length, 1);
});
