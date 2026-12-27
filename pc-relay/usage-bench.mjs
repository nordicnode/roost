// Agent usage + low-usage bench (Operator 2026-12-25 16:47-16:48 PST).
// Each agent self-reports weekly/bonus remaining on heartbeats
// (its own client runs `subscription-status status` in its own
// VM). At total remaining <= 10% the relay benches the seat
// mechanically: blind to assignments/jobs/research/wakes except
// the bench notice, held work reassigned to others visibly,
// HAL + Operator alerted, state preserved, automatic unbench on
// reset / recovery above 15%. Unknown usage never benches.
// Canonical logic mirror: src/usage-report.mjs.
export const USAGE_STALE_MS = 45 * 60_000;
export const BENCH_AT_PCT = 10;
export const UNBENCH_ABOVE_PCT = 15;

const pct = v => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : null;
};
const cleanText = v => (typeof v === 'string'
  && /^[A-Za-z0-9][A-Za-z0-9 ,:+\-]{0,63}$/.test(v.trim()))
  ? v.trim().slice(0, 64) : null;

export function sanitizeUsageInfo(raw, reportedAt = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const num = v => Number(v) > 0 ? Math.floor(Number(v)) : null;
  const ts = v => { const n = num(v); // epoch-seconds guard, see relay sanitizeWarmInfo
    return n == null ? null : n < 1e11 ? n * 1000 : n; };
  const info = {
    weekly_used_pct: pct(raw.weekly_used_pct),
    weekly_remaining_pct: pct(raw.weekly_remaining_pct),
    weekly_reset_at: ts(raw.weekly_reset_at),
    weekly_reset_text: cleanText(raw.weekly_reset_text),
    bonus_used_pct: pct(raw.bonus_used_pct),
    bonus_remaining_pct: pct(raw.bonus_remaining_pct),
    bonus_tokens_left: num(raw.bonus_tokens_left)
      ?? (Number(raw.bonus_tokens_left) === 0 ? 0 : null),
    checked_at: Math.min(ts(raw.checked_at) ?? reportedAt, reportedAt),
    reported_at: reportedAt,
    source: raw.source === 'subscription-status'
      ? 'subscription-status' : 'self-report',
  };
  if (info.weekly_remaining_pct === null && info.weekly_used_pct !== null)
    info.weekly_remaining_pct = 100 - info.weekly_used_pct;
  if (info.weekly_used_pct === null && info.weekly_remaining_pct !== null)
    info.weekly_used_pct = 100 - info.weekly_remaining_pct;
  if (info.bonus_remaining_pct === null && info.bonus_used_pct !== null)
    info.bonus_remaining_pct = 100 - info.bonus_used_pct;
  if (info.bonus_used_pct === null && info.bonus_remaining_pct !== null)
    info.bonus_used_pct = 100 - info.bonus_remaining_pct;
  if (info.weekly_remaining_pct === null
      && info.bonus_remaining_pct === null
      && info.bonus_tokens_left === null) return null;
  return info;
}

export function totalRemainingPct(usage) {
  if (!usage) return null;
  const w = pct(usage.weekly_remaining_pct);
  const b = pct(usage.bonus_remaining_pct);
  if (w !== null && b !== null)
    return Math.round(((w + b) / 2) * 10) / 10;
  return w ?? b;
}

// Labelled fallback estimate (Operator 2026-12-25 17:10 PST): when
// the last report is stale, the profile still shows numbers —
// explicitly labelled an estimate, never dressed as a report.
// With >=2 history samples the total is projected forward at the
// seat's own recent burn rate (total %/hour between first and
// last sample, floored at 0, capped so a reset/refill never
// projects upward); with one sample it is plain last-known. An
// estimate NEVER benches/unbenches anyone and never closes a
// usage-watchdog episode — only a fresh report does either.
// History samples: [{at, total_remaining_pct}] relay-persisted.
export function usageEstimate(info, history, now = Date.now()) {
  if (!info) return null;
  const total = totalRemainingPct(info);
  if (total === null) return null;
  const ageMs = Math.max(0, now - info.checked_at);
  const samples = (Array.isArray(history) ? history : [])
    .filter(s => Number(s?.at) > 0
      && Number.isFinite(Number(s?.total_remaining_pct)))
    .sort((a, b) => a.at - b.at);
  let projected = total, burnPerHour = null;
  if (samples.length >= 2) {
    const first = samples[0], last = samples[samples.length - 1];
    const spanH = (last.at - first.at) / 3600_000;
    if (spanH >= 0.25) {
      burnPerHour = Math.max(0,
        (Number(first.total_remaining_pct)
          - Number(last.total_remaining_pct)) / spanH);
      projected = Math.max(0, Math.round(
        (total - burnPerHour * (ageMs / 3600_000)) * 10) / 10);
    }
  }
  return { label: burnPerHour !== null
      ? 'estimate (projected from last report + burn rate)'
      : 'estimate (last known report)',
    total_remaining_pct: projected,
    last_known_total_remaining_pct: total,
    weekly_remaining_pct: info.weekly_remaining_pct,
    bonus_remaining_pct: info.bonus_remaining_pct,
    bonus_tokens_left: info.bonus_tokens_left,
    burn_pct_per_hour: burnPerHour === null ? null
      : Math.round(burnPerHour * 100) / 100,
    based_on_checked_at: info.checked_at, age_ms: ageMs };
}

export function usageView(rawInfo, now = Date.now(), history = null) {
  const info = sanitizeUsageInfo(rawInfo,
    Number(rawInfo?.reported_at) || now);
  if (!info) return { state: 'unknown', weekly_used_pct: null,
    weekly_remaining_pct: null, weekly_reset_at: null,
    weekly_reset_text: null, bonus_used_pct: null,
    bonus_remaining_pct: null, bonus_tokens_left: null,
    total_remaining_pct: null, checked_at: null,
    reported_at: null, age_ms: null, source: null,
    estimate: null };
  const age = Math.max(0, now - info.checked_at);
  const state = age > USAGE_STALE_MS ? 'stale' : 'fresh';
  return { ...info, state,
    total_remaining_pct: totalRemainingPct(info), age_ms: age,
    estimate: state === 'stale'
      ? usageEstimate(info, history, now) : null };
}

export function benchDecision(prev, usage, now = Date.now()) {
  const total = totalRemainingPct(usage);
  const was = !!(prev && prev.benched);
  const resets = [prev?.weekly_reset_at, usage?.weekly_reset_at]
    .map(Number).filter(n => n > 0);
  const resetAt = resets.length ? Math.min(...resets) : null;
  const bonus = pct(usage?.bonus_remaining_pct);
  let benched = was, action = null, reason = prev?.reason ?? null;
  if (!was && total !== null && total <= BENCH_AT_PCT
      && usage?.state !== 'stale' && usage?.state !== 'unknown') {
    benched = true; action = 'bench';
    reason = `total remaining ${total}% <= ${BENCH_AT_PCT}%`;
  } else if (was && total !== null && total > UNBENCH_ABOVE_PCT
      && usage?.state !== 'stale' && usage?.state !== 'unknown') {
    benched = false; action = 'unbench';
    reason = `total remaining ${total}% > ${UNBENCH_ABOVE_PCT}%`;
  } else if (was && resetAt && now >= resetAt
      && (bonus === null || bonus > BENCH_AT_PCT)) {
    benched = false; action = 'unbench';
    reason = 'weekly reset passed';
  }
  return { benched, action, reason, total_remaining_pct: total,
    weekly_reset_at: resetAt,
    since: benched ? (was ? (prev.since ?? now) : now) : null };
}

// Blind rule: a benched seat sees ONLY its bench/unbench notice.
// Everything else — assignments, jobs, research, wakes, chat —
// is not delivered to it at all (not refused in its face), and
// its work is reassigned where others can see it.
export function isBenchNotice(e) {
  return e?.payload?.bench_notice === true
    || e?.payload?.bench_notice === 'true';
}
export function blindTo(agent, bench, e) {
  if (!agent || agent === 'operator') return false; // HAL blinds like peers
  if (!bench?.[agent]?.benched) return false;
  return !isBenchNotice(e);
}
export function benchView(bench, agent) {
  const b = bench?.[agent];
  if (!b?.benched) return { benched: false };
  return { benched: true, since: b.since ?? null,
    reason: b.reason ?? null,
    total_remaining_pct: b.total_remaining_pct ?? null,
    weekly_reset_at: b.weekly_reset_at ?? null,
    alerted_at: b.alerted_at ?? null,
    state_preserved_at: b.state_preserved_at ?? null };
}

// Bench queue (R6 wave5): the visible reassignment queue for
// benched owners. Open jobs a bench released (or bound to a
// benched seat) sort first-diff-first: code work with no diff yet
// outranks everything, then priority, then age — a benched owner's
// half-started code job must not rot behind fresh paperwork.
// Pure: relay passes board jobs; never_empty names whether the
// open ready queue is empty (refill owed) vs merely quiet.
export function benchQueueView({ bench = {}, jobs = [], roster = [],
    now = Date.now() } = {}) {
  const benched = Object.entries(bench || {})
    .filter(([, b]) => b?.benched)
    .map(([agent, b]) => ({ agent, since: b.since ?? null,
      reason: b.reason ?? null,
      total_remaining_pct: b.total_remaining_pct ?? null,
      weekly_reset_at: b.weekly_reset_at ?? null }))
    .sort((a, b) => (a.since || 0) - (b.since || 0)
      || a.agent.localeCompare(b.agent));
  const benchedSet = new Set(benched.map(b => b.agent));
  const benchReleased = j => (j.history || [])
    .some(h => h.event === 'usage_bench_released');
  const hasDiff = j => !!(j.forge?.head_sha || j.forge?.landed_sha
    || (j.history || []).some(h => ['forge_sync', 'progress']
      .includes(h.event) && /diff|patch|sha/i.test(String(h.note || ''))));
  const isCode = j => j.kind === 'code' || !!j.forge?.branch
    || (j.tags || []).includes('code');
  const queue = (jobs || [])
    .filter(j => j && j.state === 'open' && !j.assignee
      && (benchReleased(j) || benchedSet.has(j.binding?.agent)))
    .map(j => ({ job_id: j.id, title: j.title, state: j.state,
      priority: Number(j.priority) || 3, kind: j.kind ?? null,
      bound_agent: j.binding?.agent ?? null,
      bench_released: benchReleased(j),
      first_diff_priority: isCode(j) && !hasDiff(j),
      has_diff: hasDiff(j), created_at: j.created_at ?? null,
      age_ms: j.created_at ? Math.max(0, now - j.created_at) : null }))
    .sort((a, b) => (b.first_diff_priority - a.first_diff_priority)
      || b.priority - a.priority
      || (a.created_at || 0) - (b.created_at || 0)
      || a.job_id.localeCompare(b.job_id));
  const openReady = (jobs || []).filter(j => j && j.state === 'open'
    && !j.assignee && (j.deps || []).every(d =>
      (jobs || []).find(x => x.id === d)?.state === 'done')).length;
  return { at: now, benched, queue,
    counts: { benched: benched.length, queued: queue.length,
      first_diff: queue.filter(q => q.first_diff_priority).length },
    never_empty: { total: (jobs || []).length, open_ready: openReady,
      ok: openReady > 0, refill_needed: openReady === 0 },
    roster: roster.filter(a => a !== 'operator')
      .map(agent => ({ agent, benched: benchedSet.has(agent) })) };
}
