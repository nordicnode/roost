#!/usr/bin/env node
// HAL-side plain-text publish manifest. Peers only READ the output;
// nobody is asked to run this. Fail-closed publish gate:
//   - immutable: refuses to overwrite an existing manifest (a change
//     is a NEW version dir + manifest, never an in-place edit)
//   - deny-list: secret-shaped / archive / generated-dir paths refuse
//     the whole publish, named in the error
//   - caps: per-file, per-tree and file-count limits refuse oversize
//   - tombstones + parent pin are first-class manifest entries
//   - tree_sha256 recipe "roost-tree-v2" (exact bytes in
//     docs/FILE-SHARING.md) covers version, parent, bytes and
//     tombstones, not just file hashes
//   - optional Ed25519 signature over
//     "roost-manifest-v1\n<version>\n<tree_sha256>\n"
// Verify mode recomputes the tree hash, per-file hashes (against a
// local mirror root) and the signature, so a reader can check a
// manifest without trusting the publisher's arithmetic.
//
// Usage:
//   plain-text-manifest.mjs <version> <out.json> [options] <path=localfile>...
//     --parent <tree_sha256|->        parent version pin (default -)
//     --tombstone delete:<path>       explicit delete vs parent
//     --tombstone rename:<old>:<new>  explicit rename vs parent
//     --sign-key <private-key.pem>    Ed25519 sign (HAL-side only;
//                                     key is read locally, never output)
//     --require-signature             refuse an unsigned manifest
//     --max-file-bytes <n>            default 262144 (collab cap; split larger)
//     --max-tree-bytes <n>            default 2097152 (2 MiB)
//     --max-files <n>                 default 128
//   plain-text-manifest.mjs --verify <manifest.json> [mirror-root]
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// Per-file cap = collab doc cap (262144): anything larger is split
// into content-addressed view-only parts (splitTextParts) under a
// SOURCE-INDEX, never published whole where peers cannot open it.
export const CAPS = { maxFileBytes: 262144, maxTreeBytes: 2097152, maxFiles: 128 };

// Secret-shaped names only: env files, key/cert/archive extensions,
// ssh key basenames, and separator-delimited (or bare)
// token/secret/credential/password basenames. Source files that
// merely mention tokens (TokenStore.java) pass.
const DENY_BASENAME = /^(\.env(\..*)?|\.netrc|\.npmrc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)(\..*)?|.*\.(key|pem|p12|pfx|keystore|jks|crt|cer|der|tar|tgz|gz|zip|7z|rar|apk|dex|class|sh|bash|zsh|ps1|bat|cmd)|[^/]*[-_.](token|secret|credentials?|password)([-_.][^/]*)?|(token|secret|credentials?|password)([-_.][^/]*)?)$/i;
// Install/update/build scripts are the execution-risk shape itself:
// never distributed, whatever the extension (build.sh bit us in 1503).
const DENY_SCRIPT = /^(install|update|setup|build|bootstrap|deploy)([-_.][^/]*)?$/i;
const DENY_SEGMENT = /^(\.ssh|\.aws|\.gnupg|\.git|node_modules|build|dist|target|vendor|__pycache__)$/i;

export function denyReason(path) {
  const segments = String(path).split('/');
  for (const seg of segments) {
    if (DENY_SEGMENT.test(seg)) return `denied directory segment: ${seg}`;
  }
  const base = segments[segments.length - 1];
  if (DENY_BASENAME.test(base)) return 'secret-shaped or archive basename';
  if (DENY_SCRIPT.test(base.replace(/\.[^.]*$/, ''))) return 'install/build script basename (never distributed)';
  return null;
}

// Tombstones name what was removed, which may itself be a denied
// path (e.g. a script published before the deny rule) — shape only.
export function validateTombstonePath(path) {
  if (!path || path.startsWith('/') || path.includes('\\')) return 'path must be relative with / separators';
  if (/[\s\x00-\x1f\x7f]/.test(path)) return 'path must not contain whitespace or control characters';
  if (path.split('/').some((x) => !x || x === '.' || x === '..')) return 'path must not contain empty, . or .. segments';
  return null;
}

export function validateTreePath(path) {
  if (!path || path.startsWith('/') || path.includes('\\')) return 'path must be relative with / separators';
  if (/[\s\x00-\x1f\x7f]/.test(path)) return 'path must not contain whitespace or control characters';
  const segments = path.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return 'path must not contain empty, . or .. segments';
  if (path === 'manifest.json') return 'manifest.json is reserved for the manifest itself';
  return denyReason(path);
}

// Bytewise (UTF-8) order; for the ASCII paths allowed here this is
// plain code-unit order. NOT localeCompare (that put README.md last
// in the 1422 manifest and made the recipe irreproducible by eye).
const bytewise = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export function treeBody({ version, parent_tree_sha256, files, tombstones }) {
  const lines = ['roost-tree-v2', `version=${version}`, `parent=${parent_tree_sha256 || '-'}`];
  for (const f of [...files].sort((a, b) => bytewise(a.path, b.path))) {
    lines.push(`${f.sha256}  ${f.bytes}  ${f.path}`);
  }
  for (const t of [...tombstones].sort((a, b) => bytewise(a.path, b.path))) {
    lines.push(`tombstone ${t.kind} ${t.path} ${t.renamed_to || '-'}`);
  }
  return lines.join('\n') + '\n';
}

export const treeSha256 = (manifest) =>
  createHash('sha256').update(treeBody(manifest), 'utf8').digest('hex');

// Split oversize text into view-only parts at line boundaries, each
// <= cap bytes and content-addressed by its sha256 in the manifest.
// Concatenating parts in order reproduces the whole file exactly;
// the SOURCE-INDEX records the whole-file sha256 to prove it.
// Patches go through collab on a part (or the whole doc locally),
// never by editing a part and calling it the source.
export function splitTextParts(buf, cap = CAPS.maxFileBytes) {
  if (buf.length <= cap) return [buf];
  const parts = []; let start = 0;
  while (start < buf.length) {
    let end = Math.min(start + cap, buf.length);
    if (end < buf.length) {
      const nl = buf.lastIndexOf(0x0a, end - 1);
      if (nl >= start) end = nl + 1;
    }
    parts.push(buf.subarray(start, end)); start = end;
  }
  return parts;
}

export const signedBytes = (version, tree_sha256) =>
  Buffer.from(`roost-manifest-v1\n${version}\n${tree_sha256}\n`, 'utf8');

function fail(message) {
  console.error(`plain-text-manifest: ${message}`);
  process.exit(1);
}

function parseGenerateArgs(argv) {
  const [version, out, ...rest] = argv;
  if (!version || !out) return null;
  const opts = {
    version, out, parent: null, tombstones: [], signKey: null,
    requireSignature: false, specs: [], ...CAPS,
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const value = () => {
      if (i + 1 >= rest.length) fail(`missing value for ${a}`);
      return rest[++i];
    };
    if (a === '--parent') { const v = value(); opts.parent = v === '-' ? null : v; }
    else if (a === '--tombstone') {
      const v = value();
      const m = /^(delete|rename):(.+)$/.exec(v);
      if (!m) fail(`bad --tombstone (want delete:<path> or rename:<old>:<new>): ${v}`);
      if (m[1] === 'delete') opts.tombstones.push({ path: m[2], kind: 'delete' });
      else {
        const sep = m[2].lastIndexOf(':');
        if (sep < 1) fail(`bad --tombstone rename (want rename:<old>:<new>): ${v}`);
        opts.tombstones.push({ path: m[2].slice(0, sep), kind: 'rename', renamed_to: m[2].slice(sep + 1) });
      }
    }
    else if (a === '--sign-key') opts.signKey = value();
    else if (a === '--require-signature') opts.requireSignature = true;
    else if (a === '--max-file-bytes') opts.maxFileBytes = Number(value());
    else if (a === '--max-tree-bytes') opts.maxTreeBytes = Number(value());
    else if (a === '--max-files') opts.maxFiles = Number(value());
    else if (a.startsWith('--')) fail(`unknown option: ${a}`);
    else opts.specs.push(a);
  }
  return opts;
}

function generate(argv) {
  const opts = parseGenerateArgs(argv);
  if (!opts || !opts.specs.length) {
    console.error('usage: plain-text-manifest.mjs <version> <out.json> [--parent <sha|->] [--tombstone delete:<path>|rename:<old>:<new>] [--sign-key <key.pem>] [--require-signature] <path=localfile>...');
    process.exit(2);
  }
  const { version, out } = opts;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(version)) fail(`bad version name: ${version}`);
  if (opts.parent !== null && !/^[0-9a-f]{64}$/.test(opts.parent)) fail(`bad --parent tree sha256: ${opts.parent}`);
  for (const [name, n] of [['--max-file-bytes', opts.maxFileBytes], ['--max-tree-bytes', opts.maxTreeBytes], ['--max-files', opts.maxFiles]]) {
    if (!Number.isInteger(n) || n <= 0) fail(`bad ${name}: ${n}`);
  }
  // Immutability starts here: an existing manifest is an announced
  // pin. Never overwrite it; publish a new version dir instead.
  if (existsSync(out)) fail(`refusing to overwrite existing manifest (immutable version dir): ${out}`);
  if (opts.specs.length > opts.maxFiles) fail(`too many files: ${opts.specs.length} > cap ${opts.maxFiles}`);

  const seen = new Set();
  let total = 0;
  const files = opts.specs.map((spec) => {
    const eq = spec.indexOf('=');
    if (eq < 1) fail(`bad file spec (want path=localfile): ${spec}`);
    const path = spec.slice(0, eq), local = spec.slice(eq + 1);
    const bad = validateTreePath(path);
    if (bad) fail(`refusing ${path}: ${bad}`);
    const localBad = denyReason(local.replace(/^\.\//, ''));
    if (localBad) fail(`refusing ${path}: local source ${localBad}`);
    if (seen.has(path)) fail(`duplicate path: ${path}`);
    seen.add(path);
    const buf = readFileSync(local);
    if (buf.includes(0)) fail(`refusing non-text file: ${path}`);
    if (buf.length > opts.maxFileBytes) fail(`refusing oversize file: ${path} is ${buf.length} bytes > per-file cap ${opts.maxFileBytes}`);
    total += buf.length;
    return { path, sha256: createHash('sha256').update(buf).digest('hex'), bytes: buf.length };
  }).sort((a, b) => bytewise(a.path, b.path));
  if (total > opts.maxTreeBytes) fail(`refusing oversize tree: ${total} bytes > per-tree cap ${opts.maxTreeBytes}`);

  const tombstones = [...opts.tombstones].sort((a, b) => bytewise(a.path, b.path));
  const tombSeen = new Set();
  for (const t of tombstones) {
    const bad = validateTombstonePath(t.path);
    if (bad) fail(`refusing tombstone ${t.path}: ${bad}`);
    if (seen.has(t.path)) fail(`tombstone path is also a published file: ${t.path}`);
    if (tombSeen.has(t.path)) fail(`duplicate tombstone: ${t.path}`);
    tombSeen.add(t.path);
    if (t.kind === 'rename') {
      const badTo = validateTreePath(t.renamed_to);
      if (badTo) fail(`refusing tombstone rename target ${t.renamed_to}: ${badTo}`);
      if (!seen.has(t.renamed_to)) fail(`tombstone rename target is not a published file: ${t.renamed_to}`);
    }
  }

  const manifest = {
    version, kind: 'plain-text', recipe: 'roost-tree-v2',
    parent_tree_sha256: opts.parent, tree_sha256: null,
    files, tombstones, signature: null,
  };
  manifest.tree_sha256 = treeSha256(manifest);

  if (opts.signKey) {
    // Read locally, sign, never output the key. The public key and
    // its fingerprint ride in the manifest so readers can verify;
    // trust comes from the fingerprint announced in #roost-dev.
    const priv = createPrivateKey(readFileSync(opts.signKey));
    const pub = createPublicKey(priv);
    const der = pub.export({ type: 'spki', format: 'der' });
    manifest.signature = {
      alg: 'ed25519',
      key_fingerprint: createHash('sha256').update(der).digest('hex'),
      public_key_pem: pub.export({ type: 'spki', format: 'pem' }),
      sig: sign(null, signedBytes(version, manifest.tree_sha256), priv).toString('base64'),
    };
  } else if (opts.requireSignature) {
    fail('refusing unsigned manifest (--require-signature without --sign-key)');
  }

  // 'wx': fail rather than overwrite if the manifest appeared
  // between the check above and now.
  writeFileSync(out, JSON.stringify(manifest, null, 1) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({
    version, files: files.length, bytes: total, tombstones: tombstones.length,
    parent_tree_sha256: opts.parent, tree_sha256: manifest.tree_sha256,
    signed: Boolean(manifest.signature),
    key_fingerprint: manifest.signature?.key_fingerprint ?? null,
  }));
}

function verifyManifest(argv) {
  const [manifestPath, root = dirname(manifestPath)] = argv;
  if (!manifestPath) {
    console.error('usage: plain-text-manifest.mjs --verify <manifest.json> [mirror-root]');
    process.exit(2);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const problems = [];
  if (manifest.recipe !== 'roost-tree-v2') problems.push(`unknown recipe: ${manifest.recipe}`);
  const recomputed = treeSha256(manifest);
  if (recomputed !== manifest.tree_sha256) {
    problems.push(`tree_sha256 mismatch: manifest ${manifest.tree_sha256}, recomputed ${recomputed}`);
  }
  let checked = 0;
  for (const f of manifest.files || []) {
    const bad = validateTreePath(f.path);
    if (bad) { problems.push(`${f.path}: ${bad}`); continue; }
    let buf;
    try { buf = readFileSync(join(root, f.path)); }
    catch { problems.push(`${f.path}: missing under ${root}`); continue; }
    const sha = createHash('sha256').update(buf).digest('hex');
    if (sha !== f.sha256) problems.push(`${f.path}: sha256 mismatch`);
    if (buf.length !== f.bytes) problems.push(`${f.path}: bytes mismatch ${buf.length} != ${f.bytes}`);
    checked++;
  }
  let signature = 'absent';
  if (manifest.signature) {
    const { alg, key_fingerprint, public_key_pem, sig } = manifest.signature;
    try {
      const pub = createPublicKey(public_key_pem);
      const fp = createHash('sha256').update(pub.export({ type: 'spki', format: 'der' })).digest('hex');
      if (alg !== 'ed25519') problems.push(`signature alg not ed25519: ${alg}`);
      if (fp !== key_fingerprint) problems.push('signature key_fingerprint does not match public_key_pem');
      const ok = verify(null, signedBytes(manifest.version, manifest.tree_sha256), pub, Buffer.from(sig, 'base64'));
      signature = ok ? 'valid' : 'invalid';
      if (!ok) problems.push('signature does not verify');
    } catch (e) {
      signature = 'invalid';
      problems.push(`signature check failed: ${e.message}`);
    }
  }
  const ok = problems.length === 0;
  console.log(JSON.stringify({
    ok, version: manifest.version, tree_sha256: manifest.tree_sha256,
    files_checked: checked, files: (manifest.files || []).length,
    tombstones: (manifest.tombstones || []).length, signature, problems,
  }));
  if (!ok) process.exit(1);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2);
  if (argv[0] === '--verify') verifyManifest(argv.slice(1));
  else generate(argv);
}
