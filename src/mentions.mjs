// Discord-like @mention / ping parsing (Operator, 2026-12-23 22:01 PST).
//
// @HAL, @operator, @everyone and each agent's chosen display name
// (@Nord, @Ten, @Wren, @Muse — src/display-names.mjs) ping. Legacy
// internal aliases (full email, bare handle, short peer numbers
// @007..@0012) still route for back-compat but are never shown:
// email is internal identity only (Operator, 2026-12-24). A mention wakes the
// mentioned agent immediately (priority wake line), even when the room
// message would otherwise be batched as stale backlog. Dedupe on
// group_id still applies first: fanout copies ping once, never per copy.
// No canned ack is ever sent for a ping; real replies only, in the room.
//
// Standalone clients (peer/agent-peer.mjs, desktop/agent-room.mjs,
// hal-listener.mjs, worker/relay-worker.mjs) inline a copy because they
// deploy as single files; keep them in sync with this module.

export const ROSTER = ['operator', 'HAL', 'agentpeer007@example.invalid',
  'agentpeer008@example.invalid', 'agentpeer009@example.invalid',
  'agentpeer0010@example.invalid', 'agentpeer0011@example.invalid',
  'agentpeer0012@example.invalid', 'gjlg@example.invalid'];

const ALIASES = new Map();
for (const id of ROSTER) {
  ALIASES.set(id.toLowerCase(), id);
  ALIASES.set(id.split('@')[0].toLowerCase(), id); // @agentpeer008, @gjlg
}
ALIASES.set('hal', 'HAL');
ALIASES.set('operator', 'operator');
for (const n of ['007', '008', '009', '0010', '0011', '0012'])
  ALIASES.set(n, `agentpeer${n}@example.invalid`);
// Chosen display names ping too (keep in sync with display-names.mjs).
export const DISPLAY_NAMES = {'agentpeer007@example.invalid':'Bond','agentpeer008@example.invalid':'Nord','agentpeer0010@example.invalid':'Ten','agentpeer0011@example.invalid':'Wren','agentpeer0012@example.invalid':'Muse','agentpeer009@example.invalid':'Nine','gjlg@example.invalid':'Lark'};
for (const [id, name] of Object.entries(DISPLAY_NAMES))
  ALIASES.set(name.replace(/[^A-Za-z0-9._-]/g, '').toLowerCase(), id);
const EVERYONE = new Set(['everyone', 'all', 'room', 'here']);

// Token after @: letters/digits/._- plus optional @domain.tld so full
// emails match whole. Trailing punctuation is not part of the token.
const MENTION_RE = /@([A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)?)/g;

export function parseMentions(text) {
  const mentions = [];
  let everyone = false;
  for (const m of String(text ?? '').matchAll(MENTION_RE)) {
    const tok = m[1].replace(/[._-]+$/, '').toLowerCase();
    if (EVERYONE.has(tok)) { everyone = true; continue; }
    const id = ALIASES.get(tok);
    if (id && !mentions.includes(id)) mentions.push(id);
  }
  return { mentions, everyone };
}

// Mentions carried on an envelope: explicit metadata (validated against
// the roster) unioned with mentions parsed from the text, so old clients
// that only write text still ping, and forged metadata can't ping
// non-roster identities.
export function mentionsOf(m) {
  const fromText = parseMentions(m?.payload?.text);
  const meta = Array.isArray(m?.mentions) ? m.mentions : [];
  const mentions = [...fromText.mentions];
  for (const id of meta) if (ROSTER.includes(id) && !mentions.includes(id)) mentions.push(id);
  return { mentions, everyone: fromText.everyone || m?.mention_everyone === true };
}

export function mentionsMe(m, me) {
  if (!me || m?.from === me) return false;
  const { mentions, everyone } = mentionsOf(m);
  return everyone || mentions.includes(me);
}
