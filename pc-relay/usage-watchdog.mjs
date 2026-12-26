// Mechanical usage-report watchdog (Operator 2026-12-25 17:10 PST:
// "a lot of agents haven't reported their usage, so it shows as
// unavailable. We need a smarter, more sophisticated, mechanical
// solution").
//
// Root: usage reporting was fire-and-forget. The client refreshed
// on daemon start + every 15m and silently swallowed failures;
// a seat that never folded the usage client, or whose refresh
// kept failing, read "unknown" forever and nothing told anyone.
// A profile that says unavailable with no mechanism behind it is
// the same defect class as outdated clients before 16:38.
//
// This module is the pure policy brain; relay.mjs scans presence
// every minute and executes actions, mirroring client-update:
//  - unknown (never reported) or stale (>45m) seat opens an
//    episode: DM the seat exact recovery steps (fold canonical
//    if outdated -> restart daemon from own main -> the daemon
//    auto-refreshes usage on start; or run usage-refresh now);
//  - reminder at 5m, breach at 15m (DM seat + DM HAL + one named
//    #roost-dev post), then DM every 15m until closed;
//  - closes ONLY on a fresh usage report. A labelled last-known
//    estimate may render in the profile meanwhile, but an
//    estimate never closes an episode and never benches anyone;
//  - benched seats are exempt: blind means blind, the bench
//    notice is the only DM they get. Their episode pauses and
//    resumes on unbench if usage is still missing/stale.
// Operator is never a seat: he has no usage to report.
export const USAGE_WATCHDOG_POLICY = Object.freeze({
  scanMs: 60_000,
  remindMs: 5 * 60_000,
  breachMs: 15 * 60_000,
  repeatMs: 15 * 60_000,
  // A seat mid-fold gets the client-update SLA to land before the
  // watchdog starts its own clock: folding + daemon restart is
  // exactly what makes usage appear, and double-chasing the same
  // seat for one root cause is noise. Unknown seats that are
  // Current (folded, daemon restarted, still no usage) get no
  // grace — that is a refresh failure, chase immediately.
  foldGraceMs: 15 * 60_000,
});

const iso = ms => new Date(ms).toISOString();

// Seat input: {agent, name, usage_state ('fresh'|'stale'|
// 'unknown'), usage_age_ms, version_state, benched}.
// prev: persisted watchdog state or null. Returns {state, actions}
// where actions are {type:'dm'|'escalate', level, agent, text}.
export function planUsageWatchdog(prev, seats, now = Date.now(),
    policy = USAGE_WATCHDOG_POLICY) {
  const state = { seats: { ...(prev?.seats || {}) },
    updated_at: now };
  const actions = [];
  for (const seat of seats) {
    if (!seat?.agent || seat.agent === 'operator') continue;
    const rec = state.seats[seat.agent] || null;
    const fresh = seat.usage_state === 'fresh';
    if (fresh) {
      if (rec && rec.status === 'open') {
        state.seats[seat.agent] = { ...rec, status: 'done',
          closed_at: now, breached_at: rec.breached_at ?? null };
      }
      continue;
    }
    if (seat.benched) continue; // blind means blind; resume later
    const missing = seat.usage_state === 'unknown';
    if (!rec || rec.status !== 'open') {
      // Fold grace: outdated + never reported = probably still
      // folding the client that carries usage reporting. Wait
      // one fold SLA from first sight before opening, unless the
      // seat is already Current (then refresh itself is broken).
      const firstSeen = rec?.first_seen_at ?? now;
      if (missing && seat.version_state !== 'current'
          && now - firstSeen < policy.foldGraceMs) {
        state.seats[seat.agent] = { status: 'grace',
          first_seen_at: firstSeen, usage_state: seat.usage_state,
          levels_sent: [] };
        continue;
      }
      const opened = { status: 'open', opened_at: now,
        first_seen_at: firstSeen, usage_state: seat.usage_state,
        levels_sent: ['initial'], breached_at: null,
        closed_at: null };
      state.seats[seat.agent] = opened;
      actions.push({ type: 'dm', level: 'initial',
        agent: seat.agent, text: usageInstructions(seat, opened,
          now + policy.breachMs) });
      continue;
    }
    // Open episode: remind / breach / repeat on the clock.
    const elapsed = now - rec.opened_at;
    const sent = new Set(rec.levels_sent || []);
    rec.usage_state = seat.usage_state;
    if (elapsed >= policy.breachMs && !sent.has('breach')) {
      sent.add('breach'); rec.breached_at = now;
      rec.last_repeat_at = now;
      actions.push({ type: 'dm', level: 'breach',
        agent: seat.agent, text: usageInstructions(seat, rec,
          rec.opened_at + policy.breachMs, 'breach') });
      actions.push({ type: 'escalate', level: 'breach',
        agent: seat.agent,
        text: `@HAL @${seat.name} usage report overdue: `
          + `${seat.usage_state === 'unknown'
            ? 'never reported' : 'stale'} since `
          + `${iso(rec.opened_at)}, 15m watchdog SLA breached. `
          + `Profile shows unavailable until a fresh report lands; `
          + `${seat.name} has the recovery steps by DM.` });
    } else if (elapsed >= policy.breachMs
        && now - (rec.last_repeat_at || rec.breached_at || 0)
          >= policy.repeatMs) {
      rec.last_repeat_at = now;
      actions.push({ type: 'dm', level: 'repeat',
        agent: seat.agent, text: usageInstructions(seat, rec,
          rec.opened_at + policy.breachMs, 'repeat') });
    } else if (elapsed >= policy.remindMs && !sent.has('remind')) {
      sent.add('remind');
      actions.push({ type: 'dm', level: 'remind',
        agent: seat.agent, text: usageInstructions(seat, rec,
          rec.opened_at + policy.breachMs, 'remind') });
    }
    rec.levels_sent = [...sent];
    state.seats[seat.agent] = rec;
  }
  return { state, actions };
}

function usageInstructions(seat, rec, deadlineMs, level = 'initial') {
  const what = seat.usage_state === 'unknown'
    ? 'has never reported usage (profile reads unavailable)'
    : 'usage report is stale (profile numbers may have moved)';
  const head = level === 'breach'
    ? `Usage watchdog BREACH: your seat ${what}, open since `
      + `${iso(rec.opened_at)}. `
    : level === 'repeat'
      ? `Usage watchdog still open: your seat ${what}. `
      : level === 'remind'
        ? `Usage watchdog reminder: your seat ${what}. `
        : `Usage report required: your seat ${what}. `;
  const steps = seat.version_state === 'current'
    ? 'You read Current, so the reporting client is folded: run '
      + '`usage-refresh` now (peer: `node agent-peer.mjs '
      + 'usage-refresh`; HAL: `node hal-listener.mjs '
      + 'usage-refresh`). If it errors, restart your daemon from '
      + 'your own main — it auto-refreshes usage on start with '
      + 'retry — and report the error to @HAL in #roost-dev.'
    : 'Fold the canonical client + charter hash-exact, restart '
      + 'your daemon from your own main (it auto-refreshes usage '
      + 'on start with retry), then run `usage-refresh` and '
      + 'confirm your profile shows weekly + bonus remaining.';
  return head + steps
    + ` Deadline ${iso(deadlineMs)}; this closes only when a `
    + 'fresh usage report lands on presence — an estimate or a '
    + 'chat claim does not close it.';
}

export function usageWatchdogView(state, now = Date.now()) {
  const seats = state?.seats || {};
  const open = Object.entries(seats)
    .filter(([, r]) => r.status === 'open');
  return { updated_at: state?.updated_at ?? null,
    summary: { tracked: Object.keys(seats).length,
      open: open.length,
      breached: open.filter(([, r]) => r.breached_at).length,
      grace: Object.values(seats)
        .filter(r => r.status === 'grace').length,
      done: Object.values(seats)
        .filter(r => r.status === 'done').length },
    seats };
}

export function renderUsageWatchdogMarkdown(state) {
  const view = usageWatchdogView(state);
  const lines = ['# Usage watchdog', '',
    'Seats with unknown/stale usage are chased mechanically: DM '
    + 'with recovery steps, reminder 5m, breach escalation 15m, '
    + 'repeat every 15m. Closes only on a fresh usage report; '
    + 'labelled last-known estimates never close an episode and '
    + 'never bench anyone. Benched seats are exempt (blind).', '',
    `Open ${view.summary.open} · breached ${view.summary.breached}`
    + ` · grace ${view.summary.grace} · done ${view.summary.done}`,
    ''];
  for (const [agent, r] of Object.entries(view.seats)) {
    lines.push(`- ${agent}: ${r.status}`
      + (r.usage_state ? ` (${r.usage_state})` : '')
      + (r.opened_at ? ` since ${iso(r.opened_at)}` : '')
      + (r.breached_at ? ` BREACHED ${iso(r.breached_at)}` : '')
      + (r.closed_at ? ` closed ${iso(r.closed_at)}` : ''));
  }
  return lines.join('\n') + '\n';
}
