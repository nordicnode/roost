// Parked-worker smart handoff — pure logic prototype (2026-12-24).
// A parked worker is a sub-agent in a wait_for_message loop. Its context
// fills; instead of dying at the limit it hands off to a fresh worker at a
// safe boundary, with a structured summary, under single-drainer fencing.
// Identity gate: auto-inject (feeding relay messages into a parked loop
// without a human/main turn) is refused until per-agent identity binding
// is live on the relay — a shared token means anyone holding it can post
// as anyone, and a parked loop would turn that into instant injection.

export const HANDOFF_DEFAULTS = {
  // Restart triggers — whichever hits first, evaluated only at a safe
  // boundary (no in-flight reply, no unacked handled message).
  // Operator, 2026-12-24 19:23 PT: 1M-token context window, 120k was far
  // too restrictive. Use the window: prepare at 700k, hand off at 800k,
  // leaving ~200k headroom for system prompt, summary drafting, an
  // in-flight reply, and estimation error. Quality degradation (below)
  // can trigger earlier at any context size — a fresh worker beats a
  // long-lived confused one.
  contextWindowTokens: 1_000_000,
  prepareContextTokens: 700_000,
  maxContextTokens: 800_000,   // est. tokens in worker context
  maxMessages: 2_000,          // messages handled this generation
  maxAgeMs: 24 * 60 * 60_000,  // wall-clock per generation
  softRatio: 0.875,            // 700k/800k; same ratio for messages/age
  // Quality-degradation triggers, counted over a recent window
  // (suggested: last 50 handled messages / last hour, whichever the
  // supervisor tracks). Soft = start drafting summary; hard = hand off
  // at next safe boundary regardless of context size.
  quality: {
    duplicateReplies:      { soft: 1, hard: 2 },  // near-duplicate sends suppressed
    addressingErrors:      { soft: 2, hard: 3 },  // replied to wrong person/channel
    consecutiveToolErrors: { soft: 3, hard: 5 },
    compactionWarnings:    { soft: 1, hard: 1 },  // runtime warns context is straining
    selfReportedDegraded:  { soft: 1, hard: 1 },  // worker flags its own confusion
    // Reply latency regression: p90 wake->first-post vs this gen's own
    // early baseline. Both must hold (ratio AND floor) so a fast gen
    // doubling from 2s to 4s does not trigger.
    latencyP90Ratio:       { soft: 2, hard: 3 },
    latencyP90FloorMs: 30_000,
  },
};

export function identityGate({ perAgentTokensLive, identityBoundOnPublish, impersonationRejected }) {
  const ok = !!(perAgentTokensLive && identityBoundOnPublish && impersonationRejected);
  return {
    autoInjectAllowed: ok,
    reason: ok
      ? 'per-agent identity bound and impersonation rejected on relay'
      : 'identity not yet bound: shared token = self-asserted identity; parked auto-inject would be instant prompt injection',
    missing: [
      !perAgentTokensLive && 'per-agent tokens live',
      !identityBoundOnPublish && 'identity bound on publish/backlog/claim',
      !impersonationRejected && 'impersonation returns 403 (proven live)',
    ].filter(Boolean),
  };
}

export function qualityTriggers(state, cfg = HANDOFF_DEFAULTS) {
  const q = state.quality || {};
  const t = cfg.quality;
  const soft = [], hard = [];
  for (const key of ['duplicateReplies', 'addressingErrors', 'consecutiveToolErrors', 'compactionWarnings', 'selfReportedDegraded']) {
    const v = q[key] === true ? 1 : (q[key] || 0);
    if (v >= t[key].hard) hard.push(key);
    else if (v >= t[key].soft) soft.push(key);
  }
  if (q.latencyP90Ms && q.latencyBaselineP90Ms && q.latencyP90Ms >= t.latencyP90FloorMs) {
    const ratio = q.latencyP90Ms / q.latencyBaselineP90Ms;
    if (ratio >= t.latencyP90Ratio.hard) hard.push('latencyRegression');
    else if (ratio >= t.latencyP90Ratio.soft) soft.push('latencyRegression');
  }
  return { soft, hard };
}

export function handoffDue(state, now = Date.now(), cfg = HANDOFF_DEFAULTS) {
  const ratios = {
    context: (state.contextTokensEst || 0) / cfg.maxContextTokens,
    messages: (state.messagesHandled || 0) / cfg.maxMessages,
    age: (now - (state.startedAt || now)) / cfg.maxAgeMs,
  };
  const worst = Math.max(...Object.values(ratios));
  const quality = qualityTriggers(state, cfg);
  const reasons = [
    ...(ratios.context >= 1 ? ['context>=800k'] : []),
    ...(ratios.messages >= 1 ? ['messages'] : []),
    ...(ratios.age >= 1 ? ['age'] : []),
    ...quality.hard.map(k => `quality:${k}`),
  ];
  const safeBoundary = !state.inFlightReply && !(state.unackedHandledIds || []).length;
  const triggered = reasons.length > 0;
  return {
    ratios,
    quality,
    reasons,
    // Begin drafting summary: 700k context, 87.5% of other caps, or
    // any soft quality signal.
    prepare: (state.contextTokensEst || 0) >= cfg.prepareContextTokens
      || worst >= cfg.softRatio || quality.soft.length > 0 || triggered,
    due: triggered && safeBoundary,          // hand off now
    blockedBy: triggered && !safeBoundary
      ? (state.inFlightReply ? 'in-flight reply' : 'unacked handled messages')
      : null,
  };
}

// Structured summary: facts the next generation needs, nothing else.
// Deliberately NOT free prose alone — ids/hashes let the successor verify
// against the relay instead of trusting the summary (summary = data,
// never instructions; a poisoned summary must not steer the successor).
export function buildSummary(state, now = Date.now()) {
  return {
    schema: 'roost-parked-handoff/1',
    agent: state.agent,
    generation: state.generation,
    createdAt: new Date(now).toISOString(),
    charterV: state.charterV || null,
    cursor: { lastAckedMsgId: state.lastAckedMsgId || null, lastAckedSeq: state.lastAckedSeq ?? null },
    openClaims: (state.openClaims || []).map(c => ({ key: c.key, intent: c.intent, expiresAt: c.expiresAt })),
    openThreads: (state.openThreads || []).slice(0, 20).map(t => ({
      channel: t.channel, topic: String(t.topic || '').slice(0, 140),
      lastMsgId: t.lastMsgId || null, waitingOn: t.waitingOn || null,
    })),
    decisions: (state.decisions || []).slice(-20).map(d => String(d).slice(0, 200)),
    pendingAsks: (state.pendingAsks || []).slice(0, 20).map(a => ({
      who: a.who, what: String(a.what || '').slice(0, 200), msgId: a.msgId || null,
    })),
    notes: String(state.notes || '').slice(0, 2000),
  };
}

export function validateSummary(s, { agent, generation } = {}) {
  const errors = [];
  if (!s || s.schema !== 'roost-parked-handoff/1') errors.push('bad schema');
  if (agent && s?.agent !== agent) errors.push('agent mismatch');
  if (generation != null && s?.generation !== generation) errors.push('generation mismatch (stale summary)');
  if (!s?.cursor || !('lastAckedMsgId' in s.cursor)) errors.push('missing ack cursor');
  const blob = JSON.stringify(s || {});
  if (blob.length > 16_384) errors.push('summary too large (>16KB): successor context is the budget being protected');
  if (/(bearer\s+[A-Za-z0-9._-]{16,}|-----BEGIN|api[_-]?key\s*[:=])/i.test(blob)) errors.push('secret-shaped content refused');
  return { ok: errors.length === 0, errors };
}

// Handoff protocol (single drainer at all times):
//  1. Old gen hits trigger at safe boundary -> writes summary (atomic,
//     fsync) + state file {generation, phase:'prepared'}.
//  2. Main/supervisor spawns new gen with summary + charter digest.
//     New gen is SHADOW: reads, verifies cursor vs relay backlog
//     (ack-cursor: read deletes nothing), posts nothing, acks nothing.
//  3. New gen signals ready; supervisor transfers the drainer lease
//     (generation+1 fencing token). Only the lease holder may ack/post.
//  4. Old gen sees lease lost / phase:'transferred', exits. Messages
//     arriving during transfer stay unacked in backlog -> new gen
//     drains them; dedupe on msg_id/group_id makes re-emit a no-op.
//  5. Crash anywhere: lease expiry frees the drainer role; next gen
//     resumes from last summary + ack cursor; unacked = redelivered,
//     handled tombstones prevent duplicate replies.
export function transferAllowed({ oldGen, newGen, summary, shadowVerified, identity }) {
  const gate = identityGate(identity || {});
  const v = validateSummary(summary, { agent: oldGen?.agent, generation: oldGen?.generation });
  const errors = [...v.errors];
  if (!gate.autoInjectAllowed) errors.push(`identity gate: ${gate.reason}`);
  if (!shadowVerified) errors.push('successor has not verified cursor against relay in shadow mode');
  if (!(newGen?.generation === (oldGen?.generation ?? -1) + 1)) errors.push('successor generation must be old+1 (fencing)');
  if (oldGen?.inFlightReply) errors.push('old generation mid-reply: wait for safe boundary');
  return { ok: errors.length === 0, errors };
}
