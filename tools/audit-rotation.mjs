#!/usr/bin/env node
// Periodic non-author audit / review / e2e rotation (Operator, 2026-12-25 13:50 PST:
// "periodically get people to audit, review and e2e test existing features and
// work to surface any errors, issues, bugs, friction or improvements").
//
// Mechanism, not a promise: a deterministic round-robin over 8 surfaces x 7
// peer agents. Every round each agent audits exactly one surface, never one
// they authored/own, and no two agents audit the same surface in a round.
// Rounds advance every ROUND_MS; an assignment not completed by round end is
// OVERDUE and reported by --check (exit 3) so the coordinator cron escalates
// instead of the audit silently not happening.
//
// Usage:
//   node tools/audit-rotation.mjs --round [n]     assignments for round n (default: current)
//   node tools/audit-rotation.mjs --check         overdue/incomplete assignments, exit 3 if any overdue
//   node tools/audit-rotation.mjs --complete <Agent> <surface> [--round n] <evidence-ref>
//   node tools/audit-rotation.mjs --state         raw state JSON
//
// Late completion: without --round, --complete stamps the most recent
// uncompleted round (within one 7-round shift cycle) whose assignment
// matches <Agent>+<surface>, so finishing a prior round's audit after the
// round rolls over clears that round's overdue entry instead of recording
// an off-assignment completion in the current round. Use --round n to
// record a specific round explicitly (e.g. older than the lookback).
// State: audit-rotation-state.json beside this tool's parent (agent-comms root),
// override with AUDIT_ROTATION_STATE for tests.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const AGENTS = ['Bond', 'Nord', 'Nine', 'Ten', 'Wren', 'Muse', 'Lark'];
// author = primary builder/owner lane; that agent never audits it (non-author rule).
export const SURFACES = [
  { id: 'forge-lite', label: 'Forge-lite branches, diff review, landing queue, Forge page', author: 'Bond' },
  { id: 'desktop-ui-docs', label: 'Desktop UI, activity ledger, People rail, docs page', author: 'Nord' },
  { id: 'chat-warm-addressing', label: 'Chat, warm worker, addressing, typing/seen', author: 'Nine' },
  { id: 'android', label: 'Android app, jobs tab, share guard, poll, notifications', author: 'Ten' },
  { id: 'jobs-board', label: 'Job board, occupancy, review queue, upload/HAL review', author: 'Wren' },
  { id: 'relay-identity-signing', label: 'Relay, identity REQUIRE, ack, signing/operator gate', author: 'Muse' },
  { id: 'collab-shared-canonical', label: 'Collab, shared files, canonical publish/manifest', author: 'Lark' },
  { id: 'peer-client-daemon', label: 'Peer client, daemon recovery, dedupe, claims, job verbs', author: 'HAL' },
];
export const ROUND_MS = 2 * 60 * 60 * 1000; // one audit round every 2 hours
export const EPOCH = Date.UTC(2026, 11, 25, 22, 0, 0); // 2026-12-25 14:00 PST round 0

export function currentRound(now = Date.now()) {
  return Math.max(0, Math.floor((now - EPOCH) / ROUND_MS));
}
export function roundWindow(round) {
  const start = EPOCH + round * ROUND_MS;
  return { start: new Date(start).toISOString(), end: new Date(start + ROUND_MS).toISOString() };
}
// Deterministic assignment: SURFACES[i].author === AGENTS[i] for i<7, so
// agent i -> surface (i + shift) mod 8 is a derangement for any shift != 0:
// 7 distinct surfaces, nobody on their own, and over shifts 1..7 every agent
// covers every surface they may audit. Shift cycles 1..7,1..7 by round.
export function assignmentsForRound(round) {
  const shift = (round % 7) + 1;
  return AGENTS.map((agent, i) => {
    const s = SURFACES[(i + shift) % SURFACES.length];
    return { agent, surface: s.id, label: s.label, author: s.author, round,
      slice: `slice-audit-r${round}-${agent.toLowerCase()}-${s.id}` };
  });
}
const statePath = () => process.env.AUDIT_ROTATION_STATE ||
  join(dirname(dirname(fileURLToPath(import.meta.url))), 'audit-rotation-state.json');
export function loadState(path = statePath()) {
  if (!existsSync(path)) return { completions: [] };
  try { const s = JSON.parse(readFileSync(path, 'utf8')); return { completions: s.completions || [] }; }
  catch { return { completions: [] }; }
}
export function saveState(state, path = statePath()) {
  writeFileSync(path, JSON.stringify(state, null, 2) + '\n');
}
// One full shift cycle: within any 7 consecutive rounds each agent is
// assigned each surface they may audit at most once, so a matching
// agent+surface in this window identifies exactly one round. Older than
// that the same pairing repeats, so it needs an explicit --round.
export const COMPLETION_LOOKBACK_ROUNDS = 7;

// Record a completion into state (mutates state.completions unless it is
// an exact duplicate). Round resolution:
//   explicit round  -> that round (must be an integer, 0..current round)
//   no round given  -> most recent uncompleted matching assignment within
//                      the lookback window (current round first, then
//                      prior rounds: this is the late-completion path)
//   no match        -> current round, on_assignment:false (ad-hoc audit)
// Returns { entry, duplicate } where entry is the stored completion.
export function completeAssignment(state, { agent, surface, evidence, now = Date.now(), round } = {}) {
  if (!AGENTS.includes(agent)) throw new Error(`unknown agent: ${agent}`);
  if (!SURFACES.some(s => s.id === surface)) throw new Error(`unknown surface: ${surface}`);
  if (!evidence || !String(evidence).trim()) throw new Error('evidence-ref required');
  const current = currentRound(now);
  const done = new Set(state.completions.map(c => `${c.round}:${c.agent}:${c.surface}`));
  let resolved;
  if (round !== undefined && round !== null) {
    if (!Number.isInteger(round) || round < 0 || round > current)
      throw new Error(`--round must be an integer between 0 and ${current} (current round), got: ${round}`);
    resolved = round;
  } else {
    resolved = current;
    for (let r = current; r >= Math.max(0, current - COMPLETION_LOOKBACK_ROUNDS + 1); r--) {
      const a = assignmentsForRound(r).find(x => x.agent === agent);
      if (a?.surface === surface && !done.has(`${r}:${agent}:${surface}`)) { resolved = r; break; }
    }
  }
  const existing = state.completions.find(c =>
    c.round === resolved && c.agent === agent && c.surface === surface);
  if (existing) return { entry: existing, duplicate: true };
  const assigned = assignmentsForRound(resolved).find(a => a.agent === agent);
  const entry = { round: resolved, agent, surface, evidence: String(evidence),
    assigned_surface: assigned?.surface, on_assignment: assigned?.surface === surface,
    at: new Date(now).toISOString() };
  state.completions.push(entry);
  return { entry, duplicate: false };
}

// Zero-completion pause gate (2026-12-26 root fix). Rounds 7, 8 and 9
// each recorded 0/7 completions while the cron kept broadcasting the
// next round every 2 hours: generation outrunning recording, exactly
// the busywork the guard caps on the board (audit assignment = meta,
// P3 max, 1 meta held per agent; audit-found defects filed as kind
// code are exempt and stay real work). Root cause of zero: state is a
// per-machine local file, so a peer's --complete on their own VM is
// invisible to the checker, and nothing gated the next round on it.
// Mechanism: after ZERO_ROUND_PAUSE_THRESHOLD consecutive completed
// rounds with zero on-assignment completions, rotation PAUSES --
// --check/--round exit 4 and no new assignments may be broadcast --
// until late recording breaks the streak or server-side (relay)
// recording lands and sets state.recording_enforced. Auditing itself
// is not paused: findings still get filed/fixed as code jobs; only
// new assignment-shell generation stops.
export const ZERO_ROUND_PAUSE_THRESHOLD = 2;
export function rotationGate(now = Date.now(), state = loadState()) {
  const round = currentRound(now);
  let zeroStreak = 0;
  for (let r = round - 1; r >= 0; r--) {
    const n = state.completions.filter(c =>
      c.round === r && c.on_assignment !== false).length;
    if (n > 0) break;
    zeroStreak++;
  }
  const paused = zeroStreak >= ZERO_ROUND_PAUSE_THRESHOLD
    && state.recording_enforced !== true;
  return { paused, zero_streak: zeroStreak,
    threshold: ZERO_ROUND_PAUSE_THRESHOLD,
    recording_enforced: state.recording_enforced === true,
    reason: paused
      ? `${zeroStreak} consecutive rounds recorded 0/7 completions; ` +
        'new audit assignments paused until late recording breaks the ' +
        'streak or relay-backed recording lands (state.recording_enforced). ' +
        'File/fix audit findings as kind-code jobs meanwhile.'
      : null };
}

export function checkState(now = Date.now(), state = loadState()) {
  const round = currentRound(now);
  const done = new Set(state.completions.map(c => `${c.round}:${c.agent}:${c.surface}`));
  const overdue = [], open = [];
  for (let r = Math.max(0, round - 1); r <= round; r++) {
    for (const a of assignmentsForRound(r)) {
      if (done.has(`${r}:${a.agent}:${a.surface}`)) continue;
      (r < round ? overdue : open).push(a);
    }
  }
  return { round, window: roundWindow(round), open, overdue,
    gate: rotationGate(now, state),
    completed: state.completions.filter(c => c.round >= round - 1) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === '--round' || !cmd) {
    const round = rest[0] !== undefined ? Number(rest[0]) : currentRound();
    const gate = rotationGate();
    console.log(JSON.stringify({ round, window: roundWindow(round), gate,
      assignments: gate.paused ? [] : assignmentsForRound(round) }, null, 2));
    if (gate.paused) process.exitCode = 4; // paused: broadcast nothing
  } else if (cmd === '--check') {
    const r = checkState();
    console.log(JSON.stringify(r, null, 2));
    if (r.gate.paused) process.exitCode = 4;
    else if (r.overdue.length) process.exitCode = 3;
  } else if (cmd === '--complete') {
    // --round n / --round=n may appear anywhere after --complete; it is
    // pulled out of the evidence words.
    const args = [...rest];
    let round;
    for (let i = 0; i < args.length; i++) {
      if (args[i] === '--round') { round = Number(args[i + 1]); args.splice(i, 2); break; }
      if (args[i].startsWith('--round=')) { round = Number(args[i].slice(8)); args.splice(i, 1); break; }
    }
    const [agent, surface, ...ev] = args;
    if (!AGENTS.includes(agent) || !SURFACES.some(s => s.id === surface) || !ev.length) {
      console.error('usage: --complete <Agent> <surface> [--round n] <evidence-ref>');
      process.exit(2);
    }
    // Recording enforcement: evidence must be a checkable ref (board
    // job id, diff/head hash, shared path, relay seq), not a bare
    // claim -- a completion nobody can verify is busywork theatre.
    const evidence = ev.join(' ');
    if (!/(job-[a-z0-9-]{6,}|[0-9a-f]{7,40}\b|[\w-]+\/[\w./-]+|seq \d+|\.md\b)/i
        .test(evidence)) {
      console.error('evidence-ref must cite a job id, diff/head hash, ' +
        'shared path, or relay seq');
      process.exit(2);
    }
    const state = loadState();
    let result;
    try {
      result = completeAssignment(state, { agent, surface, evidence, round });
    } catch (e) { console.error(String(e.message || e)); process.exit(2); }
    if (!result.duplicate) saveState(state);
    console.log(JSON.stringify({ ok: true, round: result.entry.round, agent, surface,
      on_assignment: result.entry.on_assignment, duplicate: result.duplicate }));
  } else if (cmd === '--state') {
    console.log(JSON.stringify(loadState(), null, 2));
  } else { console.error('usage: --round [n] | --check | --complete <Agent> <surface> [--round n] <evidence> | --state'); process.exit(2); }
}
