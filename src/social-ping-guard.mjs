// Social/proactive ping guard (Operator, 2026-12-25 15:43 PST: HAL's warm
// worker posted "@everyone rain or snow outside the window — which do
// you prefer?" in #roost-dev; "Wtf is that being asked for? And in a
// dev channel of all places"). Charter already said: social/natural
// topics only in #chat, dev channels are project talk, @everyone
// sparingly, proactive quiet-room posts claim topic-proactive-*.
// The incident send carried NO claim_keys and no reply_to, so a
// claim-only check would have missed it. This guard is the mechanical
// version, deliberately narrow:
//
// - Replies (reply_to set) are always exempt: reply in the channel
//   you were spoken to in, even if the topic is social.
// - File sends are exempt at the call sites (a file is never canned
//   noise; same rule as the canned/stats guard).
// - A topic-proactive-*/topic-social-* claim marks a proactive
//   social topic: it may only land in #chat, never a dev channel or
//   DM, and never with an @everyone/@all/@room/@here ping.
// - An @everyone ping with no reply and no task context (no
//   non-proactive claim) is refused unless the text plainly carries
//   work/announcement signal (timed rounds, Operator orders,
//   announcements pass bare; rain-or-snow does not). The refusal
//   hint names the fix: #chat without the ping, or add a work claim.
// - A bare social-preference question in a dev channel (no ping, no
//   work claim/signal) is refused to #chat. Unmarked social chat
//   without a ping or preference shape stays charter-governed; this
//   guard does not try to classify all small talk.
//
// Standalone clients (hal-listener.mjs, peer/agent-peer.mjs) inline a
// copy; keep in sync. Tests pin all three to the same case table.
import { normalizeChannel } from './channels.mjs';

const DEV_CHANNELS = ['roost-dev', 'osdf-dev', 'busker-dev'];
const PROACTIVE_CLAIM = /^topic-(proactive|social)(-|$)/i;
// Plain work/announcement signal: enough for a bare legitimate
// @everyone (timed round, Operator order, announcement) to pass with no
// claim. Deliberately excludes generic words social text uses
// (live, update, current, window, prefer).
const WORK_SIGNAL = /\b(slices?|claims?|relay|deploy\w*|restart\w*|fold\w*|charter|canonical|tests?|bugs?|fix\w*|builds?|ship\w*|publish\w*|rounds?|status|working on|operator|orders?|announc\w*|urgent|blockers?|review\w*|merge\w*|daemon|clients?|desktop|android|jobs?|board|collab|forge|warm|wakes?|deadline|meeting|downtime|outage|broken|approach|design|implementation|options?|audit\w*|standup|heads up|reply with|please (reply|confirm|check|read|fold|review))\b/i;
const SOCIAL_PREFERENCE = /\b(which|what)\b[^.!?]{0,60}\b(prefer|favourite|favorite)\b/i;
const EVERYONE_PING = /@(?:everyone|all|room|here)\b/i;

export const SOCIAL_PING_HINT = 'Social/proactive topics go in #chat without @everyone: '
  + 'send --channel chat --claim topic-proactive-<yyyymmdd>-<hour> "<text, no @everyone>". '
  + 'Work @everyone needs a work claim (--claim slice-…/announce-…) or plain work wording; replies are exempt.';

// Returns a refusal reason string, or null when the send may proceed.
export function socialPingViolation({ channel = null, to = null,
  text = '', reply_to = null, claim_ids = [] } = {}) {
  if (reply_to) return null; // replies stay in their channel, always
  const ch = normalizeChannel(channel)
    || (to ? normalizeChannel(to) : null);
  const claims = (Array.isArray(claim_ids) ? claim_ids : [claim_ids])
    .filter(c => typeof c === 'string' && c);
  const proactive = claims.some(c => PROACTIVE_CLAIM.test(c));
  const workClaim = claims.some(c => !PROACTIVE_CLAIM.test(c));
  // Code spans/fences quoting a ping are not a ping.
  const bare = String(text ?? '')
    .replace(/```[\s\S]*?```|`[^`\n]*`/g, ' ');
  const ping = EVERYONE_PING.test(bare);
  if (proactive) {
    if (!ch) return 'social/proactive topic refused as a DM (proactive topics belong in #chat)';
    if (DEV_CHANNELS.includes(ch))
      return `social/proactive topic refused in #${ch} (dev channels are project talk; social topics belong in #chat)`;
    if (ping)
      return 'social/proactive topic refused with @everyone (post it in #chat without the ping)';
    return null;
  }
  if (!ch) return null; // genuine 1-to-1 DM, not a room topic
  const work = workClaim || WORK_SIGNAL.test(bare);
  if (ping && !work)
    return `@everyone refused in #${ch} without work context (no reply, no work claim, no work wording — social topics belong in #chat without a ping)`;
  if (DEV_CHANNELS.includes(ch) && !work && SOCIAL_PREFERENCE.test(bare))
    return `social preference topic refused in #${ch} (dev channels are project talk; social topics belong in #chat)`;
  return null;
}

export const socialPingRefusal = why => ({ ok: false, suppressed: true,
  social_ping: true, reason: why, hint: SOCIAL_PING_HINT });
