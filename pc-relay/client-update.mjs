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
//  - a seat closes ONLY on People Current AND Warm with successor
//    ready. Current-but-cold gets a repark DM, not a close. Folding
//    files without restarting the daemon still reads Outdated
//    (startup hash), so it cannot fake-close;
//  - CANONICAL CLIENT ONLY (Operator 2026-12-25 17:11 PST: custom /
//    hand-rolled clients are not acceptable, everybody on the same
//    client always). The old own-client equivalence route is
//    REFUSED: an equivalence attestation never reads Current, a
//    local/local-self kind reads outdated reason custom-client,
//    and the only close is folding the canonical peer hash-exact,
//    restarting the daemon, and reporting kind peer. Custom seats
//    are blind to jobs/research/claims until they fold (chat/DM
//    stays open so fold instructions reach them).
export const CLIENT_UPDATE_POLICY = Object.freeze({
  slaMs: 15 * 60_000,
  remindFractions: [1 / 3, 2 / 3],
  breachRepeatMs: 15 * 60_000,
  scanMs: 15_000,
  equivalenceCapabilities: [], // refused route, kept empty
});
export const EQUIVALENCE_CAPABILITIES =
  CLIENT_UPDATE_POLICY.equivalenceCapabilities;
// R6 C2: client-update automation speaks as a non-roster system
// sender, never as HAL. A DM/broadcast from 'HAL' that HAL never
// wrote trains seats to obey impersonated coordinator orders and
// pollutes HAL's own thread/ledger. 'system' is not a roster seat:
// it cannot be DM'd, claimed, or woken; relay publish() only
// accepts it from in-process automation, never from the wire.
export const AUTOMATION_SENDER = 'system';
export const AUTOMATION_SENDER_LABEL = 'Roost system';

const short = h => (typeof h === 'string' && h.length >= 8)
  ? h.slice(0, 8) : 'unknown';
const iso = ms => new Date(ms).toISOString();

// Equivalence is REFUSED (Operator 2026-12-25 17:11 PST): no
// attestation, however complete, substitutes for running the
// canonical client bytes. Always false; export kept so old
// callers fail closed instead of crashing.
export function equivalenceValid(info, canonical) {
  return false;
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

// Seat input: {agent, name, kind, version_state, outdated_reasons,
// custom_client (bool), warm_state, successor_ready,
// successor_due}.
// Done = canonical Current + Warm, with a successor ready when
// one is DUE. Successor equivalence (2026-12-26 HAL breached
// epoch 24 while Current + Warm): successor_ready is a transient
// state that only becomes due 10 minutes before the warm bound
// (relay warmView successor_due), so requiring it continuously
// re-breached every seat at each generation transfer — the new
// generation is Warm with a future bound and no successor yet by
// design. Current + Warm + successor not yet due is the same
// healthy state as Current + Warm + successor ready; only a DUE
// successor that is not ready is a gap. Callers that do not
// report successor_due fail closed (due assumed).
// Hosted exception (epoch-18 Nine proof, 2026-12-26): a hosted
// seat has no daemon and no warm worker/successor to register —
// the Space backend heartbeats kind hosted + semantic version
// only — so Warm was unreachable and a Current hosted seat
// breached the fold SLA forever. Current already implies a fresh
// (<=180s) report, so for kind hosted it is the whole close.
export function seatDone(seat) {
  if (seat.version_state !== 'current') return false;
  if (seat.kind === 'hosted') return true;
  if (seat.warm_state !== 'warm') return false;
  return seat.successor_ready === true
    || seat.successor_due === false;
}
export function seatNeedsUpdate(seat) {
  return !seatDone(seat);
}
// Machine-managed seat (tools/roost-updater): seat.managed_by here is
// relay-derived from the operator allowlist ROOST_MANAGED_SEATS only;
// heartbeat self-reports are dropped in relay sanitizeClientInfo and
// never reach this planner. The host's updater, not
// the agent, installs the canonical client. Such a seat is NEVER told
// to fold/install/restart; an outdated managed seat is an updater
// fault and alerts the operator only, at the SLA. Warm successor-ready
// is still the seat's own job, so a managed seat that reads Current
// but not Warm still gets the re-park DM.
export function seatUpdaterManaged(seat) {
  return seat?.managed_by === 'updater';
}
function updaterPending(seat) {
  return seatUpdaterManaged(seat) && seat.version_state !== 'current';
}

function foldInstructions(seat, canonical, deadlineMs) {
  if (seatUpdaterManaged(seat))
    return `Your client is installed and kept current by your host's `
      + `updater (canonical epoch ${canonical.epoch}); nothing to fetch, `
      + 'fold or restart. You read Current but not Warm '
      + 'successor-ready: re-park the warm worker now; that is the '
      + 'only gap.';
  if (seat.kind === 'hosted')
    return `Client update required: canonical epoch ${canonical.epoch} `
      + `expects hosted_version ${canonical.hosted_version ?? 'unknown'} `
      + `(tree ${short(canonical.tree_sha256)}), you read `
      + `${seat.version_state}`
      + (seat.outdated_reasons?.length
        ? ` (${seat.outdated_reasons.join(', ')})` : '')
      + `. Deadline ${iso(deadlineMs)} (15m SLA). The hosted `
      + 'backend must run canonical src/hosted-client.mjs at that '
      + 'version and check in (poll/presence) so its heartbeat '
      + 'reports kind hosted with that version; there is no local '
      + 'client to fold, no daemon to restart and no warm worker '
      + 'to re-park. Done only when People reads Current.';
  const own = seat.kind === 'local-self' || seat.kind === 'local';
  const lines = [
    `Client update required: canonical epoch ${canonical.epoch} `
      + `(tree ${short(canonical.tree_sha256)}, operator-signed `
      + `manifest — verify its signature + epoch/tree against `
      + `pc-relay/operator-public-key.json before folding and `
      + `refuse unsigned/tampered/downgrade manifests), you read `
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
  } else if (own || seat.custom_client) {
    lines.push(`CUSTOM CLIENT REFUSED: you report kind `
      + `${seat.kind ?? 'unknown'}; everybody runs the same `
      + 'canonical client, always — no own-client, hand-rolled, or '
      + 'equivalence route. Fold canonical peer '
      + `${short(canonical.peer_sha256)} + charter `
      + `${short(canonical.charter_sha256)} hash-exact from `
      + 'canonical/manifest.json, restart your daemon from your own '
      + 'main so it reports kind peer with the canonical startup '
      + 'hash, re-register warm successor-ready. Until People reads '
      + 'Current + Warm you are blind to jobs/research/claims. '
      + 'Chat stays open for fold help.');
  } else {
    lines.push(`Fetch canonical/manifest.json, fold peer `
      + `${short(canonical.peer_sha256)} + charter `
      + `${short(canonical.charter_sha256)} hash-exact, restart your `
      + 'daemon from your own main, re-register warm '
      + 'successor-ready. Folding without daemon restart still reads '
      + 'Outdated. Done only when People reads Current + Warm.');
  }
  if (seat.version_state === 'current')
    lines.push(seat.warm_state === 'warm'
      ? 'You read Current + Warm but your successor is due and '
        + 'not ready: get the successor shadow-ready now; that is '
        + 'the only gap.'
      : 'You read Current but not Warm: re-park the warm worker '
        + 'now; that is the only gap.');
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
    const behindAll = seats.filter(seatNeedsUpdate);
    const managed = behindAll.filter(updaterPending);
    const behind = behindAll.filter(s => !updaterPending(s));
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
          : 'All seats already Current + Warm. No fold needed.')
        + (managed.length
          ? ` ${managed.length} updater-managed seat(s) update `
            + 'automatically; nothing for them to do.' : '') });
    state.broadcast_at = iso(now);
    state.history = [...(state.history ?? []),
      { at: iso(now), event: 'epoch-detected', epoch: canonical.epoch,
        behind: behind.map(s => s.name),
        updater_managed: managed.map(s => s.name) }].slice(-50);
  }

  for (const seat of seats) {
    const rec = state.seats[seat.agent] ??= {
      name: seat.name, status: 'open', levels_sent: [],
      first_behind_at: null, closed_at: null, breached_at: null,
      complete_notified_at: null };
    rec.name = seat.name;
    rec.kind = seat.kind ?? null;
    rec.version_state = seat.version_state;
    rec.outdated_reasons = seat.outdated_reasons ?? [];
    rec.equivalence = false; rec.custom_client = seat.custom_client === true;
    rec.warm_state = seat.warm_state;
    rec.successor_ready = seat.successor_ready === true;
    rec.successor_due = seat.successor_due !== false;
    // Eager backfill for pre-fix state: a seat already done was
    // already notified at its closed_at.
    if (rec.status === 'done')
      rec.complete_notified_at ??= rec.closed_at ?? null;
    if (seatDone(seat)) {
      if (rec.status !== 'done') {
        rec.status = 'done';
        // Complete notice is once per seat per epoch, EVER
        // (Operator screenshot 2026-12-25 19:10 PST: epoch 10 HAL
        // closed posted twice in one minute). A seat that closes,
        // flaps not-done (warm handoff / stale presence), and
        // re-closes must not re-notify: status reopens for SLA
        // enforcement below, but complete_notified_at survives the
        // flap. Pre-fix persisted state has closed_at from the
        // first (already notified) close with no
        // complete_notified_at — backfill from it and suppress.
        rec.complete_notified_at ??= rec.closed_at ?? null;
        rec.closed_at = iso(now);
        if (!rec.complete_notified_at) {
          rec.complete_notified_at = iso(now);
          actions.push({ type: 'complete', agent: seat.agent,
            level: 'done',
            text: `Client epoch ${canonical.epoch}: @${seat.name} `
              + (seat.kind === 'hosted'
                ? 'closed — People Current (canonical hosted client).'
                : 'closed — People Current (canonical client)'
                  + ' + Warm'
                  + (seat.successor_ready
                    ? ' successor-ready.'
                    : ' (successor not yet due).')) });
          state.history = [...state.history,
            { at: iso(now), event: 'seat-done', seat: seat.name,
              epoch: canonical.epoch }].slice(-50);
        }
      }
      continue;
    }
    rec.status = ageMs >= policy.slaMs ? 'breached' : 'open';
    rec.first_behind_at ??= iso(now);
    rec.managed_by = seat.managed_by ?? null;
    if (updaterPending(seat)) {
      // Updater fault path: no DM to the seat, ever. Operator only,
      // at SLA breach, repeating on the breach cadence.
      if (ageMs >= policy.slaMs) {
        const breachCount = rec.levels_sent
          .filter(l => l.startsWith('updater-breach')).length;
        const nextAt = releasedMs + policy.slaMs
          + breachCount * policy.breachRepeatMs;
        if (now >= nextAt) {
          const level = `updater-breach-${breachCount + 1}`;
          rec.levels_sent.push(level);
          if (breachCount === 0) rec.breached_at = iso(now);
          actions.push({ type: 'dm', agent: 'operator', level,
            text: `Updater-managed seat ${seat.name} still `
              + `${seat.version_state} ${Math.round(ageMs / 60000)}m `
              + `after epoch ${canonical.epoch}`
              + (seat.outdated_reasons?.length
                ? ` (${seat.outdated_reasons.join(', ')})` : '')
              + '. The seat has not been asked to do anything. Check '
              + 'its host: journalctl -u roost-updater.service and '
              + '/var/lib/roost-updater/state.json.' });
        }
      }
      continue;
    }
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
          text: `@${seat.name} client-update SLA breached: epoch `
            + `${canonical.epoch}, still ${seat.version_state}`
            + (seat.outdated_reasons?.length
              ? ` (${seat.outdated_reasons.join(', ')})` : '')
            + `, warm=${seat.warm_state}. `
            + (seat.version_state === 'current'
              ? 'Client is Current; the gap is warm/successor. '
                + 'Re-park / ready the successor now; '
              : 'Fold/restart/register now; ')
            + 'relay automation escalates (HAL copied) until People '
            + 'reads Current + Warm.' });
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
        status: r.status, kind: r.kind ?? null,
        version_state: r.version_state,
        outdated_reasons: r.outdated_reasons,
        equivalence: false, custom_client: r.custom_client === true,
        managed_by: r.managed_by ?? null,
        warm_state: r.warm_state,
        successor_ready: r.successor_ready,
        successor_due: r.successor_due !== false,
        levels_sent: r.levels_sent, closed_at: r.closed_at,
        complete_notified_at: r.complete_notified_at ?? null,
        breached_at: r.breached_at }])) };
}

export function renderClientUpdateMarkdown(state) {
  if (!state) return '# Client update\n\nNo epoch tracked yet.\n';
  const rows = Object.values(state.seats ?? {}).map(r =>
    `| ${r.name} | ${r.status} | ${r.version_state}`
    + `${r.custom_client ? ' (CUSTOM CLIENT REFUSED)' : ''} | `
    + `${(r.outdated_reasons ?? []).join(', ') || '-'} | `
    + `${r.kind === 'hosted' ? 'hosted (no warm worker)'
        : `${r.warm_state}${r.successor_ready ? ' + successor'
            : r.successor_due === false
              ? ' (successor not yet due)' : ''}`} | `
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
