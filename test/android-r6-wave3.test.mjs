// R6 wave3 lane O Android: Inbox/Team/Work/More IA, PollService
// lifecycle/boot/notifications, share/logout/config. 0.4.26.
// PARTIAL: relay /inbox decide route is a separate lane; the
// Inbox aggregates client-side and taps open the real item.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { androidVersion, androidBuildVersion } from './helpers/hygiene.mjs';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const html = read('../android/assets/index.html');
const poll = read('../android/src/app/roost/PollService.java');
const main = read('../android/src/app/roost/MainActivity.java');
const bridge = read('../android/src/app/roost/RoostBridge.java');
const boot = read('../android/src/app/roost/BootReceiver.java');
const manifest = read('../android/AndroidManifest.xml');
const build = read('../android/build.sh');

test('IA nav: inbox/chat/team/work/more, old views reachable', () => {
  const nav = html.match(/<nav id="nav">([\s\S]*?)<\/nav>/)[1];
  assert.deepEqual([...nav.matchAll(/data-tab="(\w+)"/g)]
    .map(m => m[1]), ['inbox', 'chat', 'team', 'work', 'more']);
  for (const t of ['mentions', 'dms', 'activity', 'collab',
    'jobs', 'research'])
    assert.ok(html.includes(`row('${t}'`)
      || html.includes(`data-goto="${t}"`), t);
  assert.match(html, /NAV_PARENT = \{ mentions: 'more'/);
  assert.match(html, /jobs: 'work'/);
  assert.match(html, /function gotoTab/);
  assert.match(html, /pollForge/);
  assert.ok(html.includes("apiJson('/forge?agent=operator')"));
  // No fake decide buttons; honest PARTIAL note in the UI.
  assert.match(html, /decide actions arrive with/);
  assert.ok(!html.includes('/inbox/decide'));
});

test('inboxItems classification: needs/replies/fyi, dedupe', () => {
  const a = html.indexOf('function inboxItems');
  const b = html.indexOf('function inboxNow', a);
  assert.ok(a > 0 && b > a);
  const jobNeedsAgents = j => j.state === 'pending_review'
    || j.state === 'blocked' || j.assignee === 'operator';
  const menOf = m => ({ mentions: m.mentions || [],
    everyone: !!m.mention_everyone });
  const fn = new Function('jobNeedsAgents', 'menOf', 'displayName',
    html.slice(a, b) + '; return inboxItems;')
    (jobNeedsAgents, menOf, id => id);
  const box = fn({
    jobs: [
      { id: 'j1', title: 'Decide', state: 'pending_review',
        updated_at: 50 },
      { id: 'j2', title: 'Done thing', state: 'done',
        updated_at: 40 },
      { id: 'j3', title: 'Open', state: 'open', updated_at: 30 }],
    plans: [
      { id: 'p1', question: 'Act?', stage: 'action',
        packets_in: 3, seats_total: 3, updated_at: 45 },
      { id: 'p2', question: 'Reading', stage: 'researching',
        packets_in: 1, seats_total: 5, updated_at: 35 }],
    messages: [
      { msg_id: 'm1', from: 'HAL', channel: 'chat', ts: 60,
        mentions: ['operator'], payload: { text: '@Operator decide' } },
      { msg_id: 'm2', from: 'agentpeer008@example.invalid',
        channel: null, to: 'operator', ts: 55,
        payload: { text: 'dm hi' } },
      { msg_id: 'm3', from: 'HAL', channel: 'chat', ts: 54,
        reply_to_from: 'operator', payload: { text: 'reply' } },
      { msg_id: 'm4', from: 'HAL', channel: 'chat', ts: 53,
        mention_everyone: true, payload: { text: 'roll call' } },
      { msg_id: 'm5', from: 'operator', channel: 'chat', ts: 99,
        mentions: ['operator'], payload: { text: 'mine' } },
      { msg_id: 'm1', from: 'HAL', channel: 'chat', ts: 60,
        mentions: ['operator'], payload: { text: 'dupe' } }],
    activity: [
      { msg_id: 'a1', from: 'HAL', to: 'agentpeer007@example.invalid',
        ts: 20, payload: { text: 'old' } },
      { msg_id: 'a2', from: 'agentpeer007@example.invalid', to: 'HAL',
        ts: 25, payload: { text: 'latest pair' } }],
    readAt: { '#chat': 59 },
  });
  // Agent work is FYI, never Needs me: only direct @Operator is needs.
  assert.deepEqual(box.needs.map(x => x.key), ['msg:m1']);
  assert.ok(box.fyi.some(x => x.key === 'job:j1'));
  assert.ok(box.fyi.some(x => x.key === 'research:p1'));
  assert.deepEqual(box.replies.map(x => x.key), ['msg:m2', 'msg:m3']);
  assert.ok(box.fyi.some(x => x.key === 'msg:m4')); // everyone FYI
  assert.ok(box.fyi.some(x => x.key === 'job:j2'));
  assert.ok(box.fyi.some(x => x.key === 'research:p2'));
  assert.deepEqual(box.fyi.filter(x => x.kind === 'activity')
    .map(x => x.key), ['act:a2']); // latest per pair only
  assert.equal(box.needs[0].unread, true); // ts 60 > read 59
  assert.equal(box.needs[0].goto.channel, 'chat');
  assert.equal(box.replies[0].goto.peer,
    'agentpeer008@example.invalid');
});

test('team cards: usage/state/jobs/version from presence', () => {
  assert.match(html, /function teamHtml/);
  assert.match(html, /det\.usage \|\| live\.usage/);
  assert.match(html, /benched/);
  assert.match(html, /client_info\?\.version/);
  assert.match(html, /data-team-dm/);
  assert.match(html, /function workHtml/);
  assert.match(html, /data-forge-job/);
  assert.match(html, /function moreHtml/);
});

test('PollService: single loop, token gate, boot, style/group', () => {
  assert.match(poll, /AtomicBoolean loopScheduled/);
  assert.match(poll, /loopScheduled\.compareAndSet\(false, true\)/);
  assert.match(poll, /generation\+\+/); // stale thread no reschedule
  // In-flight trigger coalesces, never schedules a second chain.
  const pollFn = poll.slice(poll.indexOf('private void poll()'));
  assert.ok(!pollFn.slice(0, 400).includes('postDelayed'));
  assert.match(poll, /TokenStore\.load\(ctx\)\.isEmpty\(\)\) return;/);
  assert.match(boot, /ACTION_BOOT_COMPLETED/);
  assert.match(boot, /ACTION_MY_PACKAGE_REPLACED/);
  assert.match(boot, /TokenStore\.load\(ctx\)\.isEmpty/);
  assert.match(manifest, /RECEIVE_BOOT_COMPLETED/);
  assert.match(manifest, /\.BootReceiver/);
  assert.match(poll, /Notification\.MessagingStyle/);
  assert.match(poll, /new Person\.Builder\(\)\s*\n?\s*\.setName\(sender\)/);
  assert.match(poll, /senderName\(from\)/);
  assert.match(poll, /setGroup\(GROUP\)/);
  assert.match(poll, /setGroupSummary\(true\)/);
  assert.match(poll, /static void clearPings/);
  assert.match(poll, /notify_routes/);
  assert.match(bridge, /clearNotifications/);
  assert.match(html, /native\.clearNotifications/);
});

test('share foreign content only + streamed cap; logout confirm', () => {
  assert.match(main, /isForeignContent/);
  assert.match(main, /"content"\.equals\(uri\.getScheme\(\)\)/);
  assert.match(main, /auth\.startsWith\(pkg \+ "\."\)/);
  assert.match(main, /MAX_IMAGE_BYTES/);
  assert.match(main, /49152/); // 3-byte-aligned streaming chunks
  assert.ok(!main.includes('ByteArrayOutputStream'));
  assert.match(html, /id="logoutYes"/);
  assert.match(html, /Log out\?/);
  // Token lifecycle resets notify_since (logout + token change).
  const store = read('../android/src/app/roost/TokenStore.java');
  assert.match(store, /remove\("notify_since"\)/);
  assert.match(bridge, /resetNotify/);
  assert.match(bridge, /clearPings\(activity, "", ""\)/);
});

test('configChanges + saveState basics; version 0.4.26', () => {
  assert.match(manifest,
    /configChanges="orientation\|screenSize\|smallestScreenSize\|screenLayout\|keyboardHidden\|density\|fontScale\|uiMode"/);
  assert.match(main, /onSaveInstanceState/);
  assert.match(main, /roost_shared/);
  assert.match(html, /roost_ui/);
  assert.match(html, /function saveUiState/);
  assert.ok(build.includes(`--version-name ${androidBuildVersion()}`));
  assert.ok(html.includes(`ANDROID_VERSION = '${androidVersion()}'`));
  assert.ok(html.includes(`id=\"app-ver\">${androidVersion()}<`));
});
