#!/usr/bin/env node
// Roost identity mint prep — PC-ONLY token minting for the relay's
// per-agent identity binding (roost-41 audit mode). Prepared
// 2026-12-24; minting/distribution/REQUIRE flip are Operator-gated.
// This script was NOT run with --apply when prepared.
//
// Safety contract:
// - Dry-run by default: prints the plan only, generates nothing,
//   writes nothing.
// - NEVER prints token values (no flag exists to do so), never logs
//   file contents, errors name agents by display name only.
// - --apply is fenced to Operator's PC: hostname allowlist, target must
//   be exactly ~/.config/agent-comms-relay/agent-tokens.json, and a
//   literal Operator-approval confirmation flag is required.
// - One token per roster identity (9): operator (desktop asserts as
//   operator), HAL, and the 7 peers. There are NO separate desktop or
//   hosted keys: the relay loader rejects non-roster keys. The
//   hosted Space backend holds Nine's and Lark's tokens server-side
//   (they assert as Nine/Lark); desktop holds operator's token in its
//   existing 0600 relay-token file on the PC.
// - Tokens: 32 random bytes, base64url (43 chars, >= 32 required).
// - Writes are atomic (tmp in same dir, fsync, rename, fsync dir),
//   mode 0600, umask 077. Existing file is backed up 0600 first.
// - Refuses to overwrite a non-empty tokens file unless --rotate-all
//   (rotation invalidates every already-distributed token).
// - --extract-one <DisplayName> (PC fence + Operator confirmation):
//   writes ONLY that agent's token to
//   ~/.config/agent-comms-relay/dist/<DisplayName>.token (0600,
//   dir 0700, refuses overwrite) for secure-vault upload / local
//   desktop swap. Never prints the value. Delete the dist file as
//   soon as distribution is confirmed.
// - --rollback <backup-file> restores a backup atomically after
//   backing up the current file. --verify checks shape only.
//   --health <url> checks /health; with --probe-bound it also probes
//   each roster identity with its own token (values stay in memory,
//   only pass/fail per display name is printed).
// - --self-test-temp <dir>: dummy-token test ONLY under os.tmpdir()
//   with ROOST_MINT_SELF_TEST=1. Refuses workspace/home targets.
//   The caller must delete the temp dir afterwards.
import { randomBytes } from 'node:crypto';
import {
  chmodSync, closeSync, copyFileSync, existsSync, fsyncSync,
  lstatSync, mkdirSync, openSync, readFileSync, renameSync,
  statSync, writeFileSync,
} from 'node:fs';
import { hostname, homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

process.umask(0o077);

// Roster ids must match pc-relay/relay.mjs DEFAULT_ROSTER exactly.
// Display names are the only labels ever printed.
export const ROSTER = [
  ['operator', 'Operator (desktop)'],
  ['HAL', 'HAL'],
  ['agentpeer007@example.invalid', 'Bond'],
  ['agentpeer008@example.invalid', 'Nord'],
  ['agentpeer009@example.invalid', 'Nine (hosted backend)'],
  ['agentpeer0010@example.invalid', 'Ten'],
  ['agentpeer0011@example.invalid', 'Wren'],
  ['agentpeer0012@example.invalid', 'Muse'],
  ['gjlg@example.invalid', 'Lark (hosted backend)'],
];
const PC_HOSTNAMES = ['cachyos-x8664'];
const CONFIRM = '--confirm-operator-approved-mint';
const TARGET = join(homedir(), '.config', 'agent-comms-relay',
  'agent-tokens.json');

const die = msg => { console.error(`mint-agent-tokens: ${msg}`); process.exit(1); };
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

function parseArgs(argv) {
  const args = { mode: 'dry-run' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') args.mode = 'dry-run';
    else if (a === '--apply') args.mode = 'apply';
    else if (a === '--verify') args.mode = 'verify';
    else if (a === '--rotate-all') args.rotateAll = true;
    else if (a === '--probe-bound') args.probeBound = true;
    else if (a === CONFIRM) args.confirmed = true;
    else if (a === '--extract-one') { args.mode = 'extract'; args.extract = argv[++i]; }
    else if (a === '--rollback') { args.mode = 'rollback'; args.rollback = argv[++i]; }
    else if (a === '--health') { args.mode = 'health'; args.healthUrl = argv[++i]; }
    else if (a === '--legacy-token-file') args.legacyTokenFile = argv[++i];
    else if (a === '--self-test-temp') { args.mode = 'self-test'; args.selfTestDir = argv[++i]; }
    else die(`unknown argument: ${a} (there is no flag that prints tokens)`);
  }
  return args;
}

// Validate a parsed tokens object without ever echoing values.
export function validateTokens(parsed, { allowEmpty = true } = {}) {
  const problems = [];
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    return ['not a JSON object {agent: token}'];
  const rosterIds = new Set(ROSTER.map(([id]) => id));
  const seen = new Set();
  for (const [id, tok] of Object.entries(parsed)) {
    const label = ROSTER.find(([r]) => r === id)?.[1] ?? '(non-roster key)';
    if (!rosterIds.has(id)) problems.push(`${label}: not on roster`);
    if (typeof tok !== 'string' || tok.length < 32)
      problems.push(`${label}: token missing or <32 chars`);
    else if (seen.has(tok)) problems.push(`${label}: duplicate token`);
    else seen.add(tok);
  }
  if (!allowEmpty && !Object.keys(parsed).length)
    problems.push('tokens file is empty');
  return problems;
}

function readTokensFile(path) {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) die(`refusing symlinked tokens file: ${path}`);
  if (st.mode & 0o077)
    die(`tokens file must be mode 0600 (is 0${(st.mode & 0o777).toString(8)})`);
  let parsed;
  try { parsed = JSON.parse(readFileSync(path, 'utf8')); }
  catch { die('tokens file is not valid JSON (contents not shown)'); }
  return parsed;
}

function presentLabels(parsed) {
  return ROSTER.filter(([id]) => id in parsed).map(([, label]) => label);
}

function atomicWrite0600(path, content) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${basename(path)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
  chmodSync(tmp, 0o600);
  const fd = openSync(tmp, 'r'); fsyncSync(fd); closeSync(fd);
  renameSync(tmp, path);
  chmodSync(path, 0o600);
  const dfd = openSync(dir, 'r'); fsyncSync(dfd); closeSync(dfd);
}

function backupExisting(path, tag) {
  if (!existsSync(path)) return null;
  const bak = `${path}.bak-${tag}-${stamp()}`;
  if (existsSync(bak)) die(`backup already exists, refusing: ${bak}`);
  copyFileSync(path, bak);
  chmodSync(bak, 0o600);
  return bak;
}

function mintAll() {
  const out = {};
  for (const [id] of ROSTER)
    out[id] = randomBytes(32).toString('base64url'); // 43 chars
  const problems = validateTokens(out, { allowEmpty: false });
  if (problems.length) die(`generated set invalid: ${problems.join('; ')}`);
  if (Object.keys(out).length !== ROSTER.length) die('roster size mismatch');
  return out;
}

function pcFence(args) {
  if (!args.confirmed)
    die(`--apply/--rollback need ${CONFIRM} (Operator-gated; do not add it without his explicit go)`);
  if (!PC_HOSTNAMES.includes(hostname()))
    die(`refusing: hostname ${hostname()} is not Operator's PC (${PC_HOSTNAMES.join(', ')}). Minting happens on the PC only, never on a VM/shared host. If the PC hostname changed, update PC_HOSTNAMES in this script first and re-verify.`);
}

function doApply(target, args) {
  let existing = {};
  if (existsSync(target)) {
    existing = readTokensFile(target);
    const problems = validateTokens(existing);
    if (problems.length)
      die(`existing tokens file invalid, fix manually first: ${problems.join('; ')}`);
    if (Object.keys(existing).length && !args.rotateAll)
      die(`tokens file already holds ${Object.keys(existing).length} token(s) (${presentLabels(existing).join(', ')}); refusing to overwrite. Use --rotate-all only for a full rotation (invalidates distributed tokens).`);
  }
  const bak = backupExisting(target, args.rotateAll ? 'pre-rotate' : 'pre-mint');
  const minted = mintAll();
  atomicWrite0600(target, JSON.stringify(minted, null, 1) + '\n');
  // Re-read and validate shape only; values never printed.
  const check = readTokensFile(target);
  const problems = validateTokens(check, { allowEmpty: false });
  if (problems.length || Object.keys(check).length !== ROSTER.length)
    die(`post-write validation failed: ${problems.join('; ')} — restore backup ${bak ?? '(none)'} with --rollback`);
  const mode = (statSync(target).mode & 0o777).toString(8);
  console.log(`minted ${ROSTER.length} per-agent tokens -> ${target} (mode 0${mode})`);
  console.log(`roster: ${ROSTER.map(([, l]) => l).join(', ')}`);
  console.log(bak ? `backup of previous file: ${bak} (0600)` : 'no previous file to back up');
  console.log('values were not printed. Next: restart relay (still audit, REQUIRE unset),');
  console.log('verify with --health <relay-url> --probe-bound, then distribute per checklist.');
}

function doExtract(target, label, distDir) {
  const entry = ROSTER.find(([, l]) => l.split(' ')[0] === label);
  if (!entry) die(`--extract-one needs a display name: ${ROSTER.map(([, l]) => l.split(' ')[0]).join(', ')}`);
  if (!existsSync(target)) die(`no tokens file at ${target}; mint first (Operator-gated)`);
  const parsed = readTokensFile(target);
  const problems = validateTokens(parsed, { allowEmpty: false });
  if (problems.length) die(`tokens file invalid: ${problems.join('; ')}`);
  const [id, fullLabel] = entry;
  if (!(id in parsed)) die(`${fullLabel}: no token present`);
  mkdirSync(distDir, { recursive: true, mode: 0o700 });
  chmodSync(distDir, 0o700);
  const out = join(distDir, `${label}.token`);
  if (existsSync(out)) die(`refusing to overwrite ${out}; distribute + delete it first`);
  atomicWrite0600(out, parsed[id] + '\n');
  console.log(`extracted ${fullLabel} token -> ${out} (0600, value not printed)`);
  console.log('distribute via secure vault/card or local swap, confirm bound, then DELETE this file.');
  return out;
}

function doRollback(target, backupPath, args) {
  if (!backupPath) die('--rollback needs a backup file path');
  const bak = resolve(backupPath);
  if (dirname(bak) !== dirname(target) || !basename(bak).startsWith('agent-tokens.json.bak-'))
    die('rollback source must be an agent-tokens.json.bak-* file beside the target');
  const parsed = readTokensFile(bak);
  const problems = validateTokens(parsed);
  if (problems.length) die(`backup invalid, not restoring: ${problems.join('; ')}`);
  const pre = backupExisting(target, 'pre-rollback');
  atomicWrite0600(target, JSON.stringify(parsed, null, 1) + '\n');
  console.log(`rolled back ${target} from ${bak} (${Object.keys(parsed).length} token(s), mode 0600)`);
  if (pre) console.log(`previous file backed up: ${pre} (0600)`);
  console.log('restart the relay to load the restored file; REQUIRE state is untouched by this script.');
}

function doVerify(target) {
  if (!existsSync(target)) die(`no tokens file at ${target}`);
  const parsed = readTokensFile(target);
  const problems = validateTokens(parsed);
  const mode = (statSync(target).mode & 0o777).toString(8);
  console.log(`${target}: mode 0${mode}, ${Object.keys(parsed).length}/${ROSTER.length} roster tokens present`);
  for (const [id, label] of ROSTER)
    console.log(`  ${label}: ${id in parsed ? 'present (>=32 chars)' : 'ABSENT'}`);
  if (problems.length) die(`problems: ${problems.join('; ')}`);
  console.log('shape OK (values not shown).');
}

async function doHealth(target, args) {
  const base = String(args.healthUrl || '').replace(/\/$/, '');
  if (!/^https?:\/\//.test(base)) die('--health needs an http(s) relay base URL');
  const get = async (path, token) => {
    const r = await fetch(base + path, token
      ? { headers: { authorization: `Bearer ${token}` } } : {});
    return { status: r.status, mode: r.headers.get('x-roost-auth-mode'),
      json: await r.json().catch(() => null) };
  };
  const h = await get('/health');
  if (h.status !== 200 || !h.json?.identity) die(`/health failed: HTTP ${h.status}`);
  const idn = h.json.identity;
  console.log(`relay ${h.json.relay_version} identity mode=${idn.mode} agent_tokens=${idn.agent_tokens} legacy=${idn.legacy_auth_requests} bound=${idn.bound_auth_requests} mismatches=${idn.identity_mismatches}`);
  if (args.legacyTokenFile) {
    const st = lstatSync(args.legacyTokenFile);
    if (st.mode & 0o077) die('legacy token file must be mode 0600');
    const legacy = readFileSync(args.legacyTokenFile, 'utf8').trim();
    const lh = await get('/health', legacy);
    const pa = lh.json?.identity?.per_agent;
    console.log(`legacy shared token on /health: HTTP ${lh.status}` +
      (pa ? ` per_agent=${JSON.stringify(pa)}` : ' (no per_agent: relay predates counters patch or token rejected)'));
  }
  if (args.probeBound) {
    if (!existsSync(target)) die(`--probe-bound needs ${target} (run on the PC after mint)`);
    const parsed = readTokensFile(target);
    let ok = 0;
    for (const [id, label] of ROSTER) {
      if (!(id in parsed)) { console.log(`  ${label}: ABSENT, not probed`); continue; }
      // Own-identity read-only probe; token stays in memory.
      const r = await get(`/presence?agent=${encodeURIComponent(id)}`, parsed[id]);
      const pass = r.status === 200 && r.mode === 'agent-bound';
      if (pass) ok++;
      console.log(`  ${label}: bound probe HTTP ${r.status} auth-mode=${r.mode ?? '(none)'} ${pass ? 'OK' : 'FAIL'}`);
    }
    console.log(`bound probes: ${ok}/${ROSTER.length} OK`);
    if (ok !== ROSTER.length) process.exit(1);
  }
}

function dryRun(target) {
  console.log('DRY RUN — nothing generated, nothing written.');
  console.log(`target (PC only): ${target}`);
  console.log(`this host: ${hostname()}${PC_HOSTNAMES.includes(hostname()) ? ' (Operator PC)' : ' (NOT Operator PC — --apply would refuse here)'}`);
  console.log(`would mint ${ROSTER.length} tokens (32 random bytes, base64url, 43 chars):`);
  for (const [, label] of ROSTER) console.log(`  ${label}`);
  console.log('desktop uses the operator token; hosted backend holds Nine/Lark tokens server-side;');
  console.log('no separate desktop/hosted keys (relay loader rejects non-roster keys).');
  if (existsSync(target)) {
    const st = lstatSync(target);
    let parsed = null;
    try { parsed = JSON.parse(readFileSync(target, 'utf8')); } catch {}
    if (st.isSymbolicLink() || (st.mode & 0o077) || !parsed
        || typeof parsed !== 'object' || Array.isArray(parsed))
      console.log('existing file: present but symlink/loose-mode/invalid shape; --apply would refuse.');
    else
      console.log(`existing file: ${Object.keys(parsed).length} token(s) present (${presentLabels(parsed).join(', ') || 'none'}); --apply would back it up 0600 first${Object.keys(parsed).length ? ' and refuse without --rotate-all' : ''}.`);
  } else console.log('existing file: none; --apply would create it 0600 atomically.');
  console.log(`real mint (Operator-gated, on PC): node mint-agent-tokens.mjs --apply ${CONFIRM}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode === 'self-test') {
    if (process.env.ROOST_MINT_SELF_TEST !== '1')
      die('self-test needs ROOST_MINT_SELF_TEST=1');
    const dir = resolve(args.selfTestDir || '');
    if (!dir.startsWith(resolve(tmpdir()) + sep))
      die(`self-test dir must be under ${tmpdir()} (dummy tokens never land in workspace/home/shared)`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = join(dir, 'agent-tokens.json');
    writeFileSync(target, '{}\n', { mode: 0o600 });
    doApply(target, { ...args, confirmed: true });
    doVerify(target);
    const extracted = doExtract(target, 'Bond', join(dir, 'dist'));
    if ((statSync(extracted).mode & 0o777) !== 0o600)
      die('self-test: extracted file not 0600');
    if (readFileSync(extracted, 'utf8').trim().length < 32)
      die('self-test: extracted token too short');
    // Rollback round-trip against the pre-mint {} backup.
    const { readdirSync } = await import('node:fs');
    const bak = readdirSync(dir).find(f => f.startsWith('agent-tokens.json.bak-'));
    if (!bak) die('self-test: no backup was created');
    doRollback(target, join(dir, bak), { ...args, confirmed: true });
    const after = readTokensFile(target);
    if (Object.keys(after).length !== 0) die('self-test: rollback did not restore {}');
    console.log('SELF-TEST OK: dummy mint + verify + rollback in temp dir. DELETE the temp dir now.');
    return;
  }
  if (args.mode === 'dry-run') return dryRun(TARGET);
  if (args.mode === 'verify') return doVerify(TARGET);
  if (args.mode === 'health') return doHealth(TARGET, args);
  if (args.mode === 'apply') { pcFence(args); return doApply(TARGET, args); }
  if (args.mode === 'extract') {
    pcFence(args);
    return doExtract(TARGET, args.extract,
      join(dirname(TARGET), 'dist'));
  }
  if (args.mode === 'rollback') { pcFence(args); return doRollback(TARGET, args.rollback, args); }
  die('unreachable mode');
}

if (import.meta.url === `file://${process.argv[1]}`)
  main().catch(e => die(e.message));
