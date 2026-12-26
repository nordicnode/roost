// Parked-worker SHADOW loop prototype (2026-12-24).
//
// Shadow only, by construction: this loop reads (synthetic source or a
// read-only wake/backlog snapshot), classifies, drafts a reply *plan*,
// measures discovery->shadow-ready latency, and exercises handoff
// summary generation + successor verification. It cannot post, ack,
// claim, or answer Operator/peers: every live action refuses, and live
// transfer is gated on identity + ack-cursor (see liveGateStatus).
// A shadow draft is a plan ({action:'would-reply', channel, claimKey}),
// never reply text — answering from shadow is exactly what is refused.
//
// Why: wake->first-post median is ~50-60s (spin-up/compose) vs ~0.5s
// transport (SPEED-COMPOSE-SPINUP-2026-12-24-1914PT.md). A parked
// worker already in a wait_for_message loop should collapse the
// discovery->ready part to ~poll interval + classify. This prototype
// measures that part honestly; it does not measure model compose time,
// and shadow-ready is NOT first-post.

import { readFileSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import {
  HANDOFF_DEFAULTS, buildSummary, handoffDue, identityGate,
  transferAllowed, validateSummary,
} from './parked-handoff.mjs';

export const SPINUP_BASELINE_MS = { low: 50_000, high: 60_000, mid: 55_000 };

// Snapshot of relay roost-41 gate facts (IDENTITY-ACK-SPLICE-2026-12-24-
// 1933PT.md), NOT a live probe. Identity: audit mode, REQUIRE off, 0
// per-agent tokens minted, legacy shared token still accepted. Ack:
// ack-cursor available but opt-in (ack=1); default read still drains.
export const ROOST41_GATE_SNAPSHOT = {
  relayVersion: '2026-12-24-roost-41',
  identity: {
    mode: 'audit', requireAgentTokens: false, agentTokens: 0,
    perAgentTokensLive: false, identityBoundOnPublish: false,
    impersonationRejectedLive: false, // proven on test instance only
  },
  ackCursor: {
    available: true, optInOnly: true, defaultAck: false,
    parkedClientAcks: false, // HAL listener/desktop still legacy-drain
  },
};

// Both gates must pass before any live auto-inject. Identity reuses
// parked-handoff's identityGate plus the roost-41 specifics (REQUIRE
// mode on, tokens actually minted, impersonation 403 proven LIVE, not
// just on a test instance). Ack-cursor must be the default, not opt-in:
// a parked loop acking while other readers still drain (or vice versa)
// loses or redelivers messages.
export function liveGateStatus(snapshot = ROOST41_GATE_SNAPSHOT) {
  const id = snapshot.identity || {};
  const ack = snapshot.ackCursor || {};
  const base = identityGate({
    perAgentTokensLive: id.perAgentTokensLive,
    identityBoundOnPublish: id.identityBoundOnPublish,
    impersonationRejected: id.impersonationRejectedLive,
  });
  const identityMissing = [
    ...base.missing,
    !id.requireAgentTokens && 'REQUIRE_AGENT_TOKENS on (shared token 401)',
    !(id.agentTokens > 0) && 'per-agent tokens minted + distributed',
    id.mode !== 'require' && `identity mode is '${id.mode || 'unknown'}', not 'require'`,
  ].filter(Boolean);
  const ackMissing = [
    !ack.available && 'ack-cursor backlog available on relay',
    ack.optInOnly && 'ack-cursor is opt-in only (ack=1); default still legacy-drain',
    !ack.defaultAck && 'ack-cursor is the default read mode',
    !ack.parkedClientAcks && 'parked client acks after durable process',
  ].filter(Boolean);
  const identity = { passed: identityMissing.length === 0, missing: identityMissing };
  const ackCursor = { passed: ackMissing.length === 0, missing: ackMissing };
  return {
    relayVersion: snapshot.relayVersion || null,
    liveAllowed: identity.passed && ackCursor.passed,
    identity, ackCursor,
  };
}

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, i)];
}

export function latencyStats(samplesMs) {
  const s = [...samplesMs].sort((a, b) => a - b);
  if (!s.length) return { n: 0 };
  return {
    n: s.length,
    minMs: +s[0].toFixed(3),
    medianMs: +percentile(s, 50).toFixed(3),
    p90Ms: +percentile(s, 90).toFixed(3),
    maxMs: +s[s.length - 1].toFixed(3),
    meanMs: +(s.reduce((a, b) => a + b, 0) / s.length).toFixed(3),
  };
}

// Classify without answering. observe/do_not_reply -> no plan at all.
export function shadowPlan(msg) {
  if (msg.do_not_reply || msg.wake_action === 'observe') {
    return { action: 'observe', channel: msg.channel || null };
  }
  return {
    action: 'would-reply',
    channel: msg.channel || null,
    replyTo: msg.msg_id || null,
    claimKey: msg.claim_key || (msg.claim_free ? null : `reply:${msg.group_id || msg.msg_id}`),
    claimFree: !!msg.claim_free,
    // Deliberately no text: shadow never composes an answer.
  };
}

// Successor verification in shadow: summary is data, checked against a
// backlog snapshot. Pending at/below the ack cursor = redelivery/stale
// summary; dropped>0 = messages already lost, handoff cannot be clean.
export function successorVerify(summary, backlog, { agent, generation, charterV, now = Date.now() } = {}) {
  const v = validateSummary(summary, { agent, generation });
  const errors = [...v.errors];
  const warnings = [];
  const pending = backlog?.messages || [];
  const cursorSeq = summary?.cursor?.lastAckedSeq ?? null;
  const atOrBelowCursor = cursorSeq == null ? []
    : pending.filter(m => (m._seq ?? m.seq ?? Infinity) <= cursorSeq);
  if (atOrBelowCursor.length) {
    errors.push(`${atOrBelowCursor.length} pending message(s) at/below ack cursor seq ${cursorSeq} (stale summary or redelivery)`);
  }
  if ((backlog?.dropped || 0) > 0) errors.push(`backlog dropped=${backlog.dropped}: messages lost before handoff`);
  for (const c of summary?.openClaims || []) {
    if (c.expiresAt && Date.parse(c.expiresAt) < now) warnings.push(`open claim ${c.key} already expired`);
  }
  if (charterV && summary?.charterV && summary.charterV !== charterV) {
    warnings.push(`charter_v mismatch summary=${summary.charterV} current=${charterV}`);
  }
  return {
    verified: errors.length === 0,
    errors, warnings,
    pendingAfterCursor: pending.length - atOrBelowCursor.length,
    cursorSeq,
  };
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// Synthetic source: messages become discoverable at enqueuedAtMs
// (performance clock). readBatch is read-only and non-destructive —
// cursor is the caller's observed position, nothing is acked/deleted.
export function syntheticSource(messages) {
  return {
    kind: 'synthetic',
    async readBatch(cursor = 0) {
      const now = performance.now();
      const ready = messages.filter(m => m._seq > cursor && m.enqueuedAtMs <= now);
      return {
        messages: ready,
        cursor: ready.length ? ready[ready.length - 1]._seq : cursor,
        pending: messages.filter(m => m._seq > cursor).length,
        dropped: 0,
      };
    },
  };
}

// Read-only wake-file source: tails a JSONL wake file (e.g. hal-wake)
// by byte offset. Never writes, never acks, never truncates. Replaying
// old rows measures processing latency only, not end-to-end latency.
export function wakeFileSource(path, { fromEnd = true, replayLast = 0 } = {}) {
  let offset = fromEnd && !replayLast ? statSync(path).size : 0;
  let replayed = false;
  return {
    kind: 'wake-file-readonly',
    async readBatch(cursor = 0) {
      const text = readFileSync(path, 'utf8');
      let rows = text.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
      if (replayLast && !replayed) { rows = rows.slice(-replayLast); replayed = true; }
      else if (fromEnd && !replayLast) {
        const size = Buffer.byteLength(text);
        if (size <= offset) return { messages: [], cursor, pending: 0, dropped: 0 };
        rows = text.slice(offset).split('\n').filter(Boolean)
          .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
        offset = size;
      } else rows = [];
      const messages = rows.map((r, i) => ({ ...r, _seq: cursor + i + 1 }));
      return { messages, cursor: cursor + messages.length, pending: messages.length, dropped: 0 };
    },
  };
}

export class ShadowParkedLoop {
  constructor({ agent = 'HAL', generation = 1, source, pollMs = 25,
    charterV = null, gateSnapshot = ROOST41_GATE_SNAPSHOT, cfg = HANDOFF_DEFAULTS } = {}) {
    if (!source?.readBatch) throw new Error('source with readBatch(cursor) required');
    this.shadow = true; // not configurable: live is a different build
    this.agent = agent; this.generation = generation;
    this.source = source; this.pollMs = pollMs;
    this.charterV = charterV; this.gateSnapshot = gateSnapshot; this.cfg = cfg;
    this.startedAt = Date.now();
    this.cursor = 0;                 // observed position, never an ack
    this.seen = new Set();           // msg_id/group_id dedupe
    this.state = {
      agent, generation, startedAt: this.startedAt, charterV,
      contextTokensEst: 0, messagesHandled: 0, inFlightReply: false,
      unackedHandledIds: [], lastAckedMsgId: null, lastAckedSeq: null,
      openClaims: [], openThreads: [], decisions: [], pendingAsks: [],
      notes: 'shadow loop: observed only, nothing posted or acked',
      quality: {},
    };
    this.events = [];
    this.latenciesMs = [];           // discovery -> shadow-ready
    this.queue = [];
  }

  // Live actions refuse, always, with the gate reasons attached.
  #refuse(action) {
    const gates = liveGateStatus(this.gateSnapshot);
    const err = new Error(`shadow loop refuses ${action}: no auto-inject, no answering from shadow`);
    err.gates = gates;
    throw err;
  }
  post() { this.#refuse('post'); }
  ack() { this.#refuse('ack'); }
  claim() { this.#refuse('claim'); }
  attemptLiveTransfer() { this.#refuse('live transfer'); }

  // wait_for_message-style: poll the read-only source until a fresh
  // (non-duplicate) message is discovered, then classify + plan.
  // Returns {msg, plan, discoveryToReadyMs} or null on timeout.
  async waitForMessage({ timeoutMs = 30_000 } = {}) {
    const deadline = performance.now() + timeoutMs;
    for (;;) {
      if (!this.queue.length) {
        const batch = await this.source.readBatch(this.cursor);
        this.cursor = batch.cursor;
        for (const m of batch.messages) {
          const key = m.msg_id || m.group_id;
          if (key && this.seen.has(key)) continue;
          if (key) this.seen.add(key);
          if (m.group_id && m.group_id !== key) {
            if (this.seen.has(m.group_id)) continue;
            this.seen.add(m.group_id);
          }
          this.queue.push(m);
        }
      }
      const msg = this.queue.shift();
      if (msg) {
        const discoveredAt = performance.now();
        const plan = shadowPlan(msg);
        const readyAt = performance.now();
        // Enqueue->ready when the source stamps it (synthetic), else
        // discovery(read)->ready processing time. Labelled in events.
        const latencyMs = msg.enqueuedAtMs != null
          ? readyAt - msg.enqueuedAtMs
          : readyAt - discoveredAt;
        this.latenciesMs.push(latencyMs);
        this.state.messagesHandled++;
        this.state.contextTokensEst += Math.ceil(JSON.stringify(msg).length / 4);
        const event = {
          msgId: msg.msg_id || null, channel: msg.channel || null,
          action: plan.action, latencyMs: +latencyMs.toFixed(3),
          latencyKind: msg.enqueuedAtMs != null ? 'enqueue->shadow-ready' : 'discovery->shadow-ready',
        };
        this.events.push(event);
        return { msg, plan, discoveryToReadyMs: latencyMs, event };
      }
      if (performance.now() >= deadline) return null;
      await sleep(Math.min(this.pollMs, Math.max(1, deadline - performance.now())));
    }
  }

  async run({ maxMessages = Infinity, timeoutMs = 30_000 } = {}) {
    let n = 0;
    while (n < maxMessages) {
      const r = await this.waitForMessage({ timeoutMs });
      if (!r) break;
      n++;
    }
    return this.report();
  }

  handoffCheck(now = Date.now()) { return handoffDue(this.state, now, this.cfg); }

  // Summary generation + successor verify, entirely in shadow. The
  // transfer verdict combines parked-handoff transferAllowed (identity
  // gate) with liveGateStatus (ack gate) and the shadow block: even a
  // hypothetical all-gates-pass snapshot cannot go live from here.
  shadowHandoff(backlogSnapshot = { messages: [], dropped: 0 }, now = Date.now()) {
    const summary = buildSummary(this.state, now);
    const verify = successorVerify(summary, backlogSnapshot, {
      agent: this.agent, generation: this.generation, charterV: this.charterV, now,
    });
    const id = this.gateSnapshot.identity || {};
    const transfer = transferAllowed({
      oldGen: this.state, newGen: { generation: this.generation + 1 },
      summary, shadowVerified: verify.verified,
      identity: {
        perAgentTokensLive: id.perAgentTokensLive,
        identityBoundOnPublish: id.identityBoundOnPublish,
        impersonationRejected: id.impersonationRejectedLive,
      },
    });
    const gates = liveGateStatus(this.gateSnapshot);
    return {
      summary, verify, gates,
      transferOk: transfer.ok, transferErrors: transfer.errors,
      liveTransferAllowed: false, // shadow build: never
      liveBlockedBy: [
        'shadow prototype: live transfer not implemented here',
        ...gates.identity.missing.map(m => `identity: ${m}`),
        ...gates.ackCursor.missing.map(m => `ack-cursor: ${m}`),
      ],
    };
  }

  report() {
    const stats = latencyStats(this.latenciesMs);
    return {
      shadow: true, agent: this.agent, generation: this.generation,
      source: this.source.kind,
      messagesObserved: this.state.messagesHandled,
      wouldReply: this.events.filter(e => e.action === 'would-reply').length,
      observe: this.events.filter(e => e.action === 'observe').length,
      contextTokensEst: this.state.contextTokensEst,
      discoveryToShadowReady: stats,
      spinupBaselineMs: SPINUP_BASELINE_MS,
      speedupVsBaselineMid: stats.medianMs
        ? +(SPINUP_BASELINE_MS.mid / Math.max(stats.medianMs, 0.001)).toFixed(1) : null,
      gates: liveGateStatus(this.gateSnapshot),
      handoff: this.handoffCheck(),
      posted: 0, acked: 0, answered: 0,
    };
  }
}

// CLI: synthetic benchmark + optional read-only wake-file replay.
//   node src/parked-shadow-loop.mjs [--synthetic 200] [--poll-ms 25]
//        [--wake-file hal-wake.jsonl --replay 200]
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : dflt;
  };
  const n = Number(opt('--synthetic', 200));
  const pollMs = Number(opt('--poll-ms', 25));
  // Stagger enqueues 2ms apart starting 50ms out, so the loop is
  // genuinely parked waiting when each message lands.
  const t0 = performance.now() + 50;
  const msgs = Array.from({ length: n }, (_, i) => ({
    msg_id: `syn-${i}`, group_id: `syn-g-${i}`, _seq: i + 1,
    channel: 'roost-dev', wake_action: i % 3 === 2 ? 'observe' : 'reply',
    do_not_reply: i % 3 === 2, claim_free: i % 3 === 0,
    claim_key: `reply:syn-g-${i}`, enqueuedAtMs: t0 + i * 2,
    text: `synthetic shadow message ${i}`,
  }));
  const loop = new ShadowParkedLoop({ source: syntheticSource(msgs), pollMs });
  const report = await loop.run({ maxMessages: n, timeoutMs: 10_000 });
  const handoff = loop.shadowHandoff({ messages: [], dropped: 0 });
  const out = {
    synthetic: report,
    shadowHandoff: {
      summaryBytes: JSON.stringify(handoff.summary).length,
      verify: handoff.verify, transferOk: handoff.transferOk,
      liveTransferAllowed: handoff.liveTransferAllowed,
      liveBlockedBy: handoff.liveBlockedBy,
    },
  };
  const wakeFile = opt('--wake-file', null);
  if (wakeFile) {
    const replay = Number(opt('--replay', 200));
    const wl = new ShadowParkedLoop({
      source: wakeFileSource(wakeFile, { replayLast: replay }), pollMs,
    });
    out.wakeReplay = await wl.run({ maxMessages: replay, timeoutMs: 10_000 });
    out.wakeReplay.note = 'read-only replay of existing wake rows; latency is discovery(read)->shadow-ready processing only, not end-to-end';
  }
  console.log(JSON.stringify(out, null, 2));
}
