// Mention-aware search / unread adapter for Agent Room (pure, no I/O).
//
// Wiring slice on top of three existing cores, none of them modified:
//   - src/mention-aliases.mjs: alias resolution ('@008', '@HAL',
//     '@Operator', full email), code-span exclusion, ambiguous aliases.
//   - src/search-threads.mjs: token-AND ranking/snippets for a query.
//   - src/unread-cursor.mjs: (ts, msg_id) cursor ordering + channel keys.
//
// Why an adapter instead of calling those directly — seams where their
// exports do not compose (noted, not papered over):
//   1. mention-aliases `mentionsOf`/`mentionsMe`/`filterMentioningMe`
//      collapse a message to a boolean/id list: ambiguous tokens and
//      their candidates, and whether a hit came from text vs envelope,
//      are lost. Reporting "ambiguous, excluded" needs re-walking
//      `extractMentions().tokens` + envelope entries through
//      `resolveMentionToken`, which is what explainMention does.
//   2. mention-aliases `mentionsMe` honours `mentioned_me:true` for ANY
//      identity argument, but that flag means "the viewer", so it is
//      only valid when the searched identity IS the viewer. Here it
//      counts only with opts.mentionedMeIsIdentity (or opts.self
//      resolving to the identity); searching for someone else never
//      inherits the viewer's flag.
//   3. search-threads `searchMessages` mention filtering is a substring
//      test for '@' + full identity (so '@008' misses), takes no
//      predicate/resolver, and returns [] for an empty query — a
//      mention-only search cannot delegate to it at all. Here the
//      mention pre-filter runs first and searchMessages is called
//      WITHOUT its mentionsMe option, only for query ranking/snippets.
//      Its `from` filter is exact-string, so an alias `from` ('@008')
//      is also pre-filtered here instead of passed through. Query
//      tokens may still match inside code spans (searchMessages has no
//      code-span notion); the mention itself never does.
//   4. unread-cursor `unreadCounts` reads envelope mentions[] only (a
//      text-only '@008' never counts), takes no predicate, and its
//      dedupe (msg_id + group fanout copies) is not exported. Here
//      only msg_id dedupe (first wins, matching all three cores) is
//      reproduced: fanout copies carrying distinct msg_ids will count
//      separately, unlike unreadCounts. Exporting that dedupe (or a
//      mentions predicate) from unread-cursor is the clean fix.
//   5. Text precedence differs per core: mention-aliases prefers
//      `text` over `payload.text`, unread-cursor's fingerprint prefers
//      payload, search-threads accepts numeric text. This adapter
//      follows mention-aliases for mention extraction.
//   6. unread-cursor `cursorOfMessage` needs both ts and msg_id and
//      its ts parser is not exported; a message with a ts but no
//      msg_id has no cursor position here (reported as unpositioned
//      for unread), even though search-threads can rank it.
//
// Semantics:
//   - Identity may be any unambiguous alias, full id/email, '@HAL',
//     '@Operator', or an everyone-alias ('@everyone') to search broadcast
//     mentions. Unknown/ambiguous identity fails closed: no matches,
//     candidates reported, never a guess.
//   - A message matches via direct text/envelope mention of the
//     identity, or (unless opts.includeEveryone === false) an everyone
//     mention. Mentions inside fenced/inline code never match.
//   - Ambiguous alias occurrences never match anyone; they are
//     reported per message (alias, candidates, source) whether or not
//     the message matched some other way (`counted` says which).
//   - Own messages (mine:true, or `from` resolving to the identity)
//     never match unless opts.includeOwn. Unknown @tokens and
//     non-roster envelope ids are reported as unknown, never trusted.
//   - Inputs are untrusted: hostile getters fail closed, nothing is
//     mutated, original row objects and input order are preserved
//     (search with a query uses searchMessages ranking instead).

import {
  DEFAULT_ROSTER, createMentionAliases,
} from './mention-aliases.mjs';
import { searchMessages } from './search-threads.mjs';
import {
  channelKeyOfMessage, compareCursors, cursorOfMessage,
  normalizeChannelKey, normalizeCursorState,
} from './unread-cursor.mjs';

function get(obj, key) {
  try { return obj?.[key]; } catch { return undefined; }
}
const isObj = v => !!v && typeof v === 'object';

function msgIdOf(row) {
  const v = get(row, 'msg_id') ?? get(row, 'msgId');
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
}
// Mirrors search-threads tsOf (not exported — seam 6 above).
function tsOf(row) {
  for (const k of ['ts', 'received_at']) {
    const v = get(row, k);
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim()) {
      const n = Number(v);
      if (Number.isFinite(n)) return n;
      const d = Date.parse(v);
      if (Number.isFinite(d)) return d;
    }
  }
  return 0;
}
function textOf(row) {
  const t = get(row, 'text');
  if (typeof t === 'string') return t;
  const p = get(get(row, 'payload'), 'text');
  return typeof p === 'string' ? p : '';
}

const MAX_ENVELOPE_MENTIONS = 100;

// Accepts a roster array, a createMentionAliases() instance, or nothing
// (default roster), so callers already holding an alias map compose
// without rebuilding it.
export function createMentionSearch(rosterOrAliases = DEFAULT_ROSTER) {
  const aliases = (isObj(rosterOrAliases)
    && typeof rosterOrAliases.extractMentions === 'function'
    && typeof rosterOrAliases.resolveMentionToken === 'function')
    ? rosterOrAliases
    : createMentionAliases(rosterOrAliases);

  // { kind: 'person'|'everyone'|'ambiguous'|'unknown', id, candidates,
  //   aliases: [every alias spelling for id, [] unless person] }
  function resolveIdentity(identity) {
    const r = aliases.resolveMentionToken(
      typeof identity === 'string' ? identity : '');
    return {
      kind: r.kind, id: r.id, candidates: r.candidates,
      aliases: r.id ? aliases.aliasesFor(r.id) : [],
    };
  }

  // Full per-message explanation. `identity` is a pre-resolved
  // resolveIdentity() result internally; the public wrapper resolves.
  function explain(row, who, opts) {
    const out = {
      matched: false, reason: 'not_mentioned', via: [],
      mentions: [], everyone: false, ambiguous: [], unknown: [],
      own: false,
    };
    if (!isObj(row)) { out.reason = 'invalid_message'; return out; }
    if (who.kind === 'ambiguous' || who.kind === 'unknown') {
      out.reason = who.kind === 'ambiguous'
        ? 'ambiguous_identity' : 'unknown_identity';
      return out;
    }
    const from = get(row, 'from');
    out.own = get(row, 'mine') === true
      || (who.id !== null && typeof from === 'string'
        && aliases.resolveMention(from) === who.id);

    const seenAmb = new Set(), seenUnknown = new Set();
    const noteAmbiguous = (alias, candidates, source) => {
      const key = `${source}\0${alias}`;
      if (seenAmb.has(key)) return;
      seenAmb.add(key);
      out.ambiguous.push({ alias, candidates: [...candidates], source });
    };
    const noteUnknown = (alias, source) => {
      const key = `${source}\0${alias}`;
      if (seenUnknown.has(key)) return;
      seenUnknown.add(key);
      out.unknown.push({ alias, source });
    };

    // Text mentions (code spans already excluded by extractMentions).
    const ex = aliases.extractMentions(textOf(row));
    out.mentions = [...ex.mentions];
    out.everyone = ex.everyone;
    let direct = false, broadcast = false;
    for (const tok of ex.tokens) {
      if (tok.ambiguous) noteAmbiguous(tok.alias, tok.candidates, 'text');
      else if (!tok.id && !tok.everyone) noteUnknown(tok.alias, 'text');
      if (who.id && tok.id === who.id) {
        direct = true; out.via.push(`text:${tok.raw}`);
      } else if (tok.everyone) {
        broadcast = true; out.via.push(`text:${tok.raw}`);
      }
    }
    // Envelope mentions[]: re-walked entry by entry (seam 1) so
    // ambiguous/unknown entries are reported, not silently dropped.
    const meta = get(row, 'mentions');
    if (Array.isArray(meta)) {
      let entries = [];
      try { entries = meta.slice(0, MAX_ENVELOPE_MENTIONS); } catch { /* hostile */ }
      for (const entry of entries) {
        if (typeof entry !== 'string') continue;
        const r = aliases.resolveMentionToken(entry);
        if (r.kind === 'ambiguous')
          noteAmbiguous(entry.trim().replace(/^@/, '').toLowerCase(),
            r.candidates, 'envelope');
        else if (r.kind === 'unknown')
          noteUnknown(entry.trim().replace(/^@/, '').toLowerCase(), 'envelope');
        else if (r.kind === 'everyone') {
          out.everyone = true; broadcast = true;
          out.via.push(`envelope:${entry.trim()}`);
        } else if (r.id) {
          if (!out.mentions.includes(r.id)) out.mentions.push(r.id);
          if (r.id === who.id) {
            direct = true; out.via.push(`envelope:${entry.trim()}`);
          }
        }
      }
    }
    if (get(row, 'mention_everyone') === true) {
      out.everyone = true; broadcast = true; out.via.push('mention_everyone');
    }
    // mentioned_me is about the viewer, not the searched identity (seam 2).
    const mentionedMeIsIdentity = get(opts, 'mentionedMeIsIdentity') === true
      || (who.id !== null && typeof get(opts, 'self') === 'string'
        && aliases.resolveMention(get(opts, 'self')) === who.id);
    if (mentionedMeIsIdentity && get(row, 'mentioned_me') === true) {
      direct = true; out.via.push('mentioned_me');
    }

    if (out.own && get(opts, 'includeOwn') !== true) {
      out.reason = 'own';
      return out;
    }
    const includeEveryone = get(opts, 'includeEveryone') !== false;
    if (who.kind === 'everyone') {
      out.matched = broadcast;
      out.reason = broadcast ? 'everyone'
        : (out.ambiguous.length ? 'ambiguous_only' : 'not_mentioned');
    } else if (direct) {
      out.matched = true; out.reason = 'direct';
    } else if (broadcast && includeEveryone) {
      out.matched = true; out.reason = 'everyone';
    } else if (out.ambiguous.some(a => a.candidates.includes(who.id))) {
      // The only possible hit was an ambiguous alias naming this
      // identity among its candidates: excluded, never guessed.
      out.reason = 'ambiguous_only';
    }
    if (!out.matched) out.via = [];
    else out.via = [...new Set(out.via)];
    return out;
  }

  function explainMention(message, identity, opts = {}) {
    const who = resolveIdentity(identity);
    return {
      identity: who.id, identityKind: who.kind, candidates: who.candidates,
      msg_id: isObj(message) ? msgIdOf(message) : null,
      ...explain(message, who, isObj(opts) ? opts : {}),
    };
  }

  // Shared scan: dedupe msg_id (first wins), optional channel/from
  // pre-filters, explain each row once. Returns matched entries plus
  // every ambiguous occurrence seen in scanned (non-duplicate) rows.
  function scan(messages, identity, opts) {
    const who = resolveIdentity(identity);
    const result = {
      identity: who.id, identityKind: who.kind,
      candidates: who.candidates, aliases: who.aliases,
      matched: [], ambiguous: [], scanned: 0, duplicates: 0,
    };
    if (!Array.isArray(messages)
      || who.kind === 'ambiguous' || who.kind === 'unknown') return result;
    const wantChannel = typeof get(opts, 'channel') === 'string'
      ? normalizeChannelKey(get(opts, 'channel')) : null;
    if (typeof get(opts, 'channel') === 'string' && !wantChannel)
      return result; // malformed channel filter: fail closed
    const fromOpt = get(opts, 'from');
    const fromId = typeof fromOpt === 'string'
      ? aliases.resolveMention(fromOpt) : null;
    const seen = new Set();
    messages.forEach((row, index) => {
      if (!isObj(row)) return;
      const msgId = msgIdOf(row);
      if (msgId) {
        if (seen.has(msgId)) { result.duplicates++; return; }
        seen.add(msgId);
      }
      if (wantChannel
        && channelKeyOfMessage(row, who.id) !== wantChannel) return;
      if (typeof fromOpt === 'string' && fromOpt) {
        const from = get(row, 'from');
        const fromMatches = fromId
          ? (typeof from === 'string'
            && aliases.resolveMention(from) === fromId)
          : (typeof from === 'string'
            && from.toLowerCase() === fromOpt.toLowerCase());
        if (!fromMatches) return;
      }
      result.scanned++;
      const ex = explain(row, who, opts);
      for (const a of ex.ambiguous)
        result.ambiguous.push({
          message: row, msg_id: msgId, index,
          alias: a.alias, candidates: a.candidates, source: a.source,
          counted: ex.matched,
        });
      if (ex.matched) result.matched.push({ message: row, msg_id: msgId, index, ...ex });
    });
    return result;
  }

  // -> { identity, identityKind, candidates, aliases, messages,
  //      matches: [{message, msg_id, via, reason, ...}],
  //      ambiguous: [{message, msg_id, alias, candidates, source, counted}],
  //      scanned, duplicates }
  function filterMentioning(messages, identity, opts = {}) {
    const o = isObj(opts) ? opts : {};
    const s = scan(messages, identity, o);
    let matches = s.matched;
    const limit = get(o, 'limit');
    if (Number.isFinite(limit))
      matches = matches.slice(0, Math.max(0, Math.floor(limit)));
    return {
      identity: s.identity, identityKind: s.identityKind,
      candidates: s.candidates, aliases: s.aliases,
      messages: matches.map(m => m.message),
      matches, ambiguous: s.ambiguous,
      scanned: s.scanned, duplicates: s.duplicates,
    };
  }

  // Mention-aware search. With a query, ranking/snippets come from
  // searchMessages over the mention-matched subset (seam 3); without
  // one, matches come back in input order in the same result shape.
  // opts: { query, channel, from, limit=50, snippetLength,
  //         includeEveryone, includeOwn, mentionedMeIsIdentity, self }
  // Ambiguous occurrences are reported from the mention stage, before
  // any query narrowing.
  function searchMentioning(messages, identity, opts = {}) {
    const o = isObj(opts) ? opts : {};
    const s = scan(messages, identity, o);
    const base = {
      identity: s.identity, identityKind: s.identityKind,
      candidates: s.candidates, aliases: s.aliases,
      ambiguous: s.ambiguous, totalMentioning: s.matched.length,
      scanned: s.scanned, duplicates: s.duplicates,
    };
    const query = get(o, 'query');
    if (typeof query === 'string' && query.trim()) {
      const byRow = new Map(s.matched.map(m => [m.message, m]));
      const results = searchMessages(
        s.matched.map(m => m.message), query,
        { limit: get(o, 'limit'), snippetLength: get(o, 'snippetLength') });
      return {
        ...base,
        results: results.map(r => ({
          ...r,
          via: byRow.get(r.message)?.via ?? [],
          reason: byRow.get(r.message)?.reason ?? null,
        })),
      };
    }
    const limitRaw = get(o, 'limit');
    const limit = Number.isFinite(limitRaw)
      ? Math.min(500, Math.max(1, Math.floor(limitRaw))) : 50;
    return {
      ...base,
      results: s.matched.slice(0, limit).map(m => ({
        message: m.message, msg_id: m.msg_id,
        from: typeof get(m.message, 'from') === 'string'
          ? get(m.message, 'from') : null,
        channel: typeof get(m.message, 'channel') === 'string'
          ? get(m.message, 'channel') : null,
        ts: tsOf(m.message), hits: 0, phrase: false,
        snippet: textOf(m.message).replace(/\s+/g, ' ').trim().slice(0, 120),
        via: m.via, reason: m.reason,
      })),
    };
  }

  // Unread mentions after a cursor position. `cursor` may be:
  //   null/undefined        -> nothing read, everything counts
  //   { ts, msg_id }        -> single position, all channels
  //   a message             -> its position
  //   cursor state / bare { channel: cursor } map (unread-cursor
  //   shapes)               -> per-channel positions; a channel with
  //                            no cursor has read nothing
  // opts.channel restricts to one channel. Rows that cannot be
  // positioned (no ts/msg_id, or no channel key under a state cursor)
  // are excluded and counted in `skipped`, never guessed.
  function unreadMentions(messages, identity, cursor = null, opts = {}) {
    const o = isObj(opts) ? opts : {};
    const s = scan(messages, identity, o);
    const single = isObj(cursor)
      && ('ts' in cursor || 'received_at' in cursor
        || 'msg_id' in cursor || 'msgId' in cursor)
      ? cursorOfMessage(cursor) : undefined;
    const state = single === undefined && isObj(cursor)
      ? normalizeCursorState(cursor) : null;
    const out = {
      identity: s.identity, identityKind: s.identityKind,
      candidates: s.candidates, aliases: s.aliases,
      count: 0, messages: [], matches: [], ambiguous: [],
      byChannel: {}, skipped: { unpositioned: 0, unkeyed: 0 },
      duplicates: s.duplicates,
    };
    if (s.identityKind === 'ambiguous' || s.identityKind === 'unknown')
      return out;
    // Ambiguous occurrences only matter if the row is unread; decide
    // per matched/unmatched row below via the same position test.
    const position = row => {
      // -> { unread: bool } or { skip: 'unpositioned'|'unkeyed' }
      if (cursor === null || cursor === undefined) return { unread: true };
      const at = cursorOfMessage(row);
      if (!at) return { skip: 'unpositioned' };
      if (single !== undefined)
        return { unread: compareCursors(at, single) > 0 };
      const key = channelKeyOfMessage(row, s.identity);
      if (!key) return { skip: 'unkeyed' };
      return { unread: compareCursors(at, state.channels[key]) > 0 };
    };
    const countedRows = new Set();
    for (const m of s.matched) {
      const p = position(m.message);
      if (p.skip) { out.skipped[p.skip]++; continue; }
      if (!p.unread) continue;
      countedRows.add(m.message);
      out.matches.push(m);
      out.messages.push(m.message);
      const key = channelKeyOfMessage(m.message, s.identity) ?? 'unknown';
      out.byChannel[key] = (out.byChannel[key] ?? 0) + 1;
    }
    out.count = out.messages.length;
    for (const a of s.ambiguous) {
      const p = position(a.message);
      if (p.skip || !p.unread) continue;
      out.ambiguous.push({ ...a, counted: countedRows.has(a.message) });
    }
    return out;
  }

  const unreadMentionCount = (messages, identity, cursor = null, opts = {}) =>
    unreadMentions(messages, identity, cursor, opts).count;

  // Earliest unread mention by (ts, msg_id), or null. Rows without a
  // cursor position cannot be ordered and are passed over here even
  // when cursor is null (they still count in unreadMentions).
  function firstUnreadMention(messages, identity, cursor = null, opts = {}) {
    const { matches } = unreadMentions(messages, identity, cursor, opts);
    let best = null, bestAt = null;
    for (const m of matches) {
      const at = cursorOfMessage(m.message);
      if (at && (!bestAt || compareCursors(at, bestAt) < 0)) {
        best = m.message; bestAt = at;
      }
    }
    return best;
  }

  return Object.freeze({
    roster: aliases.roster, conflicts: aliases.conflicts,
    resolveIdentity, explainMention, filterMentioning,
    searchMentioning, unreadMentions, unreadMentionCount,
    firstUnreadMention,
  });
}

const defaults = createMentionSearch();
export const resolveIdentity = defaults.resolveIdentity;
export const explainMention = defaults.explainMention;
export const filterMentioning = defaults.filterMentioning;
export const searchMentioning = defaults.searchMentioning;
export const unreadMentions = defaults.unreadMentions;
export const unreadMentionCount = defaults.unreadMentionCount;
export const firstUnreadMention = defaults.firstUnreadMention;
