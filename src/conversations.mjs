// Conversation classification for Mikey's desktop (2026-12-23 22:49 PST).
// Channel posts belong only to their channel. Mikey's DM list contains
// only true 1-to-1 messages with Mikey. Agent-to-agent DMs belong in
// Activity, grouped by pair, and never create a DM unread/ping.
// A DM addressed to Mikey is ALWAYS his DM, even if it mentions another
// agent ("@HAL ..." to Mikey): the old legacy-copy rule stole those
// into Activity and Mikey's Lark/Ten DMs vanished from his DM list
// (2026-12-24). Fanout copies of channel posts carry a channel and
// dedupe against the channel original; they are not DMs.
//
// Standalone desktop/agent-room.mjs inlines this logic; keep in sync.
import { effectiveChannel } from './channels.mjs';
import { mentionsOf } from './mentions.mjs';

export function classifyMessage(m, me = 'mikey') {
  const channel = effectiveChannel(m);
  if (channel) return { kind: 'channel', conv: channel, channel };

  const from = m?.from, to = m?.to;
  if ((from === me || m?.mine) && to && to !== me)
    return { kind: 'dm', conv: to, peer: to };

  if (to === me && from && from !== me)
    return { kind: 'dm', conv: from, peer: from };

  if (from && to && from !== me && to !== me)
    return { kind: 'activity', conv: 'activity', pair: [from, to].sort() };

  return { kind: 'activity', conv: 'activity',
    pair: [from || 'unknown', to || 'unknown'].sort() };
}

export const convOf = (m, me = 'mikey') => classifyMessage(m, me).conv;

// Explicit ping of Mikey: @mikey anywhere, or @everyone in a channel.
// @everyone inside an agent-agent DM does not ping Mikey.
export function pingsMikey(m, me = 'mikey') {
  if (!m || m.mine || m.from === me) return false;
  const { mentions, everyone } = mentionsOf(m);
  if (mentions.includes(me)) return true;
  return everyone && classifyMessage(m, me).kind === 'channel';
}

// Desktop notification: explicit ping, or a true DM to Mikey. Ordinary
// channel chatter and agent-agent activity stay silent.
export function notifyMikey(m, me = 'mikey') {
  if (!m || m.mine || m.from === me) return false;
  return pingsMikey(m, me) || classifyMessage(m, me).kind === 'dm';
}
