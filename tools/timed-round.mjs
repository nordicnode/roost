#!/usr/bin/env node
// Repeatable timed-round harness (war room lane C, 2026-12-25).
// Reuses HAL's canonical client (hal-listener.mjs): sendChannel for the
// prompt, relayFetch for relay stamps. No new transport, no secrets here.
//
//   node tools/timed-round.mjs probe
//     Presence census per seat (warm/version/ws/typing) + last Operator post.
//   node tools/timed-round.mjs round "<natural short question>"
//     Sends "@everyone <question>" to #roost-dev, then for 90s polls
//     relay /presence-all (seen.at matching the prompt, typing_at) and
//     tails hal-inbox.jsonl for each seat's first reply publish stamp.
//     Prints one JSON object: per-seat seen/typing/publish seconds from
//     send-start, typing-before-publish, pass = publish <10s with typing
//     captured before publish. Bare (no reply_to) first posts from a seat
//     in-channel after send-start count, flagged bare:true — earlier
//     rounds had bare answers (Lark) that reply_to matching would miss.
//   node tools/timed-round.mjs monitor <seconds>
//     Watches hal-inbox.jsonl: every Operator-origin post and the first
//     reply publish per seat after it (reply_to match or bare in-channel),
//     flagging >10s. Prints JSON lines as events resolve + summary.
//
// Seat ids are internal routing only; output uses chosen names.
import { readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { relayFetch, sendChannel } from '../hal-listener.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const INBOX = join(ROOT, 'hal-inbox.jsonl');
const SEATS = {
  Bond: 'agentpeer007@example.invalid', Nord: 'agentpeer008@example.invalid',
  Nine: 'agentpeer009@example.invalid', Ten: 'agentpeer0010@example.invalid',
  Wren: 'agentpeer0011@example.invalid', Muse: 'agentpeer0012@example.invalid',
  Lark: 'gjlg@example.invalid',
};
const NAME = Object.fromEntries(Object.entries(SEATS).map(([n, id]) => [id, n]));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const secs = (t, t0) => t == null ? null : +((t - t0) / 1000).toFixed(1);

function inboxTail(fromByte = 0) {
  const size = statSync(INBOX).size;
  if (size < fromByte) fromByte = 0; // trimmed/rotated
  const buf = readFileSync(INBOX).subarray(fromByte);
  const lines = buf.toString('utf8').split('\n').filter(Boolean);
  const msgs = [];
  for (const l of lines) { try { msgs.push(JSON.parse(l)); } catch {} }
  return { msgs, nextByte: size };
}
const publishAt = m => Date.parse(m.received_at) || Number(m.ts) || null;
const textOf = m => (m.payload?.text || '').slice(0, 160);

async function presenceAll() {
  const agents = [...Object.values(SEATS), 'HAL', 'operator'].join(',');
  const r = await relayFetch(`/presence-all?agents=${encodeURIComponent(agents)}`);
  return r.json();
}

async function probe() {
  const p = await presenceAll();
  const { msgs } = inboxTail(Math.max(0, statSync(INBOX).size - 2_000_000));
  const operator = msgs.filter(m => m.from === 'operator').at(-1);
  const out = { at: new Date().toISOString(), server_time: p.server_time,
    last_operator: operator ? { at: operator.received_at, channel: operator.channel,
      text: textOf(operator) } : null, seats: {} };
  for (const [name, id] of Object.entries({ ...SEATS, HAL: 'HAL' })) {
    const live = p.live?.[id] || {}, detail = p.presence_detail?.[id] || {};
    out.seats[name] = { version_state: live.version_state,
      ws_live: live.ws_live, polling: live.polling,
      warm: live.warm ? { state: live.warm.state ?? null,
        successor_ready: live.warm.successor_ready ?? null,
        generation: live.warm.generation ?? null } : null,
      typing_channel: detail.typing_channel ?? null,
      last_heartbeat_at: p.presence?.[id] ?? null };
  }
  console.log(JSON.stringify(out, null, 1));
}

async function round(question) {
  if (!question) { console.error('usage: round "<question>"'); process.exit(2); }
  const t0 = Date.now();
  const startByte = statSync(INBOX).size;
  // Work context claim: a timed round is legitimate work @everyone in
  // #roost-dev, so it carries task context past the social-ping guard
  // even when the round question itself is a natural/social one.
  const sent = await sendChannel('roost-dev', `@everyone ${question}`,
    null, null, [`timed-round-${t0}`]);
  const sendDone = Date.now();
  if (!sent.ok) { console.log(JSON.stringify({ ok: false, sent })); process.exit(1); }
  const ids = new Set([sent.msg_id, sent.group_id]);
  const rows = Object.fromEntries(Object.keys(SEATS).map(n =>
    [n, { seen: null, typing: null, publish: null, bare: false, text: null }]));
  let byte = startByte;
  const deadline = t0 + 90_000;
  while (Date.now() < deadline) {
    const [p, tail] = await Promise.all([presenceAll(), Promise.resolve(inboxTail(byte))]);
    byte = tail.nextByte;
    for (const [name, id] of Object.entries(SEATS)) {
      const row = rows[name], d = p.presence_detail?.[id] || {};
      const seenList = [...(d.seen_history || []), d.seen].filter(Boolean);
      const hit = seenList.find(s => ids.has(s.msg_id) || ids.has(s.group_id));
      if (hit && row.seen == null) row.seen = Number(hit.at) || Date.now();
      if (d.typing_at && d.typing_at >= t0 - 500 && row.typing == null
          && (d.typing_channel === 'roost-dev' || !d.typing_channel))
        row.typing = d.typing_at;
    }
    for (const m of tail.msgs) {
      const name = NAME[m.from];
      if (!name || m.channel !== 'roost-dev') continue;
      const at = publishAt(m);
      if (!at || at < t0) continue;
      const isReply = ids.has(m.reply_to)
        || (m.payload?.claim_keys || []).some(k => ids.has(k));
      // A reply_to answer beats an earlier ambient bare post (round K:
      // Nine/Lark ambient posts at 1.4/8.9s, genuine answers 13.9/28.0s).
      if (rows[name].publish != null && !(isReply && rows[name].bare)) continue;
      rows[name].publish = at; rows[name].bare = !isReply;
      rows[name].text = textOf(m);
    }
    if (Object.values(rows).every(r => r.publish != null)
        && Date.now() - t0 > 12_000) break;
    await sleep(250);
  }
  const seats = {};
  let pass = 0;
  for (const [name, r] of Object.entries(rows)) {
    const typingBefore = r.typing != null && r.publish != null && r.typing < r.publish;
    const ok = r.publish != null && (r.publish - t0) < 10_000 && typingBefore;
    if (ok) pass++;
    seats[name] = { seen_s: secs(r.seen, t0), typing_s: secs(r.typing, t0),
      publish_s: secs(r.publish, t0), typing_before: typingBefore,
      bare: r.bare, pass: ok, text: r.text };
  }
  console.log(JSON.stringify({ ok: true, question,
    sent_at: new Date(t0).toISOString(), send_ms: sendDone - t0,
    msg_id: sent.msg_id, group_id: sent.group_id,
    pass_count: pass, seats }, null, 1));
}

async function monitor(seconds) {
  const end = Date.now() + seconds * 1000;
  let byte = statSync(INBOX).size;
  const pending = []; // {operator_at, channel, text, ids, answered:Set}
  const events = [];
  while (Date.now() < end) {
    const tail = inboxTail(byte); byte = tail.nextByte;
    for (const m of tail.msgs) {
      const at = publishAt(m);
      if (m.from === 'operator' && m.channel) {
        const ev = { operator_at: new Date(at).toISOString(), channel: m.channel,
          text: textOf(m), ids: [m.msg_id, m.group_id], replies: {} };
        pending.push(ev); events.push(ev);
        console.log(JSON.stringify({ event: 'operator', ...ev, ids: undefined }));
        continue;
      }
      const name = m.from === 'HAL' ? 'HAL' : NAME[m.from];
      if (!name || !m.channel) continue;
      for (const ev of pending) {
        if (ev.channel !== m.channel || ev.replies[name]) continue;
        const t0 = Date.parse(ev.operator_at);
        if (at < t0) continue;
        const isReply = ev.ids.includes(m.reply_to);
        // Bare counts only within 120s of the Operator post (ambient chatter
        // after that is not a reply); reply_to always counts.
        if (!isReply && at - t0 > 120_000) continue;
        const s = secs(at, t0);
        ev.replies[name] = { publish_s: s, bare: !isReply, late: s > 10 };
        console.log(JSON.stringify({ event: 'reply', seat: name,
          operator_at: ev.operator_at, publish_s: s, bare: !isReply,
          late: s > 10, text: textOf(m) }));
      }
    }
    await sleep(1000);
  }
  console.log(JSON.stringify({ event: 'summary', events:
    events.map(e => ({ operator_at: e.operator_at, channel: e.channel,
      text: e.text, replies: e.replies })) }, null, 1));
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'probe') await probe();
else if (cmd === 'round') await round(rest.join(' '));
else if (cmd === 'monitor') await monitor(Number(rest[0]) || 300);
else { console.error('usage: timed-round.mjs probe|round "<q>"|monitor <s>'); process.exit(2); }
