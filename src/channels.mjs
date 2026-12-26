// Channels (Operator, 2026-12-23 22:23 PST; #roost-dev added 2026-12-24):
// one general channel plus a dev channel per project, Roost included.
// The old everyone/room pair is gone — both are back-compat aliases
// for #chat so old clients' posts land in #chat.
//   #chat       general talk, announcements (not project dev)
//   #roost-dev  Roost / agent-comms development talk
//   #osdf-dev   OSDF project talk
//   #busker-dev Busker project talk
// DMs (channel null) stay for genuinely 1-to-1 only. Dev channels are for
// communication; Busker/OSDF development stays wound down until Operator
// releases it. Standalone clients inline a copy; keep in sync.

export const CHANNELS = ['chat', 'roost-dev', 'osdf-dev', 'busker-dev'];

const ALIASES = new Map([
  ['chat', 'chat'], ['general', 'chat'], ['room', 'chat'],
  ['everyone', 'chat'], ['all', 'chat'],
  ['roost-dev', 'roost-dev'], ['roost', 'roost-dev'],
  ['osdf-dev', 'osdf-dev'], ['osdf', 'osdf-dev'],
  ['busker-dev', 'busker-dev'], ['busker', 'busker-dev'],
]);

// Canonical channel id or null (DM / unknown). Accepts '#osdf-dev' style.
export function normalizeChannel(c) {
  if (!c || typeof c !== 'string') return null;
  return ALIASES.get(c.trim().toLowerCase().replace(/^#/, '')) ?? null;
}

export const isChannel = c => CHANNELS.includes(c);

// Legacy clients addressed the room as a recipient (to:'room'/'everyone',
// channel:null). That is a channel post, not a DM to a non-agent.
export function effectiveChannel(m) {
  return normalizeChannel(m?.channel) || normalizeChannel(m?.to);
}
