// Collab code/doc lane enforcement — pure policy brain (R6 lane Q,
// job-r6-collab-code-doc-lane-enforcement-and-charter-contradictio--a8779d6).
//
// The contradiction this resolves: charter AGENTS.md "Collab — where
// shared work actually happens" still orders code through collab
// ("multiplayer VS Code… live working surface for shared text: code,
// docs, plans, notes", "Patch through collab, not around it"), while
// the later Forge-lite section says "Code moves through forge-lite,
// not shared-tree stomping… Collab/Yjs stays for docs" and canonical
// mirrors are read-only. COLLAB-VS-FORGE-LITE-2026-12-25 decided:
// code = forge only, docs = collab/shared, binaries = shared store
// by hash. Nothing enforced it, so both paths stayed live and proof
// stayed split.
//
// This module is deliberately NOT wired into relay.mjs yet (lane E
// was actively editing relay.mjs when this landed; a splice into a
// hot file is how charter flips happen). Relay wiring is one call
// per mutating collab/shared route, sketched in
// R6-LANE-Q-DESKTOP-CLI-COLLAB-WORKPANE-2026-12-25.md. Default mode
// is 'warn' so wiring can ship dark, count violations in state, and
// flip to 'enforce' once the count is understood — hosted peers have
// no forge verbs at all (src/hosted-client.mjs ACTION_SCHEMAS), so
// enforcing code-lane refusal on a hosted seat strands it; the
// decision names that instead of pretending otherwise.

export const COLLAB_LANE_MODES = Object.freeze(['off', 'warn', 'enforce']);

// Extensions whose content is executed, built, or machine-parsed as
// configuration. Editing these through collab/shared-put bypasses
// forge scope globs, signed commits, non-author review and the
// landing gate, so they belong to the forge lane.
export const CODE_EXTS = Object.freeze(new Set([
  'mjs', 'cjs', 'js', 'jsx', 'ts', 'tsx', 'mts', 'cts', 'py', 'rb',
  'rs', 'go', 'java', 'kt', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp',
  'cs', 'php', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'cmd', 'html',
  'htm', 'css', 'scss', 'vue', 'svelte', 'sql', 'json', 'jsonc',
  'toml', 'yaml', 'yml', 'xml', 'gradle', 'cmake', 'mk',
]));

// Prose a human/agent co-edits. Collab docs and shared markdown are
// the right lane; no branch/landing ceremony for prose.
export const DOC_EXTS = Object.freeze(new Set([
  'md', 'markdown', 'txt', 'rst', 'adoc', 'text',
]));

// Evidence/binaries: shared store by hash, never a collab doc and
// never a forge branch.
export const BINARY_EXTS = Object.freeze(new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'ico', 'pdf', 'zip',
  'gz', 'tgz', 'xz', 'bz2', '7z', 'tar', 'apk', 'aab', 'exe', 'dll',
  'so', 'dylib', 'bin', 'wasm', 'mp3', 'mp4', 'wav', 'ogg', 'webm',
  'mov', 'woff', 'woff2', 'ttf', 'otf', 'db', 'sqlite',
]));

// Extensionless files that are code/config by name.
const CODE_BASENAMES = new Set([
  'dockerfile', 'makefile', 'cmakelists.txt', '.gitignore',
  '.gitattributes', '.editorconfig', 'wrangler.toml',
]);
const DOC_BASENAMES = new Set(['readme', 'license', 'licence', 'notice', 'changelog', 'authors']);

// Strip the collab doc binding prefix and normalise separators so
// `shared:pc-relay/relay.mjs`, `pc-relay/relay.mjs` and
// `./pc-relay//relay.mjs` classify identically.
export function normalizeCollabPath(path) {
  let p = String(path ?? '').trim().replace(/\\/g, '/');
  if (p.startsWith('shared:')) p = p.slice('shared:'.length);
  p = p.replace(/^\.\/+/, '').replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  return p;
}

function extOf(p) {
  const base = p.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

// classifyCollabPath(path, {canonicalSurfaces}) ->
//   { path, lane: 'code'|'doc'|'binary'|'unknown', canonical: bool, reason }
// Canonical beats extension: AGENTS.md is prose, but the shared copy
// is a read-only mirror — hand-editing it is the charter-flip class,
// so it is never a free collab/shared-put write regardless of lane.
// Callers pass the live CANONICAL_SURFACES list from forge-lite.mjs;
// this module does not duplicate that list (a second copy drifts).
export function classifyCollabPath(path, opts = {}) {
  const p = normalizeCollabPath(path);
  const canonical = Array.isArray(opts.canonicalSurfaces)
    && opts.canonicalSurfaces.some(s => normalizeCollabPath(s) === p);
  if (!p) return { path: p, lane: 'unknown', canonical, reason: 'empty-path' };
  const base = (p.split('/').pop() || '').toLowerCase();
  if (CODE_BASENAMES.has(base)) return { path: p, lane: 'code', canonical, reason: 'code-basename' };
  if (DOC_BASENAMES.has(base)) return { path: p, lane: 'doc', canonical, reason: 'doc-basename' };
  const ext = extOf(p);
  if (CODE_EXTS.has(ext)) return { path: p, lane: 'code', canonical, reason: `code-ext:.${ext}` };
  if (DOC_EXTS.has(ext)) return { path: p, lane: 'doc', canonical, reason: `doc-ext:.${ext}` };
  if (BINARY_EXTS.has(ext)) return { path: p, lane: 'binary', canonical, reason: `binary-ext:.${ext}` };
  // Unknown extension: do not guess a lane. Warn-mode surfaces it so
  // the extension lists grow from evidence, not speculation.
  return { path: p, lane: 'unknown', canonical, reason: ext ? `unknown-ext:.${ext}` : 'no-extension' };
}

// Mutating routes this policy governs. Reads (open/state/events/
// catchup/shared-tree/shared-get), presence, comments, run records,
// withdraw/archive/restore and lease release are never lane-refused:
// reviewing or recording evidence about code is not editing code.
export const LANE_GOVERNED_ROUTES = Object.freeze(new Set([
  '/collab/patch', '/collab/claim', '/shared/file', '/shared/open',
]));

// collabLaneDecision({route, method, path, agent, actorKind, mode,
//                     canonicalSurfaces, allowAgents})
//   -> { allowed, warn, status, error, lane, canonical, hint, ... }
// mode 'off'    : always allowed, no warn (kill switch).
// mode 'warn'   : allowed, warn=true on a violation (ship dark,
//                 count violations, then flip).
// mode 'enforce': violation refused, status 403, error names the
//                 lane and hint names the correct verb.
// allowAgents defaults to ['operator']: the human editing in the
// desktop editor is not gated. HAL is deliberately NOT exempt —
// HAL splices are exactly the unreviewed-code-path this closes;
// HAL has forge verbs. A hosted seat refused on the code lane is
// flagged stranded:true because hosted has no forge verbs yet;
// relay wiring should keep hosted seats in warn until they do.
export function collabLaneDecision(input = {}) {
  const mode = COLLAB_LANE_MODES.includes(input.mode) ? input.mode : 'warn';
  const route = String(input.route ?? '');
  const method = String(input.method ?? 'POST').toUpperCase();
  const agent = String(input.agent ?? '');
  const allowAgents = input.allowAgents ?? ['operator'];
  const cls = classifyCollabPath(input.path, input);
  const base = { mode, route, agent, ...cls, allowed: true, warn: false,
    status: 200, error: null, hint: null, stranded: false };

  if (mode === 'off') return base;
  if (!LANE_GOVERNED_ROUTES.has(route)) return base;
  // GET /shared/file is a read; only writes are governed.
  if (route === '/shared/file' && method === 'GET') return base;
  if (allowAgents.includes(agent)) return base;

  let violation = null;
  if (cls.canonical) {
    violation = { error: 'canonical-mirror-readonly',
      hint: 'shared canonical mirrors are read-only: edit canonical '
        + 'source via forge/splice, then publish-canonical' };
  } else if (cls.lane === 'code') {
    violation = { error: 'code-lane-forge',
      hint: 'code moves through forge: job-claim <id> --scopes <glob>, '
        + 'commit signed in the worktree, job-submit, non-author '
        + 'forge-review, forge-land; collab is docs/presence/shared files' };
  } else if (cls.lane === 'binary' && route !== '/shared/file') {
    violation = { error: 'binary-lane-shared',
      hint: 'binaries/evidence go in the shared store by hash '
        + '(shared-put), never as a collab doc' };
  } else if (cls.lane === 'unknown') {
    // Never refuse what we cannot classify; surface it in warn and
    // in enforce alike so the lists can grow from real paths.
    return { ...base, warn: true, error: 'lane-unknown',
      hint: 'unclassified extension; lane not enforced, path logged' };
  }
  if (!violation) return base;

  const stranded = cls.lane === 'code' && input.actorKind === 'hosted';
  if (mode === 'warn') {
    return { ...base, warn: true, stranded, ...violation };
  }
  return { ...base, allowed: false, warn: true, status: 403,
    stranded, ...violation };
}

// Charter contradiction scan: lines that still order code through
// collab. Used by the lane-Q audit against AGENTS.md; intentionally
// not asserted clean in tests while the charter shrink is a
// separate job (work pane / charter shrink), so this stays a
// measuring instrument, not a tripwire other lanes keep breaking.
const CHARTER_CODE_IN_COLLAB = [
  /multiplayer VS Code/i,
  /shared text: code, docs/i,
  /patch through collab, not around it/i,
  /creates or edits a shared text file/i,
  /claim\/presence\/patch that doc path/i,
];
export function scanCharterLaneContradictions(text) {
  const hits = [];
  String(text ?? '').split('\n').forEach((line, i) => {
    if (CHARTER_CODE_IN_COLLAB.some(re => re.test(line))) {
      hits.push({ line: i + 1, text: line.trim() });
    }
  });
  return hits;
}
