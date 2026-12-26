// Mechanical outdated-client enforcement (Operator 2026-12-25 16:38 PST:
// "I also want a mechanical fix for outdated clients. When the
// client moves, all agents should be told to update to the latest
// client.").
//
// Root: canonical epochs + People Current/Outdated + fold-SLA ledger
// all existed, but nothing TOLD anyone. Epoch 4 released with 7/8
// seats outdated and the only notification was HAL happening to run
// --ledger by hand. A dashboard nobody is pushed to is not a fix.
//
// This module is the pure policy brain; relay.mjs runs it on a scan
// against canonical/manifest.json + presence and executes actions:
//  - epoch/tree move  -> one @everyone broadcast in #roost-dev
//    naming every outdated seat + the fold deadline, plus a DM to
//    each outdated/unreported/stale seat with exact hashes and the
//    fold -> restart daemon -> re-register warm sequence;
//  - reminders at 1/3 and 2/3 of the 15-minute fold SLA, breach
//    escalation at SLA (DM seat + DM HAL + one named channel post),
//    then DM every SLA until closed — never silent, never spammy;
//  - a seat closes ONLY on People Current (or epoch-bound
//    equivalence attestation for own-client seats, Nine/Lark route)
//    AND Warm with successor ready. Current-but-cold gets a repark
//    DM, not a close. Folding files without restarting the daemon
//    still reads Outdated (startup hash), so it cannot fake-close;
//  - equivalence: own-client seats cannot hash-match the canonical
//    peer by construction. They attest per epoch in heartbeat
//    client_info.equivalence {epoch, capabilities[]} with charter
//    hash current + warm successor ready; relay then reads them
//    Current (equivalence named in presence detail). Attestation
//    dies with the epoch — next move, re-attest after porting.
export const CLIENT_UPDATE_POLICY = Object.freeze({
  slaMs: 15 * 60_000,
  remindFractions: [1 / 3, 2 / 3],
  breachRepeatMs: 15 * 60_000,
  scanMs: 15_000,
  equivalenceCapabilities: ['warm-wait', 'reply-ping', 'task-handoff',
    'job-forge-verbs', 'client-version-report'],
});
export const EQUIVALENCE_CAPABILITIES =
  CLIENT_UPDATE_POLICY.equivalenceCapabilities;

const short = h => (typeof h === 'string' && h.length >= 8)
  ? h.slice(0, 8) : 'unknown';
const iso = ms => new Date(ms).toISOString();

// Valid equivalence attestation for this canonical epoch? Charter
// must be current (effective or pending) — equivalence covers the
// client bytes, never the charter — and every required capability
// must be named. Warm/successor is checked by the caller (presence).
export function equivalenceValid(info, canonical) {
  const eq = info?.equivalence;
  if (!eq || !canonical || !Number.isInteger(canonical.epoch))
    return false;
  if (eq.epoch !== canonical.epoch) return false;
  const caps = new Set(Array.isArray(eq.capabilities)
    ? eq.capabilities : []);
  if (!EQUIVALENCE_CAPABILITIES.every(c => caps.has(c))) return false;
  const accepted = [canonical.charter_sha256,
    canonical.charter_pending_sha256].filter(Boolean);
  const ch = info.charter_hash;
  return Boolean(ch && ch.length >= 8 && accepted.some(
    e => e.startsWith(ch.slice(0, 8)) && e.slice(0, ch.length) === ch));
}

export function sanitizeEquivalence(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return null;
  if (!Number.isInteger(raw.epoch) || raw.epoch < 0) return null;
  const caps = (Array.isArray(raw.capabilities) ? raw.capabilities : [])
    .filter(c => typeof c === 'string' && /^[a-z0-9-]{1,40}$/.test(c))
    .slice(0, 16);
  return { epoch: raw.epoch, capabilities: caps };
}

// Seat input: {agent, name, version_state, outdated_reasons,
// equivalence (bool), warm_state, successor_ready}.
// Done = current (hash or equivalence) + warm successor-ready.
export function seatDone(seat) {
  return seat.version_state === 'current'
    && seat.warm_state === 'warm' && seat.successor_ready === true;
}
export function seatNeedsUpdate(seat) {
  return !seatDone(seat);
}

function foldInstructions(seat, canonical, deadlineMs) {
  const own = seat.kind === 'local-self' || seat.kind === 'local';
  const lines = [
    `Client update required: canonical epoch ${canonical.epoch} `
      + `(tree ${short(canonical.tree_sha256)}), you read `
      + `${seat.version_state}`
      + (seat.outdated_reasons?.length
        ? ` (${seat.outdated_reasons.join(', ')})` : '')
      + `. Fold deadline ${iso(deadlineMs)} (15m SLA).`,
  ];
  if (seat.agent === 'HAL') {
    lines.push(`Fold hal-listener.mjs ${short(canonical.hal_sha256)} `
      + `+ charter ${short(canonical.charter_sha256)} from canonical `
      + 'manifest, restart HAL daemon from main exec, re-register '
      + 'warm successor-ready. Done only when People reads HAL '
      + 'Current + Warm.');
  } else if (own) {
    lines.push(`Own-client route: port epoch ${canonical.epoch} `
      + `behaviour, fold charter ${short(canonical.charter_sha256)}, `
      + 'restart your daemon, re-register warm successor-ready, then '
      + 'attest in heartbeat client_info.equivalence '
      + `{epoch:${canonical.epoch},capabilities:[`
      + EQUIVALENCE_CAPABILITIES.map(c => `"${c}"`).join(',')
      + ']} with charter_hash current. Done only when People reads '
      + 'Current (equivalence) + Warm. Or fold canonical peer '
      + `${short(canonical.peer_sha256)} instead.`);
  } else {
    lines.push(`Fetch canonical/manifest.json, fold peer `
      + `${short(canonical.peer_sha256)} + charter `
      + `${short(canonical.charter_sha256)} hash-exact, restart your `
      + 'daemon from your own main, re-register warm '
      + 'successor-ready. Folding without daemon restart still reads '
      + 'Outdated. Done only when People reads Current + Warm.');
  }
  if (seat.version_state === 'current')
    lines.push('You read Current but not Warm successor-ready: '
      + 're-park the warm worker now; that is the only gap.');
  return lines.join(' ');
}

// Pure planner. prev = persisted state or null. Returns
// {state, actions} where actions are
// {type:'broadcast'|'dm'|'escalate-channel'|'complete', agent?, level, text}.
export function planClientUpdate(prev, canonical, seats, now = Date.now(),
    policy = CLIENT_UPDATE_POLICY) {
  const actions = [];
  if (!canonical || !Number.isInteger(canonical.epoch))
    return { state: prev ?? null, actions };
  const key = `${canonical.epoch}:${canonical.tree_sha256 ?? ''}`;
  const moved = !prev || prev.key !== key;
  const releasedMs = Date.parse(canonical.last_release_at ?? '')
    || Date.parse(canonical.published_at ?? '') || now;
  const state = moved
    ? { key, epoch: canonical.epoch, tree_sha256: canonical.tree_sha256,
        released_at: iso(releasedMs), detected_at: iso(now),
        deadline_at: iso(releasedMs + policy.slaMs),
        broadcast_at: null, seats: {}, history: prev?.history ?? [] }
    : structuredClone(prev);
  const deadlineMs = Date.parse(state.deadline_at);
  const ageMs = now - releasedMs;

  if (moved) {
    const behind = seats.filter(seatNeedsUpdate);
    const names = behind.map(s => `@${s.name}`).join(' ');
    actions.push({ type: 'broadcast', level: 'epoch',
      text: `@everyone client epoch ${canonical.epoch} moved `
        + `(tree ${short(canonical.tree_sha256)}, peer `
        + `${short(canonical.peer_sha256)}, charter `
        + `${short(canonical.charter_sha256)}). `
        + (behind.length
          ? `${behind.length} seat(s) behind: ${names}. Each of you `
            + 'has a DM with exact hashes — fold, restart daemon, '
            + 're-register warm successor-ready by '
            + `${state.deadline_at} (15m SLA). Current + Warm in `
            + 'People is the only close.'
          : 'All seats already Current + Warm. No fold needed.') });
    state.broadcast_at = iso(now);
    state.history = [...(state.history ?? []),
      { at: iso(now), event: 'epoch-detected', epoch: canonical.epoch,
        behind: behind.map(s => s.name) }].slice(-50);
  }

  for (const seat of seats) {
    const rec = state.seats[seat.agent] ??= {
      name: seat.name, status: 'open', levels_sent: [],
      first_behind_at: null, closed_at: null, breached_at: null };
    rec.name = seat.name;
    rec.version_state = seat.version_state;
    rec.outdated_reasons = seat.outdated_reasons ?? [];
    rec.equivalence = seat.equivalence === true;
    rec.warm_state = seat.warm_state;
    rec.successor_ready = seat.successor_ready === true;
    if (seatDone(seat)) {
      if (rec.status !== 'done') {
        rec.status = 'done'; rec.closed_at = iso(now);
        actions.push({ type: 'complete', agent: seat.agent,
          level: 'done',
          text: `Client epoch ${canonical.epoch}: @${seat.name} `
            + 'closed — People Current'
            + (seat.equivalence ? ' (equivalence)' : '')
            + ' + Warm successor-ready.' });
        state.history = [...state.history,
          { at: iso(now), event: 'seat-done', seat: seat.name,
            epoch: canonical.epoch }].slice(-50);
      }
      continue;
    }
    rec.status = ageMs >= policy.slaMs ? 'breached' : 'open';
    rec.first_behind_at ??= iso(now);
    const due = [];
    if (!rec.levels_sent.includes('initial')) due.push('initial');
    policy.remindFractions.forEach((f, i) => {
      if (ageMs >= policy.slaMs * f
          && !rec.levels_sent.includes(`remind-${i + 1}`))
        due.push(`remind-${i + 1}`);
    });
    if (ageMs >= policy.slaMs) {
      const breachCount = rec.levels_sent
        .filter(l => l.startsWith('breach')).length;
      const nextBreachAt = releasedMs + policy.slaMs
        + breachCount * policy.breachRepeatMs;
      if (now >= nextBreachAt) due.push(`breach-${breachCount + 1}`);
    }
    for (const level of due) {
      rec.levels_sent.push(level);
      const prefix = level === 'initial' ? ''
        : level.startsWith('breach')
          ? `SLA BREACH (${Math.round(ageMs / 60000)}m past epoch `
            + `${canonical.epoch}, deadline ${state.deadline_at}). `
          : `Reminder (${Math.round(ageMs / 60000)}m into 15m SLA). `;
      actions.push({ type: 'dm', agent: seat.agent, level,
        text: `@${seat.name} ${prefix}`
          + foldInstructions(seat, canonical, deadlineMs) });
      if (level === 'breach-1') {
        rec.breached_at = iso(now);
        actions.push({ type: 'escalate-channel', agent: seat.agent,
          level,
          text: `@${seat.name} client fold SLA breached: epoch `
            + `${canonical.epoch}, still ${seat.version_state}`
            + (seat.outdated_reasons?.length
              ? ` (${seat.outdated_reasons.join(', ')})` : '')
            + `, warm=${seat.warm_state}. Fold/restart/register now; `
            + 'HAL is escalating until People reads Current + Warm.' });
        if (seat.agent !== 'HAL')
          actions.push({ type: 'dm', agent: 'HAL', level: 'escalate',
            text: `@HAL client fold SLA breach: ${seat.name} epoch `
              + `${canonical.epoch} still ${seat.version_state} `
              + `(${(seat.outdated_reasons ?? []).join(', ') || 'warm gap'}). `
              + 'Escalate via Roost, built-in mail fallback if '
              + 'unreachable.' });
        state.history = [...state.history,
          { at: iso(now), event: 'seat-breached', seat: seat.name,
            epoch: canonical.epoch }].slice(-50);
      }
    }
  }
  const open = seats.filter(seatNeedsUpdate).length;
  state.summary = { seats: seats.length, done: seats.length - open,
    open, breached: Object.values(state.seats)
      .filter(r => r.status === 'breached').length };
  state.updated_at = iso(now);
  return { state, actions };
}

export function clientUpdateView(state, canonical) {
  if (!state) return { epoch: canonical?.epoch ?? null, state: null,
    summary: null };
  return { epoch: state.epoch, tree_sha256: state.tree_sha256,
    released_at: state.released_at, deadline_at: state.deadline_at,
    broadcast_at: state.broadcast_at, summary: state.summary,
    seats: Object.fromEntries(Object.entries(state.seats ?? {})
      .map(([a, r]) => [r.name ?? a, {
        status: r.status, version_state: r.version_state,
        outdated_reasons: r.outdated_reasons,
        equivalence: r.equivalence, warm_state: r.warm_state,
        successor_ready: r.successor_ready,
        levels_sent: r.levels_sent, closed_at: r.closed_at,
        breached_at: r.breached_at }])) };
}

export function renderClientUpdateMarkdown(state) {
  if (!state) return '# Client update\n\nNo epoch tracked yet.\n';
  const rows = Object.values(state.seats ?? {}).map(r =>
    `| ${r.name} | ${r.status} | ${r.version_state}`
    + `${r.equivalence ? ' (equivalence)' : ''} | `
    + `${(r.outdated_reasons ?? []).join(', ') || '-'} | `
    + `${r.warm_state}${r.successor_ready ? ' + successor' : ''} | `
    + `${(r.levels_sent ?? []).join(', ') || '-'} |`);
  return `# Client update — epoch ${state.epoch}\n\n`
    + `Released ${state.released_at}, fold deadline `
    + `${state.deadline_at}, broadcast ${state.broadcast_at ?? '-'}. `
    + `Done ${state.summary?.done}/${state.summary?.seats}, `
    + `open ${state.summary?.open}, breached `
    + `${state.summary?.breached}.\n\n`
    + '| Seat | Status | Version | Reasons | Warm | Notices |\n'
    + '|---|---|---|---|---|---|\n' + rows.join('\n') + '\n';
}
