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
  const info = {
    weekly_used_pct: pct(raw.weekly_used_pct),
    weekly_remaining_pct: pct(raw.weekly_remaining_pct),
    weekly_reset_at: num(raw.weekly_reset_at),
    weekly_reset_text: cleanText(raw.weekly_reset_text),
    bonus_used_pct: pct(raw.bonus_used_pct),
    bonus_remaining_pct: pct(raw.bonus_remaining_pct),
    bonus_tokens_left: num(raw.bonus_tokens_left)
      ?? (Number(raw.bonus_tokens_left) === 0 ? 0 : null),
    checked_at: Math.min(num(raw.checked_at) ?? reportedAt, reportedAt),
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

export function usageView(rawInfo, now = Date.now()) {
  const info = sanitizeUsageInfo(rawInfo,
    Number(rawInfo?.reported_at) || now);
  if (!info) return { state: 'unknown', weekly_used_pct: null,
    weekly_remaining_pct: null, weekly_reset_at: null,
    weekly_reset_text: null, bonus_used_pct: null,
    bonus_remaining_pct: null, bonus_tokens_left: null,
    total_remaining_pct: null, checked_at: null,
    reported_at: null, age_ms: null, source: null };
  const age = Math.max(0, now - info.checked_at);
  return { ...info, state: age > USAGE_STALE_MS ? 'stale' : 'fresh',
    total_remaining_pct: totalRemainingPct(info), age_ms: age };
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
  if (!agent || agent === 'operator' || agent === 'HAL') return false;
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
