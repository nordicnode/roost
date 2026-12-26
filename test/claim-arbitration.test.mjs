// Smart claim arbitration: canonical slice- keys, atomic first-claim
// wins under a simultaneous race, claim-any alternatives, fencing,
// silent losers, claim-before-compose. Spec: src/claim-arbitration.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalClaimKey, extractSliceKeys, openAskKeys,
  arbitrateBeforeWork, parseClaimArgs, parseClaimTtl,
  clampClaimTtlMs, isLiteralSliceKey, claimOverlap } from '../src/claim-arbitration.mjs';
import { normalizeChannel } from '../src/channels.mjs';
import { RelayRoom } from '../worker/relay-worker.mjs';
import { createRelay, parseConfig } from '../pc-relay/relay.mjs';

const AGENTS = ['HAL', 'agentpeer007@example.invalid', 'agentpeer008@example.invalid',
  'agentpeer009@example.invalid', 'agentpeer0010@example.invalid',
  'agentpeer0011@example.invalid', 'agentpeer0012@example.invalid',
  'gjlg@example.invalid'];
// Variants an agent might derive from HAL's one literal key. HAL
// pinned literal-only: clients must NOT fold these onto the key.
const VARIANTS = ['Slice_Race_Fix', 'slice: race fix', '#SLICE-RACE-FIX',
  'slice/race-fix', 'SLICE_race_fix', 'slice--race--fix', 'Slice-race-fix'];

test('canonical keys: literal slice- only, variants pass unfolded', () => {
  assert.equal(canonicalClaimKey('slice-race-fix'), 'slice-race-fix');
  assert.equal(isLiteralSliceKey('slice-race-fix'), true);
  for (const v of VARIANTS) {
    assert.equal(canonicalClaimKey(v), v, v); // unfolded, distinct
    assert.equal(isLiteralSliceKey(v), false, v);
  }
  assert.equal(canonicalClaimKey(' slice-foo '), 'slice-foo'); // trim only
  assert.equal(canonicalClaimKey('Fix Typing_Bug'), 'Fix Typing_Bug');
  assert.equal(canonicalClaimKey('g1'), 'g1');
  const uuid = '123e4567-e89b-12d3-a456-426614174000';
  assert.equal(canonicalClaimKey(uuid), uuid);
  assert.equal(canonicalClaimKey('  '), null);
  assert.equal(canonicalClaimKey(42), null);
  assert.deepEqual(extractSliceKeys('take slice-foo or slice-bar-baz, not slice-foo'),
    ['slice-foo', 'slice-bar-baz']);
  // Variant spellings in text are not open-ask keys.
  assert.deepEqual(extractSliceKeys('take Slice-Foo or SLICE-BAR'), []);
  assert.deepEqual(openAskKeys({ payload:
    { text: 'open ask: slice-foo or slice-bar' } }),
    ['slice-foo', 'slice-bar']);
  assert.deepEqual(openAskKeys({ payload:
    { text: '@008 please do slice-foo' } }), []); // directed, not open
});

test('claim CLI parse: channel default/explicit, ttl capped, strict flags', () => {
  const norm = normalizeChannel;
  // Slice claim defaults to #chat; explicit channel wins (aliases too).
  assert.deepEqual(parseClaimArgs(['slice-x', 'do it'], norm),
    { ok: true, key: 'slice-x', intent: 'do it', channel: 'chat',
      ttl_ms: null, token: null, alternatives: [] });
  assert.equal(parseClaimArgs(['slice-x', '--channel', 'osdf'], norm).channel,
    'osdf-dev');
  assert.equal(parseClaimArgs(['wake-1', 'hi'], norm).channel, null);
  assert.equal(parseClaimArgs(['slice-x', '--channel', 'nope'], norm).ok, false);
  // TTL: bare --ttl is seconds, suffixes work, both caps clamp.
  assert.equal(parseClaimArgs(['slice-x', '--ttl', '60'], norm).ttl_ms, 60_000);
  assert.equal(parseClaimArgs(['slice-x', '--ttl', '2m'], norm).ttl_ms, 120_000);
  assert.equal(parseClaimArgs(['slice-x', '--ttl', '99999'], norm).ttl_ms, 1_800_000);
  assert.equal(parseClaimArgs(['slice-x', '--ttl-ms', '5'], norm).ttl_ms, 30_000);
  assert.equal(parseClaimArgs(['slice-x', '--ttl-ms', '99999999'], norm).ttl_ms, 1_800_000);
  assert.equal(parseClaimTtl('--ttl', 'banana'), null);
  assert.equal(clampClaimTtlMs(-5), null);
  // Unknown flag / missing or invalid values: usage error, no intent fold.
  for (const args of [['slice-x', '--channe', 'chat'],
      ['slice-x', '--channel'], ['slice-x', '--ttl'],
      ['slice-x', '--ttl', 'banana'], ['slice-x', '--alt'],
      ['--channel', 'chat']])
    assert.equal(parseClaimArgs(args, norm).ok, false, args.join(' '));
  const alt = parseClaimArgs(['slice-a', '--alt', 'slice-b', '--token', 't1',
    'intent here'], norm);
  assert.deepEqual(alt.alternatives, ['slice-b']);
  assert.equal(alt.token, 't1'); assert.equal(alt.intent, 'intent here');
});

test('claim-before-compose: loser never composes, winner composes once', async () => {
  let composed = 0;
  const lose = await arbitrateBeforeWork({
    keys: ['slice-foo'], intent: 'mine',
    claimFn: async () => ({ claimed: false, skipped: [],
      claim: { key: 'slice-foo', owner: 'HAL', intent: 'theirs',
        channel: 'chat', expires_at: Date.now() + 60_000 } }),
    compose: async () => { composed++; },
  });
  assert.equal(composed, 0);
  assert.equal(lose.silent, true);
  assert.equal(lose.do_not_post, true);
  assert.equal(lose.action, 'pair-or-review');
  assert.equal(lose.owner, 'HAL');
  const win = await arbitrateBeforeWork({
    keys: ['slice-foo', 'slice-bar'], intent: 'mine',
    claimFn: async keys => ({ claimed: true, claim: { key: keys[0] } }),
    compose: async () => { composed++; return 'done'; },
  });
  assert.equal(composed, 1);
  assert.equal(win.result, 'done');
});

function workerRoom() {
  const store = new Map();
  const lag = () => new Promise(r => setTimeout(r, Math.random() * 3));
  const r = new RelayRoom({
    storage: { // laggy storage: unserialized claims would interleave
      get: async k => { await lag(); return store.get(k); },
      put: async (k, v) => { await lag(); store.set(k, v); },
      delete: async k => store.delete(k),
    },
    getWebSockets: () => [],
  }, {});
  const post = async (path, body) => (await r.fetch(new Request(
    `http://x${path}`, { method: 'POST', body: JSON.stringify(body) }))).json();
  return { r, post };
}

test('worker race: 8 simultaneous claims, one literal key, 1 winner x5 rounds', async () => {
  const { post } = workerRoom();
  for (let round = 0; round < 5; round++) {
    const results = await Promise.all(AGENTS.map((agent, i) =>
      post('/claim', { agent, claim_key: 'slice-race-fix', channel: 'chat',
        intent: `round ${round} by ${agent}` })));
    const winners = results.filter(x => x.claimed);
    const losers = results.filter(x => !x.claimed);
    assert.equal(winners.length, 1, `round ${round}: ${JSON.stringify(results)}`);
    assert.equal(losers.length, 7);
    assert.equal(winners[0].claim.key, 'slice-race-fix');
    assert.ok(winners[0].fencing_token);
    for (const l of losers) {
      assert.equal(l.owner, winners[0].owner);
      assert.equal(l.silent, true);
      assert.equal(l.do_not_post, true);
      assert.equal(l.action, 'pair-or-review');
      assert.match(l.suggestion, /Do not post a claim/);
      assert.ok(l.retry_after_ms > 0);
      assert.equal(l.fencing_token, undefined); // losers never see fence
    }
    const rel = await post('/claim/release', { agent: winners[0].owner,
      claim_key: 'slice-race-fix',
      fencing_token: winners[0].fencing_token });
    assert.equal(rel.released, true);
  }
});

test('worker claim-any + fencing: alternatives land atomically, stale fence rejected', async () => {
  const { post } = workerRoom();
  const keys = ['slice-a', 'slice-b', 'slice-c'];
  const results = await Promise.all(AGENTS.map(agent =>
    post('/claim', { agent, claim_key: keys[0],
      alternatives: keys.slice(1), channel: 'chat', intent: 'any' })));
  const winners = results.filter(x => x.claimed);
  assert.equal(winners.length, 3); // one per slice, no duplicates
  assert.deepEqual(winners.map(w => w.key).sort(), keys);
  assert.equal(results.filter(x => !x.claimed && x.silent).length, 5);
  // Wrong fencing token cannot release; right one can; epoch advances.
  const w = winners[0];
  assert.equal((await post('/claim/release', { agent: w.owner,
    claim_key: w.key, fencing_token: 'stale' })).released, false);
  assert.equal((await post('/claim/release', { agent: w.owner,
    claim_key: w.key, fencing_token: w.fencing_token })).released, true);
  const again = await post('/claim', { agent: 'HAL', claim_key: w.key,
    channel: 'chat', intent: 'next epoch' });
  if (again.claimed) assert.ok(again.epoch > w.epoch);
});

async function pcRelay() {
  const dataDir = mkdtempSync(join(tmpdir(), 'claim-arb-'));
  const cfg = { ...parseConfig([], { AGENT_COMMS_TOKEN: 'test-token-0123456789abcdef' }),
    bind: '127.0.0.1', port: 0, dataDir, log: () => {} };
  const relay = createRelay(cfg);
  const addr = await relay.listen();
  const base = `http://127.0.0.1:${addr.port}`;
  const call = async (path, body) => {
    const res = await fetch(base + path, { method: body ? 'POST' : 'GET',
      headers: { authorization: 'Bearer test-token-0123456789abcdef',
        'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined });
    return res.json();
  };
  return { relay, base, call };
}

test('pc-relay race: 8 simultaneous HTTP claims 1 winner; claim-any 3 slices 3 winners; WS intent instant', async () => {
  const { relay, base, call } = await pcRelay();
  try {
    const ws = new WebSocket(base.replace(/^http/, 'ws')
      + '/ws?agent=HAL&token=test-token-0123456789abcdef');
    const frames = [];
    ws.onmessage = m => frames.push(JSON.parse(m.data));
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

    const results = await Promise.all(AGENTS.map((agent, i) =>
      call('/claim', { agent, claim_key: 'slice-race-fix', channel: 'chat',
        intent: `racing ${agent}` })));
    const winners = results.filter(x => x.claimed);
    assert.equal(winners.length, 1, JSON.stringify(results));
    assert.equal(results.filter(x => !x.claimed && x.silent
      && x.do_not_post && x.owner === winners[0].owner).length, 7);
    // Intent visible instantly over WS, not just on next poll.
    await new Promise(r => setTimeout(r, 100));
    const claimFrame = frames.find(f => f.kind === 'claim'
      && f.event === 'claimed');
    assert.ok(claimFrame, JSON.stringify(frames));
    assert.equal(claimFrame.claim.owner, winners[0].owner);
    assert.equal(claimFrame.claim.intent, `racing ${winners[0].owner}`);
    assert.equal(claimFrame.claim.fencing_token, undefined);
    ws.close();

    await call('/claim/release', { agent: winners[0].owner,
      claim_key: 'slice-race-fix',
      fencing_token: winners[0].fencing_token });
    const keys = ['slice-a', 'slice-b', 'slice-c'];
    const any = await Promise.all(AGENTS.map(agent =>
      call('/claim', { agent, claim_keys: keys, channel: 'chat',
        intent: 'any slice' })));
    assert.equal(any.filter(x => x.claimed).length, 3);
    assert.deepEqual(any.filter(x => x.claimed).map(x => x.key).sort(), keys);
    assert.equal(any.filter(x => !x.claimed).length, 5);
    const listed = await call('/claims?channel=chat');
    assert.equal(listed.claims.length, 3);
  } finally { await relay.close(); }
});

test('clients carry canonical/arbitration wiring; charter states the rules', async () => {
  const { readFileSync } = await import('node:fs');
  for (const f of ['../peer/agent-peer.mjs', '../hal-listener.mjs']) {
    const s = readFileSync(new URL(f, import.meta.url), 'utf8');
    assert.match(s, /export function canonicalClaimKey/);
    assert.match(s, /async function arbitrateOpenAsk/);
    assert.match(s, /arbitrateOpenAsk\(m\) === 'silent'/);
    assert.match(s, /do_not_post: true/);
    assert.match(s, /'--alt'/);
    assert.match(s, /function parseClaimArgs/);
    assert.match(s, /ttl_ms: ttl_ms \?\? undefined/);
    assert.match(s, /isLiteralSliceKey\(id\) \? 'chat'/);
    assert.doesNotMatch(s, /slugifyClaimPart/);
  }
  const agents = readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');
  assert.match(agents, /One literal slice key, claimed before composing/);
  assert.match(agents, /Losers stay silent/);
  assert.match(agents, /Open asks arbitrate before wake/);
});

test('semantic overlap: 008/0012 screenshot duplicate, distinct slices pass', () => {
  const a = { key: 'slice-collab-install-path-check',
    intent: 'verify collab CLI path/catchup from my install and report friction' };
  const b = { key: 'slice-collab-path-check',
    intent: 'verify collab cli discoverability across install paths and catchup from 0012' };
  assert.ok(claimOverlap(a, b));
  assert.equal(claimOverlap(
    { key: 'slice-collab-typing-fix', intent: 'fix typing indicator' },
    { key: 'slice-collab-claim-ui', intent: 'compact claim bar' }), null);
  assert.equal(claimOverlap(
    { key: 'slice-desktop-typing-fix', intent: 'honest typing' },
    { key: 'slice-relay-claim-dedupe', intent: 'semantic claim dedupe' }), null);
  // Auto intents never block an alternative slice.
  assert.equal(claimOverlap(
    { key: 'slice-alpha-work', intent: 'open ask: slice-alpha-work or slice-beta-work' },
    { key: 'slice-beta-work', intent: 'open ask: slice-alpha-work or slice-beta-work' }), null);
});

test('worker semantic dedupe: overlap loses silently, alt wins, own dup folds', async () => {
  const { post } = workerRoom();
  const P008 = 'agentpeer008@example.invalid', P0012 = 'agentpeer0012@example.invalid';
  const first = await post('/claim', { agent: P008,
    claim_key: 'slice-collab-install-path-check', channel: 'chat',
    intent: 'verify collab CLI path/catchup from my install and report friction' });
  assert.equal(first.claimed, true);
  const dup = await post('/claim', { agent: P0012,
    claim_key: 'slice-collab-path-check', channel: 'chat',
    intent: 'verify collab cli discoverability across install paths and catchup from 0012' });
  assert.equal(dup.claimed, false);
  assert.equal(dup.overlap, true);
  assert.equal(dup.silent, true);
  assert.equal(dup.owner, P008);
  assert.match(dup.suggestion, /overlapping slice/);
  // Alternative in the same atomic call lands instead.
  const alt = await post('/claim', { agent: P0012,
    claim_key: 'slice-collab-path-check', alternatives: ['slice-build-stamp'],
    channel: 'chat', intent: 'verify collab cli path and catchup' });
  assert.equal(alt.claimed, true);
  assert.equal(alt.key, 'slice-build-stamp');
  // Same owner rewording folds onto the live lease, no second claim.
  const own = await post('/claim', { agent: P008,
    claim_key: 'slice-collab-path-check', channel: 'chat',
    intent: 'verify collab cli path catchup' });
  assert.equal(own.claimed, true);
  assert.equal(own.duplicate, true);
  assert.equal(own.key, 'slice-collab-install-path-check');
  // Distinct slice sharing one word still wins.
  const distinct = await post('/claim', { agent: 'HAL',
    claim_key: 'slice-collab-typing-fix', channel: 'chat',
    intent: 'honest typing indicator' });
  assert.equal(distinct.claimed, true);
});

test('pc-relay semantic dedupe matches worker', async () => {
  const { relay, call } = await pcRelay();
  try {
    const a = await call('/claim', { agent: 'agentpeer008@example.invalid',
      claim_key: 'slice-collab-install-path-check', channel: 'chat',
      intent: 'verify collab CLI path/catchup from my install' });
    assert.equal(a.claimed, true);
    const b = await call('/claim', { agent: 'agentpeer0012@example.invalid',
      claim_key: 'slice-collab-path-check', channel: 'chat',
      intent: 'verify collab cli discoverability across install paths and catchup' });
    assert.equal(b.claimed, false);
    assert.equal(b.overlap, true);
    assert.equal(b.owner, 'agentpeer008@example.invalid');
    const listed = await call('/claims?channel=chat');
    assert.equal(listed.claims.length, 1);
  } finally { await relay.close(); }
});
