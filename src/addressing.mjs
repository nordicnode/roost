// Addressed-to inference (2026-12-24, slice-addressing-context).
// Incident: Lark posted `NAME:Lark` in #chat; 21s later Operator said
// "Took you long enough to get here." — obviously to Lark. Nine and
// HAL both read it as addressed to them and Nine replied. Causes:
// desktop fanout copies were literally `to:<each agent>`, Operator
// channel posts with no mention were priority wake for everyone,
// and wake lines stripped reply_to + recent context so "you" had
// no antecedent in what agents actually read.
//
// Addressed-to is metadata, not vibes (Nord, collab
// roost-dev/addressing-context.md). Rank signals strongest first;
// only the top tier present wakes as addressed, everyone else gets
// wake_action:'observe' + do_not_reply (ambient/coalesced, heartbeat
// digest — silence means seen):
//   1. DM recipient, @mention, @everyone (claim-first: one responder)
//   2. reply_to parent author (thread continuity, explicit)
//   3. Bare-name vocative ("Lark — ...", "hey Lark,") without a ping
//   4. Second-person pronoun + most recent other speaker in the same
//      channel within 5 minutes (the Lark case; medium confidence:
//      inferred-to-me is claim-first, inferred-to-other is observe)
//   5. No signal: Operator in a channel = room, claim-first (exactly one
//      first responder, arbitrated by relay claim reply:<group|msg>);
//      peer chatter = room, observe/coalesce as before.
// `NAME:<name>` is a self-announcement: addressed to nobody.
// A channel envelope's `to` is NEVER addressing evidence (legacy
// fanout copies addressed every recipient); only a DM's `to` is.
//
// Standalone clients (peer/agent-peer.mjs, hal-listener.mjs,
// src/hosted-client.mjs) inline inferAddressing/contextOf because
// they deploy as single files; keep them in sync with this module.
import { effectiveChannel } from './channels.mjs';
import { mentionsOf, DISPLAY_NAMES } from './mentions.mjs';

export const ADDRESS_NAMES = { operator: 'Operator', HAL: 'HAL', ...DISPLAY_NAMES };
const NAME_TO_ID = new Map(Object.entries(ADDRESS_NAMES)
  .map(([id, name]) => [name.toLowerCase(), id]));
export const RECENT_SPEAKER_MS = 5 * 60_000;
export const ROOM_REROUTE_MS = 30_000;

// One address-list parser (UX/CLI review F8/F20, PR-3): the old
// vocative regex existed in three copies and all three were wrong
// the same ways — "Ten-minute warning:" backtracked to Ten + "-",
// "Wren, Lark: can you two pair…?" addressed only Wren, and
// "Lark and Wren please review" addressed only Lark. This is the
// canonical grammar; pc-relay/relay.mjs carries an inline copy
// (single-file deploy) and table tests pin both layers to it.
//
//   ^(?:hey|hi|yo)? NAME ((?:,|and|&) NAME)* (?:[:,—–]| - | please)
//
// NAME is a roster display name as a whole token: a hyphenated
// token ("Ten-minute") is not the name Ten, and a possessive
// ("Wren's patch…") is a subject, not a vocative. A name list with
// no terminator ("Lark and Wren are…") is likewise a subject and
// addresses nobody. `roster` may be omitted (default names), an
// array of ids (display names + id local-parts resolve), a
// name->id Map, or an id->name object.
function addressNameMap(roster) {
  if (!roster) return NAME_TO_ID;
  if (roster instanceof Map) return new Map([...roster.entries()]
    .map(([name, id]) => [String(name).toLowerCase(), id]));
  if (Array.isArray(roster)) {
    const m = new Map();
    for (const id of roster) {
      if (ADDRESS_NAMES[id]) m.set(ADDRESS_NAMES[id].toLowerCase(), id);
      m.set(String(id).toLowerCase(), id);
      m.set(String(id).split('@')[0].toLowerCase(), id);
    }
    return m;
  }
  return new Map(Object.entries(roster)
    .map(([id, name]) => [String(name).toLowerCase(), id]));
}
export function parseAddressees(text, roster = null) {
  const names = addressNameMap(roster);
  let rest = String(text ?? '').trimStart();
  rest = rest.replace(/^(?:hey|hi|yo)\b[,\s]*/i, '');
  const out = [];
  for (;;) {
    // Whole token incl. hyphenated parts, so Ten-minute != Ten.
    const tok = /^@?([A-Za-z][A-Za-z0-9_-]*)/.exec(rest);
    if (!tok) return [];
    const id = names.get(tok[1].toLowerCase());
    if (!id) return [];
    rest = rest.slice(tok[0].length);
    // Possessive subject ("Wren's …"), never a vocative.
    if (/^['’]s\b/i.test(rest)) return [];
    if (!out.includes(id)) out.push(id);
    // Separator to another name: ", Lark", " and Lark", " & Lark",
    // Oxford ", and Lark". Only when a roster name actually
    // follows — otherwise the comma is the terminator below.
    const sep = /^\s*(?:,\s*(?:(?:and|&)\s+)?|(?:and|&)\s+)/i.exec(rest);
    if (sep) {
      const next = /^@?([A-Za-z][A-Za-z0-9_-]*)/.exec(rest.slice(sep[0].length));
      if (next && names.has(next[1].toLowerCase())) {
        rest = rest.slice(sep[0].length);
        continue;
      }
    }
    break;
  }
  // Terminator: colon/comma/dash vocative punctuation, a spaced
  // hyphen, or "please" (optionally after a comma).
  if (!/^(?:\s*[:,—–]|\s+-\s+|\s+please\b|\s*,\s*please\b)/i.test(rest))
    return [];
  return out;
}

// Room router ranking (F5): one responder, not eight claim-first
// wakes. Warm seats first (a cold wake is the minute), then the
// lane owner for the channel/project, then least loaded, then
// whoever was routed to least recently, then roster order.
// seats: [{id, warm, lane_owner|laneOwner, load, last_routed_at}]
export function rankRoomCandidates(seats, { exclude = [] } = {}) {
  const skip = new Set(exclude);
  return (seats || [])
    .map((s, i) => ({ ...s, _i: i }))
    .filter(s => s.id && !skip.has(s.id) && !s.benched && !s.blind)
    .sort((a, b) =>
      (Number(!!b.warm) - Number(!!a.warm))
      || (Number(!!(b.lane_owner ?? b.laneOwner))
        - Number(!!(a.lane_owner ?? a.laneOwner)))
      || ((Number(a.load) || 0) - (Number(b.load) || 0))
      || ((Number(a.last_routed_at) || 0)
        - (Number(b.last_routed_at) || 0))
      || (a._i - b._i))
    .map(({ _i, ...s }) => s);
}
export const pickRoomResponder = (seats, opts) =>
  rankRoomCandidates(seats, opts)[0]?.id ?? null;

const textOf = m => String(m?.payload?.text ?? m?.text ?? '');
const tsOf = m => Number(m?.ts) || 0;
// Reply-to type guard (slice 106): reply_to is a parent id string
// or nothing. A truthy non-string ({}, [], 42, true) used to enter
// inferAddressing's reply branch, never match a parent, and return
// reply-to-unknown/observe before the name/recent/room signals —
// and was copied verbatim into wake/context/inbox. Read it only
// through replyToOf: string as-is ('' included), else null.
// Type-only: whitespace/oversized strings keep current behaviour.
export const replyToOf = m =>
  typeof m?.reply_to === 'string' ? m.reply_to : null;

// Last few same-channel messages before m, oldest first, trimmed for
// a wake line / poll annotation: the antecedent for "you" must ride
// with the message, not live only in a channel scrollback.
export function contextOf(m, recent = [], n = 3) {
  const channel = effectiveChannel(m);
  // DM context is the last turns of THAT pair only (both directions),
  // never channel chatter; channel context is same-channel only.
  const pair = !channel && m?.from && m?.to
    ? new Set([m.from, m.to]) : null;
  if (!channel && !pair) return [];
  return (recent || [])
    .filter(r => r && r.msg_id !== m?.msg_id
      && (channel ? effectiveChannel(r) === channel
        : !effectiveChannel(r) && pair.has(r.from) && pair.has(r.to))
      && (!tsOf(m) || !tsOf(r) || tsOf(r) <= tsOf(m)))
    .slice(-n)
    .map(r => ({ from: r.from ?? null, to: r.to ?? null,
      channel: effectiveChannel(r),
      msg_id: r.msg_id ?? null,
      group_id: r.group_id ?? null, ts: r.ts ?? null,
      reply_to: replyToOf(r),
      text: textOf(r).slice(0, 160) }));
}

// Relay claim key arbitrating the ONE first response to a room /
// claim-first message. Canonical on group_id: fanout copies of one
// logical message carry distinct msg_ids but one group_id, and a
// reply may name either.
export const replyClaimKey = m =>
  `reply:${m?.group_id || m?.msg_id || ''}`;


// @everyone semantics (Operator 2026-12-25 13:48 PST: "@everyone but
// only a few replied"): @everyone addresses EACH agent individually
// — every agent replies/confirms claim_free, no shared claim race
// silencing losers. Claim-first only where one responder is the
// logical ask: a singular volunteer ("who can...", "someone...").
// Explicit each/all/confirm wording always wins over volunteer words.
export function everyoneClaimFirst(text) {
  const t = String(text ?? '').toLowerCase();
  if (/\b(each|every agent|all of you|confirm|report back|your own)\b/.test(t)) return false;
  return /\b(who can|who wants|who is able|someone|anyone|anybody|one of you|first to|volunteer)\b/.test(t);
}

export function inferAddressing(m, me, recent = []) {
  const channel = effectiveChannel(m);
  const text = textOf(m).trim();
  const done = (addressed_to, reason, wake_action, confidence = 'high') => ({
    addressed_to,
    addressed_me: Array.isArray(addressed_to)
      ? addressed_to.includes(me) : addressed_to === me,
    address_reason: reason, address_basis: reason, wake_action,
    do_not_reply: wake_action === 'observe',
    confidence, address_confidence: confidence,
    priority: wake_action === 'observe' ? 'normal' : 'priority',
  });
  if (!m || m.from === me) return done(null, 'own', 'observe');
  // System notices (2026-12-25 root fix): relay automation
  // (jobs-enf/forge-deadline/client-update) is not a replyable
  // recipient — reply to a system DM 403'd unknown recipient and
  // workers posted fallback acks in #roost-dev. Mechanical notice:
  // the addressed seat sees it at priority and acts via job/forge
  // verbs, never a chat reply. Beats any relay stamp (old relays
  // stamped these 'dm' claim-free reply).
  if (m.from === 'system') {
    const men = mentionsOf(m);
    const addressed = channel
      ? (men.everyone ? 'room'
        : men.mentions.length === 1 ? men.mentions[0]
        : men.mentions.length ? men.mentions : 'room')
      : (m.to ?? null);
    const r = done(addressed, 'system-notice', 'observe');
    return { ...r, priority: r.addressed_me ? 'priority' : 'normal' };
  }
  // Relay-stamped addressing wins over local inference (Ten/Muse:
  // resolve server-side reply-to > @mention/name > DM peer, stamp
  // addressed_to + basis + confidence; wake only the addressed).
  // Recent-speaker stamps are low confidence: claim-first for the
  // inferred person, observe for everyone else, never a direct wake.
  if (m.address_reason && 'addressed_to' in m) {
    const to = m.addressed_to, reason = String(m.address_reason);
    const conf = ['high','medium','low'].includes(m.address_confidence)
      ? m.address_confidence : 'medium';
    const mine = Array.isArray(to) ? to.includes(me) : to === me;
    if (mine) return done(to, reason,
      // Compound relay reasons ('reply-to+mention', Operator tag
      // 2026-12-25) are still direct: any direct part wins, else
      // a Operator @HAL downgrades to claim-first and duplicate
      // suppression eats the tag while the claimer never replies.
      reason.split('+').some(p =>
        ['dm','mention','reply-to','name','everyone','everyone-each',
          'room-routed'].includes(p))
        ? 'reply' : 'claim-first', conf);
    if (to === 'room' && (reason === 'everyone' || reason === 'everyone-each')) {
      // Per-seat: @everyone addresses me individually (see above).
      const r = done(me, 'everyone', everyoneClaimFirst(text) && reason !== 'everyone-each' ? 'claim-first' : 'reply', conf);
      return { ...r, priority: 'mention' };
    }
    if (to === 'room' && reason === 'everyone-claim-first')
      return { ...done(to, reason, 'claim-first', conf), priority: 'mention' };
    if (to === 'room') return done(to, reason,
      ['room-operator','reply-to-unknown'].includes(reason)
        && m.from === 'operator'
        ? 'claim-first' : 'observe', conf);
    return done(to ?? null, reason, 'observe', conf);
  }
  if (!channel) { // DM: `to` is the addressing, and only here
    return m.to === me ? done(me, 'dm', 'reply')
      : done(m.to ?? null, 'dm-other', 'observe');
  }
  if (/^NAME\s*:/i.test(text)) return done(null, 'name-announce', 'observe');
  const men = mentionsOf(m);
  // Reply-to parent author FIRST (Operator 2026-12-25 15:57 PST:
  // "Replying to an agent doesn't ping it"): a reply pings its
  // parent author even when the text mentions someone else — the
  // old mention-other branch returned observe for the parent
  // before reply_to was ever checked, and a parent outside the
  // local recent pool (60) was reply-to-unknown. Composer/relay
  // reply_to_from hint carries the author when the parent itself
  // is out of pool; relay also adds the author to mentions.
  const replyTo = replyToOf(m);
  if (replyTo && !men.everyone) {
    const parent = (recent || []).find(r => r
      && (r.msg_id === replyTo || r.group_id === replyTo));
    const parentFrom = parent?.from
      || (typeof m.reply_to_from === 'string' ? m.reply_to_from : null);
    if (parentFrom && parentFrom !== m.from) {
      const extra = men.mentions.filter(id => id !== parentFrom);
      const addressed = extra.length ? [parentFrom, ...extra] : parentFrom;
      const reason = extra.length ? 'reply-to+mention' : 'reply-to';
      return addressed === me || (Array.isArray(addressed)
        && addressed.includes(me))
        ? done(addressed, reason, 'reply')
        : done(addressed, reason, 'observe');
    }
    if (!parent && !parentFrom && !men.mentions.includes(me))
      return done(null, 'reply-to-unknown',
        m.from === 'operator' ? 'claim-first' : 'observe', 'low');
  }
  if (men.mentions.includes(me)) return done(me, 'mention', 'reply');
  if (men.everyone) {
    const cf = everyoneClaimFirst(text);
    const r = done(cf ? 'room' : me, 'everyone', cf ? 'claim-first' : 'reply');
    return { ...r, priority: 'mention' };
  }
  if (men.mentions.length)
    return done(men.mentions, 'mention-other', 'observe');
  // Bare-name vocative list at the start: "Lark —", "hey Lark,",
  // "Wren, Lark:", "Lark and Wren please" (parseAddressees, F8).
  const vocIds = parseAddressees(text).filter(id => id !== m.from);
  if (vocIds.length) {
    const addressed = vocIds.length === 1 ? vocIds[0] : vocIds;
    return vocIds.includes(me) ? done(addressed, 'name', 'reply')
      : done(addressed, 'name-other', 'observe');
  }
  // Second person + recent speaker: "Took you long enough" right
  // after Lark's arrival is to Lark, whoever else can see it.
  if (/\byou(?:'re|'ve|'ll)?\b|\byour(?:s|self)?\b/i.test(text)
      && !/\byou\s+(?:all|guys|lot)\b/i.test(text)) {
    const prior = [...(recent || [])].reverse().find(r => r
      && r.msg_id !== m.msg_id && r.from && r.from !== m.from
      && effectiveChannel(r) === channel
      && (!tsOf(m) || !tsOf(r)
        || (tsOf(m) - tsOf(r) >= 0
          && tsOf(m) - tsOf(r) <= RECENT_SPEAKER_MS)));
    if (prior)
      return prior.from === me
        ? done(me, 'recent-speaker', 'claim-first', 'low')
        : done(prior.from, 'recent-speaker-other', 'observe', 'low');
  }
  // No signal. Operator talking to the room still gets exactly one
  // first responder (claim-first), not a pile-on and not silence.
  return m.from === 'operator'
    ? done('room', 'room-operator', 'claim-first', 'medium')
    : done('room', 'room', 'observe', 'medium');
}

// Bare-send bypass (Operator 2026-12-25 13:24 PST): Operator replied to
// Nine "Did it come back with the warm worker?" — addressed_to Nine,
// wake observe for everyone else. Lark answered 10s later with a
// bare channel send (no reply_to), so claimFirstReplyGate, which
// only inspected reply_to, never fired. A bare, unclaimed,
// undirected channel send inside the addressee's 60s first-shot
// window is treated as answering that Operator post and held.
// Exempt: reply_to (gate handles it), claimed/proactive sends
// (claim_ids), sends directed at someone other than Operator/the
// addressee, and once the addressee has answered. Per-seat (R6
// wave5, mirrored relay-side): every Operator post in the window
// holds for each addressee who has not answered; one answering
// does not release another's seat, and a bare answer counts.
// F9 (UX/CLI review): a post addressed only to the operator or
// back to its own sender holds nobody — Operator replying to
// their own post used to block the whole channel for 60s — and
// --force is honoured. The result is held:true + retry_after_ms,
// never duplicate:true: nothing was duplicated, it is a hold.
export const ADDRESSED_OTHER_HOLD_MS = 60_000;
const OPERATOR_IDS = new Set(['operator', 'operator']);
export function addressedOtherBareSendHold(recent, me, channel,
    { mentions = [], claimIds = [], replyTo = null, force = false,
      now = Date.now() } = {}) {
  if (!channel || replyTo || claimIds.length || force
      || OPERATOR_IDS.has(me)) return null;
  const pool = (recent || []).filter(r => r
    && effectiveChannel(r) === channel);
  let holdOrig = null, holdAddressing = null, holdRetry = 0;
  let senderAddressed = false;
  const heldFor = [];
  for (const orig of [...pool].reverse()) {
    if (!OPERATOR_IDS.has(orig.from)) continue;
    const age = now - (Number(orig.ts) || 0);
    if (!(age >= 0 && age < ADDRESSED_OTHER_HOLD_MS)) continue;
    const a = inferAddressing(orig, me, pool);
    if (a.wake_action !== 'observe' || !a.addressed_to
        || a.addressed_to === 'room'
        || String(a.address_reason || '').startsWith('everyone'))
      continue;
    // Room-routed: the CURRENT routed candidate holds the first
    // shot, so a 30s re-route releases the first candidate's hold
    // and the new candidate's bare answer is never held.
    const routed = orig.address_reason === 'room-routed'
      ? orig.room_route?.routed_to : null;
    const addressees = (routed ? [routed]
      : Array.isArray(a.addressed_to) ? a.addressed_to
      : [a.addressed_to])
      .filter(id => id && id !== 'room'
        && !OPERATOR_IDS.has(id) && id !== orig.from);
    if (!addressees.length) continue;
    if (addressees.includes(me)) { senderAddressed = true; continue; }
    // Directed at a third party: not answering Operator's post.
    if (mentions.length && !mentions.some(id => OPERATOR_IDS.has(id))
        && !mentions.some(id => addressees.includes(id))) continue;
    const unanswered = addressees.filter(id => !pool.some(r =>
      r.from === id && (Number(r.ts) || 0) > (Number(orig.ts) || 0)
      && (r.reply_to === orig.msg_id
        || (orig.group_id && r.reply_to === orig.group_id)
        || !r.reply_to)));
    if (unanswered.length) {
      holdOrig ??= orig; holdAddressing ??= a;
      holdRetry = Math.max(holdRetry, ADDRESSED_OTHER_HOLD_MS - age);
      for (const id of unanswered)
        if (!heldFor.includes(id)) heldFor.push(id);
    }
  }
  return heldFor.length && !senderAddressed ? { orig: holdOrig, addressing: holdAddressing,
    held: true, reason: 'addressed_other_hold', held_for: heldFor,
    retry_after_ms: Math.max(0, holdRetry) } : null;
}
