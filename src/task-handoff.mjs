// Warm-worker -> main task handoff (Operator, 2026-12-25 13:59 PST:
// "ensure that the warm worker hands any task to the main agent, so
// the main agent can spawn subagents and delegate and orchestrate
// the work. There's no point having a warm worker if that's the
// worker that ends up actually doing the work.").
//
// Root: the charter said "main only gets involved when the worker
// asks it to delegate" but no mechanism existed for that ask, and
// ack-first said "then do the work" — so the warm parked worker
// ran long tools itself and stopped being responsive, which is the
// exact failure the warm worker exists to prevent.
//
// Mechanism: the warm worker replies naturally first, then writes a
// structured handoff (append-only JSONL events in the agent's CFG
// dir) and returns to its wait loop. Main drains pending handoffs,
// spawns subagents / delegates / orchestrates, marks spawned, then
// done/failed with the result. The warm worker polls for
// done-unrelayed on its wait loop and relays completion naturally
// in-channel. No long tools, file edits, or spawning in the warm
// turn — ever. Inline copies live in peer/agent-peer.mjs and
// hal-listener.mjs (zero-dep single-file clients); keep in sync.

export const HANDOFF_STATES = ['pending', 'spawned', 'done', 'failed'];

const cap = (v, n) => typeof v === 'string' && v.trim()
  ? v.trim().slice(0, n) : null;

// Deterministic id from the originating message so a re-wake /
// duplicate warm turn re-handing the same task dedupes instead of
// spawning twice. Without a msg_id, caller supplies a nonce.
export function handoffId({ msg_id = null, task = '', nonce = null } = {}) {
  const seed = msg_id ? `msg:${msg_id}` : `nonce:${nonce ?? ''}:${task}`;
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  for (let i = 0; i < seed.length; i++) {
    h1 = Math.imul(h1 ^ seed.charCodeAt(i), 0x01000193) >>> 0;
    h2 = Math.imul(h2 + seed.charCodeAt(i), 0x85ebca6b) >>> 0;
  }
  return `th-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function makeHandoff({ channel = null, msg_id = null, from = null,
  task = '', acceptance = null, nonce = null, now = Date.now() } = {}) {
  const t = cap(task, 4000);
  if (!t) return null;
  return {
    id: handoffId({ msg_id, task: t, nonce }),
    kind: 'task-handoff', state: 'pending',
    channel: cap(channel, 64), msg_id: cap(msg_id, 128),
    from: cap(from, 128), task: t, acceptance: cap(acceptance, 2000),
    created_at: now, spawned_ref: null, result: null,
    relayed_at: null,
  };
}

// Fold append-only events into current records. Later events win
// for state/result/relayed; the original task fields never change.
export function foldHandoffs(events = []) {
  const byId = new Map();
  for (const e of events) {
    if (!e || typeof e !== 'object' || !e.id) continue;
    if (e.kind === 'task-handoff' && e.task) {
      if (!byId.has(e.id)) byId.set(e.id, { ...e });
      continue;
    }
    const rec = byId.get(e.id);
    if (!rec) continue;
    if (e.kind === 'task-handoff-spawned' && rec.state === 'pending') {
      rec.state = 'spawned'; rec.spawned_ref = cap(e.spawned_ref, 256);
      rec.spawned_at = e.at ?? null;
    } else if ((e.kind === 'task-handoff-done' || e.kind === 'task-handoff-failed')
        && (rec.state === 'pending' || rec.state === 'spawned')) {
      rec.state = e.kind === 'task-handoff-done' ? 'done' : 'failed';
      rec.result = cap(e.result, 4000); rec.finished_at = e.at ?? null;
    } else if (e.kind === 'task-handoff-relayed' && !rec.relayed_at) {
      rec.relayed_at = e.at ?? null;
    }
  }
  return [...byId.values()].sort((a, b) => a.created_at - b.created_at);
}

export function pendingHandoffs(records = []) {
  return records.filter(r => r.state === 'pending');
}
export function doneUnrelayed(records = []) {
  return records.filter(r => (r.state === 'done' || r.state === 'failed')
    && !r.relayed_at);
}
// A handoff main has not picked up is a stall, not a queue: surface
// it loudly past this age instead of letting it sit silent.
export const HANDOFF_STALE_MS = 5 * 60_000;
export function staleHandoffs(records = [], now = Date.now()) {
  return pendingHandoffs(records)
    .filter(r => now - r.created_at > HANDOFF_STALE_MS);
}
