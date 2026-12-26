#!/usr/bin/env node
// Roost GitHub clean-repo sync (deterministic, repeatable).
//
// Problem this solves: the public snapshot repo is a
// scrubbed copy of the canonical agent-comms tree — peer seat ids,
// the relay host and the operator name are replaced with
// example.invalid / Operator placeholders — so scrubbed bytes can
// never hash-match canonical bytes, and nobody could prove which
// canonical revision a GitHub file came from.
//
// Mechanism: the allowlist is exactly `git ls-files` of the clean
// repo (plus this tool, so the sync is reproducible from the public
// tree alone). Each allowlisted file is read from the canonical
// source tree, run through the ordered scrub transforms below, and
// written to the clean repo. A parity manifest
// (canonical-parity.json in the clean repo) records, per path, the
// canonical sha256, the GitHub (scrubbed) sha256, byte counts, the
// canonical epoch, and the transform version — so parity is provable
// by hash even though the bytes differ by design. The manifest
// carries an unsigned signature block with the sha256 of the exact
// payload an operator Ed25519 signature must cover; signing itself
// stays with the operator key holder (this tool never sees a key).
//
// Usage:
//   node tools/github-sync.mjs                 dry-run report only
//   node tools/github-sync.mjs --epoch 11      dry-run, stamp epoch
//   node tools/github-sync.mjs --write --epoch 11
//                                              sync into clean repo
//   node tools/github-sync.mjs --out DIR --epoch 11
//                                              sync into DIR instead
//   node tools/github-sync.mjs --check --epoch 11
//                                              verify clean repo
//                                              matches scrubbed source
//                                              + manifest (exit 3 drift)
//   options: --source DIR (default: this tree)
//            --clean DIR  (default: ../roost-github-clean)
//            --json       machine-readable report
//            --force      allow --write over a dirty clean tree
// Exit: 0 ok, 2 usage/io error, 3 drift (--check),
//       4 secret-scan or syntax-check failure (nothing written).
//
// This file is scrub-stable by construction: the private needles it
// searches for are assembled from fragments, so scrubbing this file
// is a byte-identical no-op and its canonical/GitHub hashes match.
// Keep it that way — never paste a real seat id, host, or name here.
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TRANSFORM_VERSION = 1;
export const MANIFEST_PATH = 'canonical-parity.json';
const SELF_PATH = 'tools/github-sync.mjs';

// Files whose GitHub bytes deliberately come from a different source
// path than the canonical surface of the same name. The live job
// board seed is operational data; the public tree ships the
// committed test fixture in its place (as the epoch-10 snapshot
// already did). The manifest records both hashes honestly.
export const SOURCE_OVERRIDES = {
  'pc-relay/job-board-seed.json': 'test/fixtures/job-board-seed.json',
};

// Private needles, assembled so this file never contains them.
const SEAT_PREFIX = 'nordic' + 'node';          // peer seat id stem
const SEAT_DOMAIN = 'gma' + 'il.com';           // peer seat domain
const LARK_ID = 'gjlg' + '4p51';                // Lark seat id stem
const LARK_DOMAIN = 'xoned' + '.shop';          // Lark seat domain
const OP_NAME = 'Mi' + 'key';                   // operator first name
const OP_SURNAME = 'Bai' + 'ley';               // operator surname
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Ordered scrub transforms. Order matters: host and full seat ids
// first, then stems/domains (covers template literals such as
// `seat${n}@domain`), then escaped-regex forms, then names, then
// private addresses. Replicates the epoch-10 snapshot transforms
// (283/319 files byte-identical at introduction; the rest were
// source-ahead drift) plus escaped forms and private-IP scrubbing.
export const SCRUB_RULES = [
  { id: 'relay-host',
    description: 'tailnet relay host -> relay.example.invalid ' +
      '(plain and backslash-escaped forms)',
    apply: t => t
      .replace(/[a-z0-9-]+\\\.tail[0-9a-f]{6,}\\\.ts\\\.net/gi,
        'relay\\.example\\.invalid')
      .replace(/[a-z0-9-]+\.tail[0-9a-f]{6,}\.ts\.net/gi,
        'relay.example.invalid') },
  { id: 'lark-seat-id',
    description: 'Lark seat id -> gjlg@example.invalid; bare stem -> gjlg',
    apply: t => t
      .replace(new RegExp(`${esc(LARK_ID)}@${esc(LARK_DOMAIN)}`, 'gi'),
        'gjlg@example.invalid')
      .replace(new RegExp(esc(LARK_ID), 'gi'), 'gjlg') },
  { id: 'peer-seat-ids',
    description: 'peer seat ids -> agentpeer<digits>@example.invalid; ' +
      'bare seat stem -> agentpeer; seat domains -> example.invalid ' +
      '(plain and backslash-escaped forms)',
    apply: t => t
      .replace(new RegExp(
        `${esc(SEAT_PREFIX)}([0-9]+)@${esc(SEAT_DOMAIN)}`, 'gi'),
        'agentpeer$1@example.invalid')
      .replace(new RegExp(esc(SEAT_PREFIX), 'gi'), 'agentpeer')
      .replace(new RegExp(`@${esc(SEAT_DOMAIN)}`, 'gi'),
        '@example.invalid')
      .replace(new RegExp(`@${esc(LARK_DOMAIN)}`, 'gi'),
        '@example.invalid')
      .split(`@${SEAT_DOMAIN.replace('.', '\\.')}`)
        .join('@example\\.invalid')
      .split(`@${LARK_DOMAIN.replace('.', '\\.')}`)
        .join('@example\\.invalid') },
  { id: 'operator-name',
    description: 'operator name -> Operator/operator/OPERATOR by case',
    apply: t => t
      .split(OP_NAME.toUpperCase()).join('OPERATOR')
      .split(OP_NAME).join('Operator')
      .split(OP_NAME.toLowerCase()).join('operator')
      .split(OP_SURNAME).join('Operator') },
  { id: 'private-addresses',
    description: 'CGNAT/RFC1918 addresses -> 192.0.2.1 (TEST-NET-1)',
    apply: t => t.replace(
      /\b(?:100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])|10|192\.168|172\.(?:1[6-9]|2[0-9]|3[01]))(?:\.[0-9]{1,3}){2,3}\b/g,
      '192.0.2.1') },
];

export function scrubText(text) {
  let out = String(text);
  for (const rule of SCRUB_RULES) out = rule.apply(out);
  return out;
}

// Post-scrub verification: zero private needles or secret shapes may
// survive into the public tree. Returns [{path, rule}] hits (rule
// names only — never the matched private value).
const SECRET_SHAPES = [
  ['private-key-block',
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{20,}\b/],
  ['github-pat', /\bgithub_pat_[A-Za-z0-9_]{20,}\b/],
  ['api-key-sk', /\bsk-[A-Za-z0-9_-]{20,}\b/],
  ['aws-access-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/],
];
const NEEDLE_SHAPES = [
  ['peer-seat-stem', new RegExp(esc(SEAT_PREFIX), 'i')],
  ['lark-seat-id', new RegExp(esc(LARK_ID), 'i')],
  ['seat-domain', new RegExp(`${esc(SEAT_DOMAIN)}|${esc(LARK_DOMAIN)}`, 'i')],
  ['relay-host', /[a-z0-9-]+\.tail[0-9a-f]{6,}\.ts\.net/i],
  ['operator-name', new RegExp(`${esc(OP_NAME)}|${esc(OP_SURNAME)}`, 'i')],
  ['private-address',
    /\b(?:100\.(?:6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])|10|192\.168|172\.(?:1[6-9]|2[0-9]|3[01]))(?:\.[0-9]{1,3}){2,3}\b/],
];
export function scanText(path, text) {
  const hits = [];
  for (const [rule, re] of [...NEEDLE_SHAPES, ...SECRET_SHAPES])
    if (re.test(text)) hits.push({ path, rule });
  return hits;
}

export const sha256 = buf =>
  createHash('sha256').update(buf).digest('hex');

// Deterministic JSON: recursively sorted keys, 2-space indent,
// trailing newline. No timestamps anywhere — same inputs, same bytes.
export function canonicalJson(value) {
  if (Array.isArray(value))
    return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.keys(value).sort().map(k =>
      `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}
const prettyJson = value => `${JSON.stringify(value, null, 2)}\n`;

function gitLsFiles(cleanDir) {
  const r = spawnSync('git', ['-C', cleanDir, 'ls-files'],
    { encoding: 'utf8' });
  if (r.status !== 0)
    throw new Error(`git ls-files failed in ${cleanDir}: ${r.stderr}`);
  return r.stdout.split('\n').filter(Boolean).sort();
}

function gitDirtyTracked(cleanDir) {
  const r = spawnSync('git', ['-C', cleanDir, 'status', '--porcelain'],
    { encoding: 'utf8' });
  if (r.status !== 0) return [];
  return r.stdout.split('\n').filter(l => l && !l.startsWith('??'));
}

// Build the full sync plan in memory: scrubbed bytes + manifest.
// Nothing is written here; callers decide dry-run/write/check.
export function buildPlan({ sourceDir, cleanDir, epoch = null }) {
  const allowlist = gitLsFiles(cleanDir);
  // The parity manifest itself is excluded: once committed it joins
  // the allowlist, and a manifest cannot carry its own hash — its
  // entry would hash the previous manifest bytes, so every --write
  // would invalidate the next --check (epoch-13 sync, 2026-12-25).
  const paths = [...new Set([...allowlist, SELF_PATH])]
    .filter(path => path !== MANIFEST_PATH).sort();
  const files = {};
  const outputs = new Map(); // path -> Buffer (scrubbed bytes)
  const missing = [];
  const substituted = [];
  let scrubbedChanged = 0;
  let identical = 0;

  for (const path of paths) {
    const override = SOURCE_OVERRIDES[path];
    const canonicalPath = join(sourceDir, path);
    const githubSourcePath = join(sourceDir, override || path);
    if (!existsSync(githubSourcePath)) {
      // Allowlisted but absent from source (e.g. .gitignore exists
      // only in the clean repo): preserve the clean copy untouched
      // and say so in the manifest instead of inventing bytes.
      missing.push(path);
      const existing = join(cleanDir, path);
      const githubBytes = existsSync(existing)
        ? readFileSync(existing) : null;
      if (githubBytes) outputs.set(path, githubBytes);
      files[path] = {
        canonical_sha256: null,
        canonical_bytes: null,
        github_sha256: githubBytes ? sha256(githubBytes) : null,
        github_bytes: githubBytes ? githubBytes.length : null,
        scrubbed: false,
        source_missing: true,
      };
      continue;
    }
    const canonicalBytes = existsSync(canonicalPath)
      ? readFileSync(canonicalPath) : readFileSync(githubSourcePath);
    const githubSourceBytes = readFileSync(githubSourcePath);
    let githubBytes;
    let binary = false;
    try {
      const text = new TextDecoder('utf-8', { fatal: true })
        .decode(githubSourceBytes);
      githubBytes = Buffer.from(scrubText(text), 'utf8');
    } catch {
      binary = true;
      githubBytes = githubSourceBytes;
    }
    const scrubbed = !githubBytes.equals(githubSourceBytes);
    if (scrubbed) scrubbedChanged++; else identical++;
    if (override) substituted.push(path);
    outputs.set(path, githubBytes);
    files[path] = {
      canonical_sha256: sha256(canonicalBytes),
      canonical_bytes: canonicalBytes.length,
      github_sha256: sha256(githubBytes),
      github_bytes: githubBytes.length,
      scrubbed,
      ...(override ? {
        source_override: override,
        github_source_sha256: sha256(githubSourceBytes),
      } : {}),
      ...(binary ? { binary: true } : {}),
    };
  }

  const manifest = {
    schema: 1,
    kind: 'roost-canonical-parity',
    transform_version: TRANSFORM_VERSION,
    canonical_epoch: epoch,
    epoch_placeholder: epoch === null,
    manifest_path: MANIFEST_PATH,
    allowlist: 'git ls-files of the clean repo, plus ' + SELF_PATH,
    note: 'GitHub bytes are scrubbed canonical bytes; they cannot ' +
      'hash-match canonical by design. Parity = this manifest: ' +
      'canonical_sha256 is the canonical surface hash at ' +
      'canonical_epoch, github_sha256 is the scrubbed file hash, ' +
      'reproducible by running tools/github-sync.mjs with ' +
      'transform_version. Roster/relay values in the public tree ' +
      'are placeholders; real values come from private config ' +
      '(AGENT_COMMS_ROSTER / AGENT_COMMS_RELAY_URL), never this repo.',
    scrub_rules: SCRUB_RULES.map(({ id, description }) =>
      ({ id, description })),
    counts: {
      files: paths.length,
      scrubbed_changed: scrubbedChanged,
      identical,
      source_missing: missing.length,
      substituted: substituted.length,
    },
    files,
  };
  manifest.signature = {
    status: 'unsigned-pending-operator-signature',
    algorithm: 'Ed25519',
    key_id: null,
    signature: null,
    signed_payload_sha256: sha256(Buffer.from(canonicalJson(manifest))),
  };
  return { allowlist, paths, outputs, manifest, missing, substituted };
}

export function verifyPlan(plan) {
  const hits = [];
  for (const [path, bytes] of plan.outputs)
    hits.push(...scanText(path, bytes.toString('utf8')));
  hits.push(...scanText(MANIFEST_PATH, prettyJson(plan.manifest)));
  return hits;
}

// Syntax-check every scrubbed .mjs by parsing (never executing) in
// one child process via vm.SourceTextModule — 260+ `node --check`
// spawns took over a minute on the VM; this takes seconds. Files go
// through a temp tree so what is parsed is exactly what would be
// published. Falls back to pooled `node --check` if the VM-modules
// flag is unavailable.
const PARSE_CHILD = `
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const [root, listPath] = process.argv.slice(1);
const failures = [];
for (const path of JSON.parse(readFileSync(listPath, 'utf8'))) {
  try {
    new vm.SourceTextModule(readFileSync(join(root, path), 'utf8'));
  } catch (err) {
    failures.push({ path, error: String(err.message).split('\\n')[0] });
  }
}
console.log(JSON.stringify(failures));
`;
export async function syntaxCheck(plan) {
  const tmp = mkdtempSync(join(tmpdir(), 'roost-github-sync-'));
  try {
    const paths = [...plan.outputs.keys()]
      .filter(path => path.endsWith('.mjs')).sort();
    for (const path of paths) {
      const dest = join(tmp, path);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, plan.outputs.get(path));
    }
    const listPath = join(tmp, '.parse-list.json');
    writeFileSync(listPath, JSON.stringify(paths));
    const r = spawnSync(process.execPath,
      ['--experimental-vm-modules', '--input-type=module',
       '-e', PARSE_CHILD, tmp, listPath],
      { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (r.status === 0) {
      try { return JSON.parse(r.stdout.trim().split('\n').pop()); }
      catch { /* fall through to node --check pool */ }
    }
    const failures = [];
    const queue = [...paths];
    const checkOne = path => new Promise(done => {
      const child = spawn(process.execPath,
        ['--check', join(tmp, path)]);
      let stderr = '';
      child.stderr.on('data', d => { stderr += d; });
      child.on('close', status => {
        if (status !== 0)
          failures.push({ path, error: stderr.split('\n')[0] });
        done();
      });
    });
    await Promise.all(Array.from(
      { length: Math.min(16, queue.length) }, async () => {
        while (queue.length) await checkOne(queue.shift());
      }));
    return failures.sort((a, b) => a.path.localeCompare(b.path));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function writePlan(plan, destDir, sourceDir) {
  let written = 0;
  let unchanged = 0;
  for (const [path, bytes] of plan.outputs) {
    const dest = join(destDir, path);
    if (existsSync(dest) && readFileSync(dest).equals(bytes)) {
      unchanged++;
      continue;
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, bytes);
    const src = join(sourceDir, SOURCE_OVERRIDES[path] || path);
    if (existsSync(src) && (statSync(src).mode & 0o111))
      chmodSync(dest, 0o755);
    written++;
  }
  const manifestDest = join(destDir, MANIFEST_PATH);
  const manifestBytes = Buffer.from(prettyJson(plan.manifest));
  if (!(existsSync(manifestDest) &&
        readFileSync(manifestDest).equals(manifestBytes))) {
    writeFileSync(manifestDest, manifestBytes);
    written++;
  } else unchanged++;
  return { written, unchanged };
}

function diffAgainstDest(plan, destDir) {
  const changed = [];
  const absent = [];
  for (const [path, bytes] of plan.outputs) {
    const dest = join(destDir, path);
    if (!existsSync(dest)) absent.push(path);
    else if (!readFileSync(dest).equals(bytes)) changed.push(path);
  }
  const manifestDest = join(destDir, MANIFEST_PATH);
  const manifestState = !existsSync(manifestDest) ? 'absent'
    : readFileSync(manifestDest)
        .equals(Buffer.from(prettyJson(plan.manifest)))
      ? 'current' : 'differs';
  return { changed, absent, manifest: manifestState };
}

function parseArgs(argv) {
  const opts = { mode: 'dry-run', epoch: null, json: false,
    force: false, source: null, clean: null, out: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--write') opts.mode = 'write';
    else if (a === '--check') opts.mode = 'check';
    else if (a === '--dry-run') opts.mode = 'dry-run';
    else if (a === '--json') opts.json = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--epoch') opts.epoch = Number(argv[++i]);
    else if (a === '--source') opts.source = argv[++i];
    else if (a === '--clean') opts.clean = argv[++i];
    else if (a === '--out') opts.out = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  if (opts.epoch !== null &&
      (!Number.isInteger(opts.epoch) || opts.epoch < 0))
    throw new Error('--epoch must be a non-negative integer');
  return opts;
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  const here = dirname(fileURLToPath(import.meta.url));
  const sourceDir = resolve(opts.source || join(here, '..'));
  const cleanDir = resolve(opts.clean ||
    join(sourceDir, '..', 'roost-github-clean'));
  if (opts.out && opts.mode === 'dry-run') opts.mode = 'out';
  const destDir = opts.out ? resolve(opts.out) : cleanDir;
  if (destDir === sourceDir)
    throw new Error('destination must not be the source tree');

  const plan = buildPlan({ sourceDir, cleanDir, epoch: opts.epoch });
  const scanHits = verifyPlan(plan);
  const syntaxFailures = await syntaxCheck(plan);
  const diff = diffAgainstDest(plan, destDir);
  const report = {
    mode: opts.mode,
    epoch: opts.epoch,
    epoch_placeholder: opts.epoch === null,
    transform_version: TRANSFORM_VERSION,
    source: sourceDir,
    clean: cleanDir,
    dest: destDir,
    allowlist_files: plan.allowlist.length,
    planned_files: plan.paths.length,
    counts: plan.manifest.counts,
    source_missing: plan.missing,
    substituted: plan.substituted,
    secret_scan_hits: scanHits,
    syntax_failures: syntaxFailures,
    dest_diff: {
      changed: diff.changed.length,
      absent: diff.absent,
      manifest: diff.manifest,
      changed_paths: diff.changed,
    },
    signature_status: plan.manifest.signature.status,
    signed_payload_sha256:
      plan.manifest.signature.signed_payload_sha256,
  };

  if (scanHits.length || syntaxFailures.length) {
    report.result = 'FAIL: secret scan / syntax check; nothing written';
    printReport(report, opts.json);
    return 4;
  }
  if (opts.mode === 'write' || opts.mode === 'out') {
    if (opts.mode === 'write' && !opts.force) {
      const dirty = gitDirtyTracked(cleanDir);
      if (dirty.length) {
        report.result = 'REFUSED: clean repo has uncommitted tracked ' +
          'changes (commit/stash them, or pass --force)';
        report.dirty_tracked = dirty;
        printReport(report, opts.json);
        return 2;
      }
    }
    report.write = writePlan(plan, destDir, sourceDir);
    report.result = 'written';
  } else if (opts.mode === 'check') {
    const drift = diff.changed.length + diff.absent.length +
      (diff.manifest === 'current' ? 0 : 1);
    report.result = drift ? `DRIFT: ${drift} path(s)` : 'in parity';
    printReport(report, opts.json);
    return drift ? 3 : 0;
  } else {
    report.result = 'dry-run: nothing written';
  }
  printReport(report, opts.json);
  return 0;
}

function printReport(report, json) {
  if (json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  const c = report.counts;
  console.log(
    `github-sync ${report.mode}: epoch ` +
    `${report.epoch_placeholder ? 'PLACEHOLDER (pass --epoch N)'
      : report.epoch}, transform v${report.transform_version}`);
  console.log(
    `  files ${report.planned_files} (allowlist ` +
    `${report.allowlist_files} + self), scrubbed-changed ` +
    `${c.scrubbed_changed}, identical ${c.identical}, ` +
    `source-missing ${c.source_missing}, substituted ${c.substituted}`);
  if (report.source_missing.length)
    console.log(`  source-missing: ${report.source_missing.join(', ')}`);
  if (report.substituted.length)
    console.log(`  substituted: ${report.substituted.join(', ')}`);
  console.log(
    `  secret scan hits ${report.secret_scan_hits.length}, ` +
    `syntax failures ${report.syntax_failures.length}`);
  for (const h of report.secret_scan_hits)
    console.log(`    SCAN ${h.path}: ${h.rule}`);
  for (const f of report.syntax_failures)
    console.log(`    SYNTAX ${f.path}: ${f.error}`);
  console.log(
    `  dest diff: ${report.dest_diff.changed} changed, ` +
    `${report.dest_diff.absent.length} absent, manifest ` +
    `${report.dest_diff.manifest}`);
  if (report.write)
    console.log(`  wrote ${report.write.written}, ` +
      `unchanged ${report.write.unchanged}`);
  console.log(`  signature: ${report.signature_status} ` +
    `(payload sha256 ${report.signed_payload_sha256})`);
  console.log(`  ${report.result}`);
}

if (process.argv[1] &&
    resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(code => process.exit(code)).catch(err => {
    console.error(`github-sync: ${err.message}`);
    process.exit(2);
  });
}
