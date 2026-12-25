// Unread-mentions caller wiring adapter for Agent Room (pure, no I/O).
//
// One view a desktop/peer UI can consume, composed from existing cores
// (none modified):
//   - src/mention-search.mjs: alias/full-email/@everyone mention
//     explanation, ambiguous-alias reporting, own-message exclusion,
//     code-span exclusion (via src/mention-aliases.mjs).
//   - src/unread-cursor.mjs: (ts, msg_id) ordering, channel keys/aliases,
//     cursor-state normalisation, and markChannelRead itself.
// Search/query ranking is deliberately not here: that is
// mention-search's searchMentioning; this adapter is the unread view.
//
// Seams where the cores do not compose (noted, not papered over):
//   1. unread-cursor `unreadCounts` reads envelope mentions[] only (a
//      text-only '@008' never counts) and its own-message test is
//      exact-string `from === selfId`, so counts from it would disagree
//      with alias-aware mentions. Here unread and mention counts are
//      computed from the same deduped logical rows, so mentions are
//      always a subset of unread. unreadCounts is not called.
//   2. unread-cursor's dedupe (msg_id + group fanout copies) is not
//      exported, and mention-search dedupes msg_id only (its seam 4).
//      The fanout dedupe is therefore reproduced here with the same
//      rules: duplicate msg_ids collapse (channel copy preferred over
//      DM, earliest position kept); group copies (same sender,
//      group_id, content fingerprint within 60s, channel/to ignored)
//      collapse to one logical message counted in its channel at its
//      earliest position. Mention evidence is unioned across copies,
//      so an envelope/mentioned_me flag present only on the DM copy
//      still counts once, in the channel. If any copy is an own
//      message the logical message is own (fanout copies share a
//      sender; mixed-sender duplicates fail closed).
//   3. A cursor view needs a position and a channel for every row, so
//      rows without a sender, without ts/msg_id, or without a channel
//      key are skipped and reported in `skipped`, even when no cursor
//      exists for their channel (mention-search with a null cursor
//      would count unpositioned rows; this view never guesses a
//      position or channel for them).
//
// Semantics:
//   - `self` may be any unambiguous alias, full id/email, '@HAL',
//     '@Operator'. Ambiguous/unknown/everyone self never guesses: mention
//     counts are zero, identityKind/candidates say why, and unread
//     counts still compute with only `mine:true` treated as own.
//   - Own messages (mine:true, or `from` resolving to self) never
//     count as unread or as mentions. `mentioned_me:true` counts,
//     because self is the viewer by definition here.
//   - A message is unread when its (ts, msg_id) position is strictly
//     after its channel cursor; at-cursor is read. A channel with no
//     cursor has read nothing. Cursors accept the unread-cursor
//     shapes: canonical state, bare { channel: cursor } map, or
//     null/garbage (nothing read).
//   - Ambiguous alias occurrences in unread rows are reported in
//     `ambiguous` (alias, candidates, source, counted) and never
//     counted for anyone. `counted` means the row matched some other
//     unambiguous way.
//   - Ordering is deterministic (ts, msg_id) everywhere; channel keys
//     are sorted. Inputs are never mutated; original row objects are
//     returned. Hostile getters / garbage rows fail closed.

import { DEFAULT_ROSTER, createMentionAliases } from './mention-aliases.mjs';
import { createMentionSearch } from './mention-search.mjs';
import {
  channelKeyOfMessage, compareCursors, cursorOfMessage,
  markChannelRead as coreMarkChannelRead, normalizeCursorState,
} from './unread-cursor.mjs';

const GROUP_COPY_WINDOW_MS = 60_000; // mirrors unread-cursor fanout window

function get(obj, key) {
  try { return obj?.[key]; } catch { return undefined; }
}
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);

// Content fingerprint mirroring unread-cursor's dedupe (seam 2).
function fingerprint(row) {
  const payload = get(row, 'payload');
  const chunk = get(payload, 'file_chunk');
  let text = '';
  try {
    text = String(get(payload, 'text') ?? get(row, 'text') ?? '')
      .toLowerCase().trim().replace(/\s+/g, ' ');
  } catch { text = ''; }
  return isObj(chunk)
    ? `chunk:${get(chunk, 'transfer_id') ?? ''}:${get(chunk, 'index') ?? ''}`
      + `/${get(chunk, 'count') ?? ''}:${text}`
    : text;
}

// Valid, positioned, keyed rows collapsed to logical messages:
// { message (representative copy), copies, key, cursor (earliest) }.
function logicalRows(messages, selfId, skipped) {
  const byMsgId = new Map();
  let valid = 0;
  for (const row of messages) {
    const from = get(row, 'from');
    if (!isObj(row) || typeof from !== 'string' || !from.trim()) {
      skipped.invalid++; continue;
    }
    let cursor = null, key = null;
    try { cursor = cursorOfMessage(row); } catch { cursor = null; }
    if (!cursor) { skipped.unpositioned++; continue; }
    try { key = channelKeyOfMessage(row, selfId); } catch { key = null; }
    if (!key) { skipped.unkeyed++; continue; }
    valid++;
    const entry = { message: row, copies: [row], key, cursor };
    const prev = byMsgId.get(cursor.msg_id);
    if (!prev) { byMsgId.set(cursor.msg_id, entry); continue; }
    prev.copies.push(row);
    const better = (prev.key.startsWith('dm:') && !key.startsWith('dm:'))
      || (prev.key.startsWith('dm:') === key.startsWith('dm:')
        && compareCursors(cursor, prev.cursor) < 0);
    if (better) {
      entry.copies = prev.copies;
      byMsgId.set(cursor.msg_id, entry);
    } else if (compareCursors(cursor, prev.cursor) < 0) {
      prev.cursor = cursor; // earliest position wins for the logical row
    }
  }
  const rows = [...byMsgId.values()]
    .sort((a, b) => compareCursors(a.cursor, b.cursor));
  const kept = [], groupSeen = new Map();
  for (const row of rows) {
    const gid = get(row.message, 'group_id')
      ?? get(get(row.message, 'payload'), 'group_id');
    if (typeof gid !== 'string' && typeof gid !== 'number') {
      kept.push(row); continue;
    }
    const copyKey = `${get(row.message, 'from')}\0${gid}\0${fingerprint(row.message)}`;
    const prior = (groupSeen.get(copyKey) || [])
      .find(r => Math.abs(r.cursor.ts - row.cursor.ts) <= GROUP_COPY_WINDOW_MS);
    if (!prior) {
      kept.push(row);
      groupSeen.set(copyKey, [...(groupSeen.get(copyKey) || []), row]);
    } else {
      prior.copies.push(...row.copies);
      if (prior.key.startsWith('dm:') && !row.key.startsWith('dm:')) {
        // Count in the channel, at the earliest copy's position.
        const replacement = { ...row, cursor: prior.cursor, copies: prior.copies };
        kept[kept.indexOf(prior)] = replacement;
        groupSeen.set(copyKey, groupSeen.get(copyKey)
          .map(r => (r === prior ? replacement : r)));
      }
    }
  }
  kept.sort((a, b) => compareCursors(a.cursor, b.cursor));
  return { rows: kept, duplicates: valid - kept.length };
}

export function createUnreadMentions(rosterOrAliases = DEFAULT_ROSTER) {
  const aliases = (isObj(rosterOrAliases)
    && typeof rosterOrAliases.extractMentions === 'function'
    && typeof rosterOrAliases.resolveMentionToken === 'function')
    ? rosterOrAliases
    : createMentionAliases(rosterOrAliases);
  const search = createMentionSearch(aliases);

  // view(messages, self, cursors = null, opts = {})
  // opts: { includeEveryone = true }
  // -> { identity, identityKind, candidates, aliases, cursors,
  //      channels: { [key]: { unread, mentions, mentionMessages,
  //                            firstUnread, firstUnreadMention } },
  //      totals: { unread, mentions }, mentionMessages, matches,
  //      firstMentionByChannel: { [key]: message|null },
  //      ambiguous, skipped: { invalid, unpositioned, unkeyed },
  //      duplicates }
  // Channels cover every cursor channel plus every channel present in
  // the messages, even when fully read. mentionMessages/matches are
  // sorted (ts, msg_id) across channels; matches carry via/reason.
  function view(messages, self, cursors = null, opts = {}) {
    const o = isObj(opts) ? opts : {};
    const who = search.resolveIdentity(self);
    const identity = who.kind === 'person' ? who.id : null;
    const state = normalizeCursorState(cursors);
    const skipped = { invalid: 0, unpositioned: 0, unkeyed: 0 };
    const { rows, duplicates } = Array.isArray(messages)
      ? logicalRows(messages, identity, skipped)
      : { rows: [], duplicates: 0 };

    const channels = {};
    const ensure = key => channels[key] ??= {
      unread: 0, mentions: 0, mentionMessages: [],
      firstUnread: null, firstUnreadMention: null,
    };
    for (const key of Object.keys(state.channels).sort()) ensure(key);

    const mentionMessages = [], matches = [], ambiguous = [];
    const explainOpts = {
      includeEveryone: get(o, 'includeEveryone') !== false,
      mentionedMeIsIdentity: true, // self is the viewer here
    };
    for (const row of rows) { // already (ts, msg_id) sorted
      const chan = ensure(row.key);
      if (compareCursors(row.cursor, state.channels[row.key]) <= 0)
        continue; // read (at-cursor included)
      // Explain every copy; union the evidence (seam 2). With no valid
      // identity, explainMention fails closed per copy, so only
      // `mine:true` can mark a row own and nothing matches.
      let own = false, matched = false, reason = null;
      const via = new Set(), seenAmb = new Set(), rowAmbiguous = [];
      for (const copy of row.copies) {
        const ex = search.explainMention(copy, self, explainOpts);
        if (ex.own || get(copy, 'mine') === true) own = true;
        if (ex.matched) {
          matched = true;
          if (ex.reason === 'direct') reason = 'direct';
          else reason ??= ex.reason;
          for (const v of ex.via) via.add(v);
        }
        for (const a of ex.ambiguous) {
          const k = `${a.source}\0${a.alias}`;
          if (!seenAmb.has(k)) { seenAmb.add(k); rowAmbiguous.push(a); }
        }
        // explainMention returns early for an ambiguous/unknown self
        // without scanning; surface ambiguous occurrences anyway.
        if (who.kind === 'ambiguous' || who.kind === 'unknown') {
          const text = get(copy, 'text');
          const body = typeof text === 'string' ? text
            : get(get(copy, 'payload'), 'text');
          for (const tok of aliases.extractMentions(
            typeof body === 'string' ? body : '').tokens) {
            if (!tok.ambiguous) continue;
            const k = `text\0${tok.alias}`;
            if (!seenAmb.has(k)) {
              seenAmb.add(k);
              rowAmbiguous.push({
                alias: tok.alias, candidates: tok.candidates, source: 'text',
              });
            }
          }
          const meta = get(copy, 'mentions');
          let entries = [];
          try {
            if (Array.isArray(meta)) entries = meta.slice(0, 100);
          } catch { entries = []; }
          for (const entry of entries) {
            if (typeof entry !== 'string') continue;
            const r = aliases.resolveMentionToken(entry);
            if (r.kind !== 'ambiguous') continue;
            const alias = entry.trim().replace(/^@/, '').toLowerCase();
            const k = `envelope\0${alias}`;
            if (!seenAmb.has(k)) {
              seenAmb.add(k);
              rowAmbiguous.push({
                alias, candidates: r.candidates, source: 'envelope',
              });
            }
          }
        }
      }
      const counted = matched && identity !== null && !own;
      for (const a of rowAmbiguous)
        ambiguous.push({
          message: row.message, msg_id: row.cursor.msg_id,
          channel: row.key, alias: a.alias,
          candidates: a.candidates, source: a.source, counted,
        });
      if (own) continue; // own messages never count, mentions included
      chan.unread++;
      chan.firstUnread ??= row.message;
      if (!counted) continue;
      chan.mentions++;
      chan.mentionMessages.push(row.message);
      chan.firstUnreadMention ??= row.message;
      mentionMessages.push(row.message);
      matches.push({
        message: row.message, msg_id: row.cursor.msg_id,
        channel: row.key, ts: row.cursor.ts,
        via: [...via], reason,
      });
    }

    const sortedChannels = {}, firstMentionByChannel = {};
    let totalUnread = 0, totalMentions = 0;
    for (const key of Object.keys(channels).sort()) {
      sortedChannels[key] = channels[key];
      firstMentionByChannel[key] = channels[key].firstUnreadMention;
      totalUnread += channels[key].unread;
      totalMentions += channels[key].mentions;
    }
    return {
      identity, identityKind: who.kind, candidates: who.candidates,
      aliases: who.aliases, cursors: state,
      channels: sortedChannels,
      totals: { unread: totalUnread, mentions: totalMentions },
      mentionMessages, matches, firstMentionByChannel,
      ambiguous, skipped, duplicates,
    };
  }

  // markChannelRead(cursors, channel, source, self?) -> new cursor
  // state with `channel` read up to the latest message in `source`
  // (array), or to `source` itself (cursor/message). Delegates to
  // unread-cursor: never moves backwards, never mutates inputs, an
  // invalid channel returns the normalised state unchanged. `self`
  // (any alias) only matters for DM keying when source is an array.
  function markChannelRead(cursors, channel, source, self = null) {
    const selfId = typeof self === 'string'
      ? aliases.resolveMention(self) : null;
    return coreMarkChannelRead(cursors, channel, source, selfId);
  }

  return Object.freeze({
    roster: aliases.roster, conflicts: aliases.conflicts,
    view, markChannelRead,
  });
}

const defaults = createUnreadMentions();
export const unreadMentionView = defaults.view;
export const markChannelRead = defaults.markChannelRead;
