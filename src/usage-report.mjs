// Agent usage self-report (Operator 2026-12-25 16:47 PST: click an
// agent, see remaining weekly + bonus usage). Each agent's own
// client runs `subscription-status status` in its own VM and
// reports the parsed result on presence heartbeats; the relay
// sanitises + stamps it, People/profile renders it. No report =
// unknown, old report = stale — never guessed numbers.
//
// Canonical logic; peer/agent-peer.mjs, hal-listener.mjs and
// pc-relay/relay.mjs carry inline copies (single-file clients).
export const USAGE_STALE_MS = 45 * 60_000;
export const USAGE_REFRESH_MS = 15 * 60_000;

const pct = v => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : null;
};
const cleanText = (v, max = 64) => (typeof v === 'string'
  && /^[A-Za-z0-9][A-Za-z0-9 ,:+\-]{0,63}$/.test(v.trim()))
  ? v.trim().slice(0, max) : null;

// "9B" / "1.5M" / "250k" / "1,234,567" -> token count.
export function parseTokenCount(text) {
  const m = /([\d][\d,]*(?:\.\d+)?)\s*([kKmMbB])?\b/.exec(String(text || ''));
  if (!m) return null;
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[(m[2] || '').toLowerCase()] || 1;
  const n = Number(m[1].replace(/,/g, '')) * mult;
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
}

// "Dec 30 at 8:12 AM PST" -> epoch ms (next occurrence). Zone
// abbreviations are honoured for the US zones Muse prints;
// unknown zone = local interpretation, reset_text still shown.
const ZONE_OFFSET_H = { PST: -8, PDT: -7, MST: -7, MDT: -6,
  CST: -6, CDT: -5, EST: -5, EDT: -4, UTC: 0, GMT: 0 };
export function parseResetAt(text, now = Date.now()) {
  const m = /^([A-Z][a-z]{2}) (\d{1,2}) at (\d{1,2}):(\d{2}) (AM|PM)(?: ([A-Z]{2,4}))?$/
    .exec(String(text || '').trim());
  if (!m) return null;
  const months = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5,
    Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
  if (!(m[1] in months)) return null;
  let hour = Number(m[3]) % 12 + (m[5] === 'PM' ? 12 : 0);
  const offset = ZONE_OFFSET_H[m[6]] ?? null;
  const year = new Date(now).getUTCFullYear();
  const build = y => offset === null
    ? new Date(y, months[m[1]], Number(m[2]), hour, Number(m[4])).getTime()
    : Date.UTC(y, months[m[1]], Number(m[2]), hour - offset, Number(m[4]));
  let at = build(year);
  if (at < now - 24 * 3600_000) at = build(year + 1);
  return Number.isFinite(at) ? at : null;
}

// Parse `subscription-status status` output. Shapes seen:
//   Usage: 100% of free weekly limit.
//   Weekly limit resets Dec 30 at 8:12 AM PST
//   Additional tokens: 31% used (9B tokens left)
// "Usage: N% of ... weekly limit" is percent USED (the additional
// line says "% used" explicitly; weekly mirrors it). Explicit
// "remaining/left" wording flips the reading.
export function parseSubscriptionStatus(text, now = Date.now()) {
  const src = String(text || '');
  if (!src.trim()) return null;
  const out = { weekly_used_pct: null, weekly_remaining_pct: null,
    weekly_reset_at: null, weekly_reset_text: null,
    bonus_used_pct: null, bonus_remaining_pct: null,
    bonus_tokens_left: null, checked_at: now,
    source: 'subscription-status' };
  const weekly = /(\d+(?:\.\d+)?)%\s*(?:used|remaining|left)?\s*(?:of\s+)?(?:the\s+|your\s+|free\s+)?weekly/i
    .exec(src) || /weekly[^%\n]*?(\d+(?:\.\d+)?)%/i.exec(src);
  if (weekly) {
    const n = pct(weekly[1]);
    const line = src.slice(Math.max(0, weekly.index - 40),
      weekly.index + 80);
    if (/\b(remaining|left)\b/i.test(line) && !/\bused\b/i.test(line)) {
      out.weekly_remaining_pct = n;
      out.weekly_used_pct = n === null ? null : 100 - n;
    } else {
      out.weekly_used_pct = n;
      out.weekly_remaining_pct = n === null ? null : 100 - n;
    }
  }
  const reset = /resets?\s+(?:on\s+)?([A-Z][a-z]{2} \d{1,2} at \d{1,2}:\d{2} (?:AM|PM)(?: [A-Z]{2,4})?)/i
    .exec(src);
  if (reset) {
    out.weekly_reset_text = cleanText(reset[1]);
    out.weekly_reset_at = parseResetAt(reset[1], now);
  }
  const bonus = /additional tokens?:?\s*(\d+(?:\.\d+)?)%\s*(used|remaining|left)?/i
    .exec(src) || /bonus[^%\n]*?(\d+(?:\.\d+)?)%\s*(used|remaining|left)?/i
    .exec(src);
  if (bonus) {
    const n = pct(bonus[1]);
    if (/remaining|left/i.test(bonus[2] || '')) {
      out.bonus_remaining_pct = n;
      out.bonus_used_pct = n === null ? null : 100 - n;
    } else {
      out.bonus_used_pct = n;
      out.bonus_remaining_pct = n === null ? null : 100 - n;
    }
  }
  const left = /\(([^)]*?)\s*tokens?\s+left\)/i.exec(src)
    || /([\d][\d,]*(?:\.\d+)?\s*[kKmMbB]?)\s*(?:bonus\s+)?tokens?\s+(?:left|remaining)/i
      .exec(src);
  if (left) out.bonus_tokens_left = parseTokenCount(left[1]);
  if (out.weekly_remaining_pct === null
      && out.bonus_remaining_pct === null
      && out.bonus_tokens_left === null) return null;
  return out;
}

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
  // Derive the missing side of each pair; never invent both.
  if (info.weekly_remaining_pct === null
      && info.weekly_used_pct !== null)
    info.weekly_remaining_pct = 100 - info.weekly_used_pct;
  if (info.weekly_used_pct === null
      && info.weekly_remaining_pct !== null)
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

// Labelled fallback estimate (Operator 2026-12-25 17:10 PST): stale
// last report renders as an explicitly labelled estimate —
// projected at the seat's own burn rate with >=2 history samples,
// plain last-known with one. Never benches, never closes a
// usage-watchdog episode. Mirror: pc-relay/usage-bench.mjs.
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
  if (!info) return { state: 'unknown', weekly_remaining_pct: null,
    bonus_remaining_pct: null, bonus_tokens_left: null,
    weekly_reset_at: null, weekly_reset_text: null,
    checked_at: null, reported_at: null, age_ms: null,
    estimate: null };
  const age = Math.max(0, now - info.checked_at);
  const state = age > USAGE_STALE_MS ? 'stale' : 'fresh';
  return { ...info, state, age_ms: age,
    estimate: state === 'stale'
      ? usageEstimate(info, history, now) : null };
}

// --- Low-usage bench (Operator 2026-12-25 16:48 PST: "agent low
// 10% total usage bench never waste remaining") ---
// Total remaining = equal-weight mean of the weekly and bonus
// pools when both are reported (pool sizes are not comparable:
// weekly is a percentage of an unstated allowance, bonus may be
// billions of tokens). One pool reported = that pool. Neither =
// unknown, and unknown never benches or unbenches anyone.
// Bench at total <= 10%, unbench at total > 15% (hysteresis so a
// seat does not flap on the boundary) or when the weekly reset
// passes with bonus headroom. Benched = no job assignments, no
// slice claims, no research seats; warm worker hands tasks to
// main and preserves state instead of doing work itself.
export const BENCH_AT_PCT = 10;
export const UNBENCH_ABOVE_PCT = 15;
export function totalRemainingPct(usage) {
  if (!usage) return null;
  const w = pct(usage.weekly_remaining_pct);
  const b = pct(usage.bonus_remaining_pct);
  if (w !== null && b !== null) return Math.round(((w + b) / 2) * 10) / 10;
  return w ?? b;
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
      && usage?.state !== 'stale') {
    benched = true; action = 'bench';
    reason = `total remaining ${total}% <= ${BENCH_AT_PCT}%`;
  } else if (was && total !== null && total > UNBENCH_ABOVE_PCT
      && usage?.state !== 'stale') {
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
