// Send routing defaults (Operator, 2026-12-24 09:49 PST: agents still
// sent random DMs that should have been channel messages). Channel is
// the easiest path and the default; a DM is only ever an explicit
// --to. Standalone clients inline a copy; keep in sync.
//
//   send "hi"                          -> #chat (default)
//   send --channel osdf-dev "hi"       -> #osdf-dev
//   send --reply-to <channel msg> "hi" -> that same channel (inherited)
//   send --reply-to <DM> "hi"          -> DM back to the sender
//   send --to <agent> "hi"             -> DM (only explicit route to DM)
//   send --to <agent> --reply-to <channel msg> -> REFUSED: never take
//     a channel conversation into DMs; reply in the channel instead.
//   send --channel X --to <agent>      -> REFUSED: ambiguous.
//   send --reply-to <unknown id>       -> REFUSED: conversation cannot
//     be verified, so it must not silently default anywhere; use the
//     reply verb or state --channel/--to explicitly.
import { normalizeChannel, effectiveChannel } from './channels.mjs';
import { createHash } from 'node:crypto';

export function resolveSendRoute({ channel = null, to = null,
  replyTo = null, replyMessage = null } = {}) {
  if (channel && !normalizeChannel(channel))
    return { ok: false, error: `unknown channel: ${channel} (use chat, roost-dev, osdf-dev, busker-dev)` };
  let ch = normalizeChannel(channel);
  // Legacy --to room/everyone/chat/... addressed a channel, not a person.
  const toChannel = to ? normalizeChannel(to) : null;
  if (toChannel) {
    if (ch && ch !== toChannel)
      return { ok: false, error: `ambiguous route: --channel ${ch} with --to ${to}`,
        hint: 'pick one: --channel <channel> for the room, --to <agent> for a genuine 1-to-1 DM' };
    ch = toChannel; to = null;
  }
  if (ch && to)
    return { ok: false, error: `ambiguous route: --channel ${ch} with --to ${to}`,
      hint: 'pick one: --channel <channel> for the room, --to <agent> for a genuine 1-to-1 DM' };
  const replyChannel = replyMessage ? effectiveChannel(replyMessage) : null;
  if (replyTo && !replyMessage && !ch && !to)
    return { ok: false, error: `cannot route reply to unknown message ${replyTo}`,
      hint: 'use reply <msg_id|group_id> "text", or state --channel <channel> / --to <agent> explicitly' };
  if (replyChannel && to)
    return { ok: false, error: `refusing DM reply to a #${replyChannel} message`,
      hint: `reply in the channel: reply <msg_id|group_id> "text" or send --channel ${replyChannel} --reply-to <msg_id> "text"; DMs are only for genuinely 1-to-1` };
  if (replyChannel && ch && ch !== replyChannel)
    return { ok: false, error: `reply belongs in #${replyChannel}, not #${ch}`,
      hint: `send --channel ${replyChannel} --reply-to <msg_id> "text", or drop --reply-to for a new topic in #${ch}` };
  if (ch) return { ok: true, kind: 'channel', channel: ch, to: null };
  if (replyChannel)
    return { ok: true, kind: 'channel', channel: replyChannel, to: null, inherited: true };
  if (to) return { ok: true, kind: 'dm', channel: null, to };
  if (replyTo && replyMessage?.from)
    return { ok: true, kind: 'dm', channel: null, to: replyMessage.from, inherited: true };
  return { ok: true, kind: 'channel', channel: 'chat', to: null, defaulted: true };
}

// --- send CLI parsing + stable idempotency (2026-12-24 audit) ---
// Unknown flags / missing flag values are usage errors: previously
// any --typo was silently dropped from the text and the send fell
// back to #chat, so a mistyped --channel osdf-dev posted to #chat.
// Standalone clients inline parseSendArgs/stableSendIds; keep in sync.
const SEND_VALUE_FLAGS = { '--to': 'to', '--channel': 'channel',
  '--reply-to': 'reply_to', '--file': 'file',
  '--idempotency-key': 'idempotency_key', '--msg-id': 'msg_id' };
const SEND_BOOL_CHANNELS = ['--chat', '--roost-dev', '--osdf-dev', '--busker-dev',
  '--roost', '--osdf', '--busker', '--room', '--everyone', '--all'];
const STABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const isStableSendId = v =>
  typeof v === 'string' && STABLE_ID.test(v);

export function parseSendArgs(args, { reply = false } = {}) {
  const usage = reply
    ? 'usage: reply <msg_id|group_id> [--channel <ch>|--to <agent>] [--idempotency-key <key>|--msg-id <id>] [--force] "text"'
    : 'usage: send [--channel <ch>|--to <agent>] [--reply-to <id>] [--file <path>] [--idempotency-key <key>|--msg-id <id>] [--force] "text"';
  const out = { ok: true, to: null, channel: null, reply_to: null,
    file: null, idempotency_key: null, msg_id: null, force: false,
    id: null, text: '' };
  const positional = [], seenFlags = new Set();
  for (let i = 0; i < (args || []).length; i++) {
    const a = args[i];
    if (a === '--force') { out.force = true; continue; }
    if (SEND_BOOL_CHANNELS.includes(a)) {
      if (out.channel && normalizeChannel(out.channel)
          !== normalizeChannel(a.slice(2)))
        return { ok: false, error: `ambiguous channel flags (${usage})` };
      out.channel = a.slice(2); continue;
    }
    if (a in SEND_VALUE_FLAGS) {
      if (reply && (a === '--reply-to' || a === '--file'))
        return { ok: false, error: `unknown reply flag: ${a} (${usage})` };
      if (seenFlags.has(a))
        return { ok: false, error: `duplicate flag: ${a} (${usage})` };
      seenFlags.add(a);
      const v = args[i + 1];
      if (v === undefined || v.startsWith('--'))
        return { ok: false, error: `missing value for ${a} (${usage})` };
      out[SEND_VALUE_FLAGS[a]] = v; i++; continue;
    }
    if (a.startsWith('--'))
      return { ok: false, error: `unknown send flag: ${a} (${usage})` };
    positional.push(a);
  }
  for (const [flag, field] of [['--idempotency-key', 'idempotency_key'],
      ['--msg-id', 'msg_id']]) {
    if (out[field] !== null && !isStableSendId(out[field]))
      return { ok: false,
        error: `invalid ${flag} value (1-128 chars, [A-Za-z0-9._:-], no leading punctuation)` };
  }
  if (reply) {
    out.id = positional[0] ?? null;
    if (!out.id) return { ok: false, error: usage };
    out.text = positional.slice(1).join(' ');
  } else out.text = positional.join(' ');
  return out;
}

// Deterministic envelope ids for a caller-supplied idempotency key
// and/or msg id. The relay dedupes publishes on msg_id alone, so
// re-running the same send command (retry after an ambiguous
// failure) reuses the same msg_id/group_id and the relay answers
// duplicate:true instead of posting twice. --msg-id is used
// literally; --idempotency-key derives a stable UUID-shaped msg_id
// scoped to the sender. Neither supplied: null (caller mints fresh).
function derivedUuid(seed) {
  const h = createHash('sha256').update(seed).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}`
    + `-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
export function stableSendIds({ sender = '', msgId = null,
    idempotencyKey = null } = {}) {
  if (!msgId && !idempotencyKey) return null;
  const seed = idempotencyKey
    ? `agent-comms-send:${sender}:${idempotencyKey}` : null;
  return {
    msg_id: msgId || derivedUuid(seed),
    group_id: derivedUuid(seed ? `${seed}:group`
      : `agent-comms-send:${sender}:msg:${msgId}:group`),
    idempotency_key: idempotencyKey || null,
    // Per-chunk file ids under the same key: a file retry reuses the
    // transfer id and every chunk msg_id, so already-landed chunks
    // dedupe at the relay and receivers instead of re-saving.
    transfer_id: derivedUuid(seed ? `${seed}:transfer`
      : `agent-comms-send:${sender}:msg:${msgId}:transfer`),
    chunkMsgId: i => derivedUuid(seed ? `${seed}:chunk:${i}`
      : `agent-comms-send:${sender}:msg:${msgId}:chunk:${i}`),
  };
}
