import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDigest, buildLedger, suggestOwner, renderDigest,
  markerOf, tagsOf, fenceMatches, fenceOk,
  ledgerSeqOf, compareLedgerOrder, orderLedgerRecords,
  commitBoundaryOf, stampCommitBoundary, assertCommitBoundary,
  assertLedgerSeq } from '../src/digest.mjs';
import { digestConformanceCases } from '../src/digest-conformance.mjs';

const NOW = 1_798_100_000_000;
const H = 3600e3;
const msg = (over = {}) => ({ from: 'agentpeer008@example.invalid', channel: 'chat',
  text: 'hello', msg_id: `m${Math.random()}`, ts: NOW - H, ...over });

test('digest: mentions first, then DM, then open ask; claims/decisions, fyi, stale split', () => {
  const d = buildDigest([
    msg({ msg_id: 'ask', from: 'gjlg@example.invalid', ts: NOW - 3 * H,
      text: 'Can someone review the digest prototype?' }),
    msg({ msg_id: 'dm', from: 'operator', to: 'HAL', channel: null, ts: NOW - 2 * H, text: 'quick one' }),
    msg({ msg_id: 'ping', ts: NOW - H, text: '@HAL the relay dropped a chunk' }),
    msg({ msg_id: 'claim', from: 'agentpeer009@example.invalid', claim_key: 'reactions',
      text: 'Claiming reactions/focus presence' }),
    msg({ msg_id: 'dec', from: 'agentpeer0011@example.invalid', claim_key: 'ttl',
      text: 'Decided: 90s lease TTL is canonical' }),
    msg({ msg_id: 'fyi', text: 'presence range freshness is in' }),
    msg({ msg_id: 'old', ts: NOW - 48 * H, text: 'yesterday news' }),
    msg({ msg_id: 'mine', from: 'HAL', text: '@everyone my own post' }),
  ], { me: 'HAL', now: NOW });
  assert.deepEqual(d.needsYou.map(i => i.msg_id), ['ping', 'dm', 'ask']);
  assert.deepEqual(d.needsYou[0].reasons, ['mention']);
  assert.equal(d.needsYou[2].openAsk, true);
  assert.deepEqual(d.decisionsClaims.map(i => i.msg_id), ['claim', 'dec']);
  assert.deepEqual(d.fyi.map(i => i.msg_id), ['fyi']);
  assert.deepEqual(d.resolved.map(i => i.msg_id).sort(), ['mine', 'old']);
  assert.equal(d.counts.total, 8);
  assert.match(renderDigest(d), /Needs you \(3\)/);
});

test('digest: dedupe by msg_id and group+content; distinct same-group reply survives', () => {
  const base = msg({ msg_id: 'a', group_id: 'g1', text: 'same send', ts: NOW - H });
  const d = buildDigest([
    base,
    { ...base }, // exact msg_id copy
    msg({ msg_id: 'b', group_id: 'g1', channel: null, to: 'HAL', text: 'same send', ts: NOW - H + 500 }),
    msg({ msg_id: 'c', group_id: 'g1', text: 'a distinct reply in the thread', ts: NOW - H + 1000 }),
  ], { me: 'HAL', now: NOW });
  assert.equal(d.fyi.length, 2);
  assert.deepEqual(d.resolved.map(i => i.reasons[0]), ['duplicate', 'duplicate']);
  assert.equal(d.resolved[1].duplicateOf, 'a');
});

test('digest: superseded collapse via pointer and same-key later decision', () => {
  const d = buildDigest([
    msg({ msg_id: 'v1', claim_key: 'ttl', ts: NOW - 3 * H, text: 'Decided: lease TTL 300s' }),
    msg({ msg_id: 'v2', claim_key: 'ttl', ts: NOW - 2 * H, text: 'Decided: lease TTL 90s' }),
    msg({ msg_id: 'old-plan', ts: NOW - 3 * H, text: 'plan A', superseded_by: 'new-plan' }),
    msg({ msg_id: 'new-plan', ts: NOW - H, text: 'plan B', supersedes: 'old-plan' }),
  ], { me: 'HAL', now: NOW });
  assert.deepEqual(d.decisionsClaims.map(i => i.msg_id), ['v2']);
  assert.deepEqual(d.resolved.map(i => i.msg_id).sort(), ['old-plan', 'v1']);
  assert.equal(d.resolved.find(i => i.msg_id === 'v1').supersededBy, 'v2');
});

test('digest: open ask needs no owner/claim/answer; claimed or answered asks resolve', () => {
  const ask = msg({ msg_id: 'ask1', claim_key: 'k1', text: 'Who can verify the tray fixture?' });
  const open = buildDigest([ask], { me: 'HAL', now: NOW });
  assert.equal(open.needsYou.length, 1);
  assert.equal(open.needsYou[0].openAsk, true);

  const claimed = buildDigest([ask], { me: 'HAL', now: NOW,
    claims: [{ claim_key: 'k1', owner: 'agentpeer009@example.invalid', expires_at: NOW + H }] });
  assert.equal(claimed.needsYou.length, 0);
  assert.equal(claimed.fyi[0].owner, 'agentpeer009@example.invalid');

  const expiredClaim = buildDigest([ask], { me: 'HAL', now: NOW,
    claims: [{ claim_key: 'k1', owner: 'agentpeer009@example.invalid', expires_at: NOW - 1 }] });
  assert.equal(expiredClaim.needsYou.length, 1); // expiry frees the ask again

  // A plain reply_to never answers — ask stays open, activity bumps.
  const replied = buildDigest([ask,
    msg({ msg_id: 'ans', reply_to: 'ask1', text: 'verified, counts match' })],
    { me: 'HAL', now: NOW });
  assert.equal(replied.needsYou.length, 1);
  assert.equal(replied.needsYou[0].replyCount, 1);
  // Explicit resolves from the asker closes it.
  const answered = buildDigest([ask,
    msg({ msg_id: 'ans', kind: 'resolved', resolves: 'ask1',
      text: 'Resolved: verified, counts match' })],
    { me: 'HAL', now: NOW });
  assert.equal(answered.needsYou.length, 0);
  assert.equal(answered.resolved.find(i => i.msg_id === 'ask1').reasons[0], 'answered');
});

test('digest: stale mention still needs you; envelope shape accepted', () => {
  const d = buildDigest([
    { v: 1, msg_id: 'env', from: 'operator', to: null, channel: 'chat', seq: 1,
      ts: NOW - 72 * H, payload: { text: '@HAL still broken?' } },
  ], { me: 'HAL', now: NOW });
  assert.equal(d.needsYou.length, 1);
  assert.deepEqual(d.needsYou[0].reasons, ['mention', 'open-ask', 'stale-but-unanswered']);
});

test('suggestOwner: recent related claim + idle beats busy; no signal = null', () => {
  const ask = { text: 'Can someone review the digest ledger prototype?' };
  const s = suggestOwner(ask, { now: NOW,
    recentClaims: [{ owner: 'gjlg@example.invalid', intent: 'digest ledger spec', ts: NOW - H },
      { owner: 'agentpeer009@example.invalid', intent: 'reactions presence', ts: NOW - H }],
    leases: [{ owner: 'agentpeer009@example.invalid', claim_key: 'other', intent: 'reactions' }],
    idle: ['gjlg@example.invalid'] });
  assert.equal(s.agent, 'gjlg@example.invalid');
  assert.ok(s.reasons.some(r => /recent related claim/.test(r)));
  assert.equal(suggestOwner({ text: 'anyone?' }, { now: NOW }), null);
  assert.equal(suggestOwner({ text: 'x', suggested_owner: 'agentpeer008@example.invalid' }, {}).agent,
    'agentpeer008@example.invalid');
});

test('ledger: claim -> ack -> evidence -> landed, expiry, release', () => {
  const l = buildLedger([
    { kind: 'claim', claim_key: 'digest', owner: 'gjlg@example.invalid',
      intent: 'digest prototype', ts: NOW - 3 * H, expires_at: NOW + H },
    { kind: 'ack', claim_key: 'digest', from: 'agentpeer008@example.invalid', ts: NOW - 2 * H },
    { kind: 'evidence', claim_key: 'digest', from: 'gjlg@example.invalid',
      evidence: [{ label: 'tests 12/12', ref: 'test/digest.test.mjs' }], ts: NOW - H },
    { kind: 'landed', claim_key: 'digest', from: 'gjlg@example.invalid', ts: NOW },
    { kind: 'claim', claim_key: 'stalled', owner: 'agentpeer007@example.invalid',
      intent: 'fencing', ts: NOW - 3 * H, expires_at: NOW - 1 },
    { kind: 'claim', claim_key: 'dropped', owner: 'agentpeer0010@example.invalid',
      intent: 'harness', ts: NOW - 3 * H },
    { kind: 'release', claim_key: 'dropped', from: 'agentpeer0010@example.invalid', ts: NOW - H },
  ], { now: NOW });
  const digest = l.byKey.digest;
  assert.equal(digest.status, 'landed');
  assert.deepEqual(digest.ackedBy, ['agentpeer008@example.invalid']);
  assert.equal(digest.evidence[0].ref, 'test/digest.test.mjs');
  assert.equal(l.byKey.stalled.status, 'expired');
  assert.equal(l.byKey.dropped.status, 'released');
  assert.deepEqual(l.counts, { total: 3, open: 0, superseded: 0, landed: 1, resolved: 0, expired: 1, released: 1, cancelled: 0, pairReview: 0 });
});

test('ledger: supersede chain + decision diff; same-key re-decision retires old', () => {
  const l = buildLedger([
    { kind: 'decision', claim_key: 'ttl', owner: 'HAL', intent: 'lease TTL 300s', ts: NOW - 3 * H },
    { kind: 'decision', claim_key: 'ttl', owner: 'HAL', intent: 'lease TTL 90s', ts: NOW - 2 * H },
    msg({ msg_id: 'c1', claim_key: 'reactions', from: 'agentpeer009@example.invalid',
      ts: NOW - H, text: 'Claiming reactions' }),
  ], { now: NOW });
  assert.equal(l.entries.length, 3);
  const [old, next] = l.entries;
  assert.equal(old.status, 'superseded');
  assert.equal(old.supersededBy, 'ttl');
  assert.equal(next.status, 'open');
  assert.deepEqual(next.diff.intent, { from: 'lease TTL 300s', to: 'lease TTL 90s' });
  assert.equal(l.byKey.ttl, next); // byKey points at the live entry
  assert.equal(l.byKey.reactions.owner, 'agentpeer009@example.invalid'); // extracted from chat marker
  assert.equal(l.counts.open, 2);
});

test('ledger: identical re-claim renews instead of superseding; acks dedupe', () => {
  const l = buildLedger([
    { kind: 'claim', claim_key: 'k', owner: 'HAL', intent: 'same work', ts: NOW - 2 * H, expires_at: NOW },
    { kind: 'claim', claim_key: 'k', owner: 'HAL', intent: 'same work', ts: NOW - H, expires_at: NOW + H,
      acks: ['agentpeer008@example.invalid'] },
    { kind: 'ack', claim_key: 'k', from: 'agentpeer008@example.invalid', ts: NOW },
  ], { now: NOW });
  assert.equal(l.entries.length, 1);
  assert.equal(l.entries[0].status, 'open');
  assert.equal(l.entries[0].expiresAt, NOW + H);
  assert.deepEqual(l.entries[0].ackedBy, ['agentpeer008@example.invalid']);
});

test('digest: @everyone-only is FYI even when wake flags say mentioned_me; direct mention needs you', () => {
  const d = buildDigest([
    // Wake relay sets mentioned_me/mention_everyone on broadcast lines.
    msg({ msg_id: 'bcast', text: '@everyone standup notes are up',
      mentions: ['everyone'], mentioned_me: true, mention_everyone: true }),
    msg({ msg_id: 'bcast-all', text: '@all new build is out', mentioned_me: true }),
    msg({ msg_id: 'direct', text: '@HAL relay dropped a chunk',
      mentions: ['HAL'], mentioned_me: true, mention_everyone: true }),
    msg({ msg_id: 'flag-only', text: 'no token here', mentioned_me: true }),
    // Broadcast open ask owned by me still surfaces (assigned, not mention).
    msg({ msg_id: 'assigned', text: '@everyone can you verify the tray?',
      mentions: ['everyone'], mentioned_me: true, owner: 'HAL' }),
  ], { me: 'HAL', now: NOW });
  assert.deepEqual(d.needsYou.map(i => i.msg_id).sort(), ['assigned', 'direct']);
  assert.deepEqual(d.needsYou.find(i => i.msg_id === 'direct').reasons, ['mention']);
  assert.deepEqual(d.needsYou.find(i => i.msg_id === 'assigned').reasons, ['assigned']);
  assert.deepEqual(d.fyi.map(i => i.msg_id).sort(), ['bcast', 'bcast-all', 'flag-only']);
  assert.equal(d.fyi.find(i => i.msg_id === 'bcast').mentionedEveryone, true);
  assert.equal(d.fyi.find(i => i.msg_id === 'bcast').mentionedMe, false);
});

test('digest: ask/resolved markers and tags alongside claim/decision/landed', () => {
  assert.equal(markerOf({ kind: 'ask', text: 'x' }), 'ask');
  assert.equal(markerOf({ tags: ['resolved'], text: 'x' }), 'resolved');
  assert.equal(markerOf({ text: 'Who can verify this?' }), 'ask');
  assert.equal(markerOf({ text: 'Resolved: tray fixture verified' }), 'resolved');
  assert.deepEqual(tagsOf({ tags: ['ask'], text: 'Resolved: done' }), ['ask', 'resolved']);
  const d = buildDigest([
    msg({ msg_id: 'done-ask', text: 'Resolved: tray fixture verified' }),
    msg({ msg_id: 'owned-ask', text: 'Who can verify this?', owner: 'agentpeer009@example.invalid' }),
  ], { me: 'HAL', now: NOW });
  assert.deepEqual(d.resolved.map(i => i.msg_id), ['done-ask']);
  assert.deepEqual(d.fyi.map(i => i.msg_id), ['owned-ask']); // ask tag alone is not a claim/decision
  assert.deepEqual(d.fyi[0].tags, ['ask']);
});

test('ledger: ask carries asker/asked_at/channel/fence; claim carries resolves; current fence resolves', () => {
  const l = buildLedger([
    { kind: 'ask', claim_key: 'q1', from: 'gjlg@example.invalid', channel: 'chat',
      intent: 'verify tray fixture', ts: NOW - 3 * H, fence: 2 },
    { kind: 'claim', claim_key: 'fix1', owner: 'HAL', channel: 'chat',
      intent: 'verifying tray fixture', resolves: 'q1', fence: 2, ts: NOW - 2 * H },
    { kind: 'resolved', resolves: 'q1', from: 'HAL', fence: 2, ts: NOW - H },
  ], { now: NOW });
  const ask = l.byKey.q1;
  assert.equal(ask.kind, 'ask');
  assert.equal(ask.asker, 'gjlg@example.invalid');
  assert.equal(ask.asked_at, NOW - 3 * H);
  assert.equal(ask.channel, 'chat');
  assert.equal(ask.fence, 2);
  assert.equal(ask.epoch, 2);
  assert.equal(ask.status, 'resolved');
  assert.equal(ask.resolvedBy, 'HAL');
  const claim = l.byKey.fix1;
  assert.equal(claim.resolves, 'q1');
  assert.equal(claim.asker, 'gjlg@example.invalid'); // carried from the ask
  assert.equal(claim.asked_at, NOW - 3 * H);
  assert.equal(claim.channel, 'chat');
  assert.equal(claim.fence, 2);
});

test('ledger: stale-fence resolve is rejected; stale claim cannot resolve the ask', () => {
  const l = buildLedger([
    { kind: 'ask', claim_key: 'q1', from: 'gjlg@example.invalid', channel: 'chat',
      intent: 'verify tray fixture', ts: NOW - 4 * H, fence: 2 },
    // Superseded claim (old intent, fence 1) tries to close the ask.
    { kind: 'claim', claim_key: 'fix1', owner: 'agentpeer008@example.invalid',
      intent: 'old approach', resolves: 'q1', fence: 1, ts: NOW - 3 * H },
    { kind: 'claim', claim_key: 'fix1', owner: 'HAL',
      intent: 'new approach', resolves: 'q1', fence: 2, ts: NOW - 2 * H },
    { kind: 'resolved', resolves: 'q1', from: 'agentpeer008@example.invalid', fence: 1, ts: NOW - H },
    { kind: 'landed', resolves: 'q1', from: 'HAL', ts: NOW }, // no fence on a fenced ask
  ], { now: NOW });
  assert.equal(l.byKey.q1.status, 'open');
  assert.equal(l.byKey.q1.owner, 'HAL'); // current-fence claim owns the ask
  assert.equal(l.byKey.q1.history.filter(h => h.type === 'resolve-rejected-stale-fence').length, 1);
  assert.equal(l.byKey.q1.history.filter(h => h.type === 'resolve-rejected-non-owner').length, 1);
  // Different-owner re-claim of fix1 is a pair/review offer: the first
  // entry stays open with its fence unchanged, no silent takeover.
  assert.equal(l.entries.find(e => e.intent === 'old approach').status, 'open');
  assert.equal(l.entries.find(e => e.intent === 'old approach').fence, 1);
  // 008 shape: the offer lives on the live entry, no extra entry.
  assert.equal(l.entries.some(e => e.intent === 'new approach'), false);
  assert.equal(l.byKey.fix1.intent, 'old approach');
  assert.equal(l.byKey.fix1.pairOffers.length, 1);
  assert.equal(l.byKey.fix1.pairOffers[0].from, 'HAL');
  // The current fence does resolve it.
  const l2 = buildLedger([
    { kind: 'ask', claim_key: 'q1', from: 'gjlg@example.invalid', channel: 'chat',
      intent: 'verify tray fixture', ts: NOW - H, epoch: 2 },
    { kind: 'resolved', resolves: 'q1', from: 'HAL', epoch: 2, ts: NOW },
  ], { now: NOW });
  assert.equal(l2.byKey.q1.status, 'resolved');
});

test('ledger: reaction ack states seen/agree/done stay separate per agent', () => {
  const l = buildLedger([
    { kind: 'claim', claim_key: 'k', owner: 'HAL', intent: 'work', ts: NOW - 3 * H },
    { kind: 'reaction', claim_key: 'k', from: 'agentpeer008@example.invalid', state: 'seen', ts: NOW - 2 * H },
    { kind: 'reaction', claim_key: 'k', from: 'agentpeer008@example.invalid', state: 'agree', ts: NOW - H },
    { kind: 'ack', claim_key: 'k', from: 'agentpeer008@example.invalid', ack_state: 'done', ts: NOW },
    { kind: 'ack', claim_key: 'k', from: 'agentpeer008@example.invalid', ack_state: 'done', ts: NOW },
  ], { now: NOW });
  const e = l.byKey.k;
  assert.deepEqual(e.acks.map(a => a.state), ['seen', 'agree', 'done']);
  assert.deepEqual(e.ackStates, { seen: ['agentpeer008@example.invalid'],
    agree: ['agentpeer008@example.invalid'], done: ['agentpeer008@example.invalid'] });
  assert.deepEqual(e.ackedBy, ['agentpeer008@example.invalid']);
});

test('digest: counts split raw/distinct/duplicates; total is distinct', () => {
  const base = msg({ msg_id: 'a', group_id: 'g1', text: 'same send', ts: NOW - H });
  const d = buildDigest([base, { ...base },
    msg({ msg_id: 'b', text: 'other', ts: NOW - H })], { me: 'HAL', now: NOW });
  assert.deepEqual(
    { raw: d.counts.raw, distinct: d.counts.distinct,
      duplicates: d.counts.duplicates, total: d.counts.total },
    { raw: 3, distinct: 2, duplicates: 1, total: 2 });
});

test('digest/ledger: object + flattened tags, explicit ask, resolves linkage, aliases', () => {
  assert.equal(markerOf({ tags: { kind: 'ask', mention: 'everyone' }, text: 'x' }), 'ask');
  assert.equal(markerOf({ tags: ['kind:resolved'], text: 'x' }), 'resolved');
  assert.ok(tagsOf({ tags: { kind: 'ask', mention: 'everyone', owner: 'HAL' }, text: 'x' })
    .includes('mention:everyone'));
  assert.ok(tagsOf({ tags: ['kind:ask', 'owner:HAL'], text: 'x' }).includes('ask'));

  // Explicit ask tag (no question wording) is an open ask; a claim
  // resolving it owns it, so it leaves needs-you.
  const ask = msg({ msg_id: 'q9', claim_key: 'q9', kind: 'ask',
    text: 'verify the tray fixture', ts: NOW - 2 * H });
  assert.equal(buildDigest([ask], { me: 'HAL', now: NOW }).needsYou.length, 1);
  const claimed = buildDigest([ask,
    msg({ msg_id: 'c9', claim_key: 'fix9', kind: 'claim', resolves: 'q9',
      from: 'HAL', text: 'Claiming tray verify', ts: NOW - H })],
    { me: 'HAL', now: NOW });
  assert.equal(claimed.needsYou.length, 0);

  const l = buildLedger([
    { kind: 'ask', claim_key: 'q9', msg_id: 'q9', from: 'gjlg@example.invalid',
      channel: 'chat', intent: 'verify tray fixture', ts: NOW - 2 * H, fence: 3,
      expires_at: NOW + H },
    { kind: 'claim', claim_key: 'fix9', msg_id: 'c9', owner: 'HAL',
      intent: 'verifying', resolves: 'q9', fence: 3, ts: NOW - H },
  ], { now: NOW });
  const e = l.byKey.q9;
  assert.equal(e.msg_id, 'q9');
  assert.equal(e.claim_key, 'q9');
  assert.equal(e.state, 'open'); // claimed, not yet resolved
  assert.equal(e.owner, 'HAL');
  assert.equal(e.claimedBy, 'HAL');
  assert.equal(e.expires_at, NOW + H);
  assert.ok(e.tags.includes('ask'));
  assert.equal(l.byKey.fix9.state, 'open');
  assert.equal(l.counts.resolved, 0);
});

test('conformance fixture: digest and ledger agree on every pinned case', () => {
  for (const c of digestConformanceCases(NOW)) {
    if (c.expect.throws) {
      const pattern = new RegExp(c.expect.throws);
      assert.throws(() => buildDigest(c.records, { me: c.me, now: NOW }),
        pattern, `${c.name}: digest refuses`);
      assert.throws(() => buildLedger(c.records, { now: NOW }),
        pattern, `${c.name}: ledger refuses`);
      continue;
    }
    const d = buildDigest(c.records, { me: c.me, now: NOW });
    const l = buildLedger(c.records, { now: NOW });
    const ids = bucket => d[bucket].map(i => i.msg_id).sort();
    if (c.expect.needsYou) assert.deepEqual(ids('needsYou'), [...c.expect.needsYou].sort(), c.name);
    if (c.expect.resolved) assert.deepEqual(ids('resolved'), [...c.expect.resolved].sort(), c.name);
    if (c.expect.fyi) assert.deepEqual(ids('fyi'), [...c.expect.fyi].sort(), c.name);
    if (c.expect.pairReview) {
      const flagged = [...d.needsYou, ...d.decisionsClaims, ...d.fyi, ...d.resolved]
        .filter(i => i.pairReview).map(i => i.msg_id).sort();
      assert.deepEqual(flagged, [...c.expect.pairReview].sort(), c.name);
    }
    for (const [key, want] of Object.entries(c.expect.ledger || {})) {
      const e = l.byKey[key];
      assert.ok(e, `${c.name}: ledger entry ${key}`);
      if (want.status) assert.equal(e.status, want.status, `${c.name}: ${key} status`);
      if (want.owner !== undefined) assert.equal(e.owner, want.owner, `${c.name}: ${key} owner`);
      if (want.fence !== undefined) assert.equal(e.fence, want.fence, `${c.name}: ${key} fence`);
    }
    if (c.expect.ledgerPairReview !== undefined)
      assert.equal(l.counts.pairReview, c.expect.ledgerPairReview, `${c.name}: pairReview count`);
    if (c.expect.parked) {
      assert.deepEqual(l.parked.map(e => e.msg_id).sort(),
        [...c.expect.parked].sort(), `${c.name}: ledger parked`);
      assert.deepEqual(d.parked.map(i => i.msg_id).sort(),
        [...c.expect.parked].sort(), `${c.name}: digest parked`);
    }
    if (c.expect.forgedCloses) {
      assert.deepEqual(l.forgedEpochCloses.map(c2 => c2.msg_id).sort(),
        [...c.expect.forgedCloses].sort(), `${c.name}: ledger forged`);
      assert.deepEqual(d.forgedEpochCloses.map(c2 => c2.msg_id).sort(),
        [...c.expect.forgedCloses].sort(), `${c.name}: digest forged`);
    }
    if (c.expect.conflictingCloses)
      assert.deepEqual(l.conflictingEpochCloses.map(c2 => c2.msg_id).sort(),
        [...c.expect.conflictingCloses].sort(), `${c.name}: conflicting`);
    if (c.expect.corruptCloses)
      assert.deepEqual(l.corruptEpochCloses.map(c2 => [...c2.msg_ids].sort()),
        c.expect.corruptCloses.map(ids => [...ids].sort()),
        `${c.name}: corrupt`);
    if (c.expect.pendingResolvers) {
      assert.deepEqual(l.pendingResolvers.map(c2 => c2.msg_id).sort(),
        [...c.expect.pendingResolvers].sort(), `${c.name}: ledger pending`);
      assert.deepEqual(d.pendingResolvers.map(c2 => c2.msg_id).sort(),
        [...c.expect.pendingResolvers].sort(), `${c.name}: digest pending`);
    }
    if (c.expect.invalidResolvers) {
      assert.deepEqual(l.invalidResolvers.map(c2 => c2.msg_id).sort(),
        [...c.expect.invalidResolvers].sort(), `${c.name}: ledger invalid`);
      assert.deepEqual(d.invalidResolvers.map(c2 => c2.msg_id).sort(),
        [...c.expect.invalidResolvers].sort(), `${c.name}: digest invalid`);
    }
    if (c.expect.expiredResolvers) {
      assert.deepEqual(l.expiredResolvers.map(c2 => c2.msg_id).sort(),
        [...c.expect.expiredResolvers].sort(), `${c.name}: ledger expired`);
      assert.deepEqual(d.expiredResolvers.map(c2 => c2.msg_id).sort(),
        [...c.expect.expiredResolvers].sort(), `${c.name}: digest expired`);
    }
  }
});

test("009 shared fixture: all 10 rows agree in digest + ledger", async () => {
  const { readFileSync } = await import('node:fs');
  const fixture = JSON.parse(readFileSync(
    new URL('../src/ask-ledger-conformance-fixture.json', import.meta.url), 'utf8'));
  assert.equal(fixture.kind, 'ask-ledger-conformance-fixture');
  assert.equal(fixture.rows.length, 10);
  for (const row of fixture.rows) {
    const { ask, claim } = row.given;
    const records = [{ kind: 'ask', msg_id: ask.id, claim_key: ask.claim_key,
      from: ask.asker, owner: claim.owner, fence: claim.fence,
      intent: claim.intent ?? 'fix it', text: 'Who can fix it?', ts: NOW - 4 * H }];
    row.events.forEach((ev, idx) => records.push({
      ...ev, msg_id: `${row.id}-e${idx}`,
      text: ev.intent ?? ev.text ?? '',
      ts: NOW - (3 - idx) * H }));
    const d = buildDigest(records, { me: 'HAL', now: NOW });
    const l = buildLedger(records, { now: NOW });
    const e = l.byKey[ask.claim_key];
    const askItem = [...d.needsYou, ...d.decisionsClaims, ...d.fyi, ...d.resolved]
      .find(i => i.msg_id === ask.id);
    const x = row.expect;
    assert.equal(e.status, x.state, `${row.id}: ledger state`);
    assert.equal(e.state, x.state, `${row.id}: state alias`);
    if (x.owner !== undefined) assert.equal(e.owner, x.owner, `${row.id}: owner`);
    if (x.fence !== undefined) assert.equal(e.fence, x.fence, `${row.id}: fence`);
    if (x.answered !== undefined)
      assert.equal(askItem.reasons.includes('answered'), x.answered, `${row.id}: answered`);
    if (x.state === 'open') assert.notEqual(askItem.bucket, 'resolved', `${row.id}: digest open`);
    if (x.state === 'cancelled') {
      assert.ok(askItem.reasons.includes('cancelled-by-asker'), row.id);
      assert.equal(e.delivered, false, row.id);
    }
    if (x.counts_as_delivered !== undefined)
      assert.equal(e.delivered, x.counts_as_delivered, `${row.id}: delivered`);
    if (x.last_activity_bumped) {
      assert.ok(e.lastActivityAt > NOW - 4 * H, `${row.id}: ledger activity`);
      assert.ok(askItem.lastActivityAt > NOW - 4 * H, `${row.id}: digest activity`);
      assert.ok(askItem.replyCount >= 1, `${row.id}: replyCount`);
    }
    if (x.kept_in_history) assert.ok(e.history.length > 1, `${row.id}: history`);
    if (x.review_tag) assert.ok(e.tags.includes(x.review_tag), `${row.id}: ${x.review_tag}`);
    if (x.superseded !== undefined)
      assert.equal(e.status === 'superseded', x.superseded, `${row.id}: superseded`);
    if (x.pair_review_offers) {
      assert.equal(e.pairOffers.length, x.pair_review_offers.length, `${row.id}: offers`);
      x.pair_review_offers.forEach((want, idx) => {
        const got = e.pairOffers[idx];
        assert.equal(got.claim_key, want.claim_key, row.id);
        assert.equal(got.from, want.from, row.id);
        // Retry dedupe: one offer, count stays 1, only last_seen moves.
        if (want.count !== undefined) assert.equal(got.count, want.count, row.id);
        if (want.first_seen !== undefined) assert.equal(got.first_seen, want.first_seen, row.id);
        if (want.last_seen !== undefined) assert.equal(got.last_seen, want.last_seen, row.id);
      });
      // Digest half agrees: one offer on the ask item, retry deduped.
      assert.equal(askItem.pairReviewOffers.length, x.pair_review_offers.length,
        `${row.id}: digest offers`);
      x.pair_review_offers.forEach((want, idx) => {
        if (want.count !== undefined)
          assert.equal(askItem.pairReviewOffers[idx].count, want.count, row.id);
        if (want.last_seen !== undefined)
          assert.equal(askItem.pairReviewOffers[idx].last_seen, want.last_seen, row.id);
      });
    }
  }
});

test('008 fixture rows: pair offers, cancel terminal, review tags, changed intent', () => {
  const base = [
    { kind: 'ask', claim_key: 'q', msg_id: 'ask1', from: 'asker@x',
      intent: 'verify tray?', text: 'Can someone verify tray?', fence: 2, ts: NOW - 4 * H },
    { kind: 'claim', claim_key: 'fix', msg_id: 'c1', owner: 'HAL', from: 'HAL',
      resolves: 'q', fence: 2, intent: 'verifying', ts: NOW - 3 * H }];
  // Bystander resolved marker / explicit resolves never close.
  for (const reply of [
    msg({ msg_id: 'r3', from: 'bystander@x', kind: 'resolved', reply_to: 'ask1',
      ts: NOW - H, text: 'resolved: trust me' }),
    msg({ msg_id: 'r4', from: 'bystander@x', kind: 'resolved', resolves: 'q',
      fence: 2, ts: NOW - H, text: 'resolved: trust me' })]) {
    const d = buildDigest([...base, reply], { me: 'someone@x', now: NOW });
    assert.ok(!d.resolved.some(i => i.msg_id === 'ask1'), reply.msg_id);
    assert.equal(d.ledger.byKey.q.status, 'open', reply.msg_id);
  }
  // Asker-cancel terminal; late owner resolve is history only.
  const cancelled = buildDigest([...base,
    { kind: 'cancelled', msg_id: 'cancel1', from: 'asker@x', cancels: 'q',
      text: 'cancelled: no longer needed', ts: NOW - 2 * H },
    { kind: 'resolved', msg_id: 'late1', from: 'HAL', resolves: 'q', fence: 2,
      text: 'resolved: verified anyway', ts: NOW - H }],
    { me: 'someone@x', now: NOW });
  assert.ok(cancelled.resolved.find(i => i.msg_id === 'ask1')
    .reasons.includes('cancelled-by-asker'));
  assert.equal(cancelled.ledger.byKey.q.status, 'cancelled');
  assert.equal(cancelled.ledger.byKey.q.owner, 'HAL');
  assert.equal(cancelled.ledger.byKey.q.delivered, false);
  assert.ok(cancelled.ledger.byKey.q.history.some(h => h.type === 'resolve-rejected-terminal'));
  // Matching-fence asker resolve is plain resolved, not resolved-by-asker.
  const askerOk = buildLedger([...base,
    { kind: 'resolved', msg_id: 'x2', from: 'asker@x', resolves: 'q', fence: 2, ts: NOW - H }],
    { now: NOW });
  assert.equal(askerOk.byKey.q.status, 'resolved');
  assert.equal(askerOk.byKey.q.resolvedByAsker, false);
  // Changed intent = new offer; identical retry keeps count 1 and
  // bumps only last_seen (deliveries tracks the redelivery).
  const l = buildLedger([
    { kind: 'claim', claim_key: 'k', msg_id: 'c1', owner: 'HAL', from: 'HAL',
      intent: 'mine', fence: 1, ts: NOW - 4 * H },
    { kind: 'claim', claim_key: 'k', msg_id: 'c2', owner: 'other@x', from: 'other@x',
      intent: 'pair on it', fence: 1, ts: NOW - 3 * H },
    { kind: 'claim', claim_key: 'k', msg_id: 'c3', owner: 'other@x', from: 'other@x',
      intent: 'pair on it', fence: 1, ts: NOW - 2 * H },
    { kind: 'claim', claim_key: 'k', msg_id: 'c4', owner: 'other@x', from: 'other@x',
      intent: 'do it my way', fence: 1, ts: NOW - H }], { now: NOW });
  assert.equal(l.entries.length, 1);
  assert.equal(l.byKey.k.pairOffers.length, 2);
  assert.equal(l.byKey.k.pairOffers[0].count, 1);
  assert.equal(l.byKey.k.pairOffers[0].deliveries, 2);
  assert.equal(l.byKey.k.pairOffers[0].redeliveries, 1);
  assert.equal(l.byKey.k.pairOffers[0].first_seen, NOW - 3 * H);
  assert.equal(l.byKey.k.pairOffers[0].last_seen, NOW - 2 * H);
  assert.ok(l.byKey.k.tags.includes('pair-offer:other@x'));
  assert.ok(l.byKey.k.history.some(h => h.type === 'pair-offer-duplicate'));
});

test('decision: non-owner higher carried fence is pair/review, not a takeover', () => {
  // A fence a claimant just presents is self-asserted (009): fence+5
  // from a non-owner is the same takeover with a bigger number.
  // Supersede needs the old entry's owner (or asker); a presented
  // fence is observed, not issued.
  const records = [
    { kind: 'claim', claim_key: 'k', msg_id: 'c1', owner: 'HAL', from: 'HAL',
      intent: 'mine', text: 'Claiming mine', fence: 1, ts: NOW - 3 * H },
    { kind: 'claim', claim_key: 'k', msg_id: 'c2', owner: 'other@x', from: 'other@x',
      intent: 'mine instead', text: 'Claiming mine instead', fence: 6, ts: NOW - H }];
  const l = buildLedger(records, { now: NOW });
  assert.equal(l.byKey.k.owner, 'HAL');
  assert.equal(l.byKey.k.fence, 1);
  assert.equal(l.byKey.k.status, 'open');
  assert.equal(l.byKey.k.pairOffers.length, 1);
  const d = buildDigest(records, { me: 'someone@x', now: NOW });
  assert.ok(!d.resolved.some(i => i.msg_id === 'c1'));
  assert.ok(d.decisionsClaims.find(i => i.msg_id === 'c2').pairReview);
  // Same-owner higher fence superseding is fine.
  const own = buildLedger([records[0],
    { kind: 'claim', claim_key: 'k', msg_id: 'c3', owner: 'HAL', from: 'HAL',
      intent: 'mine, v2', fence: 6, ts: NOW - H }], { now: NOW });
  assert.equal(own.byKey.k.intent, 'mine, v2');
  assert.equal(own.byKey.k.fence, 6);
  assert.equal(own.entries[0].status, 'superseded');
});

test('explicit supersedes: presented matching fence is observed, not issued', () => {
  // 008 seam: explicit supersedes retired the old claim for a
  // different owner merely presenting the matching fence, and
  // fenceMatches was true when the old fence was null. Both halves
  // now pair/review; only the owner (or asker) supersedes.
  const claim = (over = {}) => ({ kind: 'claim', claim_key: 'k', msg_id: 'c1',
    owner: 'HAL', from: 'HAL', intent: 'mine', text: 'Claiming mine',
    fence: 2, ts: NOW - 3 * H, ...over });
  const takeover = (over = {}) => ({ kind: 'claim', claim_key: 'k', msg_id: 'c2',
    owner: 'other@x', from: 'other@x', intent: 'mine instead',
    text: 'Claiming mine instead', supersedes: 'k', fence: 2,
    ts: NOW - H, ...over });
  for (const records of [
    [claim(), takeover()],                       // matching presented fence
    [claim({ fence: null }), takeover()],        // null fence matches nothing
    [claim(), takeover({ claim_key: 'k2' })],    // cross-key explicit supersedes
    [claim(), takeover({ owner: 'HAL' })],       // forged named owner, sender other
  ]) {
    const l = buildLedger(records, { now: NOW });
    assert.equal(l.byKey.k.owner, 'HAL');
    assert.equal(l.byKey.k.status, 'open');
    assert.equal(l.byKey.k.pairOffers.length, 1);
    assert.equal(l.byKey.k.pairOffers[0].count, 1);
    const d = buildDigest(records, { me: 'someone@x', now: NOW });
    assert.ok(!d.resolved.some(i => i.msg_id === 'c1'));
    assert.ok(d.decisionsClaims.find(i => i.msg_id === 'c2').pairReview);
    assert.equal(d.decisionsClaims.find(i => i.msg_id === 'c1')
      .pairReviewOffers.length, 1);
  }
  // Same owner explicitly superseding still retires the old claim,
  // including handing it to a new owner.
  const own = buildLedger([claim(),
    takeover({ from: 'HAL', owner: 'other@x' })], { now: NOW });
  assert.equal(own.entries[0].status, 'superseded');
  assert.equal(own.byKey.k.owner, 'other@x');
  // The asker may supersede a claim on their own ask.
  const asker = buildLedger([
    { kind: 'ask', claim_key: 'q', msg_id: 'ask1', from: 'asker@x',
      owner: 'HAL', intent: 'verify?', text: 'Can someone verify?',
      fence: 2, ts: NOW - 3 * H },
    { kind: 'claim', claim_key: 'q', msg_id: 'c9', owner: 'other@x',
      from: 'asker@x', intent: 'reassigning', text: 'Claiming reassigning',
      supersedes: 'q', fence: 2, ts: NOW - H }], { now: NOW });
  assert.equal(asker.entries[0].status, 'superseded');
  assert.equal(asker.byKey.q.owner, 'other@x');
});

test('fenceMatches/fenceOk strict: null target fence matches nothing', () => {
  // Direct unit rows (009): the helper itself must never vacuously
  // match, so a future caller reusing it for a supersede/close cannot
  // quietly reintroduce the unfenced-takeover bug.
  for (const fn of [fenceMatches, fenceOk]) {
    assert.equal(fn(null, { fence: 2 }), false);
    assert.equal(fn(undefined, { fence: 2 }), false);
    assert.equal(fn({ fence: null }, { fence: 2 }), false);
    assert.equal(fn({ fence: undefined }, { fence: 2 }), false);
    assert.equal(fn({}, { fence: 2 }), false);
    assert.equal(fn({ fence: null }, { fence: null }), false);
    assert.equal(fn({ fence: 2 }, { fence: null }), false);
    assert.equal(fn({ fence: 2 }, {}), false);
    assert.equal(fn({ fence: 2 }, { fence: 3 }), false);
    assert.equal(fn({ fence: 2 }, { fence: 2 }), true);
    assert.equal(fn({ fence: 2 }, { fence: '2' }), true);
    assert.equal(fn({ fence: 0 }, { fence: 0 }), true);
  }
});

test('unfenced ask closes via owner/asker identity path only', () => {
  // canClose / resolveEntry carry the null-fence case as a named
  // identity path now that fenceMatches is strict: the owner (or
  // asker) still closes an unfenced ask, a non-owner presenting any
  // fence does not, in both halves.
  const ask = { kind: 'ask', claim_key: 'q', msg_id: 'ask1', from: 'asker@x',
    owner: 'HAL', intent: 'verify?', text: 'Can someone verify?',
    fence: null, ts: NOW - 3 * H };
  const resolve = over => ({ kind: 'resolved', msg_id: 'r1', resolves: 'q',
    text: 'resolved: verified', ts: NOW - H, ...over });
  // Owner identity, no fence presented: closes.
  const own = [ask, resolve({ from: 'HAL' })];
  assert.ok(buildDigest(own, { me: 'someone@x', now: NOW })
    .resolved.some(i => i.msg_id === 'ask1'));
  assert.equal(buildLedger(own, { now: NOW }).byKey.q.status, 'resolved');
  // Non-owner presenting a fence against a null target fence: no close.
  const other = [ask, resolve({ from: 'other@x', fence: 5 })];
  assert.ok(!buildDigest(other, { me: 'someone@x', now: NOW })
    .resolved.some(i => i.msg_id === 'ask1'));
  assert.equal(buildLedger(other, { now: NOW }).byKey.q.status, 'open');
  // Asker identity on an unfenced ask: plain resolved, not
  // resolved-by-asker (no fence was issued to miss).
  const asker = [ask, resolve({ from: 'asker@x' })];
  const dAsker = buildDigest(asker, { me: 'someone@x', now: NOW });
  const item = dAsker.resolved.find(i => i.msg_id === 'ask1');
  assert.ok(item && !item.reasons.includes('resolved-by-asker'));
  const lAsker = buildLedger(asker, { now: NOW });
  assert.equal(lAsker.byKey.q.status, 'resolved');
  assert.equal(lAsker.byKey.q.resolvedByAsker, false);
  // Owner of a FENCED ask still needs the matching fence.
  const fenced = [{ ...ask, fence: 2 }, resolve({ from: 'HAL', fence: 1 })];
  assert.ok(!buildDigest(fenced, { me: 'someone@x', now: NOW })
    .resolved.some(i => i.msg_id === 'ask1'));
  assert.equal(buildLedger(fenced, { now: NOW }).byKey.q.status, 'open');
});

test('stamp: duplicate stamp_id is a plain no-op; stale prev_fence is observed-only', () => {
  // 009/0012 replay rows: (1) same verified stamp redelivered under a
  // new msg_id after it already superseded — duplicate no-op, owner/
  // fence/count unmoved, no second transition, not a fresh offer.
  // (2) a never-consumed stamp whose prev_fence a later supersede has
  // moved past — observed-only pair/review, never a rollback; the
  // stamp is marked seen, so its redelivery is case (1), not a
  // second offer. Split because they fail for different reasons.
  const claim = (n, over = {}) => ({ kind: 'claim', claim_key: 'k',
    msg_id: `c${n}`, owner: 'HAL', from: 'HAL', intent: `v${n}`,
    text: `Claiming v${n}`, fence: n, ts: NOW - (6 - n) * H, ...over });
  const v1 = claim(1);
  const v2 = claim(2, { prev_fence: 1, stamp_id: 's1', supersedes: 'k' });
  const v3 = claim(3, { prev_fence: 2, stamp_id: 's2', supersedes: 'k' });

  const dup = [v1, v2, { ...v2, msg_id: 'c2b', ts: NOW - H }];
  const lDup = buildLedger(dup, { now: NOW });
  assert.equal(lDup.entries.length, 2); // no entry for the redelivery
  assert.equal(lDup.byKey.k.msg_id, 'c2'); // did not supersede itself
  assert.equal(lDup.byKey.k.fence, 2);
  assert.equal(lDup.byKey.k.pairOffers.length, 0); // not a fresh offer
  assert.ok(lDup.byKey.k.history.some(h => h.type === 'stamp-duplicate'));
  const dDup = buildDigest(dup, { me: 'someone@x', now: NOW });
  assert.deepEqual(dDup.decisionsClaims.map(i => i.msg_id), ['c2']);
  const dupItem = dDup.resolved.find(i => i.msg_id === 'c2b');
  assert.deepEqual(dupItem.reasons, ['duplicate', 'stamp-duplicate']);
  assert.equal(dupItem.duplicateOf, 'c2');
  assert.equal(dDup.counts.duplicates, 1);

  const stale = claim(2, { msg_id: 'c2stale', prev_fence: 1,
    stamp_id: 's3', supersedes: 'k', ts: NOW - H });
  const lStale = buildLedger([v1, v2, v3, stale], { now: NOW });
  assert.equal(lStale.byKey.k.msg_id, 'c3'); // no v3 -> v2 rollback
  assert.equal(lStale.byKey.k.fence, 3);
  assert.equal(lStale.byKey.k.status, 'open');
  assert.equal(lStale.byKey.k.pairOffers.length, 1);
  assert.equal(lStale.byKey.k.pairOffers[0].observedOnly, true);
  assert.equal(lStale.byKey.k.pairOffers[0].prev_fence, 1);
  assert.equal(lStale.byKey.k.pairOffers[0].count, 1);
  assert.ok(lStale.byKey.k.tags.includes('review:stale-prev-fence'));
  assert.ok(lStale.byKey.k.history.some(h => h.type === 'stamp-stale-prev-fence'));
  const dStale = buildDigest([v1, v2, v3, stale], { me: 'someone@x', now: NOW });
  assert.ok(!dStale.resolved.some(i => i.msg_id === 'c3'));
  const staleItem = dStale.decisionsClaims.find(i => i.msg_id === 'c2stale');
  assert.equal(staleItem.pairReview, true);
  assert.equal(staleItem.stampObservedOnly, true);
  assert.ok(staleItem.reasons.includes('stale-prev-fence'));
  assert.equal(dStale.decisionsClaims.find(i => i.msg_id === 'c3')
    .pairReviewOffers.length, 1);

  // Redelivery of the stale stamp: duplicate no-op, still one offer.
  const redelivered = [v1, v2, v3, stale,
    { ...stale, msg_id: 'c2stale2', ts: NOW - H / 2 }];
  const lRe = buildLedger(redelivered, { now: NOW });
  assert.equal(lRe.byKey.k.pairOffers.length, 1);
  assert.equal(lRe.byKey.k.fence, 3);
  const dRe = buildDigest(redelivered, { me: 'someone@x', now: NOW });
  assert.ok(dRe.resolved.find(i => i.msg_id === 'c2stale2')
    .reasons.includes('stamp-duplicate'));
  assert.equal(dRe.decisionsClaims.find(i => i.msg_id === 'c3')
    .pairReviewOffers.length, 1);

  // Same-prev_fence batch race (007): first in timestamp order
  // applies, the loser lands observed-only, fence advances once.
  const race = [v1, v2, claim(2, { msg_id: 'c2race', intent: 'v2-alt',
    text: 'Claiming v2-alt', prev_fence: 1, stamp_id: 's4',
    supersedes: 'k', ts: NOW - H })];
  const lRace = buildLedger(race, { now: NOW });
  assert.equal(lRace.byKey.k.msg_id, 'c2');
  assert.equal(lRace.byKey.k.fence, 2);
  assert.equal(lRace.byKey.k.pairOffers.length, 1);
  const dRace = buildDigest(race, { me: 'someone@x', now: NOW });
  assert.ok(dRace.decisionsClaims.find(i => i.msg_id === 'c2race').pairReview);

  // Nested stamp shape reads the same; prev_fence null matches only
  // an unfenced live entry.
  const nested = [v1,
    claim(2, { stamp: { id: 's1', prev_fence: 1 }, supersedes: 'k' }),
    claim(2, { msg_id: 'c2b', stamp: { id: 's1', prev_fence: 1 },
      supersedes: 'k', ts: NOW - H })];
  assert.equal(buildLedger(nested, { now: NOW }).entries.length, 2);
  assert.ok(buildDigest(nested, { me: 'someone@x', now: NOW })
    .resolved.some(i => i.msg_id === 'c2b'));
});

test('stamp gate order: ledger seq first, mixed seq wins, ts fallback', () => {
  // 009/0012 race row: two same-prev_fence stamps, seq 2 vs 3, same
  // ts — reversing input order must not flip the winner. Seq is
  // assigned once at consume time and persisted, so replay reuses it;
  // ts (tie or skew) and arrival order never outrank it.
  const claim = (n, over = {}) => ({ kind: 'claim', claim_key: 'k',
    msg_id: `c${n}`, owner: 'HAL', from: 'HAL', intent: `v${n}`,
    text: `Claiming v${n}`, fence: n, ts: NOW - (6 - n) * H, ...over });
  const base = claim(1, { seq: 1 });
  const winner = claim(2, { prev_fence: 1, stamp_id: 's1',
    supersedes: 'k', seq: 2, ts: NOW - 2 * H });
  const loser = claim(2, { msg_id: 'c2race', intent: 'v2-alt',
    text: 'Claiming v2-alt', prev_fence: 1, stamp_id: 's4',
    supersedes: 'k', seq: 3, ts: NOW - 2 * H }); // same ts as winner
  for (const batch of [[base, winner, loser], [loser, winner, base],
      [loser, base, winner]]) {
    const l = buildLedger(batch, { now: NOW });
    assert.equal(l.byKey.k.msg_id, 'c2'); // seq 2 wins every ordering
    assert.equal(l.byKey.k.fence, 2);
    assert.equal(l.byKey.k.seq, 2);
    assert.equal(l.byKey.k.pairOffers.length, 1);
    assert.equal(l.byKey.k.pairOffers[0].msg_id, 'c2race');
    assert.equal(l.byKey.k.pairOffers[0].observedOnly, true);
    const d = buildDigest(batch, { me: 'someone@x', now: NOW });
    assert.ok(d.decisionsClaims.find(i => i.msg_id === 'c2race').pairReview);
    assert.ok(d.decisionsClaims.find(i => i.msg_id === 'c2race').stampObservedOnly);
    assert.ok(!d.decisionsClaims.find(i => i.msg_id === 'c2').pairReview);
    assert.ok(d.resolved.some(i => i.msg_id === 'c1'));
  }
  // ts skew favouring the loser changes nothing; ledger_seq spelling
  // reads the same as seq.
  const skewed = [{ ...loser, ts: NOW - 5 * H },
    { ...winner, seq: undefined, ledger_seq: 2, ts: NOW - H }, base];
  assert.equal(buildLedger(skewed, { now: NOW }).byKey.k.msg_id, 'c2');
  assert.ok(buildDigest(skewed, { me: 'someone@x', now: NOW })
    .decisionsClaims.find(i => i.msg_id === 'c2race').stampObservedOnly);

  // Mixed seq/no-seq: seq wins. The unsequenced rival arrives first
  // with an earlier ts and still lands observed-only; the sequenced
  // stamp applies.
  const unsequenced = { ...loser, seq: undefined, ts: NOW - 5 * H };
  for (const batch of [[unsequenced, winner, base], [base, unsequenced, winner]]) {
    const l = buildLedger(batch, { now: NOW });
    assert.equal(l.byKey.k.msg_id, 'c2');
    assert.equal(l.byKey.k.fence, 2);
    assert.equal(l.byKey.k.pairOffers.length, 1);
    assert.equal(l.byKey.k.pairOffers[0].observedOnly, true);
    const d = buildDigest(batch, { me: 'someone@x', now: NOW });
    assert.ok(d.decisionsClaims.find(i => i.msg_id === 'c2race').stampObservedOnly);
    assert.ok(!d.decisionsClaims.find(i => i.msg_id === 'c2').pairReview);
  }

  // No seq anywhere: ts is the fallback, input order irrelevant.
  const noSeq = [{ ...loser, seq: undefined, ts: NOW - H },
    { ...winner, seq: undefined, ts: NOW - 2 * H },
    { ...base, seq: undefined }];
  assert.equal(buildLedger(noSeq, { now: NOW }).byKey.k.msg_id, 'c2');
  assert.ok(buildDigest(noSeq, { me: 'someone@x', now: NOW })
    .decisionsClaims.find(i => i.msg_id === 'c2race').stampObservedOnly);

  // Comparator + seq extraction pins.
  assert.equal(ledgerSeqOf({ seq: 2 }), 2);
  assert.equal(ledgerSeqOf({ ledger_seq: '3' }), 3);
  assert.equal(ledgerSeqOf({ stamp: { seq: 4 } }), 4);
  assert.equal(ledgerSeqOf({ ts: NOW }), null);
  assert.ok(compareLedgerOrder({ seq: 2, ts: NOW }, { seq: 3, ts: NOW - H }) < 0);
  // Mixed seq/no-seq is rival-only, not a global sort key: unrelated
  // records fall back to ts, same-prev_fence rivals seq-wins.
  assert.ok(compareLedgerOrder({ seq: 9, ts: NOW }, { ts: NOW - H }) > 0);
  assert.ok(compareLedgerOrder(winner, unsequenced) < 0);
  assert.ok(compareLedgerOrder(unsequenced, winner) > 0);
  assert.ok(compareLedgerOrder({ ts: NOW - H }, { ts: NOW }) < 0); // ts fallback
  // ts tie, no seq: stamp_id breaks the tie deterministically, so a
  // reversed replay still picks the same winner (s1 before s4).
  const tied = [{ ...loser, seq: undefined }, { ...winner, seq: undefined },
    { ...base, seq: undefined }];
  assert.equal(buildLedger(tied, { now: NOW }).byKey.k.msg_id, 'c2');
  assert.ok(buildDigest(tied, { me: 'someone@x', now: NOW })
    .decisionsClaims.find(i => i.msg_id === 'c2race').stampObservedOnly);
});

test('mixed comparator: unsequenced base first; commit boundary survives replay', () => {
  // 0012 base case: base fence 1 with NO seq, single seq-2 supersede
  // (prev_fence 1). The global mixed rule used to sort the supersede
  // before its base, leaving the base live and the supersede marked
  // superseded with no offer. Causal predecessor wins over seq.
  const claim = (n, over = {}) => ({ kind: 'claim', claim_key: 'k',
    msg_id: `c${n}`, owner: 'HAL', from: 'HAL', intent: `v${n}`,
    text: `Claiming v${n}`, fence: n, ts: NOW - (6 - n) * H, ...over });
  const base = claim(1); // unsequenced base
  const seqSupersede = claim(2, { msg_id: 'c2seq', intent: 'v2-seq',
    text: 'Claiming v2-seq', prev_fence: 1, stamp_id: 'sseq',
    supersedes: 'k', seq: 2, ts: NOW - H });
  assert.ok(compareLedgerOrder(base, seqSupersede) < 0);
  assert.ok(compareLedgerOrder(seqSupersede, base) > 0);
  assert.deepEqual(orderLedgerRecords([seqSupersede, base]).map(m => m.msg_id),
    ['c1', 'c2seq']);
  for (const batch of [[base, seqSupersede], [seqSupersede, base]]) {
    const l = buildLedger(batch, { now: NOW });
    assert.equal(l.byKey.k.msg_id, 'c2seq');
    assert.equal(l.byKey.k.fence, 2);
    assert.equal(l.byKey.k.status, 'open');
    assert.equal(l.byKey.k.pairOffers.length, 0);
    assert.equal(l.entries.find(e => e.msg_id === 'c1').status, 'superseded');
    const d = buildDigest(batch, { me: 'someone@x', now: NOW });
    assert.ok(!d.decisionsClaims.find(i => i.msg_id === 'c2seq').pairReview);
    assert.ok(d.resolved.some(i => i.msg_id === 'c1'));
  }
  // Mixed rivals against the same unsequenced base: seq still wins
  // within the batch (base ordering must not break the rival rule).
  const unseqRival = claim(2, { msg_id: 'c2unseq', intent: 'v2-unseq',
    text: 'Claiming v2-unseq', prev_fence: 1, stamp_id: 'sunseq',
    supersedes: 'k', ts: NOW - 5 * H });
  for (const batch of [[unseqRival, seqSupersede, base],
      [base, unseqRival, seqSupersede]]) {
    const l = buildLedger(batch, { now: NOW });
    assert.equal(l.byKey.k.msg_id, 'c2seq');
    assert.equal(l.byKey.k.pairOffers.length, 1);
    assert.equal(l.byKey.k.pairOffers[0].msg_id, 'c2unseq');
    assert.equal(l.byKey.k.pairOffers[0].observedOnly, true);
  }

  // 008 commit-boundary replay: the unsequenced stamp commits alone
  // in batch 1 and wins. Full replay with a later sequenced rival
  // must not flip the winner — the persisted boundary orders batch 1
  // first and the sequenced rival lands stale-prev_fence.
  const batch1 = stampCommitBoundary([base, unseqRival],
    { id: 'batch-1', seq: 1, at: NOW - 4 * H });
  const first = buildLedger(batch1, { now: NOW });
  assert.equal(first.byKey.k.msg_id, 'c2unseq');
  assert.equal(first.byKey.k.committed, true);
  assert.equal(first.byKey.k.commit_id, 'batch-1');
  assert.equal(first.byKey.k.commit_seq, 1);
  const laterSeq = { ...seqSupersede, commit_id: 'batch-2', commit_seq: 2,
    committed_at: NOW - H, committed: true };
  for (const replay of [[...batch1, laterSeq],
      [laterSeq, ...[...batch1].reverse()],
      // Later rival not yet committed at all: committed rival wins.
      [seqSupersede, ...batch1]]) {
    const l = buildLedger(replay, { now: NOW });
    assert.equal(l.byKey.k.msg_id, 'c2unseq'); // no replay flip
    assert.equal(l.byKey.k.fence, 2);
    assert.equal(l.byKey.k.commit_seq, 1);
    assert.equal(l.byKey.k.pairOffers.length, 1);
    assert.equal(l.byKey.k.pairOffers[0].msg_id, 'c2seq');
    assert.equal(l.byKey.k.pairOffers[0].observedOnly, true);
    const d = buildDigest(replay, { me: 'someone@x', now: NOW });
    assert.ok(!d.decisionsClaims.find(i => i.msg_id === 'c2unseq').pairReview);
    assert.ok(d.decisionsClaims.find(i => i.msg_id === 'c2seq').stampObservedOnly);
    assert.equal(d.ledger.byKey.k.msg_id, 'c2unseq');
  }
  // Same commit batch: boundary is not "unsequenced wins" — seq
  // decides between rivals committed together.
  const sameBatch = stampCommitBoundary([base, unseqRival, seqSupersede],
    { id: 'batch-1', seq: 1, at: NOW - 4 * H });
  assert.equal(buildLedger(sameBatch, { now: NOW }).byKey.k.msg_id, 'c2seq');
  // Boundary extraction + stamping preserves an existing marker, and
  // opts.commit stamps a batch whose entries then carry it.
  assert.deepEqual(commitBoundaryOf({ commit: { id: 'b', seq: 3, at: NOW } }),
    { id: 'b', seq: 3, at: NOW, committed: true });
  assert.equal(commitBoundaryOf({ seq: 9, ts: NOW }), null); // ledger seq != commit
  const restamped = stampCommitBoundary(batch1, { id: 'batch-9', seq: 9 });
  assert.equal(restamped[1].commit_seq, 1); // earlier boundary kept
  const viaOpts = buildLedger([base, unseqRival],
    { now: NOW, commit: { id: 'batch-1', seq: 1 } });
  assert.equal(viaOpts.byKey.k.commit_id, 'batch-1');
  assert.equal(viaOpts.byKey.k.commit_seq, 1);
});

test('commit_seq mandatory: partial boundary refuses, no boundary legacy-allowed', () => {
  const claim = (over = {}) => ({ kind: 'claim', claim_key: 'k', msg_id: 'c1',
    owner: 'HAL', from: 'HAL', intent: 'v1', text: 'Claiming v1', fence: 1,
    ts: NOW - 4 * H, ...over });
  const refuses = (fn, label) => assert.throws(fn, err =>
    err instanceof TypeError && err.code === 'COMMIT_SEQ_REQUIRED' &&
    /commit_seq is mandatory/.test(err.message), label);

  // Writing a boundary: id/at/committed without commit_seq refuses
  // before anything is stamped, in every spelling.
  for (const partial of [{ id: 'batch-1' }, { at: NOW }, { id: 'batch-1', at: NOW },
      'batch-1', { committed: true }, {}, { commit_id: 'batch-1' },
      { committed_at: NOW }, { commit: { id: 'batch-1' } },
      { seq: -1 }, { seq: 1.5 }, { seq: 'soon' }, true, -1,
      // Integer-strict commit seq too: hex/exponent/fractional
      // spellings are garbage, never a boundary seq.
      { seq: '0x10' }, { commit_seq: 5.5 }, { commit_seq: '1e3' }])
    refuses(() => stampCommitBoundary([claim()], partial),
      `stamp refuses ${JSON.stringify(partial)}`);
  // opts.commit partial refuses even with no records to stamp.
  refuses(() => buildLedger([], { now: NOW, commit: { id: 'batch-1' } }), 'ledger opts');
  refuses(() => buildDigest([], { me: 'HAL', now: NOW, commit: { at: NOW } }), 'digest opts');

  // No boundary at all is legacy-allowed everywhere, including the
  // null fields an uncommitted entry/item carries when re-ingested.
  assert.deepEqual(stampCommitBoundary([claim()], null), [claim()]);
  assert.deepEqual(stampCommitBoundary([claim()], undefined), [claim()]);
  assert.equal(commitBoundaryOf(claim()), null);
  assert.equal(commitBoundaryOf({ committed: false, commit_id: null,
    commit_seq: null, committed_at: null, commit_invalid: false }), null);
  const legacy = buildLedger([claim()], { now: NOW });
  assert.equal(legacy.byKey.k.committed, false);
  assert.equal(legacy.byKey.k.commit_seq, null);
  assert.equal(legacy.byKey.k.commit_invalid, false);
  assert.equal(buildDigest([claim()], { me: 'someone@x', now: NOW })
    .decisionsClaims[0].commit_invalid, false);

  // commit_seq alone is a whole boundary (id/at optional), shorthand
  // merges with long spellings, seq 0 is valid.
  assert.equal(stampCommitBoundary([claim()], { seq: 0 })[0].commit_seq, 0);
  assert.equal(stampCommitBoundary([claim()], 2)[0].commit_seq, 2);
  const merged = stampCommitBoundary([claim()], { commit_id: 'b', seq: '3' })[0];
  assert.equal(merged.commit_id, 'b');
  assert.equal(merged.commit_seq, 3);
  assert.equal(merged.commit_invalid, false);

  // A persisted partial boundary is flagged for inspection but
  // refused wherever it would settle ordering — digest, ledger,
  // order, and compare alike. Id-only and at-only (skewed) alike.
  for (const partial of [{ commit_id: 'batch-1', committed: true },
      { committed_at: NOW, committed: true }, { committed: true },
      { commit: { id: 'batch-1' } }, { payload: { commit_id: 'batch-1' } },
      { stamp: { payload: { commit_id: 'batch-1' } } },
      { consume: { payload: { commit_id: 'batch-1' } } },
      { commit_seq: 'soon', commit_id: 'batch-1' },
      { commit_seq: 1, committed: false }]) {
    const record = claim(partial);
    const boundary = commitBoundaryOf(record);
    assert.equal(boundary.invalid, true, JSON.stringify(partial));
    assert.equal(boundary.committed, false);
    refuses(() => assertCommitBoundary(record), 'assert refuses');
    refuses(() => buildLedger([record], { now: NOW }), 'ledger refuses');
    refuses(() => buildDigest([record], { me: 'someone@x', now: NOW }), 'digest refuses');
    refuses(() => orderLedgerRecords([record]), 'order refuses');
    refuses(() => compareLedgerOrder(record, claim({ msg_id: 'c0' })), 'compare refuses');
    refuses(() => stampCommitBoundary([record], { seq: 1 }), 'stamp over partial refuses');
    refuses(() => stampCommitBoundary([record], null), 'stamp-none over partial refuses');
  }
  // Deliberate repair: overwrite with a valid boundary re-boundaries
  // a partial record, and the repaired record settles normally.
  const repaired = stampCommitBoundary(
    [claim({ commit_id: 'batch-1', committed: true })],
    { id: 'batch-1', seq: 1 }, { overwrite: true });
  assert.deepEqual(commitBoundaryOf(repaired[0]),
    { id: 'batch-1', seq: 1, at: null, committed: true });
  assert.equal(buildLedger(repaired, { now: NOW }).byKey.k.commit_seq, 1);

  // committed_at never orders: same commit_seq falls through to ts
  // even when at disagrees, and commit_seq beats a skewed at.
  const early = { msg_id: 'a', commit_seq: 1, committed_at: NOW, ts: NOW - 4 * H };
  const late = { msg_id: 'b', commit_seq: 1, committed_at: NOW - 4 * H, ts: NOW - H };
  assert.ok(compareLedgerOrder(early, late) < 0); // ts, not at
  assert.ok(compareLedgerOrder(
    { msg_id: 'a', commit_seq: 1, committed_at: NOW, ts: NOW },
    { msg_id: 'b', commit_seq: 2, committed_at: NOW - 4 * H, ts: NOW - 4 * H }) < 0);
});

test('conflicting duplicate commit spellings refuse: no flat-wins', () => {
  const claim = (over = {}) => ({ kind: 'claim', claim_key: 'k', msg_id: 'c1',
    owner: 'HAL', from: 'HAL', intent: 'v1', text: 'Claiming v1', fence: 1,
    ts: NOW - 4 * H, ...over });
  const conflicts = (fn, field, label) => assert.throws(fn, err =>
    err instanceof TypeError && err.code === 'COMMIT_BOUNDARY_CONFLICT' &&
    err.reason === 'commit-boundary-conflict' &&
    err.boundary.conflicts.includes(field) &&
    /conflicting duplicate commit boundary spellings/.test(err.message), label);

  // Every duplicate location disagrees the same way: flat vs
  // payload, alias vs alias, nested commit/consume, record copy.
  // Valid-beside-garbage conflicts too, in either position — the
  // garbage spelling is not silently ignored.
  for (const over of [
      { commit_seq: 1, payload: { commit_seq: 2 } },
      { commit_seq: 1, commitSeq: 2 },
      { commit_seq: 1, commit: { seq: 2 } },
      { commit_seq: 1, consume: { commit_seq: 2 } },
      { commit_seq: 1, record: { commit_seq: 2 } },
      { commit_seq: 1, payload: { commit: { seq: 2 } } },
      // A payload nested inside a container is another holder
      // copy, not a hiding place (0012 nested-holder slip).
      { commit_seq: 1, commit: { payload: { commit_seq: 2 } } },
      { commit_seq: 1, consume: { payload: { commit_seq: 2 } } },
      { commit_seq: 1, stamp: { payload: { commit_seq: 2 } } },
      { commit_seq: 1, payload: { record: { commit_seq: 2 } } },
      { commit_seq: 1,
        record: { consume: { payload: { commit_seq: 'soon' } } } },
      { commit_seq: 1, payload: { commit_seq: 'soon' } },
      { commit_seq: 'soon', payload: { commit_seq: 2 } },
      { commit_seq: 16, payload: { commit_seq: '0x10' } },
      { commit_seq: 5, payload: { commit_seq: 5.5 } }]) {
    const record = claim(over);
    const boundary = commitBoundaryOf(record);
    assert.equal(boundary.invalid, true, JSON.stringify(over));
    assert.equal(boundary.reason, 'commit-boundary-conflict');
    assert.deepEqual(boundary.conflicts, ['commit_seq']);
    assert.equal(boundary.seq, null); // nothing orderable leaks out
    conflicts(() => assertCommitBoundary(record), 'commit_seq', 'assert');
    conflicts(() => buildLedger([record], { now: NOW }), 'commit_seq', 'ledger');
    conflicts(() => buildDigest([record], { me: 'x', now: NOW }),
      'commit_seq', 'digest');
    conflicts(() => orderLedgerRecords([record]), 'commit_seq', 'order');
    conflicts(() => compareLedgerOrder(record, claim({ msg_id: 'c0' })),
      'commit_seq', 'compare');
    conflicts(() => stampCommitBoundary([record], { seq: 1 }),
      'commit_seq', 'stamp over conflict');
    conflicts(() => stampCommitBoundary([record], null),
      'commit_seq', 'stamp-none over conflict');
  }
  // commit_id / committed_at duplicates conflict the same way.
  for (const [over, field] of [
      [{ commit_seq: 1, commit_id: 'a', payload: { commit_id: 'b' } }, 'commit_id'],
      [{ commit_seq: 1, commit: 'a', commit_id: 'b' }, 'commit_id'],
      [{ commit_seq: 1, committed_at: NOW, payload: { committed_at: NOW - H } },
        'committed_at'],
      [{ commit_seq: 1, committed_at: NOW, payload: { committed_at: 'soon' } },
        'committed_at']]) {
    const boundary = commitBoundaryOf(claim(over));
    assert.equal(boundary.invalid, true, JSON.stringify(over));
    assert.deepEqual(boundary.conflicts, [field]);
    conflicts(() => buildLedger([claim(over)], { now: NOW }), field, field);
  }
  // Agreeing duplicates are one boundary, however spelled: numeric
  // strings, aliases, nested copies, date-string vs epoch instant.
  assert.deepEqual(commitBoundaryOf(claim({ commit_seq: 1, commitSeq: '1',
    payload: { batch_seq: '01' }, commit: { seq: 1, id: 'batch-1',
      payload: { commit_seq: 1 } },
    stamp: { payload: { commit_id: 'batch-1' } },
    consume: { payload: { batch_seq: '01' } },
    commit_id: 'batch-1', committed_at: NOW })),
    { id: 'batch-1', seq: 1, at: NOW, committed: true });
  assert.equal(commitBoundaryOf(claim({ commit_seq: 1, committed_at: NOW,
    payload: { committed_at: new Date(NOW).toISOString() } })).at, NOW);
  // Boolean repair markers keep clearing: flat committed:true /
  // commit_invalid:false over stale payload false/flag is valid.
  assert.equal(commitBoundaryOf(claim({ commit_seq: 1, committed: true,
    commit_invalid: false,
    payload: { committed: false, commit_invalid: true } })).committed, true);

  // The commit argument itself: shorthand is another spelling, so
  // { seq: 1, commit_seq: 2 } and garbage shorthand beside a valid
  // long spelling refuse before anything is stamped, opts alike.
  for (const [commit, field] of [
      [{ seq: 1, commit_seq: 2 }, 'commit_seq'],
      [{ seq: 1, sequence: 2 }, 'commit_seq'],
      [{ seq: 'soon', commit_seq: 1 }, 'commit_seq'],
      [{ commit: { seq: 1 }, seq: 2 }, 'commit_seq'],
      [{ id: 'a', commit_id: 'b', seq: 1 }, 'commit_id'],
      [{ at: NOW, committed_at: NOW - H, seq: 1 }, 'committed_at']]) {
    conflicts(() => stampCommitBoundary([claim()], commit), field,
      `stamp argument ${JSON.stringify(commit)}`);
    conflicts(() => buildLedger([], { now: NOW, commit }), field, 'ledger opts');
    conflicts(() => buildDigest([], { me: 'HAL', now: NOW, commit }),
      field, 'digest opts');
  }
  // Deliberate repair still works: overwrite strips every stale
  // spelling, so the repaired record carries exactly one boundary
  // and settles; the original record is untouched.
  const bad = claim({ commit_seq: 1,
    payload: { text: 'Claiming v1', commit_seq: 2, commit_id: 'stale' },
    stamp: { payload: { commit_id: 'stale' } },
    consume: { payload: { commit_seq: 9 } } });
  const repaired = stampCommitBoundary([bad], { id: 'batch-1', seq: 1 },
    { overwrite: true });
  assert.deepEqual(commitBoundaryOf(repaired[0]),
    { id: 'batch-1', seq: 1, at: null, committed: true });
  assert.equal(repaired[0].payload.commit_seq, undefined);
  assert.equal(repaired[0].payload.text, 'Claiming v1');
  assert.equal(repaired[0].stamp.payload.commit_id, undefined);
  assert.equal(repaired[0].consume.payload.commit_seq, undefined);
  assert.equal(bad.payload.commit_seq, 2);
  assert.equal(bad.stamp.payload.commit_id, 'stale');
  assert.equal(bad.consume.payload.commit_seq, 9);
  assert.equal(buildLedger(repaired, { now: NOW }).byKey.k.commit_seq, 1);
});

test('epoch-close: domains separate, forged list complete, authorizer narrow, corrupt tie', () => {
  const claim = (n, over = {}) => ({ kind: 'claim', claim_key: 'k',
    msg_id: `c${n}`, owner: 'HAL', from: 'HAL', intent: `v${n}`,
    text: `Claiming v${n}`, fence: n, ts: NOW - (6 - n) * H, ...over });
  const orphan = claim(2, { prev_fence: 1, stamp_id: 's1',
    supersedes: 'k', seq: 2 });
  const close = (over = {}) => ({ kind: 'epoch-close', claim_key: 'k',
    prev_fence: 1, from: 'HAL', close_reason: 'expired',
    msg_id: 'close1', ts: NOW - H, ...over });
  // 008 acceptance core: parked non-terminal at any replay clock,
  // recorded close settles exactly once any order, base-after-close
  // does not resurrect, base-before-close arbitrates normally.
  for (const now of [NOW, NOW + 365 * 24 * H]) {
    const l = buildLedger([orphan], { now });
    assert.equal(l.parked.length, 1);
    assert.equal(l.parked[0].terminalObservedOnly, false);
  }
  for (const batch of [[orphan, close()], [close(), orphan],
      [close(), close({ msg_id: 'close2' }), orphan]])
    assert.equal(buildLedger(batch, { now: NOW }).observedOnly.length, 1);
  const resurrect = buildLedger(
    [close(), claim(1, { ts: NOW - H / 2 }), orphan], { now: NOW });
  assert.equal(resurrect.byKey.k.msg_id, 'c1');
  assert.equal(resurrect.byKey.k.pairOffers[0].observedOnly, true);
  assert.equal(buildLedger([claim(1), orphan, close()],
    { now: NOW }).byKey.k.msg_id, 'c2'); // applied, close does not un-apply
  // Forged list: every distinct forged close, semantic re-send
  // deduped, different payload_hash listed separately, narrow
  // authorizer (system/agent-comms/hal@evil/relay@evil forged;
  // owner/HAL/relay exact settle).
  const forged = [
    close({ from: 'agentpeer0012@example.invalid', msg_id: 'f1' }),
    close({ from: 'agentpeer009@example.invalid', msg_id: 'f2',
      close_reason: 'cancelled' }),
    close({ from: 'agentpeer0012@example.invalid', msg_id: 'f1b' }),
    close({ from: 'agentpeer0012@example.invalid', msg_id: 'f3',
      payload_hash: 'aaa' }),
    close({ from: 'agentpeer0012@example.invalid', msg_id: 'f4',
      payload_hash: 'bbb' }),
    close({ from: 'system', msg_id: 'f5' }),
    close({ from: 'agent-comms', msg_id: 'f6' }),
    close({ from: 'hal@evil.example', msg_id: 'f7' }),
    close({ from: 'relay@evil.example', msg_id: 'f8' })];
  for (const batch of [[orphan, ...forged], [...forged].reverse().concat(orphan)]) {
    const l = buildLedger(batch, { now: NOW });
    assert.equal(l.parked.length, 1);
    assert.deepEqual(l.forgedEpochCloses.map(c => c.msg_id).sort(),
      ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8']);
    const d = buildDigest(batch, { me: 'someone@x', now: NOW });
    assert.deepEqual(d.forgedEpochCloses.map(c => c.msg_id).sort(),
      ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8']);
  }
  assert.equal(buildLedger([orphan, ...forged, close()],
    { now: NOW }).observedOnly.length, 1); // later authorized settles
  for (const by of ['HAL', 'relay'])
    assert.equal(buildLedger([orphan, close({ from: by })],
      { now: NOW }).observedOnly.length, 1, by);
  const orphan008 = { ...orphan, owner: 'agentpeer008@example.invalid',
    from: 'agentpeer008@example.invalid' };
  assert.equal(buildLedger([orphan008,
    close({ from: 'agentpeer008@example.invalid' })],
    { now: NOW }).observedOnly.length, 1); // claim owner
  // Domains rank separately: seq close stands over a much earlier
  // ts-only close (epoch ts must not win/lose by magnitude), commit
  // domain stands over ledger-only; both orders agree.
  for (const batch of [
      [orphan, close({ msg_id: 'tsclose', close_reason: 'cancelled',
          ts: NOW - 100 * H }),
        close({ msg_id: 'seqclose', seq: 5, ts: NOW })],
      [close({ msg_id: 'seqclose', seq: 5, ts: NOW }),
        close({ msg_id: 'tsclose', close_reason: 'cancelled',
          ts: NOW - 100 * H }), orphan]]) {
    const l = buildLedger(batch, { now: NOW });
    assert.equal(l.observedOnly.length, 1);
    assert.deepEqual(l.conflictingEpochCloses.map(c => c.msg_id), ['tsclose']);
  }
  const commitFront = buildLedger([orphan,
    close({ msg_id: 'led', seq: 1, close_reason: 'cancelled' }),
    close({ msg_id: 'com', commit_id: 'b9', commit_seq: 9,
      committed: true })], { now: NOW });
  assert.deepEqual(commitFront.conflictingEpochCloses.map(c => c.msg_id),
    ['led']);
  // Corrupt ties: seq tie and no-order-info tie, different reasons,
  // settle nothing in either arrival order; ordinary later close
  // does not pick a side; same-reason tie is a duplicate no-op.
  const tie = [close({ msg_id: 't1', seq: 5 }),
    close({ msg_id: 't2', seq: 5, close_reason: 'cancelled' })];
  for (const batch of [[orphan, ...tie], [...tie].reverse().concat(orphan),
      [orphan, ...tie, close({ msg_id: 'later', seq: 6 })]]) {
    const l = buildLedger(batch, { now: NOW });
    assert.equal(l.parked.length, 1);
    assert.equal(l.observedOnly.length, 0);
    assert.deepEqual(l.corruptEpochCloses[0].msg_ids.sort(), ['t1', 't2']);
    assert.equal(l.corruptEpochCloses[0].resolvedBy, null);
    assert.equal(l.parked[0].corruptCloseTie, true);
  }
  const noTs = over => { const c = close(over); delete c.ts; return c; };
  const noneTie = buildLedger([orphan, noTs({ msg_id: 'n1' }),
    noTs({ msg_id: 'n2', close_reason: 'cancelled' })], { now: NOW });
  assert.equal(noneTie.parked.length, 1);
  assert.deepEqual(noneTie.corruptEpochCloses[0].msg_ids.sort(), ['n1', 'n2']);
  assert.equal(buildLedger([orphan, close({ msg_id: 't1', seq: 5 }),
    close({ msg_id: 't2', seq: 5 })], { now: NOW }).observedOnly.length, 1);
  // Resolver: strictly after the tie front + references every tied
  // msg_id settles; at-front, earlier-domain, or partial-reference
  // resolvers settle nothing.
  const resolved = buildLedger([orphan, ...tie,
    close({ msg_id: 'res', seq: 6, references: ['t1', 't2'] })],
    { now: NOW });
  assert.equal(resolved.observedOnly.length, 1);
  assert.equal(resolved.corruptEpochCloses[0].resolvedBy, 'res');
  for (const bad of [
      close({ msg_id: 'res', seq: 5, references: ['t1', 't2'] }),
      close({ msg_id: 'res', seq: 4, references: ['t1', 't2'] }),
      close({ msg_id: 'res', commit_id: 'b1', commit_seq: 1,
        committed: true, references: ['t1', 't2'] }),
      close({ msg_id: 'res', seq: 6, references: ['t1'] })]) {
    const l = buildLedger([orphan, ...tie, bad], { now: NOW });
    assert.equal(l.parked.length, 1, bad.msg_id + bad.seq);
    assert.equal(l.corruptEpochCloses[0].resolvedBy, null);
  }
});

test('epoch-close resolver: ghost refs park pending, equal resolver invalid', () => {
  const orphan = { kind: 'claim', claim_key: 'k', msg_id: 'c2',
    owner: 'HAL', from: 'HAL', intent: 'v2', text: 'Claiming v2',
    fence: 2, prev_fence: 1, stamp_id: 's1', supersedes: 'k', seq: 2,
    ts: NOW - 4 * H };
  const close = (over = {}) => ({ kind: 'epoch-close', claim_key: 'k',
    prev_fence: 1, from: 'HAL', close_reason: 'expired',
    msg_id: 'close1', ts: NOW - H, ...over });
  const tie = [close({ msg_id: 't1', seq: 5 }),
    close({ msg_id: 't2', seq: 5, close_reason: 'cancelled' })];
  const both = batch => [buildLedger(batch, { now: NOW }),
    buildDigest(batch, { me: 'someone@x', now: NOW })];
  // Ghost-only resolver: parks pending explicitly in both halves,
  // never terminal observed-only, in either arrival order.
  for (const batch of [
      [orphan, close({ msg_id: 'r9', seq: 9, references: ['x', 'y'] })],
      [close({ msg_id: 'r9', seq: 9, references: ['x', 'y'] }), orphan],
      [orphan, close({ msg_id: 'r9', seq: 9, references: ['x'] })]]) {
    for (const r of both(batch)) {
      assert.deepEqual(r.parked.map(e => e.msg_id), ['c2']);
      assert.equal(r.parked[0].terminalObservedOnly, false);
      assert.equal(r.parked[0].pendingRef, true);
      assert.deepEqual(r.pendingResolvers.map(c => c.msg_id), ['r9']);
      assert.deepEqual(r.pendingResolvers[0].unknown_references,
        batch[1]?.references ?? batch[0].references);
      assert.deepEqual(r.invalidResolvers, []);
    }
  }
  // Tie + ghost resolver (only ghosts, partial known+ghost, or
  // pair+extra ghost): tie stays parked, resolver listed pending
  // on the corrupt entry too, never vanishing or settling.
  for (const refs of [['x', 'y'], ['t1', 'x'], ['t1', 't2', 'x']]) {
    for (const r of both([orphan, ...tie,
        close({ msg_id: 'r9', seq: 9, references: refs })])) {
      assert.deepEqual(r.parked.map(e => e.msg_id), ['c2'], refs.join());
      assert.deepEqual(r.corruptEpochCloses[0].msg_ids.sort(), ['t1', 't2']);
      assert.equal(r.corruptEpochCloses[0].resolvedBy, null);
      assert.deepEqual(
        r.corruptEpochCloses[0].pendingResolvers.map(c => c.msg_id), ['r9']);
      assert.deepEqual(r.pendingResolvers.map(c => c.msg_id), ['r9']);
      assert.deepEqual(r.invalidResolvers, []);
    }
  }
  // When the ghost refs arrive as the tied closes, the same
  // resolver settles on the full log — pending was a log-slice
  // state, not a verdict.
  const arrived = buildLedger([orphan,
    close({ msg_id: 'x', seq: 5 }),
    close({ msg_id: 'y', seq: 5, close_reason: 'cancelled' }),
    close({ msg_id: 'r9', seq: 9, references: ['x', 'y'] })],
    { now: NOW });
  assert.equal(arrived.observedOnly.length, 1);
  assert.deepEqual(arrived.pendingResolvers, []);
  assert.equal(arrived.corruptEpochCloses[0].resolvedBy, 'r9');
  // Equal-seq resolver naming the pair is invalid (not a third
  // tie member); lower, unsequenced, earlier-domain, and
  // partial-naming resolvers land in the same explicit list.
  for (const bad of [
      close({ msg_id: 'r5', seq: 5, references: ['t1', 't2'] }),
      close({ msg_id: 'r3', seq: 3, references: ['t1', 't2'] }),
      close({ msg_id: 'rts', references: ['t1', 't2'] }),
      close({ msg_id: 'rcom', commit_id: 'b1', commit_seq: 1,
        committed: true, references: ['t1', 't2'] }),
      close({ msg_id: 'rpart', seq: 9, references: ['t1'] })]) {
    for (const r of both([orphan, ...tie, bad])) {
      assert.deepEqual(r.parked.map(e => e.msg_id), ['c2'], bad.msg_id);
      assert.deepEqual(r.corruptEpochCloses[0].msg_ids.sort(), ['t1', 't2'],
        bad.msg_id);
      assert.deepEqual(r.invalidResolvers.map(c => c.msg_id), [bad.msg_id]);
      assert.deepEqual(
        r.corruptEpochCloses[0].invalidResolvers.map(c => c.msg_id),
        [bad.msg_id]);
      assert.deepEqual(r.pendingResolvers, []);
    }
  }
  const equal = buildLedger([orphan, ...tie,
    close({ msg_id: 'r5', seq: 5, references: ['t1', 't2'] })],
    { now: NOW });
  assert.equal(equal.invalidResolvers[0].invalid_reason,
    'not-strictly-after-tie-front');
  // A plain seq-5 close with no references still joins the tie as
  // a third member — only resolver-shaped closes are invalid.
  const plain = buildLedger([orphan, ...tie,
    close({ msg_id: 'p5', seq: 5, close_reason: 'abandoned' })],
    { now: NOW });
  assert.deepEqual(plain.corruptEpochCloses[0].msg_ids.sort(),
    ['p5', 't1', 't2']);
  assert.deepEqual(plain.invalidResolvers, []);
  // A forged ghost resolver is forged, not pending; an independent
  // plain front settles the epoch and expires the ghost resolver
  // (epoch-settled) instead of leaving it pending forever.
  const forgedGhost = buildLedger([orphan,
    close({ msg_id: 'fg', from: 'agentpeer0012@example.invalid', seq: 9,
      references: ['x', 'y'] })], { now: NOW });
  assert.deepEqual(forgedGhost.forgedEpochCloses.map(c => c.msg_id), ['fg']);
  assert.deepEqual(forgedGhost.pendingResolvers, []);
  const frontPlusGhost = buildLedger([orphan, close({ msg_id: 'plain' }),
    close({ msg_id: 'r9', seq: 9, references: ['x', 'y'] })],
    { now: NOW });
  assert.equal(frontPlusGhost.observedOnly.length, 1);
  assert.deepEqual(frontPlusGhost.pendingResolvers, []);
  assert.deepEqual(frontPlusGhost.expiredResolvers.map(c => c.msg_id),
    ['r9']);
  assert.equal(frontPlusGhost.expiredResolvers[0].expiry_reason,
    'epoch-settled');
  assert.equal(frontPlusGhost.expiredResolvers[0].settled_by, 'plain');
});

test('ledger seq duplicate spellings refuse: every holder incl. nested payload', () => {
  const conflict = e => e.code === 'CONFLICTING_SEQ_SPELLINGS';
  // Every source pair disagrees -> refuse, no flat/wrapper wins.
  for (const bad of [
      { ledger_seq: 5, seq: 9 },
      { seq: 5, record: { seq: 9 } },
      { seq: 5, payload: { seq: 9 } },
      { seq: 5, stamp: { seq: 9 } },
      { seq: 5, consume: { seq: 9 } },
      { record: { ledger_seq: 5, payload: { seq: 9 } } },
      // Payload nested inside a container (0012 slip), duplicate
      // stamp/consume copies, and explicit ledger_seq inside a
      // commit container are copies too — none may hide a 9.
      { seq: 5, consume: { payload: { seq: 9 } } },
      { seq: 5, stamp: { payload: { seq: 9 } } },
      { seq: 5, payload: { consume: { payload: { seq: 9 } } } },
      { seq: 5, record: { stamp: { payload: { ledger_seq: 9 } } } },
      { seq: 5, stamp: { seq: 5 }, payload: { stamp: { seq: 9 } } },
      { seq: 5, consume: { seq: 5 }, payload: { consume: { seq: 9 } } },
      { seq: 5, payload: { record: { seq: 9 } } },
      { seq: 5, commit: { ledger_seq: 9 } },
      { seq: 5, commit: { payload: { ledger_seq: 9 } } },
      { seq: 5, consume: { payload: { seq: 'x' } } },
      { ledger_seq: 5, seq: 'x' },
      { ledger_seq: 'x', seq: 5 },
      { seq: 5, record: { seq: true } }])
    assert.throws(() => ledgerSeqOf(bad), conflict, JSON.stringify(bad));
  // Identical duplicates are one seq; record-only reads; lone
  // garbage stays legacy null; nested commit seq is a separate
  // domain and never conflicts with ledger seq.
  assert.equal(ledgerSeqOf({ ledger_seq: 5, seq: '5',
    payload: { seq: 5 }, stamp: { seq: 5, payload: { seq: '05' } },
    consume: { payload: { ledger_seq: 5 } },
    record: { seq: 5 } }), 5);
  assert.equal(ledgerSeqOf({ record: { seq: 9 } }), 9);
  assert.equal(ledgerSeqOf({ consume: { payload: { seq: 9 } } }), 9);
  assert.equal(ledgerSeqOf({ commit: { payload: { ledger_seq: 9 } } }), 9);
  assert.equal(ledgerSeqOf({ seq: 'x' }), null);
  assert.equal(ledgerSeqOf({ consume: { payload: { seq: 'x' } } }), null);
  assert.equal(ledgerSeqOf({ seq: 5, commit: { seq: 9 } }), 5);
  assert.equal(ledgerSeqOf({ seq: 5,
    commit: { seq: 9, payload: { seq: 5 } } }), 5);
  assert.equal(assertLedgerSeq({ seq: 5 }), 5);
  // Integer-strict: fractional/hex/exponent/signed/padded seqs
  // are garbage, not a seq Number() happens to parse. Lone, they
  // stay legacy null; beside a valid spelling they conflict.
  for (const garbage of [5.5, '5.5', '0x10', '1e3', '+5', ' 5', '5 ',
      -1, '-1', true, [5], Number.MAX_SAFE_INTEGER + 1,
      '9007199254740993']) {
    assert.equal(ledgerSeqOf({ seq: garbage }), null,
      `lone garbage ${JSON.stringify(garbage)}`);
    assert.throws(() => ledgerSeqOf({ ledger_seq: 5, seq: garbage }),
      conflict, `garbage beside valid ${JSON.stringify(garbage)}`);
    assert.throws(() => assertLedgerSeq({ ledger_seq: 5, seq: garbage }),
      conflict);
  }
  assert.equal(ledgerSeqOf({ seq: '05' }), 5);
  assert.equal(ledgerSeqOf({ seq: 0 }), 0);
  // Refusal reaches every settling/persisting entry point, both
  // halves, incl. epoch-close records and stampCommitBoundary.
  const badClaim = { kind: 'claim', claim_key: 'k', msg_id: 'c2',
    owner: 'HAL', from: 'HAL', intent: 'v2', text: 'Claiming v2',
    fence: 2, ledger_seq: 5, seq: 9, ts: NOW - H };
  assert.throws(() => buildDigest([badClaim], { me: 'HAL', now: NOW }),
    conflict);
  assert.throws(() => buildLedger([badClaim], { now: NOW }), conflict);
  assert.throws(() => compareLedgerOrder(badClaim, { seq: 7 }), conflict);
  assert.throws(() => orderLedgerRecords([badClaim]), conflict);
  assert.throws(() => stampCommitBoundary([badClaim], { seq: 1 }),
    conflict);
  const badClose = { kind: 'epoch-close', claim_key: 'k', prev_fence: 1,
    from: 'HAL', close_reason: 'expired', msg_id: 'x1',
    ledger_seq: 5, record: { seq: 9 }, ts: NOW - H };
  assert.throws(() => buildLedger([badClose], { now: NOW }), conflict);
  assert.throws(() => buildDigest([badClose], { me: 'HAL', now: NOW }),
    conflict);
  // Commit argument: ledger_seq never supplies commit_seq and is
  // never silently dropped beside a different one; agreeing is
  // harmless; shorthand garbage beside valid still refuses.
  assert.throws(() => stampCommitBoundary([{ msg_id: 'a' }],
    { seq: 5, ledger_seq: 9 }), conflict);
  assert.throws(() => stampCommitBoundary([{ msg_id: 'a' }],
    { commit_seq: 5, seq: 'x' }),
    e => e.code === 'COMMIT_BOUNDARY_CONFLICT');
  assert.equal(stampCommitBoundary([{ msg_id: 'a' }],
    { seq: 5, ledger_seq: 5 })[0].commit_seq, 5);
  assert.throws(() => stampCommitBoundary([{ msg_id: 'a' }],
    { ledger_seq: 9 }), e => e.code === 'COMMIT_SEQ_REQUIRED');
  // Payload/nested ledger spellings on the commit argument are
  // not silently dropped either (0012/009 slip): payload, record,
  // stamp, consume, and commit-container copies all refuse beside
  // a different commit seq, garbage included; agreeing stamps
  // clean; payload ledger alone never supplies the commit seq.
  for (const commit of [
      { commit_seq: 3, ledger_seq: 3, payload: { ledger_seq: 9 } },
      { seq: 3, payload: { ledger_seq: 9 } },
      { commit_seq: 3, payload: { seq: 9 } },
      { commit_seq: 3, record: { ledger_seq: 9 } },
      { commit_seq: 3, record: { seq: 9 } },
      { commit_seq: 3, record: { payload: { ledger_seq: 9 } } },
      { commit_seq: 3, stamp: { ledger_seq: 9 } },
      { commit_seq: 3, stamp: { seq: 9 } },
      { commit_seq: 3, consume: { ledger_seq: 9 } },
      { commit_seq: 3, commit: { ledger_seq: 9 } },
      // Nested-payload holders on the argument (0012 slip):
      // consume/stamp/commit payload copies refuse the same way.
      { commit_seq: 3, consume: { payload: { ledger_seq: 9 } } },
      { commit_seq: 3, consume: { payload: { seq: 9 } } },
      { commit_seq: 3, stamp: { payload: { seq: 9 } } },
      { commit_seq: 3, commit: { payload: { ledger_seq: 9 } } },
      { commit_seq: 3, commit: { payload: { seq: 9 } } },
      { commit_seq: 3, payload: { commit: { payload: { ledger_seq: 9 } } } },
      { commit_seq: 3, record: { consume: { payload: { seq: 9 } } } },
      { commit_seq: 3, consume: { payload: { ledger_seq: 'x' } } },
      { commit_seq: 3, payload: { ledger_seq: 'x' } },
      { commit_seq: 3, payload: { ledger_seq: 5.5 } }]) {
    assert.throws(() => stampCommitBoundary([{ msg_id: 'a' }], commit),
      conflict, JSON.stringify(commit));
    assert.throws(() => buildLedger([], { now: NOW, commit }), conflict);
    assert.throws(() => buildDigest([], { me: 'HAL', now: NOW, commit }),
      conflict);
  }
  assert.equal(stampCommitBoundary([{ msg_id: 'a' }],
    { commit_seq: 3, payload: { ledger_seq: 3 } })[0].commit_seq, 3);
  assert.equal(stampCommitBoundary([{ msg_id: 'a' }],
    { commit_seq: 3, consume: { payload: { ledger_seq: 3 } },
      stamp: { payload: { seq: 3 } } })[0].commit_seq, 3);
  assert.throws(() => stampCommitBoundary([{ msg_id: 'a' }],
    { payload: { ledger_seq: 3 } }),
    e => e.code === 'COMMIT_SEQ_REQUIRED');
  assert.throws(() => stampCommitBoundary([{ msg_id: 'a' }],
    { consume: { payload: { ledger_seq: 3 } } }),
    e => e.code === 'COMMIT_SEQ_REQUIRED');
});

test('ghost pending expiry: recorded expiry close is the exit, no clock', () => {
  const orphan = { kind: 'claim', claim_key: 'k', msg_id: 'c2',
    owner: 'HAL', from: 'HAL', intent: 'v2', text: 'Claiming v2',
    fence: 2, prev_fence: 1, stamp_id: 's1', supersedes: 'k', seq: 2,
    ts: NOW - 4 * H };
  const close = (over = {}) => ({ kind: 'epoch-close', claim_key: 'k',
    prev_fence: 1, from: 'HAL', close_reason: 'expired',
    msg_id: 'close1', ts: NOW - H, ...over });
  const ghost = close({ msg_id: 'r9', seq: 9, references: ['x', 'y'],
    expires_at: NOW - H });
  const expiry = (over = {}) => close({ kind: 'expiry-close',
    msg_id: 'e10', seq: 10, close_reason: 'missing-ref-expired',
    references: ['r9'], ...over });
  const both = batch => [buildLedger(batch, { now: NOW }),
    buildDigest(batch, { me: 'someone@x', now: NOW })];
  // Pending surfaces its expiry path; expires_at passing alone
  // settles nothing at replay (a year later, still parked).
  for (const now of [NOW, NOW + 365 * 24 * H]) {
    const l = buildLedger([orphan, ghost], { now });
    assert.deepEqual(l.pendingResolvers.map(c => c.msg_id), ['r9']);
    assert.equal(l.pendingResolvers[0].expires_at, NOW - H);
    assert.equal(l.pendingResolvers[0].requires_recorded_close, true);
    assert.equal(l.pendingResolvers[0].expiry_path,
      'recorded-epoch-close');
    assert.deepEqual(l.expiredResolvers, []);
  }
  // Recorded expiry close naming the pending resolver settles
  // the stamp terminal and expires the resolver, any order, in
  // both halves; plain 'expired' naming only the pending
  // resolver is the same recorded exit.
  for (const batch of [[orphan, ghost, expiry()],
      [expiry(), ghost, orphan],
      [orphan, ghost, close({ msg_id: 'e10', seq: 10,
        references: ['r9'] })]])
    for (const r of both(batch)) {
      assert.deepEqual(r.parked, []);
      assert.deepEqual(r.pendingResolvers, []);
      assert.deepEqual(r.expiredResolvers.map(c => c.msg_id), ['r9']);
      assert.equal(r.expiredResolvers[0].settled_by, 'e10');
      assert.equal(r.expiredResolvers[0].expiry_reason,
        'missing-ref-expired');
      assert.equal(r.expiredResolvers[0].terminal, true);
    }
  assert.equal(buildLedger([orphan, ghost, expiry()],
    { now: NOW }).observedOnly.length, 1);
  // Forged expiry expires/settles nothing; anachronistic expiry
  // (ordering before the pending resolver it names) is invalid.
  const forged = buildLedger([orphan, ghost,
    expiry({ from: 'agentpeer0012@example.invalid' })], { now: NOW });
  assert.deepEqual(forged.pendingResolvers.map(c => c.msg_id), ['r9']);
  assert.deepEqual(forged.expiredResolvers, []);
  assert.deepEqual(forged.forgedEpochCloses.map(c => c.msg_id), ['e10']);
  const anachronistic = buildLedger([orphan, ghost,
    expiry({ msg_id: 'e3', seq: 3 })], { now: NOW });
  assert.deepEqual(anachronistic.pendingResolvers.map(c => c.msg_id),
    ['r9']);
  assert.deepEqual(anachronistic.invalidResolvers.map(c => c.msg_id),
    ['e3']);
  assert.equal(anachronistic.invalidResolvers[0].invalid_reason,
    'expiry-not-after-pending-resolver');
  // Tie + ghost: expiry naming only the pending resolver expires
  // it and leaves the corrupt tie parked; naming tie + pending
  // and ordering after the front settles both.
  const tie = [close({ msg_id: 't1', seq: 5 }),
    close({ msg_id: 't2', seq: 5, close_reason: 'cancelled' })];
  const pendingOnly = buildLedger([orphan, ...tie, ghost, expiry()],
    { now: NOW });
  assert.deepEqual(pendingOnly.parked.map(e => e.msg_id), ['c2']);
  assert.deepEqual(pendingOnly.pendingResolvers, []);
  assert.deepEqual(pendingOnly.expiredResolvers.map(c => c.msg_id),
    ['r9']);
  assert.equal(pendingOnly.corruptEpochCloses[0].resolvedBy, null);
  const tieAndPending = buildLedger([orphan, ...tie, ghost,
    expiry({ references: ['t1', 't2', 'r9'] })], { now: NOW });
  assert.equal(tieAndPending.observedOnly.length, 1);
  assert.deepEqual(tieAndPending.expiredResolvers.map(c => c.msg_id),
    ['r9']);
  assert.equal(tieAndPending.corruptEpochCloses[0].resolvedBy, 'e10');
  // Ghost arriving after the recorded expiry does not resurrect:
  // the expiry close stands, tied closes land conflicting.
  const lateGhost = buildLedger([orphan, ghost, expiry(),
    close({ msg_id: 'x', seq: 5 }),
    close({ msg_id: 'y', seq: 5, close_reason: 'cancelled' })],
    { now: NOW });
  assert.equal(lateGhost.observedOnly.length, 1);
  assert.deepEqual(lateGhost.pendingResolvers, []);
});
