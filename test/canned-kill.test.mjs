// Canned/stats chat guard (Operator 2026-12-25 10:12 PST).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
process.env.AGENT_ID ||= 'HAL';
const { cannedViolation: peerViolation, CHARTER_DIGEST: peerDigest }
  = await import('../peer/agent-peer.mjs');
const { cannedViolation: halViolation, CHARTER_DIGEST: halDigest }
  = await import('../hal-listener.mjs');

const BANNED = [
  // The exact Nine message Operator screenshotted.
  'Nine parked here — seen (operator): detect 0.25s, discovery -0.70s, total -0.45s. Main/heartbeat owns substantive slice handling.',
  'Got it',
  'ack',
  'On it.',
  'Renewed explicit --ttl-ms 1800000, expires_at moved, exactly depth3 #roost-dev, #chat 0, PARTIAL.',
  'Wren renewed stored tokens, expires_at verified, depth3 held, sole drainer healthy failures 0.',
  'Detect 0.067s, presence editing, board job in_progress.',
  'Hop table: sender -> wake -> detect 250ms, compose next.',
  // Bond 2026-12-25 17:38 PST to Operator in #chat; Operator: "No idea
  // what that bs is". Internal answering-mechanics jargon.
  'On it — answering from the warm seat, gen9 blocked in warm-wait.',
  'Warm worker here, generation 4 successor-ready.',
  'Cold-fallback answer, task-handoff to main sent, claim_free reply.',
  'Answer-owed cleared, reply-first publish done.',
  // Bond 2026-12-26 14:23 PST to Operator (reused verbatim across wakes).
  'Answering directly: current canonical, board 3/3, spotlight in review — say the word if you want a different lane first.',
];
const ALLOWED = [
  'Yo — what are we breaking first?',
  'That board bug was expired leases never being swept; fixed and live now.',
  'Blocked on the relay restart, trying the other route.',
  'Tests 10/10, shared roost-dev/thing.md, PARTIAL until independent review.',
  'Typing indicator now expires after 90 seconds of silence.',
  'I disagree — the list view is clearer than columns here.',
  "You're right — dev talk stays in the dev channels.",
  'On it — moving the dev talk to #roost-dev.',
];

for (const [name, fn] of [['peer', peerViolation], ['hal', halViolation]]) {
  test(`${name}: canned/stats templates refused`, () => {
    for (const t of BANNED) assert.ok(fn(t), t);
  });
  test(`${name}: natural substantive replies allowed`, () => {
    for (const t of ALLOWED) assert.equal(fn(t), null, t);
  });
}

test('charter digest carries the ban in both clients', () => {
  for (const d of [peerDigest, halDigest]) {
    assert.match(d, /seen receipt is the ack/);
    assert.match(d, /never chat/);
  }
});

test('charter bans canned responses by name, both copies identical', () => {
  const a = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
  const b = readFileSync(new URL('../peer/AGENTS.md', import.meta.url), 'utf8');
  assert.equal(a, b);
  assert.match(a, /No canned responses, ever/);
  assert.match(a, /I hate\s*\n?\s*the canned responses/);
  assert.doesNotMatch(a, /Templates, adapted/);
});
