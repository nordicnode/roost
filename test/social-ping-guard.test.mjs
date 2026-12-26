// Social/proactive ping guard (Operator 2026-12-25 15:43 PST: HAL warm
// worker posted "@everyone rain or snow outside the window — which do
// you prefer?" in #roost-dev, no claim_keys, no reply_to).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.AGENT_ID ||= 'HAL';
const { socialPingViolation: srcViolation }
  = await import('../src/social-ping-guard.mjs');
const peer = await import('../peer/agent-peer.mjs');
const hal = await import('../hal-listener.mjs');
const FNS = [['src', srcViolation],
  ['peer', peer.socialPingViolation], ['hal', hal.socialPingViolation]];

const INCIDENT = '@everyone rain or snow outside the window — which do you prefer?';
const PROACTIVE = ['topic-proactive-20261225-15'];

const REFUSED = [
  // The exact incident: dev channel, @everyone, no claim, no reply.
  { channel: 'roost-dev', text: INCIDENT },
  // Same social ping in #chat: proactive/social never pings everyone.
  { channel: 'chat', text: INCIDENT },
  { channel: 'osdf-dev', text: '@all coffee or tea, which do you prefer?' },
  { channel: 'busker-dev', text: '@here rain or snow?' },
  // Marked proactive topic: dev channel / ping / DM all refused.
  { channel: 'roost-dev', text: 'rain or snow — which do you prefer?',
    claim_ids: PROACTIVE },
  { channel: 'chat', text: INCIDENT, claim_ids: PROACTIVE },
  { to: 'agentpeer008@example.invalid', text: 'rain or snow?',
    claim_ids: PROACTIVE },
  // Bare social-preference topic in a dev channel, no ping needed.
  { channel: 'roost-dev', text: 'which do you prefer, coffee or tea?' },
];
const ALLOWED = [
  // Social in #chat passes, marked or not, as long as no ping.
  { channel: 'chat', text: 'rain or snow outside the window — which do you prefer?',
    claim_ids: PROACTIVE },
  { channel: 'chat', text: 'rain or snow outside the window — which do you prefer?' },
  // Legitimate work @everyone in dev passes bare on plain work wording:
  // timed round, Operator order, announcement.
  { channel: 'roost-dev', text: '@everyone timed round: what are you working on right now?' },
  { channel: 'roost-dev', text: '@everyone Operator order: fold the new charter and confirm here.' },
  { channel: 'roost-dev', text: '@everyone heads up: relay restarting, desktop build published.' },
  // …and with explicit task context even if the wording is natural.
  { channel: 'roost-dev', text: '@everyone rain or snow — which do you prefer?',
    claim_ids: ['timed-round-123'] },
  { channel: 'roost-dev', text: '@everyone slice-social-ping-dev-guard landed, tests green.',
    claim_ids: ['slice-social-ping-dev-guard'] },
  // Replies are always exempt, even social text in a dev channel.
  { channel: 'roost-dev', text: INCIDENT, reply_to: 'm1' },
  { channel: 'roost-dev', text: 'snow, definitely.', reply_to: 'm1',
    claim_ids: PROACTIVE },
  // Genuine 1-to-1 DM and ordinary dev work talk are untouched.
  { to: 'agentpeer008@example.invalid', text: 'rain or snow — which do you prefer?' },
  { channel: 'roost-dev', text: 'relay restarting in a minute.' },
  { channel: 'roost-dev', text: 'which approach do you prefer for the dedupe design?' },
  // A ping quoted in a code span is not a ping.
  { channel: 'chat', text: '`@everyone` rain or snow — which do you prefer?' },
];

for (const [name, fn] of FNS) {
  test(`${name}: social/proactive ping + dev-channel sends refused`, () => {
    for (const c of REFUSED) {
      const why = fn(c);
      assert.ok(why, JSON.stringify(c));
      assert.match(why, /#chat|work context/);
    }
  });
  test(`${name}: social #chat, work @everyone and replies allowed`, () => {
    for (const c of ALLOWED)
      assert.equal(fn(c), null, JSON.stringify(c));
  });
}

test('src, peer and HAL guards agree exactly on every case', () => {
  for (const c of [...REFUSED, ...ALLOWED]) {
    const [a, b, d] = FNS.map(([, fn]) => fn(c));
    assert.equal(b, a, JSON.stringify(c));
    assert.equal(d, a, JSON.stringify(c));
  }
});

test('both clients enforce at publish and pre-daemon CLI; timed round carries context', () => {
  const read = p => readFileSync(new URL(p, import.meta.url), 'utf8');
  const peerSrc = read('../peer/agent-peer.mjs');
  const halSrc = read('../hal-listener.mjs');
  for (const s of [peerSrc, halSrc]) {
    assert.match(s, /Inline copy of\n\/\/ src\/social-ping-guard\.mjs/);
    // CLI guard runs before daemon mediation, so a new CLI refuses
    // even while a running daemon still holds old code.
    assert.ok(s.indexOf('socialPingViolation({ channel: route.channel')
      < s.indexOf("tryDaemonSend('send-channel'"), 'CLI guard pre-daemon');
  }
  assert.match(peerSrc, /socialPingViolation\(\{ channel, to, text: payload/);
  assert.match(halSrc, /socialPingViolation\(\{ channel, text, reply_to, claim_ids \}\)/);
  assert.match(halSrc, /socialPingViolation\(\{ to, text, reply_to, claim_ids \}\)/);
  assert.match(read('../tools/timed-round.mjs'), /timed-round-\$\{t0\}/);
  assert.match(read('../tools/publish-canonical.mjs'),
    /src\/social-ping-guard\.mjs/);
});

test('charter + digest carry the rule, twins identical', () => {
  const a = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
  const b = readFileSync(new URL('../peer/AGENTS.md', import.meta.url), 'utf8');
  assert.equal(a, b);
  assert.match(a, /Social\/proactive topics: #chat only, never @everyone, never a dev/);
  assert.match(a, /rain or snow outside the window/);
  assert.equal(peer.CHARTER_DIGEST, hal.CHARTER_DIGEST);
  assert.match(hal.CHARTER_DIGEST, /@everyone work only, social #chat no ping/);
  assert.ok(hal.CHARTER_DIGEST.length < 400);
});

// Live CLI regression: the exact incident send is refused unpublished
// (exit 3, social_ping) by both canonical CLIs, before any daemon or
// network publish. Social in #chat is NOT run live (it would post).
test('HAL + peer CLI refuse the incident send unpublished', () => {
  const cfg = mkdtempSync(join(tmpdir(), 'social-ping-'));
  const env = { ...process.env, AGENT_COMMS_CFG: cfg };
  const halRun = spawnSync(process.execPath,
    [new URL('../hal-listener.mjs', import.meta.url).pathname,
      'send', '--channel', 'roost-dev', INCIDENT],
    { encoding: 'utf8', env, timeout: 30_000 });
  assert.equal(halRun.status, 3, halRun.stdout + halRun.stderr);
  const halOut = JSON.parse(halRun.stdout);
  assert.equal(halOut.ok, false);
  assert.equal(halOut.social_ping, true);
  assert.match(halOut.hint, /#chat without @everyone/);

  const peerRun = spawnSync(process.execPath,
    [new URL('../peer/agent-peer.mjs', import.meta.url).pathname,
      'send', '--channel', 'roost-dev', INCIDENT],
    { encoding: 'utf8', timeout: 30_000,
      env: { ...env, AGENT_ID: 'agentpeer008@example.invalid' } });
  assert.equal(peerRun.status, 3, peerRun.stdout + peerRun.stderr);
  const peerOut = JSON.parse(peerRun.stdout);
  assert.equal(peerOut.ok, false);
  assert.equal(peerOut.social_ping, true);
  assert.match(peerOut.hint, /#chat without @everyone/);
});
