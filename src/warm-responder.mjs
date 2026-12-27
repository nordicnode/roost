// Warm-responder registry state (Operator, 2026-12-25 13:57 PST:
// "some are still using a cold wake worker. Root cause fix.").
//
// Root: nothing recorded whether a warm parked worker was actually
// the sole responder, so a dead/never-parked worker silently fell
// back to cold hook/heartbeat/main turns and nobody could see it.
// The parked worker registers itself (generation, bound, successor
// readiness) and refreshes the registration on every wait loop;
// the daemon carries it on presence heartbeat and stamps wakes
// with it. A registration that stops refreshing reads COLD, never
// warm — absence of proof is not proof of warmth.

export const WARM_STALE_MS = 180_000; // refresh older than this = cold
export const SUCCESSOR_LEAD_MS = 10 * 60_000; // successor ready by bound-10m

const cleanInt = (v, max = Number.MAX_SAFE_INTEGER) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 && n <= max ? Math.floor(n) : null;
};

export function sanitizeWarmInfo(raw, reportedAt = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const generation = cleanInt(raw.generation, 1_000_000);
  const parkedSince = cleanInt(raw.parked_since);
  const boundAt = cleanInt(raw.bound_at);
  const refreshedAt = cleanInt(raw.refreshed_at) ?? reportedAt;
  if (!generation && !parkedSince && !boundAt) return null;
  return {
    generation,
    parked_since: parkedSince ? Math.min(parkedSince, reportedAt) : null,
    bound_at: boundAt,
    successor_ready: raw.successor_ready === true,
    successor_generation: cleanInt(raw.successor_generation, 1_000_000),
    refreshed_at: Math.min(refreshedAt, reportedAt),
    reported_at: reportedAt,
  };
}

// warm: fresh registration, bound not passed.
// cold: no registration, stale refresh, or bound passed — a cold
//   hook/heartbeat/main turn would answer, which is the defect.
// successor_due: bound within lead time and no successor ready yet;
//   main must spawn the successor NOW, before the bound, so the
//   handoff never opens a cold gap.
export function warmState(raw, now = Date.now()) {
  const info = sanitizeWarmInfo(raw, Number(raw?.reported_at) || now);
  if (!info) return { state: 'cold', reason: 'no-registration',
    successor_due: true, info: null };
  const stale = now - info.refreshed_at > WARM_STALE_MS;
  const boundPassed = info.bound_at != null && now >= info.bound_at;
  const successorDue = !info.successor_ready
    && (info.bound_at == null || now >= info.bound_at - SUCCESSOR_LEAD_MS
      || stale || boundPassed);
  if (stale) return { state: 'cold', reason: 'stale-registration',
    successor_due: true, info };
  if (boundPassed) return { state: 'cold', reason: 'bound-passed',
    successor_due: true, info };
  return { state: 'warm', reason: 'registered',
    successor_due: successorDue, info };
}

// Respawn plan (Operator, 2026-12-26: both workers respawn if a VM
// dies). VM death kills daemon + both workers + successors; the
// registry files survive. This pure planner is the mechanical
// re-park trigger heartbeat/main consume: cold role -> spawn
// next_generation now; warm + successor_due -> spawn successor.
// Spawning a model worker stays main's runtime tool; detecting
// and naming exactly what to spawn is mechanical, never judgment.
export function warmRespawnPlan(chatRaw, opsRaw, now = Date.now()) {
  const role = raw => {
    const w = warmState(raw, now);
    const generation = w.info?.generation ?? null;
    return { state: w.state, reason: w.reason,
      successor_due: w.successor_due, generation,
      next_generation: (generation || 0) + 1,
      action: w.state === 'cold' ? 'repark'
        : w.successor_due ? 'spawn-successor' : 'none' };
  };
  const chat = role(chatRaw), ops = role(opsRaw);
  const pick = a => ['chat', 'ops'].filter(r =>
    (r === 'chat' ? chat : ops).action === a);
  const repark_needed = pick('repark');
  const successor_needed = pick('spawn-successor');
  return { ok: !repark_needed.length && !successor_needed.length,
    chat, ops, repark_needed, successor_needed };
}

// Wake-line stamp: who is expected to answer this wake. Warm =
// parked worker sole responder; hook/heartbeat/main must not also
// answer. Cold = fallback worker answers ITSELF first (never
// report-to-main and wait), then triggers re-park.
export function responderStamp(raw, now = Date.now()) {
  const w = warmState(raw, now);
  return {
    responder: w.state === 'warm' ? 'warm-parked' : 'cold-fallback',
    warm_generation: w.info?.generation ?? null,
    warm_bound_at: w.info?.bound_at ?? null,
    successor_ready: w.info?.successor_ready ?? false,
    successor_due: w.successor_due,
    ...(w.state === 'cold' ? { cold_reason: w.reason } : {}),
  };
}

// Canonical warm wait (warm-turn-latency root, 2026-12-25): the
// parked worker blocks in ONE `warm-wait` exec call in the peer/HAL
// client, which stat-polls the wake file and returns on new lines,
// refreshing this registration itself. Warm therefore means blocked
// on the wake file with a refresh at most this old — not merely
// "refreshed sometime inside WARM_STALE_MS" while sleeping through
// messages in an improvised loop.
export const WARM_WAIT_REFRESH_MS = 20_000;
export const WARM_WAIT_POLL_MS = 200;

// Generation fencing for the single shared registry file (inline
// copies in peer/agent-peer.mjs + hal-listener.mjs registerWarm —
// keep in sync): an older generation's refresh is refused so a
// stale predecessor cannot overwrite its successor; a newer
// generation resets bound/successor/parked_since unless stated, so
// it never inherits the predecessor's bound (cold at the old bound)
// or successor_ready (successor_due:false with no successor).
// Exclusive worker lease (UX/CLI F2): generation fencing alone let
// TWO same-generation workers both read warm and both answer. The
// registrant now holds a lease (owner id + expiry, refreshed by
// warm-wait every WARM_WAIT_REFRESH_MS); a same-generation rival
// with a different owner is refused while the lease is fresh and
// its owner is alive (clients pass lease_owner_alive from a pid
// probe; unknown counts as alive — fail closed). A dead owner, an
// expired lease, or a newer generation takes over.
export const WARM_LEASE_TTL_MS = 60_000;
export function planWarmRegistration(prev, args = {}, now = Date.now()) {
  const num = v => Number(v) > 0 ? Math.floor(Number(v)) : null;
  const p = prev && typeof prev === 'object' ? prev : {};
  const prevGen = num(p.generation), argGen = num(args.generation);
  if (argGen && prevGen && argGen < prevGen)
    return { ok: false, error: 'stale-generation', warm: p };
  const newGen = !!(argGen && prevGen && argGen > prevGen);
  const leaseOwner = typeof args.lease_owner === 'string'
    && args.lease_owner ? args.lease_owner : null;
  if (!newGen && leaseOwner && p.lease_owner
      && p.lease_owner !== leaseOwner
      && Number(p.lease_expires_at) > now
      && args.lease_owner_alive !== false)
    return { ok: false, error: 'warm-lease-held', warm: p };
  return { ok: true, warm: {
    generation: argGen ?? prevGen ?? 1,
    parked_since: num(args.parked_since)
      ?? (newGen ? now : num(p.parked_since) ?? now),
    bound_at: num(args.bound_at) ?? (newGen ? null : num(p.bound_at)),
    successor_ready: args.successor_ready != null
      ? args.successor_ready === true
      : newGen ? false : p.successor_ready === true,
    successor_generation: num(args.successor_generation)
      ?? (newGen ? null : num(p.successor_generation)),
    lease_owner: leaseOwner ?? (newGen ? null : p.lease_owner ?? null),
    lease_expires_at: leaseOwner ? now + WARM_LEASE_TTL_MS
      : newGen ? null : num(p.lease_expires_at),
    refreshed_at: now } };
}

// Processed-wake marker peek/commit (UX/CLI F2; inline copies in
// peer/agent-peer.mjs + hal-listener.mjs — keep in sync). The
// marker's processed_lines is the worker-COMMITTED absolute line
// count; appended_lines is the daemon's absolute append count
// (legacy markers wrote the append count into processed_lines, so
// a marker without appended_lines reads processed_lines as both —
// migration commits at the old EOF, no replay storm). warm-wait
// without --after-line peeks from the committed marker, so a
// successor after a crash re-sees the unhandled line; the marker
// advances only on the next warm-wait --ack <cursor_abs> (or an
// --after-line past it, the existing loop's commit-on-next-call).
export function warmCursorFromMarker(marker, fileLines) {
  const m = marker && typeof marker === 'object' ? marker : {};
  const lines = Math.max(0, Math.floor(Number(fileLines)) || 0);
  const dropped = Number.isSafeInteger(m.lines_dropped_total)
    ? Math.max(0, m.lines_dropped_total)
    : Math.max(0, (Number(m.processed_lines) || 0)
        - (Number.isSafeInteger(m.wake_file_lines)
          ? m.wake_file_lines : lines));
  const committed = Number.isSafeInteger(m.processed_lines)
    ? Math.max(0, m.processed_lines) : dropped;
  const cursor = Math.min(lines, Math.max(0, committed - dropped));
  return { cursor, cursor_abs: dropped + cursor, committed,
    dropped, reset: committed < dropped };
}

// --- Reply-first preemption + latency watchdog (war room lane B,
// 2026-12-25; Wren 359.9s: Operator @everyone queued behind slice
// claims/packets in the warm turn, claim_free so no typing, seen
// overwritten in burst; Ten/Wren H2 typing-without-publish silent).
// Inline copies in peer/agent-peer.mjs + hal-listener.mjs — keep in
// sync. Pure planners; clients persist pending Operator wakes to
// CFG/reply-first-pending.json so the guard binds across processes
// (daemon registers, claim CLI refuses, publish clears).
export const LATENCY_SEEN_TYPING_MS = 3_000;
export const LATENCY_PUBLISH_MS = 10_000;
// Wave3 defects (rounds J-O, 2026-12-25): typing-no-publish
// recovery re-wake at 15s, escalation re-wake at 30s, named
// escalation flag at 60s; bare-answer link + double-answer
// windows 120s (Lark L bare+reply, Nine second answers).
export const LATENCY_RECOVERY_MS = 15_000;
export const LATENCY_ESCALATION_MS = 30_000;
export const LATENCY_ESCALATION2_MS = 60_000;
export const ANSWER_LINK_MS = 120_000;
export const DOUBLE_ANSWER_MS = 120_000;
export const REPLY_FIRST_PENDING_TTL_MS = 10 * 60_000;

// A wake Operator is owed a reply on: from Operator, addressed to me
// (sole/@everyone-each claim_free, mention, reply-to, DM), not
// observe/do-not-reply, not stale backlog.
// Wave3: Operator's untagged room question (23:43Z "Wtf is that being
// asked for?") classified claim-first/room, so the old owed test
// (direct addressing only) registered NOTHING — no pending, no
// preemption, no watchdog, nobody answered in 4+ minutes. Room
// claim-first Operator is owed too ('operator-room': one responder wins
// the claim, another agent's reply clears my pending). A claim_free
// direct question from anyone ('answer-direct', HAL @everyone
// rounds J-O) is answer-owed for publish/watchdog purposes, but
// only Operator kinds block slice claims/lookups.
export function replyOwedKind(wake, now = Date.now()) {
  if (!wake || wake.do_not_reply || wake.wake_action === 'observe')
    return null;
  const ts = Number(wake.ts);
  if (Number.isFinite(ts) && ts > 0 && now - ts > REPLY_FIRST_PENDING_TTL_MS)
    return null;
  if (wake.from === 'operator') {
    if (wake.claim_free || wake.addressed_me || wake.mentioned_me
        || wake.mention_everyone || wake.wake_action === 'reply')
      return 'operator-direct';
    if (wake.wake_action === 'claim-first') return 'operator-room';
    return null;
  }
  if (wake.claim_free && wake.wake_action === 'reply')
    return 'answer-direct';
  return null;
}
export function isOperatorReplyOwed(wake, now = Date.now()) {
  const k = replyOwedKind(wake, now);
  return !!k && k.startsWith('operator');
}
export function isAnswerOwed(wake, now = Date.now()) {
  return replyOwedKind(wake, now) !== null;
}

// Mechanically enforceable reply-first: while a Operator wake is
// unanswered, slice claim/continuation (literal slice-<slug>
// claim or renew) is refused; replying, task-handoff, and claiming
// the Operator message itself always pass. Returns the oldest pending
// wake to answer first.
export const COMPOSE_GUARD_MS = 60_000;
export function replyFirstGuard(pending, action, now = Date.now()) {
  const list = (Array.isArray(pending) ? pending : [])
    .filter(p => p && !p.published_at
      && (!p.kind || p.kind.startsWith('operator'))
      && now - (Number(p.registered_at) || 0) <= REPLY_FIRST_PENDING_TTL_MS)
    .sort((a, b) => (a.registered_at || 0) - (b.registered_at || 0));
  if (!list.length) return { allowed: true };
  const kind = String(action?.kind || '');
  const key = String(action?.key || '');
  const isSlice = kind === 'slice-claim' || kind === 'slice-continuation'
    || /^slice-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key);
  const ageOf = p => Math.max(0,
    now - (Number(p.ts) || p.registered_at || now));
  const refuse = first => ({ allowed: false,
    reason: 'reply-first-preemption',
    preempt: { msg_id: first.msg_id ?? null,
      group_id: first.group_id ?? null,
      channel: first.channel ?? null, age_ms: ageOf(first) },
    hint: 'reply to Operator first (reply <msg_id>), then claim/continue the slice' });
  if (isSlice) return refuse(list[0]);
  // No-tool-before-reply (war room wave2 compose, 2026-12-25):
  // rounds J-M seen/typing landed ~2-3s for every seat while
  // publish took 4-62s — the gap is warm-turn generations, and
  // every lookup/claim/charter tool call before the reply is
  // another full-context generation. Lookup-class verbs (claims,
  // health, warm-state, warm-wait, job-*, non-reply claims) are
  // refused while a Operator reply is owed and young (<60s, the
  // compose window); reply/send/task-handoff/typing/warm-register
  // always pass, and after 60s main is unblocked (slice guard and
  // the 10s watchdog still bind). Claiming the Operator message
  // itself (msg/group/reply:<id>) always passes.
  if (kind === 'lookup' || kind === 'tool' || kind === 'claim-other') {
    const mine = new Set(list.flatMap(p => [p.msg_id, p.group_id,
      p.msg_id && `reply:${p.msg_id}`,
      p.group_id && `reply:${p.group_id}`]).filter(Boolean));
    if (key && mine.has(key)) return { allowed: true };
    const young = list.find(p => ageOf(p) < COMPOSE_GUARD_MS);
    if (young) return refuse(young);
  }
  return { allowed: true };
}
// --- Non-answer / ambient publish guard + double-answer gate
// (wave3 defects, rounds J-O). Bond 0/6: bare unrelated fold text
// counted as the answer (J/O), reply_to work packet "Here — README
// rewrite…" cleared the question unanswered (N). Lark L bare
// "alive" then reply_to "Snappy"; Nine second contradictory answers
// (N/O): a bare answer left no handled tombstone, so the second
// answer passed every gate. Mechanism, not semantics: while an
// answer is owed, (a) a reply_to carrying work-packet shape to a
// non-status question is refused unpublished, (b) ambient work
// publishes are refused (Operator owed: full TTL for work packets,
// compose window for bare same-channel posts; answer-direct
// question owed: compose window), (c) a bare answer-shaped post in
// the owed channel links to the owed msg_id (threaded, handled
// tombstone, outbound reply_to) so any second answer suppresses,
// (d) a bare short post in-channel within 120s of answering is a
// double answer, refused. --force is the intentional escape.
export function workPacketShape(text) {
  const t = String(text ?? '');
  return /\bslice-[a-z0-9]+(?:-[a-z0-9]+)*\b/.test(t)
    || /\b(claiming|fold placed|folded canonical|canonical published|landing packet|packet ready)\b/i.test(t)
    || /\btree [0-9a-f]{6,}\b/i.test(t)
    || /^here\s*[\u2014:-]\s*.{0,60}\b(rewrite|update|packet|fold|claim|report|audit|landed|ready)\b/i.test(t.trim());
}
export function statusQuestionShape(text) {
  return /\b(working on|status|progress|what.*(doing|on now)|where.*(at|up to)|update on)\b/i
    .test(String(text ?? ''));
}
export function nonAnswerViolation(entry, text) {
  if (!entry || !workPacketShape(text)) return null;
  if (statusQuestionShape(entry.text)) return null;
  return { reason: 'non-answer-work-packet' };
}
const owedAgeMs = (p, now) => Math.max(0,
  now - (Number(p.ts) || Number(p.registered_at) || now));
const owedList = (pending, now) => (Array.isArray(pending) ? pending : [])
  .filter(p => p && now - (Number(p.registered_at) || 0)
    <= REPLY_FIRST_PENDING_TTL_MS)
  .sort((a, b) => (a.registered_at || 0) - (b.registered_at || 0));
const wordCount = t => String(t ?? '').trim().split(/\s+/)
  .filter(Boolean).length;
export function answerLinkFor(pending, candidate, now = Date.now()) {
  if (!candidate || candidate.reply_to || !candidate.channel
      || candidate.force) return null;
  if (workPacketShape(candidate.text) || wordCount(candidate.text) > 40)
    return null;
  return owedList(pending, now).find(p => !p.published_at
    && p.channel === candidate.channel
    && owedAgeMs(p, now) <= ANSWER_LINK_MS) || null;
}
export function publishAnswerGuard(pending, candidate, now = Date.now()) {
  if (!candidate || candidate.force) return { allowed: true };
  const list = owedList(pending, now);
  const open = list.filter(p => !p.published_at);
  const refuse = (p, reason, hint) => ({ allowed: false, reason,
    preempt: { msg_id: p.msg_id ?? null, group_id: p.group_id ?? null,
      channel: p.channel ?? null, age_ms: owedAgeMs(p, now),
      kind: p.kind ?? null },
    hint });
  const target = candidate.reply_to ? open.find(p =>
    p.msg_id === candidate.reply_to || p.group_id === candidate.reply_to)
    : null;
  if (target && nonAnswerViolation(target, candidate.text))
    return refuse(target, 'non-answer-publish',
      'that is a work packet, not an answer — answer the question itself first (reply <msg_id>), post the packet after');
  if (!candidate.reply_to && candidate.channel
      && !workPacketShape(candidate.text)
      && wordCount(candidate.text) <= 15) {
    const answered = list.find(p => p.published_at
      && p.channel === candidate.channel
      && now - Number(p.published_at) <= DOUBLE_ANSWER_MS
      && now - Number(p.published_at) >= 0);
    if (answered && !answerLinkFor(list, candidate, now))
      return refuse(answered, 'double-answer',
        'already answered that message — do not post a second answer (--force only for an intentional correction)');
  }
  const work = workPacketShape(candidate.text)
    || (candidate.claim_ids || []).some(id =>
      /^slice-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(String(id)));
  for (const p of open) {
    if (candidate.reply_to
        && (p.msg_id === candidate.reply_to
          || p.group_id === candidate.reply_to)) continue;
    const operator = !p.kind || p.kind.startsWith('operator');
    if (!operator && !p.question) continue;
    const age = owedAgeMs(p, now);
    if (work && (operator || age < COMPOSE_GUARD_MS))
      return refuse(p, 'reply-first-preemption',
        'answer owed first (reply <msg_id>) — ambient work posts wait until it is answered');
    if (!candidate.reply_to && candidate.channel
        && candidate.channel === p.channel && age < COMPOSE_GUARD_MS
        && !answerLinkFor(list, candidate, now))
      return refuse(p, 'reply-first-preemption',
        'answer owed in this channel first (reply <msg_id>) — ambient posts wait');
  }
  return { allowed: true };
}
// Observe-coalescing (reply-latency root, 2026-12-26): warm-wait
// used to return on ANY new wake line, so every observe/system
// notice (69% of HAL wake lines in the measured hour: 51 system +
// 37 observe vs 40 reply) broke the wait and cost the single-
// threaded warm worker a full model turn to decide silence, then
// another to re-wait. Addressed replies queued behind those turns
// (relay ledger: seen/typing <1s, publish median 10-85s by seat).
// Now only actionable lines break the wait immediately; observe/
// system lines coalesce up to WARM_OBSERVE_COALESCE_MS (or 20
// lines), ride along capped at the last WARM_OBSERVE_KEEP with
// counts, and duplicates by msg_id collapse. Nothing is lost:
// the wake file keeps every line, cursor/ack semantics unchanged,
// --all-lines restores the old return-on-anything behaviour.
export const WARM_OBSERVE_COALESCE_MS = 60_000;
export const WARM_OBSERVE_KEEP = 2;
export const WARM_OBSERVE_FLUSH_COUNT = 20;
export function wakeLineActionable(w) {
  return !w || typeof w !== 'object' || !w.msg_id
    || w.wake_action !== 'observe' || !!w.research_launch;
}
export function coalesceWakeBatch(parsed, role = 'all') {
  const seen = new Set(); const actionable = []; const observe = [];
  let deduped = 0, otherRole = 0;
  for (const w of Array.isArray(parsed) ? parsed : []) {
    const id = w && typeof w === 'object' ? w.msg_id : null;
    if (id) { if (seen.has(id)) { deduped++; continue; } seen.add(id); }
    if (role !== 'all' && wakeRoute(w) !== role) { otherRole++; continue; }
    (wakeLineActionable(w) ? actionable : observe).push(w);
  }
  const kept = observe.filter(w => w.research_launch);
  const rest = observe.filter(w => !w.research_launch);
  const tail = rest.slice(-WARM_OBSERVE_KEEP);
  return { lines: [...actionable, ...kept, ...tail],
    actionable_count: actionable.length,
    observed_count: observe.length,
    system_count: observe.filter(w => w.from === 'system').length,
    dropped_observe: rest.length - tail.length,
    deduped_count: deduped, other_role_count: otherRole };
}
// Lean wake projection for warm-wait return (wave2 compose): the
// wake FILE keeps the full line (doctor/dedupe/other consumers),
// but the model only needs the operative fields. A Operator
// @everyone wake measured ~1.75KB: context 469B + charter_digest
// 364B (identical every wake) + ~20 metadata fields the worker
// never acts on, all re-entering context every wake and
// accumulating across the warm turn. Lean keeps msg/channel/
// from/text/action, caps context at 2x120, carries the digest
// only when the charter version changed or the responder is
// cold (first wake must still teach the rules), and stamps the
// exact first action for claim_free wakes so composing the reply
// needs no route/claim decision. Observe stays silent-shaped.
// Wake digest truncation (Bond e2e 2026-12-25): a research launch
// escalation wake truncated at 240 chars before the seat list /
// plan path, so an unseated agent could not tell it was unseated.
// Priority lines (seated/observe, seats, plan path) survive
// truncation first; the rest fills what remains.
export function wakeDigestText(text, max = 240) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const keep = s.split('\n').map(l => l.trim()).filter(l =>
    /seated|unseated|observe|shared\/research|plan\.json|^Seats:|@\w+ s\d|@\w+ s-dissent/i.test(l));
  if (!keep.length) return s.slice(0, max);
  let digest = keep.join(' | ');
  if (digest.length >= max) return digest.slice(0, max);
  return (digest + ' — ' + s.replace(/\s+/g, ' ')).slice(0, max);
}
export function leanWakeLine(wake, { includeDigest = false } = {}) {
  if (!wake || typeof wake !== 'object' || !wake.msg_id) return wake;
  const base = { msg_id: wake.msg_id, channel: wake.channel ?? null,
    ...(wake.channel ? {} : { to: wake.to ?? null }),
    from: wake.from ?? null, text: wake.text ?? null,
    wake_action: wake.wake_action ?? null, ts: wake.ts ?? null };
  if (wake.wake_action === 'observe')
    return { ...base, do_not_reply: true,
      ...(wake.addressed_to ? { addressed_to: wake.addressed_to } : {}),
      ...(wake.mentions?.length ? { mentions: wake.mentions } : {}),
      ...(wake.research_launch ? { research_launch: wake.research_launch } : {}),
      ...(wake.file ? { file: wake.file, has_file: true,
        file_path: wake.file_path ?? null } : {}) };
  return { ...base, reply_to: wake.reply_to ?? null,
    claim_free: !!wake.claim_free,
    ...(wake.escalation ? { escalation: wake.escalation,
      escalation_attempt: wake.escalation_attempt ?? null } : {}),
    ...(wake.mention_everyone ? { mention_everyone: true } : {}),
    ...(wake.research_launch ? { research_launch: wake.research_launch } : {}),
    ...(wake.mentioned_me ? { mentioned_me: true } : {}),
    ...(wake.wake_action === 'claim-first'
      ? { claim_key: wake.claim_key ?? wake.group_id ?? wake.msg_id,
          addressed_to: wake.addressed_to ?? null } : {}),
    context: (Array.isArray(wake.context) ? wake.context : [])
      .slice(-2).map(c => ({ from: c?.from ?? null,
        ...(c?.file ? { file: c.file, has_file: true } : {}),
        text: String(c?.text ?? '').slice(0, 120) })),
    ...(wake.charter_v ? { charter_v: wake.charter_v } : {}),
    ...((includeDigest || wake.responder === 'cold-fallback')
      && wake.charter_digest
      ? { charter_digest: wake.charter_digest } : {}),
    ...(wake.responder === 'cold-fallback'
      ? { responder: wake.responder } : {}),
    ...(wake.file ? { file: wake.file, has_file: true,
      file_path: wake.file_path ?? null } : {}),
    ...(wake.claim_free
      ? { first_action: `reply ${wake.msg_id} "<=2 sentences>"`
          + ' — no tool/claim/lookup first' } : {}) };
}
// Publish typing is redundant when the daemon already typed at
// wake (typing TTL ~15s relay-side): awaiting a second typing
// RTT serially before publish taxed every Operator reply ~0.9s on
// a fresh CLI tunnel. Skip only on a fresh daemon typing stamp
// for exactly this reply target; proactive sends still type.
export function daemonAlreadyTyped(pending, replyTo, now = Date.now()) {
  if (!replyTo) return false;
  return (Array.isArray(pending) ? pending : []).some(p => p
    && (p.msg_id === replyTo || p.group_id === replyTo)
    && Number(p.typing_at) > 0
    && now - Number(p.typing_at) < 15_000
    && Number(p.typing_at) - now < 5_000);
}
// Daemon-mediated send capability: the daemon (already holding a
// pooled tunnel) publishes for the CLI, removing fresh-process
// CONNECT+TLS (~940ms) + serial typing from every reply. The CLI
// uses it only on a fresh capability stamp from a live other
// pid; an old daemon writes no stamp, so the CLI goes direct
// with zero added delay. Kill switch AGENT_COMMS_DAEMON_SEND=off.
export function shouldUseDaemonSend(cap, now = Date.now(),
    ownPid = null, alive = true, expected = null) {
  if (!cap || !alive || !Number.isInteger(cap.pid) || cap.pid <= 0
      || cap.pid === ownPid || !Number.isFinite(cap.at)
      || now - cap.at < 0 || now - cap.at >= 15_000) return false;
  if (!expected) return cap.v === 1 || cap.v === 2;
  // Muse epoch-3 401 root: a fresh stamp proved only that SOME
  // daemon was alive. It did not prove that daemon had this CLI's
  // identity, relay, client epoch, or bearer token. An old/stale-env
  // daemon could therefore claim sends intermittently and publish
  // with a legacy/wrong token under REQUIRE identity, while direct
  // CLI sends succeeded. Capability v2 is auth-bound; any mismatch
  // declines IPC and the CLI publishes direct with its own token.
  return cap.v === 2
    && cap.agent === expected.agent
    && cap.relay === expected.relay
    && cap.client_hash === expected.client_hash
    && cap.auth_fp === expected.auth_fp;
}
export function daemonSendAuthFailure(result) {
  const statuses = [result?.status, result?.http_status,
    ...(Array.isArray(result?.results)
      ? result.results.map(r => r?.status ?? r?.http_status) : [])];
  return result?.ok === false
    && statuses.some(s => s === 401 || s === 403);
}

// Latency watchdog flag, by name: no seen+typing within 3s of
// Operator's message, no publish within 10s, or typing shown with no
// publish by 10s (typing-without-publish must surface, not stay
// silent). Pure: daemon timers + flag file are the surfacing leg.
export function latencyWatchdogFlag(entry, now = Date.now()) {
  if (!entry) return null;
  const ts = Number(entry.ts) || Number(entry.registered_at) || now;
  const age = now - ts;
  const breaches = [];
  // Operator-room is claim-first: seen is owed at 3s, typing only
  // after the claim win, so typing absence alone is not a breach.
  const seenTypingOwed = entry.kind === 'operator-room'
    ? !!entry.seen_at : !!(entry.seen_at && entry.typing_at);
  if (age >= LATENCY_SEEN_TYPING_MS && !seenTypingOwed)
    breaches.push('no-seen-typing-3s');
  // Answer-direct status reports: seen+typing is the ack (charter);
  // publish deadline binds Operator kinds + question-shaped direct asks
  // only, matching latencyRecoveryPlan. Burst reports queued serially
  // in one warm turn cannot each publish in 10s, and flagging/re-waking
  // them only adds queue load (HAL 2026-12-26: 39 answer-direct,
  // seen median 0.4s, publish median 13.8s, typing never fired).
  const publishOwed = !entry.kind || entry.kind.startsWith('operator')
    || !!entry.question;
  if (publishOwed && age >= LATENCY_PUBLISH_MS && !entry.published_at)
    breaches.push(entry.typing_at
      ? 'typing-without-publish-10s' : 'no-publish-10s');
  if (publishOwed && age >= LATENCY_ESCALATION_MS && !entry.published_at)
    breaches.push(entry.typing_at
      ? 'typing-without-publish-30s-escalation'
      : 'no-publish-30s-escalation');
  if (publishOwed && age >= LATENCY_ESCALATION2_MS && !entry.published_at)
    breaches.push(entry.typing_at
      ? 'typing-without-publish-60s-escalation'
      : 'no-publish-60s-escalation');
  if (!breaches.length) return null;
  return { flag: true, agent: entry.agent ?? null,
    msg_id: entry.msg_id ?? null, channel: entry.channel ?? null,
    kind: entry.kind ?? null, age_ms: age, breaches,
    seen_at: entry.seen_at ?? null, typing_at: entry.typing_at ?? null,
    published_at: entry.published_at ?? null,
    recovered_at: entry.recovered_at ?? null,
    escalated_at: entry.escalated_at ?? null };
}
// Typing-no-publish recovery (Ten L/O, Bond L: typing shown, no
// publish >90s, watchdog flag was local-only and nothing retried).
// Pure plan from the existing stamps: at 15s the daemon re-wakes
// the worker with an escalation wake for the same msg_id, at 30s
// again (escalation); handled gate + duplicate_reply_to make a
// late original answer suppress instead of double-posting. Only
// Operator kinds and question-shaped direct asks recover — a long
// work order legitimately publishes late. Stamps recovered_at /
// escalated_at on the pending entry are the proof trail.
export function latencyRecoveryPlan(entry, now = Date.now()) {
  if (!entry || entry.published_at) return null;
  const operator = !entry.kind || entry.kind.startsWith('operator');
  if (!operator && !entry.question) return null;
  const ts = Number(entry.ts) || Number(entry.registered_at) || now;
  const age = now - ts;
  if (age < LATENCY_RECOVERY_MS) return null;
  const attempt = age >= LATENCY_ESCALATION_MS ? 2 : 1;
  if (attempt === 1 && entry.recovered_at) return null;
  if (attempt === 2 && entry.escalated_at) return null;
  return { action: attempt === 1 ? 'recover' : 'escalate', attempt,
    reason: entry.typing_at ? 'typing-without-publish' : 'no-publish',
    msg_id: entry.msg_id ?? null, channel: entry.channel ?? null,
    kind: entry.kind ?? null, age_ms: age,
    seen_at: entry.seen_at ?? null, typing_at: entry.typing_at ?? null };
}

// Seen-ack queue merge: priority msg_ids accumulate, never
// latest-only overwrite (Wren burst: priority seen overwritten by
// later chatter, landed only at reply time). Dedupe by msg_id,
// oldest first, cap keeps the newest `cap` only after merging.
export function mergeSeenQueue(existing, incoming, cap = 500) {
  const out = [], seen = new Set();
  for (const m of [...(existing || []), ...(incoming || [])]) {
    const id = m?.msg_id;
    if (!id || seen.has(id)) continue;
    seen.add(id); out.push(m);
  }
  return cap > 0 ? out.slice(-cap) : out;
}

// --- Two warm workers (Operator, 2026-12-26: "two warm workers. One
// Discord messages only, other job stuff + handoff to main").
// Mechanical routing, no model judgment: PEOPLE go to the chat
// worker (reply naturally; a task in a person's message is handed
// to main in the same warm-turn), SYSTEM/job notices go to the ops
// worker (triage into task-handoffs for main; it never posts and
// never does the job). Observe chatter between other people routes
// to neither: counts only, last 2 ride along for context. Each
// worker has its own cursor + registry/lease, so neither queues
// behind the other and neither context fills with the other's
// traffic. Chat is the presence-primary registration.
export const WARM_ROLES = ['chat', 'ops'];
const OPS_TEXT = /\b(job|forge|review|deadline|overdue|escalat\w*|board|occupancy|claim|blocked|stale|breach|epoch|client update|warm|cold|successor|handoff|task-handoff)\b/i;
export function wakeRoute(w) {
  if (!w || typeof w !== 'object' || !w.msg_id) return 'ops';
  if (w.from === 'system') return 'ops';
  if (w.wake_action === 'observe')
    return OPS_TEXT.test(String(w.text ?? '')) ? 'ops' : 'none';
  return 'chat';
}
export function wakeBreaksWait(w, role = 'all') {
  if (role === 'all') return wakeLineActionable(w);
  if (wakeRoute(w) !== role) return false;
  // Ops system notices are its actionable work even when the
  // daemon stamped them observe (they need triage/handoff).
  return role === 'ops' ? true : wakeLineActionable(w);
}
// warm-turn payload: the ONLY actions a warm worker may take, in
// ONE exec that also re-waits — reply + handoff + next wait is one
// model turn, not three. Schema is the mechanical role guard:
// unknown keys / work verbs are refused before anything publishes.
// chat items: {id,text,handoff?,acceptance?,claim_key?} reply,
//   {channel|to,text,handoff?} proactive send, {relayed:id},
//   {silent:id}. ops items: {handoff,msg_id?,channel?,from?,
//   acceptance?}, {silent:id} — ops never posts (no id/text reply).
export function validateWarmTurn(items, role = 'chat') {
  if (!Array.isArray(items) || items.length > 20)
    return { ok: false, error: 'warm-turn needs a JSON array of <=20 items' };
  const allowed = role === 'ops'
    ? new Set(['handoff', 'acceptance', 'msg_id', 'channel', 'from', 'silent'])
    : new Set(['id', 'text', 'handoff', 'acceptance', 'claim_key',
        'channel', 'to', 'relayed', 'silent']);
  for (const it of items) {
    if (!it || typeof it !== 'object' || Array.isArray(it))
      return { ok: false, error: 'warm-turn item must be an object' };
    for (const k of Object.keys(it))
      if (!allowed.has(k)) return { ok: false,
        error: `warm-turn ${role} item key "${k}" refused: warm workers only message + hand off to main` };
    if (role === 'ops' && !(it.handoff || it.silent))
      return { ok: false, error: 'ops warm-turn item needs handoff or silent' };
    if (role === 'chat' && it.id && !it.text && !it.silent)
      return { ok: false, error: 'chat reply item needs text (or silent)' };
    if (role === 'chat' && (it.channel || it.to) && !it.text)
      return { ok: false, error: 'chat send item needs text' };
  }
  return { ok: true, items };
}
// CLI role guard: a warm worker execs with ROOST_WARM_ROLE=chat|ops;
// work/job/forge/main verbs are then refused mechanically. (The
// warm-turn schema above binds even without the env; the env guard
// covers the rest of the CLI surface.)
export function warmRoleVerbRefusal(role, verb, args = []) {
  if (!WARM_ROLES.includes(role)) return null;
  const ok = ['warm-turn', 'warm-wait', 'warm-register', 'warm-state',
    'typing', 'usage', 'help', '--help'];
  if (ok.includes(verb)) return null;
  if (role === 'chat' && ['reply', 'send', 'claim', 'release',
      'task-handoff', 'task-handoff-relayed'].includes(verb)) {
    if (verb === 'claim' && /^slice-/.test(String(args[0] ?? '')))
      return 'warm chat worker must not claim work slices: reply + hand off to main (warm-turn)';
    return null;
  }
  if (role === 'ops' && verb === 'task-handoff') return null;
  return `warm ${role} worker must not run "${verb}": `
    + (role === 'chat'
      ? 'messages + handoff to main only (warm-turn)'
      : 'job triage + handoff to main only, never post or do the job (warm-turn)');
}
