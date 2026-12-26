// Seen-by display removed (Operator 2026-12-25 15:50 PST: the line
// was jumpy and he doesn't need to see it). Desktop roost-92,
// Android 0.4.16. Display only: seen marks still post, presence
// still carries seen/seen_history, typing/acks untouched. Seen
// state is also out of every render/broadcast signature so a seen
// change cannot rebuild the chat or shift layout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { androidVersion, androidBuildVersion, desktopVersion } from './helpers/hygiene.mjs';

const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
const desk = read('../desktop/agent-room.mjs');
const android = read('../android/assets/index.html');
const build = read('../android/build.sh');

test('no Seen by row rendered in either client', () => {
  for (const [name, src] of [['desktop', desk], ['android', android]]) {
    assert.doesNotMatch(src, /Seen by/, name);
    assert.doesNotMatch(src, /seenby/, name); // class + CSS gone
    assert.doesNotMatch(src, /seenByFor/, name);
    assert.doesNotMatch(src, /opts\.seen/, name);
  }
  // DM activity summary no longer appends a seen suffix either
  // (it reflowed the summary line when seen state changed).
  assert.doesNotMatch(desk, /' · seen'/);
});

test('seen state cannot trigger re-render or layout shift', () => {
  // Desktop client refresh signature carries no seen fields.
  const refresh = desk.slice(desk.indexOf('function refreshSig()'),
    desk.indexOf('// --- stale-tab auto-reload'));
  assert.doesNotMatch(refresh, /seen/);
  assert.match(refresh, /typingFresh/); // typing still re-renders
  // Android presence signature carries no seen fields.
  const sig = android.slice(android.indexOf('const sig = PEERS.map'),
    android.indexOf('const changed = sig !== presenceSig'));
  assert.doesNotMatch(sig, /seen/);
  assert.match(sig, /typing_channel/);
  // Desktop server presence broadcast sig: functionally, a meta
  // differing only in seen/seen_history produces the same sig,
  // while a typing change still differs.
  const fnSrc = desk.slice(desk.indexOf('function presenceSig(meta) {'),
    desk.indexOf('let presenceBroadcastTimer'));
  const presenceSig = new Function(`${fnSrc}; return presenceSig;`)();
  const meta = detail => ({ presence_detail: { bond: detail },
    presence_live: {}, canonical: null, claims: [], cleared: {},
    cleared_before: 0, display_names: {}, ws_live: [], ui_version: 'x' });
  const base = { typing_channel: null, seen: { msg_id: 'a' },
    seen_history: [{ msg_id: 'a' }] };
  const seenMoved = { typing_channel: null, seen: { msg_id: 'b' },
    seen_history: [{ msg_id: 'a' }, { msg_id: 'b' }] };
  assert.equal(presenceSig(meta(base)), presenceSig(meta(seenMoved)),
    'seen-only change must not broadcast');
  assert.notEqual(presenceSig(meta(base)),
    presenceSig(meta({ ...base, typing_channel: 'chat' })),
    'typing change still broadcasts');
});

test('seen data path, acks and typing untouched', () => {
  // Desktop still posts seen marks (single + list) on heartbeat.
  assert.match(desk, /async function postSeen\(messages\)/);
  assert.match(desk, /seen: batch\.at\(-1\),\n\s+seen_list: batch/);
  assert.match(desk, /seen_list: batch \}\) \}\)/);
  // Android still posts its heartbeat seen marker.
  assert.match(android, /const seen = latest && document\.visibilityState/);
  assert.match(android, /client_info: androidClientInfo\(\), seen \}/);
  // Typing indicators remain in both clients.
  assert.match(desk, /class=typing role=status/);
  assert.match(android, /function typingHtml\(target\)/);
});

test('version bumps ride with the change', () => {
  assert.ok(desk.includes(`UI_VERSION = '${desktopVersion()}'`));
  assert.ok(android.includes(`id=\"app-ver\">${androidVersion()}<`));
  assert.ok(android.includes(`ANDROID_VERSION = '${androidVersion()}'`));
  assert.ok(build.includes(`--version-name ${androidBuildVersion()}`));
});
