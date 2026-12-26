// Android UI guards: funnel-only relay, 401/stale surfacing,
// display names, collab doc filter/open/edit/tray, share/paste
// validation, history paging.
// Static checks on the bundled asset (no emulator in this VM);
// relay behaviour itself is covered by android-history.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { androidBuildVersion, androidVersion, sanitized } from './helpers/hygiene.mjs';

const html = readFileSync(
  new URL('../android/assets/index.html', import.meta.url), 'utf8');
const poll = readFileSync(new URL(
  '../android/src/app/roost/PollService.java', import.meta.url), 'utf8');

test('android ui: relay validation rejects desktop 8765 and http', () => {
  assert.match(html, /u\.port === '8765'/);
  assert.match(html, /u\.protocol !== 'https:'/);
  assert.match(html, /relayError\(relay\)/); // stored v1 relay re-checked
  // Funnel-only: exact host in both layers, token goes nowhere else.
  assert.ok(sanitized(html).includes(
    "FUNNEL_HOST = 'relay.example.invalid'")); // shared sanitizer map
  assert.match(html, /u\.hostname !== FUNNEL_HOST/);
  assert.ok(sanitized(poll).includes(
    '"relay.example.invalid".equals(url.getHost())'));
  assert.match(poll, /"https"\.equals\(url\.getProtocol\(\)\)/);
  assert.ok(!html.includes(':8765'));
});

test('android ui: never drains backlog, history is the read path', () => {
  assert.ok(!html.includes('/backlog'));
  assert.ok(!poll.includes('"/backlog'));
  assert.match(html, /\/history\?agent=operator&since=/);
  assert.match(html, /\/history\?agent=operator&before=/); // load earlier
});

test('android ui: stale banner, 401, display names, collab gaps', () => {
  assert.match(html, /Connection stale/);
  assert.match(html, /Token rejected \(401\)/);
  assert.match(html, /presence\[c\]\?\.display_name/);
  assert.match(html, /id="collabSearch"/);
  assert.match(html, /\/collab\/open/); // doc open
  assert.match(html, /\/collab\/claim/); // edit lease before composing
  assert.match(html, /\/collab\/patch/); // anchored patch save
  assert.match(html, /takeSharedImage/); // share-intent staging
  assert.match(html, /validateImage/); // sniff + EXIF strip
  assert.match(html, /tests-failed/); // tray glance
  assert.match(html, /stickBottom/); // poll must not yank scroll
});

test('android parity: stable identity colours match desktop roster', () => {
  // Exact desktop AUTHOR_COLORS values, keyed by identity not name.
  for (const hex of ['#f23f43', '#57f287', '#eb459e', '#3498db',
    '#00b8d9', '#e67e22', '#9b59b6', '#e3b341', '#5865f2'])
    assert.ok(html.includes(hex), hex);
  assert.match(html, /function colorFor\(a\)/);
  assert.match(html, /whoHtml = a => .*colorFor\(a\)/);
});

test('android parity: swipe reply, quote, chip, reply_to publish', () => {
  assert.match(html, /wireSwipe/);
  assert.match(html, /touchstart/);
  assert.match(html, /SWIPE_ARM = 56/); // swipe threshold
  // Both directions arm: Discord-left and WhatsApp-right.
  assert.match(html, /Math\.abs\(dx\) > SWIPE_ARM/);
  assert.match(html, /Math\.max\(-90, Math\.min\(90, mx\)\)/);
  assert.match(html, /swipehint/); // visible ↩ affordance while swiping
  assert.match(html, /replyQuoteHtml/);
  assert.match(html, /id="replyChip"/);
  assert.match(html, /reply_to,/); // envelope carries it, not null
  assert.ok(!html.includes('reply_to: null'));
});

test('android parity: long-press sheet, gesture-safe render, haptics', () => {
  assert.match(html, /longTimer = setTimeout/);
  assert.match(html, /\}, 450\);/); // long-press hold
  assert.match(html, /function openSheet/);
  assert.match(html, /id="sheetReply"/);
  assert.match(html, /id="sheetCopy"/);
  assert.match(html, /contextmenu.*preventDefault/);
  assert.match(html, /gestureActive/); // poll render cannot kill a gesture
  assert.match(html, /if \(gestureActive \|\| sheetOpen\(\)\) return/);
  const manifest = readFileSync(new URL(
    '../android/AndroidManifest.xml', import.meta.url), 'utf8');
  assert.match(manifest, /android\.permission\.VIBRATE/);
  const build = readFileSync(new URL(
    '../android/build.sh', import.meta.url), 'utf8');
  assert.ok(build.includes(`--version-name ${androidBuildVersion()}`));
  assert.ok(html.includes(`class="ver" id="app-ver">${androidVersion()}<`)); // build visible
  assert.ok(html.includes(`ANDROID_VERSION = '${androidVersion()}'`));
});

test('android parity: colour/name behaviour, identity-keyed', () => {
  // Run the shipped identity block, not a copy of it.
  const seg = html.slice(html.indexOf('// Canonical identity'),
    html.indexOf('const initials'));
  const who = html.match(/const whoHtml = .*;/)[0];
  const peers = html.slice(html.indexOf('const PEERS'),
    html.indexOf('const CHANNELS'));
  const fn = new Function('presence', 'esc', peers + seg + who +
    '; return { colorFor, displayName, canonicalId, whoHtml };');
  const esc = s => String(s);
  const { colorFor, displayName, whoHtml } = fn({}, esc);
  // Exact desktop roster colours by identity id.
  assert.equal(colorFor('HAL'), '#f23f43');
  assert.equal(colorFor('operator'), '#57f287');
  assert.equal(colorFor('agentpeer007@example.invalid'), '#eb459e');
  assert.equal(colorFor('agentpeer008@example.invalid'), '#3498db');
  assert.equal(colorFor('gjlg@example.invalid'), '#5865f2');
  // Stray author spellings canonicalise to the same colour/name.
  assert.equal(colorFor('hal'), '#f23f43');
  assert.equal(colorFor('Nord'), '#3498db');
  assert.equal(colorFor('008'), '#3498db');
  assert.equal(displayName('agentpeer008@example.invalid'), 'Nord');
  assert.equal(displayName('gjlg@example.invalid'), 'Lark');
  // Unknown: short handle, never an email; colour deterministic.
  assert.equal(displayName('agentpeer0999@example.invalid'), '0999');
  assert.equal(displayName('someone@example.com'), 'someone');
  assert.equal(colorFor('someone@example.com'),
    colorFor('someone@example.com'));
  assert.match(whoHtml('agentpeer0011@example.invalid'),
    /style="color:#9b59b6">Wren</);
  // Rename via presence changes the label, never the colour.
  const renamed = fn(
    { 'agentpeer008@example.invalid': { display_name: 'North' } }, esc);
  assert.equal(renamed.displayName('agentpeer008@example.invalid'), 'North');
  assert.equal(renamed.colorFor('agentpeer008@example.invalid'), '#3498db');
});

test('android parity: mentions parse/highlight/autocomplete/view', () => {
  assert.match(html, /function parseMentions/);
  assert.match(html, /mentions: reply_to_from .*men\.mentions/);
  assert.match(html, /hiMentions\(esc\(/);
  assert.match(html, /id="ac"/);
  assert.match(html, /data-tab="inbox"/);
  assert.match(html, /data-goto="mentions"|row\('mentions'/);
  assert.match(html, /pingsMe/);
});

test('android parity: seen, typing, lightbox, grouped activity', () => {
  assert.match(html, /presence_detail/);
  // Seen-by display removed 0.4.16 (Operator: jumpy); heartbeat
  // seen marker still posts for agents.
  assert.doesNotMatch(html, /Seen by|seenby|seenByFor/);
  assert.match(html, /client_info: androidClientInfo\(\), away: document\.hidden, seen \}/);
  assert.match(html, /\/typing/);
  assert.match(html, /typingHtml/);
  assert.match(html, /id="lightbox"/);
  assert.match(html, /openLightbox/);
  assert.match(html, /pinch/);
  assert.match(html, /grouped by pair/);
});

test('android parity: addressed chip, desktop basis rules', () => {
  assert.match(html, /function addressedChip/);
  assert.match(html, /addrchip/);
  const seg = html.slice(html.indexOf('const BASIS_LABEL'),
    html.indexOf('function msgHtml'));
  const fn = new Function('menOf', 'parentOf', 'ALIAS', 'messages',
    'displayName', 'esc', seg + '; return { addressedOf, addressedChip };');
  const menOf = m => ({ mentions: m.mentions || [],
    everyone: !!m.mention_everyone });
  const parentOf = m => m._parent || null;
  const { addressedOf, addressedChip } = fn(menOf, parentOf,
    { nord: 'agentpeer008@example.invalid' }, [],
    id => id === 'operator' ? 'Operator' : 'Nord', x => String(x));
  // Relay stamp wins; DM and @everyone chip; plain room post none.
  assert.equal(addressedOf({ channel: 'chat', address_reason: 'mention',
    addressed_to: ['operator'], address_basis: 'mention',
    address_confidence: 'high' }).basis, 'mention');
  assert.match(addressedChip({ channel: null, to: 'operator' }),
    /for Operator · DM/);
  assert.match(addressedChip({ channel: 'chat', mention_everyone: true }),
    /for everyone · @everyone/);
  assert.equal(addressedChip({ channel: 'chat', from: 'HAL',
    payload: { text: 'status update' } }), '');
  assert.match(addressedChip({ channel: 'chat', from: 'HAL',
    payload: { text: 'Nord, please check' } }), /for Nord · named/);
  // Low-confidence inference is dashed, never dressed as a ping.
  const low = addressedChip({ channel: 'chat', reply_to: 'x',
    payload: { text: 'ok' } });
  assert.equal(low, ''); // parent unseen: no chip, like desktop
});

test('android parity: notification tap routing contract', () => {
  assert.match(html, /window\.roostOpenNotification = \(ch, peer\)/);
  assert.match(html, /CHANNELS\.includes\(ch\)/);
  assert.match(html, /pendingNotification/); // pre-login stash
  const main = readFileSync(new URL(
    '../android/src/app/roost/MainActivity.java', import.meta.url), 'utf8');
  const clients = readFileSync(new URL(
    '../android/src/app/roost/RoostClients.java', import.meta.url), 'utf8');
  assert.match(poll, /putExtra\("roost_channel"/);
  assert.match(poll, /putExtra\("roost_peer"/);
  assert.match(poll, /FLAG_UPDATE_CURRENT/);
  assert.match(main, /roostOpenNotification\(/);
  assert.match(main, /JSONObject\.quote/); // extras cannot break out
  assert.match(clients, /onPageFinished/); // cold-start delivery
});

test('android parity: composer draft never leaks across conversations', () => {
  assert.match(html, /composerDrafts\[lastConvKey\]/);
  assert.match(html, /ta\.value = composerDrafts\[ck\]/);
  assert.match(html, /roost_drafts/);
  // Back closes autocomplete / reply chip before exiting.
  assert.match(html, /if \(\$\('ac'\)\.style\.display === 'block'\)/);
});

test('android collab: diffOp offsets are UTF-16 code units', () => {
  // Relay/collab offsets are JS string indices; a surrogate pair
  // counts 2. Folding must never byte-convert these.
  const seg = html.slice(html.indexOf('function diffOp'),
    html.indexOf('async function collabPost'));
  const diffOp = new Function(seg + '; return diffOp;')();
  const op = diffOp('a\u{1F600}b', 'a\u{1F600}xb');
  assert.deepEqual(op, { start: 3, end: 3, text: 'x' });
});
