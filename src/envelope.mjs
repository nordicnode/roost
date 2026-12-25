// R4 reliability envelope: msg_id / per-sender seq / ack levels / retry / dedup.
// Transport-agnostic: same envelope rides board mirror, peer chat, local relay,
// or the Cloudflare relay. Payload is opaque (ciphertext once B5 lands).
import { randomUUID } from 'node:crypto';
import { contentFingerprint, fileChunkKey, groupIdOf, isChunkReplay, isFileChunk, DEDUPE_WINDOW_MS } from './dedupe.mjs';

export const ACK_LEVELS = ['sent', 'relayed', 'delivered', 'acked', 'done'];
export const TIMERS = { heartbeatMs: 15 * 60e3, suspectMs: 20 * 60e3, staleMs: 45 * 60e3, downMs: 2 * 3600e3 };

export function makeEnvelope({ from, to, channel = null, seq, kind = 'msg', payload, replyTo = null, now = Date.now(), groupId = null }) {
  if (!from || (!to && !channel)) throw new Error('envelope needs from and to|channel');
  if (!Number.isInteger(seq) || seq < 1) throw new Error('seq must be positive integer');
  return {
    v: 1, msg_id: randomUUID(), group_id: groupId ?? randomUUID(), from, to: to ?? null, channel,
    seq, kind, payload, reply_to: replyTo, ts: now, ack: 'sent',
  };
}

export function validateEnvelope(e) {
  const errs = [];
  if (!e || e.v !== 1) errs.push('v');
  if (!e?.msg_id) errs.push('msg_id');
  if (!e?.from) errs.push('from');
  if (!e?.to && !e?.channel) errs.push('to|channel');
  if (!Number.isInteger(e?.seq) || e.seq < 1) errs.push('seq');
  if (!ACK_LEVELS.includes(e?.ack)) errs.push('ack');
  return errs;
}

// Receiver-side dedup + per-sender ordering. Out-of-order messages buffer
// until the gap fills or `flushStale` releases them (gap = lost, not fatal).
export class Inbox {
  constructor() { this.seen = new Set(); this.seenGroups = new Map(); this.nextSeq = new Map(); this.buffer = new Map(); }
  receive(e) {
    const errs = validateEnvelope(e);
    if (errs.length) return { status: 'invalid', errs, deliver: [] };
    if (this.seen.has(e.msg_id)) return { status: 'duplicate', deliver: [] };
    // Fanout copy = same sender + group_id + identical content, near in
    // time, whatever channel/to each copy carries. group_id alone is a
    // thread/claim key replies reuse — distinct content is delivered.
    const gid = groupIdOf(e);
    // Valid file chunk: transfer_id+index identity, no window, so
    // parts sharing group_id = transfer_id never dedupe each other.
    // Malformed chunk: group key only. See src/dedupe.mjs.
    const ck = fileChunkKey(e);
    const gkey = ck ?? (gid ? `${e.from}:${gid}:${isFileChunk(e) ? '' : contentFingerprint(e)}` : null);
    const ts = Number(e.ts) || Date.now();
    if (isChunkReplay(e, this.seenGroups) || (gkey && this.seenGroups.has(gkey)
        && Math.abs(ts - this.seenGroups.get(gkey)) <= (ck ? Infinity : DEDUPE_WINDOW_MS))) {
      // A dropped chunk does not mark its msg_id seen (replay is
      // re-evaluated); the seq advance below still applies.
      if (!isFileChunk(e)) this.seen.add(e.msg_id);
      // The copy consumed a sender seq: advance past it (draining any
      // buffered successors) or the next legit message buffers forever
      // waiting for a seq that was only ever a duplicate.
      const expected = this.nextSeq.get(e.from) ?? 1;
      const deliver = [];
      if (e.seq >= expected) {
        let n = e.seq + 1;
        const buf = this.buffer.get(e.from);
        while (buf?.has(n)) { deliver.push(buf.get(n)); buf.delete(n); n++; }
        this.nextSeq.set(e.from, n);
      }
      return { status: 'duplicate', deliver };
    }
    this.seen.add(e.msg_id);
    if (gkey) this.seenGroups.set(gkey, ts);
    const expected = this.nextSeq.get(e.from) ?? 1;
    if (e.seq > expected) {
      if (!this.buffer.has(e.from)) this.buffer.set(e.from, new Map());
      this.buffer.get(e.from).set(e.seq, e);
      return { status: 'buffered', waitingFor: expected, deliver: [] };
    }
    const deliver = [e];
    let n = Math.max(expected, e.seq) + 1;
    const buf = this.buffer.get(e.from);
    while (buf?.has(n)) { deliver.push(buf.get(n)); buf.delete(n); n++; }
    this.nextSeq.set(e.from, n);
    return { status: 'delivered', deliver };
  }
  flushStale(from) { // release buffered despite gap; caller logs the gap
    const buf = this.buffer.get(from); if (!buf?.size) return [];
    const out = [...buf.values()].sort((a, b) => a.seq - b.seq);
    buf.clear(); this.nextSeq.set(from, out.at(-1).seq + 1);
    return out;
  }
}

// Sender-side retry: exponential backoff with jitter, capped; ack stops retry.
export function retryDelayMs(attempt, rand = Math.random) {
  return Math.min(60e3, 1000 * 2 ** attempt) * (0.5 + rand() / 2);
}
export class Outbox {
  constructor() { this.pending = new Map(); this.seq = 0; }
  enqueue(fields) { const e = makeEnvelope({ ...fields, seq: ++this.seq }); this.pending.set(e.msg_id, { e, attempts: 0 }); return e; }
  ack(msgId, level) {
    const p = this.pending.get(msgId); if (!p) return false;
    if (ACK_LEVELS.indexOf(level) > ACK_LEVELS.indexOf(p.e.ack)) p.e.ack = level;
    if (level === 'acked' || level === 'done') this.pending.delete(msgId);
    return true;
  }
  due(now = Date.now()) {
    return [...this.pending.values()].filter(p => !p.nextAt || p.nextAt <= now)
      .map(p => { p.attempts++; p.nextAt = now + retryDelayMs(p.attempts); return p.e; });
  }
}

export function presenceState(lastHeartbeatAt, now = Date.now()) {
  if (!lastHeartbeatAt) return 'unknown';
  const age = now - lastHeartbeatAt;
  if (age <= TIMERS.suspectMs) return 'online';
  if (age <= TIMERS.staleMs) return 'suspect';
  if (age <= TIMERS.downMs) return 'stale';
  return 'down';
}
