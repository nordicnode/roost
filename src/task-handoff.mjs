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
    attempt: 1, last_activity_at: now, respawn_count: 0,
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
    rec.attempt = rec.attempt ?? 1;
    rec.last_activity_at = rec.last_activity_at ?? rec.created_at ?? null;
    const attemptOk = e.attempt === rec.attempt || (e.attempt == null && rec.attempt === 1); // legacy no-attempt only pre-respawn; after respawn null is fenced
    if (e.kind === 'task-handoff-spawned' && rec.state === 'pending') {
      rec.state = 'spawned'; rec.spawned_ref = cap(e.spawned_ref, 256);
      rec.spawned_at = e.at ?? null; rec.last_activity_at = e.at ?? rec.last_activity_at;
    } else if (e.kind === 'task-handoff-progress' && attemptOk
        && (rec.state === 'pending' || rec.state === 'spawned')) {
      rec.last_activity_at = e.at ?? rec.last_activity_at;
      rec.progress = cap(e.note, 500) ?? rec.progress ?? null;
    } else if (e.kind === 'task-handoff-respawned' && rec.state === 'spawned') {
      // Replace a quiet/stalled worker: attempt fences the old one,
      // so its late done/progress can never close the replacement.
      rec.attempt += 1; rec.spawned_ref = cap(e.spawned_ref, 256);
      rec.spawned_at = e.at ?? null; rec.last_activity_at = e.at ?? rec.last_activity_at;
      rec.respawn_count = (rec.respawn_count ?? 0) + 1;
      rec.progress = cap(e.note, 500) ?? 'respawned: previous worker quiet';
    } else if ((e.kind === 'task-handoff-done' || e.kind === 'task-handoff-failed')
        && attemptOk
        && (rec.state === 'pending' || rec.state === 'spawned')) {
      rec.state = e.kind === 'task-handoff-done' ? 'done' : 'failed';
      rec.result = cap(e.result, 4000); rec.finished_at = e.at ?? null;
      rec.last_activity_at = e.at ?? rec.last_activity_at;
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

// Quiet-subagent watchdog (Operator, 2026-12-26: "root cause fix it.
// Work must never suffer", after landing work went quiet ~30m and
// only Operator noticing caught it). Root: spawned handoffs had no
// progress, deadline or replacement path -- staleHandoffs only
// covered pending, so a spawned worker could go silent forever.
// Now: pending >5m = spawn now; spawned with no activity >10m =
// check (main verifies the worker is alive / sends follow-up and
// marks progress); >20m = replace (respawn at attempt+1, old
// worker fenced). Work never waits on a silent worker.
export const HANDOFF_QUIET_MS = 10 * 60_000;
export const HANDOFF_STALLED_MS = 20 * 60_000;
export function watchdogHandoffs(records = [], now = Date.now()) {
  const out = [];
  for (const r of records) {
    if (r.state === 'pending' && now - r.created_at > HANDOFF_STALE_MS) {
      out.push({ id: r.id,
        action: now - r.created_at > 24 * 60 * 60_000 ? 'triage' : 'spawn',
        state: r.state,
        attempt: r.attempt ?? 1, quiet_ms: now - r.created_at,
        task: String(r.task ?? '').slice(0, 200) });
    } else if (r.state === 'spawned') {
      const quiet = now - (r.last_activity_at ?? r.spawned_at ?? r.created_at);
      if (quiet > 24 * 60 * 60_000) {
        // Ancient backlog is triage (close or re-register), not a
        // live replacement -- flooding replace would bury real stalls.
        out.push({ id: r.id, action: 'triage', state: r.state,
          attempt: r.attempt ?? 1, quiet_ms: quiet,
          spawned_ref: r.spawned_ref ?? null,
          task: String(r.task ?? '').slice(0, 200) });
      } else if (quiet > HANDOFF_STALLED_MS) {
        out.push({ id: r.id, action: 'replace', state: r.state,
          attempt: r.attempt ?? 1, next_attempt: (r.attempt ?? 1) + 1,
          quiet_ms: quiet, spawned_ref: r.spawned_ref ?? null,
          task: String(r.task ?? '').slice(0, 200) });
      } else if (quiet > HANDOFF_QUIET_MS) {
        out.push({ id: r.id, action: 'check', state: r.state,
          attempt: r.attempt ?? 1, quiet_ms: quiet,
          spawned_ref: r.spawned_ref ?? null,
          task: String(r.task ?? '').slice(0, 200) });
      }
    }
  }
  const rank = { replace: 0, check: 1, spawn: 2, triage: 3 };
  return out.sort((a, b) => rank[a.action] - rank[b.action]
    || (a.action === 'spawn' ? a.quiet_ms - b.quiet_ms
        : b.quiet_ms - a.quiet_ms));
}
