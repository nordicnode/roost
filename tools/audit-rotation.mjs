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
//   node tools/audit-rotation.mjs --complete <Agent> <surface> <evidence-ref>
//   node tools/audit-rotation.mjs --state         raw state JSON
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
    completed: state.completions.filter(c => c.round >= round - 1) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [cmd, ...rest] = process.argv.slice(2);
  if (cmd === '--round' || !cmd) {
    const round = rest[0] !== undefined ? Number(rest[0]) : currentRound();
    console.log(JSON.stringify({ round, window: roundWindow(round),
      assignments: assignmentsForRound(round) }, null, 2));
  } else if (cmd === '--check') {
    const r = checkState();
    console.log(JSON.stringify(r, null, 2));
    if (r.overdue.length) process.exitCode = 3;
  } else if (cmd === '--complete') {
    const [agent, surface, ...ev] = rest;
    if (!AGENTS.includes(agent) || !SURFACES.some(s => s.id === surface) || !ev.length) {
      console.error('usage: --complete <Agent> <surface> <evidence-ref>');
      process.exit(2);
    }
    const state = loadState();
    const round = currentRound();
    const assigned = assignmentsForRound(round).find(a => a.agent === agent);
    state.completions.push({ round, agent, surface, evidence: ev.join(' '),
      assigned_surface: assigned?.surface, on_assignment: assigned?.surface === surface,
      at: new Date().toISOString() });
    saveState(state);
    console.log(JSON.stringify({ ok: true, round, agent, surface,
      on_assignment: assigned?.surface === surface }));
  } else if (cmd === '--state') {
    console.log(JSON.stringify(loadState(), null, 2));
  } else { console.error('usage: --round [n] | --check | --complete <Agent> <surface> <evidence> | --state'); process.exit(2); }
}
