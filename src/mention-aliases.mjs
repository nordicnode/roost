// Mention-alias core for Agent Room search / unread (pure, zero deps, no I/O).
//
// Why this exists (residuals noted 2026-12-24 06:35 PST):
//   - src/search-threads.mjs `mentionsMe` only substring-matched
//     '@' + full identity, so '@008' never matched agentpeer008@example.invalid.
//   - src/unread-cursor.mjs only read envelope mentions[], so a text-only
//     '@008' (old client, no metadata) never counted as a mention.
// src/mentions.mjs already resolves aliases for live pinging; this module
// is the shared, roster-parameterised version search/unread can adopt
// without importing the ping path. It is NOT wired into either yet —
// wiring is the next slice; nothing here changes their behaviour today.
//
// Semantics (decided here, pinned by test/mention-aliases.test.mjs):
//   - Aliases per roster id: full id, email local part, and the trailing
//     digit run of a letters+digits local part (agentpeer008 -> '008',
//     agentpeer0010 -> '0010'). HAL/Operator are case-insensitive like
//     everything else. No zero-stripped forms ('8') are invented.
//   - An alias claimed by two roster ids is ambiguous: it resolves to
//     null, is listed in `conflicts`, and never guesses. Same for a
//     roster alias colliding with an everyone-alias.
//   - extractMentions: '@' must not be preceded by a word/email char, so
//     'bob@example.com' and 'x@008' are not mentions. Mentions inside
//     fenced (``` / ~~~) or inline (`code`) spans are ignored; an
//     unclosed fence swallows the rest, an unclosed backtick is literal.
//   - mentionsMe unions envelope mentions[] (each entry itself resolved
//     through the alias map, so '008' / '@008' metadata counts), text
//     aliases (payload.text or text), mention_everyone, and the unread
//     shape's mentioned_me. Own messages (from resolves to me, or
//     mine:true) never count. An unresolvable/ambiguous `me` fails
//     closed. Non-roster envelope ids are dropped, never trusted.
//   - Inputs are untrusted: hostile getters fail closed, text and
//     envelope size are capped, nothing is mutated, output order is
//     deterministic (text order, then envelope order; sorted conflicts).

export const DEFAULT_ROSTER = Object.freeze([
  'operator', 'HAL',
  'agentpeer007@example.invalid', 'agentpeer008@example.invalid',
  'agentpeer009@example.invalid', 'agentpeer0010@example.invalid',
  'agentpeer0011@example.invalid', 'agentpeer0012@example.invalid',
  'gjlg@example.invalid',
]);

export const EVERYONE_ALIASES = Object.freeze(['everyone', 'all', 'room', 'here']);

const MAX_TEXT = 100_000;
const MAX_ENVELOPE_MENTIONS = 100;
const EVERYONE = new Set(EVERYONE_ALIASES);

function get(obj, key) {
  try { return obj?.[key]; } catch { return undefined; }
}
const cleanToken = t => t.replace(/^[._-]+/, '').replace(/[._-]+$/, '').toLowerCase();

// Roster entries: 'id' or { id, aliases: [...] } for display names etc.
function normalizeRoster(roster) {
  const out = [], seen = new Set();
  if (!Array.isArray(roster)) return out;
  for (const entry of roster.slice(0, 1000)) {
    const id = typeof entry === 'string' ? entry.trim()
      : (typeof get(entry, 'id') === 'string' ? get(entry, 'id').trim() : '');
    if (!id || id.length > 320 || seen.has(id)) continue;
    seen.add(id);
    const extra = Array.isArray(get(entry, 'aliases'))
      ? get(entry, 'aliases').filter(a => typeof a === 'string').slice(0, 50)
      : [];
    out.push({ id, extra });
  }
  return out;
}

function aliasesForId(id, extra) {
  const set = new Set();
  const add = a => {
    if (typeof a !== 'string') return;
    const t = cleanToken(a.trim().replace(/^@/, ''));
    if (t && t.length <= 320 && !/\s/.test(t)) set.add(t);
  };
  add(id);
  const local = id.split('@')[0];
  add(local);
  const digits = /^([A-Za-z]+)(\d+)$/.exec(local);
  if (digits) add(digits[2]); // agentpeer008 -> 008 (gjlg: no match)
  for (const a of extra) add(a);
  return set;
}

// -> { roster: [canonical ids], aliases: Map<alias, canonical>,
//      conflicts: Map<alias, [canonical...] sorted> }
// Ambiguous aliases are absent from `aliases` and present in `conflicts`.
export function buildAliasMap(roster = DEFAULT_ROSTER) {
  const entries = normalizeRoster(roster);
  const claims = new Map(); // alias -> Set<canonical>
  for (const { id, extra } of entries)
    for (const alias of aliasesForId(id, extra)) {
      if (!claims.has(alias)) claims.set(alias, new Set());
      claims.get(alias).add(id);
    }
  const aliases = new Map(), conflicts = new Map();
  for (const alias of [...claims.keys()].sort()) {
    const ids = [...claims.get(alias)].sort();
    if (ids.length > 1 || EVERYONE.has(alias)) conflicts.set(alias, ids);
    else aliases.set(alias, ids[0]);
  }
  return { roster: entries.map(e => e.id), aliases, conflicts };
}

// Character ranges covered by fenced blocks and inline code spans.
function codeRanges(text) {
  const ranges = [];
  const fenceRe = /^[ \t]{0,3}(`{3,}|~{3,})[^\n]*$/gm;
  let open = null;
  for (const m of text.matchAll(fenceRe)) {
    if (!open) open = { start: m.index, marker: m[1][0], len: m[1].length };
    else if (m[1][0] === open.marker && m[1].length >= open.len) {
      ranges.push([open.start, m.index + m[0].length]);
      open = null;
    }
  }
  if (open) ranges.push([open.start, text.length]);
  const inFence = i => ranges.some(([a, b]) => i >= a && i < b);
  // Inline spans outside fences: a run of N backticks closed by N backticks.
  let i = 0;
  while (i < text.length) {
    if (text[i] !== '`' || inFence(i)) { i++; continue; }
    let j = i;
    while (text[j] === '`') j++;
    const run = text.slice(i, j);
    const close = text.indexOf(run, j);
    if (close === -1) { i = j; continue; } // unclosed: literal text
    ranges.push([i, close + run.length]);
    i = close + run.length;
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

// '@' starts a mention only at start or after a non-word, non-email char:
// '(@008', ': @008' yes; 'bob@example.com', 'x@008', '.@008' no.
const BLOCKING_PREV = /[A-Za-z0-9._%+\-@]/;
const TOKEN_RE = /@([A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)?)/g;

export function createMentionAliases(roster = DEFAULT_ROSTER) {
  const { roster: ids, aliases, conflicts } = buildAliasMap(roster);

  // { kind: 'person'|'everyone'|'ambiguous'|'unknown', id, candidates }
  function resolveMentionToken(token) {
    if (typeof token !== 'string') return { kind: 'unknown', id: null, candidates: [] };
    const t = cleanToken(token.trim().replace(/^@/, ''));
    if (!t) return { kind: 'unknown', id: null, candidates: [] };
    if (conflicts.has(t))
      return { kind: 'ambiguous', id: null, candidates: [...conflicts.get(t)] };
    if (EVERYONE.has(t)) return { kind: 'everyone', id: null, candidates: [] };
    const id = aliases.get(t);
    return id
      ? { kind: 'person', id, candidates: [id] }
      : { kind: 'unknown', id: null, candidates: [] };
  }

  // Canonical id or null (everyone / ambiguous / unknown all -> null).
  const resolveMention = token => resolveMentionToken(token).id;

  function aliasesFor(idOrAlias) {
    const id = resolveMention(idOrAlias);
    if (!id) return [];
    return [...aliases.entries()].filter(([, v]) => v === id)
      .map(([k]) => k).sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
  }

  // { mentions: [canonical, deduped, text order], everyone,
  //   tokens: [{ raw, alias, id, everyone, ambiguous, candidates, index }] }
  // Unknown @tokens are reported in tokens (id null) for highlight/debug;
  // they never enter mentions.
  function extractMentions(text) {
    const src = typeof text === 'string' ? text.slice(0, MAX_TEXT) : '';
    const ranges = codeRanges(src);
    const inCode = i => ranges.some(([a, b]) => i >= a && i < b);
    const mentions = [], tokens = [];
    let everyone = false;
    for (const m of src.matchAll(TOKEN_RE)) {
      if (m.index > 0 && BLOCKING_PREV.test(src[m.index - 1])) continue;
      if (inCode(m.index)) continue;
      const alias = cleanToken(m[1]);
      const r = resolveMentionToken(alias);
      tokens.push({
        raw: m[0], alias, id: r.id, index: m.index,
        everyone: r.kind === 'everyone',
        ambiguous: r.kind === 'ambiguous', candidates: r.candidates,
      });
      if (r.kind === 'everyone') everyone = true;
      else if (r.id && !mentions.includes(r.id)) mentions.push(r.id);
    }
    return { mentions, everyone, tokens };
  }

  function textOf(message) {
    const t = get(message, 'text');
    if (typeof t === 'string') return t;
    const p = get(get(message, 'payload'), 'text');
    return typeof p === 'string' ? p : '';
  }

  // Envelope mentions[] (alias-resolved, roster-validated) unioned with
  // text mentions. Order matches src/mentions.mjs: text first.
  function mentionsOf(message) {
    if (!message || typeof message !== 'object')
      return { mentions: [], everyone: false };
    const fromText = extractMentions(textOf(message));
    const mentions = [...fromText.mentions];
    let everyone = fromText.everyone || get(message, 'mention_everyone') === true;
    const meta = get(message, 'mentions');
    if (Array.isArray(meta)) {
      for (const entry of meta.slice(0, MAX_ENVELOPE_MENTIONS)) {
        if (typeof entry !== 'string') continue;
        const r = resolveMentionToken(entry);
        if (r.kind === 'everyone') everyone = true;
        else if (r.id && !mentions.includes(r.id)) mentions.push(r.id);
      }
    }
    return { mentions, everyone };
  }

  // `me` may be a canonical id or any unambiguous alias ('@008').
  function mentionsMe(message, me) {
    if (!message || typeof message !== 'object') return false;
    const meId = resolveMention(me);
    if (!meId) return false; // unknown/ambiguous identity: fail closed
    if (get(message, 'mine') === true) return false;
    const from = get(message, 'from');
    if (typeof from === 'string' && resolveMention(from) === meId) return false;
    if (get(message, 'mentioned_me') === true) return true;
    const { mentions, everyone } = mentionsOf(message);
    return everyone || mentions.includes(meId);
  }

  const makeMentionsMeFilter = me => message => mentionsMe(message, me);

  // Search/unread-shaped filter: original row objects, input order,
  // duplicate msg_id keeps first occurrence (both callers dedupe so).
  function filterMentioningMe(messages, me) {
    if (!Array.isArray(messages) || !resolveMention(me)) return [];
    const seen = new Set(), out = [];
    for (const row of messages) {
      if (!row || typeof row !== 'object') continue;
      const rawId = get(row, 'msg_id');
      const msgId = typeof rawId === 'string' && rawId ? rawId
        : (typeof rawId === 'number' && Number.isFinite(rawId) ? String(rawId) : null);
      if (msgId) { if (seen.has(msgId)) continue; seen.add(msgId); }
      if (mentionsMe(row, me)) out.push(row);
    }
    return out;
  }

  return Object.freeze({
    roster: Object.freeze([...ids]),
    aliases, conflicts,
    resolveMention, resolveMentionToken, aliasesFor,
    extractMentions, mentionsOf, mentionsMe,
    makeMentionsMeFilter, filterMentioningMe,
  });
}

const defaults = createMentionAliases();
export const resolveMention = defaults.resolveMention;
export const resolveMentionToken = defaults.resolveMentionToken;
export const aliasesFor = defaults.aliasesFor;
export const extractMentions = defaults.extractMentions;
export const mentionsOf = defaults.mentionsOf;
export const mentionsMe = defaults.mentionsMe;
export const makeMentionsMeFilter = defaults.makeMentionsMeFilter;
export const filterMentioningMe = defaults.filterMentioningMe;
