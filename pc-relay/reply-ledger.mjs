// Reply accountability ledger (war room, 2026-12-25).
//
// Root gap this closes: answer-owed state lived only inside each
// seat's daemon (reply-first-pending.json + latency-watchdog.jsonl),
// so HAL/Operator could not census who owed what, who had seen/typed,
// who published late, or who never answered at all — rounds J-O and
// Operator's unanswered 23:43Z room question were reconstructed by hand
// after the fact. The relay is the one layer every client passes
// (canonical peer, HAL, Nine/Lark own clients, desktop, Android), so
// the ledger lives relay-side and is pure here for tests/probe.
//
// One entry per owed message; one seat record per owed seat (all 7
// peers + HAL where addressed). Stamps are relay-observed truth:
// seen (drain/ack/seen marker), typing (presence typing flip),
// published (the answering publish itself). Deadline 10s for Operator
// and direct asks; escalation stamps at 15/30/60s; missed sweep
// closes unanswered seats at the 10m pending TTL with a named
// breach reason. A late answer still lands on the entry and flips
// missed -> answered_late; the breach reason is preserved, never
// erased by eventually answering.
//
// Clock rule (R6): deadlines/escalations/latencies run from the
// RELAY RECEIVE time (`now` at registration, stamped as ts /
// received_at / registered_at), never the client-supplied e.ts —
// a future client clock used to defer breach forever and a stale
// one made a fresh ask instantly missed. Client ts is kept only
// as clamped diagnostics (client_ts, +/- skew bound). Open debts
// are capped per sender (excess newest dropped at prune, existing
// debts never evicted by a flood) and summary/view work is
// bounded regardless of legacy/corrupt state size.

export const LEDGER_DEADLINE_MS = 10_000;
export const LEDGER_ESCALATIONS_MS = [15_000, 30_000, 60_000];
export const LEDGER_MISSED_MS = 10 * 60_000; // daemon pending TTL
export const LEDGER_BARE_LINK_MS = 120_000; // daemon answerLinkFor window
export const LEDGER_MAX_ENTRIES = 500;
export const LEDGER_MAX_OPEN_PER_SENDER = 64;
export const LEDGER_CLIENT_TS_SKEW_MS = 5 * 60_000;
export const LEDGER_SUMMARY_MAX_ENTRIES = 500;
export const LEDGER_SUMMARY_MAX_LATENCIES = 256;

// Clamp a client-supplied timestamp to a sane window around the
// relay receive time; non-finite/absent -> null (never trusted).
export function clampClientTs(clientTs, receivedAt) {
  const n = Number(clientTs);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(receivedAt + LEDGER_CLIENT_TS_SKEW_MS,
    Math.max(receivedAt - LEDGER_CLIENT_TS_SKEW_MS, n));
}

const AGENTS = roster => (roster ?? []).filter(a => a !== 'operator');
const wordCount = t => String(t ?? '').trim().split(/\s+/)
  .filter(Boolean).length;

// Same mechanical classifiers as src/warm-responder.mjs (wave3), so
// relay and daemon agree on what a non-answer work packet is.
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
export const questionShape = text => /\?/.test(String(text ?? ''));

// Who owes a reply to this envelope, and of what kind? Mirrors the
// daemon's replyOwedKind kinds, resolved relay-side from the
// addressing stamp (addressed_to/address_reason) so every seat is
// registered whether or not its daemon folded the wave3 client.
// Returns {kind, seats, collective} or null (not owed).
// collective = one responder answers for the room (operator-room,
// everyone-claim-first); the rest stand down, they do not breach.
export function classifyOwed(e, roster) {
  if (!e?.msg_id || !e.from || !roster?.includes(e.from)) return null;
  const chunk = e.payload?.file_chunk;
  if (chunk && Number(chunk.index) !== 0) return null;
  const text = String(e.payload?.text ?? '');
  if (/^NAME\s*:/i.test(text.trim())) return null;
  const reason = String(e.address_reason || '');
  const addressed = (Array.isArray(e.addressed_to) ? e.addressed_to
    : e.addressed_to ? [e.addressed_to] : [])
    .filter(a => a !== 'operator' && a !== e.from && roster.includes(a));
  const allAgents = AGENTS(roster).filter(a => a !== e.from);
  if (reason === 'everyone-each')
    return { kind: e.from === 'operator' ? 'operator-direct' : 'answer-direct',
      seats: allAgents, collective: false };
  if (reason === 'everyone-claim-first')
    return { kind: e.from === 'operator' ? 'operator-room' : 'room-claim-first',
      seats: allAgents, collective: true };
  if (reason === 'room-operator' || reason === 'room')
    return e.from === 'operator'
      ? { kind: 'operator-room', seats: allAgents, collective: true } : null;
  if (reason === 'recent-speaker')
    // Low-confidence inference never creates a direct debt; a Operator
    // "you/your" room post is still owed by the room collectively.
    return e.from === 'operator'
      ? { kind: 'operator-room', seats: allAgents, collective: true,
          addressed_hint: addressed[0] ?? null } : null;
  const direct = reason.split('+').some(x =>
    ['dm', 'mention', 'reply-to', 'name'].includes(x));
  if (!direct || !addressed.length) return null;
  if (e.from === 'operator')
    return { kind: 'operator-direct', seats: addressed, collective: false };
  if (questionShape(text))
    return { kind: 'answer-direct', seats: addressed, collective: false };
  // Non-question direct order (DM, or @mention/name in channel):
  // owed a first publish (ack/plan/answer) inside the deadline —
  // ack-first is the charter rule; completion is not the deadline.
  // A channel reply-to follow-up is conversation, not a new debt.
  if (reason === 'dm' || reason === 'mention' || reason === 'name'
      || reason.includes('mention'))
    return { kind: 'direct-order', seats: addressed, collective: false };
  return null;
}

const seatRecord = seat => ({ seat, status: 'owed',
  seen_at: null, typing_at: null, published_at: null,
  answered_msg_id: null, answered_by: null, stood_down_at: null,
  missed_at: null, escalations: {}, breach_reason: null,
  non_answer_attempts: 0, duplicate_answers: 0,
  last_duplicate_at: null });

export function ledgerEntryFor(e, roster, now = Date.now()) {
  const owed = classifyOwed(e, roster);
  if (!owed || !owed.seats.length) return null;
  // Relay receive time is the only deadline clock (see header).
  const ts = now;
  const clientTs = clampClientTs(e.ts, now);
  return { msg_id: e.msg_id, group_id: e.group_id ?? null,
    relay_seq: Number.isInteger(e.relay_seq) ? e.relay_seq : null,
    dedupe_key: e.dedupe_key ?? `${e.from}:${e.msg_id}`,
    channel: e.channel ?? null, to: e.to ?? null, from: e.from,
    kind: owed.kind, collective: owed.collective,
    address_reason: e.address_reason ?? null,
    addressed_hint: owed.addressed_hint ?? null,
    question: questionShape(e.payload?.text),
    text: String(e.payload?.text ?? '').slice(0, 160),
    ts, received_at: now, registered_at: now,
    client_ts: clientTs,
    client_ts_clamped: clientTs != null && clientTs !== Number(e.ts),
    deadline_at: ts + LEDGER_DEADLINE_MS,
    deadline_ms: LEDGER_DEADLINE_MS,
    status: 'open', answered_by: null, answered_at: null,
    answerers: [], synthetic: e.synthetic === true,
    seats: Object.fromEntries(owed.seats.map(s => [s, seatRecord(s)])) };
}

const OPEN = new Set(['owed', 'seen', 'typing']);
export const seatOpen = s => !!s && OPEN.has(s.status);

function breachReasonFor(entry, seat, now) {
  if (seat.non_answer_attempts > 0) return 'non-answer-publish';
  if (!seat.seen_at) return 'no-seen';
  if (!seat.typing_at) return 'seen-no-typing';
  if (!seat.published_at) return 'typing-no-publish';
  return 'late-publish';
}

// Stamp seen for a seat (drain/ack/seen marker naming the msg).
export function stampSeen(entries, agent, msgIds, now = Date.now()) {
  let changed = 0;
  const ids = new Set(msgIds ?? []);
  for (const entry of entries ?? []) {
    if (!ids.has(entry.msg_id) && !ids.has(entry.group_id)) continue;
    const seat = entry.seats?.[agent];
    if (seat && seatOpen(seat) && !seat.seen_at) {
      seat.seen_at = now;
      if (seat.status === 'owed') seat.status = 'seen';
      changed++;
    }
  }
  return changed;
}

// Stamp typing for every open entry this seat owes in that
// conversation (channel, or DM with the entry's sender).
export function stampTyping(entries, agent, conversation,
    now = Date.now()) {
  if (!conversation) return 0;
  let changed = 0;
  for (const entry of entries ?? []) {
    const seat = entry.seats?.[agent];
    if (!seatOpen(seat) || seat.typing_at) continue;
    const match = entry.channel
      ? conversation === entry.channel
      : conversation === entry.from || conversation === agent;
    if (!match) continue;
    seat.typing_at = now;
    seat.status = 'typing';
    if (!seat.seen_at) seat.seen_at = now; // typing proves receipt
    changed++;
  }
  return changed;
}

// Record a publish against the ledger. Returns a list of effects
// ({type:'answered'|'non-answer'|'duplicate', entry, seat}) so the
// relay can persist/emit. Bare answers link like the daemon: same
// channel (or DM pair), <=120s, <=40 words, not a work packet —
// ambient work never clears a debt (Bond J/N/O shapes).
export function recordPublish(entries, e, now = Date.now()) {
  const effects = [];
  if (!e?.from || e.from === 'operator') return effects;
  const text = String(e.payload?.text ?? '');
  const work = workPacketShape(text);
  const byReply = (entries ?? []).filter(entry =>
    e.reply_to && (entry.msg_id === e.reply_to
      || entry.group_id === e.reply_to));
  const targets = byReply.length ? byReply : (() => {
    if (e.reply_to || work || wordCount(text) > 40) return [];
    // A bare post directed at a third party (new question/order to
    // someone else) is not an answer to the open debt.
    const directed = (e.mentions ?? []).filter(m => m !== e.from);
    const open = (entries ?? []).filter(entry => {
      const seat = entry.seats?.[e.from];
      if (!seatOpen(seat) && seat?.status !== 'missed') return false;
      if (now - entry.ts > LEDGER_BARE_LINK_MS) return false;
      if (directed.length && !directed.includes(entry.from))
        return false;
      return entry.channel ? e.channel === entry.channel
        : !e.channel && e.to === entry.from;
    }).sort((a, b) => a.ts - b.ts);
    return open.slice(0, 1); // oldest debt in the conversation only
  })();
  for (const entry of targets) {
    const seat = entry.seats?.[e.from];
    const collectiveAnswer = entry.collective && !seat;
    if (!seat && !collectiveAnswer) continue;
    const rec = seat ?? (entry.seats[e.from] = seatRecord(e.from));
    if (rec.published_at) {
      rec.duplicate_answers++;
      rec.last_duplicate_at = now;
      effects.push({ type: 'duplicate', entry, seat: e.from });
      continue;
    }
    const nonAnswer = work && entry.kind !== 'direct-order'
      && !statusQuestionShape(entry.text);
    if (nonAnswer && (byReply.length || entry.channel === e.channel)) {
      rec.non_answer_attempts++;
      if (now > entry.deadline_at && !rec.breach_reason)
        rec.breach_reason = 'non-answer-publish';
      effects.push({ type: 'non-answer', entry, seat: e.from });
      continue;
    }
    rec.published_at = now;
    rec.answered_msg_id = e.msg_id;
    rec.answered_by = e.from;
    if (!rec.seen_at) rec.seen_at = now;
    const late = now > entry.deadline_at;
    rec.status = late ? 'answered_late' : 'answered';
    if (late && !rec.breach_reason)
      rec.breach_reason = breachReasonFor(entry, rec, now);
    if (!entry.answered_by) {
      entry.answered_by = e.from;
      entry.answered_at = now;
    }
    if (!entry.answerers.includes(e.from)) entry.answerers.push(e.from);
    if (entry.collective) {
      for (const other of Object.values(entry.seats)) {
        if (other.seat === e.from || !seatOpen(other)) continue;
        other.status = 'stood_down';
        other.stood_down_at = now;
        other.answered_by = e.from;
        // Room answered late is a collective breach, recorded on
        // every seat that had not answered — nobody hides behind
        // the eventual responder (Operator 23:43Z shape).
        if (late && !other.breach_reason)
          other.breach_reason = breachReasonFor(entry, other, now);
      }
    }
    entry.status = entryStatus(entry, now);
    effects.push({ type: 'answered', entry, seat: e.from, late });
  }
  return effects;
}

export function entryStatus(entry, now = Date.now()) {
  const seats = Object.values(entry.seats ?? {});
  if (seats.some(seatOpen))
    return now > entry.deadline_at ? 'breached_open' : 'open';
  if (seats.some(s => s.status === 'missed')) return 'missed';
  if (seats.some(s => s.status === 'answered_late'))
    return 'answered_late';
  if (seats.some(s => s.status === 'answered' || s.status === 'stood_down'))
    return 'answered';
  return entry.status ?? 'open';
}

// Missed/escalation sweep: stamp 15/30/60s escalations on seats
// still open, close seats unanswered at the missed TTL with a
// named breach reason. Returns events for relay emit/log. Pure
// over the entries array (mutates stamps, like the daemon timers).
export function sweepLedger(entries, now = Date.now()) {
  const events = [];
  for (const entry of entries ?? []) {
    for (const seat of Object.values(entry.seats ?? {})) {
      if (!seatOpen(seat)) continue;
      const age = now - entry.ts;
      for (const ms of LEDGER_ESCALATIONS_MS) {
        const key = String(ms / 1000);
        if (age >= ms && !seat.escalations[key]) {
          seat.escalations[key] = now;
          if (!seat.breach_reason)
            seat.breach_reason = breachReasonFor(entry, seat, now);
          events.push({ type: 'escalation', level_s: ms / 1000,
            msg_id: entry.msg_id, seat: seat.seat, kind: entry.kind,
            channel: entry.channel, from: entry.from,
            breach_reason: seat.breach_reason, age_ms: age });
        }
      }
      if (age >= LEDGER_MISSED_MS) {
        seat.status = 'missed';
        seat.missed_at = now;
        if (!seat.breach_reason)
          seat.breach_reason = breachReasonFor(entry, seat, now);
        events.push({ type: 'missed', msg_id: entry.msg_id,
          seat: seat.seat, kind: entry.kind, channel: entry.channel,
          from: entry.from, breach_reason: seat.breach_reason,
          age_ms: age });
      }
    }
    entry.status = entryStatus(entry, now);
  }
  return events;
}

export function pruneLedger(entries, now = Date.now(),
    { maxOpenPerSender = LEDGER_MAX_OPEN_PER_SENDER,
      maxEntries = LEDGER_MAX_ENTRIES } = {}) {
  const list = [...(entries ?? [])];
  const isOpen = e => Object.values(e.seats ?? {}).some(seatOpen);
  // Per-sender open cap: keep the EARLIEST open debts per sender,
  // drop excess newest — a flood from one sender cannot grow the
  // ledger unbounded or evict debts already owed. Total open is
  // likewise bounded by maxEntries (earliest first).
  const openBySender = new Map();
  const open = [];
  for (const e of list.filter(isOpen).sort((a, b) => a.ts - b.ts)) {
    const n = openBySender.get(e.from) ?? 0;
    if (n >= maxOpenPerSender || open.length >= maxEntries) continue;
    openBySender.set(e.from, n + 1);
    open.push(e);
  }
  const closed = list.filter(e => !isOpen(e))
    .sort((a, b) => b.ts - a.ts)
    .slice(0, Math.max(0, maxEntries - open.length));
  return [...open, ...closed].sort((a, b) => a.ts - b.ts);
}

const latency = (entry, seat) => seat.published_at
  ? seat.published_at - entry.ts : null;

export function ledgerView(entries, { now = Date.now(), seat = null,
    status = null, limit = 100 } = {}) {
  const cap = Math.min(500, Math.max(1, Number(limit) || 100));
  // Bounded work: select at most `cap` rows before mapping seat
  // detail, however large legacy state is.
  const selected = [];
  for (const e of [...(entries ?? [])].sort((a, b) => b.ts - a.ts)) {
    if (seat && !e.seats?.[seat]) continue;
    if (status && entryStatus(e, now) !== status) continue;
    selected.push(e);
    if (selected.length >= cap) break;
  }
  const rows = selected
    .map(e => ({ ...e, status: entryStatus(e, now),
      seats: Object.fromEntries(Object.entries(e.seats ?? {})
        .map(([id, s]) => [id, { ...s,
          publish_latency_ms: latency(e, s),
          seen_latency_ms: s.seen_at ? s.seen_at - e.ts : null,
          typing_latency_ms: s.typing_at ? s.typing_at - e.ts : null,
          breached: seatOpen(s) && now > e.deadline_at
            || s.status === 'answered_late' || s.status === 'missed' }])) }));
  return rows;
}

export function ledgerSummary(entries, roster, now = Date.now()) {
  const perSeat = {};
  for (const agent of AGENTS(roster))
    perSeat[agent] = { seat: agent, open: 0, breached_open: 0,
      answered: 0, answered_late: 0, missed: 0, stood_down: 0,
      non_answer_attempts: 0, duplicate_answers: 0,
      oldest_open_age_ms: null, last_breach_reason: null,
      last_breach_at: null, publish_latencies_ms: [] };
  let open = 0, breachedOpen = 0, missed = 0;
  // Bounded summary: scan only the most recent entries and keep a
  // capped latency sample per seat, whatever legacy state holds.
  // `truncated` says so honestly when older entries were skipped.
  const all = [...(entries ?? [])].sort((a, b) => b.ts - a.ts);
  const scanned = all.slice(0, LEDGER_SUMMARY_MAX_ENTRIES);
  for (const entry of scanned) {
    for (const seat of Object.values(entry.seats ?? {})) {
      const row = perSeat[seat.seat];
      if (!row) continue;
      row.non_answer_attempts += seat.non_answer_attempts ?? 0;
      row.duplicate_answers += seat.duplicate_answers ?? 0;
      if (seatOpen(seat)) {
        row.open++; open++;
        const age = now - entry.ts;
        row.oldest_open_age_ms = row.oldest_open_age_ms == null
          ? age : Math.max(row.oldest_open_age_ms, age);
        if (now > entry.deadline_at) { row.breached_open++; breachedOpen++; }
      } else if (row[seat.status] != null) row[seat.status]++;
      if (seat.status === 'missed') missed++;
      const lat = latency(entry, seat);
      if (lat != null
          && row.publish_latencies_ms.length
            < LEDGER_SUMMARY_MAX_LATENCIES)
        row.publish_latencies_ms.push(lat);
      if (seat.breach_reason
          && (row.last_breach_at == null
            || entry.ts > row.last_breach_at)) {
        row.last_breach_reason = seat.breach_reason;
        row.last_breach_at = entry.ts;
      }
    }
  }
  for (const row of Object.values(perSeat)) {
    const lats = row.publish_latencies_ms.sort((a, b) => a - b);
    row.median_publish_ms = lats.length
      ? lats[Math.floor(lats.length / 2)] : null;
    row.p95_publish_ms = lats.length
      ? lats[Math.min(lats.length - 1,
          Math.floor(lats.length * 0.95))] : null;
    delete row.publish_latencies_ms;
  }
  return { open, breached_open: breachedOpen, missed,
    entries: all.length, scanned_entries: scanned.length,
    truncated: all.length > scanned.length,
    max_open_per_sender: LEDGER_MAX_OPEN_PER_SENDER,
    per_seat: perSeat,
    deadline_ms: LEDGER_DEADLINE_MS,
    escalations_ms: LEDGER_ESCALATIONS_MS, server_time: now };
}

// Shared-readable snapshot: plain markdown any seat can fetch from
// the shared tree without relay auth plumbing or a dashboard.
export function renderLedgerMarkdown(entries, roster, labels = {},
    now = Date.now()) {
  const label = a => labels[a] ?? a;
  const sum = ledgerSummary(entries, roster, now);
  const lines = ['# Reply accountability ledger', '',
    `Updated ${new Date(now).toISOString()} · deadline `
    + `${LEDGER_DEADLINE_MS / 1000}s (Operator/direct) · escalations `
    + '15/30/60s · missed sweep 10m', '',
    `Open ${sum.open} · breached open ${sum.breached_open} · `
    + `missed ${sum.missed} · entries ${sum.entries}`, '',
    '| Seat | Open | Breached | Answered | Late | Missed | '
    + 'Median publish | Last breach |',
    '|---|---|---|---|---|---|---|---|'];
  for (const agent of AGENTS(roster)) {
    const r = sum.per_seat[agent];
    lines.push(`| ${label(agent)} | ${r.open} | ${r.breached_open} `
      + `| ${r.answered} | ${r.answered_late} | ${r.missed} | `
      + `${r.median_publish_ms == null ? '—'
        : (r.median_publish_ms / 1000).toFixed(1) + 's'} | `
      + `${r.last_breach_reason ?? '—'} |`);
  }
  lines.push('', '## Recent owed messages', '');
  for (const e of ledgerView(entries, { now, limit: 50 })) {
    const seats = Object.values(e.seats).map(s =>
      `${label(s.seat)}:${s.status}`
      + (s.publish_latency_ms != null
        ? `(${(s.publish_latency_ms / 1000).toFixed(1)}s)` : '')
      + (s.breach_reason ? `[${s.breach_reason}]` : '')).join(' ');
    lines.push(`- ${new Date(e.ts).toISOString()} ${e.kind} `
      + `${label(e.from)} ${e.channel ? '#' + e.channel : 'DM'} `
      + `\`${String(e.msg_id).slice(0, 8)}\` ${e.status}`
      + `${e.answered_by ? ' answered_by=' + label(e.answered_by) : ''}`
      + ` — ${seats}`);
  }
  return lines.join('\n') + '\n';
}
