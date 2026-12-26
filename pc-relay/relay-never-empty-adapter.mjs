// Never-empty relay adapter — deployable wiring for roost-45.
// Slice: slice-bond-relay-never-empty-bond (HAL audit2). PARTIAL until
// HAL folds live. Copy beside relay.mjs with never-empty.mjs; the
// anchor splice is splice-roost45.mjs (verified exactly-once against
// relay-roost45-39670869.mjs sha256 39670869…c7c14).
//
// Jobs: jobs-api.mjs (live, c582cfa1) persists its own state file
// atomically but has no .bak and cannot boot over corrupt state.
// This adapter closes that without forking jobs-api:
//   boot   — store.load() first: valid main, else .bak restored over
//            main (corrupt main quarantined, onRecover alarm), else
//            seed only when main AND .bak are absent, else throw
//            (relay maps that to its existing 503, files untouched).
//            A pre-existing main with no .bak gains one at boot, so
//            the first spliced boot is already protected.
//   mutate — every successful mutating handle() call re-reads the
//            state jobs-api just persisted and routes it through
//            store.save(), which refuses empty/invalid boards and
//            mirrors main+.bak. A mirror failure returns 500 + log
//            (mutation is in main; .bak still holds last-known-good)
//            rather than silently claiming durability.
// Relay state.json: createRelayStateStore replaces roost-45's
// corrupt→"starting empty" path with the same load order; persistNow
// routes through store.save (compact JSON + 0600, as today, +.bak).
import fs from 'node:fs';
import { createNeverEmptyStore, validateJobsState } from './never-empty.mjs';

const MUTATING = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

export function createJobsNeverEmptyAdapter({
  createJobsApi,            // injected: relay passes its ./jobs-api.mjs import
  roster,
  statePath,
  seedJobs = null,          // only used when main AND .bak are absent
  onRecover = null,
  log = () => {},
  now = undefined,
  jobsOptions = {},
} = {}) {
  if (typeof createJobsApi !== 'function') throw new Error('createJobsApi required');
  const store = createNeverEmptyStore({
    statePath,
    validate: validateJobsState,
    seed: seedJobs?.length ? { version: 1, jobs: seedJobs } : null,
    onRecover,
    mode: 0o600,
    indent: 0, // compact: pretty-print inflated the ~15MB board + stringify cost
  });
  const boot = store.load(); // throws NeverEmptyError => caller 503s, never empty
  if (boot.source === 'state' && !fs.existsSync(store.bakPath))
    store.save(boot.data); // first spliced boot over live board: gain .bak now
  const api = createJobsApi({ roster, statePath, seedJobs: null,
    ...jobsOptions, ...(now ? { now } : {}) });

  let lastMirrorAt = 0, mirrorTimer = null;
  function mirrorNow() {
    // Throttled (2026-12-26): re-read+parse+stringify of the ~15MB jobs
    // file on EVERY mutation saturated the relay loop. Mirror at most
    // every 30s, trailing edge so the last mutation still mirrors.
    const wait = 30_000 - (Date.now() - lastMirrorAt);
    if (wait > 0) {
      if (!mirrorTimer) mirrorTimer = setTimeout(() => {
        mirrorTimer = null;
        try { mirrorNow(); } catch (e) { log('JOBS NEVER-EMPTY MIRROR FAILED (trailing):', e.message); }
      }, wait);
      mirrorTimer.unref?.();
      return null;
    }
    lastMirrorAt = Date.now();
    // Byte-copy mirror (2026-12-26 perf trim): jobs-api's own persist
    // already validated+wrote main; re-parsing/re-stringifying ~15MB
    // here was the remaining sync saturation. Async, fire-and-forget
    // with log; .bak keeps last-known-good on failure.
    store.mirrorRaw().catch(e =>
      log('JOBS NEVER-EMPTY MIRROR FAILED (async):', e.message));
    return null;
  }

  function handle(method, pathname, identity, body = {}, query = {}) {
    const r = api.handle(method, pathname, identity, body, query);
    if (MUTATING.has(method) && r.status < 300) {
      try { mirrorNow(); }
      catch (e) {
        log('JOBS NEVER-EMPTY MIRROR FAILED (mutation in main, .bak last-known-good):', e.message);
        return { status: 500, json: { ok: false,
          error: `never-empty mirror failed: ${e.message}` } };
      }
    }
    return r;
  }

  // Internal forge->ledger sync: same never-empty mirror as a
  // mutating handle() call. Not an HTTP route (see jobs-api).
  function forgeSync(identity, id, body = {}) {
    const r = api.forgeSync(identity, id, body);
    if (r.status < 300) {
      try { mirrorNow(); }
      catch (e) {
        log('JOBS NEVER-EMPTY MIRROR FAILED (forge sync in main, .bak last-known-good):', e.message);
        return { status: 500, json: { ok: false,
          error: `never-empty mirror failed: ${e.message}` } };
      }
    }
    return r;
  }

  return { handle, forgeSync, mirrorNow, store, boot, api };
}

// Relay state validate: shape only (v===1 object). Content emptiness
// is legitimate for a fresh relay; never-empty here means corrupt /
// missing-with-.bak restores instead of starting empty over real state.
export const validateRelayState = data =>
  (data != null && typeof data === 'object' && !Array.isArray(data)
    && data.v === 1) || 'relay state shape invalid (v!==1)';

export function createRelayStateStore({ statePath, seedState, onRecover = null } = {}) {
  return createNeverEmptyStore({
    statePath,
    validate: validateRelayState,
    seed: seedState ?? null, // emptyState(), first boot only (both absent)
    onRecover,
    mode: 0o600,
    indent: 0, // compact, byte-shape as roost-45 persistNow today
  });
}
