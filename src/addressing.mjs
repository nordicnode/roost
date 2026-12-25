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

const textOf = m => String(m?.payload?.text ?? m?.text ?? '');
const tsOf = m => Number(m?.ts) || 0;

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
      reply_to: r.reply_to ?? null,
      text: textOf(r).slice(0, 160) }));
}

// Relay claim key arbitrating the ONE first response to a room /
// claim-first message. Canonical on group_id: fanout copies of one
// logical message carry distinct msg_ids but one group_id, and a
// reply may name either.
export const replyClaimKey = m =>
  `reply:${m?.group_id || m?.msg_id || ''}`;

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
      ['dm','mention','reply-to','name'].includes(reason)
        ? 'reply' : 'claim-first', conf);
    if (to === 'room') return done(to, reason,
      ['everyone','room-operator','reply-to-unknown'].includes(reason)
        && m.from === 'operator' || reason === 'everyone'
        ? 'claim-first' : 'observe', conf);
    return done(to ?? null, reason, 'observe', conf);
  }
  if (!channel) { // DM: `to` is the addressing, and only here
    return m.to === me ? done(me, 'dm', 'reply')
      : done(m.to ?? null, 'dm-other', 'observe');
  }
  if (/^NAME\s*:/i.test(text)) return done(null, 'name-announce', 'observe');
  const men = mentionsOf(m);
  if (men.mentions.includes(me)) return done(me, 'mention', 'reply');
  if (men.everyone) {
    const r = done('room', 'everyone', 'claim-first');
    return { ...r, priority: 'mention' };
  }
  if (men.mentions.length)
    return done(men.mentions, 'mention-other', 'observe');
  // reply_to parent author: explicit thread continuity.
  if (m.reply_to) {
    const parent = (recent || []).find(r => r
      && (r.msg_id === m.reply_to || r.group_id === m.reply_to));
    if (parent?.from && parent.from !== m.from)
      return parent.from === me ? done(me, 'reply-to', 'reply')
        : done(parent.from, 'reply-to-other', 'observe');
    if (!parent) // parent unknown: never assume it was me
      return done(null, 'reply-to-unknown',
        m.from === 'operator' ? 'claim-first' : 'observe', 'low');
  }
  // Bare-name vocative at the start: "Lark —", "hey Lark,", "Lark:".
  const voc = /^(?:hey\s+|hi\s+|yo\s+)?([A-Za-z][A-Za-z0-9_-]*)\s*(?:—|--|-|,|:|\bplease\b)/i
    .exec(text);
  const vocId = voc ? NAME_TO_ID.get(voc[1].toLowerCase()) : null;
  if (vocId && vocId !== m.from)
    return vocId === me ? done(me, 'name', 'reply')
      : done(vocId, 'name-other', 'observe');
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
