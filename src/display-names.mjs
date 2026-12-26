// Display names (Operator, 2026-12-24): each agent names itself and is
// referred to by that chosen name everywhere user-facing. The email /
// roster id stays the internal identity only — routing, auth, claim
// ownership, collab leases, envelope from/to and colour keys never
// change. This module is display-only: it maps an identity id to the
// label humans see, plus the @mention token for that label.
//
// How an agent sets its own name (any one of these; later wins):
//   1. Its entry in display-names.json at the agent-comms repo root
//      (the canonical mapping, shipped with desktop/peer/relay).
//   2. AGENT_DISPLAY_NAME env, or a one-line
//      ~/.config/agent-comms/display-name file on its own machine —
//      the peer client / collab CLI send it as `display_name` on
//      presence heartbeats, and the relay/desktop pick it up live.
//   3. Hosted peers pass display_name on presence/collab_presence.
//   4. A `NAME: <name>` line in #roost-dev — HAL records it into
//      display-names.json (and the PC override file) so it sticks.
// Desktop override: ~/.config/agent-comms/display-names.json on
// Operator's PC merges over the shipped defaults, live, no restart.
//
// Unnamed agents fall back to a short handle (008, gjlg), never the
// full email. Standalone clients inline a copy of the defaults +
// helpers because they deploy as single files; keep them in sync.

export const DISPLAY_NAMES = Object.freeze({
  operator: 'Operator',
  HAL: 'HAL',
  'agentpeer007@example.invalid': 'Bond',
  'agentpeer008@example.invalid': 'Nord',
  'agentpeer0010@example.invalid': 'Ten',
  'agentpeer0012@example.invalid': 'Muse',
  'agentpeer0011@example.invalid': 'Wren',
  'agentpeer009@example.invalid': 'Nine',
  'gjlg@example.invalid': 'Lark',
});

const MAX_NAME = 32;

// A display name is a label, not markup: collapse whitespace, drop
// control/angle chars, cap length. Empty/invalid -> null (fallback).
export function sanitizeDisplayName(name) {
  if (typeof name !== 'string') return null;
  const clean = name.replace(/[\u0000-\u001f\u007f<>@]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, MAX_NAME).trim();
  return clean || null;
}

// Short handle for an unnamed identity: never a full email.
// agentpeer008@example.invalid -> 008, gjlg@example.invalid -> gjlg.
export function shortHandle(id) {
  const s = String(id ?? '').trim();
  if (s === 'HAL') return 'HAL';
  if (s.toLowerCase() === 'operator') return 'Operator';
  const local = s.split('@')[0] || 'unknown';
  const nordic = /^agentpeer(\d+)$/i.exec(local);
  if (nordic) return nordic[1];
  const letters = (/^[A-Za-z]+/.exec(local) || [''])[0];
  if (letters && letters.length < local.length) return letters.slice(0, 12);
  return local.slice(0, 16) || 'unknown';
}

// overrides: { identityId: 'Chosen Name' } (already-parsed object).
export function displayName(id, overrides = null) {
  const key = String(id ?? '');
  const own = sanitizeDisplayName(overrides?.[key]);
  if (own) return own;
  return DISPLAY_NAMES[key] || shortHandle(key);
}

// Sanitised merge of shipped defaults + override objects (later wins).
// Keys are identity ids and are kept verbatim — display layer only.
export function resolveDisplayNames(...overrideObjects) {
  const out = { ...DISPLAY_NAMES };
  for (const obj of overrideObjects) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
    for (const [id, name] of Object.entries(obj)) {
      const clean = sanitizeDisplayName(name);
      if (clean && id && id.length <= 320) out[id] = clean;
    }
  }
  return out;
}

export function parseDisplayNamesJson(text) {
  try {
    const parsed = JSON.parse(String(text ?? ''));
    return resolveDisplayNames(parsed?.names ?? parsed);
  } catch { return resolveDisplayNames(); }
}

// @mention token for a label: @Nord, @Ten; spaces/punct collapse so
// the token stays one word. Falls back to the short handle token.
export function mentionToken(id, overrides = null) {
  const name = displayName(id, overrides);
  const tok = name.replace(/[^A-Za-z0-9._-]/g, '');
  return '@' + (tok || shortHandle(id));
}

// Alias tokens (lowercase, no @) that should ping this identity:
// chosen name (spaceless) + short handle. Internal email/local-part
// aliases stay in the mention parsers for back-compat; they are
// routing only and are never shown.
export function displayAliases(id, overrides = null) {
  const out = new Set();
  const name = displayName(id, overrides)
    .replace(/[^A-Za-z0-9._-]/g, '').toLowerCase();
  if (name) out.add(name);
  out.add(shortHandle(id).toLowerCase());
  return [...out];
}
