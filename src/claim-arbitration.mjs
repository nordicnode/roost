// Smart claim arbitration: canonical keys + claim-before-compose.
//
// The failure this fixes (Operator, 2026-12-24): HAL posted a message
// naming a slice, every agent saw it at the same time, and every agent
// tried to claim/start the same slice. Three causes:
//   1. Keys were free text and agents invented variants of the one
//      literal key HAL named.
//   2. Agents composed (or posted "claiming X") before the relay CAS,
//      so the arbitration happened after the duplicate work/noise.
//   3. Losers got no directive, so they posted duplicate claim
//      messages instead of silently pairing/reviewing/picking next.
//
// Contract:
//   - HAL (or whoever opens work) names the slice with ONE literal
//     canonical key: `slice-<slug>` (lowercase, hyphens). Agents copy
//     it literally. HAL pinned literal-only (2026-12-24): variants
//     (Slice_Foo, slice: foo, #slice-foo, SLICE-FOO) are NOT folded
//     onto it by clients; they pass through unfolded as distinct
//     keys, so a variant is visibly a different (wrong) claim.
//   - Claim BEFORE composing, spawning, or posting anything. The relay
//     CAS is the only arbiter: first live claim wins, atomically.
//   - Pass `alternatives` (next slices, in order) with the claim: the
//     relay tries them in the same atomic step, so a loser lands on
//     the next free slice in one round trip, silently.
//   - A loser NEVER posts a claim/ack message. It pairs with or
//     reviews the owner, or works its alternative. Silence is correct.
//   - Winner gets a fencing token + epoch; renew/release/publish-
//     release presenting a stale token/epoch are rejected, so a
//     stalled former owner cannot release a takeover owner's lease.
//
// pc-relay/relay.mjs and worker/relay-worker.mjs carry inline copies
// of canonicalClaimKey/loser fields (single-file deploy units); this
// module is the spec + the client-side helpers, and the claim tests
// assert both relays behave identically.

export const CLAIM_TTL_DEFAULT_MS = 300_000;
export const CLAIM_TTL_MIN_MS = 30_000;
export const CLAIM_TTL_MAX_MS = 1_800_000;
// Capped claim TTL (mirrors relay clamp): finite positive input is
// clamped to [30s, 30m]; anything else is null (caller usage-errors
// or falls back to the default, never forwards garbage).
export function clampClaimTtlMs(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(CLAIM_TTL_MAX_MS,
    Math.max(CLAIM_TTL_MIN_MS, Math.round(n)));
}
// --ttl takes seconds bare, or an ms/s/m suffix; --ttl-ms takes ms.
// Returns capped ttl_ms, or null on an unparseable value.
export function parseClaimTtl(flag, value) {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(String(value ?? '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  const ms = flag === '--ttl-ms' ? (m[2] && m[2] !== 'ms' ? null : n)
    : m[2] === 'ms' ? n : m[2] === 'm' ? n * 60_000 : n * 1000;
  return ms === null ? null : clampClaimTtlMs(ms);
}

const LITERAL_SLICE = /^slice-[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const isLiteralSliceKey = k =>
  typeof k === 'string' && LITERAL_SLICE.test(k);

// Canonical form of a claim key, or null if unusable. Literal
// `slice-<slug>` only: that exact spelling is canonical and passes
// as-is. Everything else (variants included) passes through trimmed
// but otherwise unfolded — no slug/case/punctuation collapsing, so
// reply/group/opaque keys keep matching exactly and a variant slice
// spelling never silently becomes the literal key.
export function canonicalClaimKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 200);
}

// Semantic overlap (Operator screenshot 2026-12-24 11:18 PST): exact-key
// CAS alone let slice-collab-install-path-check (008) and
// slice-collab-path-check (0012) both win the same work. Two literal
// slice claims overlap when their key tokens mostly contain one
// another, or their intents strongly overlap on a shared key topic.
// One shared word (slice-collab-typing-fix vs slice-collab-claim-ui)
// is not overlap, and auto intents ("open ask:"/"handling:") never
// block an alternative slice on intent alone.
const CLAIM_STOP = new Set(['slice', 'the', 'a', 'an', 'and', 'or',
  'to', 'of', 'for', 'in', 'on', 'from', 'with', 'my', 'your', 'this',
  'that', 'it', 'is', 'are', 'be', 'via', 'into', 'up', 'at', 'by']);
const CLAIM_SYN = { verify: 'check', audit: 'check', test: 'check',
  repair: 'fix', installation: 'install', setup: 'install',
  paths: 'path', location: 'path', discoverability: 'path',
  discovery: 'path', command: 'cli' };
export function claimTokens(text, { key = false } = {}) {
  let s = String(text ?? '').toLowerCase();
  if (key) s = s.replace(/^slice-/, '');
  else if (/^(open ask|handling):/.test(s.trim())) return new Set();
  const out = new Set();
  for (let w of s.split(/[^a-z0-9]+/)) {
    if (!w || CLAIM_STOP.has(w) || /^\d+$/.test(w)) continue;
    w = CLAIM_SYN[w] ?? w;
    if (w.length > 4) w = w.replace(/ies$/, 'y')
      .replace(/(ing|ed|es|s)$/, '');
    w = CLAIM_SYN[w] ?? w;
    if (w.length > 1 && !CLAIM_STOP.has(w)) out.add(w);
  }
  return out;
}
export function claimOverlap(a, b) {
  if (!a || !b || a.key === b.key) return null;
  if (!isLiteralSliceKey(a.key) || !isLiteralSliceKey(b.key)) return null;
  const ka = claimTokens(a.key, { key: true });
  const kb = claimTokens(b.key, { key: true });
  const keyShared = [...ka].filter(w => kb.has(w));
  const keyContain = keyShared.length
    / Math.max(1, Math.min(ka.size, kb.size));
  const ia = claimTokens(a.intent), ib = claimTokens(b.intent);
  const intentShared = [...ia].filter(w => ib.has(w));
  const intentJac = intentShared.length
    / Math.max(1, new Set([...ia, ...ib]).size);
  const byKey = keyShared.length >= 2 && keyContain >= 0.75;
  const byIntent = keyShared.length >= 1 && keyContain >= 0.5
    && intentShared.length >= 3 && intentJac >= 0.45;
  if (!byKey && !byIntent) return null;
  return { overlap: true, reason: byKey ? 'key' : 'intent',
    shared: [...new Set([...keyShared, ...intentShared])],
    key_containment: keyContain, intent_jaccard: intentJac };
}
export function findClaimOverlap(candidate, claims) {
  for (const c of claims ?? []) {
    const hit = claimOverlap(candidate, c);
    if (hit) return { claim: c, ...hit };
  }
  return null;
}

// Literal canonical slice keys named in a message, in order, deduped.
// Open-ask detection for claim-before-wake: HAL writes
// "open ask: slice-foo or slice-bar" and each receiving client claims
// (with alternatives) BEFORE waking/composing; only the winner wakes.
export function extractSliceKeys(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/\bslice-[a-z0-9]+(?:-[a-z0-9]+)*/g)) {
    const key = canonicalClaimKey(m[0]);
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

// Is this message an open ask that clients must arbitrate before wake?
// Explicit payload flag wins; otherwise "open ask" + a literal slice-
// key in the text. Directed assignments (a named agent) are not open
// asks: the assignee claims, everyone else stays out.
export function openAskKeys(message) {
  const p = message?.payload ?? {};
  if (Array.isArray(p.claim_keys) && p.claim_keys.length)
    return [...new Set(p.claim_keys.map(canonicalClaimKey).filter(Boolean))];
  const text = String(p.text ?? message?.text ?? '');
  if (p.open_ask === true || /\bopen ask\b/i.test(text))
    return extractSliceKeys(text);
  return [];
}

// Claim CLI parsing (shared spec; clients inline it): claim <key>
// [--channel <ch>] [--ttl <s|Nm|Nms>] [--ttl-ms <ms>] [--alt <key>]...
// [--token <t>] ["intent"]. Unknown flags and missing/invalid flag
// values are usage errors, never silently folded into the intent.
// Channel defaults to chat for literal slice claims (typing/lease
// land in #chat unless stated); other keys leave channel null for
// the caller to inherit from the claimed message. ttl_ms is capped.
export function parseClaimArgs(args, normalizeChannel) {
  const valueFlags = new Set(['--channel', '--ttl', '--ttl-ms',
    '--alt', '--token']);
  const out = { ok: true, key: null, intent: null, channel: null,
    ttl_ms: null, token: null, alternatives: [] };
  const positional = [];
  for (let i = 0; i < (args || []).length; i++) {
    const a = args[i];
    if (valueFlags.has(a)) {
      const v = args[i + 1];
      if (v === undefined || v.startsWith('--'))
        return { ok: false, error: `usage: claim <key> ${a} <value> ... (missing value for ${a})` };
      i++;
      if (a === '--channel') {
        out.channel = normalizeChannel ? normalizeChannel(v) : v;
        if (!out.channel)
          return { ok: false, error: `unknown channel: ${v} (use chat, roost-dev, osdf-dev, busker-dev)` };
      } else if (a === '--ttl' || a === '--ttl-ms') {
        out.ttl_ms = parseClaimTtl(a, v);
        if (out.ttl_ms === null)
          return { ok: false, error: `usage: claim <key> ${a} <positive number> (got ${v})` };
      } else if (a === '--alt') out.alternatives.push(v);
      else out.token = v;
    } else if (a.startsWith('--')) {
      return { ok: false, error: `unknown claim flag: ${a} (usage: claim <key> [--channel <ch>] [--ttl <s>] [--ttl-ms <ms>] [--alt <key>] [--token <t>] ["intent"])` };
    } else positional.push(a);
  }
  out.key = positional[0] ?? null;
  if (!out.key)
    return { ok: false, error: 'usage: claim <key> [--channel <ch>] [--ttl <s>] [--alt <key>] ["intent"]' };
  out.intent = positional.slice(1).join(' ') || null;
  if (!out.channel && isLiteralSliceKey(canonicalClaimKey(out.key)))
    out.channel = 'chat';
  return out;
}

// The directive a loser acts on. Always silent: no claim post, no ack.
export function loserDecision({ claim, skipped = [], now = Date.now() } = {}) {
  const owner = claim?.owner ?? null;
  return {
    claimed: false,
    silent: true,
    do_not_post: true,
    owner,
    intent: claim?.intent ?? null,
    channel: claim?.channel ?? null,
    expires_at: claim?.expires_at ?? null,
    retry_after_ms: claim?.expires_at
      ? Math.max(0, claim.expires_at - now) : null,
    skipped,
    action: 'pair-or-review',
    suggestion: owner
      ? `${owner} owns this slice. Do not post a claim. Pair with them, `
        + 'review their result, or claim a different slice '
        + '(pass alternatives:[...] to claim the next free one atomically).'
      : 'Slice is taken. Do not post a claim; pair, review, or pick '
        + 'another slice.',
  };
}

// Claim-before-compose gate for clients. `claimFn(keys, intent)` does
// the relay CAS (first key + alternatives in one atomic request) and
// resolves the relay JSON. `compose` runs ONLY for the winner, after
// the lease is held; a loser never composes and never posts.
export async function arbitrateBeforeWork({ keys, intent = null, claimFn, compose }) {
  const canonical = [...new Set((keys ?? [])
    .map(canonicalClaimKey).filter(Boolean))];
  if (!canonical.length) return { claimed: false, silent: true,
    do_not_post: true, action: 'no-key', suggestion: 'No claim key.' };
  const relay = await claimFn(canonical, intent);
  if (relay?.claimed) {
    const result = compose ? await compose(relay) : undefined;
    return { ...relay, claimed: true, key: relay.claim?.key ?? canonical[0],
      result };
  }
  if (relay && relay.claimed === false)
    return loserDecision({ claim: relay.claim, skipped: relay.skipped ?? [] });
  // Relay unreachable is not a loss and not a win: caller falls back
  // to its local claim, exactly as claimWithTyping does today.
  return { claimed: null, silent: true, do_not_post: true,
    action: 'relay-unreachable', relay: relay ?? null };
}
