// Relay never-empty state store — corrupt state never starts empty.
// Slice: slice-bond-relay-never-empty-bond. PARTIAL until live proof on PC relay.
// Reuses the jobs-api persistence pattern (tmp-in-same-dir + fsync + atomic
// rename) and adds the broader guarantee jobs-api explicitly left here:
// a last-known-good `.bak` beside every state file, restored on corrupt /
// missing / empty main state. Only a deliberate seed (or explicit
// allowEmptyInit) may create a fresh board; everything else fails closed
// with files left byte-untouched for forensics.
//
// Load order: main (valid) → .bak (valid, restored over main, corrupt main
// quarantined to `.corrupt-<ts>`) → seed (only if main AND .bak absent) →
// throw NeverEmptyError. "Valid" = parseable JSON + caller validate(data)
// returns true; validate must reject empty boards (e.g. jobs.length === 0)
// unless allowEmptyInit, so an emptied state file counts as corrupt.
import fs from 'node:fs';
import path from 'node:path';

export class NeverEmptyError extends Error {
  constructor(msg) { super(msg); this.name = 'NeverEmptyError'; this.code = 'never_empty'; }
}

function atomicWrite(file, text, mode = null) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}`);
  const fd = fs.openSync(tmp, 'w', mode ?? 0o666);
  if (mode != null) fs.chmodSync(tmp, mode); // umask-proof (relay state is 0600)
  try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
  try { const dfd = fs.openSync(dir, 'r'); fs.fsyncSync(dfd); fs.closeSync(dfd); } catch { /* best-effort */ }
}

// Async twin of atomicWrite: same tmp+fsync+rename durability, but the
// write/fsync wait happens off the event loop. 2026-12-26 root cause of
// the desktop being unresponsive: relay state (11MB) + jobs state
// (15MB) were synchronously stringified, written and fsynced TWICE
// (main + .bak) on a 25ms coalesce / per jobs mutation, saturating
// the relay loop (health 8-14s, timeouts). Saves are now async and
// coalesced to the latest snapshot; .bak mirrors at most once a
// minute. Crash-loss window is one in-flight write; clients dedupe.
async function atomicWriteAsync(file, text, mode = null) {
  const dir = path.dirname(file);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}`);
  const fh = await fs.promises.open(tmp, 'w', mode ?? 0o666);
  try {
    if (mode != null) await fh.chmod(mode);
    await fh.writeFile(text);
    await fh.sync();
  } finally { await fh.close(); }
  await fs.promises.rename(tmp, file);
  try {
    const dh = await fs.promises.open(dir, 'r');
    try { await dh.sync(); } finally { await dh.close(); }
  } catch { /* best-effort */ }
}

function tryLoad(file, validate) {
  if (!fs.existsSync(file)) return { state: 'missing' };
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { state: 'corrupt', why: `unreadable: ${e.message}` }; }
  if (!raw.trim()) return { state: 'corrupt', why: 'empty file' };
  let data;
  try { data = JSON.parse(raw); } catch (e) { return { state: 'corrupt', why: `JSON corrupt: ${e.message}` }; }
  let verdict;
  try { verdict = validate(data); } catch (e) { return { state: 'corrupt', why: `validate threw: ${e.message}` }; }
  if (verdict !== true) return { state: 'corrupt', why: typeof verdict === 'string' ? verdict : 'validate rejected (empty/wrong shape)' };
  return { state: 'ok', data, raw };
}

export function createNeverEmptyStore({
  statePath,                 // required
  validate = () => true,     // (data) => true | string-why-not; must reject empty
  seed = null,               // data object for first boot only (main+.bak absent)
  allowEmptyInit = false,    // explicit deliberate fresh/empty board; never default
  now = () => Date.now(),
  onRecover = null,          // (info) => void — alarm hook, called on .bak restore
  mode = null,               // file mode for main+.bak (relay passes 0o600)
  indent = 1,                // JSON indent; relay state passes 0 (compact, as today)
} = {}) {
  if (!statePath) throw new Error('statePath required');
  const bakPath = statePath + '.bak';

  let writeInFlight = null;   // Promise of the running async save
  let pendingText = null;     // latest snapshot queued behind it
  let lastBakAt = 0;
  let lastError = null;

  async function drainWrites() {
    while (pendingText != null) {
      const text = pendingText;
      pendingText = null;
      await atomicWriteAsync(statePath, text, mode);
      if (Date.now() - lastBakAt >= 60_000) {
        lastBakAt = Date.now();
        await atomicWriteAsync(bakPath, text, mode);
      }
    }
  }

  // Validate synchronously (callers rely on the throw), then queue an
  // async coalesced write of the latest snapshot. Returns a promise
  // for the drain; fire-and-forget callers are safe (errors are kept
  // in lastError and surfaced by flush(), never unhandled).
  function save(data) {
    const verdict = validate(data);
    if (verdict !== true && !allowEmptyInit)
      throw new NeverEmptyError(`refusing to save invalid/empty state: ${typeof verdict === 'string' ? verdict : 'validate rejected'}`);
    pendingText = JSON.stringify(data, null, indent);
    if (!writeInFlight) {
      writeInFlight = drainWrites()
        .catch(e => { lastError = e; })
        .finally(() => { writeInFlight = null; });
    }
    return writeInFlight;
  }

  // Synchronous save for boot/seed and shutdown flush paths.
  function saveSync(data) {
    const verdict = validate(data);
    if (verdict !== true && !allowEmptyInit)
      throw new NeverEmptyError(`refusing to save invalid/empty state: ${typeof verdict === 'string' ? verdict : 'validate rejected'}`);
    const text = JSON.stringify(data, null, indent);
    atomicWrite(statePath, text, mode);
    atomicWrite(bakPath, text, mode);
    lastBakAt = Date.now();
  }

  // Byte-copy mirror to .bak without parse/stringify (2026-12-26
  // perf trim): caller guarantees the main file was just written by
  // a validating writer; we only refuse empty/non-object bytes so a
  // truncated main never overwrites last-known-good.
  async function mirrorRaw() {
    const buf = await fs.promises.readFile(statePath);
    const head = buf.subarray(0, 64).toString('utf8').trimStart();
    if (buf.length < 32 || !head.startsWith('{'))
      throw new NeverEmptyError('refusing to mirror empty/non-object state bytes');
    await atomicWriteAsync(bakPath, buf, mode);
    lastBakAt = Date.now();
    return buf.length;
  }

  async function flush() {
    if (writeInFlight) await writeInFlight;
    if (lastError) { const e = lastError; lastError = null; throw e; }
  }

  function load() {
    const main = tryLoad(statePath, validate);
    if (main.state === 'ok') return { data: main.data, source: 'state', recovered: false };
    const bak = tryLoad(bakPath, validate);
    if (bak.state === 'ok') {
      // Restore .bak over main; quarantine a corrupt main for forensics.
      let quarantined = null;
      if (main.state === 'corrupt') {
        quarantined = `${statePath}.corrupt-${now()}`;
        fs.renameSync(statePath, quarantined);
      }
      atomicWrite(statePath, bak.raw, mode);
      const info = { data: bak.data, source: 'bak', recovered: true, mainWhy: main.why || main.state, quarantined };
      onRecover?.(info);
      return info;
    }
    if (main.state === 'missing' && bak.state === 'missing') {
      if (seed != null) { saveSync(seed); return { data: JSON.parse(JSON.stringify(seed)), source: 'seed', recovered: false }; }
      if (allowEmptyInit) return { data: null, source: 'empty-init', recovered: false };
      throw new NeverEmptyError('no state file, no .bak, no seed — refusing to start empty');
    }
    // Something existed but nothing valid: fail closed, touch nothing.
    throw new NeverEmptyError(
      `state unrecoverable (main: ${main.why || main.state}; .bak: ${bak.why || bak.state}) — refusing to start empty, files untouched`);
  }

  return { load, save, saveSync, mirrorRaw, flush, statePath, bakPath };
}

// Jobs-board validate: non-empty jobs array (shape depth is jobs-api's job;
// here we only gate the never-empty boundary before createJobsApi runs).
export const validateJobsState = data =>
  (Array.isArray(data?.jobs) && data.jobs.length > 0) || 'jobs missing/empty — never-empty violation';
