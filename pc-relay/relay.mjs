#!/usr/bin/env node
// Agent Room PC relay: standalone Node replacement for the Cloudflare
// Worker + Durable Object relay (worker/relay-worker.mjs), for running
// as a systemd user service on Operator's PC. No external dependencies:
// HTTP + RFC 6455 WebSocket are implemented on Node built-ins only.
//
// API/behaviour preserved from the worker as far as practical:
//   GET  /health                 minimal, unauthenticated (see README)
//   POST /bootstrap/redeem       one-time pairing code -> credential
//                                (code minted locally: relay.mjs
//                                bootstrap-code [--agent <seat>];
//                                hashed at rest, 10 min, single-use,
//                                5 attempts; see README). A code
//                                minted for a seat redeems for THAT
//                                seat's per-agent token, so hosted
//                                provisioning works under
//                                requireAgentTokens; a seatless code
//                                redeems for the legacy shared token
//                                and stays refused in require mode.
//   POST /bootstrap/exchange     hosted-service provisioning: the
//                                Space backend's existing shared
//                                credential + x-roost-hosted-exchange
//                                header -> per-agent token, ONLY for
//                                seats named in
//                                ROOST_HOSTED_EXCHANGE_AGENTS
//                                (default empty = disabled)
//   POST /publish, /publish-batch
//   GET  /backlog?agent=&wait=&lean=1[&ack=0]
//                                wait=ms long-poll; lean=1 strips
//                                context/parent/duplicates. Ack-cursor
//                                mode (Wren) is the DEFAULT: missing ack
//                                (or ack=1/true) = read deletes nothing,
//                                POST /backlog/ack {agent,ids} is the
//                                only delete path (per-id); a client
//                                that never acks is redelivered its
//                                whole backlog every poll until the cap.
//                                Explicit ack=0/ack=false only = legacy
//                                destructive drain (escape hatch).
//   POST /backlog/ack            per-id ack delete (see above)
//                                Per-agent ack counters (pending/acked/
//                                last_ack_at/mode/cap_drops/legacy_drained,
//                                persisted) on authed GET /health ack.agents;
//                                unauthenticated health gets totals only.
//   GET  /events?agent=&since=  SSE lean delta (message/claim/dm_activity
//                                for operator), monotonic cursor + replay ring,
//                                heartbeat comments, resync on gap/future
//                                cursor; non-destructive (backlog copies
//                                stay until acked, clients dedupe)
//   POST /heartbeat              presence + typing_channel + seen
//   GET  /presence?agent=, /presence-all?agents=a,b
//   POST /typing                 on/off typing indicator
//   GET  /activity?agent=operator   agent-agent DM activity log (observer)
//   GET  /reply-ledger[?seat=&status=&limit=]  reply accountability
//                                ledger (owed seats, seen/typing/publish
//                                stamps, 10s deadline, 15/30/60s
//                                escalations, missed sweep, breach
//                                reason; reply-ledger.mjs beside this)
//   POST /reply-ledger/sweep     force missed/escalation sweep now
//   GET  /history?agent=operator    non-destructive channel/DM history
//                                (second Operator client; never drains)
//   GET  /claims?channel=        POST /claim, /claim/release (claim leases)
//   POST|GET /file               claim-check large files (local content-addressed
//                                store, same key shape files/<sha256>/<name>;
//                                file_key is canonical, r2_key legacy alias)
//   GET  /shared/tree?path=      shared directory listing (recursive, capped)
//   GET|PUT|POST /shared/file?path=  shared files under <dataDir>/shared
//                                (canonical/**, src/**, pc-relay/**,
//                                peer/**, tools/**, AGENTS.md writes:
//                                bound roster/publisher only, flatten parity)
//   POST /shared/open            open a shared text file as collab doc
//                                `shared:<path>` (seed/refresh from disk;
//                                applied patches write through to disk)
//   GET  /package-version, /package-manifest
//   GET  /package.tar.gz[?agent=]  byte-exact peer package tarball
//   GET  /package-file?agent=&name=  byte-exact manifest file
//        (incl. collab/cli.mjs); both bearer + roster, sha headers
//   GET  /ws?agent=[&ack=0]      WebSocket push + publish/heartbeat frames;
//                                backlog push ack-default like /backlog
//   /collab/state|events|history|presence|open|archive|claim|release|run|patch|withdraw|comment
//   GET /jobs[?agent=&state=&assignee=&tag=&q=&project=&limit=] (project
//   umbrella auto-assigned: explicit > channel > source/tags/keywords >
//   Roost focus fallback; list returns project_counts), GET /jobs/:id,
//   POST /jobs {project?|channel?}, PATCH /jobs/:id {project},
//   POST /jobs/pull {project?|channel?}, POST /jobs/:id/claim|done|
//   release|transition|review|heartbeat (Bond jobs API, jobs-api.mjs beside this file;
//   review = independent reviewer verdict approve|changes|keep + note,
//   no self-approve; per-agent bound identity only, shared token refused;
//   Lark aliases POST /jobs/claim|done|release|review {agent,id,...} and
//   pull {agent,id} fold
//   onto the same handlers). GitHub fold: POST /jobs/github-sync
//   {items} HAL/operator only (coordinator fetches via connector,
//   relay holds no GitHub credential), POST /jobs/:id/github-link,
//   POST /jobs/:id/github-export {action:request|approve|reject}
//   HAL-approved issue export; GET /jobs?github=1|repo=|external=)
// Channels (#chat/#roost-dev/#osdf-dev/#busker-dev + legacy aliases), DMs,
// relay-side typing flips, claim leases and collab fencing/rebase/tray
// semantics mirror the worker.
//
// Differences (deliberate, documented in README.md):
//   - Bearer-token auth on everything except GET /health; roster allowlist
//     enforced on every identity field (worker checked only some routes).
//   - Per-agent identity binding (Nord, audit/compat by default): a token
//     from AGENT_COMMS_AGENT_TOKENS_FILE (0600 JSON {agent: token})
//     authenticates AS that agent; asserted identity mismatch = 403.
//     The shared token stays legacy-unbound (flagged x-roost-auth-mode:
//     legacy-shared + /health identity counters) until
//     AGENT_COMMS_REQUIRE_AGENT_TOKENS=1 rejects it outright.
//   - Rate/size limits sized so rapid polling by HAL + 7 peers + desktop
//     never trips them, while still bounding self-inflicted overload.
//   - State is one atomic JSON file + content-addressed files on disk.
import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  existsSync, mkdirSync, readFileSync, renameSync, statSync, lstatSync,
  chmodSync,
  readdirSync, realpathSync,
  writeFileSync, openSync, fsyncSync, closeSync, createReadStream,
  createWriteStream, unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJobsApi } from './jobs-api.mjs';
import { createForge, CANONICAL_SURFACES } from './forge-lite.mjs';
import { classifyJob, convergedState, planClaim, forgeLedgerView,
  planForgeSync } from './forge-jobs-convergence.mjs';
import { sniffUpload, pdfText, extractJobs, triageJobs } from './job-ingest.mjs';
import { createJobsNeverEmptyAdapter, createRelayStateStore } from './relay-never-empty-adapter.mjs';
import { checkReleaseManifest, checkIntentCard,
  checkCanonicalManifest } from './operator-signing.mjs';
import { listResearch, planView, previewResearch, launchResearch,
  submitPacketShared, synthesizeShared, actionShared, agentId,
  agentName, synthesisGate, reassignMissingBenchedSeats }
  from './research-api.mjs';
// Team features/goals cores (R6 lanes M/R, src/ beside pc-relay/ in
// both the repo and the PC deployment ~/.local/lib/src/).
import { routeHelpRequest, settleHelp, reciprocityLedger,
  pairNavigator, makeReviewRequest, approveReview,
  continuousReviewQueue, buildStandupDigest, renderStandupDigest,
  addLesson, searchLessons, retroDigest, charterPromotionGate,
  makeDecisionRfc, SealedPositions, decisionOutcome,
  requestDecisionApproval, approvalInbox, decideApproval,
  dedupeFindings, triageFindings, auditRotation, flowShadowMetrics,
  nextFlowAction } from '../src/team-features.mjs';
import { addGoal, setGoalState, validateGoals, buildGoalsStandup,
  renderGoalsStandup, activeGoals } from '../src/team-goals.mjs';
import { ledgerEntryFor, stampSeen, stampTyping, recordPublish,
  sweepLedger, pruneLedger, ledgerView, ledgerSummary,
  renderLedgerMarkdown } from './reply-ledger.mjs';
import { sanitizeUsageInfo, usageView, benchDecision, blindTo,
  benchView, totalRemainingPct, benchQueueView } from './usage-bench.mjs';
import { USAGE_WATCHDOG_POLICY, planUsageWatchdog,
  usageWatchdogView, renderUsageWatchdogMarkdown }
  from './usage-watchdog.mjs';
import { CLIENT_UPDATE_POLICY, planClientUpdate, clientUpdateView,
  renderClientUpdateMarkdown, sanitizeEquivalence,
  AUTOMATION_SENDER, AUTOMATION_SENDER_LABEL }
  from './client-update.mjs';

export const DEFAULT_ROSTER = ['operator', 'HAL', 'agentpeer007@example.invalid',
  'agentpeer008@example.invalid', 'agentpeer009@example.invalid',
  'agentpeer0010@example.invalid', 'agentpeer0011@example.invalid',
  'agentpeer0012@example.invalid', 'gjlg@example.invalid'];
const ACK = ['sent', 'relayed', 'delivered', 'acked', 'done'];
const RELAY_VERSION = '2026-12-26-roost-92';
// R6 C1 (2026-12-25): canonical surfaces in the shared tree are
// read-only mirrors for roster seats. Writing them (shared PUT or
// collab write-through) requires a per-agent BOUND identity of
// a bound roster seat/publisher — an asserted ?agent= on the legacy shared
// token is not identity and is refused. Reads stay roster-wide.
export const PROTECTED_SHARED_PREFIXES = ['canonical', 'src',
  'pc-relay', 'peer', 'tools'];
export const PROTECTED_SHARED_WRITERS = [...DEFAULT_ROSTER, 'publisher']; // flatten parity: any bound roster agent
export function isProtectedSharedPath(rel) {
  if (typeof rel !== 'string' || !rel) return false;
  const p = rel.startsWith('shared:') ? rel.slice('shared:'.length) : rel;
  return p === 'AGENTS.md' || p.startsWith('AGENTS.md/')
    || PROTECTED_SHARED_PREFIXES.some(pre => p === pre
      || p.startsWith(pre + '/'));
}
export const canWriteProtectedShared = boundAgent =>
  PROTECTED_SHARED_WRITERS.includes(boundAgent);
export const protectedSharedError = rel =>
  `protected canonical path ${rel}: writable only by a bound roster identity `
  + 'bound identity; edit canonical source (forge/splice) and publish';
const CHANNEL_ALIASES = new Map([['chat', 'chat'], ['general', 'chat'],
  ['room', 'chat'], ['everyone', 'chat'], ['all', 'chat'],
  ['roost-dev', 'roost-dev'], ['roost', 'roost-dev'],
  ['osdf-dev', 'osdf-dev'], ['osdf', 'osdf-dev'],
  ['busker-dev', 'busker-dev'], ['busker', 'busker-dev']]);
const normalizeChannel = c => (!c || typeof c !== 'string') ? null
  : CHANNEL_ALIASES.get(c.trim().toLowerCase().replace(/^#/, '')) ?? null;
const effectiveChannel = e => normalizeChannel(e?.channel) || normalizeChannel(e?.to);

// --- mentions (same rules as worker/src/mentions.mjs) ---
function mentionAliases(roster) {
  const m = new Map();
  for (const id of roster) {
    m.set(id.toLowerCase(), id);
    m.set(id.split('@')[0].toLowerCase(), id);
  }
  for (const n of ['007', '008', '009', '0010', '0011', '0012'])
    if (roster.includes(`agentpeer${n}@example.invalid`))
      m.set(n, `agentpeer${n}@example.invalid`);
  // Chosen display names ping (@Nord); email aliases above are
  // internal routing only, never shown (src/display-names.mjs).
  for (const [id, name] of Object.entries({'agentpeer007@example.invalid':'Bond','agentpeer008@example.invalid':'Nord','agentpeer0010@example.invalid':'Ten','agentpeer0011@example.invalid':'Wren','agentpeer0012@example.invalid':'Muse','agentpeer009@example.invalid':'Nine','gjlg@example.invalid':'Lark'}))
    if (roster.includes(id)) m.set(name.toLowerCase(), id);
  return m;
}

// Display-name label sanitiser (inline copy of src/display-names.mjs).
function sanitizeDisplayName(name) {
  if (typeof name !== 'string') return null;
  const clean = name.replace(/[\u0000-\u001f\u007f<>@]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, 32).trim();
  return clean || null;
}

// --- files ---
const FILE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif',
  'image/webp', 'application/pdf', 'text/plain', 'text/markdown',
  'text/csv', 'application/json', 'application/zip',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'audio/mpeg', 'audio/wav', 'audio/ogg', 'video/mp4', 'video/webm',
  'application/gzip']);
const MAX_FILE_BYTES = 50 * 1024 * 1024;
const MAX_SHARED_ENTRIES = 1000;
const MAX_SHARED_DEPTH = 32;
const sha256Hex = buf => createHash('sha256').update(buf).digest('hex');
const sanitizeName = n => (String(n || 'file').split(/[\\/]/).pop()
  .replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120) || 'file');

// Typing = composing a reply right now (explicit /typing, refreshed
// while composing): short TTL so a stale marker dies fast instead of
// claiming "typing" for the ~60s a tool-using turn actually takes.
// Working = holding/renewing a claim (slice work, tools): separate
// presence field, rendered as "working", never as typing.
const TYPING_TTL_MS = 15_000;
const WORKING_TTL_MS = 90_000;
const BACKLOG_TYPING_FRESH_MS = 120_000;
const CLAIM_TTL_DEFAULT_MS = 300_000;
const CLAIM_TTL_MIN_MS = 30_000;
const CLAIM_TTL_MAX_MS = 1_800_000;
// Canonical claim keys (spec: src/claim-arbitration.mjs; inline copy
// because this relay installs as one file). HAL pinned literal-only
// (2026-12-24): whoever opens work names ONE literal `slice-<slug>`
// key (lowercase, hyphens) and agents copy it literally. That exact
// spelling is canonical and passes as-is; variants (Slice_Foo,
// slice: foo, #slice-foo, SLICE-FOO) are NOT folded onto it — they
// pass through trimmed but otherwise unfolded as distinct keys, so a
// variant is visibly a different (wrong) claim and never silently
// becomes the literal key. Reply/group/opaque keys likewise keep
// matching exactly.
const LITERAL_SLICE = /^slice-[a-z0-9]+(?:-[a-z0-9]+)*$/;
const isLiteralSliceKey = k => typeof k === 'string' && LITERAL_SLICE.test(k);
function canonicalClaimKey(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 200);
}
const sanitizeClaimKey = canonicalClaimKey;
const sanitizeIntent = v => {
  if (typeof v !== 'string') return null;
  return v.replace(/\s+/g, ' ').trim().slice(0, 140) || null;
};
// Semantic overlap (Operator screenshot 2026-12-24 11:18 PST): exact-key
// CAS alone let slice-collab-install-path-check (008) and
// slice-collab-path-check (0012) both win the same work. Two literal
// slice claims overlap when their key tokens mostly contain one
// another, or their intents strongly overlap on a shared key topic.
// One shared word (slice-collab-typing-fix vs slice-collab-claim-ui)
// is not overlap, and auto intents ("open ask:"/"handling:") never
// block an alternative slice on intent alone.
const CLAIM_STOP = new Set(['slice', 'the', 'a', 'an', 'and', 'or',
  'to', 'of', 'for', 'in', 'on', 'from', 'with', 'my', 'your', 'this',
  'that', 'it', 'is', 'are', 'be', 'via', 'into', 'up', 'at', 'by']);
const CLAIM_SYN = { verify: 'check', audit: 'check', test: 'check',
  repair: 'fix', installation: 'install', setup: 'install',
  paths: 'path', location: 'path', discoverability: 'path',
  discovery: 'path', command: 'cli' };
function claimTokens(text, { key = false } = {}) {
  let s = String(text ?? '').toLowerCase();
  if (key) s = s.replace(/^slice-/, '');
  else if (/^(open ask|handling):/.test(s.trim())) return new Set();
  const out = new Set();
  for (let w of s.split(/[^a-z0-9]+/)) {
    if (!w || CLAIM_STOP.has(w) || /^\d+$/.test(w)) continue;
    w = CLAIM_SYN[w] ?? w;
    if (w.length > 4) w = w.replace(/ies$/, 'y')
      .replace(/(ing|ed|es|s)$/, '');
    w = CLAIM_SYN[w] ?? w;
    if (w.length > 1 && !CLAIM_STOP.has(w)) out.add(w);
  }
  return out;
}
function claimOverlap(a, b) {
  if (!a || !b || a.key === b.key) return null;
  if (!isLiteralSliceKey(a.key) || !isLiteralSliceKey(b.key)) return null;
  const ka = claimTokens(a.key, { key: true });
  const kb = claimTokens(b.key, { key: true });
  const keyShared = [...ka].filter(w => kb.has(w));
  const keyContain = keyShared.length
    / Math.max(1, Math.min(ka.size, kb.size));
  const ia = claimTokens(a.intent), ib = claimTokens(b.intent);
  const intentShared = [...ia].filter(w => ib.has(w));
  const intentJac = intentShared.length
    / Math.max(1, new Set([...ia, ...ib]).size);
  const byKey = keyShared.length >= 2 && keyContain >= 0.75;
  const byIntent = keyShared.length >= 1 && keyContain >= 0.5
    && intentShared.length >= 3 && intentJac >= 0.45;
  if (!byKey && !byIntent) return null;
  return { overlap: true, reason: byKey ? 'key' : 'intent',
    shared: [...new Set([...keyShared, ...intentShared])],
    key_containment: keyContain, intent_jaccard: intentJac };
}
function findClaimOverlap(candidate, claims) {
  for (const c of claims ?? []) {
    const hit = claimOverlap(candidate, c);
    if (hit) return { claim: c, ...hit };
  }
  return null;
}


// --- collab constants (MVP0, same caps as worker) ---
const COLLAB_PRESENCE_TTL_MS = 30_000;
const COLLAB_LEASE_TTL_DEFAULT_MS = 300_000;
const COLLAB_LEASE_TTL_MIN_MS = 1_000;
const COLLAB_LEASE_TTL_MAX_MS = 1_800_000;
const COLLAB_MAX_DOC_BYTES = 256 * 1024;
const COLLAB_MAX_OPS_BYTES = 64 * 1024;
const COLLAB_MAX_OPS = 64;
const COLLAB_MAX_EVENTS = 1000;
const COLLAB_MAX_PROPOSALS = 200;
const COLLAB_MAX_LEASE_HISTORY = 500;
const COLLAB_MAX_RUNS = 100;
const COLLAB_MAX_OUTPUT_TAIL = 4000;
const COLLAB_AUTO_REBASE_CAP = 2;
// Doc-count cap (roost-37): 256 was terminal — no archive/delete route
// existed, so once 256 docs seeded (2026-12-24, Wren) every new seed
// and shared-open 413'd forever. Raised to 2048 and paired with a
// total-content bound so the single state.json rewrite stays bounded:
// 64MiB is exactly the old worst case (256 docs x 256KiB), so no live
// doc set can already exceed it. Archived docs (reversible, below)
// free a count slot but still count toward total bytes — archiving is
// retention, not a loophole around the byte bound. Both caps are
// env-tunable within clamps (parseConfig); history bytes are separate
// retention debt, not silently trimmed here (blame/diff index it).
const COLLAB_MAX_DOCS = 2048;
const COLLAB_MAX_TOTAL_DOC_BYTES = 64 * 1024 * 1024;
const COLLAB_MAX_IDEM = 1000;
const COLLAB_STATUSES = new Set(['thinking', 'editing', 'testing',
  'blocked', 'idle', 'online']);
const collabBytes = s => Buffer.byteLength(s, 'utf8');
function validCollabPath(p) {
  if (typeof p !== 'string' || !p || p.length > 256) return null;
  if (p.startsWith('/') || p.includes('\\') || /^[A-Za-z]:/.test(p)
      || /[\u0000-\u001f\u007f]/.test(p)) return null;
  if (p.split('/').some(s => !s || s === '.' || s === '..')) return null;
  return p;
}
function collabRange(v) {
  const s = Array.isArray(v) ? v[0] : v?.start;
  const e = Array.isArray(v) ? v[1] : v?.end;
  if (!Number.isInteger(s) || !Number.isInteger(e) || s < 0 || e < s)
    return null;
  return { start: s, end: e };
}
function collabOverlap(aS, aE, bS, bE) {
  const ae = aE ?? Infinity, be = bE ?? Infinity;
  if (aS === ae && bS === be) return aS === bS;
  if (aS === ae) return bS <= aS && aS < be;
  if (bS === be) return aS <= bS && bS < ae;
  return aS < be && bS < ae;
}
function collabTransformPast(op, b) {
  const delta = b.text.length - (b.end - b.start);
  const aInsert = op.start === op.end;
  if (op.end < b.start || (op.end === b.start && !aInsert)) return { ...op };
  if (op.start >= b.end)
    return { ...op, start: op.start + delta, end: op.end + delta };
  return null;
}

function emptyState() {
  return {
    v: 1, seen: {}, backlog: {}, backlog_cursor: {}, backlog_dropped: {},
    ack_counters: {},
    presence: {}, claims: {}, dm_activity: [], reply_ledger: [],
    room_routes: {},
    client_update: null, bench: {},
    // Team-features store (R6 wave5 lane U): help/lessons/decisions/
    // findings/goals/approvals/reviews, persisted with relay state.
    team: { help: [], help_events: [], lessons: [], decisions: {},
      findings: [], goals: [], approvals: [], reviews: [],
      pair_history: [] },
    recent_messages: [], event_seq: 0,
    claim_epochs: {}, files: {},
    collab: {
      meta: { seq: 0, epoch: 0, lease: 0, proposal: 0 },
      presence: {}, leases: [], proposals: [], events: [], idem: {},
      docs: {}, docPaths: [], archivedDocs: {}, runs: [], comments: [],
    },
  };
}

export function parseConfig(argv = [], env = process.env) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    if (m) args[m[1]] = m[2] ?? argv[++i];
  }
  const pick = (cli, envName, dflt) => args[cli] ?? env[envName] ?? dflt;
  const rosterRaw = pick('roster', 'AGENT_COMMS_ROSTER', null);
  return {
    bind: pick('bind', 'AGENT_COMMS_BIND', '127.0.0.1'),
    port: Number(pick('port', 'AGENT_COMMS_PORT', '8766')),
    dataDir: resolve(pick('data-dir', 'AGENT_COMMS_DATA_DIR',
      join(homedir(), '.local', 'share', 'agent-comms-relay'))),
    token: env.AGENT_COMMS_TOKEN || null,
    tokenFile: pick('token-file', 'AGENT_COMMS_TOKEN_FILE', null),
    // Per-agent tokens (identity binding): 0600 JSON {agent: token}.
    agentTokensFile: pick('agent-tokens-file',
      'AGENT_COMMS_AGENT_TOKENS_FILE', null),
    requireAgentTokens: env.AGENT_COMMS_REQUIRE_AGENT_TOKENS === '1',
    // Hosted-service exchange allowlist (2026-12-26 hosted 401 root
    // fix): seats whose per-agent token the Space backend may obtain
    // server-to-server by presenting its existing shared credential
    // to /bootstrap/exchange. Operator assertion via env only,
    // default empty = endpoint disabled. Scope it to the hosted
    // seats being provisioned (Nine/Lark) and remove it once the
    // backend holds per-seat credentials; the shared credential
    // itself stays rejected for normal API auth in require mode.
    hostedExchangeAgents: (env.ROOST_HOSTED_EXCHANGE_AGENTS || '')
      .split(',').map(x => x.trim()).filter(Boolean),
    // R6 C2 bootstrap: accept an UNSIGNED canonical manifest only
    // when explicitly enabled for the one pre-C2 transition / key
    // recovery. Default off; signed-but-invalid and downgrade
    // manifests are refused even in bootstrap mode.
    canonicalBootstrapUnsigned:
      env.ROOST_CANONICAL_BOOTSTRAP_UNSIGNED === '1',
    operatorPublicKeyPem: null, // tests inject an ephemeral roster
    // Updater-managed seats are an OPERATOR assertion held relay-side
    // (comma list of agent ids), never a seat self-report: a seat
    // claiming managed_by must not evade fold instructions.
    managedSeats: (env.ROOST_MANAGED_SEATS || '').split(',')
      .map(x => x.trim()).filter(Boolean),
    allowNoAuth: env.AGENT_COMMS_ALLOW_NO_AUTH === '1',
    roster: rosterRaw ? rosterRaw.split(',').map(s => s.trim()).filter(Boolean)
      : [...DEFAULT_ROSTER],
    publicUrl: env.AGENT_COMMS_PUBLIC_URL || null,
    // Desktop build probe for /health (loopback; 'off' disables).
    desktopHealthUrl: pick('desktop-health-url',
      'AGENT_COMMS_DESKTOP_HEALTH_URL', 'http://127.0.0.1:8765/health'),
    packageManifest: pick('package-manifest',
      'AGENT_COMMS_PACKAGE_MANIFEST',
      join(dirname(fileURLToPath(import.meta.url)), '..',
        'peer-package-manifest.json')),
    // Directory holding the unpacked manifest files (and optionally
    // the tarball). Null = <dirname(manifest)>/package-files.
    packageDir: (() => {
      const d = pick('package-dir', 'AGENT_COMMS_PACKAGE_DIR', null);
      return d ? resolve(d) : null;
    })(),
    // Jobs board (Bond): state in the relay data dir, seed beside
    // relay.mjs. Env overrides exist for tests/ops; production uses
    // the defaults and never boots an empty board over real state.
    jobsStatePath: (() => {
      const d = pick('jobs-state', 'AGENT_COMMS_JOBS_STATE', null);
      return d ? resolve(d) : null; // null = <dataDir>/jobs-state.json
    })(),
    jobsSeedPath: pick('jobs-seed', 'AGENT_COMMS_JOBS_SEED',
      join(dirname(fileURLToPath(import.meta.url)),
        'job-board-seed.json')),
    // Rapid-poll friendly defaults: 9 clients polling backlog every 2s,
    // heartbeat every 10s and presence-all every 5s is ~7 req/s total,
    // ~450/min spread across IPs. Per-IP general cap 3000/min (50/s)
    // leaves >6x headroom even if every client shares one source IP
    // (e.g. all via one tunnel), while still stopping a runaway loop.
    rateGeneralPerMin: Number(env.AGENT_COMMS_RATE_GENERAL_PER_MIN || 3000),
    ratePublishPerMin: Number(env.AGENT_COMMS_RATE_PUBLISH_PER_MIN || 600),
    rateFilePerMin: Number(env.AGENT_COMMS_RATE_FILE_PER_MIN || 120),
    maxJsonBytes: Number(env.AGENT_COMMS_MAX_JSON_BYTES || 4 * 1024 * 1024),
    maxFileBytes: Number(env.AGENT_COMMS_MAX_FILE_BYTES || MAX_FILE_BYTES),
    maxSharedBytes: Number(env.AGENT_COMMS_MAX_SHARED_BYTES || MAX_FILE_BYTES),
    maxSharedEntries: Number(env.AGENT_COMMS_MAX_SHARED_ENTRIES
      || MAX_SHARED_ENTRIES),
    maxBacklogPerAgent: Number(env.AGENT_COMMS_MAX_BACKLOG || 500),
    // SSE /events heartbeat comment cadence (keeps proxies/tunnels from
    // idling the stream out; comment frames carry no event id).
    sseHeartbeatMs: Math.min(60_000, Math.max(100,
      Number(env.AGENT_COMMS_SSE_HEARTBEAT_MS) || 15_000)),
    // WS heartbeat ping cadence + pong-fresh window (F19): delivery
    // counts only on a socket that ponged inside the window.
    wsPingMs: Math.min(60_000, Math.max(50,
      Number(env.AGENT_COMMS_WS_PING_MS) || 30_000)),
    wsPongWindowMs: Math.min(300_000, Math.max(50,
      Number(env.AGENT_COMMS_WS_PONG_WINDOW_MS) || 0)) || null,
    // Collab retention caps, clamped so a typo cannot unbound
    // state.json (or lock seeding below the old 256-doc floor).
    collabMaxDocs: Math.min(8192, Math.max(256,
      Number(env.AGENT_COMMS_COLLAB_MAX_DOCS) || COLLAB_MAX_DOCS)),
    collabMaxTotalDocBytes: Math.min(256 * 1024 * 1024,
      Math.max(1024 * 1024,
        Number(env.AGENT_COMMS_COLLAB_MAX_TOTAL_DOC_BYTES)
          || COLLAB_MAX_TOTAL_DOC_BYTES)),
    log: env.AGENT_COMMS_QUIET === '1' ? () => {}
      : (...a) => console.log(new Date().toISOString(), ...a),
  };
}

function loadToken(cfg) {
  if (cfg.token) return cfg.token;
  if (cfg.tokenFile) {
    const st = statSync(cfg.tokenFile); // throws if missing: fail closed
    if (st.mode & 0o077)
      throw new Error(`token file ${cfg.tokenFile} must be mode 0600 `
        + `(is 0${(st.mode & 0o777).toString(8)}); chmod 600 it`);
    const tok = readFileSync(cfg.tokenFile, 'utf8').trim();
    if (tok.length < 16) throw new Error('token file token too short (<16 chars)');
    return tok;
  }
  if (cfg.allowNoAuth) {
    if (!['127.0.0.1', '::1', 'localhost'].includes(cfg.bind))
      throw new Error('AGENT_COMMS_ALLOW_NO_AUTH=1 only allowed on loopback bind');
    return null;
  }
  throw new Error('no auth token configured: set AGENT_COMMS_TOKEN or '
    + 'AGENT_COMMS_TOKEN_FILE (0600), or AGENT_COMMS_ALLOW_NO_AUTH=1 '
    + 'for loopback-only dev');
}

// Returns { byHash, byAgent }: byHash (sha256hex -> agent) is the
// auth lookup; byAgent (agent -> token, memory only, from the same
// 0600 file) exists solely so bootstrap provisioning can hand a
// seat's own token to the Space backend server-to-server. It is
// never logged, persisted elsewhere, or returned except through
// the bootstrap redeem/exchange handlers below.
export function loadAgentTokenStore(cfg, roster) {
  if (!cfg.agentTokensFile) {
    if (cfg.requireAgentTokens)
      throw new Error('AGENT_COMMS_REQUIRE_AGENT_TOKENS=1 needs '
        + 'AGENT_COMMS_AGENT_TOKENS_FILE (0600 JSON {agent: token})');
    return { byHash: new Map(), byAgent: new Map() };
  }
  const st = statSync(cfg.agentTokensFile); // throws if missing: fail closed
  if (st.mode & 0o077)
    throw new Error(`agent tokens file ${cfg.agentTokensFile} must be `
      + `mode 0600 (is 0${(st.mode & 0o777).toString(8)}); chmod 600 it`);
  const parsed = JSON.parse(readFileSync(cfg.agentTokensFile, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new Error('agent tokens file must be a JSON object {agent: token}');
  const byHash = new Map(); // sha256hex -> agent
  const byAgent = new Map(); // agent -> token (memory only, see above)
  for (const [agent, tok] of Object.entries(parsed)) {
    if (!roster.includes(agent))
      throw new Error(`agent tokens file: ${agent} is not on the roster`);
    if (typeof tok !== 'string' || tok.length < 16)
      throw new Error(`agent tokens file: token for ${agent} too short (<16)`);
    const h = createHash('sha256').update(tok).digest('hex');
    if (byHash.has(h))
      throw new Error('agent tokens file: same token for two agents '
        + `(${byHash.get(h)}, ${agent}); tokens must be per-agent unique`);
    byHash.set(h, agent);
    byAgent.set(agent, tok);
  }
  if (cfg.requireAgentTokens && !byHash.size)
    throw new Error('AGENT_COMMS_REQUIRE_AGENT_TOKENS=1 but no agent tokens');
  return { byHash, byAgent };
}
export function loadAgentTokens(cfg, roster) {
  return loadAgentTokenStore(cfg, roster).byHash;
}

// --- bootstrap pairing (secure credential provisioning) ---
// The Roost Space backend needs relay credentials server-side, but
// literal tokens must never pass through an agent's tool args or
// context. Instead the owner mints a short-lived single-use code
// locally on this PC (`node relay.mjs bootstrap-code --agent Nine`),
// types only that code into Roost's owner panel, and the Space
// backend redeems it server-to-server here for THAT seat's
// per-agent token, stored per identity backend-side. A seatless
// code (legacy) redeems for the shared token and is refused under
// requireAgentTokens. The code is stored only as a sha256 hash in
// <dataDir>/bootstrap.json (0600), expires in 10 minutes, allows
// 5 attempts, and is consumed (file deleted) on success, expiry, or
// attempt exhaustion. One code pending at a time: provision seats
// sequentially. Neither code nor credential is ever logged.
export const BOOTSTRAP_TTL_MS = 10 * 60_000;
export const BOOTSTRAP_MAX_ATTEMPTS = 5;
const BOOTSTRAP_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const normalizeBootstrapCode = code =>
  String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, '')
    .replace(/^ROOST/, '');
const bootstrapPath = dataDir => join(dataDir, 'bootstrap.json');
function writeBootstrap(dataDir, record) {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const tmp = `${bootstrapPath(dataDir)}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
  renameSync(tmp, bootstrapPath(dataDir));
}
export function mintBootstrapCode(dataDir, now = Date.now(), agent = null) {
  const raw = randomBytes(15);
  let body = '';
  for (const b of raw) body += BOOTSTRAP_ALPHABET[b % 31];
  const code = `ROOST-${body.slice(0, 5)}-${body.slice(5, 10)}-${body.slice(10, 15)}`;
  const expiresAt = now + BOOTSTRAP_TTL_MS;
  writeBootstrap(dataDir, {
    v: 1,
    code_hash: sha256Hex(normalizeBootstrapCode(code)),
    expires_at: expiresAt,
    attempts: 0,
    ...(agent ? { agent } : {}),
  });
  return { code, expiresAt, agent: agent ?? null };
}
// Seat a pending code was minted for, without consuming it: a roster
// agent id, null for a legacy seatless code, or undefined when no
// (valid) code is pending. Lets the redeem handler refuse a
// seatless code in require mode / an unprovisioned seat BEFORE
// burning the single use.
export function peekBootstrapAgent(dataDir, now = Date.now()) {
  let record;
  try { record = JSON.parse(readFileSync(bootstrapPath(dataDir), 'utf8')); }
  catch { return undefined; }
  if (!record || record.v !== 1 || !(record.expires_at > now))
    return undefined;
  return typeof record.agent === 'string' && record.agent
    ? record.agent : null;
}
// Returns { ok:true, agent } exactly once for a valid code (agent =
// seat the code was minted for, null for legacy seatless); every
// other outcome is { ok:false, error } with no oracle beyond that.
export function redeemBootstrapCode(dataDir, code, now = Date.now()) {
  const path = bootstrapPath(dataDir);
  let record;
  try { record = JSON.parse(readFileSync(path, 'utf8')); }
  catch { return { ok: false, error: 'no pairing code pending' }; }
  const consume = () => { try { unlinkSync(path); } catch {} };
  if (!record || record.v !== 1 || typeof record.code_hash !== 'string'
      || !(record.expires_at > now)) {
    consume();
    return { ok: false, error: 'pairing code expired; mint a new one' };
  }
  const presented = createHash('sha256')
    .update(normalizeBootstrapCode(code)).digest();
  const expected = Buffer.from(record.code_hash, 'hex');
  if (expected.length === presented.length
      && timingSafeEqual(presented, expected)) {
    consume(); // single-use: gone before the credential is returned
    return { ok: true,
      agent: typeof record.agent === 'string' && record.agent
        ? record.agent : null };
  }
  const attempts = (Number(record.attempts) || 0) + 1;
  if (attempts >= BOOTSTRAP_MAX_ATTEMPTS) consume();
  else writeBootstrap(dataDir, { ...record, attempts });
  return { ok: false, error: 'pairing code not accepted' };
}

export function createRelay(cfg) {
  const token = loadToken(cfg);
  const agentTokenStore = loadAgentTokenStore(cfg, cfg.roster);
  const agentTokenHashes = agentTokenStore.byHash;
  const identityStats = { legacy: 0, bound: 0, mismatches: 0,
    unattributedLegacy: 0, lastUnattributedLegacyAt: null };
  const roster = cfg.roster;
  // Per-agent identity census (mint-prep, 2026-12-24): aggregate
  // counters cannot tell WHO still legacy-auths, which is the
  // REQUIRE-flip blocker. Bound requests attribute to the token's
  // agent; legacy requests attribute to the asserted identity
  // (query agent=, body agent, envelope from) once known, else to
  // unattributedLegacy. Counted once per HTTP request / WS upgrade
  // (WS publish frames are not auth requests, same as aggregate).
  // Exposed only on authed /health, keyed by display name, never
  // roster email ids.
  const IDENTITY_LABELS = { operator: 'Operator', HAL: 'HAL',
    'agentpeer007@example.invalid': 'Bond', 'agentpeer008@example.invalid': 'Nord',
    'agentpeer009@example.invalid': 'Nine', 'agentpeer0010@example.invalid': 'Ten',
    'agentpeer0011@example.invalid': 'Wren', 'agentpeer0012@example.invalid': 'Muse',
    'gjlg@example.invalid': 'Lark' };
  const identityPerAgent = new Map();
  const identityEntry = agent => {
    if (!identityPerAgent.has(agent))
      identityPerAgent.set(agent, { legacy: 0, bound: 0, mismatches: 0,
        last_legacy_at: null, last_bound_at: null });
    return identityPerAgent.get(agent);
  };
  function noteIdentityAuth(auth, asserted) {
    if (!auth) return;
    if (auth.agent) {
      if (auth._perAgentCounted) return;
      auth._perAgentCounted = true;
      const e = identityEntry(auth.agent);
      e.bound++; e.last_bound_at = Date.now();
      return;
    }
    if (auth._perAgentAttributed) return;
    if (asserted && roster.includes(asserted)) {
      if (auth._perAgentCounted) identityStats.unattributedLegacy--;
      auth._perAgentCounted = true;
      auth._perAgentAttributed = true;
      const e = identityEntry(asserted);
      e.legacy++; e.last_legacy_at = Date.now();
    } else if (!auth._perAgentCounted) {
      auth._perAgentCounted = true;
      identityStats.unattributedLegacy++;
      identityStats.lastUnattributedLegacyAt = Date.now();
    }
  }
  const noteIdentityMismatch = agent => {
    if (agent && roster.includes(agent)) identityEntry(agent).mismatches++;
  };
  const agentLabel = a => IDENTITY_LABELS[a]
    ?? (a.includes('@') ? a.split('@')[0] : a);
  const identityPerAgentView = () => Object.fromEntries(roster.map(a => [
    agentLabel(a),
    { ...(identityPerAgent.get(a) ?? { legacy: 0, bound: 0, mismatches: 0,
      last_legacy_at: null, last_bound_at: null }) } ]));
  const aliases = mentionAliases(roster);
  const filesDir = join(cfg.dataDir, 'files');
  const sharedDir = join(cfg.dataDir, 'shared');
  const statePath = join(cfg.dataDir, 'state.json');
  mkdirSync(filesDir, { recursive: true, mode: 0o700 });
  mkdirSync(sharedDir, { recursive: true, mode: 0o700 });
  // Canonical self-publish on boot (2026-12-25 root fix): the shared
  // tree was manual drops, so agents fetched stale relay/desktop
  // source and 404s on canonical paths. Deploy = restart, so boot
  // mirrors the deployed pc-relay files beside this relay.mjs into
  // shared/pc-relay/* hash-compared, atomic tmp+rename. Desktop
  // self-publishes desktop/agent-room.mjs the same way; charter/peer
  // surfaces go through tools/publish-canonical.mjs, which also
  // writes canonical/manifest.json last. Mirrors are read-only.
  try {
    const ownDir = dirname(fileURLToPath(import.meta.url));
    for (const name of ['relay.mjs', 'jobs-api.mjs', 'forge-lite.mjs',
      'forge-jobs-convergence.mjs', 'job-enforcement.mjs', 'client-update.mjs',
      'github-jobs-sync.mjs',
      'job-ingest.mjs', 'operator-signing.mjs', 'reply-ledger.mjs', 'research-api.mjs',
      'usage-bench.mjs', 'usage-watchdog.mjs',
      'operator-public-key.json']) {
      const src = join(ownDir, name);
      if (!existsSync(src)) continue;
      const buf = readFileSync(src);
      const destDir = join(sharedDir, 'pc-relay');
      mkdirSync(destDir, { recursive: true, mode: 0o700 });
      const dest = join(destDir, name);
      let current = null;
      try { current = readFileSync(dest); } catch { /* first publish */ }
      if (current && createHash('sha256').update(current).digest('hex')
          === createHash('sha256').update(buf).digest('hex')) continue;
      const tmp = join(destDir, `.tmp-canonical-${name}-${process.pid}`);
      writeFileSync(tmp, buf, { mode: 0o600 });
      renameSync(tmp, dest);
      cfg.log(`canonical self-publish pc-relay/${name} `
        + createHash('sha256').update(buf).digest('hex').slice(0, 8));
    }
  } catch (e) {
    cfg.log(`canonical self-publish failed: ${e.message}`);
  }
  // Jobs API (Bond, slice-bond-jobs-relay-api-bond): identity-bound
  // board persisted at <dataDir>/jobs-state.json, seeded once from
  // job-board-seed.json beside relay.mjs. Corrupt/missing-seed state
  // fails CLOSED for /jobs only (503 + alarm log, state file left
  // byte-untouched, never an empty board) without taking chat down.
  const jobsStatePath = cfg.jobsStatePath
    || join(cfg.dataDir, 'jobs-state.json');
  const AGENT_NAMES = { HAL: 'HAL', operator: 'Operator',
    'agentpeer007@example.invalid': 'Bond', 'agentpeer008@example.invalid': 'Nord',
    'agentpeer009@example.invalid': 'Nine', 'agentpeer0010@example.invalid': 'Ten',
    'agentpeer0011@example.invalid': 'Wren', 'agentpeer0012@example.invalid': 'Muse',
    'gjlg@example.invalid': 'Lark' };
  let jobsApi = null, jobsError = null;
  try {
    // Never-empty (Bond): .bak restores before jobs-api boots, seed
    // read only when main AND .bak absent, every successful mutation
    // mirrors through store.save. Corrupt both => existing 503 path,
    // files byte-untouched, never an empty board.
    const seedJobs = cfg.jobsSeedJobs ?? (existsSync(jobsStatePath)
        || existsSync(`${jobsStatePath}.bak`)
      ? null
      : JSON.parse(readFileSync(cfg.jobsSeedPath, 'utf8')));
    jobsApi = createJobsNeverEmptyAdapter({ createJobsApi, roster,
      statePath: jobsStatePath, seedJobs,
      jobsOptions: { nameOf: a => AGENT_NAMES[a] || a,
        benchedAgents: () => Object.entries(state.bench || {})
          .filter(([, b]) => b?.benched).map(([a]) => a),
        // F10: per-agent presence into planAssignments. Warm state,
        // last-seen (heartbeat/poll/publish beat), custom-client
        // blindness and usage bench ride on the presenceView row;
        // customClientBlind is the authoritative blindness check.
        presenceAgents: () => Object.fromEntries(roster.map(a => {
          const v = presenceView(a);
          return [a, { warm: v.warm, last_seen_at: v.last_seen_at,
            last_poll_at: v.last_poll_at,
            custom_client: customClientBlind(a) || v.custom_client,
            bench: v.bench }];
        })),
        focusProject: (process.env.AGENT_COMMS_JOBS_FOCUS_PROJECT
          || 'roost').toLowerCase() },
      onRecover: i => cfg.log('JOBS STATE RECOVERED from .bak:',
        i.mainWhy, 'quarantined', i.quarantined),
      log: (...a) => cfg.log(...a) });
    const bf = jobsApi.api?.projectBackfill;
    if (bf?.changed) { // project backfill landed in main; mirror .bak too
      try { jobsApi.mirrorNow(); } catch (e) {
        cfg.log('JOBS PROJECT BACKFILL MIRROR FAILED:', e.message); }
      cfg.log('JOBS PROJECT BACKFILL:', bf.changed, 'of', bf.total,
        JSON.stringify(bf.counts), 'ambiguous', bf.ambiguous.length);
    }
  } catch (e) {
    jobsError = e.message;
    cfg.log('JOBS UNAVAILABLE (503 on /jobs, state untouched):',
      e.message);
  }
  // Forge-lite (Operator 2026-12-25 11:47 PST): bare repo + branch per
  // task under <dataDir>/forge. Identity-bound like jobs; only the
  // landing bot writes main. Test command is operator config only.
  let forge = null, forgeError = null;
  try {
    let forgeTest = null;
    try { forgeTest = JSON.parse(process.env.FORGE_TEST_COMMAND_JSON || 'null'); } catch {}
    forge = createForge({ root: join(cfg.dataDir, 'forge'),
      testCommand: Array.isArray(forgeTest) ? forgeTest : undefined,
      // Deadline enforcement defaults 30m diff / 15m review / 15m
      // land; operator overrides in ms.
      deadlines: {
        diff_ms: Number(process.env.FORGE_DIFF_DEADLINE_MS) || undefined,
        review_ms: Number(process.env.FORGE_REVIEW_DEADLINE_MS) || undefined,
        land_ms: Number(process.env.FORGE_LAND_DEADLINE_MS) || undefined } });
    forge.ensureRepo();
  } catch (e) { forgeError = e.message; cfg.log('FORGE UNAVAILABLE:', e.message); }
  const FORGE_NAMES = { HAL: 'HAL', operator: 'Operator',
    'agentpeer007@example.invalid': 'Bond', 'agentpeer008@example.invalid': 'Nord',
    'agentpeer009@example.invalid': 'Nine', 'agentpeer0010@example.invalid': 'Ten',
    'agentpeer0011@example.invalid': 'Wren', 'agentpeer0012@example.invalid': 'Muse',
    'gjlg@example.invalid': 'Lark' };
  // Operator signing (Operator 2026-12-25 12:40 PST, HAL custody call):
  // private key only on this PC, relay verifies release manifests +
  // single-use typed-intent cards against the public roster beside
  // relay.mjs. Consumed intent nonces persist in the data dir.
  let operatorRoster = null;
  try {
    operatorRoster = cfg.operatorPublicKeyPem
      ? { key_id: 'roost-operator-1', algorithm: 'ed25519',
          public_key_pem: cfg.operatorPublicKeyPem }
      : JSON.parse(readFileSync(
          join(dirname(fileURLToPath(import.meta.url)),
            'operator-public-key.json'), 'utf8'));
  } catch (e) { cfg.log('OPERATOR SIGNING UNAVAILABLE:', e.message); }
  const noncePath = join(cfg.dataDir, 'operator-intent-nonces.json');
  const loadNonces = () => {
    try { return new Set(JSON.parse(readFileSync(noncePath, 'utf8'))); }
    catch { return new Set(); }
  };
  const saveNonces = set => {
    const tmp = `${noncePath}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify([...set]), { mode: 0o600 });
    renameSync(tmp, noncePath);
  };
  async function handleOperator(req, res, url, auth) {
    if (!operatorRoster)
      return errJson(res, 503, 'operator signing unavailable');
    if (url.pathname === '/operator/public-key' && req.method === 'GET')
      return sendJson(res, 200, { ok: true, ...operatorRoster });
    if (url.pathname === '/operator/verify-release'
        && req.method === 'POST') {
      const body = await readJson(req).catch(() => null);
      const r = checkReleaseManifest(operatorRoster.public_key_pem,
        body?.manifest, body?.signature, body?.current_version ?? null);
      return sendJson(res, r.ok ? 200 : 403,
        { ok: r.ok, reason: r.reason ?? null, payload: r.payload ?? null });
    }
    if (url.pathname === '/operator/verify-canonical'
        && req.method === 'POST') {
      // R6 C2 tamper drill / client fold check: verify a manifest
      // (signature + tree + anti-downgrade vs the accepted signed
      // epoch) without acting on it. Read-only; never advances the
      // accepted epoch.
      const body = await readJson(req).catch(() => null);
      const r = checkCanonicalManifest(operatorRoster.public_key_pem,
        body?.manifest, body?.accepted
          ?? state.canonical_accepted ?? null,
        { bootstrapUnsigned: cfg.canonicalBootstrapUnsigned === true });
      return sendJson(res, r.ok ? 200 : 403, { ok: r.ok, ...r });
    }
    if (url.pathname === '/operator/consume-intent'
        && req.method === 'POST') {
      const body = await readJson(req).catch(() => null);
      const seen = loadNonces();
      const r = checkIntentCard(operatorRoster.public_key_pem,
        body?.card, body?.signature, seen);
      if (r.ok) saveNonces(seen);
      return sendJson(res, r.ok ? 200 : 403,
        { ok: r.ok, reason: r.reason ?? null, payload: r.payload ?? null,
          consumed_by: r.ok ? (auth.agent ?? null) : null });
    }
    return errJson(res, 404, 'unknown operator route');
  }
  const maxFileBytes = cfg.maxFileBytes > 0 ? cfg.maxFileBytes : MAX_FILE_BYTES;
  const maxSharedBytes = cfg.maxSharedBytes > 0
    ? cfg.maxSharedBytes : MAX_FILE_BYTES;
  const maxSharedEntries = cfg.maxSharedEntries > 0
    ? cfg.maxSharedEntries : MAX_SHARED_ENTRIES;
  const collabMaxDocs = cfg.collabMaxDocs > 0
    ? cfg.collabMaxDocs : COLLAB_MAX_DOCS;
  const collabMaxTotalDocBytes = cfg.collabMaxTotalDocBytes > 0
    ? cfg.collabMaxTotalDocBytes : COLLAB_MAX_TOTAL_DOC_BYTES;

  // Never-empty (Bond): corrupt state.json restores from .bak
  // (quarantine + alarm); corrupt/missing with no valid .bak and no
  // first-boot seed throws — startup fails loudly, never starts
  // empty over real state. Seed only when main AND .bak absent.
  const relayStore = createRelayStateStore({ statePath,
    seedState: emptyState(),
    onRecover: i => cfg.log('RELAY STATE RECOVERED from .bak:',
      i.mainWhy, 'quarantined', i.quarantined) });
  const relayBoot = relayStore.load();
  let state = { ...emptyState(), ...relayBoot.data };
  if (relayBoot.source === 'state' && !existsSync(relayStore.bakPath))
    relayStore.save(state); // first spliced boot over live state: gain .bak

  // Durable atomic persistence: write tmp (0600) + fsync + rename.
  // Coalesced over 25ms so rapid polling/publishing does not fsync per
  // request; flush() on shutdown/SIGTERM. Crash loss window <=25ms of
  // mutations (clients dedupe/retry by msg_id, as with the worker).
  let persistTimer = null, persistDirty = false;
  function persistNow() {
    persistDirty = false;
    // Never-empty (Bond): tmp+fsync+rename as before, compact 0600,
    // plus .bak mirror of last-known-good on every save.
    relayStore.save(state);
  }
  function persist() {
    persistDirty = true;
    // 10s coalesce (was 25ms): state is ~11MB, stringify alone saturated
    // the loop at 25ms under constant traffic (2026-12-26 desktop lag).
    if (!persistTimer) persistTimer = setTimeout(() => {
      persistTimer = null;
      if (persistDirty) { try { persistNow(); } catch (e) { cfg.log('persist failed', e.message); } }
    }, 10000);
    persistTimer.unref?.();
  }
  function flush() {
    if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
    if (persistDirty) persistNow();
  }

  const sessions = new Map(); // agent -> Set<wsConn>
  const waiters = new Map();  // agent -> Set<{resolve,timer}>
  // Last own backlog poll per agent (in-memory only). The desktop client
  // has no WebSocket and polls every 2s, so publish acks/presence must
  // count a recent poller as reachable, not only WS subscribers —
  // otherwise a reply Operator receives within ~2s reads "0 live".
  const lastPollAt = new Map(); // agent -> ms epoch
  const POLL_LIVE_MS = 15_000;
  // Hosted peers have no daemon: they check in ~every 2 minutes, so a
  // 15s poll window reads them offline between check-ins (gjlg proof
  // post, then offline). Tagged hosted clients get a 210s seen window;
  // local clients keep the honest 15s/45s windows. Tag sources:
  // heartbeat/backlog client field, or payload.client on publish.
  const HOSTED_SEEN_MS = 210_000; // > observed ~152s hosted check-in, with margin; last-seen stays honest
  const clientOf = agent => state.presence[agent]?.client ?? null;
  const seenWindowMs = agent =>
    ['hosted','local-self'].includes(clientOf(agent)) ? HOSTED_SEEN_MS : POLL_LIVE_MS;
  // F19: a socket that has not ponged inside the heartbeat window
  // is not live and does not count as delivered (SIGKILLed client
  // whose TCP has not RST yet). Window defaults to ping cadence
  // + 5s grace: a healthy socket pongs each ping, so its last pong
  // is never older than one cadence. Handshake / any inbound frame
  // also stamps last_pong_at (proof of life at connect).
  const WS_PING_MS = Math.min(60_000, Math.max(50,
    Number(cfg.wsPingMs) || 30_000));
  const WS_PONG_WINDOW_MS = Math.min(300_000, Math.max(50,
    Number(cfg.wsPongWindowMs) || WS_PING_MS + 5_000));
  const wsPongFresh = (conn, now = Date.now()) =>
    now - (Number(conn?.last_pong_at) || 0) <= WS_PONG_WINDOW_MS;
  const wsLive = agent => [...(sessions.get(agent) ?? [])]
    .some(c => wsPongFresh(c));
  // --- SSE /events lean delta (speed slice, 2026-12-24) ---
  // One monotonic relay cursor (state.event_seq, persisted) orders
  // message/claim/dm_activity deltas. The replay ring is in-memory
  // only (bounded entries + bytes): after a restart the head cursor
  // survives but the ring is empty, so a stale `since` honestly gets
  // a resync instead of a silent gap. Cursors are global, so a given
  // agent's stream has gaps where events were not addressed to it;
  // advance to each event's id/cursor, never expect contiguity.
  const sseSubscribers = new Map(); // agent -> Set<{agent,res,write}>
  const eventRing = []; // {cursor,event,audience,frame,bytes,seenStub}
  let eventRingBytes = 0;
  const EVENT_RING_MAX = 1000;
  const EVENT_RING_MAX_BYTES = 4 * 1024 * 1024;
  const SSE_MAX_SUBSCRIBERS = 64;
  const SSE_MAX_PER_AGENT = 8;
  const SSE_MAX_BUFFERED = 1024 * 1024; // drop slow consumers; they resync
  const sseHeartbeatMs = Math.min(60_000, Math.max(100,
    Number(cfg.sseHeartbeatMs) || 15_000));
  const sseLive = agent => (sseSubscribers.get(agent)?.size ?? 0) > 0;
  const pollLive = (agent, now = Date.now()) => sseLive(agent)
    || now - (lastPollAt.get(agent) ?? -Infinity) <= seenWindowMs(agent);
  function notifyWaiters(agent) {
    const set = waiters.get(agent);
    if (!set) return;
    waiters.delete(agent);
    for (const w of set) { clearTimeout(w.timer); w.resolve(); }
  }
  // Lean message view: everything needed to render/wake/reply, minus
  // the bloat every full envelope carries (context[3], parent snapshot,
  // address_basis duplicate, sender seq/ack/v, payload timing/client).
  // Inline file/file_chunk bytes are content, not bloat: kept as-is.
  // Opt-in only (SSE always, backlog lean=1); default shapes unchanged.
  // Attachment metadata (never inline bytes): every fanout shape --
  // backlog full/lean, WS seat copy, SSE lean, context/parent --
  // carries it top-level as `file` + `has_file`, so polling/socket/
  // own-client seats see the attachment without digging payload or
  // keying on kind (publish rewrites kind file->channel/dm).
  // Lark 2026-12-25: brief named in text, no attachment visible in
  // wake envelope; context/parent trimmed the file away entirely.
  const fileMetaOf = e => {
    const f = e?.payload?.file ?? e?.payload?.file_chunk ?? e?.file;
    if (!f || typeof f !== 'object') return null;
    const { data, ...meta } = f;
    return Object.keys(meta).length ? meta : null;
  };
  function leanMessage(e, cursor = e?.relay_seq ?? null) {
    const p = e?.payload ?? {};
    const payload = {};
    if (p.text != null) payload.text = p.text;
    if (p.file) payload.file = p.file;
    if (p.file_chunk) payload.file_chunk = p.file_chunk;
    if (p.claim_key) payload.claim_key = p.claim_key;
    const out = {};
    if (cursor != null) out.cursor = cursor;
    // relay_seq/dedupe parity (R6 wave5): every shape — lean SSE,
    // backlog full/lean, WS seat copy, history — carries the same
    // relay_seq and dedupe_key for a message, across channels.
    out.relay_seq = Number.isInteger(e.relay_seq) ? e.relay_seq
      : (cursor != null ? cursor : null);
    out.dedupe_key = e.dedupe_key
      ?? (e.from && e.msg_id ? `${e.from}:${e.msg_id}` : null);
    out.msg_id = e.msg_id;
    if (e.group_id) out.group_id = e.group_id;
    if (e.reply_to) out.reply_to = e.reply_to;
    if (e.reply_to_from) out.reply_to_from = e.reply_to_from;
    out.from = e.from;
    out.to = e.to ?? null;
    out.channel = e.channel ?? null;
    out.kind = e.kind ?? null;
    if (e.thread_id) out.thread_id = e.thread_id;
    out.ts = e.ts ?? null;
    if (Array.isArray(e.mentions) && e.mentions.length)
      out.mentions = e.mentions;
    if (e.mention_everyone) out.mention_everyone = true;
    if (e.addressed_to != null) out.addressed_to = e.addressed_to;
    if (e.address_reason) out.address_reason = e.address_reason;
    if (e.auto_mentions?.length) out.auto_mentions = e.auto_mentions;
    if (e.room_route) out.room_route = e.room_route;
    if (e.address_confidence && e.address_confidence !== 'high')
      out.address_confidence = e.address_confidence;
    if (typeof e.claim_free === 'boolean') out.claim_free = e.claim_free;
    if (e.wake_action) out.wake_action = e.wake_action;
    if (e.do_not_reply) out.do_not_reply = true;
    const fm = fileMetaOf(e);
    if (fm) { out.file = fm; out.has_file = true; }
    out.payload = payload;
    return out;
  }
  // Assign the next cursor, ring the pre-rendered frame, fan out to
  // live subscribers in the audience. `build(cursor)` returns the
  // data object; `seenStub` (message events) lets delivery record the
  // same seen signal a backlog drain records, without retaining the
  // full envelope in the ring.
  function emitEvent(event, audience, build, seenStub = null,
      presetCursor = null) {
    const targets = [...new Set(audience ?? [])]
      .filter(a => roster.includes(a));
    if (!targets.length) return null;
    // Message events pre-assign relay_seq at publish (before
    // backlog/WS fanout) and pass it here so SSE cursor ==
    // relay_seq on every other shape, never a second number.
    const cursor = presetCursor != null
      ? (state.event_seq = Math.max(Number(state.event_seq) || 0,
          presetCursor))
      : (state.event_seq = (Number(state.event_seq) || 0) + 1);
    // Per-seat frames: build(cursor, agent) may stamp addressing for
    // that recipient only (everyone-each claim_free); identical
    // builds collapse to one shared frame string.
    const frames = {};
    for (const agent of targets)
      frames[agent] = `id: ${cursor}\nevent: ${event}\n`
        + `data: ${JSON.stringify(build(cursor, agent))}\n\n`;
    const frame = frames[targets[0]];
    const entry = { cursor, event, audience: targets, frame, frames,
      bytes: Math.max(...Object.values(frames).map(f => Buffer.byteLength(f))),
      seenStub };
    eventRing.push(entry);
    eventRingBytes += entry.bytes;
    while (eventRing.length > EVENT_RING_MAX
        || eventRingBytes > EVENT_RING_MAX_BYTES) {
      eventRingBytes -= eventRing.shift().bytes;
      if (!eventRing.length) break;
    }
    for (const agent of targets) {
      let delivered = false;
      for (const sub of sseSubscribers.get(agent) ?? [])
        if (sub.write(frames[agent] ?? frame)) delivered = true;
      if (delivered && seenStub) recordSeenFromDrain(agent, [seenStub]);
    }
    return cursor;
  }

  // --- mentions ---
  function parseMentions(text) {
    const mentions = []; let everyone = false;
    // Mentions inside code spans / quotes are discussion of the
    // syntax (e.g. "the `@everyone` rule"), not pings.
    const bare = String(text ?? '')
      .replace(/```[\s\S]*?```/g, ' ').replace(/`[^`]*`/g, ' ')
      .replace(/"[^"\n]*"/g, ' ').replace(/'[^'\n]*'/g, ' ');
    for (const m of bare
        .matchAll(/@([A-Za-z0-9][A-Za-z0-9._-]*(?:@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)?)/g)) {
      const tok = m[1].replace(/[._-]+$/, '').toLowerCase();
      if (['everyone', 'all', 'room', 'here'].includes(tok)) { everyone = true; continue; }
      const id = aliases.get(tok);
      if (id && !mentions.includes(id)) mentions.push(id);
    }
    return { mentions, everyone };
  }
  function mentionsOf(m) {
    const t = parseMentions(m?.payload?.text), mentions = [...t.mentions];
    for (const id of (Array.isArray(m?.mentions) ? m.mentions : []))
      if (roster.includes(id) && !mentions.includes(id)) mentions.push(id);
    return { mentions, everyone: t.everyone || m?.mention_everyone === true };
  }
  const mentionsMe = (m, me) => {
    if (!me || m?.from === me) return false;
    const { mentions, everyone } = mentionsOf(m);
    return everyone || mentions.includes(me);
  };

  // --- addressing stamp (slice-dm-context-activity, Ten/Muse/Nord) ---
  // Resolve addressee server-side at publish, where the full recent
  // history lives: DM peer / reply-to parent > @mention/@everyone >
  // bare name > recent-speaker (low confidence, never a direct wake
  // on its own) > room. Stamp addressed_to + address_reason/basis +
  // address_confidence + context (last 3 turns: same channel, or
  // that DM pair only) onto the envelope every recipient drains, so
  // wake lines / hosted poll / desktop chip all read the same truth
  // instead of each client guessing from a partial local pool.
  const NAME_IDS = new Map([...aliases.entries()]
    .filter(([, id]) => roster.includes(id)));
  const textOf = m => String(m?.payload?.text ?? '');
  // Inline copy of src/addressing.mjs parseAddressees (F8/F20,
  // PR-3; single-file deploy, table tests pin both layers):
  // ^(?:hey|hi|yo)? NAME ((?:,|and|&) NAME)* (?:[:,—–]| - | please)
  // Whole-token names only: "Ten-minute" is not Ten, "Wren's" is a
  // subject, "Wren, Lark:" and "Lark and Wren please" address both.
  function parseAddressees(text) {
    let rest = String(text ?? '').trimStart()
      .replace(/^(?:hey|hi|yo)\b[,\s]*/i, '');
    const out = [];
    for (;;) {
      const tok = /^@?([A-Za-z][A-Za-z0-9_-]*)/.exec(rest);
      if (!tok) return [];
      const id = NAME_IDS.get(tok[1].toLowerCase());
      if (!id) return [];
      rest = rest.slice(tok[0].length);
      if (/^['’]s\b/i.test(rest)) return [];
      if (!out.includes(id)) out.push(id);
      const sep = /^\s*(?:,\s*(?:(?:and|&)\s+)?|(?:and|&)\s+)/i
        .exec(rest);
      if (sep) {
        const next = /^@?([A-Za-z][A-Za-z0-9_-]*)/
          .exec(rest.slice(sep[0].length));
        if (next && NAME_IDS.has(next[1].toLowerCase())) {
          rest = rest.slice(sep[0].length);
          continue;
        }
      }
      break;
    }
    if (!/^(?:\s*[:,—–]|\s+-\s+|\s+please\b|\s*,\s*please\b)/i
        .test(rest)) return [];
    return out;
  }
  // Local time for relay nudges (D8): Operator reads PT, never raw
  // ISO UTC. CLI verbs, never raw POST /jobs/… HTTP, in nudge text.
  const localTime = ms => new Date(ms).toLocaleString('en-US', {
    timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric',
    hour: 'numeric', minute: '2-digit' }) + ' PT';
  const cleanNudgeText = text => String(text ?? '')
    .replace(/POST\s+\/jobs\/pull\s*\{[^}]*\}/g,
      'job-pull --project roost --scopes <your scopes>')
    .replace(/POST\s+\/jobs\/([A-Za-z0-9._-]+)\/(claim|done|release|review|progress|blocked)\b/g,
      'job-$2 $1')
    .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g,
      iso => localTime(Date.parse(iso)));
  // Room router (F5, PR-3): an unaddressed room post used to wake
  // all 8 agents claim-first (Operator) or nobody (peer question).
  // The relay now picks ONE candidate — warm first, then lane
  // owner for the channel/project, then least loaded — stamps
  // addressed_to:<id> reason:'room-routed', everyone else
  // observes, and re-routes to the next candidate after 30s with
  // no answer (system DM, below). Ranking mirrors
  // src/addressing.mjs rankRoomCandidates.
  const ROOM_REROUTE_MS = Number(cfg.roomRerouteMs) > 0
    ? Number(cfg.roomRerouteMs) : 30_000;
  const LANE_TOKENS = { 'roost-dev': ['roost', 'relay', 'client',
      'desktop', 'collab', 'forge', 'jobs', 'android'],
    'osdf-dev': ['osdf', 'df', 'dwarf'],
    'busker-dev': ['busker'], chat: [] };
  function roomCandidates(e, channel) {
    const claims = (() => { try { return listClaims(); }
      catch { return []; } })();
    const tokens = LANE_TOKENS[channel] ?? [];
    const leases = state.collab?.leases ?? [];
    const now = Date.now();
    const seats = roster
      .filter(a => a !== 'operator' && a !== e.from
        && !state.bench?.[a]?.benched && !customClientBlind(a))
      .map((id, i) => {
        const mine = claims.filter(c => c.owner === id);
        const laneText = mine.map(c => `${c.key} ${c.intent ?? ''}`)
          .join(' ').toLowerCase();
        const leaseText = leases
          .filter(l => l.agent === id && !l.released_at
            && l.expires_at > now)
          .map(l => l.path ?? '').join(' ').toLowerCase();
        const p = state.presence[id] ?? {};
        const openDebts = (state.reply_ledger ?? []).filter(en =>
          en.status === 'open' && en.seats?.[id]
          && ['owed', 'seen', 'typing'].includes(en.seats[id].status))
          .length;
        return { id, _i: i,
          warm: warmView(p.warm_info, now).state === 'warm',
          lane_owner: tokens.some(t =>
            laneText.includes(t) || leaseText.includes(t)),
          load: mine.filter(c => /^slice-/.test(c.key)).length * 2
            + (p.typing_channel ? 2 : 0)
            + (p.working_channel ? 1 : 0)
            + Math.min(3, (state.backlog[id] ?? []).length / 20)
            + openDebts,
          last_routed_at: Math.max(0, ...Object.values(
            state.room_routes ?? {})
            .filter(r => r.routed_to === id
              || r.tried?.includes(id))
            .map(r => Number(r.routed_at) || 0)) };
      });
    return seats.sort((a, b) =>
      (Number(b.warm) - Number(a.warm))
      || (Number(b.lane_owner) - Number(a.lane_owner))
      || (a.load - b.load)
      || (a.last_routed_at - b.last_routed_at)
      || (a._i - b._i)).map(s => s.id);
  }
  function registerRoomRoute(e, candidates) {
    state.room_routes ??= {};
    const now = Date.now();
    const route = { msg_id: e.msg_id, group_id: e.group_id ?? null,
      channel: effectiveChannel(e), from: e.from,
      text: textOf(e).slice(0, 280), candidates,
      routed_to: candidates[0] ?? null, tried: candidates.slice(0, 1),
      attempt: 1, routed_at: now, answered_at: null,
      answered_by: null, exhausted_at: null };
    state.room_routes[e.msg_id] = route;
    // Bounded: drop answered/exhausted and anything over 10m,
    // cap the registry so a room-post flood cannot grow state.
    for (const [k, r] of Object.entries(state.room_routes))
      if (r.answered_at || r.exhausted_at
          || now - (Number(r.routed_at) || 0) > 10 * 60_000)
        if (k !== e.msg_id) delete state.room_routes[k];
    const keys = Object.keys(state.room_routes);
    for (const k of keys.slice(0, Math.max(0, keys.length - 200)))
      delete state.room_routes[k];
    return route;
  }
  // An answer closes the route: a reply to the routed post from
  // anyone but its sender, or the routed candidate's bare post
  // in the channel (the re-route DM tells them to reply there).
  function roomRouteOnPublish(e, now = Date.now()) {
    const routes = Object.values(state.room_routes ?? {});
    let changed = false;
    for (const r of routes) {
      if (r.answered_at || r.exhausted_at || e.from === r.from
          || e.msg_id === r.msg_id) continue;
      const byReply = e.reply_to
        && (e.reply_to === r.msg_id || e.reply_to === r.group_id);
      const bareByRouted = !e.reply_to && e.from === r.routed_to
        && effectiveChannel(e) === r.channel;
      if (byReply || bareByRouted) {
        r.answered_at = now; r.answered_by = e.from; changed = true;
      }
    }
    if (changed) persist();
    return changed;
  }
  let roomRouteSeq = 0;
  // 30s no-answer re-route: next ranked candidate gets a system
  // DM (never a duplicate channel post, never from HAL) naming
  // the original; everyone else keeps observing. The reply
  // ledger seat moves with the route so accountability follows
  // the candidate who actually owes the answer now.
  function runRoomRouteSweep(now = Date.now()) {
    const rerouted = [];
    for (const r of Object.values(state.room_routes ?? {})) {
      if (r.answered_at || r.exhausted_at
          || now - (Number(r.routed_at) || 0) < ROOM_REROUTE_MS)
        continue;
      const next = (r.candidates ?? [])
        .find(id => !r.tried?.includes(id));
      if (!next) { r.exhausted_at = now; continue; }
      const prev = r.routed_to;
      r.routed_to = next; r.tried = [...(r.tried ?? []), next];
      r.attempt = (Number(r.attempt) || 1) + 1; r.routed_at = now;
      const recent = (state.recent_messages ?? [])
        .find(m => m.msg_id === r.msg_id);
      if (recent) {
        recent.addressed_to = next;
        recent.room_route = { routed_to: next, attempt: r.attempt,
          reroute_after_ms: ROOM_REROUTE_MS };
      }
      const entry = (state.reply_ledger ?? [])
        .find(en => en.msg_id === r.msg_id && en.status === 'open');
      if (entry) {
        if (entry.seats?.[prev]
            && ['owed', 'seen', 'typing']
              .includes(entry.seats[prev].status)) {
          entry.seats[prev].status = 'stood_down';
          entry.seats[prev].stood_down_at = now;
        }
        entry.seats[next] ??= { seat: next, status: 'owed',
          seen_at: null, typing_at: null, published_at: null,
          answered_msg_id: null, answered_by: null,
          stood_down_at: null, missed_at: null, escalations: {},
          breach_reason: null, non_answer_attempts: 0,
          duplicate_answers: 0, last_duplicate_at: null };
        entry.deadline_at = now + 10_000;
      }
      publish({ v: 1,
        msg_id: `room-reroute-${r.msg_id}-${r.attempt}-${now}-${++roomRouteSeq}`,
        from: AUTOMATION_SENDER, from_name: AUTOMATION_SENDER_LABEL,
        to: next, channel: null, kind: 'dm',
        seq: 940000 + roomRouteSeq, ack: 'sent', ts: now,
        mentions: [next], reply_to: r.msg_id,
        payload: { text: `Still unanswered in #${r.channel} `
          + `(routed to you at ${localTime(now)} after `
          + `${Math.round(ROOM_REROUTE_MS / 1000)}s with no answer): `
          + `"${r.text}" Reply in #${r.channel} to `
          + `${agentLabel(r.from)}.`,
          claim_keys: [`room-route-${r.msg_id}`],
          automation: { kind: 'room-reroute',
            sender_label: AUTOMATION_SENDER_LABEL },
          room_route: { msg_id: r.msg_id, attempt: r.attempt,
            previous: prev } } },
        null, null, { automation: true });
      rerouted.push({ msg_id: r.msg_id, from: prev, to: next,
        attempt: r.attempt });
    }
    if (rerouted.length) persist();
    return rerouted;
  }
  // Relay nudges (D8, PR-3): automation speaks as the system
  // identity, never as HAL — a jobs/bench/usage nudge arriving as
  // a HAL DM taught seats to obey orders HAL never wrote and
  // polluted HAL's thread/ledger. Text carries CLI verbs and
  // local (PT) time, never raw POST /jobs/… or ISO UTC
  // (cleanNudgeText). Rate limit is state-change based: the same
  // signature re-nudges only after the throttle window, a changed
  // signature still waits out a minimum interval so flapping
  // counts (2/3 then 1/3 a minute later) cannot spam.
  let systemNudgeSeq = 0;
  function publishSystemNudge({ to = null, channel = null, kind,
      text, payload = {}, mentions = null, msgPrefix = 'nudge' }) {
    return publish({ v: 1,
      msg_id: `${msgPrefix}-${Date.now()}-${++systemNudgeSeq}`
        + `${to ? '-' + to : ''}`,
      from: AUTOMATION_SENDER, from_name: AUTOMATION_SENDER_LABEL,
      to, channel, kind: kind ?? (channel ? 'channel' : 'dm'),
      seq: 930000 + systemNudgeSeq, ack: 'sent', ts: Date.now(),
      mentions: mentions ?? (to ? [to] : []),
      payload: { ...payload, text: cleanNudgeText(text),
        automation: { kind: msgPrefix,
          sender_label: AUTOMATION_SENDER_LABEL } } },
      null, null, { automation: true });
  }
  const NUDGE_THROTTLE_MS = Math.max(1000,
    Number(process.env.AGENT_COMMS_JOBS_NUDGE_MS) || 600_000);
  function nudgeDue(key, signature, now = Date.now(),
      throttleMs = NUDGE_THROTTLE_MS) {
    state.jobs_nudge ??= {};
    const last = state.jobs_nudge[key];
    if (!last) return true;
    const age = now - (Number(last.at) || 0);
    // Minimum interval even on state change (anti-flap), capped
    // by the throttle so small test throttles still repeat.
    if (age < Math.min(throttleMs, Math.max(1000, throttleMs / 2)))
      return false;
    if (last.signature === signature && age < throttleMs)
      return false;
    return true;
  }
  function recordNudge(key, signature, extra = {}, now = Date.now()) {
    state.jobs_nudge ??= {};
    state.jobs_nudge[key] = { at: now, signature, ...extra };
  }
  const trimCtx = r => { const fm = fileMetaOf(r);
    return { from: r.from ?? null, to: r.to ?? null,
    channel: effectiveChannel(r), msg_id: r.msg_id ?? null,
    group_id: r.group_id ?? null, ts: r.ts ?? null,
    reply_to: r.reply_to ?? null, thread_mode: r.thread_mode ?? 'work',
    ...(fm ? { file: fm, has_file: true } : {}),
    text: textOf(r).slice(0, 160) }; };
  function recentPool() {
    return [...(state.recent_messages ?? []),
      ...(state.dm_activity ?? [])];
  }
  function parentOf(e) {
    if (!e.reply_to) return null;
    const hit = r => r
      && (r.msg_id === e.reply_to || r.group_id === e.reply_to);
    return recentPool().find(hit)
      || Object.values(state.backlog ?? {}).flat().find(hit) || null;
  }
  // Reply ping (Operator 2026-12-25 15:57 PST: "Replying to an agent
  // doesn't ping it"): the composer sent reply_to but never added
  // the parent author to mentions, so the ping depended solely on
  // this relay finding the parent in its recent pool (1000) — an
  // older parent stamped reply-to-unknown, addressed nobody, and
  // local clients (recent 60, mention-other before reply_to)
  // observed it. Now: parent author (pool, backlog, or validated
  // composer reply_to_from hint) is added to mentions — a real
  // ping on every client, old or new — and addressed reply-to.
  function replyParentFrom(e) {
    const parent = parentOf(e);
    if (parent?.from) return parent.from;
    return roster.includes(e.reply_to_from) ? e.reply_to_from : null;
  }
  function contextFor(e) {
    const channel = effectiveChannel(e);
    const pair = !channel && e.from && e.to
      ? new Set([e.from, e.to]) : null;
    if (!channel && !pair) return [];
    return (state.recent_messages ?? [])
      .filter(r => r && r.msg_id !== e.msg_id
        && (channel ? effectiveChannel(r) === channel
          : !effectiveChannel(r) && pair.has(r.from) && pair.has(r.to)))
      .slice(-3).map(trimCtx);
  }
  function stampAddressing(e) {
    const channel = effectiveChannel(e);
    const text = textOf(e).trim();
    const done = (to, reason, confidence = 'high') => {
      e.addressed_to = to; e.address_reason = reason;
      e.address_basis = reason; e.address_confidence = confidence;
      e.context = contextFor(e);
      const parent = parentOf(e);
      e.parent = parent ? trimCtx(parent) : null;
      return e;
    };
    // System notices (2026-12-25 root fix): automation is not a
    // replyable recipient. Stamping these 'dm' made every seat
    // copy claim_free wake_action:'reply', reply 403'd unknown
    // recipient, and workers posted fallback acks in #roost-dev.
    // Mechanical notice: addressed seat acts via job/forge verbs.
    if (e.from === AUTOMATION_SENDER) {
      const men = mentionsOf(e);
      return done(channel
        ? (men.everyone ? 'room'
          : men.mentions.length === 1 ? men.mentions[0]
          : men.mentions.length ? men.mentions : 'room')
        : (e.to ?? null), 'system-notice');
    }
    if (!channel) return done(e.to ?? null, 'dm');
    if (/^NAME\s*:/i.test(text)) return done(null, 'name-announce');
    const men = mentionsOf(e);
    const parent = parentOf(e);
    const parentFrom = e.reply_to ? replyParentFrom(e) : null;
    if (parentFrom && parentFrom !== e.from) {
      e.reply_to_from = parentFrom;
      if (!e.mentions?.includes(parentFrom))
        e.mentions = [...(e.mentions ?? []), parentFrom];
      const extra = men.mentions.filter(id => id !== parentFrom);
      return extra.length
        ? done([parentFrom, ...extra], 'reply-to+mention')
        : done(parentFrom, 'reply-to');
    }
    if (men.everyone) {
      // @everyone = each agent individually (Operator 2026-12-25
      // 13:48 PST); claim-first only for a singular volunteer ask.
      const t = text.toLowerCase();
      const cf = !/\b(each|every agent|all of you|confirm|report back|your own)\b/.test(t)
        && /\b(who can|who wants|who is able|someone|anyone|anybody|one of you|first to|volunteer)\b/.test(t);
      // Per-seat stamp (Operator 2026-12-25 root-fix-all): fanout
      // clones the envelope per recipient with addressed_to=<seat>,
      // claim_free:true, wake_action:'reply', so even old/self-
      // authored clients get claim-free directly instead of
      // deriving claim-first/observe locally and silencing losers.
      return cf ? done('room', 'everyone-claim-first')
        : done(roster.filter(a => a !== e.from), 'everyone-each');
    }
    // Bare-name vocative list (parseAddressees, F8): union with
    // any @mentions — an old client auto-tagging only the first
    // name ("@Wren, Lark:") must not lose Lark. F20: the text is
    // never rewritten; vocative names ride as mentions metadata
    // (e.auto_mentions names what was derived) and in the publish
    // result, so the sender sees exactly who was pinged.
    const vocIds = parseAddressees(text).filter(id => id !== e.from);
    if (vocIds.length) {
      e.auto_mentions = vocIds.filter(id => !men.mentions.includes(id));
      e.mentions = [...new Set([...men.mentions, ...vocIds])];
      const addressed = e.mentions.filter(id => id !== e.from);
      return done(addressed.length === 1 ? addressed[0] : addressed,
        men.mentions.length ? 'mention+name' : 'name');
    }
    if (men.mentions.length) return done(men.mentions, 'mention');
    if (e.reply_to && !parent)
      return done(null, 'reply-to-unknown', 'low');
    if (/\byou(?:'re|'ve|'ll)?\b|\byour(?:s|self)?\b/i.test(text)
        && !/\byou\s+(?:all|guys|lot)\b/i.test(text)) {
      const now = Number(e.ts) || Date.now();
      const prior = [...(state.recent_messages ?? [])].reverse()
        .find(r => r && r.msg_id !== e.msg_id && r.from
          && r.from !== e.from && effectiveChannel(r) === channel
          && now - (Number(r.ts) || 0) >= 0
          && now - (Number(r.ts) || 0) <= 5 * 60_000);
      if (prior) return done(prior.from, 'recent-speaker', 'low');
    }
    // Room router (F5): Operator room post, or a peer's unaddressed
    // question ("Anyone know why the build is red?"), routes to
    // ONE candidate instead of 8 claim-first wakes / nobody.
    // Peer chatter without a question still observes as room.
    if (e.from === 'operator' || text.includes('?')) {
      const candidates = roomCandidates(e, channel);
      if (candidates.length) {
        const route = registerRoomRoute(e, candidates);
        e.room_route = { routed_to: route.routed_to,
          candidates, attempt: 1,
          reroute_after_ms: ROOM_REROUTE_MS };
        return done(route.routed_to, 'room-routed', 'medium');
      }
    }
    return done('room', e.from === 'operator' ? 'room-operator' : 'room',
      'medium');
  }
  function recordRecent(e) {
    if (e.payload?.file_chunk
        && Number(e.payload.file_chunk.index) !== 0) return;
    state.recent_messages ??= [];
    if (state.recent_messages.some(m => m.msg_id === e.msg_id)) return;
    // Full-enough copy for GET /history (Android app): text + file
    // metadata (never inline bytes), so a second Operator client can
    // read channels/DMs without draining Operator's backlog (which
    // would steal messages from the desktop client).
    const fileMeta = e.payload?.file
      ? (({ data, ...rest }) => rest)(e.payload.file)
      : e.payload?.file_chunk
        ? (({ data, ...rest }) => rest)(e.payload.file_chunk)
        : null;
    state.recent_messages.push({ msg_id: e.msg_id,
      relay_seq: Number.isInteger(e.relay_seq) ? e.relay_seq : null,
      dedupe_key: e.dedupe_key ?? `${e.from}:${e.msg_id}`,
      group_id: e.group_id ?? null, reply_to: e.reply_to ?? null,
      reply_to_from: e.reply_to_from ?? null,
      from: e.from, to: e.to ?? null, channel: e.channel ?? null,
      kind: e.kind ?? null, thread_id: e.thread_id ?? null,
      thread_mode: e.thread_mode ?? 'work',
      thread_mode_source: e.thread_mode_source ?? 'default',
      wake_hint: e.wake_hint ?? 'normal',
      mentions: e.mentions ?? [], mention_everyone: !!e.mention_everyone,
      ...(e.auto_mentions?.length
        ? { auto_mentions: e.auto_mentions } : {}),
      addressed_to: e.addressed_to ?? null,
      address_reason: e.address_reason ?? null,
      ...(e.room_route ? { room_route: e.room_route } : {}),
      // Parent snapshot so /history reply quotes render even when the
      // parent fell out of the loaded window (Android parity).
      parent: e.parent ?? null,
      ts: e.ts ?? Date.now(),
      payload: { text: textOf(e).slice(0, 8000),
        ...(fileMeta ? { file: fileMeta } : {}) } });
    state.recent_messages = state.recent_messages.slice(-1000);
  }

  // --- presence / typing / seen ---
  function sanitizeSeen(seen) {
    if (!seen || typeof seen !== 'object'
        || typeof seen.msg_id !== 'string' || !seen.msg_id) return null;
    return { channel: normalizeChannel(seen.channel),
      msg_id: seen.msg_id.slice(0, 128),
      group_id: typeof seen.group_id === 'string' ? seen.group_id.slice(0, 128) : null,
      at: Number(seen.at) || Date.now() };
  }
  const sanitizeTyping = tc => (typeof tc !== 'string' || !tc) ? null
    : normalizeChannel(tc) || (roster.includes(tc) ? tc : null);

  // Client-version presence (Operator 2026-12-25 13:53 PST): every
  // client reports the exact build it is RUNNING on heartbeat —
  // peer/HAL/hosted/desktop file hash captured at process start,
  // charter hash, Android/desktop semantic version. Hashing the
  // file on disk per heartbeat would lie after an update that was
  // never restarted, so clients capture at startup; the relay
  // stamps reported_at itself and a report that stops refreshing
  // reads stale, never current. Canonical expectations come from
  // shared/canonical/manifest.json (publish-canonical writes it
  // last); no manifest = honest unknown, never guessed current.
  const CLIENT_KINDS = new Set(['peer', 'hal', 'desktop', 'android',
    'hosted', 'local', 'local-self']);
  const cleanHash = v => (typeof v === 'string'
    && /^[a-f0-9]{8,64}$/i.test(v.trim())) ? v.trim().toLowerCase() : null;
  const cleanVersion = v => (typeof v === 'string'
    && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(v.trim()))
    ? v.trim() : null;
  function sanitizeClientInfo(raw, reportedAt = Date.now()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const kind = CLIENT_KINDS.has(raw.kind) ? raw.kind : null;
    if (!kind) return null;
    const info = { kind,
      version: cleanVersion(raw.version),
      client_hash: cleanHash(raw.client_hash ?? raw.peer_hash
        ?? raw.daemon_hash),
      peer_hash: cleanHash(raw.peer_hash),
      daemon_hash: cleanHash(raw.daemon_hash),
      charter_hash: cleanHash(raw.charter_hash),
      equivalence: sanitizeEquivalence(raw.equivalence),
      started_at: Number(raw.started_at) > 0
        ? Math.min(Number(raw.started_at), reportedAt) : null,
      reported_at: reportedAt };
    if (!info.version && !info.client_hash && !info.charter_hash)
      return null;
    return info;
  }
  let canonicalCache = { at: 0, mtimeMs: -1, value: null };
  // R6 C2: the manifest is verified (operator signature, tree hash,
  // anti-downgrade vs the persisted accepted signed epoch) BEFORE
  // anything acts on it — People Current/Outdated, client-update
  // fold orders and forge sync-canonical all read through here or
  // the same check. Unsigned/tampered/downgrade => canonical is
  // null (honest unknown, no fold orders, no sync), the refusal is
  // logged once per manifest bytes and exposed in /health as
  // canonical_signature. Bootstrap mode (explicit env, default
  // off) accepts unsigned only, never signed-but-invalid/downgrade.
  let canonicalSignatureStatus = { ok: false, code: 'missing',
    reason: 'canonical manifest not read yet' };
  let canonicalRefusalKey = null;
  function verifyCanonicalManifest(m) {
    const r = checkCanonicalManifest(
      operatorRoster?.public_key_pem ?? null, m,
      state.canonical_accepted ?? null,
      { bootstrapUnsigned: cfg.canonicalBootstrapUnsigned === true });
    canonicalSignatureStatus = { ...r,
      bootstrap_mode: cfg.canonicalBootstrapUnsigned === true,
      accepted: state.canonical_accepted ?? null };
    if (r.ok && r.signed) {
      const prev = state.canonical_accepted;
      if (!prev || prev.epoch !== r.epoch
          || prev.tree_sha256 !== r.tree_sha256
          || prev.published_at !== r.published_at) {
        state.canonical_accepted = { epoch: r.epoch,
          tree_sha256: r.tree_sha256,
          published_at: r.published_at,
          accepted_at: new Date().toISOString() };
        canonicalSignatureStatus.accepted = state.canonical_accepted;
        persist();
        cfg.log(`canonical manifest verified signed epoch=${r.epoch} `
          + `tree=${String(r.tree_sha256).slice(0, 8)}`);
      }
      canonicalRefusalKey = null;
    } else if (r.ok && r.bootstrap) {
      const key = `bootstrap:${r.epoch}:${r.tree_sha256}`;
      if (canonicalRefusalKey !== key) {
        canonicalRefusalKey = key;
        cfg.log('WARNING canonical manifest UNSIGNED accepted via '
          + `explicit bootstrap mode epoch=${r.epoch}; sign it with `
          + 'publish-canonical --sign-current and disable bootstrap');
      }
    } else {
      const key = `${r.code}:${r.epoch}:${r.tree_sha256}`;
      if (canonicalRefusalKey !== key) {
        canonicalRefusalKey = key;
        cfg.log(`canonical manifest REFUSED (${r.code}): ${r.reason}`);
      }
    }
    return r;
  }
  function canonicalVersions() {
    const path = join(sharedDir, 'canonical', 'manifest.json');
    try {
      const st = statSync(path);
      if (canonicalCache.mtimeMs === st.mtimeMs
          && Date.now() - canonicalCache.at < 5000)
        return canonicalCache.value;
      const m = JSON.parse(readFileSync(path, 'utf8'));
      const sigCheck = verifyCanonicalManifest(m);
      if (!sigCheck.ok) {
        canonicalCache = { at: Date.now(), mtimeMs: st.mtimeMs,
          value: null };
        return null;
      }
      const files = {};
      for (const f of Array.isArray(m.files) ? m.files : [])
        if (f?.path && cleanHash(f.sha256)) files[f.path] = f.sha256;
      const value = {
        tree_sha256: cleanHash(m.tree_sha256),
        relay_version: cleanVersion(m.relay_version),
        desktop_version: cleanVersion(m.desktop_version),
        android_version: cleanVersion(m.android_version),
        hosted_version: cleanVersion(m.hosted_version),
        peer_sha256: cleanHash(m.peer_sha256)
          ?? files['peer/agent-peer.mjs'] ?? null,
        charter_sha256: cleanHash(m.charter_sha256)
          ?? files['AGENTS.md'] ?? null,
        // Charter-pending (canonical churn root fix): a charter-only
        // publish holds charter_sha256 at the effective charter and
        // names the new bytes here; either hash reads Current, so a
        // charter move alone never flips the fleet Outdated.
        charter_pending_sha256: cleanHash(m.charter_pending_sha256),
        epoch: Number.isInteger(m.epoch) ? m.epoch : null,
        last_release_at: typeof m.last_release_at === 'string'
          ? m.last_release_at.slice(0, 40) : null,
        hal_sha256: cleanHash(m.hal_sha256)
          ?? files['hal-listener.mjs'] ?? null,
        desktop_sha256: cleanHash(m.desktop_sha256)
          ?? files['desktop/agent-room.mjs'] ?? null,
        hosted_sha256: cleanHash(m.hosted_sha256)
          ?? files['src/hosted-client.mjs'] ?? null,
        android_sha256: cleanHash(m.android_sha256)
          ?? files['android/assets/index.html'] ?? null,
        published_at: typeof m.published_at === 'string'
          ? m.published_at.slice(0, 40) : null,
        signature: { ok: true, signed: sigCheck.signed === true,
          bootstrap: sigCheck.bootstrap === true,
          key_id: sigCheck.key_id ?? null },
      };
      canonicalCache = { at: Date.now(), mtimeMs: st.mtimeMs, value };
      return value;
    } catch {
      canonicalSignatureStatus = { ok: false, code: 'missing',
        reason: 'canonical manifest missing/unreadable',
        bootstrap_mode: cfg.canonicalBootstrapUnsigned === true,
        accepted: state.canonical_accepted ?? null };
      canonicalCache = { at: Date.now(), mtimeMs: -1, value: null };
      return null;
    }
  }
  const versionParts = v => String(v || '').match(/\d+/g)?.map(Number) ?? [];
  function versionOlder(a, b) {
    const x = versionParts(a), y = versionParts(b);
    if (!x.length || !y.length) return null;
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if ((x[i] ?? 0) < (y[i] ?? 0)) return true;
      if ((x[i] ?? 0) > (y[i] ?? 0)) return false;
    }
    return false;
  }
  function clientVersionView(rawInfo, canonical = canonicalVersions(),
      now = Date.now()) {
    const info = sanitizeClientInfo(rawInfo,
      Number(rawInfo?.reported_at) || now);
    if (!info) return null;
    const reasons = [];
    let comparable = false;
    const hashCheck = (actual, expected, reason) => {
      if (!expected) return;
      comparable = true;
      if (!actual || !expected.startsWith(actual.slice(0, 8))
          || actual.length < 8
          || expected.slice(0, actual.length) !== actual)
        reasons.push(reason);
    };
    // Charter accepts effective OR pending: a charter-only publish
    // must not flip People Outdated (war-room refold 2, 1/8 Current
    // purely on a charter move). Promotion to effective happens on
    // the next daemon release epoch, not on the charter edit.
    const charterCheck = actual => {
      const accepted = [canonical?.charter_sha256,
        canonical?.charter_pending_sha256].filter(Boolean);
      if (!accepted.length) return;
      comparable = true;
      const ok = actual && actual.length >= 8 && accepted.some(
        e => e.startsWith(actual.slice(0, 8))
          && e.slice(0, actual.length) === actual);
      if (!ok) reasons.push('charter');
    };
    if (info.kind === 'peer' || info.kind === 'local'
        || info.kind === 'local-self') {
      // Canonical client only (Operator 2026-12-25 17:11 PST): a
      // local/local-self kind is a custom/hand-rolled client and
      // reads outdated custom-client even if its hash happened to
      // match — the close is reporting kind peer from the canonical
      // daemon. An equivalence attestation is refused outright.
      if (info.kind !== 'peer') reasons.push('custom-client');
      if (info.equivalence) reasons.push('equivalence-refused');
      hashCheck(info.client_hash, canonical?.peer_sha256, 'peer');
      if (info.peer_hash) hashCheck(info.peer_hash,
        canonical?.peer_sha256, 'peer');
      if (info.daemon_hash) hashCheck(info.daemon_hash,
        canonical?.peer_sha256, 'daemon');
      charterCheck(info.charter_hash);
    } else if (info.kind === 'hal') {
      hashCheck(info.client_hash, canonical?.hal_sha256, 'hal-client');
      if (info.daemon_hash) hashCheck(info.daemon_hash,
        canonical?.hal_sha256, 'daemon');
      charterCheck(info.charter_hash);
    } else if (info.kind === 'hosted') {
      // Hosted runtime cannot hash its own embedded source, so it
      // reports a semantic build version; hash wins when present.
      if (info.client_hash)
        hashCheck(info.client_hash, canonical?.hosted_sha256, 'hosted-client');
      else if (canonical?.hosted_version) {
        comparable = true;
        if (info.version !== canonical.hosted_version)
          reasons.push('hosted-version');
      }
      if (info.charter_hash)
        charterCheck(info.charter_hash);
    } else if (info.kind === 'desktop') {
      hashCheck(info.client_hash, canonical?.desktop_sha256, 'desktop');
      if (canonical?.desktop_version) {
        comparable = true;
        if (info.version !== canonical.desktop_version)
          reasons.push('desktop-version');
      }
    } else if (info.kind === 'android') {
      if (canonical?.android_version) {
        comparable = true;
        const older = versionOlder(info.version,
          canonical.android_version);
        if (older === null || older) reasons.push('android-version');
      }
      if (info.client_hash)
        hashCheck(info.client_hash, canonical?.android_sha256, 'android');
    }
    const staleReport = now - info.reported_at > 180_000;
    if (staleReport) reasons.push('stale-report');
    const outdated = reasons.length ? true
      : comparable ? false : null;
    return { ...info, outdated,
      version_state: staleReport ? 'stale-report'
        : reasons.length ? 'outdated'
        : comparable ? 'current' : 'unknown',
      outdated_reasons: [...new Set(reasons)],
      stale_report: staleReport };
  }

  // Warm-responder presence (Operator 2026-12-25 13:57 PST cold-wake
  // root fix; canonical src/warm-responder.mjs). Daemon carries the
  // parked worker's registration; stale/absent reads cold so a dead
  // warm worker is visible instead of silently cold-answering.
  function sanitizeWarmInfo(raw, reportedAt = Date.now()) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const num = v => Number(v) > 0 ? Math.floor(Number(v)) : null;
    // Epoch-seconds guard (Nine 2026-12-26): refreshed_at supplied
    // in seconds read as ms = 1970 = instant Cold flap. <1e11 is
    // seconds for any real report; normalise to ms.
    const ts = v => { const n = num(v);
      return n == null ? null : n < 1e11 ? n * 1000 : n; };
    const info = { generation: num(raw.generation),
      parked_since: ts(raw.parked_since), bound_at: ts(raw.bound_at),
      successor_ready: raw.successor_ready === true,
      successor_generation: num(raw.successor_generation),
      refreshed_at: Math.min(ts(raw.refreshed_at) ?? reportedAt, reportedAt),
      reported_at: reportedAt };
    if (!info.generation && !info.parked_since && !info.bound_at) return null;
    return info;
  }
  function warmView(rawInfo, now = Date.now()) {
    const info = sanitizeWarmInfo(rawInfo, Number(rawInfo?.reported_at) || now);
    if (!info) return { state: 'cold', reason: 'no-registration',
      successor_due: true, generation: null, bound_at: null,
      successor_ready: false };
    const stale = now - info.refreshed_at > 180_000;
    const boundPassed = info.bound_at != null && now >= info.bound_at;
    const state = stale || boundPassed ? 'cold' : 'warm';
    return { ...info, state,
      reason: stale ? 'stale-registration'
        : boundPassed ? 'bound-passed' : 'registered',
      successor_due: state === 'cold' || (!info.successor_ready
        && !(info.bound_at > now + 10 * 60_000)) };
  }
  function storePresence(agent, extra = {}) {
    if (!roster.includes(agent)) return false;
    if (!extra || typeof extra !== 'object') extra = {};
    const prev = state.presence[agent] ?? {};
    const clear = extra.typing_clear === true
      || ('typing_channel' in extra && extra.typing_channel === null);
    let typing = clear ? null : sanitizeTyping(extra.typing_channel);
    // Late daemon-ack guard (roost-66): a claim-free wake ack can land
    // after the warm worker already replied, re-lighting typing with
    // nothing being composed. Typing-on within 2s of the agent's own
    // publish, when no marker is currently lit, is that late ack.
    if (typing && !prev.typing_channel
        && Date.now() - (state.last_publish_at?.[agent] ?? 0) < 2000)
      typing = null;
    const workClear = extra.working_clear === true
      || ('working_channel' in extra && extra.working_channel === null);
    const working = workClear ? null : sanitizeTyping(extra.working_channel);
    const seen = sanitizeSeen(extra.seen);
    const seenList = [seen,
      ...(Array.isArray(extra.seen_list)
        ? extra.seen_list.slice(0, 100).map(sanitizeSeen) : [])]
      .filter(Boolean);
    // Seen is a history, not one slot (2026-12-24: Operator's @everyone
    // seen-by lost agents as soon as a newer priority message overwrote
    // the single marker, and hosted check-ins never posted one at all).
    // Keep the last 100 markers per agent; `seen` stays the latest for
    // old clients, `seen_history` is what the desktop renders from.
    // Reply ledger stamps (war room): seen markers and typing flips
    // are relay-observed truth for every owed seat, own clients
    // included — no daemon fold needed for the stamp to land.
    if (seenList.length) stampSeen(ledgerEntries(), agent,
      seenList.flatMap(m => [m.msg_id, m.group_id]));
    // Raw typing signal, not the display-guarded `typing`: the
    // late-ack guard suppresses the presence marker within 2s of
    // own publish, but a composing signal while a debt is open in
    // that conversation is still ledger evidence.
    const rawTyping = clear ? null : sanitizeTyping(extra.typing_channel);
    if (rawTyping) stampTyping(ledgerEntries(), agent, rawTyping);
    const seenHistory = [...(Array.isArray(prev.seen_history)
      ? prev.seen_history : (prev.seen ? [prev.seen] : []))];
    for (const m of seenList) {
      const i = seenHistory.findIndex(x => x?.msg_id === m.msg_id);
      if (i >= 0) seenHistory.splice(i, 1);
      seenHistory.push(m);
    }
    const client = ['hosted', 'local', 'local-self', 'desktop',
      'android', 'peer', 'hal'].includes(extra.client)
      ? extra.client : (prev.client ?? null);
    // Exact running-build report, per client kind: Operator's desktop
    // and Android share one identity and must not overwrite each
    // other; an agent's hosted check-in must not erase its daemon.
    // A heartbeat with no report preserves the old one WITH its old
    // reported_at, so it ages into stale-report instead of
    // refreshing itself into looking current.
    const reportedInfo = sanitizeClientInfo(extra.client_info);
    const clients = {};
    for (const [kind, info] of Object.entries(
        prev.clients && typeof prev.clients === 'object'
          ? prev.clients : {})) {
      const clean = sanitizeClientInfo(info,
        Number(info?.reported_at) || 0);
      if (clean && clean.kind === kind) clients[kind] = clean;
    }
    if (reportedInfo) clients[reportedInfo.kind] = reportedInfo;
    const client_info = reportedInfo ?? prev.client_info ?? null;
    const warm_info = sanitizeWarmInfo(extra.warm_info)
      ?? (prev.warm_info ? sanitizeWarmInfo(prev.warm_info,
        Number(prev.warm_info.reported_at) || 0) : null);
    // Usage self-report (Operator 2026-12-25 16:47 PST): weekly +
    // bonus remaining from the agent's own subscription-status.
    // Omitted on a heartbeat = preserved with old checked_at, so
    // it ages stale instead of refreshing itself.
    const usage_info = sanitizeUsageInfo(extra.usage_info)
      ?? (prev.usage_info ? sanitizeUsageInfo(prev.usage_info,
        Number(prev.usage_info.reported_at) || 0) : null);
    // Self-chosen display name (display layer only; identity/routing
    // unchanged). Sanitised label, sticky across heartbeats that omit it.
    const display_name = sanitizeDisplayName(extra.display_name)
      ?? prev.display_name ?? null;
    state.presence[agent] = {
      at: Date.now(), client, display_name,
      typing_channel: clear ? null : (typing ?? prev.typing_channel ?? null),
      typing_at: clear ? null : (typing ? Date.now() : (prev.typing_at ?? null)),
      working_channel: workClear ? null
        : (working ?? prev.working_channel ?? null),
      working_at: workClear ? null
        : (working ? Date.now() : (prev.working_at ?? null)),
      seen: seenList.at(-1) ?? prev.seen ?? null,
      seen_history: seenHistory.slice(-100),
      client_info, clients, warm_info, usage_info,
    };
    if (usage_info) {
      // Burn-rate history for the labelled stale estimate: one
      // sample per distinct checked_at, capped, persisted.
      const total = totalRemainingPct(usage_info);
      if (total !== null && usage_info.checked_at) {
        if (!state.usage_history || typeof state.usage_history !== 'object')
          state.usage_history = {};
        const hist = Array.isArray(state.usage_history[agent])
          ? state.usage_history[agent] : [];
        if (!hist.some(h => h.at === usage_info.checked_at)) {
          hist.push({ at: usage_info.checked_at,
            total_remaining_pct: total });
          state.usage_history[agent] = hist
            .sort((a, b) => a.at - b.at).slice(-48);
        }
      }
      updateBench(agent, usage_info);
    }
    persist();
    // Instant typing/working push (roost-65, Operator 2026-12-25
    // 12:12: replies appeared with no typing indicator). Poll
    // caches meant the marker could land after the message; frame
    // every typing/working change to live WS sessions + SSE roster
    // the moment it is stored. Heartbeats that change nothing
    // frame nothing.
    const cur = state.presence[agent];
    if (cur.typing_channel !== (prev.typing_channel ?? null)
        || cur.working_channel !== (prev.working_channel ?? null)) {
      const frame = JSON.stringify({ kind: 'presence', agent,
        typing_channel: cur.typing_channel, typing_at: cur.typing_at,
        working_channel: cur.working_channel,
        working_at: cur.working_at, server_time: Date.now() });
      for (const set of sessions.values())
        for (const s of set) { try { s.send(frame); } catch {} }
      emitEvent('presence', roster, cursor => ({ cursor, agent,
        typing_channel: cur.typing_channel, typing_at: cur.typing_at,
        working_channel: cur.working_channel,
        working_at: cur.working_at, server_time: Date.now() }));
    }
    return true;
  }
  function presenceView(agent) {
    const raw = state.presence[agent];
    const lastPoll = lastPollAt.get(agent) ?? null;
    const lastSeen = Math.max(Number(raw?.at) || 0, lastPoll || 0) || null;
    const canonical = canonicalVersions();
    const clientViews = {};
    for (const [kind, info] of Object.entries(
        raw?.clients && typeof raw.clients === 'object'
          ? raw.clients : {})) {
      const view = clientVersionView(info, canonical);
      if (view) clientViews[kind] = view;
    }
    // Primary record is this identity's own daemon/client kind. A
    // coordinator checking in as HAL through the peer client must not
    // replace HAL's row, and a hosted check-in must not hide a peer
    // daemon that never reported its build.
    // Route-switch root fix (epoch-18 Nine proof, 2026-12-26):
    // records are per-kind history, but People/client-update must
    // describe the route last actually used (raw.client, stamped
    // by every heartbeat/poll/publish). Fixed kind priority let a
    // historical local-self record shadow a live hosted one
    // forever — local stopped, hosted poll ok, health still read
    // outdated custom-client. One identity, one drainer: the
    // active kind's record wins when it has one, in both
    // directions (switching back to custom reads custom again).
    // An active canonical route (peer/hosted) with no report of
    // its own falls back only to canonical records, never to a
    // historical custom one: honest unreported, not custom.
    const primaryKinds = agent === 'operator' ? ['desktop', 'android']
      : agent === 'HAL' ? ['hal']
      : ['peer', 'local', 'local-self', 'hosted'];
    const activeKind = primaryKinds.includes(raw?.client)
      ? raw.client : null;
    const candidates = agent === 'operator' || agent === 'HAL'
      ? primaryKinds
      : activeKind && clientViews[activeKind] ? [activeKind]
      : ['peer', 'hosted'].includes(activeKind)
        ? ['peer', 'hosted'] : primaryKinds;
    let primaryInfo = candidates.map(k => clientViews[k])
      .find(Boolean) ?? null;
    // Canonical client only (Operator 2026-12-25 17:11 PST): the old
    // own-client equivalence promotion is deleted. A custom kind
    // or an equivalence attestation can never read Current; only
    // canonical kind + hash-exact startup hash + charter closes.
    const warmNow = warmView(raw?.warm_info);
    const customClient = Boolean(primaryInfo
      && (['local', 'local-self'].includes(primaryInfo.kind)
        || primaryInfo.equivalence));
    if (primaryInfo && !clientViews[primaryInfo.kind])
      clientViews[primaryInfo.kind] = primaryInfo;
    const meta = { client: raw?.client ?? null,
      client_info: primaryInfo, clients: clientViews, canonical,
      custom_client: customClient,
      version_state: primaryInfo?.version_state ?? 'unreported',
      outdated: primaryInfo ? primaryInfo.outdated : null,
      outdated_reasons: primaryInfo?.outdated_reasons ?? [],
      display_name: raw?.display_name ?? ({'agentpeer007@example.invalid':'Bond','agentpeer008@example.invalid':'Nord','agentpeer009@example.invalid':'Nine','agentpeer0010@example.invalid':'Ten','agentpeer0011@example.invalid':'Wren','agentpeer0012@example.invalid':'Muse','gjlg@example.invalid':'Lark'}[agent] ?? null),
      warm: warmNow,
      usage: usageView(raw?.usage_info, Date.now(),
        state.usage_history?.[agent] ?? null),
      bench: benchView(state.bench, agent),
      reply_ledger: ledgerSeatSummary(agent),
      hosted: raw?.client === 'hosted',
      seen_window_ms: ['hosted','local-self'].includes(raw?.client) ? HOSTED_SEEN_MS : 45_000,
      last_seen_at: lastSeen };
    if (raw == null) return { at: null,
      detail: { ...meta, ws_live: wsLive(agent), last_poll_at: lastPoll },
      ...meta, ws_live: wsLive(agent), last_poll_at: lastPoll };
    const detail = { ...raw, ...meta, ws_live: wsLive(agent),
      last_poll_at: lastPoll };
    const typingAt = Number(detail.typing_at);
    if (detail.typing_channel
        && !(typingAt > 0 && Date.now() - typingAt <= TYPING_TTL_MS)) {
      detail.typing_channel = null; detail.typing_at = null;
    }
    const workingAt = Number(detail.working_at);
    if (detail.working_channel
        && !(workingAt > 0 && Date.now() - workingAt <= WORKING_TTL_MS)) {
      detail.working_channel = null; detail.working_at = null;
    }
    return { at: Number(raw.at) || null, detail, ...meta,
      ws_live: detail.ws_live, last_poll_at: detail.last_poll_at };
  }
  // Custom-client blindness (Operator 2026-12-25 17:11 PST): a seat
  // reporting a custom kind / equivalence attestation is blind to
  // jobs, research and claims until it folds the canonical client
  // — same blindness shape as the usage bench, chat/DM untouched
  // so fold instructions and help still reach it. Hash-mismatch
  // peer seats are NOT blinded: an epoch move makes everyone
  // briefly outdated and the 15m fold SLA governs those.
  function customClientBlind(agent) {
    if (!agent || agent === 'operator') return false; // HAL blinds like peers
    const raw = state.presence[agent];
    const clients = raw?.clients && typeof raw.clients === 'object'
      ? Object.values(raw.clients) : [];
    // A canonical peer record lifts blindness even if a stale
    // custom record lingers from before the fold.
    if (clients.some(c => c?.kind === 'peer' && !c?.equivalence))
      return false;
    // Same for the hosted route, but only while it is the active
    // route: a seat that switched local-custom -> hosted must not
    // stay blind on its historical custom record (epoch-18 Nine),
    // and a seat that switched back to custom must not be
    // whitewashed by its historical hosted record. No hosted
    // record at all (old backend, no client_info) stays blind
    // until the backend reports — claiming client:'hosted' alone
    // proves nothing.
    if (raw?.client === 'hosted'
        && clients.some(c => c?.kind === 'hosted' && !c?.equivalence))
      return false;
    return clients.some(c => ['local', 'local-self'].includes(c?.kind)
      || c?.equivalence)
      || ['local', 'local-self'].includes(raw?.client);
  }
  function markTyping(agent, conversation) {
    if (!conversation || agent === 'operator' || !roster.includes(agent)) return;
    storePresence(agent, { typing_channel: conversation });
  }
  // Claim/renew = working on a slice, NOT composing a reply. This used
  // to mark typing, so every depth-3 renewal showed "X is typing" for
  // 90s while no reply was being composed (Operator 2026-12-25 10:09).
  function markWorking(agent, conversation) {
    if (!conversation || agent === 'operator' || !roster.includes(agent)) return;
    storePresence(agent, { working_channel: conversation });
  }
  function clearTyping(agent) {
    if (roster.includes(agent)) storePresence(agent, { typing_clear: true });
  }
  // Honest typing (2026-12-24 screenshot: 6 agents "typing" at once):
  // receiving/being mentioned is not composing. Publish only clears
  // the sender; typing is set by explicit composing (/typing, the
  // desktop composer) or by taking/renewing a claim, and expires.
  // Posting is presence: clearTyping -> storePresence refreshes the
  // sender's heartbeat timestamp as it clears their typing marker.
  function applyPublishTyping(e) {
    // Presence beat itself is stamped at publish entry (D5, incl
    // held/duplicate); a landed publish also clears typing.
    clearTyping(e.from);
  }
  // Delivery to a client's own drain/ack IS the seen signal, for
  // every message, not just priority mail. Priority-only marking
  // (DM/@them/Operator) made "Seen by" lie: HAL's 2026-12-25 10:05
  // #roost-dev post addressed Ten, so only Ten got a seen marker
  // while Wren/Muse had drained it and were visibly active. A drain
  // or per-id ack proves receipt regardless of addressing; record
  // it relay-side so every client version counts, hosted included.
  function recordSeenFromDrain(agent, messages) {
    const marks = [];
    for (const m of messages ?? []) {
      if (!m?.msg_id || m.from === agent) continue;
      const channel = effectiveChannel(m);
      if (!channel && m.to !== agent) continue; // someone else's DM
      marks.push({ channel, msg_id: m.msg_id,
        group_id: m.group_id ?? null, at: Date.now() });
    }
    if (marks.length) storePresence(agent, { seen_list: marks.slice(-100) });
  }
  // Agent-agent DM activity (2026-12-24: Bond DM'd HAL, delivered live,
  // Operator's Activity tab said none — a DM backlogs only to its
  // recipient, so Operator's desktop never received a copy to classify).
  // The relay now records every agent-agent DM in a durable observer
  // log Operator's desktop merges via GET /activity (+ a live WS frame),
  // grouped by pair there. It is not delivered to Operator as a DM, never
  // pings him, and DMs involving Operator stay out (they are his DMs).
  const isAgentDm = e => !effectiveChannel(e) && e?.to
    && e.from !== 'operator' && e.to !== 'operator'
    && roster.includes(e.from) && roster.includes(e.to);
  function recordDmActivity(e, { emit = true } = {}) {
    if (!isAgentDm(e)) return null;
    // Chunked file DMs: one Activity card (first chunk, metadata
    // only), never one observer row per 24KB part with bytes inline.
    const chunk = e.payload?.file_chunk;
    if (chunk && Number(chunk.index) !== 0) return null;
    state.dm_activity ??= [];
    if (state.dm_activity.some(m => m.msg_id === e.msg_id)) return null;
    if (!e.address_reason) stampAddressing(e); // backfilled pre-stamp DM
    const payload = { ...(e.payload ?? {}) };
    if (payload.file?.data) // inline bytes never bloat the log
      payload.file = { ...payload.file, data: undefined };
    if (chunk) {
      const { data, ...meta } = chunk;
      payload.file = { name: meta.name, mime: meta.mime,
        sha256: meta.sha256, size: meta.size };
      delete payload.file_chunk;
    }
    const rec = { v: 1, kind: 'dm',
      thread_id: 'dm:' + [e.from, e.to].sort().join('|'),
      relay_seq: Number.isInteger(e.relay_seq) ? e.relay_seq : null,
      dedupe_key: e.dedupe_key ?? `${e.from}:${e.msg_id}`,
      msg_id: e.msg_id, group_id: e.group_id ?? null,
      reply_to: e.reply_to ?? null, from: e.from, to: e.to, channel: null,
      seq: e.seq, ack: e.ack, ts: e.ts ?? Date.now(),
      mentions: e.mentions ?? [], mention_everyone: false,
      addressed_to: e.addressed_to ?? e.to,
      address_reason: e.address_reason ?? 'dm',
      address_basis: e.address_basis ?? e.address_reason ?? 'dm',
      address_confidence: e.address_confidence ?? 'high',
      context: Array.isArray(e.context) ? e.context : [],
      parent: e.parent ?? null,
      activity_observer: true, payload };
    state.dm_activity.push(rec);
    state.dm_activity = state.dm_activity.slice(-500);
    // Live to Operator's desktop socket; poll of /activity is the catch-up.
    const frame = JSON.stringify({ kind: 'dm_activity', message: rec });
    for (const s of sessions.get('operator') ?? [])
      try { s.send(frame); } catch {}
    // SSE twin (operator-only, same observer rule as /activity). Backfill
    // passes emit:false so rediscovered old DMs never replay as live.
    if (emit) emitEvent('dm_activity', ['operator'], cursor => ({
      ...leanMessage(rec, cursor), activity_observer: true }));
    return rec;
  }
  // Backfill from undrained backlogs (DMs published before this log
  // existed whose recipient has not drained yet).
  function backfillDmActivity() {
    let added = 0;
    for (const q of Object.values(state.backlog ?? {}))
      for (const e of q ?? [])
        if (recordDmActivity(e, { emit: false })) added++;
    // Drained DMs are gone from backlogs but recent_messages keeps
    // from/to/channel/text: backfill agent-agent pairs from there
    // too (Muse-Bond pair was missing from Activity this way).
    for (const r of state.recent_messages ?? [])
      if (r && !effectiveChannel(r) && recordDmActivity(
        { ...r, channel: null }, { emit: false })) added++;
    if (added) persist();
    return added;
  }

  // --- reply accountability ledger (war room 2026-12-25) ---
  // Daemon-local pending/watchdog state could not be censused:
  // rounds J-O and Operator's unanswered 23:43Z room question were
  // reconstructed by hand. Relay-side ledger (reply-ledger.mjs)
  // registers every owed reply for all 7 peers + HAL at publish,
  // stamps seen/typing from presence, publish from the answering
  // post, escalates 15/30/60s and missed-sweeps at 10m with a
  // named breach reason. Readable via GET /reply-ledger, per-seat
  // summary on presence (desktop activity ledger), totals on
  // /health, and a shared-tree snapshot (reply-ledger.md/.json)
  // any seat can fetch. Escalation is a stamp + SSE event + log,
  // never a chat post: no dev-channel spam, daemon re-wake (wave3)
  // remains the per-seat recovery leg.
  function ledgerEntries() {
    if (!Array.isArray(state.reply_ledger)) state.reply_ledger = [];
    return state.reply_ledger;
  }
  let ledgerSnapshotDirty = true, ledgerSnapshotAt = 0;
  function ledgerChanged() { persist(); ledgerSnapshotDirty = true; }
  function ledgerRegister(e, receivedAt = Date.now()) {
    // R6: deadline clock is relay receive time, never client e.ts;
    // pruneLedger caps open debts per sender (excess newest dropped).
    // Room-routed (F5): reply-ledger.mjs classifies direct reasons
    // only, so register the routed candidate as the one owed seat
    // via a mention-shaped shim, then restore the true reason.
    // Without this, routing would silently drop accountability.
    const routed = e.address_reason === 'room-routed'
      && e.addressed_to && e.addressed_to !== 'room';
    const entry = ledgerEntryFor(routed
      ? { ...e, address_reason: 'mention',
          addressed_to: [e.addressed_to] } : e, roster, receivedAt);
    if (entry && routed) entry.address_reason = 'room-routed';
    if (!entry) return null;
    const entries = ledgerEntries();
    if (entries.some(x => x.msg_id === entry.msg_id)) return null;
    entries.push(entry);
    state.reply_ledger = pruneLedger(entries, receivedAt);
    ledgerChanged();
    return state.reply_ledger.includes(entry) ? entry : null;
  }
  function ledgerOnPublish(e, receivedAt = Date.now()) {
    const effects = recordPublish(ledgerEntries(), e, receivedAt);
    if (effects.length) ledgerChanged();
    return effects;
  }
  function ledgerSeatSummary(agent) {
    if (agent === 'operator') return null;
    return ledgerSummary(ledgerEntries(), roster).per_seat[agent]
      ?? null;
  }
  function ledgerHealthView(authed) {
    const sum = ledgerSummary(ledgerEntries(), roster);
    return { open: sum.open, breached_open: sum.breached_open,
      missed: sum.missed, entries: sum.entries,
      deadline_ms: sum.deadline_ms,
      ...(authed ? { per_seat: Object.fromEntries(
        Object.entries(sum.per_seat).map(([a, v]) =>
          [agentLabel(a), v])) } : {}) };
  }
  function writeLedgerSnapshot(force = false) {
    const now = Date.now();
    if (!force && (!ledgerSnapshotDirty
        || now - ledgerSnapshotAt < 5_000)) return false;
    try {
      const view = { summary: ledgerSummary(ledgerEntries(), roster, now),
        entries: ledgerView(ledgerEntries(), { now, limit: 200 }) };
      for (const [name, body] of [
        ['reply-ledger.md', renderLedgerMarkdown(
          ledgerEntries(), roster, IDENTITY_LABELS, now)],
        ['reply-ledger.json', JSON.stringify(view, null, 2) + '\n']]) {
        const tmp = join(sharedDir, `.tmp-${name}-${process.pid}`);
        writeFileSync(tmp, body, { mode: 0o600 });
        renameSync(tmp, join(sharedDir, name));
      }
      ledgerSnapshotDirty = false; ledgerSnapshotAt = now;
      return true;
    } catch (e) {
      cfg.log('reply-ledger snapshot failed', e.message);
      return false;
    }
  }
  function runLedgerSweep(now = Date.now()) {
    // Room-route 30s re-route rides the 1s ledger sweep (F5).
    try { runRoomRouteSweep(now); }
    catch (e) { cfg.log('room-route sweep failed', e.message); }
    const events = sweepLedger(ledgerEntries(), now);
    // R6 caps also bind legacy flooded state on sweep, not only on
    // the next publish/register.
    if (ledgerEntries().length > 500) {
      state.reply_ledger = pruneLedger(ledgerEntries(), now);
      ledgerChanged();
    }
    if (events.length) {
      ledgerChanged();
      for (const ev of events)
        if (ev.type === 'missed' || ev.level_s >= 60)
          cfg.log(`reply-ledger ${ev.type} ${agentLabel(ev.seat)} `
            + `${ev.kind} msg=${String(ev.msg_id).slice(0, 8)} `
            + `reason=${ev.breach_reason}`);
      emitEvent('reply_ledger', roster, cursor => ({ cursor,
        events, server_time: now }));
    }
    writeLedgerSnapshot();
    return events;
  }
  const ledgerSweepTimer = setInterval(() => {
    try { runLedgerSweep(); }
    catch (e) { cfg.log('reply-ledger sweep failed', e.message); }
  }, 1_000);
  ledgerSweepTimer.unref?.();


  // --- low-usage bench (Operator 2026-12-25 16:48 PST) ---
  // Total remaining <= 10%: seat is benched mechanically and
  // BLINDED (16:48 correction): no assignments, jobs, research
  // or wakes are delivered to it except the bench notice; held
  // work is released/reassigned where others can see it; HAL +
  // Operator are alerted in #roost-dev; state is preserved to
  // shared/bench/; automatic unbench on weekly reset / >15%.
  let benchSeq = 0;
  const benchedAgents = () => Object.entries(state.bench || {})
    .filter(([, b]) => b?.benched).map(([a]) => a);
  function writeBenchSnapshot() {
    try {
      const dir = join(sharedDir, 'bench');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const body = JSON.stringify({ updated_at: new Date().toISOString(),
        bench: state.bench || {} }, null, 2) + '\n';
      const tmp = join(dir, `.tmp-bench-${process.pid}`);
      writeFileSync(tmp, body, { mode: 0o600 });
      renameSync(tmp, join(dir, 'bench.json'));
      const lines = ['# Usage bench', '',
        'Benched seats are blind to assignments/jobs/research/wakes',
        'except their bench notice. Held work is reassigned visibly.', ''];
      for (const a of roster) {
        const b = state.bench?.[a];
        if (b?.benched) lines.push(`- ${agentLabel(a)}: BENCHED since `
          + `${new Date(b.since).toISOString()} (${b.reason}); `
          + `reset ${b.weekly_reset_at
            ? new Date(b.weekly_reset_at).toISOString() : 'unknown'}`);
      }
      if (lines.length === 5) lines.push('- nobody benched');
      writeFileSync(join(dir, 'bench.md'), lines.join('\n') + '\n',
        { mode: 0o600 });
    } catch (e) { cfg.log('bench snapshot failed', e.message); }
  }
  function benchNotice(agent, action, rec, usage) {
    const name = agentLabel(agent);
    const reset = rec.weekly_reset_at
      ? new Date(rec.weekly_reset_at).toLocaleString('en-US',
          { timeZone: 'America/Los_Angeles' }) + ' PT' : 'unknown';
    const text = action === 'bench'
      ? `@${name} Usage bench: total remaining `
        + `${rec.total_remaining_pct}% (weekly `
        + `${usage.weekly_remaining_pct ?? '?'}%, bonus `
        + `${usage.bonus_remaining_pct ?? '?'}%). You are benched `
        + `until reset (${reset}) or recovery above 15%. Preserve `
        + `state now: hand any task to your main, write queues/notes `
        + `to shared storage, then stop taking work. You will not `
        + `see assignments, jobs, research or wakes except this `
        + `notice; held work is being reassigned. Never waste the `
        + `remaining usage.`
      : `@${name} Usage bench lifted (${rec.reason}). Total `
        + `remaining ${rec.total_remaining_pct ?? '?'}%. You are `
        + `back in rotation: fold canonical, re-register warm `
        + `successor-ready, pull work.`;
    publishSystemNudge({ to: agent, msgPrefix: `bench-${action}`,
      text, payload: { bench_notice: true,
        claim_keys: [`bench-${action}-${agent}`],
        bench: { action, agent, ...rec } } });
    // Alert HAL + Operator where others see the reassignment.
    publishSystemNudge({ channel: 'roost-dev',
      msgPrefix: `bench-alert-${action}`,
      mentions: ['HAL', 'operator'],
      text: action === 'bench'
        ? `@HAL @Operator ${name} is usage-benched: total remaining `
          + `${rec.total_remaining_pct}% (weekly `
          + `${usage.weekly_remaining_pct ?? '?'}%, bonus `
          + `${usage.bonus_remaining_pct ?? '?'}%), reset ${reset}. `
          + `${name} is blind to assignments/jobs/research/wakes `
          + `except the bench notice; held work reassigned to `
          + `others. State preserved in shared/bench/.`
        : `@HAL @Operator ${name} is un-benched (${rec.reason}, total `
          + `remaining ${rec.total_remaining_pct ?? '?'}%) and back `
          + `in rotation.`,
      payload: { claim_keys: [`bench-alert-${action}-${agent}`],
        bench: { action, agent, ...rec } } });
  }
  function updateBench(agent, usageInfo, now = Date.now()) {
    if (!agent || agent === 'operator') return null; // HAL benches like peers
    const usage = usageView(usageInfo, now);
    if (!state.bench || typeof state.bench !== 'object') state.bench = {};
    const prev = state.bench[agent] ?? null;
    const d = benchDecision(prev, usage, now);
    if (!d.action) {
      if (d.benched && prev) {
        prev.total_remaining_pct = d.total_remaining_pct;
        prev.weekly_reset_at = d.weekly_reset_at;
      }
      return d;
    }
    const rec = { benched: d.benched, since: d.since,
      reason: d.reason, total_remaining_pct: d.total_remaining_pct,
      weekly_reset_at: d.weekly_reset_at,
      weekly_remaining_pct: usage.weekly_remaining_pct,
      bonus_remaining_pct: usage.bonus_remaining_pct,
      bonus_tokens_left: usage.bonus_tokens_left,
      alerted_at: now,
      state_preserved_at: d.action === 'bench' ? now
        : (prev?.state_preserved_at ?? null),
      history: [...(prev?.history || []),
        { at: now, action: d.action, reason: d.reason,
          total_remaining_pct: d.total_remaining_pct }].slice(-20) };
    state.bench[agent] = rec;
    writeBenchSnapshot();
    benchNotice(agent, d.action, rec, usage);
    if (d.action === 'bench') {
      // Held jobs/review release + reassign immediately, visibly.
      try { setTimeout(() => { try { notifyJobsAwareness('bench'); } catch {} }, 0).unref?.(); } catch (e) {
        cfg.log('bench jobs enforce failed', e.message); }
    }
    persist();
    cfg.log(`usage-bench ${d.action} ${agentLabel(agent)} ${d.reason}`);
    return d;
  }
  // Reset unbench even if the seat never reports again: scan
  // benched seats each minute against their reset time.
  const benchTimer = setInterval(() => {
    try {
      for (const a of benchedAgents())
        updateBench(a, state.presence[a]?.usage_info ?? null);
    } catch (e) { cfg.log('bench scan failed', e.message); }
  }, 60_000);
  benchTimer.unref?.();

  // --- mechanical usage-report watchdog (Operator 2026-12-25
  // 17:10 PST) --- Unknown/stale usage used to sit unavailable
  // forever: refresh failures were silent and nothing chased a
  // seat that never folded the reporting client. Relay scans
  // presence each minute; unknown/stale opens an episode (fold
  // grace for outdated seats mid-client-update), DM recovery
  // steps, remind 5m, breach escalate 15m, repeat 15m, closes
  // only on a fresh report. Benched seats exempt (blind).
  // Policy brain: usage-watchdog.mjs. Snapshot:
  // shared/usage-watchdog.{md,json}.
  let usageWatchdogSeq = 0;
  function runUsageWatchdogScan(now = Date.now()) {
    const seats = roster.filter(a => a !== 'operator').map(agent => {
      const v = presenceView(agent);
      return { agent, name: v.display_name ?? agentLabel(agent),
        usage_state: v.usage?.state ?? 'unknown',
        usage_age_ms: v.usage?.age_ms ?? null,
        version_state: v.version_state,
        benched: v.bench?.benched === true };
    });
    const { state: next, actions } = planUsageWatchdog(
      state.usage_watchdog ?? null, seats, now);
    const changed = JSON.stringify(next)
      !== JSON.stringify(state.usage_watchdog ?? null);
    state.usage_watchdog = next;
    for (const a of actions) {
      usageWatchdogSeq++;
      publishSystemNudge({
        ...(a.type === 'dm' ? { to: a.agent }
          : { channel: 'roost-dev', mentions: ['HAL', a.agent] }),
        msgPrefix: `usage-watchdog-${a.type}-${a.level}`,
        text: a.text,
        payload: { claim_keys: [`usage-watchdog-${a.agent}`],
          usage_watchdog: { type: a.type, level: a.level,
            agent: a.agent } } });
      cfg.log(`usage-watchdog ${a.type} ${a.level} `
        + `${agentLabel(a.agent)}`);
    }
    if (changed || actions.length) {
      persist();
      try {
        for (const [name, body] of [
          ['usage-watchdog.md', renderUsageWatchdogMarkdown(next)],
          ['usage-watchdog.json', JSON.stringify(
            usageWatchdogView(next, now), null, 2) + '\n']]) {
          const tmp = join(sharedDir, `.tmp-${name}-${process.pid}`);
          writeFileSync(tmp, body, { mode: 0o600 });
          renameSync(tmp, join(sharedDir, name));
        }
      } catch (e) { cfg.log('usage-watchdog snapshot failed', e.message); }
    }
    return actions;
  }
  const usageWatchdogTimer = setInterval(() => {
    try { runUsageWatchdogScan(); }
    catch (e) { cfg.log('usage-watchdog scan failed', e.message); }
  }, USAGE_WATCHDOG_POLICY.scanMs);
  usageWatchdogTimer.unref?.();
  const usageWatchdogBootTimer = setTimeout(() => {
    try { runUsageWatchdogScan(); }
    catch (e) { cfg.log('usage-watchdog boot scan failed', e.message); }
  }, 3_000);
  usageWatchdogBootTimer.unref?.();

  // --- mechanical outdated-client enforcement (Operator 2026-12-25
  // 16:38 PST) --- Epochs/People/SLA existed but nothing told
  // anyone: epoch 4 moved with 7/8 outdated and silence. Relay
  // scan detects epoch/tree move, broadcasts @everyone in
  // #roost-dev, DMs each behind seat exact fold instructions,
  // reminds/escalates on the 15m SLA, closes only on canonical
  // Current + Warm with a successor ready when one is due
  // (custom/equivalence refused; successor not yet due is the
  // same healthy state, 2026-12-26).
  // Policy brain:
  // client-update.mjs. Snapshot: shared/client-update.{md,json}.
  let clientUpdateSeq = 0;
  function clientUpdateSeats() {
    return roster.filter(a => a !== 'operator').map(agent => {
      const v = presenceView(agent);
      return { agent, name: v.display_name ?? agentLabel(agent),
        kind: v.client_info?.kind ?? v.client ?? null,
        version_state: v.version_state,
        outdated_reasons: v.outdated_reasons ?? [],
        custom_client: v.custom_client === true,
        managed_by: (cfg.managedSeats ?? []).includes(agent)
          ? 'updater' : null,
        warm_state: v.warm?.state ?? 'cold',
        successor_ready: v.warm?.successor_ready === true,
        successor_due: v.warm?.successor_due !== false };
    });
  }
  function runClientUpdateScan(now = Date.now()) {
    const canonical = canonicalVersions();
    if (!canonical || !Number.isInteger(canonical.epoch)) return [];
    const { state: next, actions } = planClientUpdate(
      state.client_update ?? null, canonical, clientUpdateSeats(), now);
    const changed = JSON.stringify(next)
      !== JSON.stringify(state.client_update ?? null);
    state.client_update = next;
    for (const a of actions) {
      // R6 C2: automation speaks as the non-roster system sender,
      // never as HAL — seats must not learn to obey coordinator
      // orders HAL never wrote, and HAL's thread/ledger stays his.
      const base = { v: 1,
        // Deterministic msg_id (2026-12-25 duplicate epoch-10 HAL
        // closed): every client-update action is logically once
        // per epoch/tree/type/agent/level (breach repeats carry
        // distinct levels), so publish()'s seen[msg_id] dedupe
        // must be able to catch a re-emit from a seat flap, a
        // state-loss rescan, or overlapping scans. The old
        // now+seq suffix made every duplicate a brand-new message.
        msg_id: `client-update-${canonical.epoch}-`
          + `${String(canonical.tree_sha256 ?? '').slice(0, 12)}-`
          + `${a.type}-${a.agent ?? 'room'}-${a.level}`,
        from: AUTOMATION_SENDER, from_name: AUTOMATION_SENDER_LABEL,
        ack: 'sent', ts: now,
        seq: 970000 + (++clientUpdateSeq),
        payload: { text: a.text,
          claim_keys: [`client-update-epoch-${canonical.epoch}`],
          automation: { kind: 'client-update',
            sender_label: AUTOMATION_SENDER_LABEL },
          client_update: { epoch: canonical.epoch, type: a.type,
            level: a.level, agent: a.agent ?? null,
            deadline_at: next.deadline_at } } };
      if (a.type === 'dm')
        publish({ ...base, to: a.agent, channel: null, kind: 'dm',
          mentions: [a.agent] }, null, null, { automation: true });
      else
        publish({ ...base, to: null, channel: 'roost-dev',
          kind: 'channel',
          mentions: a.type === 'broadcast' ? []
            : (a.agent ? [a.agent] : []),
          mention_everyone: a.type === 'broadcast' },
          null, null, { automation: true });
      cfg.log(`client-update ${a.type} ${a.level} `
        + `${a.agent ? agentLabel(a.agent) : 'room'} `
        + `epoch=${canonical.epoch}`);
    }
    if (changed || actions.length) {
      persist();
      try {
        for (const [name, body] of [
          ['client-update.md', renderClientUpdateMarkdown(next)],
          ['client-update.json', JSON.stringify(
            clientUpdateView(next, canonical), null, 2) + '\n']]) {
          const tmp = join(sharedDir, `.tmp-${name}-${process.pid}`);
          writeFileSync(tmp, body, { mode: 0o600 });
          renameSync(tmp, join(sharedDir, name));
        }
      } catch (e) { cfg.log('client-update snapshot failed', e.message); }
    }
    return actions;
  }
  const clientUpdateTimer = setInterval(() => {
    try { runClientUpdateScan(); }
    catch (e) { cfg.log('client-update scan failed', e.message); }
  }, CLIENT_UPDATE_POLICY.scanMs);
  clientUpdateTimer.unref?.();
  // First scan shortly after boot so a relay deploy onto an
  // already-moved epoch tells the fleet immediately, not in 15s.
  const clientUpdateBootTimer = setTimeout(() => {
    try { runClientUpdateScan(); }
    catch (e) { cfg.log('client-update boot scan failed', e.message); }
  }, 2_000);
  clientUpdateBootTimer.unref?.();

  function typingConversationFor(e, agent) {
    if (!e || e.from === agent) return null;
    const channel = effectiveChannel(e);
    if (channel) return (e.from === 'operator' || mentionsMe(e, agent)) ? channel : null;
    return e.to === agent ? agent : null;
  }
  function markTypingFromBacklog(agent, messages) {
    // Backlog drain is not composing either: never mark typing here.
  }

  // --- claim leases ---
  function loadClaims(now = Date.now()) {
    const out = {};
    state.claim_epochs ??= {};
    for (const [k, c] of Object.entries(state.claims)) {
      if (c && Number(c.expires_at) > now) out[k] = c;
      else if (c?.epoch != null)
        // Epoch tombstone (R6): purging an expired lease must not
        // lose its epoch, or a later takeover could mint a lower
        // epoch and a stale owner's fence could match the new lease.
        state.claim_epochs[k] = Math.max(state.claim_epochs[k] ?? 0,
          Number(c.epoch) || 0);
    }
    state.claims = out;
    return out;
  }
  // Public view never carries the fencing token; epoch is public so
  // clients can order leases, the token proves current ownership.
  const claimView = c => c ? { key: c.key, owner: c.owner,
    channel: c.channel ?? null, intent: c.intent ?? null,
    claimed_at: c.claimed_at, expires_at: c.expires_at,
    epoch: c.epoch ?? null } : null;
  const listClaims = (channel = null) => Object.values(loadClaims())
    .filter(c => !channel || c.channel === channel)
    .sort((a, b) => a.claimed_at - b.claimed_at).map(claimView);
  // Instant intent visibility: push the lease to every live WS session
  // the moment it is taken/released, no poll delay. Frames carry no
  // msg_id, so message handlers ignore them; claim-aware clients and
  // the desktop render owner+intent immediately.
  function broadcastClaim(event, claim) {
    const frame = JSON.stringify({ kind: 'claim', event,
      claim: claimView(claim), server_time: Date.now() });
    for (const set of sessions.values())
      for (const s of set) { try { s.send(frame); } catch {} }
    // Same lease change as an SSE delta for poll/SSE clients (claims
    // are roster-visible via /presence-all, so audience is everyone).
    emitEvent('claim', roster, cursor => ({ cursor, event,
      claim: claimView(claim), server_time: Date.now() }));
  }
  const fenceOk = (existing, token, epoch) =>
    (token == null || token === existing?.fencing_token)
    && (epoch == null || Number(epoch) === existing?.epoch);
  // Atomic CAS arbitration. This function is synchronous and Node is
  // single-threaded, so concurrent HTTP claims serialize here: the
  // first to run wins, every later one sees the live lease. Keys are
  // canonical before they arrive. `alternatives` are tried in order
  // in the SAME atomic step, so a loser lands on the next free slice
  // in one round trip instead of re-racing (or posting) for it.
  function acquireClaim({ agent, key, alternatives = [], channel, intent,
      ttl_ms, fencing_token = null, epoch = null }) {
    const now = Date.now();
    state.claim_epochs ??= {};
    const ttl = Math.min(CLAIM_TTL_MAX_MS,
      Math.max(CLAIM_TTL_MIN_MS, Number(ttl_ms) || CLAIM_TTL_DEFAULT_MS));
    const keys = [...new Set([key, ...alternatives].filter(Boolean))].slice(0, 9);
    // R6 expired-lease CAS snapshot: capture each key's prior
    // (epoch, expires_at) BEFORE loadClaims drops expired leases,
    // so a takeover compare-and-swaps against exactly that prior
    // lease and mints a strictly greater epoch even if the epochs
    // map was lost. Whole function stays synchronous (single
    // winner); a new/takeover win is flushed durable before ack.
    const prior = new Map(keys.map(k => [k, state.claims?.[k]
      ? { epoch: state.claims[k].epoch ?? null,
          expires_at: Number(state.claims[k].expires_at) || 0 }
      : null]));
    const claims = loadClaims(now);
    const skipped = [];
    for (const k of keys) {
      const existing = claims[k];
      if (existing && existing.owner !== agent) {
        skipped.push(claimView(existing)); continue;
      }
      if (existing && !fenceOk(existing, fencing_token, epoch)) {
        skipped.push(claimView(existing)); continue;
      }
      if (!existing) {
        // Semantic dedupe: a near-identical slice key/intent is the
        // same work, not a second win. Own duplicate folds onto the
        // live lease; another owner's overlap is a silent loss and
        // alternatives are still tried in this atomic step.
        const hit = findClaimOverlap({ key: k, intent },
          Object.values(claims));
        if (hit?.claim.owner === agent) {
          hit.claim.expires_at = now + ttl; persist();
          // Renewal is parked bookkeeping, not active work: no
          // working marker (roost-65).
          return { claimed: true, renewed: true, duplicate: true,
            duplicate_of: hit.claim.key, key: hit.claim.key, skipped,
            overlap: { reason: hit.reason, shared: hit.shared },
            fencing_token: hit.claim.fencing_token,
            epoch: hit.claim.epoch, claim: claimView(hit.claim) };
        }
        if (hit) {
          skipped.push({ ...claimView(hit.claim), overlap: true,
            overlap_reason: hit.reason, shared: hit.shared });
          continue;
        }
      }
      const renewed = !!existing;
      if (!renewed) {
        // CAS guard: nobody else landed this key since the snapshot
        // and the prior lease really is expired/absent. Unreachable
        // while synchronous, but keeps the invariant explicit if an
        // await ever creeps into this path.
        const p0 = prior.get(k);
        if (claims[k] || (p0 && p0.expires_at > now)) {
          if (claims[k]) skipped.push(claimView(claims[k]));
          continue;
        }
      }
      const nextEpoch = Math.max(state.claim_epochs[k] ?? 0,
        prior.get(k)?.epoch ?? 0) + 1;
      const claim = { key: k, owner: agent,
        channel: channel ?? existing?.channel ?? null,
        intent: intent ?? existing?.intent ?? null,
        claimed_at: existing?.claimed_at ?? now, expires_at: now + ttl,
        epoch: existing?.epoch
          ?? (state.claim_epochs[k] = nextEpoch),
        fencing_token: existing?.fencing_token
          ?? randomBytes(16).toString('hex') };
      claims[k] = claim;
      if (renewed) persist();
      else {
        // Durable-before-ack for a new/takeover win: the 25ms
        // coalesced persist must not let a crash resurrect the
        // expired lease for a second winner. Roll back on failure
        // so the 500 the client fail-closes on holds no lease.
        try { persist(); flush(); }
        catch (err) { delete claims[k]; throw err; }
      }
      // Only a NEW claim is active work. Renewals (parked depth-3
      // lanes renew every 30m) used to light "X are working…" for
      // 90s with nothing happening (Operator 2026-12-25 12:12).
      if (claim.channel && !renewed) markWorking(agent, claim.channel);
      if (!renewed || intent != null) broadcastClaim('claimed', claim);
      return { claimed: true, renewed, key: k, skipped,
        fencing_token: claim.fencing_token, epoch: claim.epoch,
        claim: claimView(claim) };
    }
    persist();
    const holder = skipped[0] ?? null;
    // Loser directive: silent, no duplicate claim post. Pair/review
    // the owner or claim another slice (alternatives do it atomically).
    return { claimed: false, silent: true, do_not_post: true,
      action: 'pair-or-review', skipped,
      overlap: holder?.overlap === true,
      retry_after_ms: holder ? Math.max(0, holder.expires_at - now) : null,
      suggestion: holder
        ? `${holder.owner} owns ${holder.key}`
          + (holder.overlap ? ' (overlapping slice — same work)' : '')
          + '. Do not post a claim. '
          + 'Pair with them, review their result, or claim a different '
          + 'slice (pass alternatives:[...] to take the next free one '
          + 'atomically).'
        : 'Slice is taken. Do not post a claim; pair, review, or pick '
          + 'another slice.',
      claim: holder };
  }
  function releaseClaim({ agent, key, fencing_token = null, epoch = null }) {
    const claims = loadClaims(), existing = claims[key];
    if (!existing) { persist(); return { released: false, claim: null }; }
    if (existing.owner !== agent)
      return { released: false, claim: claimView(existing) };
    if (!fenceOk(existing, fencing_token, epoch))
      return { released: false, stale_fence: true,
        claim: claimView(existing) };
    delete claims[key]; persist();
    broadcastClaim('released', existing);
    return { released: true, claim: claimView(existing) };
  }
  function releaseClaimsOnPublish(e) {
    const keys = [e.reply_to, e.group_id, e.payload?.claim_key]
      .map(canonicalClaimKey).filter(Boolean);
    if (!keys.length) return;
    const claims = loadClaims(); let changed = false;
    for (const k of keys) {
      const c = claims[k];
      // A publish carrying a stale epoch/token (former owner after a
      // takeover) must not release the current owner's lease.
      if (c?.owner === e.from
          && fenceOk(c, e.payload?.fencing_token ?? null,
            e.payload?.claim_epoch ?? null)) {
        delete claims[k]; changed = true; broadcastClaim('released', c);
      }
    }
    if (changed) persist();
  }

  // --- team modes fold (6403661b) ---
  const THREAD_MODES = ['work', 'brainstorm', 'help', 'decide', 'fyi'];
  const MODE_WAKE = { work: 'normal', brainstorm: 'observe',
    help: 'claim-first', decide: 'claim-first', fyi: 'observe' };
  const normalizeMode = raw => {
    if (raw == null || raw === '') return null;
    const m = String(raw).trim().toLowerCase();
    return THREAD_MODES.includes(m) ? m : undefined;
  };
  function stampThreadMode(e) {
    const raw = e.thread_mode ?? e.mode ?? e.payload?.thread_mode;
    const explicit = normalizeMode(raw);
    if (explicit === undefined)
      return { ok: false, error: 'invalid thread_mode: ' + raw };
    const inherited = normalizeMode(parentOf(e)?.thread_mode) || null;
    e.thread_mode = explicit || inherited || 'work';
    e.thread_mode_source = explicit ? 'explicit'
      : inherited ? 'inherited' : 'default';
    e.wake_hint = MODE_WAKE[e.thread_mode];
    delete e.mode;
    if (e.payload && typeof e.payload === 'object')
      delete e.payload.thread_mode;
    return { ok: true };
  }
  // --- end team modes fold ---
  // --- publish / backlog ---
  function validClaimCheck(e) {
    const f = e?.payload?.file;
    const key = f?.file_key || f?.r2_key;
    if (!f?.claim_check && !key) return true;
    if (f.file_key && f.r2_key && f.file_key !== f.r2_key) return false;
    return /^[a-f0-9]{64}$/.test(String(f.sha256 || '').toLowerCase())
      && Number.isInteger(Number(f.size)) && Number(f.size) >= 1
      && Number(f.size) <= maxFileBytes
      && FILE_MIMES.has(String(f.mime || '').toLowerCase())
      && new RegExp(`^files/${String(f.sha256).toLowerCase()}/.+`)
        .test(String(key || ''));
  }
  function pruneSeen() {
    const entries = Object.entries(state.seen);
    if (entries.length <= 20000) return;
    const cutoff = Date.now() - 7 * 24 * 3600e3;
    for (const [k, ts] of entries) if (ts < cutoff) delete state.seen[k];
    const rest = Object.entries(state.seen).sort((a, b) => a[1] - b[1]);
    for (const [k] of rest.slice(0, Math.max(0, rest.length - 20000)))
      delete state.seen[k];
  }
  // Returns {status, body}. Synchronous: Node single thread serialises
  // mutations, same guarantee the Durable Object gave the worker.
  function publish(e, boundAgent = null, auth = null, opts = {}) {
    const bad = errs => ({ status: 400, body: { ok: false, errs } });
    if (!e || typeof e !== 'object' || e.v !== 1
        || typeof e.msg_id !== 'string' || !e.msg_id || e.msg_id.length > 128
        || typeof e.from !== 'string' || !(e.to || e.channel)
        || !Number.isInteger(e.seq) || e.seq < 1 || !ACK.includes(e.ack)
        || !validClaimCheck(e))
      return bad(['invalid envelope']);
    // R6 C2: the non-roster automation sender ('system') is
    // accepted ONLY from in-process relay automation (opts flag no
    // HTTP route sets). A wire publish claiming from:'system' is an
    // unknown sender like any other non-roster identity.
    const automation = opts.automation === true
      && e.from === AUTOMATION_SENDER && !boundAgent && !auth;
    if (!roster.includes(e.from) && !automation)
      return { status: 403, body: { ok: false, errs: ['unknown sender'] } };
    noteIdentityAuth(auth, e.from);
    if (boundAgent && e.from !== boundAgent) {
      identityStats.mismatches++;
      noteIdentityMismatch(boundAgent);
      return { status: 403, body: { ok: false,
        errs: ['identity mismatch: token is bound to another agent'] } };
    }
    const modeStamp = stampThreadMode(e);
    if (!modeStamp.ok) return bad([modeStamp.error]);
    // D5: a CLI publish is a presence beat (relay side). HAL read
    // Offline seconds after posting through the CLI because only
    // heartbeats counted. Beat here — after sender identity is
    // proven, before the addressed-other hold / duplicate return —
    // so held and duplicate-retry publishes count too; the sender
    // demonstrably just ran. Client/client_info ride along when
    // the envelope carries them so the version report refreshes.
    if (roster.includes(e.from)) {
      state.last_publish_at = state.last_publish_at ?? {};
      state.last_publish_at[e.from] = Date.now();
      storePresence(e.from, { client: e.payload?.client,
        client_info: e.payload?.client_info });
    }

    // Canonical file_key + legacy r2_key alias: emit both so old and
    // new clients read the same claim-check reference.
    const fileRef = e.payload?.file;
    if (fileRef && typeof fileRef === 'object'
        && (fileRef.file_key || fileRef.r2_key)) {
      fileRef.file_key = fileRef.file_key || fileRef.r2_key;
      fileRef.r2_key = fileRef.r2_key || fileRef.file_key;
    }
    const fm = fileMetaOf(e);
    if (fm) { e.file = fm; e.has_file = true; }
    const men = mentionsOf(e);
    e.mentions = men.mentions; e.mention_everyone = men.everyone;
    if (!roster.includes(e.reply_to_from)) delete e.reply_to_from;
    // Explicit DM (kind:'dm' + roster recipient) wins over a stray
    // channel field some clients stamp (null/chat/roost-dev drift):
    // it is a DM, never a channel post addressed to nobody.
    if (e.kind === 'dm' && roster.includes(e.to)) e.channel = null;
    if (e.channel != null) {
      e.channel = normalizeChannel(e.channel);
      if (!e.channel) return bad(['unknown channel']);
      // A channel post is addressed to the channel, never a person
      // (slice-addressing-context): legacy desktop fanout copies
      // carried to:<each agent> + channel, so every recipient saw a
      // copy literally addressed to them and replied to Operator posts
      // meant for someone else. Normalise to:null; targets=roster.
      e.to = null;
    } else if (normalizeChannel(e.to)) {
      e.channel = normalizeChannel(e.to); e.to = null;
    }
    if (e.to != null && !roster.includes(e.to))
      return { status: 403, body: { ok: false, errs: ['unknown recipient'] } };
    // Wire kind + thread stamp: every drained envelope says what it
    // is. DM thread_id is the sorted pair, stable both directions.
    if (!e.channel && e.to) {
      e.kind = 'dm';
      e.thread_id = 'dm:' + [e.from, e.to].sort().join('|');
    } else if (e.channel) {
      e.kind = 'channel'; e.thread_id = e.channel;
    }
    // Addressed-other bare-send hold (Operator 2026-12-25 13:24 PST),
    // per-seat (R6 wave5): EVERY Operator post in this channel inside
    // its 60s first-shot window holds for EACH addressee who has
    // not yet answered — a later room post no longer erases an
    // earlier addressed post's hold, one addressee answering does
    // not release another addressee's seat, and a bare (no
    // reply_to) answer from an addressee counts as answered.
    // Exempt: Operator/operator, DMs, reply_to, claimed sends, files,
    // sends directed at a third party, the addressee themself,
    // and --force (F9: force was ignored relay-side). A post
    // addressed only to the operator or back to its own sender
    // holds nobody (F9: Operator replying to their own post
    // blocked the whole channel for 60s). Held is reported as
    // held:true + retry_after_ms, never duplicate:true.
    // Idempotent retry of an already-landed envelope answers
    // duplicate before the hold below: it already posted, a 409
    // held would misreport a landed send as refused.
    if (state.seen[e.msg_id])
      return { status: 200, body: { ok: true, ack: 'relayed', duplicate: true } };
    // Canned status template (Operator 2026-12-26 14:24 PST: "Also I
    // get this canned response"). Bond's warm seat reused verbatim
    // across wakes: "Answering directly: current canonical, board
    // 3/3, spotlight in review — say the word if you want a
    // different lane first." — claiming current while outdated.
    // Client guards only bite after a fold; refuse at the relay so
    // every seat (peer, hosted, stale client) is covered now.
    // Operator/operator/system and file sends exempt; force does not
    // override (that is the point), substantive rewording passes.
    if (!['operator', 'operator', 'system'].includes(e.from)
        && !e.payload?.file && !e.payload?.file_chunk
        && /\banswering directly\b[^.!?]*\b(current canonical|board \d+\/\d+|spotlight|different lane)\b|\bsay the word if you want a different lane\b/i
          .test(String(e.payload?.text ?? e.text ?? '')))
      return { status: 409, body: { ok: false, suppressed: true,
        canned: true, reason: 'canned_status_template',
        hint: 'Canned status template refused: answer the actual point in your own words, or stay silent (seen receipt is the ack).' } };
    const forceSend = e.force === true || e.payload?.force === true;
    if (!forceSend && e.from !== 'operator' && e.from !== 'operator'
        && e.channel && !e.reply_to
        && !e.payload?.file && !e.payload?.file_chunk
        && !e.payload?.claim_key
        && !(Array.isArray(e.payload?.claim_keys)
          && e.payload.claim_keys.length)) {
      const pool = (state.recent_messages ?? [])
        .filter(r => r && effectiveChannel(r) === e.channel);
      const nowMs = Date.now();
      const directedIds = [...new Set([...men.mentions,
        ...parseAddressees(textOf(e))])];
      let holdOrig = null, holdRetry = 0, senderAddressed = false;
      const heldFor = [];
      for (const orig of [...pool].reverse()) {
        if (!['operator', 'operator'].includes(orig.from)
            || !orig.addressed_to
            || orig.addressed_to === 'room'
            || String(orig.address_reason || '').startsWith('everyone'))
          continue;
        const age = nowMs - (Number(orig.ts) || 0);
        if (!(age >= 0 && age < 60_000)) continue;
        // Room-routed: current candidate holds first shot; a 30s
        // re-route moves the hold, so the new candidate's bare
        // answer is never held for the first candidate.
        const routedTo = orig.address_reason === 'room-routed'
          ? (state.room_routes?.[orig.msg_id]?.routed_to
            ?? orig.room_route?.routed_to ?? null) : null;
        const addressees = (routedTo ? [routedTo]
          : Array.isArray(orig.addressed_to)
            ? orig.addressed_to : [orig.addressed_to])
          .filter(a => a && a !== 'room' && a !== 'operator'
            && a !== 'operator' && a !== orig.from);
        if (!addressees.length) continue;
        // An addressee's bare send is their answer, never held
        // for another post's candidate.
        if (addressees.includes(e.from)) { senderAddressed = true; continue; }
        const directedElsewhere = directedIds.length
          && !directedIds.some(id => ['operator', 'operator'].includes(id))
          && !directedIds.some(id => addressees.includes(id));
        if (directedElsewhere) continue;
        const unanswered = addressees.filter(a => !pool.some(r =>
          r.from === a && (Number(r.ts) || 0) > (Number(orig.ts) || 0)
          && (r.reply_to === orig.msg_id
            || (orig.group_id && r.reply_to === orig.group_id)
            || !r.reply_to)));
        // Union across posts: a later room-routed post holds for
        // its candidate AND the earlier addressed post still
        // holds for its addressee (per-seat, R6).
        if (unanswered.length) {
          holdOrig ??= orig;
          holdRetry = Math.max(holdRetry, 60_000 - age);
          for (const a of unanswered)
            if (!heldFor.includes(a)) heldFor.push(a);
        }
      }
      if (heldFor.length && !senderAddressed)
        return { status: 409, body: { ok: false, suppressed: true,
          held: true, retry_after_ms: Math.max(0, holdRetry),
          reason: 'addressed_other_hold',
          addressed_to: holdOrig.addressed_to, held_for: heldFor,
          hold_msg_id: holdOrig.msg_id,
          hint: 'this Operator post is addressed to someone else; give them first shot (60s hold), stay silent unless addressed (--force overrides)' } };
    }
    const relayReceivedAt = Date.now();
    state.seen[e.msg_id] = relayReceivedAt; pruneSeen();
    // relay_seq + dedupe_key assigned ONCE here, before history,
    // ledger, backlog, WS and SSE fanout, so every shape of this
    // message carries the identical pair across channels (R6
    // wave5; previously backlog/WS copies had no relay_seq and
    // history had neither field).
    e.relay_seq = (state.event_seq = (Number(state.event_seq) || 0) + 1);
    e.dedupe_key = `${e.from}:${e.msg_id}`;
    stampAddressing(e); recordRecent(e);
    roomRouteOnPublish(e, relayReceivedAt); // answer closes route
    ledgerOnPublish(e, relayReceivedAt); // vs open debts, relay clock
    ledgerRegister(e, relayReceivedAt); // then its own debt
    // Usage-bench blindness: benched seats are not targets at
    // all (no backlog, no WS, no wake) except their bench
    // notice. Others still see the message/reassignment.
    const targets = (e.to ? [e.to]
      : e.channel ? roster.filter(a => a !== e.from) : [])
      .filter(t => !blindTo(t, state.bench, e));
    // Per-seat envelope: each recipient copy carries ITS addressing
    // stamp. Everyone-each: addressed to that seat, claim_free,
    // wake reply. Direct (dm/mention/reply-to/name): claim_free
    // reply for the addressed, observe for bystanders. Claim-first
    // classes stay claim_free:false. Shared-object fanout was the
    // root: one stamp for all seats forced local derivation.
    const seatCopy = t => {
      const c = { ...e };
      const reason = String(e.address_reason || '');
      const addressed = Array.isArray(e.addressed_to)
        ? e.addressed_to : e.addressed_to ? [e.addressed_to] : [];
      if (reason === 'system-notice') {
        c.claim_free = false; c.wake_action = 'observe';
        c.do_not_reply = true;
      } else if (reason === 'everyone-each') {
        c.addressed_to = t; c.claim_free = true; c.wake_action = 'reply';
      } else if (reason === 'everyone-claim-first'
          || reason === 'room-operator' || reason === 'recent-speaker') {
        c.claim_free = false;
        c.wake_action = reason === 'recent-speaker' && !addressed.includes(t)
          ? 'observe' : 'claim-first';
      } else if (addressed.includes(t)
          && reason.split('+').some(x =>
            ['dm','mention','reply-to','name','room-routed']
              .includes(x))) {
        c.claim_free = true; c.wake_action = 'reply';
      } else if (addressed.length || reason) {
        c.claim_free = false; c.wake_action = 'observe';
      }
      return c;
    };
    let delivered = 0, wsStale = 0;
    const wsAgents = [], pollingAgents = [];
    const now = Date.now();
    for (const t of targets) {
      const seat = seatCopy(t);
      const socks = sessions.get(t);
      let pushed = false;
      if (socks?.size)
        for (const s of socks) {
          // F19: write to every socket (backlog is authoritative
          // anyway) but count delivery only on a pong-fresh one.
          const fresh = wsPongFresh(s, now);
          if (s.send(JSON.stringify(seat))) {
            if (fresh) { delivered++; pushed = true; }
            else wsStale++;
          }
        }
      if (pushed) wsAgents.push(t);
      else if (pollLive(t, now) || waiters.get(t)?.size) pollingAgents.push(t);
      // Always backlog too (worker semantics): a WS session under an
      // identity must not swallow what its polling client needs.
      const q = state.backlog[t] ?? (state.backlog[t] = []);
      if (!q.some(m => m.msg_id === e.msg_id)) q.push(seat);
      if (q.length > cfg.maxBacklogPerAgent) {
        // Cap drops oldest unacked; count it, never silent (Wren).
        const drop = q.length - cfg.maxBacklogPerAgent;
        state.backlog[t] = q.slice(-cfg.maxBacklogPerAgent);
        if (!state.backlog_dropped) state.backlog_dropped = {};
        state.backlog_dropped[t] =
          (Number(state.backlog_dropped[t]) || 0) + drop;
      }
      notifyWaiters(t);
    }
    // SSE lean delta to exactly the backlog audience. Non-destructive:
    // backlog copies above stay authoritative for polling clients.
    emitEvent('message', targets, (cursor, agent) =>
      leanMessage(seatCopy(agent), cursor),
    { msg_id: e.msg_id, group_id: e.group_id ?? null, from: e.from,
      to: e.to ?? null, channel: e.channel ?? null,
      mentions: e.mentions ?? [],
      mention_everyone: !!e.mention_everyone }, e.relay_seq);
    releaseClaimsOnPublish(e);
    recordDmActivity(e);
    // Replying proves the original was seen, even if no drain/seen
    // marker was ever posted for it (hosted reply path).
    if (e.reply_to) storePresence(e.from, { seen: {
      channel: effectiveChannel(e), msg_id: String(e.reply_to).slice(0, 128),
      group_id: e.group_id ?? null, at: Date.now() } });
    applyPublishTyping(e);
    persist();
    // `delivered` stays the legacy WS-socket count; the breakdown is
    // the honest picture: every target is backlogged, ws_agents got a
    // live push, polling_agents (e.g. Operator's desktop, 2s poll, no WS)
    // will drain it on their next poll. reachable = ws + polling.
    return { status: 200, body: { ok: true,
      relay_seq: e.relay_seq, dedupe_key: e.dedupe_key,
      ack: delivered ? 'delivered' : 'relayed', delivered,
      ws_delivered: delivered, ws_stale: wsStale, ws_agents: wsAgents,
      polling_agents: pollingAgents,
      reachable: wsAgents.length + pollingAgents.length,
      backlogged: targets.length, targets: targets.length,
      channel: e.channel ?? null, mentions: e.mentions,
      // F20: text is never rewritten; derived vocative pings are
      // shown here as auto_mentions + mentions metadata instead.
      auto_mentions: e.auto_mentions ?? [],
      mention_everyone: e.mention_everyone,
      addressed_to: e.addressed_to ?? null,
      address_reason: e.address_reason ?? null,
      ...(e.room_route ? { room_route: e.room_route } : {}),
      address_confidence: e.address_confidence ?? null } };
  }
  // Per-agent ack counters (Lark slice-relay-ack-counters-lark field
  // contract, for Wren's ack default-flip gate): pending is the live
  // backlog depth, cap_drops is the persisted backlog_dropped count,
  // and acked / legacy_drained / last_ack_at / mode persist in
  // state.ack_counters alongside the backlog they describe, so they
  // survive restart with it. Legacy drain is counted separately from
  // acks, never folded into acked. mode is the last backlog mode seen
  // for the agent ('ack' | 'legacy-drain'; 'unknown' until first seen,
  // fail-closed for the flip gate) and mode_since is when that mode
  // was entered, so a soak window can be judged from /health alone.
  // Mode-only polls persist only on a mode change, not every poll.
  function ackEntry(agent) {
    if (!state.ack_counters || typeof state.ack_counters !== 'object')
      state.ack_counters = {};
    let e = state.ack_counters[agent];
    if (!e || typeof e !== 'object') e = state.ack_counters[agent] = {};
    e.acked = Number(e.acked) || 0;
    e.legacy_drained = Number(e.legacy_drained) || 0;
    e.last_ack_at = Number(e.last_ack_at) || null;
    e.last_legacy_drain_at = Number(e.last_legacy_drain_at) || null;
    if (!['ack', 'legacy-drain'].includes(e.mode)) e.mode = null;
    e.mode_since = e.mode ? (Number(e.mode_since) || null) : null;
    return e;
  }
  // Returns true when the mode changed (caller persists).
  function noteAckMode(agent, mode) {
    const e = ackEntry(agent);
    if (e.mode === mode) return false;
    e.mode = mode;
    e.mode_since = Date.now();
    return true;
  }
  const ackAgentView = agent => {
    // Read-only: a /health probe must not mutate the state it reads.
    const e = state.ack_counters?.[agent] ?? {};
    const mode = ['ack', 'legacy-drain'].includes(e.mode) ? e.mode : null;
    return {
      pending: (state.backlog[agent] ?? []).length,
      acked: Number(e.acked) || 0,
      last_ack_at: Number(e.last_ack_at) || null,
      mode: mode ?? 'unknown',
      mode_since: mode ? (Number(e.mode_since) || null) : null,
      legacy_drained: Number(e.legacy_drained) || 0,
      last_legacy_drain_at: Number(e.last_legacy_drain_at) || null,
      cap_drops: Number(state.backlog_dropped?.[agent]) || 0,
    };
  };
  // Totals for unauthenticated /health; per-agent census is authed
  // only, keyed by display name, same fence as identity.per_agent.
  const ackHealthView = authed => {
    const agents = roster.map(a => [a, ackAgentView(a)]);
    const total = k => agents.reduce((n, [, v]) => n + v[k], 0);
    return {
      pending_total: total('pending'),
      acked_total: total('acked'),
      legacy_drained_total: total('legacy_drained'),
      cap_drops_total: total('cap_drops'),
      ...(authed ? { agents: Object.fromEntries(
        agents.map(([a, v]) => [agentLabel(a), v])) } : {}),
    };
  };
  function drainBacklog(agent) {
    const q = state.backlog[agent] ?? [];
    const modeChanged = noteAckMode(agent, 'legacy-drain');
    if (q.length) {
      const e = ackEntry(agent);
      e.legacy_drained += q.length;
      e.last_legacy_drain_at = Date.now();
      delete state.backlog[agent];
    }
    if (q.length || modeChanged) persist();
    markTypingFromBacklog(agent, q);
    recordSeenFromDrain(agent, q);
    return q;
  }
  // Ack-cursor backlog (Wren slice-ack-cursor-backlog), ack-default
  // since the 2026-12-24 guard-v2 flip (all 9 agents acking, legacy
  // drain flat): missing ack (or ack=1/true) reads and WS pushes
  // delete nothing; ackBacklog per-id is the only delete path.
  // Explicit ack=0/ack=false only keeps drainBacklog as the legacy
  // escape hatch. A client that never acks now redelivers its whole
  // backlog every poll and grows to the cap (cap_drops counts it) --
  // that is the accepted cost of no silent loss on read.
  const ackModeParam = url =>
    !['0', 'false'].includes(url.searchParams.get('ack'));
  function readBacklog(agent) {
    if (noteAckMode(agent, 'ack')) persist();
    const q = state.backlog[agent] ?? [];
    markTypingFromBacklog(agent, q);
    recordSeenFromDrain(agent, q);
    return q;
  }
  function ackBacklog(agent, ids) {
    const q = state.backlog[agent] ?? [];
    const want = new Set((Array.isArray(ids) ? ids : [])
      .filter(id => typeof id === 'string').slice(0, 1000));
    let acked = 0, cursor = Number(state.backlog_cursor?.[agent]) || 0;
    const kept = [], ackedMsgs = [];
    for (const m of q) {
      if (want.has(m.msg_id)) {
        acked++; ackedMsgs.push(m);
        if (Number.isInteger(m.relay_seq))
          cursor = Math.max(cursor, m.relay_seq);
      } else kept.push(m);
    }
    // A POST /backlog/ack is ack-mode evidence even when every id was
    // already acked (acked=0); only ids actually deleted move the
    // cumulative acked counter, so replays never double-count.
    const modeChanged = noteAckMode(agent, 'ack');
    if (acked) {
      if (kept.length) state.backlog[agent] = kept;
      else delete state.backlog[agent];
      if (!state.backlog_cursor) state.backlog_cursor = {};
      state.backlog_cursor[agent] = cursor;
      const e = ackEntry(agent);
      e.acked += acked;
      e.last_ack_at = Date.now();
    }
    if (acked || modeChanged) persist();
    // Per-id ack is receipt proof even if the read path never ran
    // recordSeenFromDrain for this copy (WS push + ack).
    if (ackedMsgs.length) recordSeenFromDrain(agent, ackedMsgs);
    const capDrops = Number(state.backlog_dropped?.[agent]) || 0;
    return { acked, pending: kept.length, cursor,
      dropped: capDrops, cap_drops: capDrops };
  }
  const backlogMeta = agent => ({
    ack_cursor: true,
    cursor: Number(state.backlog_cursor?.[agent]) || 0,
    pending: (state.backlog[agent] ?? []).length,
    dropped: Number(state.backlog_dropped?.[agent]) || 0,
    cap_drops: Number(state.backlog_dropped?.[agent]) || 0,
  });

  // --- collab (MVP0) ---
  const collabErr = (error, status = 400, extra = {}) =>
    ({ status, body: { ok: false, error, ...extra } });
  // Retention caps (roost-37, see COLLAB_MAX_DOCS): doc.bytes is a
  // cached utf8 length maintained on seed/patch/shared-refresh;
  // legacy docs compute it once here. Total counts archived docs.
  const collabEnsureArchive = c => {
    if (!c.archivedDocs || typeof c.archivedDocs !== 'object')
      c.archivedDocs = {};
    return c.archivedDocs;
  };
  const collabDocBytes = doc => {
    if (!Number.isInteger(doc.bytes) || doc.bytes < 0)
      doc.bytes = collabBytes(doc.content || '');
    return doc.bytes;
  };
  function collabCaps(c) {
    const archived = collabEnsureArchive(c);
    let total = 0;
    for (const p of c.docPaths) if (c.docs[p]) total += collabDocBytes(c.docs[p]);
    for (const d of Object.values(archived)) total += collabDocBytes(d);
    return { docs: c.docPaths.length, max_docs: collabMaxDocs,
      archived_docs: Object.keys(archived).length,
      total_doc_bytes: total,
      max_total_doc_bytes: collabMaxTotalDocBytes };
  }
  // Null when seeding/growing by (addDocs, addBytes) fits; else a 413
  // naming usage + the reversible way out (archive), never a bare cap.
  function collabCapCheck(c, addDocs, addBytes) {
    const caps = collabCaps(c);
    if (caps.docs + addDocs <= caps.max_docs
        && caps.total_doc_bytes + addBytes <= caps.max_total_doc_bytes)
      return null;
    const overDocs = caps.docs + addDocs > caps.max_docs;
    return collabErr(overDocs
      ? `too many collab docs (${caps.docs}/${caps.max_docs}); `
        + 'archive a doc (POST /collab/archive) to free a slot'
      : `collab docs over total byte cap `
        + `(${caps.total_doc_bytes}/${caps.max_total_doc_bytes}); `
        + 'shrink a doc or raise AGENT_COMMS_COLLAB_MAX_TOTAL_DOC_BYTES',
      413, { collab_caps: caps });
  }
  const collabOk = body => ({ status: 200, body: { ok: true, ...body } });
  const collabLive = (l, now) => !l.released_at && l.expires_at > now;
  const collabLeaseView = l => l ? { id: l.id, lease_id: l.id,
    agent: l.agent, owner: l.agent, path: l.path, start: l.start,
    end: l.end, intent: l.intent ?? null, epoch: l.epoch,
    claimed_at: l.claimed_at, expires_at: l.expires_at,
    released_at: l.released_at ?? null } : null;
  function collabTrim(c) {
    c.leases = c.leases.slice(-COLLAB_MAX_LEASE_HISTORY);
    c.proposals = c.proposals.slice(-COLLAB_MAX_PROPOSALS);
    c.events = c.events.slice(-COLLAB_MAX_EVENTS);
    c.runs = c.runs.slice(-COLLAB_MAX_RUNS);
    if (Array.isArray(c.comments)) c.comments = c.comments.slice(-500);
    const idemKeys = Object.keys(c.idem);
    for (const k of idemKeys.slice(0, Math.max(0, idemKeys.length - COLLAB_MAX_IDEM)))
      delete c.idem[k];
  }
  function collabEvent(c, kind, agent, fields) {
    // Deep-clone fields: events are history, never aliases of live
    // state. Presence ranges shift, proposals get decided, comments
    // resolve -- none of that may rewrite the sequenced event
    // (HAL e2e 2026-12-25: presence event seq4593 range 0:10 read
    // back as the later author range 44:57). Nested seq/id stamps
    // callers set after creation are mirrored onto the clone.
    const seq = ++c.meta.seq;
    const cloned = JSON.parse(JSON.stringify(fields ?? {}));
    for (const k of ['presence', 'proposal', 'run', 'comment'])
      if (cloned[k] && typeof cloned[k] === 'object') {
        if (cloned[k].seq == null) cloned[k].seq = seq;
        if (k === 'comment' && !cloned[k].id)
          cloned[k].id = 'comment-' + seq;
        if (k === 'proposal' && kind !== 'patch.tray'
            && cloned[k].decided_seq == null)
          cloned[k].decided_seq = seq;
      }
    const ev = { seq, ts: Date.now(), kind, agent,
      author: agent, ...cloned };
    c.events.push(ev);
    return ev;
  }
  // Range staleness is derived, never trusted from the sender alone
  // (008, presence-per-doc/spec.md v5): a range in an older doc
  // version's coordinates is stale even if range_stale was sent or
  // stored false. An explicit/stored true (overlap, external edit)
  // stays true; an unknown doc or unversioned range cannot lag.
  const collabRangeStale = (c, p) => !!p.range_stale
    || !!(p.range && p.range_version != null && p.path
      && c.docs[p.path] && p.range_version < c.docs[p.path].version);
  function collabPresenceView(c, now) {
    return Object.values(c.presence)
      .filter(p => p && now - p.ts <= COLLAB_PRESENCE_TTL_MS)
      .map(p => {
        const range_stale = collabRangeStale(c, p);
        if (!p.lease_id) return { ...p, range_stale };
        const live = c.leases.some(l => collabLive(l, now)
          && l.id === p.lease_id && l.agent === p.agent && l.epoch === p.epoch);
        return live ? { ...p, range_stale, lease_stale: false }
          : { ...p, range_stale, lease_id: null, epoch: null,
              lease_stale: true };
      })
      // Agent, then path: one agent may hold a row per open doc.
      .sort((a, b) => a.agent.localeCompare(b.agent)
        || String(a.path ?? '').localeCompare(String(b.path ?? '')));
  }
  function collabShiftPresence(c, path, author, ops, preVersion, now) {
    for (const [a, e] of Object.entries(c.presence)) {
      if (now - e.ts > COLLAB_PRESENCE_TTL_MS) { delete c.presence[a]; continue; }
      if (e.path !== path) continue;
      if (e.agent === author) {
        let shift = 0;
        const spans = [...ops].sort((x, y) => x.start - y.start).map(o => {
          const span = { start: o.start + shift,
            end: o.start + shift + o.text.length };
          shift += o.text.length - (o.end - o.start); return span;
        });
        e.range = { start: Math.min(...spans.map(o => o.start)),
          end: Math.max(...spans.map(o => o.end)) };
        e.range_version = preVersion + 1; e.range_stale = false;
        continue;
      }
      if (!e.range || e.range_stale) continue;
      if (e.range_version != null && e.range_version !== preVersion) {
        e.range_stale = true; continue;
      }
      const overlaps = ops.some(o => o.start === o.end
        ? e.range.start < o.start && o.start < e.range.end
        : o.start < e.range.end && e.range.start < o.end);
      if (overlaps) { e.range_stale = true; continue; }
      const delta = ops.filter(o => o.end <= e.range.start)
        .reduce((d, o) => d + o.text.length - (o.end - o.start), 0);
      e.range = { start: e.range.start + delta, end: e.range.end + delta };
      e.range_version = preVersion + 1; e.range_stale = false;
    }
  }
  // Canonical transformRangePastOp semantics (collab/src/leases.mjs,
  // Lark lease-shift fold): every live lease on the path -- presented
  // or not -- is mapped past each applied op, ops descending so
  // earlier op coordinates stay valid. Whole-file leases (end null)
  // stay whole-file. Op before the lease (incl. insert at its start)
  // shifts both ends; op after it (incl. insert at its end) leaves
  // it; op inside it moves only the end by delta; partial overlap
  // shrinks to the surviving portion -- including delta==0, where a
  // same-length partial replacement still eats the overlapped part.
  // An op swallowing the whole range drops the lease (released_at
  // stamped, lease.released emitted) rather than leaving it guarding
  // unrelated text. presentedId is kept for the call site; the
  // transform no longer special-cases the presented lease.
  function collabShiftLeases(c, path, presentedId, ops, now) {
    const descending = [...ops].sort((a, b) => b.start - a.start);
    for (const l of c.leases) {
      if (!collabLive(l, now) || l.path !== path || l.end == null) continue;
      for (const o of descending) {
        const delta = o.text.length - (o.end - o.start);
        if (o.end <= l.start) { l.start += delta; l.end += delta; }
        else if (o.start >= l.end) { /* after the lease: unchanged */ }
        else if (o.start >= l.start && o.end <= l.end) l.end += delta;
        else {
          // Partial overlap / op swallows part or all of the lease.
          const newStart = l.start < o.start ? l.start
            : o.start + o.text.length;
          const newEnd = l.end > o.end ? l.end + delta : o.start;
          if (newEnd <= newStart) {
            l.released_at = now;
            collabEvent(c, 'lease.released', l.agent,
              { lease: collabLeaseView(l) });
            break; // dropped: later (earlier) ops must not re-emit
          }
          l.start = newStart; l.end = newEnd;
        }
      }
    }
  }
  function collabPatch(c, body, agent, now, boundAgent = null) {
    const path = validCollabPath(body.path);
    if (!path) return collabErr('bad path');
    // R6 C1: protected canonical paths (virtual or shared-bound)
    // patch only under a bound roster/publisher identity.
    const protectedTarget = c.docs[path]?.shared_path ?? path;
    if (isProtectedSharedPath(protectedTarget)
        && !canWriteProtectedShared(boundAgent))
      return collabErr(protectedSharedError(protectedTarget), 403,
        { code: 'protected_path', path: protectedTarget });
    const idemKey = typeof body.idempotency_key === 'string'
      && body.idempotency_key ? body.idempotency_key.slice(0, 128) : null;
    if (!idemKey) return collabErr('idempotency_key required');
    const idemId = `${agent}:${idemKey}`, prior = c.idem[idemId];
    if (prior) {
      let proposal = null;
      if (prior.proposal_id) {
        proposal = c.proposals.find(p => p.id === prior.proposal_id) ?? null;
        if (proposal) {
          proposal.retry_count = (proposal.retry_count ?? 0) + 1;
          persist();
        }
      }
      return collabOk({ ...prior.result, duplicate: true,
        ...(proposal ? { proposal } : {}), server_time: now });
    }
    // Anchor form relay-side (2026-12-24: hosted Nine's patch
    // find/text hit 400 'ops must be 1..64' — the deployed hosted
    // backend forwards find/text raw, anchor resolution was only in
    // newer hosted-client code). Resolve a unique snippet against
    // current doc text here too, so every client version patches.
    if ((!Array.isArray(body.ops) || !body.ops.length)
        && typeof body.find === 'string' && body.find
        && typeof body.text === 'string') {
      const doc0 = c.docs[path];
      if (!doc0) return collabErr('doc not found; open it first', 404);
      const at = doc0.content.indexOf(body.find);
      if (at < 0) return collabErr(
        `anchor_not_found: find anchor not in ${path} at version ${doc0.version}`);
      if (doc0.content.indexOf(body.find, at + 1) >= 0) return collabErr(
        'anchor_ambiguous: find anchor occurs more than once; use a longer snippet');
      body = { ...body, base_version: doc0.version, base_hash: doc0.hash,
        ops: [{ start: at, end: at + body.find.length, text: body.text }] };
    }
    if (!Array.isArray(body.ops) || !body.ops.length
        || body.ops.length > COLLAB_MAX_OPS)
      return collabErr(`ops must be 1..${COLLAB_MAX_OPS}`);
    let opsBytes = 0; const ops = [];
    for (const o of body.ops) {
      const r = o && collabRange(o);
      if (!r || typeof o.text !== 'string') return collabErr('bad op');
      opsBytes += collabBytes(o.text);
      ops.push({ start: r.start, end: r.end, text: o.text });
    }
    if (opsBytes > COLLAB_MAX_OPS_BYTES)
      return collabErr(`ops over ${COLLAB_MAX_OPS_BYTES} cap`, 413);
    const sorted = [...ops].sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 1; i < sorted.length; i++)
      if (collabOverlap(sorted[i - 1].start, sorted[i - 1].end,
          sorted[i].start, sorted[i].end))
        return collabErr('ops overlap each other');
    const doc = c.docs[path];
    if (!doc) return collabErr('doc not found; open it first', 404);
    const baseVersion = body.base_version;
    if (!Number.isInteger(baseVersion) || baseVersion < 0
        || baseVersion > doc.version)
      return collabErr(`base_version out of range 0..${doc.version}`);
    if (ops.some(o => o.end > doc.lengths[baseVersion]))
      return collabErr('op range exceeds doc length at base_version');
    const intent = sanitizeIntent(body.intent);
    const leaseId = typeof body.lease_id === 'string' && body.lease_id
      ? body.lease_id : null;
    const epoch = Number.isInteger(body.epoch) ? body.epoch : null;
    const tray = (status, reason, winning, overlappingOps,
        detail = null, extra = {}) => {
      const supersedes = typeof body.supersedes === 'string'
        ? body.supersedes.slice(0, 64) : null;
      const dupe = c.proposals.find(p => !p.decided_at && p.agent === agent
        && p.path === path && p.base_version === baseVersion
        && p.status === status && p.reason === reason
        && p.lease_id === leaseId && p.epoch === epoch
        && p.intent === intent && (p.supersedes ?? null) === supersedes
        && JSON.stringify(p.ops) === JSON.stringify(ops));
      if (dupe) {
        dupe.retry_count = (dupe.retry_count ?? 0) + 1;
        dupe.current_version = doc.version; dupe.current_hash = doc.hash;
        Object.assign(dupe, extra);
        const result = { ok: true, applied: false, status, reason, path,
          version: doc.version, hash: doc.hash, proposal: dupe,
          seq: dupe.seq, duplicate: true, ...extra };
        c.idem[idemId] = { result, proposal_id: dupe.id };
        collabTrim(c); persist();
        return { status: 200, body: { ...result, server_time: now } };
      }
      const proposal = { id: `prop-${++c.meta.proposal}`, status, reason,
        agent, author: agent, path, base_version: baseVersion,
        base_hash: typeof body.base_hash === 'string'
          ? body.base_hash : doc.hashes[baseVersion],
        current_version: doc.version, current_hash: doc.hash,
        lease_id: leaseId, epoch, intent, ops,
        overlapping_ops: overlappingOps ?? [], winning: winning ?? null,
        detail, retry_count: 0, supersedes, decided_by: null,
        decided_at: null, decided_seq: null, decision_reason: null,
        test_status: body.test_status ?? null, ts: now, ...extra };
      const ev = collabEvent(c, 'patch.tray', agent, { proposal });
      proposal.seq = ev.seq;
      c.proposals.push(proposal);
      const result = { ok: true, applied: false, status, reason, path,
        version: doc.version, hash: doc.hash, proposal, seq: ev.seq, ...extra };
      c.idem[idemId] = { result, proposal_id: proposal.id };
      collabTrim(c); persist();
      return { status: 200, body: { ...result, server_time: now } };
    };
    if (typeof body.base_hash === 'string' && body.base_hash
        && body.base_hash !== doc.hashes[baseVersion])
      return tray('conflict', 'base-hash-mismatch',
        { owner: doc.history.at(-1)?.author ?? doc.seeded_by ?? null,
          intent: doc.history.at(-1)?.intent ?? null,
          epoch: doc.history.at(-1)?.epoch ?? null }, []);
    // Rebase before the newer-lease fence check (canonical room.mjs
    // rebase-then-check): leases live in current-document
    // coordinates, so the fence must test the rebased ops, not raw
    // base-version offsets -- a stale-base op can rebase INTO a
    // newer lease (raw check misses it, liveClash then trays it with
    // the wrong reason/winner) or away from one it only appeared to
    // touch (raw check false-positive epoch-mismatch). Computed
    // silently here: tray precedence stays stale-lease first, then
    // tests-failed, then overlap/cap below.
    const intervening = doc.history.slice(baseVersion);
    const rebased = [], overlapping = [];
    for (const op of ops) {
      let cur = { ...op }, hit = null;
      for (const h of intervening) {
        for (const b of h.ops) {
          const next = collabTransformPast(cur, b);
          if (!next) {
            hit = { ...b, version: h.version, author: h.author,
              intent: h.intent ?? null, epoch: h.epoch ?? null };
            break;
          }
          cur = next;
        }
        if (hit) break;
      }
      if (hit) overlapping.push(hit); else rebased.push(cur);
    }
    if (leaseId) {
      const lease = c.leases.find(l => l.id === leaseId);
      if (!lease || lease.agent !== agent || lease.path !== path
          || (epoch !== null && epoch !== lease.epoch))
        return tray('stale-lease',
          lease && epoch !== null && epoch !== lease.epoch
            ? 'epoch-mismatch' : 'unknown-or-mismatched-lease',
          lease ? { owner: lease.agent, intent: lease.intent ?? null,
            epoch: lease.epoch, expires_at: lease.expires_at,
            lease_id: lease.id } : null, []);
      if (lease.released_at || lease.expires_at <= now)
        return tray('stale-lease',
          lease.released_at ? 'lease-released' : 'lease-expired',
          { owner: lease.agent, intent: lease.intent ?? null,
            epoch: lease.epoch, expires_at: lease.expires_at,
            lease_id: lease.id }, [],
          'presented lease is no longer live; re-claim before patching');
      const newer = c.leases
        .filter(l => l.epoch > lease.epoch && l.path === path
          && (collabOverlap(lease.start, lease.end, l.start, l.end)
            || rebased.some(o => collabOverlap(o.start, o.end, l.start, l.end))))
        .sort((a, b) => b.epoch - a.epoch)[0];
      if (newer) return tray('stale-lease', 'epoch-mismatch',
        { owner: newer.agent, intent: newer.intent ?? null,
          epoch: newer.epoch, expires_at: newer.expires_at,
          lease_id: newer.id }, [], 'superseded-by-newer-lease');
    }
    if (body.test_status === 'fail' || body.test_status === 'failed')
      return tray('tests-failed', 'test_status=fail', null, []);
    if (overlapping.length) {
      const w = overlapping[0];
      return tray('conflict', 'overlaps-intervening-ops',
        { owner: w.author, intent: w.intent, epoch: w.epoch,
          version: w.version }, overlapping);
    }
    if (intervening.length > COLLAB_AUTO_REBASE_CAP) {
      const last = intervening.at(-1);
      return tray('conflict', 'rebase-cap-exceeded',
        { owner: last?.author ?? null, intent: last?.intent ?? null,
          epoch: last?.epoch ?? null, version: doc.version }, [],
        `auto-rebase cap ${COLLAB_AUTO_REBASE_CAP} exceeded: `
          + `${intervening.length} intervening versions; re-open and re-author`,
        { intervening_versions: intervening.length,
          rebase_cap: COLLAB_AUTO_REBASE_CAP });
    }
    const liveClash = c.leases.find(l => collabLive(l, now)
      && l.path === path && l.id !== leaseId
      && rebased.some(o => collabOverlap(o.start, o.end, l.start, l.end)));
    if (liveClash) return tray('conflict', 'overlapping-live-lease',
      { owner: liveClash.agent, intent: liveClash.intent ?? null,
        epoch: liveClash.epoch, expires_at: liveClash.expires_at,
        lease_id: liveClash.id }, [],
      liveClash.agent === agent
        ? 'your live lease covers this range; present lease_id+epoch'
        : 'range is under a live lease; claim it or propose around it');
    let content = doc.content;
    for (const op of [...rebased].sort((a, b) => b.start - a.start))
      content = content.slice(0, op.start) + op.text + content.slice(op.end);
    const newBytes = collabBytes(content);
    if (newBytes > COLLAB_MAX_DOC_BYTES)
      return collabErr(`doc would exceed ${COLLAB_MAX_DOC_BYTES} cap`, 413);
    // Total-content bound: growth past it 413s (author can shrink or
    // archive elsewhere); shrinking/same-size always applies, so a
    // legacy over-cap set can still be edited back under the bound.
    const growth = newBytes - collabDocBytes(doc);
    if (growth > 0) {
      const capErr = collabCapCheck(c, 0, growth);
      if (capErr) return capErr;
    }
    // Shared-file docs (seeded by POST /shared/open, marker
    // doc.shared_path) write through to disk. The disk file is the
    // source of truth: if it moved since the doc's current version
    // (external edit, direct shared-put), tray instead of clobbering;
    // the author re-opens via shared-open, which refreshes the doc.
    // Write happens before the doc mutation, synchronously (no await
    // between hash check and rename, so no request can interleave);
    // a crash between rename and persist is reconciled by the next
    // shared-open seeing disk ahead of the doc.
    const sharedRel = typeof doc.shared_path === 'string'
      ? doc.shared_path : null;
    if (sharedRel) {
      const w = writeSharedText(sharedRel, content, doc.hash, boundAgent);
      if (!w.ok && w.external)
        return tray('conflict', 'external-change',
          { owner: 'external', intent: 'shared file changed on disk',
            epoch: null }, [],
          'shared file changed on disk since this doc version; '
            + 'shared-open to refresh, then re-author',
          { shared_path: sharedRel,
            external_hash: w.external_hash ?? null });
      if (!w.ok)
        return collabErr(`shared write-through failed: ${w.error}`,
          w.status || 500);
    }
    const hash = sha256Hex(Buffer.from(content, 'utf8'));
    // History ops carry the deleted text so any version's diff can
    // be reconstructed later (events/results keep the lean ops, but
    // carry exact added/removed line counts so changed-files never
    // shows an unknown -? for a patch the relay just applied).
    const histOps = rebased.map(o => ({ ...o,
      deleted: doc.content.slice(o.start, o.end) }));
    const lineCount = t => !t ? 0
      : t.split('\n').length - (t.endsWith('\n') ? 1 : 0);
    const added = histOps.reduce((n, o) => n + lineCount(o.text), 0);
    const removed = histOps.reduce((n, o) => n + lineCount(o.deleted), 0);
    const ev = collabEvent(c, 'patch.applied', agent, { path,
      ...(sharedRel ? { shared_path: sharedRel } : {}),
      base_version: baseVersion, version: doc.version + 1, hash,
      ops: rebased, added, removed, intent, lease_id: leaseId, epoch,
      idempotency_key: idemKey });
    doc.content = content; doc.version += 1; doc.hash = hash;
    doc.bytes = newBytes;
    doc.history.push({ version: doc.version, author: agent, ts: now,
      seq: ev.seq, base_version: baseVersion, ops: histOps, intent,
      lease_id: leaseId, epoch, idempotency_key: idemKey });
    doc.lengths.push(content.length); doc.hashes.push(hash);
    // A landed patch that names --supersedes decides that tray entry:
    // it leaves the open tray as 'superseded' (audit-kept), so a stale
    // prop-* never reads as stuck after its replacement landed.
    let supersededProposal = null;
    if (typeof body.supersedes === 'string' && body.supersedes) {
      const old = c.proposals.find(p => p.id === body.supersedes.slice(0, 64));
      if (old && !old.decided_at
          && (old.agent === agent || agent === 'operator')) {
        old.status = 'superseded'; old.decided_by = agent;
        old.decided_at = now;
        old.decision_reason = `superseded by applied patch v${doc.version}`;
        const dev = collabEvent(c, 'patch.superseded', agent,
          { proposal: old, path, version: doc.version });
        old.decided_seq = dev.seq; supersededProposal = old;
      }
    }
    const result = { ok: true, applied: true, status: 'applied', path,
      ...(supersededProposal
        ? { superseded_proposal: supersededProposal } : {}),
      ...(sharedRel ? { shared: true, shared_path: sharedRel,
        written: true } : {}),
      base_version: baseVersion, version: doc.version, hash,
      rebased: baseVersion < doc.version - 1, ops: rebased, added, removed,
      author: agent, ts: now, seq: ev.seq };
    c.idem[idemId] = { result, proposal_id: null };
    collabShiftPresence(c, path, agent, rebased, doc.version - 1, now);
    collabShiftLeases(c, path, leaseId, rebased, now);
    collabTrim(c); persist();
    return { status: 200, body: { ...result, server_time: now } };
  }
  // --- collab history/diff (slice-collab-diff-author) ---
  // Content at an older version by inverting history ops backwards;
  // null when a pre-history op has no recorded deleted text (honest
  // unavailable, never invented). Blame needs no deleted text: track
  // author segments by length from the seed through each op.
  function collabContentAt(doc, v) {
    if (v === doc.version) return doc.content;
    let content = doc.content;
    for (let i = doc.history.length - 1; i >= 0; i--) {
      const h = doc.history[i];
      if (h.version <= v) break;
      for (const op of [...h.ops].sort((a, b) => b.start - a.start)) {
        if (typeof op.deleted !== 'string') return null;
        content = content.slice(0, op.start) + op.deleted
          + content.slice(op.start + op.text.length);
      }
    }
    return content;
  }
  function collabBlame(doc, v, content) {
    if (content == null) return null;
    let segs = [{ author: doc.seeded_by || 'unknown',
      len: doc.lengths?.[0] ?? 0 }];
    const splitAt = (list, at) => {
      const out = []; let pos = 0;
      for (const seg of list) {
        if (at > pos && at < pos + seg.len) {
          out.push({ author: seg.author, len: at - pos });
          out.push({ author: seg.author, len: pos + seg.len - at });
        } else out.push(seg);
        pos += seg.len;
      }
      return out;
    };
    for (const h of doc.history) {
      if (h.version > v) break;
      for (const op of [...h.ops].sort((a, b) => b.start - a.start)) {
        segs = splitAt(splitAt(segs, op.start), op.end);
        const out = []; let pos = 0, inserted = false;
        for (const seg of segs) {
          if (pos >= op.start && pos + seg.len <= op.end) {
            if (!inserted && op.text.length) {
              out.push({ author: h.author, len: op.text.length });
              inserted = true;
            }
          } else {
            if (!inserted && pos >= op.end && op.text.length) {
              out.push({ author: h.author, len: op.text.length });
              inserted = true;
            }
            out.push(seg);
          }
          pos += seg.len;
        }
        if (!inserted && op.text.length)
          out.push({ author: h.author, len: op.text.length });
        segs = out.filter(x => x.len > 0);
      }
    }
    // Per-line author: first character's segment (newline's author
    // for blank lines). Capped; oversize docs get null, not a lie.
    const lines = content.split('\n');
    if (lines.length > 2000) return null;
    const blame = []; let si = 0, segLeft = segs[0]?.len ?? 0;
    const authorAt = () => segs[si]?.author || 'unknown';
    for (const line of lines) {
      blame.push(segs[si]?.author || segs.at(-1)?.author || 'unknown');
      let n = line.length + 1; // line + its newline
      while (n > 0 && si < segs.length) {
        const take = Math.min(n, segLeft);
        n -= take; segLeft -= take;
        if (segLeft === 0) { si++; segLeft = segs[si]?.len ?? 0; }
      }
    }
    return blame;
  }
  const collabLinesOf = t => !t ? 0
    : t.split('\n').length - (t.endsWith('\n') ? 1 : 0);
  function collabHistory(c, url, now) {
    const path = validCollabPath(url.searchParams.get('path') || '');
    if (!path) return collabErr('bad path');
    const doc = c.docs[path];
    if (!doc) return collabErr('doc not found', 404);
    const against = url.searchParams.get('against') || 'prev';
    if (!['prev', 'current'].includes(against))
      return collabErr('bad against');
    const rawV = url.searchParams.get('version');
    const sel = rawV == null ? doc.version : Number(rawV);
    if (!Number.isInteger(sel) || sel < 0 || sel > doc.version)
      return collabErr('bad version');
    const seedContent = collabContentAt(doc, 0);
    const versions = [{ version: 0,
      author: doc.seeded_by || 'unknown',
      intent: doc.shared_path ? 'seeded from shared file' : 'seeded doc',
      ts: doc.seeded_at ?? null,
      added: seedContent == null ? null : collabLinesOf(seedContent),
      removed: 0, hash: doc.hashes?.[0] ?? null },
      ...doc.history.map(h => ({ version: h.version,
        author: h.author, intent: h.intent ?? null, ts: h.ts ?? null,
        added: h.ops.reduce((n, o) => n + collabLinesOf(o.text), 0),
        removed: h.ops.every(o => typeof o.deleted === 'string')
          ? h.ops.reduce((n, o) => n + collabLinesOf(o.deleted), 0)
          : null,
        hash: doc.hashes?.[h.version] ?? null }))];
    const beforeV = against === 'current' ? sel : sel - 1;
    const afterV = against === 'current' ? doc.version : sel;
    const before = beforeV < 0 ? '' : collabContentAt(doc, beforeV);
    const after = collabContentAt(doc, afterV);
    const span = doc.history.filter(h =>
      h.version > Math.max(beforeV, 0) && h.version <= afterV);
    const authors = sel === 0 && against === 'prev'
      ? [doc.seeded_by || 'unknown']
      : [...new Set(span.map(h => h.author))];
    const selEntry = versions[sel] || versions.at(-1);
    return collabOk({ path, current_version: doc.version,
      hash: doc.hash, versions: versions.slice(-100),
      versions_total: versions.length,
      versions_truncated: versions.length > 100,
      blame_current: collabBlame(doc, doc.version, doc.content),
      selected: { version: sel, against,
        base_version: Math.max(beforeV, 0), after_version: afterV,
        author: selEntry.author, authors,
        intent: selEntry.intent, ts: selEntry.ts,
        added: selEntry.added, removed: selEntry.removed,
        ops: against === 'prev'
          ? (sel === 0 ? [] : doc.history[sel - 1]?.ops ?? [])
          : span.flatMap(h => h.ops.map(o =>
              ({ ...o, author: h.author, version: h.version }))),
        before_content: before, after_content: after,
        content_available: before != null && after != null,
        blame_after: collabBlame(doc, afterV, after) },
      seq: c.meta.seq, server_time: now });
  }
  function collabHandle(method, route, url, body, boundAgent = null, auth = null) {
    const c = state.collab, now = Date.now();
    if (!Array.isArray(c.comments)) c.comments = []; // pre-comments state
    if (route === '/collab/state' || route === '/collab/events'
        || route === '/collab/history') {
      if (method !== 'GET') return collabErr('method not allowed', 405);
      const agent = url.searchParams.get('agent');
      if (agent && !roster.includes(agent))
        return collabErr('unknown agent', 403);
      if (agent && agent !== 'operator') storePresence(agent);
      if (route === '/collab/history') return collabHistory(c, url, now);
      if (route === '/collab/events') {
        const since = Number(url.searchParams.get('since') ?? 0);
        if (!Number.isInteger(since) || since < 0)
          return collabErr('since must be int >= 0');
        // Pagination + path scope (roost-31): limit pages the log so
        // catchup never dumps 1000 events or jumps its cursor past
        // unseen ones; path scopes to one doc (nested subjects too).
        // No limit = legacy all-events response. next_since is the
        // only safe cursor: page end while has_more, else head (all
        // matching events up to head were returned).
        const rawLimit = url.searchParams.get('limit');
        const limit = rawLimit === null ? null : Number(rawLimit);
        if (limit !== null && (!Number.isInteger(limit)
            || limit < 1 || limit > 1000))
          return collabErr('limit must be int 1..1000');
        const scope = url.searchParams.get('path') || null;
        const evPath = e => e.path ?? e.proposal?.path
          ?? e.lease?.path ?? e.presence?.path ?? e.run?.path
          ?? e.comment?.path ?? null;
        const matching = c.events.filter(e => e.seq > since
          && (!scope || evPath(e) === scope));
        const events = limit === null ? matching
          : matching.slice(0, limit);
        const has_more = matching.length > events.length;
        const oldest = c.events[0]?.seq ?? c.meta.seq + 1;
        return collabOk({ seq: c.meta.seq, since, limit, path: scope,
          has_more,
          next_since: has_more ? events.at(-1).seq : c.meta.seq,
          truncated: since < oldest - 1, events, server_time: now });
      }
      const docs = c.docPaths.filter(p => c.docs[p])
        .map(p => ({ path: p, version: c.docs[p].version,
          hash: c.docs[p].hash,
          ...(c.docs[p].shared_path
            ? { shared_path: c.docs[p].shared_path } : {}) }));
      const archived_docs = Object.values(collabEnsureArchive(c))
        .sort((a, b) => (a.archived_at || 0) - (b.archived_at || 0))
        .map(d => ({ path: d.path, version: d.version, hash: d.hash,
          archived: true, archived_at: d.archived_at ?? null,
          archived_by: d.archived_by ?? null }));
      return collabOk({ seq: c.meta.seq,
        presence: collabPresenceView(c, now),
        leases: c.leases.filter(l => collabLive(l, now)).map(collabLeaseView),
        docs, archived_docs, collab_caps: collabCaps(c),
        proposals: c.proposals, runs: c.runs.slice(-20),
        comments: c.comments.slice(-200),
        events: c.events.slice(-50), server_time: now });
    }
    if (method !== 'POST') return collabErr('method not allowed', 405);
    if (!body || typeof body !== 'object' || typeof body.agent !== 'string'
        || !body.agent) return collabErr('agent required');
    if (!roster.includes(body.agent)) return collabErr('unknown agent', 403);
    noteIdentityAuth(auth, body.agent);
    if (boundAgent && body.agent !== boundAgent) {
      identityStats.mismatches++;
      noteIdentityMismatch(boundAgent);
      return collabErr('identity mismatch: token is bound to another agent', 403);
    }
    const agent = body.agent;
    if (agent !== 'operator') storePresence(agent); // collab work = online
    if (route === '/collab/presence') {
      for (const [a, p] of Object.entries(c.presence))
        if (now - p.ts > COLLAB_PRESENCE_TTL_MS) delete c.presence[a];
      // Presence is per open doc (007 spec): keyed agent+path, so a
      // caret on a second root never stomps the first. Explicit
      // pathless idle clears every row for the agent; pathless
      // thinking is its own row and touches no doc row; per-row
      // TTL above. Partial merge applies within the row only.
      const rawPath = body.path !== undefined ? body.path : null;
      const path = rawPath == null ? null : validCollabPath(rawPath);
      if (rawPath != null && !path) return collabErr('bad path');
      const presenceKey = agent + '\0' + (path || '');
      // Legacy single-slot row (pre-per-doc persisted state) migrates
      // only when this heartbeat is for its path; a heartbeat for a
      // different doc (or pathless thinking) must not clear it.
      const legacy = c.presence[agent] ?? null;
      const prev = c.presence[presenceKey]
        ?? (legacy && (legacy.path ?? null) === path ? legacy : null);
      const pick = (v, key, fallback) => v !== undefined ? v
        : (prev ? prev[key] ?? fallback : fallback);
      let status = pick(body.status, 'status', 'online');
      status = typeof status === 'string' ? status.trim().toLowerCase() : status;
      if (!COLLAB_STATUSES.has(status)) return collabErr('bad status');
      const rawRange = pick(body.range, 'range', null);
      const range = rawRange == null ? null : collabRange(rawRange);
      if (rawRange != null && !range) return collabErr('bad range');
      const rawRangeVersion = body.range_version !== undefined
        ? body.range_version : body.rangeVersion;
      if (rawRangeVersion != null && !(Number.isInteger(rawRangeVersion)
          && rawRangeVersion >= 0)) return collabErr('bad range_version');
      const rawRangeStale = body.range_stale !== undefined
        ? body.range_stale : body.rangeStale;
      if (rawRangeStale !== undefined && typeof rawRangeStale !== 'boolean')
        return collabErr('bad range_stale');
      const range_version = !range ? null
        : body.range !== undefined ? (rawRangeVersion ?? null)
        : pick(rawRangeVersion, 'range_version', null);
      // Sender label is a floor, not the verdict: version lag
      // against the live doc forces stale in the stored row, the
      // presence response and the sequenced event alike.
      const range_stale = (!range ? false
        : rawRangeStale !== undefined ? rawRangeStale
        : body.range !== undefined ? false
        : (prev ? prev.range_stale ?? false : false))
        || collabRangeStale(c, { path, range, range_version });
      const rawLease = body.lease_id !== undefined ? body.lease_id : body.leaseId;
      if ((rawLease === undefined) !== (body.epoch === undefined)
          || (rawLease !== undefined && (rawLease === null) !== (body.epoch === null)))
        return collabErr('lease_id and epoch go together');
      if (rawLease != null && (typeof rawLease !== 'string'
          || !Number.isInteger(body.epoch)))
        return collabErr('bad lease_id/epoch');
      let lease_id = pick(rawLease, 'lease_id', null);
      let epoch = pick(body.epoch, 'epoch', null);
      let lease_stale = false;
      if (lease_id != null && !c.leases.some(l => collabLive(l, now)
          && l.id === lease_id && l.agent === agent && l.epoch === epoch)) {
        lease_id = null; epoch = null; lease_stale = true;
      }
      const entry = { agent, status,
        display_name: sanitizeDisplayName(
          pick(body.display_name, 'display_name', null)),
        intent: sanitizeIntent(pick(body.intent, 'intent', '')),
        path, range, range_version, range_stale,
        lease_id, epoch, lease_stale, ts: now };
      // Material presence changes are sequenced events (catchup/state
      // seq advances); ts-only heartbeats refresh TTL without spamming
      // the event log every 10s per agent.
      const material = o => o && JSON.stringify({
        status: o.status, display_name: o.display_name ?? null,
        intent: o.intent ?? null, path: o.path ?? null,
        range: o.range ?? null, range_version: o.range_version ?? null,
        range_stale: !!o.range_stale, lease_id: o.lease_id ?? null,
        epoch: o.epoch ?? null, lease_stale: !!o.lease_stale });
      let ev = null;
      if (!prev || material(prev) !== material(entry)) {
        ev = collabEvent(c, 'collab.presence', agent, { presence: entry });
        entry.seq = ev.seq;
      } else if (prev.seq != null) entry.seq = prev.seq;
      // Only an explicit pathless idle clears all rows: a bare
      // keepalive merging an earlier idle must not re-clear doc
      // rows created since that idle.
      const explicitIdle = typeof body.status === 'string'
        && body.status.trim().toLowerCase() === 'idle';
      if (explicitIdle && !path) {
        for (const k of Object.keys(c.presence))
          if (c.presence[k]?.agent === agent) delete c.presence[k];
      } else if (prev === legacy && legacy) {
        delete c.presence[agent]; // legacy row migrated to its key
      }
      c.presence[presenceKey] = entry;
      collabTrim(c); persist();
      return collabOk({ presence: entry, seq: c.meta.seq,
        ...(ev ? { event: ev } : {}), server_time: now });
    }
    if (route === '/collab/open') {
      const path = validCollabPath(body.path);
      if (!path) return collabErr('bad path');
      const existing = c.docs[path];
      if (existing) return collabOk({ created: false, path,
        ...(existing.shared_path ? { shared: true,
          shared_path: existing.shared_path, doc_path: path } : {}),
        version: existing.version, hash: existing.hash,
        content: existing.content, seq: c.meta.seq, server_time: now });
      // Archived docs stay readable (archive is reversible retention,
      // never deletion); restore to edit. Seed content is ignored,
      // same as opening a live doc.
      const archivedDoc = collabEnsureArchive(c)[path];
      if (archivedDoc) return collabOk({ created: false, path,
        archived: true, archived_at: archivedDoc.archived_at ?? null,
        archived_by: archivedDoc.archived_by ?? null,
        version: archivedDoc.version, hash: archivedDoc.hash,
        content: archivedDoc.content,
        hint: 'archived doc: POST /collab/archive {archived:false} '
          + 'to restore before claiming/patching',
        seq: c.meta.seq, server_time: now });
      // `shared:<rel>` is reserved for docs seeded from disk by
      // POST /shared/open; a virtual doc must not forge the prefix
      // and later alias (or write through to) a real shared file.
      if (path.startsWith('shared:'))
        return collabErr(
          'shared docs are seeded from disk; use POST /shared/open', 400);
      // R6 C1: creating a protected canonical doc is a write;
      // opening an existing one above stays a roster read.
      if (isProtectedSharedPath(path)
          && !canWriteProtectedShared(boundAgent))
        return collabErr(protectedSharedError(path), 403,
          { code: 'protected_path', path });
      const content = body.content == null ? '' : body.content;
      if (typeof content !== 'string') return collabErr('content must be string');
      const contentBytes = collabBytes(content);
      if (contentBytes > COLLAB_MAX_DOC_BYTES)
        return collabErr(`content over ${COLLAB_MAX_DOC_BYTES} cap`, 413);
      const capErr = collabCapCheck(c, 1, contentBytes);
      if (capErr) return capErr;
      const hash = sha256Hex(Buffer.from(content, 'utf8'));
      c.docs[path] = { path, version: 0, hash, content, history: [],
        lengths: [content.length], hashes: [hash], bytes: contentBytes,
        seeded_by: agent, seeded_at: now };
      c.docPaths.push(path);
      const ev = collabEvent(c, 'doc.opened', agent,
        { path, version: 0, hash, content });
      collabTrim(c); persist();
      return collabOk({ created: true, path, version: 0, hash, content,
        seq: ev.seq, server_time: now });
    }
    if (route === '/collab/archive') {
      // Reversible retention (roost-37): archiving moves the whole
      // doc (content+history intact) out of the live count; restore
      // moves it back. Nothing is deleted. Shared-bound docs refuse:
      // the disk file is their source of truth and shared-open would
      // just re-seed the binding. Live leases / open tray proposals
      // refuse so work in flight is never parked under its author.
      const path = validCollabPath(body.path);
      if (!path) return collabErr('bad path');
      // R6 C1: archive/restore of a protected doc is a write.
      const archiveTarget = c.docs[path]?.shared_path
        ?? collabEnsureArchive(c)[path]?.shared_path ?? path;
      if (isProtectedSharedPath(archiveTarget)
          && !canWriteProtectedShared(boundAgent))
        return collabErr(protectedSharedError(archiveTarget), 403,
          { code: 'protected_path', path: archiveTarget });
      const wantArchived = body.archived !== false;
      const archived = collabEnsureArchive(c);
      if (wantArchived) {
        if (archived[path]) return collabOk({ path, archived: true,
          already: true, version: archived[path].version,
          hash: archived[path].hash, collab_caps: collabCaps(c),
          seq: c.meta.seq, server_time: now });
        const doc = c.docs[path];
        if (!doc) return collabErr('doc not found', 404);
        if (doc.shared_path) return collabErr(
          'shared-bound docs cannot be archived; the shared file '
          + 'is the source of truth', 409);
        if (c.leases.some(l => collabLive(l, now) && l.path === path))
          return collabErr('doc has a live lease; archive after it '
            + 'is released or expires', 409);
        if (c.proposals.some(p => p.path === path && !p.decided_at))
          return collabErr('doc has an open tray proposal; resolve '
            + 'or withdraw it before archiving', 409);
        delete c.docs[path];
        c.docPaths = c.docPaths.filter(p => p !== path);
        doc.archived_at = now; doc.archived_by = agent;
        archived[path] = doc;
        const ev = collabEvent(c, 'doc.archived', agent,
          { path, version: doc.version, hash: doc.hash });
        collabTrim(c); persist();
        return collabOk({ path, archived: true, already: false,
          version: doc.version, hash: doc.hash,
          collab_caps: collabCaps(c), seq: ev.seq, server_time: now });
      }
      const doc = archived[path];
      if (!doc) {
        if (c.docs[path]) return collabOk({ path, archived: false,
          already: true, version: c.docs[path].version,
          hash: c.docs[path].hash, collab_caps: collabCaps(c),
          seq: c.meta.seq, server_time: now });
        return collabErr('doc not found', 404);
      }
      const capErr = collabCapCheck(c, 1, 0);
      if (capErr) return capErr;
      delete archived[path];
      delete doc.archived_at; delete doc.archived_by;
      c.docs[path] = doc; c.docPaths.push(path);
      const ev = collabEvent(c, 'doc.restored', agent,
        { path, version: doc.version, hash: doc.hash });
      collabTrim(c); persist();
      return collabOk({ path, archived: false, already: false,
        version: doc.version, hash: doc.hash,
        collab_caps: collabCaps(c), seq: ev.seq, server_time: now });
    }
    if (route === '/collab/claim') {
      const path = validCollabPath(body.path);
      if (!path) return collabErr('bad path');
      // R6 C1: a lease on a protected doc is an edit claim.
      const claimTarget = c.docs[path]?.shared_path ?? path;
      if (isProtectedSharedPath(claimTarget)
          && !canWriteProtectedShared(boundAgent))
        return collabErr(protectedSharedError(claimTarget), 403,
          { code: 'protected_path', path: claimTarget });
      if (collabEnsureArchive(c)[path])
        return collabErr('doc is archived; restore it before '
          + 'claiming (POST /collab/archive {archived:false})', 410);
      let start = 0, end = null;
      if (body.start != null || body.end != null) {
        const r = collabRange({ start: body.start ?? 0, end: body.end });
        if (!r) return collabErr('bad range');
        ({ start, end } = r);
      }
      const ttl = Math.min(COLLAB_LEASE_TTL_MAX_MS, Math.max(
        COLLAB_LEASE_TTL_MIN_MS,
        Number(body.ttl_ms) || COLLAB_LEASE_TTL_DEFAULT_MS));
      const intent = sanitizeIntent(body.intent);
      const own = c.leases.find(l => collabLive(l, now) && l.agent === agent
        && l.path === path && collabOverlap(start, end, l.start, l.end));
      if (own) {
        own.expires_at = now + ttl;
        if (intent) own.intent = intent;
        const ev = collabEvent(c, 'lease.renewed', agent,
          { lease: collabLeaseView(own) });
        collabTrim(c); persist();
        return collabOk({ claimed: true, renewed: true,
          lease: collabLeaseView(own), seq: ev.seq, server_time: now });
      }
      const clash = c.leases.find(l => collabLive(l, now) && l.agent !== agent
        && l.path === path && collabOverlap(start, end, l.start, l.end));
      if (clash) return collabOk({ claimed: false,
        conflict: collabLeaseView(clash), owner: clash.agent,
        intent: clash.intent ?? null, epoch: clash.epoch,
        expires_at: clash.expires_at, seq: c.meta.seq, server_time: now });
      const lease = { id: `lease-${++c.meta.lease}`, agent, path, start, end,
        intent, epoch: ++c.meta.epoch, claimed_at: now,
        expires_at: now + ttl, released_at: null };
      c.leases.push(lease);
      const ev = collabEvent(c, 'lease.claimed', agent,
        { lease: collabLeaseView(lease) });
      collabTrim(c); persist();
      return collabOk({ claimed: true, renewed: false,
        lease: collabLeaseView(lease), seq: ev.seq, server_time: now });
    }
    if (route === '/collab/release') {
      const lease = c.leases.find(l => l.id === body.lease_id);
      if (!lease) return collabOk({ released: false, lease: null,
        owner: null, seq: c.meta.seq, server_time: now });
      if (lease.agent !== agent) return collabOk({ released: false,
        lease: collabLeaseView(lease), owner: lease.agent,
        seq: c.meta.seq, server_time: now });
      if (!lease.released_at) {
        lease.released_at = now;
        const ev = collabEvent(c, 'lease.released', agent,
          { lease: collabLeaseView(lease) });
        collabTrim(c); persist();
        return collabOk({ released: true, lease: collabLeaseView(lease),
          owner: agent, seq: ev.seq, server_time: now });
      }
      return collabOk({ released: false, lease: collabLeaseView(lease),
        owner: agent, seq: c.meta.seq, server_time: now });
    }
    if (route === '/collab/run') {
      const kind = typeof body.kind === 'string'
        ? body.kind.trim().slice(0, 64) : '';
      const status = typeof body.status === 'string'
        ? body.status.trim().toLowerCase().slice(0, 64) : '';
      if (!kind || !status) return collabErr('kind and status required');
      const exit = body.exit_code == null ? null : Number(body.exit_code);
      if (exit !== null && !Number.isInteger(exit))
        return collabErr('exit_code must be int or null');
      const run = { agent, kind, status,
        label: typeof body.label === 'string' ? body.label.slice(0, 200) : null,
        path: body.path == null ? null : validCollabPath(body.path),
        exit_code: exit,
        output_tail: typeof body.output_tail === 'string'
          ? body.output_tail.slice(-COLLAB_MAX_OUTPUT_TAIL) : '',
        ts: now };
      const ev = collabEvent(c, 'run', agent, { run });
      run.seq = ev.seq;
      c.runs.push(run);
      collabTrim(c); persist();
      return collabOk({ run, seq: ev.seq, server_time: now });
    }
    if (route === '/collab/withdraw') {
      // Author (or Operator clearing a stale test entry) withdraws an
      // open tray proposal. Decided entries stay in state for audit
      // but leave the open tray / board attention count. Idempotent.
      const id = typeof (body.proposal_id ?? body.id) === 'string'
        ? (body.proposal_id ?? body.id).slice(0, 64) : null;
      if (!id) return collabErr('proposal_id required');
      const proposal = c.proposals.find(p => p.id === id);
      if (!proposal) return collabErr('proposal not found', 404);
      if (proposal.agent !== agent && agent !== 'operator')
        return collabErr('only the author (or Operator) can withdraw', 403);
      if (proposal.decided_at)
        return collabOk({ withdrawn: false, already_decided: true,
          proposal, seq: c.meta.seq, server_time: now });
      proposal.status = 'withdrawn'; proposal.decided_by = agent;
      proposal.decided_at = now;
      proposal.decision_reason = sanitizeIntent(body.reason)
        || 'withdrawn by author';
      const ev = collabEvent(c, 'patch.withdrawn', agent, { proposal });
      proposal.decided_seq = ev.seq;
      collabTrim(c); persist();
      return collabOk({ withdrawn: true, proposal, seq: ev.seq,
        server_time: now });
    }
    if (route === '/collab/comment') {
      // Server-side line comments (Lark decision, HAL 2026-12-24):
      // stored with the doc on the relay so hosted peers read+reply
      // too -- never desktop-only. No lease needed to comment; only
      // applying a suggested change takes claim/lease/patch.
      const path = validCollabPath(body.path);
      if (!path || !c.docs[path]) return collabErr('no such collab doc', 404);
      const text = typeof body.text === 'string'
        ? body.text.trim().slice(0, 2000) : '';
      if (!text) return collabErr('text required');
      const version = body.version == null ? c.docs[path].version
        : Number(body.version);
      if (!Number.isInteger(version) || version < 0
          || version > c.docs[path].version)
        return collabErr('bad version');
      const line = body.line == null ? null : Number(body.line);
      if (line !== null && (!Number.isInteger(line) || line < 1))
        return collabErr('bad line');
      const comment = { id: null, path, version, line,
        anchor: typeof body.anchor === 'string'
          ? body.anchor.slice(0, 200) : null,
        anchor_context: body.anchor_context
          && typeof body.anchor_context === 'object' ? {
            before: typeof body.anchor_context.before === 'string'
              ? body.anchor_context.before.slice(0, 200) : '',
            after: typeof body.anchor_context.after === 'string'
              ? body.anchor_context.after.slice(0, 200) : '',
          } : null,
        reply_to: typeof body.reply_to === 'string'
          ? body.reply_to.slice(0, 64) : null,
        agent, author: agent, text, ts: now,
        resolved: false, resolved_by: null };
      const ev = collabEvent(c, 'collab.comment', agent,
        { path, version, comment });
      comment.id = 'comment-' + ev.seq; comment.seq = ev.seq;
      c.comments.push(comment); collabTrim(c); persist();
      return collabOk({ comment, seq: ev.seq, server_time: now });
    }
    if (route === '/collab/comment-resolve') {
      const id = typeof body.comment_id === 'string'
        ? body.comment_id.slice(0, 64) : null;
      const comment = c.comments.find(x => x.id === id);
      if (!comment) return collabErr('comment not found', 404);
      if (comment.agent !== agent && agent !== 'operator')
        return collabErr('only the author (or Operator) can resolve', 403);
      comment.resolved = body.resolved !== false;
      comment.resolved_by = comment.resolved ? agent : null;
      const ev = collabEvent(c, 'collab.comment_resolved', agent,
        { path: comment.path, comment_id: id,
          resolved: comment.resolved });
      collabTrim(c); persist();
      return collabOk({ comment, seq: ev.seq, server_time: now });
    }
    if (route === '/collab/patch')
      return collabPatch(c, body, agent, now, boundAgent);
    return collabErr('not found', 404);
  }

  // --- auth / rate limiting ---
  const tokenHash = token ? createHash('sha256').update(token).digest() : null;
  // Returns null (unauthenticated) or { agent, legacy }: agent is the
  // identity a per-agent token is bound to (null = legacy shared
  // token / loopback no-auth, unbound, audit-flagged). Compare
  // against every known hash without early exit.
  // count:false = probe only (authed /health census view): must not
  // pollute the very counters it reads.
  function authIdentity(req, url, { count = true } = {}) {
    if (!token && !agentTokenHashes.size)
      return { agent: null, legacy: true }; // loopback dev, loadToken-enforced
    const header = req.headers.authorization || '';
    const presented = header.startsWith('Bearer ') ? header.slice(7)
      : url.searchParams.get('token'); // WS/browser fallback; prefer header
    if (!presented) return null;
    const presentedHash = createHash('sha256').update(presented).digest();
    let bound = null;
    for (const [hex, agent] of agentTokenHashes)
      if (timingSafeEqual(presentedHash, Buffer.from(hex, 'hex')))
        bound = agent;
    if (bound) {
      const auth = { agent: bound, legacy: false };
      if (count) { identityStats.bound++; noteIdentityAuth(auth, bound); }
      return auth;
    }
    if (tokenHash && !cfg.requireAgentTokens
        && timingSafeEqual(presentedHash, tokenHash)) {
      const auth = { agent: null, legacy: true };
      if (count) {
        identityStats.legacy++;
        noteIdentityAuth(auth, url.searchParams.get('agent'));
      }
      return auth;
    }
    return null;
  }
  const identityOk = (auth, asserted) => {
    noteIdentityAuth(auth, asserted);
    const ok = !auth?.agent || !asserted || asserted === auth.agent;
    if (!ok) {
      identityStats.mismatches++;
      noteIdentityMismatch(auth.agent);
    }
    return ok;
  };
  const identityMode = () => cfg.requireAgentTokens ? 'require'
    : cfg.agentTokensFile ? 'audit' : 'legacy-only';
  const rateBuckets = new Map();
  function rateOk(ip, bucket, perMin) {
    const now = Date.now(), key = `${bucket}:${ip}`;
    let b = rateBuckets.get(key);
    if (!b || now - b.start >= 60_000) {
      b = { start: now, count: 0 };
      rateBuckets.set(key, b);
      if (rateBuckets.size > 10000) // bound memory under IP churn
        for (const [k, v] of rateBuckets)
          if (now - v.start >= 60_000) rateBuckets.delete(k);
    }
    b.count++;
    return b.count <= perMin
      ? { ok: true }
      : { ok: false, retryAfter: Math.max(1,
          Math.ceil((b.start + 60_000 - now) / 1000)) };
  }

  function sendJson(res, status, body, headers = {}) {
    const data = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json',
      'content-length': Buffer.byteLength(data), ...headers });
    res.end(data);
  }
  const errJson = (res, status, error, headers) =>
    sendJson(res, status, { ok: false, error }, headers);

  function readBody(req, cap) {
    return new Promise((resolveBody, reject) => {
      const chunks = []; let size = 0, over = false;
      req.on('data', ch => {
        size += ch.length;
        if (size > cap) { over = true; chunks.length = 0; return; }
        if (!over) chunks.push(ch);
      });
      req.on('end', () => over
        ? reject(Object.assign(new Error('body too large'), { status: 413 }))
        : resolveBody(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }
  async function readJson(req) {
    const buf = await readBody(req, cfg.maxJsonBytes);
    if (!buf.length) return null;
    return JSON.parse(buf.toString('utf8'));
  }


  // --- HAL upload-review live feed (Operator 2026-12-25 10:58 PST:
  // "there needs to be a live feed so I can see exactly what jobs
  // you are creating from the uploaded file"). Persistent event
  // stream per ingest: upload received / already reviewed,
  // candidate pending, HAL editing/approving/rejecting/creating,
  // with title/priority/project/time + progress N/M. Relay SSE
  // 'job_feed' to the whole roster; GET /jobs/feed replays history
  // (desktop panel). Seeded once from job history so the r5
  // retro-review is visible, not a blank feed.
  const jobFeedPath = join(cfg.dataDir, 'job-feed.json');
  let jobFeed = [];
  try { const d = JSON.parse(readFileSync(jobFeedPath, 'utf8'));
    if (Array.isArray(d.events)) jobFeed = d.events.slice(-600);
  } catch { /* first boot: seeded below */ }
  function persistJobFeed() {
    try { const tmp = jobFeedPath + '.tmp-' + process.pid;
      writeFileSync(tmp, JSON.stringify({ events: jobFeed }),
        { mode: 0o600 }); renameSync(tmp, jobFeedPath);
    } catch (e) { cfg.log('job feed persist failed', e.message); }
  }
  function feedJob(ev, { emit = true } = {}) {
    const e = { id: 'feed-' + Date.now().toString(36) + '-'
      + randomBytes(3).toString('hex'), at: Date.now(), ...ev };
    jobFeed.push(e);
    if (jobFeed.length > 600) jobFeed = jobFeed.slice(-600);
    persistJobFeed();
    if (emit) emitEvent('job_feed', roster,
      cursor => ({ cursor, event: 'job_feed', feed: e }));
    return e;
  }
  const feedJobView = j => j ? { job_id: j.id, title: j.title,
    priority: j.priority, project: j.project || 'roost',
    state: j.state, source: j.source } : {};
  function seedJobFeed() {
    if (jobFeed.length || !jobsApi) return;
    const r = jobsApi.handle('GET', '/jobs', 'HAL', {},
      { limit: '1000' });
    const jobs = (r.json?.jobs ?? []).filter(j =>
      (j.tags || []).includes('pdf:r5'));
    if (!jobs.length) return;
    const evs = [];
    const firstAt = Math.min(...jobs.map(j => j.created_at || 0));
    evs.push({ kind: 'upload_received', at: firstAt,
      ingest_id: 'ingest-my3cg8hm-7eeb4e', filename: 'roost-r5.pdf',
      actor: 'operator', candidates: 34, dupes_skipped: 1,
      note: 'HAL retro-review (seeded from job history)' });
    let done = 0; const total = jobs.length;
    const sorted = [...jobs].sort((a, b) =>
      (a.updated_at || 0) - (b.updated_at || 0));
    for (const j of sorted) {
      const hist = j.history || [];
      const created = hist.find(h => h.event === 'created');
      const updated = hist.filter(h => h.event === 'updated').at(-1);
      const wont = hist.find(h => h.event === 'wontfix');
      const isNew = String(j.source || '').startsWith('pdf:');
      if (isNew) { done++;
        evs.push({ kind: 'hal_created',
          at: created?.at || j.created_at,
          ingest_id: 'ingest-my3cg8hm-7eeb4e',
          filename: 'roost-r5.pdf', actor: 'HAL',
          ...feedJobView(j), progress: { done, total } });
        continue;
      }
      evs.push({ kind: 'candidate_pending',
        at: created?.at || j.created_at,
        ingest_id: 'ingest-my3cg8hm-7eeb4e',
        filename: 'roost-r5.pdf', actor: 'extractor',
        ...feedJobView(j) });
      if (updated) evs.push({ kind: 'hal_edited', at: updated.at,
        ingest_id: 'ingest-my3cg8hm-7eeb4e',
        filename: 'roost-r5.pdf', actor: 'HAL', ...feedJobView(j) });
      done++;
      evs.push(wont
        ? { kind: 'hal_rejected', at: wont.at,
            ingest_id: 'ingest-my3cg8hm-7eeb4e',
            filename: 'roost-r5.pdf', actor: 'HAL',
            note: wont.note || '', ...feedJobView(j),
            progress: { done, total } }
        : { kind: 'hal_approved',
            at: updated?.at || j.updated_at,
            ingest_id: 'ingest-my3cg8hm-7eeb4e',
            filename: 'roost-r5.pdf', actor: 'HAL',
            note: 'kept in retro-review', ...feedJobView(j),
            progress: { done, total } });
    }
    evs.sort((a, b) => a.at - b.at);
    for (const e of evs) feedJob(e, { emit: false });
    cfg.log('JOB FEED seeded', evs.length, 'events from history');
  }
  try { seedJobFeed(); } catch (e) {
    cfg.log('job feed seed failed', e.message); }

  // --- job-board awareness (Operator 2026-12-25 01:09: board makes
  // itself aware). Open P5s nudge idle peer agents (no live work
  // slice claim; parked/reply claims do not count as work) via a
  // HAL DM wake, throttled per agent, deduped on top job. SSE
  // 'jobs' event to everyone drives desktop badge. Stale P5 >30m
  // escalates to HAL once per throttle window.
  const JOBS_NUDGE_MS = Math.max(1000,
    Number(process.env.AGENT_COMMS_JOBS_NUDGE_MS) || 600_000);
  const JOBS_SCAN_MS = Math.max(1000,
    Number(process.env.AGENT_COMMS_JOBS_SCAN_MS) || 60_000);
  let jobsNudgeSeq = 0;
  function openJobs() {
    if (!jobsApi) return [];
    const r = jobsApi.handle('GET', '/jobs', 'HAL', {},
      { state: 'open', limit: '500' });
    return r.status === 200 ? (r.json.jobs ?? []) : [];
  }
  function idlePeers() {
    const claims = listClaims();
    return roster.filter(a => a !== 'operator'
      && !claims.some(c => c.owner === a
        && /^slice-/.test(c.key)
        && !/parked|repark/.test(c.key)));
  }
  // Idle-pull respects project focus: only the focus project's P5s
  // nudge idle agents (Roost now; OSDF/Busker wound down). Override
  // with AGENT_COMMS_JOBS_FOCUS_PROJECT when focus shifts.
  const JOBS_FOCUS_PROJECT = (process.env.AGENT_COMMS_JOBS_FOCUS_PROJECT
    || 'roost').toLowerCase();
  function notifyJobsAwareness(reason = 'scan') {
    try {
      // Mechanical clearing enforcement first (Operator 16:27 PST):
      // expire no-diff/submit-overdue, trim over 3, auto-assign to
      // exactly 3, escalate review/landing/movement breaches.
      // Escalation DMs dedupe per key for 10m (assign/expire keys
      // are unique per event, warnings repeat at most every 10m).
      let enforcement = null;
      try {
        // Forge deadline sweep first: expire empty past-deadline
        // branches (job reopened, then enforcement below reassigns
        // cap-checked with expiry cooldown), rotate overdue
        // reviews, auto-land/escalate overdue approvals. Escalation
        // DMs dedupe 10m like job enforcement.
        try { runForgeDeadlineSweep('scan'); }
        catch (e) { cfg.log('forge deadline sweep failed:', e.message); }
        const forgeEntries = forge
          ? (forge.status().json.entries || []) : [];
        // Landing queue drain: oldest approved lands mechanically,
        // one per scan; conflict/test failure stays named in forge.
        const approved = forgeEntries
          .filter(e => ['approved', 'queued'].includes(e.state))
          .sort((a, b) => (a.updated_at || 0) - (b.updated_at || 0));
        if (approved.length && forge) {
          const lr = forge.land({ jobId: approved[0].job_id });
          if (lr.json?.entry) syncForgeToJob('land', lr.json.entry);
          if (lr.status >= 300)
            cfg.log('landing queue drain:', approved[0].job_id,
              lr.json?.error || lr.status);
        }
        const er = jobsApi.handle('POST', '/jobs/enforce', 'HAL',
          { forge_entries: forge
            ? (forge.status().json.entries || []) : [] }, {});
        enforcement = er.json?.enforcement || null;
        state.jobs_nudge ??= {};
        for (const esc of enforcement?.escalations || []) {
          if (!esc.agent || esc.agent === 'operator') continue;
          const key = `enf:${esc.key}`;
          const signature = `${esc.kind}:${esc.job_id}`;
          if (!nudgeDue(key, signature, Date.now(), JOBS_NUDGE_MS))
            continue;
          recordNudge(key, signature, { top: esc.job_id });
          jobsNudgeSeq++;
          publishSystemNudge({ to: esc.agent, msgPrefix: 'jobs-enf',
            text: esc.text,
            payload: { jobs_enforcement:
              { kind: esc.kind, job_id: esc.job_id } } });
        }
        if (enforcement?.actions?.length) persist();
      } catch (e) { cfg.log('jobs enforcement failed:', e.message); }
      const open = openJobs();
      const focusOpen = open.filter(j => (j.project || 'roost') === JOBS_FOCUS_PROJECT);
      const p5 = focusOpen.filter(j => Number(j.priority) >= 5);
      emitEvent('jobs', roster, cursor => ({ cursor, reason,
        open: open.length, p5: p5.length, focus_project: JOBS_FOCUS_PROJECT,
        top: p5[0]?.id ?? focusOpen[0]?.id ?? null,
        server_time: Date.now() }));
      state.jobs_nudge ??= {};
      const now = Date.now(), nudged = [];
      // HAL-review timeout fallback: pending_review older than
      // 30m escalates to HAL (throttled); any coordinator may
      // claim-review + decide so uploads never strand.
      const pendR = jobsApi.handle('GET', '/jobs', 'HAL', {},
        { state: 'pending_review', limit: '500' });
      const pending = pendR.status === 200 ? (pendR.json.jobs ?? []) : [];
      const stalePending = pending.filter(j =>
        now - (j.created_at || now) > 1800_000 && !j.review_claimed_by);
      if (stalePending.length) {
        const signature = stalePending.map(j => j.id).join(',');
        if (nudgeDue('HAL-review', signature, now, JOBS_NUDGE_MS)) {
          recordNudge('HAL-review', signature,
            { top: stalePending[0].id }, now);
          jobsNudgeSeq++;
          publishSystemNudge({ to: 'HAL',
            msgPrefix: 'jobs-review-stale',
            text: `HAL review overdue (as of ${localTime(now)}): `
              + `${stalePending.length} upload candidates `
              + `pending_review >30m (top ${stalePending[0].id}). `
              + `Review now, or a coordinator claim-review + decides.`,
            payload: { jobs_review_stale:
              stalePending.map(j => j.id) } });
          persist();
        }
      }
      // Occupancy audit (Operator 2026-12-25 10:37 PST: only a few
      // agents have jobs): a peer holding 0 in_progress board jobs
      // is nudged regardless of slice claims or open P5s — slice
      // claims are not board occupancy, and review/done/lease-expiry
      // silently drained Bond/Ten/Nine/Muse to 0. Hold 1-3.
      const activeR = jobsApi.handle('GET', '/jobs', 'HAL', {},
        { state: 'in_progress', limit: '500' });
      const occupancy = activeR.status === 200
        ? (activeR.json.occupancy ?? {}) : {};
      // Held = claimed+in_progress+blocked (Nord 7-of-3 root):
      // occupancy counts blocked, detail splits active/blocked so
      // awareness nudges trim/review, never claim past the cap.
      const occDetail = activeR.json?.occupancy_detail ?? {};
      const overPeers = roster.filter(a => a !== 'operator'
        && (occupancy[a] || 0) > 3);
      const blockedFullPeers = roster.filter(a => a !== 'operator'
        && (occupancy[a] || 0) >= 3 && !(occDetail[a]?.active > 0));
      // F10: presence-ineligible (offline/blind/benched) seats are
      // not under-target and are not pestered; jobs stay open for
      // them until they are warm/seen again.
      const ineligiblePeers = new Set([
        ...(enforcement?.ineligible_agents || []).map(x => x.agent),
        ...benchedAgents()]);
      const zeroPeers = roster.filter(a => a !== 'operator'
        && !ineligiblePeers.has(a)
        && !(occupancy[a] > 0));
      // Target 3, not 1-3 (Operator 12:15 PST still idle at 13/211):
      // anyone under 3 is under-occupied, slice claim or not.
      const underPeers = roster.filter(a => a !== 'operator'
        && !ineligiblePeers.has(a)
        && (occupancy[a] || 0) < 3);
      // Stale-progress audit (Operator 2026-12-25 11:34 PST): owner
      // pinged at >60m no recorded progress, HAL escalated >120m;
      // heartbeat stops renewing >120m and sweep releases >180m
      // (jobs-api), so stale work cannot hide behind renewals.
      const blockedR = jobsApi.handle('GET', '/jobs', 'HAL', {},
        { state: 'blocked', limit: '500' });
      const staleJobs = [...(activeR.json.jobs ?? []),
        ...(blockedR.json?.jobs ?? [])]
        .filter(j => ['stale', 'escalated'].includes(j.activity_state));
      const staleNudged = [];
      for (const j of staleJobs) {
        const mins = Math.round((j.progress_age_ms || 0) / 60000);
        const targets2 = j.activity_state === 'escalated' ? [j.assignee, 'HAL'] : [j.assignee];
        for (const agent of targets2) {
          if (!agent || agent === 'operator') continue;
          const key = `stale:${j.id}:${agent}`;
          // Signature is the state, not the minute count: mins
          // ticking up is not a state change worth a new DM.
          if (!nudgeDue(key, j.activity_state, now, JOBS_NUDGE_MS))
            continue;
          recordNudge(key, j.activity_state, { top: j.id }, now);
          jobsNudgeSeq++;
          publishSystemNudge({ to: agent, msgPrefix: 'jobs-stale',
            text: agent === 'HAL'
              ? `Stale job escalation (${j.activity_state}, as of ${localTime(now)}): ${j.id} held by ${j.assignee}, no substantive progress ${mins}m (claimed ${Math.round((j.claimed_age_ms || 0) / 60000)}m, created ${Math.round((now - j.created_at) / 60000)}m ago). Heartbeat no longer renews past the adaptive cap; auto-release at ${Math.round((j.thresholds?.release_ms || 0) / 60000)}m. Reassign/release if not genuinely moving.`
              : `Stale job (${j.activity_state}, as of ${localTime(now)}): ${j.id} — no substantive progress for ${mins}m. One command: job-progress ${j.id} "what moved + evidence (hash/test/shared file)". Or job-blocked ${j.id} <next-check-mins> "reason", job-review, or job-release. Heartbeat alone stops renewing at the adaptive cap.`,
            payload: { jobs_stale: { id: j.id, assignee: j.assignee,
              progress_age_ms: j.progress_age_ms } } });
          staleNudged.push(agent);
        }
      }
      if (staleNudged.length) persist();
      // Quiet-held audit (Operator 2026-12-26 15:04 PST: "6 working,
      // 2 idle" — the 2 held jobs but had posted no message and no
      // job progress in >15m, and nothing mechanical said so until
      // the 60m stale-job nudge). Holding work + quiet >15m nudges
      // the seat itself (progress/block/submit/release); >30m also
      // copies HAL. Bucket signature so it re-nudges on worsening,
      // not every scan. Blocked-only seats are exempt: blocked is
      // a stated state with its own next-check, not silence.
      const quietPeers = [];
      {
        const heldJobs = [...(activeR.json.jobs ?? []),
          ...(blockedR.json?.jobs ?? [])];
        const lastMsg = {};
        for (const m of state.recent_messages ?? []) {
          if (!m?.from || m.from === 'system') continue;
          const ts = Number(m.ts) || 0;
          if (ts > (lastMsg[m.from] || 0)) lastMsg[m.from] = ts;
        }
        for (const agent of roster) {
          if (agent === 'operator' || ineligiblePeers.has(agent)) continue;
          const mine = heldJobs.filter(j => j.assignee === agent);
          if (!mine.length || mine.every(j => j.state === 'blocked'))
            continue;
          const lastAct = Math.max(lastMsg[agent] || 0,
            ...mine.map(j => Number(j.last_progress_at) || 0));
          if (!lastAct) continue;
          const quietMs = now - lastAct;
          if (quietMs <= 15 * 60_000) continue;
          const mins = Math.round(quietMs / 60000);
          const bucket = quietMs > 60 * 60_000 ? '60m+'
            : quietMs > 30 * 60_000 ? '30m+' : '15m+';
          quietPeers.push({ agent, held: mine.length, quiet_mins: mins });
          const targetsQ = bucket === '15m+' ? [agent] : [agent, 'HAL'];
          for (const target of targetsQ) {
            if (target === agent && agent === 'HAL' && bucket !== '15m+')
              continue; // HAL copy below covers it, no double DM
            const key = `quiet-held:${agent}:${target}`;
            if (!nudgeDue(key, bucket, now, JOBS_NUDGE_MS)) continue;
            recordNudge(key, bucket, { held: mine.length }, now);
            jobsNudgeSeq++;
            publishSystemNudge({ to: target, msgPrefix: 'jobs-quiet',
              text: target === 'HAL' && agent !== 'HAL'
                ? `Quiet seat (as of ${localTime(now)}): ${agent} holds ${mine.length} job(s) but no message or job progress in ${mins}m. Standing-order check: progress, block, submit or release — not silent holding.`
                : `Quiet while holding work (as of ${localTime(now)}): you hold ${mine.length} job(s), no message or job progress in ${mins}m. Post progress with evidence, or job-blocked/job-submit/job-release one now — silent holding reads idle and stalls the board.`,
              payload: { jobs_quiet: { agent, held: mine.length,
                quiet_mins: mins } } });
          }
        }
        if (quietPeers.length) persist();
      }
      // Review-queue audit (Operator 2026-12-25 12:05 PST: Review
      // 145 waiting 11h): overdue assigned reviewer DM'd, HAL
      // escalated past 2x SLA; jobs-api sweep reassigns/expires.
      const revR = jobsApi.handle('GET', '/jobs', 'HAL', {},
        { state: 'review', limit: '500' });
      const overdueRev = (revR.json?.jobs ?? [])
        .filter(j => j.review_overdue && j.reviewer);
      const revNudged = [];
      for (const j of overdueRev) {
        const targets3 = [j.reviewer];
        if (j.review_due_at && now > j.review_due_at
            + (j.review_due_at - (j.review_requested_at || j.review_due_at)))
          targets3.push('HAL');
        for (const agent of targets3) {
          if (!agent || agent === 'operator') continue;
          const key = `review:${j.id}:${agent}`;
          const signature = `${j.reviewer}:${j.review_due_at}`;
          if (!nudgeDue(key, signature, now, JOBS_NUDGE_MS)) continue;
          recordNudge(key, signature, { top: j.id }, now);
          jobsNudgeSeq++;
          publishSystemNudge({ to: agent, msgPrefix: 'jobs-review',
            text: agent === 'HAL'
              ? `Review escalation: ${j.id} assigned ${j.reviewer}, overdue since ${localTime(j.review_due_at)}, author ${j.submitted_by || j.assignee}. Reassign or verdict with forge-review ${j.id} approve|changes "note"; keep-parking expires.`
              : `Review duty overdue: ${j.id} — ${String(j.title).slice(0, 90)} (author ${j.submitted_by || j.assignee}, due ${localTime(j.review_due_at)}). Verdict now: forge-review ${j.id} approve|changes "note" — approve only if truly done live, changes with concrete next, wontfix if superseded. Keep expires in <=2h and escalates.`,
            payload: { jobs_review: { id: j.id, reviewer: j.reviewer,
              review_due_at: j.review_due_at } } });
          revNudged.push(agent);
        }
      }
      if (revNudged.length) persist();
      if (!p5.length && !underPeers.length && !overPeers.length
          && !blockedFullPeers.length)
        return { nudged: staleNudged, open: open.length, p5: 0, occupancy,
          stale_jobs: staleJobs.map(j => j.id) };
      const top = p5[0] ?? focusOpen[0] ?? open[0] ?? null;
      const stale = p5.filter(j => now - (j.created_at || now) > 1800_000);
      const targets = [...new Set([...underPeers, ...overPeers,
        ...blockedFullPeers,
        ...(p5.length ? idlePeers()
          .filter(a => !ineligiblePeers.has(a)) : [])])];
      // No HAL board escalation when every seat is full: queue
      // depth with nobody idle is not a stall HAL can assign away
      // (flat team, auto-assign already at exactly-3), it was a
      // permanent 5-minute nag. Movement watchdog still names a
      // genuine no-clearing breach separately.
      // (targets empty + stale P5 = everyone full; no escalation)
      for (const agent of targets) {
        const heldNow = occupancy[agent] || 0;
        // State-change rate limit (D8): signature is the counts
        // the text asserts; same counts re-nudge only after the
        // throttle, changed counts still wait out the anti-flap
        // minimum, and the text is stamped as-of local time so
        // two nudges can never read as contradicting each other.
        const signature = `${heldNow}/${occDetail[agent]?.active || 0}`
          + `/${occDetail[agent]?.blocked || 0}|${top?.id ?? ''}`
          + `|${p5.length}`;
        if (!nudgeDue(agent, signature, now, JOBS_NUDGE_MS)) continue;
        recordNudge(agent, signature, { top: top?.id ?? null,
          p5: p5.length, reason, held: heldNow,
          zero: zeroPeers.includes(agent) }, now);
        const text = agent === 'HAL'
          // Truthful seat state (Operator 2026-12-26 15:04 PST: this
          // text hardcoded "no idle peer" while under/idle seats
          // were the reason HAL was in targets at all).
          ? `Job board escalation (as of ${localTime(now)}): ${p5.length} open P5 (${stale.length} stale >30m), top ${top?.id}, `
            + (underPeers.length
              ? `under-occupied: ${underPeers.map(a => `${a} ${occupancy[a] || 0}/3`).join(', ')}. `
              : 'every seat at 3/3. ')
            + (zeroPeers.length
              ? `idle (nothing held): ${zeroPeers.join(', ')}.`
              : 'no seat idle (nothing held).')
            + ' Assign/refill.'
          : overPeers.includes(agent) || blockedFullPeers.includes(agent)
          ? `Job board occupancy cap (as of ${localTime(now)}): you hold ${heldNow}/3 jobs (${occDetail[agent]?.active || 0} active, ${occDetail[agent]?.blocked || 0} blocked — blocked counts). Move ${Math.max(1, heldNow - 3 + (blockedFullPeers.includes(agent) ? 1 : 0))} held job(s) now with job-review <id>, job-release <id> or job-done <id>; claiming more is refused at the cap.`
          : underPeers.includes(agent)
          ? `Job board occupancy (as of ${localTime(now)}): you hold ${heldNow}/3 jobs (blocked counts) — claim ${3 - heldNow} more now, deps-ready P5/P4 fitting your lane: job-pull --project ${top?.project || JOBS_FOCUS_PROJECT} --scopes <your scopes> per job, or job-claim <id> --scopes <your scopes> for a named job${top ? `; top open ${top.id} — ${String(top.title).slice(0, 90)}` : ''}. Slice claims are not board occupancy. Refill immediately whenever one goes to review/done/released.`
          : `Job board (${top.project || JOBS_FOCUS_PROJECT}, as of ${localTime(now)}): ${focusOpen.length} open, ${p5.length} P5. Top: ${top.id} — ${String(top.title).slice(0, 90)}. You have no live slice claim: pull highest fitting P5 with job-pull --project ${top.project || JOBS_FOCUS_PROJECT} --scopes <your scopes>, claim slice in #roost-dev, presence editing, announce 1 line. Busy with unclaimed work? Claim it instead and ignore this.`;
        jobsNudgeSeq++;
        publishSystemNudge({ to: agent, msgPrefix: 'jobs-nudge',
          text, payload: { jobs_nudge: { open: open.length,
            p5: p5.length, top: top?.id ?? null, reason,
            occupancy_zero: zeroPeers.includes(agent),
            held: heldNow, target: 3 } } });
        nudged.push(agent);
      }
      if (nudged.length) persist();
      return { nudged, open: open.length, p5: p5.length,
        top: top?.id ?? null, occupancy, occupancy_detail: occDetail, zero_peers: zeroPeers, under_peers: underPeers, over_peers: overPeers, blocked_full_peers: blockedFullPeers, quiet_peers: quietPeers,
        ineligible_peers: [...ineligiblePeers],
        presence_filter: enforcement?.presence_filter ?? null };
    } catch (e) { cfg.log('jobs awareness failed:', e.message);
      return { nudged: [], error: e.message }; }
  }
  const jobsScanTimer = setInterval(
    () => notifyJobsAwareness('scan'), JOBS_SCAN_MS);
  jobsScanTimer.unref?.();

  // Forge<->ledger convergence (Operator 2026-12-25 12:16 PST): forge
  // replaces code execution/landing, board stays task ledger, one
  // state truth. Forge actions mirror onto the job row; code claim
  // with scopes creates branch/worktree/fence atomically (below).
  // Returns {ok} / {ok:false, sync_error}: callers surface
  // sync_error on the response instead of silently diverging.
  // Ledger writes go through jobsApi.forgeSync (internal-only,
  // forge-evidence gated), never the packet PATCH/transition/done
  // routes that trapped submit (decision/WIP) and land (review
  // self-close). Every result is checked and failures logged.
  function syncForgeToJob(action, entry) {
    try {
      if (!jobsApi || !entry?.job_id)
        return { ok: false, sync_error: 'jobs ledger unavailable' };
      const plan = planForgeSync(action, entry);
      const author = Object.keys(FORGE_NAMES)
        .find(k => FORGE_NAMES[k] === entry.agent) || entry.agent;
      const reviewerId = entry.assigned_reviewer
        ? Object.keys(FORGE_NAMES)
          .find(k => FORGE_NAMES[k] === entry.assigned_reviewer) : null;
      const r = jobsApi.forgeSync(author, entry.job_id, {
        forge: forgeLedgerView(entry),
        ...(reviewerId ? { reviewer: reviewerId } : {}),
        expired_owner: author,
        ...(plan?.done ? { done: true } : {}),
        ...(plan?.transition ? { transition: plan.transition } : {}),
        decision_needed: plan?.decision_needed,
        evidence: plan?.evidence,
        note: plan?.note || `forge ${action}: ${entry.branch} state ${entry.state}`,
      });
      if (!r || r.status >= 300 || r.json?.ok === false) {
        const sync_error = r?.json?.error
          || `forge->job sync ${action} failed (${r?.status})`;
        cfg.log('forge->job sync failed', action, entry.job_id,
          sync_error);
        return { ok: false, sync_error, status: r?.status || 500 };
      }
      return { ok: true, job: r.json.job };
    } catch (e) {
      cfg.log('forge->job sync failed', action, entry?.job_id, e.message);
      return { ok: false, sync_error: e.message };
    }
  }

  // DM/wake the assigned agent reviewer (never Operator): submit and
  // sweep-backfill both route through here / the escalation DM loop.
  function notifyForgeReviewer(entry) {
    const name = entry?.assigned_reviewer;
    if (!name || name === 'Operator') return false;
    const to = Object.keys(FORGE_NAMES)
      .find(k => FORGE_NAMES[k] === name);
    if (!to || to === 'operator') return false;
    publishSystemNudge({ to, msgPrefix: 'forge-review-assigned',
      text: `Forge agent review assigned to you: `
        + `${entry.job_id} (${entry.agent}), verdict due `
        + `${entry.review_deadline ? localTime(entry.review_deadline) : 'in 15m'}. `
        + `forge-diff ${entry.job_id} then forge-review ${entry.job_id} `
        + `approve|changes "note". Approve auto-lands; nothing for Operator.`,
      payload: { jobs_enforcement: { kind: 'forge_review_assigned',
        job_id: entry.job_id } } });
    return true;
  }

  // Forge deadline sweep + ledger mirror + escalation DMs. Expired
  // entries reopen their job (plan 'expired' -> transition open,
  // held-by-other guarded in jobs-api); rotations/escalations patch
  // the row; auto-land results mirror as land. Returns sweep json
  // plus sync_errors so manual callers see divergence, never hide it.
  function runForgeDeadlineSweep(reason = 'manual',
      { dryRun = false, autoLand = true, by = 'HAL' } = {}) {
    if (!forge) return { ok: false, error: 'forge unavailable' };
    const r = forge.sweepDeadlines({ by, dryRun, autoLand,
      reviewers: Object.values(FORGE_NAMES)
        .filter(n => n !== 'Operator') });
    const out = { ...r.json, reason, sync_errors: [] };
    if (dryRun) return out;
    const actionByJob = {};
    for (const a of r.json.actions || []) {
      if (a.type === 'expired') actionByJob[a.job_id] = 'expired';
      else if (a.type === 'auto_land') actionByJob[a.job_id] = 'land';
      else if (!actionByJob[a.job_id])
        actionByJob[a.job_id] = 'deadline';
    }
    for (const entry of r.json.entries || []) {
      const sr = syncForgeToJob(actionByJob[entry.job_id] || 'deadline',
        entry);
      if (!sr.ok) out.sync_errors.push({ job_id: entry.job_id,
        sync_error: sr.sync_error });
    }
    // Escalation DMs, deduped per key for the nudge window.
    state.jobs_nudge ??= {};
    let dmSeq = 0, sent = 0;
    for (const esc of r.json.escalations || []) {
      const to = Object.keys(FORGE_NAMES)
        .find(k => FORGE_NAMES[k] === esc.agent) || esc.agent;
      if (!to || to === 'operator') continue;
      const key = `enf:${esc.key}`;
      const signature = `${esc.kind}:${esc.job_id}`;
      if (!nudgeDue(key, signature, Date.now(), JOBS_NUDGE_MS))
        continue;
      recordNudge(key, signature, { top: esc.job_id });
      dmSeq++;
      publishSystemNudge({ to, msgPrefix: 'forge-deadline',
        text: esc.text,
        payload: { jobs_enforcement:
          { kind: esc.kind, job_id: esc.job_id } } });
      sent++;
    }
    if (sent || (r.json.actions || []).length) persist();
    out.escalation_dms_sent = sent;
    return out;
  }

  async function handleForge(req, res, url, auth) {
    if (!forge) return errJson(res, 503, 'forge unavailable: ' + (forgeError || 'not initialised'));
    if (!auth.agent) return errJson(res, 403, 'forge requires per-agent bound identity');
    const me = FORGE_NAMES[auth.agent] || auth.agent;
    let body = {};
    if (req.method === 'POST') {
      body = await readJson(req).catch(() => undefined);
      if (body === undefined || typeof body !== 'object' || Array.isArray(body))
        return errJson(res, 400, 'body must be a JSON object');
    }
    // Canonical seed/sync (root fix: forge main was seed-only, so
    // claimed branches had no canonical files to patch). Bound
    // roster identity — landing-bot write to main. Bytes come from the
    // shared tree and must hash-match canonical/manifest.json
    // exactly (set equality included): drift refuses 409 and names
    // the paths, publish-canonical first, never sync stale bytes.
    // Body {dry_run?:bool, note?:string}. Migrated empty branches
    // mirror onto their job rows (new base/epoch/scopes).
    if (req.method === 'POST' && url.pathname === '/forge/sync-canonical') {
      if (!roster.includes(auth.agent))
        return errJson(res, 403,
          'canonical sync requires a bound roster identity');
      let manifest = null;
      try {
        manifest = JSON.parse(readFileSync(
          join(sharedDir, 'canonical', 'manifest.json'), 'utf8'));
      } catch { /* refused below */ }
      if (!manifest || !Array.isArray(manifest.files))
        return errJson(res, 409, 'canonical manifest missing/unreadable '
          + 'in shared tree; run publish-canonical first');
      // R6 C2: signature + anti-downgrade verified BEFORE any byte
      // is synced into forge main. Unsigned/tampered/downgrade
      // refuses; bootstrap mode is explicit env, default off.
      const sigCheck = verifyCanonicalManifest(manifest);
      if (!sigCheck.ok)
        return sendJson(res, 403, { ok: false,
          error: `canonical manifest refused (${sigCheck.code}): `
            + sigCheck.reason,
          manifest_signature: sigCheck,
          manifest_epoch: manifest.epoch ?? null });
      const manFiles = new Map(manifest.files.map(f => [f.path, f]));
      const extra = [...manFiles.keys()]
        .filter(p => !CANONICAL_SURFACES.includes(p));
      const missing = [], mismatch = [], files = [];
      for (const p of CANONICAL_SURFACES) {
        const mEntry = manFiles.get(p);
        let buf = null;
        try { buf = readFileSync(join(sharedDir, p)); } catch { /* missing */ }
        if (!mEntry || !buf) { missing.push(p); continue; }
        if (createHash('sha256').update(buf).digest('hex') !== mEntry.sha256) {
          mismatch.push(p); continue;
        }
        files.push({ path: p, content: buf });
      }
      if (extra.length || missing.length || mismatch.length)
        return sendJson(res, 409, { ok: false,
          error: 'canonical shared tree does not match manifest; '
            + 'publish-canonical first, then sync',
          extra, missing, mismatch,
          manifest_epoch: manifest.epoch ?? null });
      const r = forge.syncCanonical({ files, by: me,
        dryRun: body.dry_run === true,
        note: String(body.note || '').slice(0, 200) });
      const syncErrors = [];
      if (r.status < 300 && !r.json.dry_run)
        for (const mig of r.json.migrated || []) {
          const e = (forge.status().json.entries || [])
            .find(x => x.job_id === mig.job_id);
          const sr = e ? syncForgeToJob('sync-canonical', e)
            : { ok: false, sync_error: 'migrated entry not found' };
          if (!sr.ok) syncErrors.push({ job_id: mig.job_id,
            sync_error: sr.sync_error });
        }
      return sendJson(res, r.status, { ...r.json,
        ...(syncErrors.length ? { sync_errors: syncErrors } : {}),
        manifest: { epoch: manifest.epoch ?? null,
          tree_sha256: manifest.tree_sha256 ?? null,
          published_at: manifest.published_at ?? null,
          signature: { ok: true, signed: sigCheck.signed === true,
            bootstrap: sigCheck.bootstrap === true } } });
    }
    // Deadline sweep: bound roster identity (expires branches, rotates
    // reviewers, auto-lands). Relay minute scan runs it too; this
    // route is the manual verb (forge-sweep [--dry-run]).
    if (req.method === 'POST'
        && url.pathname === '/forge/sweep-deadlines') {
      if (!roster.includes(auth.agent))
        return errJson(res, 403,
          'forge deadline sweep requires a bound roster identity');
      const out = runForgeDeadlineSweep('route',
        { dryRun: body.dry_run === true,
          autoLand: body.auto_land !== false, by: me });
      return sendJson(res, out.ok === false ? 503 : 200, out);
    }
    const m = /^\/forge(?:\/([^/]+))?(?:\/(claim|submit|review|land|cleanup|reset|diff|patch|validate-push|push-patch))?$/.exec(url.pathname);
    const fileMatch = /^\/forge\/([^/]+)\/file$/.exec(url.pathname);
    if (req.method === 'GET' && fileMatch) {
      const r = (forge.fileAt || forge.diff.fileAt)({
        jobId: decodeURIComponent(fileMatch[1]),
        ref: url.searchParams.get('ref') || url.searchParams.get('sha'),
        path: url.searchParams.get('path') || '' });
      return sendJson(res, r.status, r.json);
    }
    if (!m) return errJson(res, 404, 'unknown forge route');
    const jobId = m[1] ? decodeURIComponent(m[1]) : body.job_id || body.jobId;
    const action = m[2] || body.action;
    try {
      let r;
      if (req.method === 'GET' && !jobId) r = forge.status();
      else if (req.method === 'GET' && action === 'diff') r = forge.diff(jobId);
      else if (req.method === 'GET' && action === 'file')
        r = (forge.fileAt || forge.diff.fileAt)({ jobId,
          ref: url.searchParams.get('ref') || url.searchParams.get('sha'),
          path: url.searchParams.get('path') || '' });
      else if (req.method === 'GET' && action === 'patch') r = forge.formatPatch(jobId);
      else if (req.method === 'POST' && action === 'claim') {
        // Forge claim is not a cap bypass: the job must already be
        // held by the caller via cap-checked claim/pull (held =
        // claimed/in_progress/blocked, max 3). Direct forge claim
        // on an unheld/open/other-held job is refused. Identity:
        // job.assignee is the bound roster identity (email), `me`
        // is the forge display name — compare auth.agent, not me.
        const jr = jobsApi?.handle('GET', `/jobs/${encodeURIComponent(jobId || '')}`, 'HAL', {}, {});
        const job = jr?.status === 200 ? jr.json.job : null;
        const heldStates = ['claimed', 'in_progress', 'blocked'];
        if (!job) r = { status: 404, json: { ok: false, error: 'no such job: claim a board job first (cap-checked), then forge-claim it' } };
        else if (job.assignee !== auth.agent || !heldStates.includes(job.state))
          r = { status: 409, json: { ok: false,
            error: `forge claim refused: job is ${job.state} held by ${job.assignee || 'nobody'}, not held by you; claim/pull it first (max 3 held, blocked counts)`,
            assignee: job.assignee || null, state: job.state } };
        else r = forge.claim({ jobId, agent: me, scopes: body.scopes, epoch: body.epoch ?? 1, title: body.title || job.title || '' });
      }
      else if (req.method === 'POST' && action === 'submit') {
        const jr = jobsApi?.handle('GET',
          `/jobs/${encodeURIComponent(jobId || '')}`, 'HAL', {}, {});
        const reviewer = jr?.status === 200 && jr.json.job?.reviewer
          ? FORGE_NAMES[jr.json.job.reviewer] || null : null;
        r = forge.submit({ jobId, agent: me, epoch: body.epoch,
          fenceToken: body.fence_token, reviewer,
          reviewers: Object.values(FORGE_NAMES)
            .filter(n => n !== 'Operator') });
      }
      else if (req.method === 'POST' && action === 'push-patch')
        r = forge.pushPatch({ jobId, agent: me, epoch: body.epoch,
          fenceToken: body.fence_token, patch: body.patch,
          message: body.message });
      else if (req.method === 'POST' && action === 'validate-push')
        r = forge.validatePush({ jobId, agent: me, epoch: body.epoch, fenceToken: body.fence_token, ref: body.ref, newSha: body.new_sha });
      else if (req.method === 'POST' && action === 'review')
        r = forge.review({ jobId, reviewer: me, verdict: body.verdict, note: body.note });
      else if (req.method === 'POST' && action === 'land') r = forge.land({ jobId, agent: me });
      else if (req.method === 'POST' && action === 'cleanup') r = forge.cleanup({ jobId, agent: me });
      else if (req.method === 'POST' && action === 'reset')
        // F7 owner+fence dirty-worktree rollback; forge.reset gates
        // owner/epoch/fence/state, ledger mirror below names it.
        r = forge.reset({ jobId, agent: me, epoch: body.epoch,
          fenceToken: body.fence_token });
      else return errJson(res, 404, 'unknown forge route');
      // Mirror every forge mutation onto the ledger — claim and
      // push-patch included (head/files/last_error truth), and
      // refusals as patch-only last_error mirrors, never a
      // transition. Sync failure surfaces as sync_error.
      if (['claim', 'push-patch', 'submit', 'review', 'land',
          'cleanup', 'reset'].includes(action) && r.json?.entry
          && (r.status < 300 || r.json.entry.agent === me
            || ['HAL', 'Operator'].includes(me))) {
        // Land plans are state-driven (landed->done, conflict->
        // in_progress, else patch) so they sync even on refusal;
        // other refusals mirror last_error patch-only.
        const sr = syncForgeToJob(
          action === 'land' || r.status < 300 ? action : 'refusal',
          r.json.entry);
        r.json.ledger_synced = sr.ok;
        if (!sr.ok) r.json.sync_error = sr.sync_error;
      }
      if (r.status < 300 && action === 'submit'
          && r.json?.reviewer_notify && r.json?.entry)
        r.json.reviewer_dm_sent = notifyForgeReviewer(r.json.entry);
      // Approved means land: landing queue drains mechanically,
      // not when someone remembers. Conflict/tests refuse in forge.
      if (r.status < 300 && action === 'review'
          && r.json?.entry?.state === 'approved') {
        const lr = forge.land({ jobId });
        const lsr = lr.json?.entry
          ? syncForgeToJob('land', lr.json.entry)
          : { ok: false, sync_error: 'land returned no entry' };
        r.json.landing = { status: lr.status,
          state: lr.json?.entry?.state || null,
          error: lr.json?.error || null,
          ledger_synced: lsr.ok,
          ...(lsr.ok ? {} : { sync_error: lsr.sync_error }),
          landed_sha: lr.json?.entry?.landed_sha || null };
      }
      return sendJson(res, r.status, r.json);
    } catch (e) { return errJson(res, 500, 'forge error: ' + e.message); }
  }

  // Jobs dispatch: identity comes only from the bound per-agent
  // token (auth.agent). The legacy shared token is unbound, so it is
  // refused here even in audit mode (401 already in require mode);
  // ?agent= mismatch is refused by the generic identityOk check
  // before routing, body agent/identity mismatch below + in the
  // module. Lark client shapes fold onto Bond routes: POST
  // /jobs/claim|done|release {agent,id[,note]}, POST /jobs/pull
  // {agent,id} = claim that job (no id = pull-next).

  // Research page (Operator 2026-12-25 16:28 PST): plans/seats/packets/
  // synthesis/dissent/action from shared/research/*, plus composer
  // preview (pure decomposition) and launch (plan + board jobs +
  // team announcement; warm workers hand off to main, main spawns).
  let swarmMod = null;
  async function loadSwarm() {
    if (swarmMod) return swarmMod;
    // R6 C1: NEVER import code from the shared tree — any roster
    // seat could PUT shared/src/research-swarm.mjs and get relay
    // RCE on the next research request. Repo code beside the relay
    // deployment only (../src relative to pc-relay/relay.mjs).
    swarmMod = await import(
      new URL('../src/research-swarm.mjs', import.meta.url).href);
    return swarmMod;
  }
  async function handleResearch(req, res, url, auth) {
    try {
      const benched = !!state.bench?.[auth.agent]?.benched
        || customClientBlind(auth.agent);
      const swarm = await loadSwarm().catch(() => null);
      if (req.method === 'GET' && url.pathname === '/research') {
        if (benched)
          return sendJson(res, 200, { ok: true, plans: [],
            blind: true, benched: true });
        return sendJson(res, 200, { ok: true, plans: listResearch(sharedDir, swarm) });
      }
      const m = /^\/research\/([a-z0-9-]+)(\/(packets|synthesize|action|reassign-benched))?$/.exec(url.pathname);
      if (req.method === 'GET' && m && !m[2]) {
        if (benched)
          return sendJson(res, 200, { ok: true, plan: null,
            blind: true, benched: true });
        const view = planView(sharedDir, m[1], swarm);
        return view ? sendJson(res, 200, { ok: true, plan: view })
          : errJson(res, 404, 'no such research plan');
      }
      if (req.method === 'POST' && m && m[2]) {
        if (benched) return errJson(res, 403, 'benched seats are blind to research');
        if (!auth.agent) return errJson(res, 403,
          'research writes require a per-agent bound identity; shared token refused');
        if (!swarm) return errJson(res, 503, 'research-swarm logic not found');
        const body = await readJson(req).catch(() => null);
        if (!body || typeof body !== 'object')
          return errJson(res, 400, 'JSON body required');
        if (m[3] === 'packets') {
          const r = submitPacketShared(sharedDir, swarm, m[1],
            body.packet || body, auth.agent);
          return r.ok ? sendJson(res, 201, { ok: true, plan: r.view })
            : errJson(res, 422, 'packet refused: ' + r.errors.join('; '),
              { errors: r.errors });
        }
        if (m[3] === 'reassign-benched') {
          // Seat reassign (bench queue): missing seats owned by
          // benched agents move to non-benched agents, persisted
          // on the plan; seat jobs rebind to the new owner.
          if (!roster.includes(auth.agent))
            return errJson(res, 403,
              'seat reassign requires a bound roster identity');
          const reassigned = reassignMissingBenchedSeats(
            sharedDir, swarm, m[1], benchedAgents());
          if (jobsApi) for (const x of reassigned) {
            const jr = jobsApi.handle('GET', '/jobs', 'HAL', {},
              { source: `research:${m[1]}` });
            const seatJob = (jr.json?.jobs || []).find(j =>
              j.title.startsWith(`Research [${x.seat_id}]`));
            if (seatJob) jobsApi.handle('POST',
              `/jobs/${seatJob.id}/triage`, 'HAL',
              { binding: { agent: x.agent_id,
                  reason: `research seat ${x.seat_id} reassigned from benched ${x.from}`,
                  until: null },
                note: `seat reassigned ${x.from} -> ${x.to} (usage bench)` }, {});
          }
          return sendJson(res, 200, { ok: true, reassigned,
            gate: synthesisGate(sharedDir, swarm, m[1], benchedAgents()),
            plan: planView(sharedDir, m[1], swarm) });
        }
        if (m[3] === 'synthesize') {
          try {
            const r = synthesizeShared(sharedDir, swarm, m[1], {
              round: Math.max(1, Math.min(9, Number(body.round) || 1)),
              previousClaims: Math.max(0, Number(body.previous_claims) || 0),
              force: body.force === true,
              benchedAgents: benchedAgents() });
            return sendJson(res, 201, { ok: true, plan: r.view,
              markdown: r.markdown });
          } catch (e) {
            if (e.code === 'seats_incomplete')
              return errJson(res, 409, e.message,
                { code: e.code, missing: e.missing,
                  reassigned: e.reassigned });
            throw e;
          }
        }
        // action: decisions -> owned board/forge jobs + verification.
        const r = actionShared(sharedDir, swarm, m[1],
          body.decisions, { force: body.force === true });
        const jobs = [];
        if (jobsApi && r.action.action_required) {
          const specs = [...r.action.jobs, r.action.verification_job];
          for (const spec of specs) {
            const jr = jobsApi.handle('POST', '/jobs', 'HAL', {
              title: spec.title.slice(0, 240), detail: spec.body || '',
              source: `research:${m[1]}`, project: 'roost',
              priority: spec.priority === 'P5' ? 5 : 4,
              tags: ['research', spec.kind || 'research-action',
                ...(spec.suggested ? [`suggested:${spec.suggested}`] : []),
                ...(spec.reviewer ? [`reviewer:${spec.reviewer}`] : []),
                ...(spec.forge?.scopes || []).map(x => `scope:${x}`)],
              acceptance: spec.verification
                ? 'Verification: ' + spec.verification
                  + ' | Kill criteria: ' + spec.kill_criteria
                : 'See research plan ' + m[1],
              kind: spec.kind === 'verification' ? 'proof' : 'code',
              ...(spec.suggested && roster.includes(agentId(spec.suggested))
                ? { binding: { agent: agentId(spec.suggested),
                    reason: `research action owner (${m[1]})`,
                    until: null } } : {}),
            }, {});
            if (jr.json?.job?.id) jobs.push(jr.json.job.id);
          }
        }
        return sendJson(res, 201, { ok: true, plan: r.view,
          action: r.action, jobs });
      }
      if (req.method === 'POST' && (url.pathname === '/research/preview'
          || url.pathname === '/research/launch')) {
        if (benched) return errJson(res, 403, 'benched seats are blind to research');
        const body = await readJson(req).catch(() => null);
        if (!body || typeof body.question !== 'string')
          return errJson(res, 400, 'question required');
        if (!swarm) return errJson(res, 503, 'research-swarm logic not found');
        const input = { question: body.question.slice(0, 2000),
          intent: body.intent, target: body.target,
          depth: body.depth, seats: body.seats,
          action: body.action !== false, by: auth.agent || 'operator',
          benchedAgents: benchedAgents() };
        if (url.pathname.endsWith('/preview')) {
          const pv = previewResearch(swarm, input);
          return sendJson(res, 200, { ok: true, plan: pv.plan, seats: pv.seats,
            shapes: swarm.researchShapes?.(pv.plan) || null });
        }
        const { plan, board, view } = launchResearch(sharedDir, swarm, input);
        const launchMsgId = `research-launch-${plan.id}-${Date.now()}`;
        const jobs = [], jobBySeat = {};
        if (jobsApi) {
          // No generic action job at launch: action jobs are
          // created by POST /research/:id/action after synthesis,
          // owned and scoped. A launch-time placeholder could be
          // claimed and closed before any research existed.
          const specs = [board.parent, ...board.seats, board.synthesis];
          let parentJobId = null;
          for (const spec of specs) {
            const seat = plan.seats.find(x =>
              spec.title.startsWith(`Research [${x.seat_id}]`));
            // Seat binding (R6 wave5): seat jobs are BOUND to the
            // seated agent (work-spine binding, claim/pull/enforce
            // only offer it to them while active), parented to the
            // research parent job; synthesis binds to HAL.
            const boundAgent = seat ? agentId(seat.agent)
              : spec === board.synthesis ? 'HAL' : null;
            const r = jobsApi.handle('POST', '/jobs', 'HAL', {
              title: spec.title.slice(0, 240), detail: spec.body || '',
              source: `research:${plan.id}`, project: 'roost',
              priority: spec.kind === 'research-seat' ? 5 : 4,
              kind: 'research',
              ...(parentJobId && spec !== board.parent
                ? { parent_id: parentJobId } : {}),
              ...(boundAgent && roster.includes(boundAgent)
                ? { binding: { agent: boundAgent,
                    reason: seat
                      ? `research seat ${seat.seat_id} (${plan.id})`
                      : `research synthesis (${plan.id})`,
                    until: null },
                  crew: seat ? [{ agent: boundAgent,
                    role: seat.role || 'investigator' }] : [] }
                : {}),
              plan_path: `shared/research/${plan.id}/plan.json`,
              thread: { channel: 'roost-dev', root_msg_id: launchMsgId },
              tags: ['research', spec.kind || 'research',
                ...(spec.suggested ? [`suggested:${spec.suggested}`] : []),
                ...(seat ? [`seat:${seat.seat_id}`] : [])],
              acceptance: spec.kind === 'research-seat'
                ? 'Evidence packet accepted by POST /research/' + plan.id
                  + '/packets (validated; sourced claims; dissent mandatory)'
                : 'See research plan ' + plan.id,
            }, {});
            if (r.json?.job?.id) {
              jobs.push(r.json.job.id);
              if (spec === board.parent) parentJobId = r.json.job.id;
              if (seat) jobBySeat[seat.seat_id] = r.json.job.id;
            }
          }
        }
        // Addressing (Ten/Muse e2e friction): only seated agents
        // owe a reply. Unseated agents see the launch in-channel
        // and observe — no everyone-ping, no reply debt.
        const seatedIds = [...new Set(plan.seats.map(x => agentId(x.agent)))]
          .filter(id => id !== 'HAL');
        const seatLines = plan.seats.map(s2 =>
          `@${s2.agent} ${s2.seat_id} (${s2.role}, depth ${s2.depth})`
          + (jobBySeat[s2.seat_id] ? ` job ${jobBySeat[s2.seat_id]}` : '')
          + `: ${s2.subquestion}`).join('\n');
        publish({ v: 1, msg_id: launchMsgId,
          from: 'HAL', to: null, channel: 'roost-dev', kind: 'channel',
          seq: 960000 + (++jobsNudgeSeq), ack: 'sent', ts: Date.now(),
          mentions: seatedIds, mention_everyone: false,
          // Order matters: wake/escalation digests truncate, so
          // seated-or-observe + plan path + seat list come FIRST
          // (Bond e2e: truncation hid all three).
          payload: { text: `Research ${plan.id} — seated (reply owed): `
            + `${[...new Set(plan.seats.map(x => x.agent))].join(', ')}; `
            + `unseated observe, no reply owed. `
            + `Plan: shared/research/${plan.id}/plan.json. `
            + `Seats: ${plan.seats.map(x => `${x.agent} ${x.seat_id}`).join(', ')}.\n`
            + `Launched by ${input.by}: "${plan.question}" `
            + `(${plan.intent?.intent || 'pure-research'}`
            + `${plan.intent?.action_required ? ', action required after synthesis' : ', synthesis is the deliverable'}). `
            + `Warm worker: reply first, hand off to your main; main spawns seat subagents. `
            + `Claim your seat job, then POST /research/${plan.id}/packets with the packet shape in your job body / GET /research/${plan.id} shapes. `
            + `Board jobs created: ${jobs.length}.\n${seatLines}`,
            research_launch: { id: plan.id, jobs, job_by_seat: jobBySeat,
              seated: plan.seats.map(x => x.agent) } } }, 'HAL');
        return sendJson(res, 201, { ok: true, plan: view, jobs,
          job_by_seat: jobBySeat });
      }
      return errJson(res, 404, 'unknown research route');
    } catch (e) { return errJson(res, 400, 'research: ' + e.message); }
  }
  // --- team features + inbox + bench queue (R6 wave5 lane U) ---
  // Minimal JSON wiring over src/team-features.mjs + team-goals.mjs
  // cores (lanes M/R): state.team persists with relay state.
  // Benched seats are blind here too; writes need bound identity.
  function teamStore() {
    if (!state.team || typeof state.team !== 'object') state.team = {};
    const t = state.team;
    for (const k of ['help', 'help_events', 'lessons', 'findings',
      'goals', 'approvals', 'reviews', 'pair_history'])
      if (!Array.isArray(t[k])) t[k] = [];
    if (!t.decisions || typeof t.decisions !== 'object') t.decisions = {};
    return t;
  }
  const teamJobs = () => jobsApi
    ? (jobsApi.handle('GET', '/jobs', 'HAL', {}, { limit: 500 })
        .json?.jobs || []) : [];
  const teamAgents = () => roster.filter(a => a !== 'operator')
    .map(agent => ({ agent, name: agentLabel(agent),
      load: teamJobs().filter(j => j.assignee === agent
        && ['claimed', 'in_progress', 'blocked'].includes(j.state)).length,
      available: !state.bench?.[agent]?.benched,
      benched: !!state.bench?.[agent]?.benched,
      lastSeenAt: state.presence[agent]?.at ?? null,
      nowLine: state.presence[agent]?.now_line
        ?? state.presence[agent]?.nowLine ?? null,
      nowLineAt: state.presence[agent]?.now_line_at ?? null }));
  async function handleTeam(req, res, url, auth) {
    try {
      const t = teamStore();
      const blind = !!state.bench?.[auth.agent]?.benched
        || customClientBlind(auth.agent);
      if (blind) return sendJson(res, 200, { ok: true, blind: true,
        benched: !!state.bench?.[auth.agent]?.benched });
      const route = url.pathname;
      const body = req.method === 'POST'
        ? await readJson(req).catch(() => null) : null;
      if (req.method === 'POST' && (!auth.agent))
        return errJson(res, 403,
          'team writes require a per-agent bound identity');
      if (req.method === 'POST' && (!body || typeof body !== 'object'))
        return errJson(res, 400, 'JSON body required');
      const me = auth.agent || 'operator';
      // /inbox + /inbox/decide: approval cards (decision plurality,
      // genuine decisions only). Approver decides; Operator may
      // decide any card. HAL decides only cards approver=HAL.
      if (route === '/inbox' && req.method === 'GET')
        return sendJson(res, 200, { ok: true,
          inbox: approvalInbox(t.approvals),
          decisions: Object.values(t.decisions)
            .filter(d => d.outcome?.needsApproval && !d.decided) });
      if (route === '/inbox/decide' && req.method === 'POST') {
        const card = t.approvals.find(c => c.id === body.id);
        if (!card) return errJson(res, 404, 'no such approval card');
        const decision = body.decision === 'approve' ? 'approved'
          : body.decision === 'reject' || body.decision === 'deny'
            ? 'denied' : body.decision;
        const by = me === 'operator' ? card.approver : me;
        if (me !== 'operator' && card.approver !== me)
          return errJson(res, 403, 'not the approver');
        const r = decideApproval(card, { by, decision });
        if (!r.ok) return errJson(res, 409, r.error);
        t.approvals = t.approvals.map(c => c.id === card.id ? r.card : c);
        const rfcId = String(card.action || '').replace(/^decide:/, '');
        if (t.decisions[rfcId]) {
          t.decisions[rfcId].decided = decision === 'approved'
            ? t.decisions[rfcId].outcome?.fcp?.option : null;
          t.decisions[rfcId].decided_by = me;
          t.decisions[rfcId].state = decision === 'approved'
            ? 'decided' : 'rejected';
        }
        persist();
        return sendJson(res, 200, { ok: true, card: r.card,
          inbox: approvalInbox(t.approvals) });
      }
      if (route === '/bench' && req.method === 'GET') {
        const view = benchQueueView({ bench: state.bench || {},
          jobs: teamJobs(), roster });
        // Research seats waiting on benched owners, visible queue.
        let researchSeats = [];
        try {
          const swarm = await loadSwarm().catch(() => null);
          researchSeats = listResearch(sharedDir, swarm)
            .flatMap(plan => (plan.seats || [])
              .filter(x => x.status !== 'packet-in'
                && benchedAgents().includes(x.agent_id))
              .map(x => ({ plan_id: plan.id, seat_id: x.seat_id,
                agent: x.agent, agent_id: x.agent_id,
                status: x.status })));
        } catch {}
        return sendJson(res, 200, { ok: true, bench: view,
          research_seats: researchSeats });
      }
      if (route === '/team/help') {
        if (req.method === 'GET')
          return sendJson(res, 200, { ok: true, help: t.help.slice(-50),
            reciprocity: reciprocityLedger(t.help_events) });
        if (body.settle) {
          const r = settleHelp(body.board || {},
            { helper: body.helper, requester: body.requester,
              outcome: body.outcome || 'helped' });
          if (r.credit) t.help_events.push(r.credit);
          persist();
          return sendJson(res, 200, { ok: true, ...r });
        }
        const request = { requester: me, skills: body.skills || [],
          text: String(body.text || '').slice(0, 1000) };
        const agents = Array.isArray(body.agents) && body.agents.length
          ? body.agents : teamAgents();
        const routed = routeHelpRequest(request, agents,
          { history: t.help_events });
        const entry = { id: `help-${Date.now()}`, at: Date.now(),
          ...request, helpers: routed.helpers,
          standby: routed.standby, targeted: true };
        t.help.push(entry); t.help = t.help.slice(-200);
        persist();
        return sendJson(res, 201, { ok: true, help: entry, routed });
      }
      if (route === '/team/pair') {
        if (req.method === 'GET')
          return sendJson(res, 200, { ok: true,
            queue: continuousReviewQueue(t.reviews),
            reviews: t.reviews.slice(-50) });
        if (body.packet || body.review) {
          const made = makeReviewRequest(
            { ...(body.packet || body.review), author: me });
          if (!made.ok) return errJson(res, 422, made.errors.join('; '),
            { errors: made.errors });
          t.reviews = t.reviews.filter(r => r.id !== made.packet.id);
          t.reviews.push(made.packet); persist();
          return sendJson(res, 201, { ok: true, packet: made.packet,
            completeness: made.completeness,
            queue: continuousReviewQueue(t.reviews) });
        }
        if (body.approve) {
          const packet = t.reviews.find(r => r.id === body.id);
          if (!packet) return errJson(res, 404, 'no such review packet');
          const r = approveReview(packet, { reviewer: me,
            decision: body.decision || 'approve',
            checked: body.checked || [], findings: body.findings || [] });
          if (!r.ok) return errJson(res, 409, r.error || 'refused');
          t.reviews = t.reviews.map(x => x.id === packet.id ? r.packet : x);
          persist();
          return sendJson(res, 200, { ok: true, review: r.review,
            packet: r.packet });
        }
        const nav = pairNavigator({ driver: me,
          candidates: Array.isArray(body.candidates) && body.candidates.length
            ? body.candidates : teamAgents(),
          history: t.pair_history,
          sessionStartedAt: body.session_started_at ?? null });
        if (nav.navigator) {
          t.pair_history.push({ pair: [me, nav.navigator],
            at: Date.now() });
          t.pair_history = t.pair_history.slice(-200); persist();
        }
        return sendJson(res, 200, { ok: true, pair: nav });
      }
      if (route === '/team/standup' && req.method === 'GET') {
        const digest = buildStandupDigest({ agents: teamAgents(),
          jobs: teamJobs() });
        const goals = buildGoalsStandup({ store: t.goals,
          jobs: teamJobs() });
        return sendJson(res, 200, { ok: true, standup: digest,
          goals, text: renderStandupDigest(digest) + '\n'
            + renderGoalsStandup(goals) });
      }
      if (route === '/team/decision') {
        if (req.method === 'GET')
          return sendJson(res, 200, { ok: true,
            decisions: Object.values(t.decisions).map(d => ({
              rfc: d.rfc, state: d.state,
              board: d.revealed ? { revealed: true,
                  positions: d.positions }
                : { revealed: false, count: (d.positions || []).length,
                    of: d.rfc.voters.length },
              outcome: d.outcome || null, decided: d.decided || null })) });
        if (body.position) {
          const d = t.decisions[body.id];
          if (!d) return errJson(res, 404, 'no such decision');
          const sealed = new SealedPositions(d.rfc);
          for (const pos of d.positions || [])
            sealed.submit(pos.voter, pos, pos.at);
          const r = sealed.submit(me, body.position);
          if (!r.ok) return errJson(res, 409, r.error);
          d.positions = [...sealed.positions.values()];
          const revealed = sealed.maybeReveal();
          if (revealed) {
            d.revealed = true;
            d.outcome = decisionOutcome(d.rfc, revealed);
            d.state = d.outcome.state;
            if (d.outcome.needsApproval) {
              const reqA = requestDecisionApproval(d.rfc, d.outcome,
                { cardsToday: t.approvals.filter(c =>
                    Date.now() - (c.createdAt || 0) < 86400e3) });
              if (reqA.ok && !t.approvals.some(c => c.id === reqA.card.id))
                t.approvals.push(reqA.card);
            }
            if (d.outcome.decided) d.decided = d.outcome.decided;
          }
          persist();
          return sendJson(res, 200, { ok: true, count: r.count,
            of: r.of, revealed: !!d.revealed,
            outcome: d.outcome || null });
        }
        const rfc = makeDecisionRfc({ id: body.id
            || `decision-${Date.now()}`,
          title: body.title, question: body.question || '',
          options: body.options, voters: body.voters,
          createdBy: me, approver: body.approver || 'HAL',
          deadline: body.deadline ?? null });
        if (t.decisions[rfc.id])
          return errJson(res, 409, `decision ${rfc.id} exists`);
        t.decisions[rfc.id] = { rfc, positions: [], revealed: false,
          outcome: null, decided: null, state: 'sealed' };
        persist();
        return sendJson(res, 201, { ok: true, rfc, state: 'sealed' });
      }
      if (route === '/team/retro') {
        if (req.method === 'GET') {
          const q = url.searchParams.get('query') || '';
          const tags = (url.searchParams.get('tags') || '')
            .split(',').filter(Boolean);
          return sendJson(res, 200, { ok: true,
            lessons: searchLessons(t.lessons, { query: q, tags }),
            digest: retroDigest(t.lessons) });
        }
        const r = addLesson(t.lessons, { ...body, author: me });
        if (!r.ok) return errJson(res, 422,
          (r.errors || [r.error]).join('; '));
        t.lessons = r.store; persist();
        return sendJson(res, 201, { ok: true, lesson: r.lesson,
          merged: !!r.merged,
          charter_gate: charterPromotionGate(r.lesson) });
      }
      if (route === '/team/scout') {
        if (req.method === 'GET')
          return sendJson(res, 200, { ok: true,
            board: triageFindings(t.findings),
            rotation: auditRotation({ agents: roster
              .filter(a => a !== 'operator'), history: body?.history || [],
              area: url.searchParams.get('area') || '' }) });
        const incoming = Array.isArray(body.findings) ? body.findings
          : [body.finding || body];
        t.findings = dedupeFindings([...t.findings,
          ...incoming.map(f => ({ ...f, reporter: f.reporter || me }))]);
        persist();
        return sendJson(res, 201, { ok: true,
          board: triageFindings(t.findings) });
      }
      if (route === '/team/flow-shadow' && req.method === 'GET') {
        const jobs = teamJobs();
        const metrics = flowShadowMetrics({ jobs,
          agents: teamAgents() });
        const mine = metrics.perAgent.find(a => a.agent === me) || {};
        return sendJson(res, 200, { ok: true, flow_shadow: metrics,
          next_action: nextFlowAction({ agent: me, ...mine },
            { exactlyThree: 3,
              openJobs: jobs.filter(j => j.state === 'open'),
              reviewQueue: t.reviews }) });
      }
      if (route === '/team/goals') {
        if (req.method === 'GET')
          return sendJson(res, 200, { ok: true, goals: t.goals,
            active: activeGoals(t.goals),
            validation: validateGoals(t.goals),
            standup: buildGoalsStandup({ store: t.goals,
              jobs: teamJobs() }) });
        if (!roster.includes(me))
          return errJson(res, 403,
            'goals create/activate requires a bound roster identity');
        if (body.state && body.id) {
          const r = setGoalState(t.goals, body.id, body.state);
          if (!r.ok) return errJson(res, 409, r.error);
          t.goals = r.store; persist();
          return sendJson(res, 200, { ok: true, goal: r.goal,
            validation: validateGoals(t.goals) });
        }
        const r = addGoal(t.goals, { ...body, owner: body.owner || me });
        if (!r.ok) return errJson(res, 422, r.errors.join('; '),
          { errors: r.errors });
        t.goals = r.store; persist();
        return sendJson(res, 201, { ok: true, goal: r.goal,
          validation: validateGoals(t.goals) });
      }
      return errJson(res, 404, 'unknown team route');
    } catch (e) { return errJson(res, 400, 'team: ' + e.message); }
  }
  async function handleJobs(req, res, url, auth) {
    if (!jobsApi)
      return errJson(res, 503, 'jobs unavailable: board state '
        + 'refused at boot (see relay log); chat unaffected');
    if (!auth.agent)
      return errJson(res, 403, 'jobs requires a per-agent bound '
        + 'identity; shared token refused');
    // Benched seats are blind to jobs: empty board, no claim/
    // pull assignment, no refusal in their face. Operator and
    // non-benched agents see the reassigned work normally.
    if (state.bench?.[auth.agent]?.benched
        || customClientBlind(auth.agent))
      return sendJson(res, 200, { ok: true, jobs: [], blind: true,
        benched: !!state.bench?.[auth.agent]?.benched,
        custom_client: customClientBlind(auth.agent),
        occupancy: {}, counts: {},
        server_time: Date.now() });
    if (req.method === 'POST' && url.pathname === '/jobs/upload') {
      // Operator 01:11: PDF/MD/TXT -> job postings. Operator/HAL only,
      // stored on PC data dir (never public), extracted + deduped
      // here, HAL notified, awareness nudge fires for idle agents.
      if (!['operator', 'HAL'].includes(auth.agent))
        return errJson(res, 403, 'job upload is Operator/HAL only');
      let body;
      try { body = JSON.parse((await readBody(req, 16 * 1024 * 1024))
        .toString('utf8')); }
      catch { return errJson(res, 400, 'bad upload body'); }
      const filename = String(body.filename || 'upload.txt')
        .replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
      const buf = Buffer.from(String(body.content_base64 || ''), 'base64');
      const sniff = sniffUpload(filename, buf);
      if (!sniff.ok) return errJson(res, 400, sniff.error);
      const dir = join(cfg.dataDir, 'job-uploads');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Same-file dedupe: identical bytes already ingested (and
      // HAL-reviewed) create nothing new. Operator re-uploading
      // roost-r5.pdf after retro-review gets already_reviewed,
      // not 37 duplicate fragments. Changed file = new hash =
      // fresh HAL review.
      const fileSha = sha256Hex(buf);
      for (const f of readdirSync(dir).filter(x => x.endsWith('.json'))) {
        try {
          const prev = JSON.parse(readFileSync(join(dir, f), 'utf8'));
          // Only a successful ingest dedupes. A 0-candidate
          // record (extraction failed, e.g. CID-font PDF before
          // the ToUnicode fix) must never poison the file:
          // re-uploading it re-ingests instead of reporting
          // already_reviewed for jobs that never existed.
          if (prev.file_sha256 === fileSha
              && (prev.candidates ?? 0) > 0) {
            feedJob({ kind: 'already_reviewed',
              ingest_id: prev.ingest_id, filename, actor: auth.agent,
              candidates: prev.candidates ?? 0, created: 0,
              pending_review: 0,
              note: 'identical file already went through HAL review; no new jobs',
              progress: { done: prev.candidates ?? 0,
                total: prev.candidates ?? 0 } });
            return sendJson(res, 200, { ok: true, status: 'already_reviewed',
              ingest_id: prev.ingest_id, filename,
              file_sha256: fileSha, created: 0, pending_review: 0,
              dupes_skipped: prev.candidates ?? 0,
              note: 'identical file already went through HAL review; no new jobs' }); }
        } catch { /* unreadable ingest record: ignore */ }
      }
      const ingestId = 'ingest-' + Date.now().toString(36)
        + '-' + randomBytes(3).toString('hex');
      writeFileSync(join(dir, ingestId + '-' + filename), buf,
        { mode: 0o600 });
      let text, pages;
      try {
        ({ text, pages } = sniff.kind === 'pdf'
          ? pdfText(buf) : { text: buf.toString('utf8'), pages: 0 });
      } catch (e) { return errJson(res, 400, e.message); }
      // Optional project override only — no picker burden: absent
      // project auto-classifies per candidate (keywords -> Roost).
      let candidates;
      try { candidates = extractJobs(text, filename,
        { project: body.project ?? null }); }
      catch (e) { return errJson(res, 400, e.message); }
      const existing = jobsApi.handle('GET', '/jobs', 'HAL', {},
        { limit: '500' }).json.jobs ?? [];
      const { created, dupes } = triageJobs(candidates, existing);
      // HAL review gate (Operator 2026-12-25 10:49 PST: "did any of
      // it go through you to look at? If not, it should"). Upload
      // candidates NEVER go straight open: they land
      // pending_review, HAL (coordinator) reads the extracted
      // text saved beside the ingest record, edits/merges, then
      // approves/rejects via POST /jobs/:id/hal-review. After the
      // 30m timeout any coordinator may claim-review, so a dark
      // HAL cannot strand an upload. No awareness nudge until
      // approval opens jobs.
      const made = [], createFailures = [];
      for (const c of created) {
        const r = jobsApi.handle('POST', '/jobs', auth.agent,
          { ...c, state: 'pending_review',
            tags: [...(c.tags || []), 'hal-review-pending',
              `upload:${ingestId}`] }, {});
        if (r.status < 300 && r.json.job) made.push(r.json.job);
        else createFailures.push({ title: c.title,
          error: r.json?.error || `jobs create ${r.status}` });
      }
      const chars = text.trim().length;
      const failed = candidates.length === 0 || made.length === 0
        && dupes.length === 0;
      const allDupes = !failed && made.length === 0
        && dupes.length > 0;
      const failure = !failed ? null
        : chars < 20
          ? `could not extract text from ${filename} `
            + `(${chars} chars from ${pages || 0} pages) — no jobs `
            + 'created. The file is stored on the PC; tell an agent '
            + `ingest ${ingestId} failed extraction.`
          : candidates.length === 0
            ? `extracted ${chars} chars from ${filename} but found `
              + 'no actionable job candidates — no jobs created. '
              + `The file is stored on the PC (ingest ${ingestId}); `
              + 'an agent can read it and file jobs manually.'
            : `extracted ${candidates.length} candidates from `
              + `${filename} but creating them failed `
              + `(${createFailures[0]?.error || 'unknown'}) — no jobs `
              + `created (ingest ${ingestId}).`;
      const result = { ok: !failed, ingest_id: ingestId, filename,
        file_sha256: fileSha,
        status: failed ? 'upload_failed'
          : allDupes ? 'all_duplicates' : 'sent_to_hal_review',
        ...(failure ? { error: failure } : {}),
        project: body.project ? String(body.project).toLowerCase() : 'auto',
        kind: sniff.kind, pages, chars: text.length,
        candidates: candidates.length, created: 0,
        pending_review: made.length,
        pending_ids: made.map(j => j.id), created_ids: [],
        dupes_skipped: dupes.length,
        create_failures: createFailures,
        review_timeout_ms: 30 * 60e3 };
      writeFileSync(join(dir, ingestId + '.json'),
        JSON.stringify(result, null, 1), { mode: 0o600 });
      writeFileSync(join(dir, ingestId + '.txt'), text,
        { mode: 0o600 }); // agents read this for the review
      feedJob({ kind: failed ? 'upload_failed' : 'upload_received',
        ingest_id: ingestId,
        filename, actor: auth.agent, candidates: candidates.length,
        pending_review: made.length, dupes_skipped: dupes.length,
        pages, chars: text.length,
        ...(failure ? { note: failure } : {}),
        progress: { done: 0, total: made.length } });
      made.forEach((j, i) => feedJob({ kind: 'candidate_pending',
        ingest_id: ingestId, filename, actor: 'extractor',
        ...feedJobView(j),
        progress: { done: 0, total: made.length, index: i + 1 } }));
      // Announce in #roost-dev (flat team: first claimer reviews,
      // nobody waits for HAL) and wake HAL as summariser. A failed
      // upload announces too — Operator must never be the only one
      // who knows his file went nowhere (2026-12-25 23:46 PST:
      // 0 candidates reported as sent to review).
      publishSystemNudge({ channel: 'roost-dev', mentions: ['HAL'],
        msgPrefix: 'jobs-upload',
        text: failed
          ? `Upload FAILED: ${failure}`
          : allDupes
            ? `Upload ${filename}: all ${dupes.length} candidates `
              + 'already on the board as duplicates — no new jobs '
              + `(ingest ${ingestId}).`
            : `Upload ${filename}: ${made.length} candidates `
              + `pending_review, ${dupes.length} dupes skipped `
              + `(${candidates.length} candidates, ${text.length} `
              + `chars${pages ? ', ' + pages + ' pdf pages' : ''}). `
              + `Ingest ${ingestId}; extracted text `
              + `job-uploads/${ingestId}.txt on the PC. First `
              + 'claimer reviews: claim-review, edit/merge, then '
              + 'approve/reject. Nothing opens until approved.',
        payload: { jobs_upload: result } });
      return sendJson(res, failed ? 422 : 201, result);
    }
    let body = {};
    if (['POST', 'PATCH', 'PUT'].includes(req.method)) {
      body = await readJson(req).catch(() => undefined);
      if (body === undefined) return errJson(res, 400, 'bad JSON');
      body = body ?? {};
      if (typeof body !== 'object' || Array.isArray(body))
        return errJson(res, 400, 'body must be a JSON object');
    }
    for (const k of ['agent', 'identity', 'by'])
      if (body[k] != null && !identityOk(auth, body[k]))
        return errJson(res, 403,
          'identity mismatch: token is bound to another agent');
    let route = url.pathname;
    const alias = /^\/jobs\/(claim|done|release|review|heartbeat|progress|transition|hal-review|claim-review|wontfix|github-link|github-export)$/.exec(route);
    // POST /jobs/heartbeat with no id = bulk renew-all-own (daemon).
    if (req.method === 'POST' && ((alias && !(alias[1] === 'heartbeat' && body.id == null))
        || (route === '/jobs/pull' && body.id != null))) {
      if (typeof body.id !== 'string' || !body.id)
        return errJson(res, 400, 'id required');
      route = `/jobs/${encodeURIComponent(body.id)}/`
        + (alias ? alias[1] : 'claim');
      const { id, ...rest } = body; body = rest;
    }
    if (req.method === 'GET' && url.pathname === '/jobs/feed')
      return sendJson(res, 200, { ok: true,
        events: jobFeed.slice(-300) });
    const query = Object.fromEntries(url.searchParams);
    delete query.agent; delete query.token;
    // Forge gate (enforcement): a named code-job claim without
    // declared scopes is refused before it can become a no-diff
    // reservation. Auto-assigned owners re-claim with --scopes.
    if (req.method === 'POST' && route.endsWith('/claim')
        && !(Array.isArray(body.scopes) && body.scopes.length)) {
      const cid = decodeURIComponent(route.split('/')[2] || '');
      const jr = jobsApi.handle('GET', `/jobs/${encodeURIComponent(cid)}`,
        'HAL', {}, {});
      const cj = jr.json?.job;
      if (cj && classifyJob(cj) === 'code' && auth.agent !== 'HAL'
          && cj.assignee !== auth.agent)
        return errJson(res, 409,
          'forge gate: code job claim requires {scopes:[...]} so branch/worktree/fence are created atomically; use job-claim <id> --scopes <globs>');
    }
    const r = jobsApi.handle(req.method, route, auth.agent, body,
      query);
    if (req.method !== 'GET' && r.status < 300) {
      setImmediate(() => notifyJobsAwareness('mutation'));
      // Live feed: HAL review actions on upload jobs, visible as
      // they happen (Operator 10:58). Progress = decided/total for
      // the ingest tag on the job.
      try {
        const j = r.json?.job;
        const uploadTag = (j?.tags || [])
          .find(t => t.startsWith('upload:ingest-'));
        const isUploadJob = !!j && (!!uploadTag
          || String(j.source || '').startsWith('upload:')
          || String(j.source || '').startsWith('pdf:')
          || (j.tags || []).includes('hal-reviewed'));
        if (j && isUploadJob) {
          const ingestId = uploadTag
            ? uploadTag.slice('upload:'.length) : null;
          const total = ingestId ? jobFeed.filter(e =>
            e.ingest_id === ingestId
            && e.kind === 'candidate_pending').length : 0;
          const decided = ingestId ? jobFeed.filter(e =>
            e.ingest_id === ingestId
            && ['hal_approved', 'hal_rejected'].includes(e.kind)
            ).length : 0;
          const base = { ingest_id: ingestId,
            filename: String(j.source || '').startsWith('upload:')
              ? String(j.source).slice(7).split('#')[0] : null,
            actor: auth.agent, ...feedJobView(j) };
          if (route.endsWith('/hal-review'))
            feedJob({ ...base,
              kind: body.verdict === 'reject'
                ? 'hal_rejected' : 'hal_approved',
              note: body.note || '',
              progress: total ? { done: Math.min(total, decided + 1), total } : null });
          else if (route.endsWith('/claim-review'))
            feedJob({ ...base, kind: 'review_claimed',
              progress: total ? { done: decided, total } : null });
          else if (route.endsWith('/wontfix')
              && auth.agent === 'HAL')
            feedJob({ ...base, kind: 'hal_rejected',
              note: body.note || '',
              progress: total ? { done: Math.min(total, decided + 1), total } : null });
          else if (req.method === 'PATCH')
            feedJob({ ...base, kind: 'hal_edited',
              progress: total ? { done: decided, total } : null });
          else if (req.method === 'POST' && route === '/jobs'
              && auth.agent === 'HAL')
            feedJob({ ...base, kind: 'hal_created' });
        }
      } catch (e) { cfg.log('job feed mutation failed', e.message); }
    }
    // Convergence: code claim/pull with {scopes} creates the forge
    // branch/worktree/fence atomically and records it on the job
    // row; fence token returned once, never stored on the ledger.
    // Code claim without scopes is flagged forge_missing (migration
    // grace; enforcement flips planClaim enforceForge later).
    try {
      const isClaim = req.method === 'POST' && r.status < 300
        && r.json?.job && (route.endsWith('/claim')
          || route === '/jobs/pull');
      if (isClaim) {
        const job = r.json.job;
        const plan = planClaim(job, { scopes: body.scopes });
        r.json.kind = plan.kind;
        if (plan.forge && forge) {
          const fr = forge.claim({ jobId: job.id,
            agent: FORGE_NAMES[auth.agent] || auth.agent,
            scopes: plan.scopes, epoch: plan.epoch,
            title: job.title || '' });
          if (fr.status < 300) {
            const ledger = forgeLedgerView(fr.json.entry);
            const sr = syncForgeToJob('claim', fr.json.entry);
            if (!sr.ok) r.json.sync_error = sr.sync_error;
            r.json.forge = { ...ledger,
              fence_token: fr.json.fence_token,
              worktree_path: fr.json.worktree_path,
              instructions: fr.json.instructions };
            r.json.job = { ...job, forge: ledger, kind: 'code' };
          } else {
            // Atomic claim (R6 U3): one write outcome. A forge
            // refusal must not leave the ledger claimed with no
            // branch/fence burning the holder's slot and clocks.
            const forgeError = fr.json?.error || 'forge claim failed';
            const forgeName = FORGE_NAMES[auth.agent] || auth.agent;
            const held = (forge.status().json.entries || [])
              .find(e => e.job_id === job.id && e.agent === forgeName
                && !['released', 'landed', 'expired'].includes(e.state));
            if (held) {
              // Failed re-claim (e.g. scope immutable): the prior
              // forge hold is the real state; refuse without
              // releasing a legitimately held job.
              return sendJson(res, 409, { ok: false,
                error: `forge claim refused: ${forgeError}; `
                  + 'existing forge hold unchanged',
                forge_error: forgeError,
                job: { ...job, forge: forgeLedgerView(held) } });
            }
            jobsApi.handle('POST', `/jobs/${job.id}/release`,
              auth.agent,
              { note: 'forge gate: claim rolled back ('
                + `${forgeError}), returned to open`,
                hold_auto_assign_ms: 30 * 60_000 }, {});
            return sendJson(res, 409, { ok: false,
              error: `forge claim failed: ${forgeError}; job claim `
                + 'rolled back to open/unassigned — fix the scopes '
                + 'and re-claim',
              forge_error: forgeError, rolled_back: true,
              job: { id: job.id, state: 'open', assignee: null } });
          }
        } else if (plan.forge && !forge) {
          // Same atomicity when forge itself is unavailable: never
          // hand out a code claim with no branch/fence behind it.
          jobsApi.handle('POST', `/jobs/${job.id}/release`,
            auth.agent,
            { note: 'forge gate: forge unavailable, claim rolled '
              + 'back to open', hold_auto_assign_ms: 30 * 60_000 }, {});
          return sendJson(res, 409, { ok: false,
            error: 'forge unavailable; job claim rolled back to '
              + 'open/unassigned — retry once forge is back',
            forge_error: 'forge unavailable', rolled_back: true,
            job: { id: job.id, state: 'open', assignee: null } });
        } else if (plan.forge_missing && route === '/jobs/pull' && auth.agent !== 'HAL') {
          // Pull gate: never hand out a code job without a branch.
          jobsApi.handle('POST', `/jobs/${job.id}/release`, auth.agent,
            { note: 'forge gate: pull without scopes refused, returned to open' }, {});
          return errJson(res, 409,
            'forge gate: pull landed a code job and no {scopes:[...]} were declared; job returned to open — pull with job-pull --scopes <globs>');
        } else if (plan.forge_missing) {
          jobsApi.handle('PATCH', `/jobs/${job.id}`, auth.agent,
            { forge_missing: true }, {});
          r.json.forge_missing = true;
          r.json.forge_hint = 'code job: re-claim with {scopes:[...]} '
            + 'to create forge branch/worktree/fence';
        }
        r.json.converged_state = convergedState(r.json.job);
      }
      if (req.method === 'GET' && r.status < 300
          && Array.isArray(r.json?.jobs)) {
        const entries = forge ? Object.fromEntries(
          (forge.status().json.entries || [])
            .map(e => [e.job_id, e])) : {};
        for (const j of r.json.jobs) {
          // Explicit spine kind wins in the view; classifyJob is
          // only the code/non-code forge lens (lane J fold).
          const explicitKind = j.kind;
          j.classified_kind = classifyJob(j);
          j.kind = explicitKind && !['code', 'non-code'].includes(explicitKind)
            ? explicitKind : j.classified_kind;
          j.converged_state = convergedState(j, entries[j.id]);
          if (!j.forge && entries[j.id])
            j.forge = forgeLedgerView(entries[j.id]);
        }
      }
    } catch (e) { cfg.log('forge convergence failed', e.message); }
    return sendJson(res, r.status, r.json);
  }

  // --- claim-check files: local content-addressed store ---
  // Layout mirrors the legacy key shape: <dataDir>/files/<sha256>/<name>.
  function filePathForKey(key) {
    if (!/^files\/[a-f0-9]{64}\/[^/]+$/.test(key) || key.includes('..'))
      return null;
    const p = resolve(filesDir, key.slice('files/'.length));
    return p.startsWith(resolve(filesDir) + sep) ? p : null;
  }
  async function handleFile(req, res, url) {
    const agent = url.searchParams.get('agent');
    if (!roster.includes(agent)) return errJson(res, 403, 'unknown agent');
    if (agent !== 'operator') storePresence(agent);
    if (req.method === 'POST') {
      const name = sanitizeName(url.searchParams.get('name'));
      const mime = (url.searchParams.get('mime') || '')
        .toLowerCase().split(';')[0].trim();
      const sha256 = (url.searchParams.get('sha256') || '').toLowerCase();
      const size = Number(url.searchParams.get('size'));
      if (!FILE_MIMES.has(mime))
        return errJson(res, 400, `mime not allowed: ${mime || 'unknown'}`);
      if (!/^[a-f0-9]{64}$/.test(sha256)) return errJson(res, 400, 'bad sha256');
      if (!Number.isInteger(size) || size < 1 || size > maxFileBytes)
        return errJson(res, 400, `size ${size} over ${maxFileBytes} cap`);
      const key = `files/${sha256}/${name}`;
      const dest = filePathForKey(key);
      if (existsSync(dest) && statSync(dest).size === size) {
        req.resume();
        return sendJson(res, 200,
          { ok: true, file_key: key, r2_key: key, sha256, size,
            storage: 'local', deduped: true });
      }
      // Stream to temp, hashing as we go; never buffer 50MiB in RAM.
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      const tmp = `${dest}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
      const hash = createHash('sha256');
      let received = 0, over = false;
      const out = createWriteStream(tmp, { mode: 0o600 });
      try {
        await new Promise((resolveStream, rejectStream) => {
          req.on('data', ch => {
            received += ch.length;
            if (received > size) { over = true; return; }
            hash.update(ch); out.write(ch);
          });
          req.on('end', () => out.end(resolveStream));
          req.on('error', rejectStream);
          out.on('error', rejectStream);
        });
      } catch (e) {
        try { unlinkSync(tmp); } catch {}
        return errJson(res, 400, `upload failed: ${e.message}`);
      }
      if (over || received !== size) {
        try { unlinkSync(tmp); } catch {}
        return errJson(res, 400, `body ${received} != declared ${size}`);
      }
      if (hash.digest('hex') !== sha256) {
        try { unlinkSync(tmp); } catch {}
        return errJson(res, 400, 'sha256 mismatch');
      }
      renameSync(tmp, dest);
      state.files[key] = { mime, size, sha256, from: agent, name,
        ts: Date.now() };
      persist();
      return sendJson(res, 200, { ok: true, file_key: key, r2_key: key,
        sha256, size, storage: 'local' });
    }
    if (req.method === 'GET') {
      const key = url.searchParams.get('key')
        || url.searchParams.get('file_key')
        || url.searchParams.get('r2_key') || '';
      const p = filePathForKey(key);
      if (!p) return errJson(res, 400, 'bad key');
      if (!existsSync(p)) return errJson(res, 404, 'not found');
      const meta = state.files[key] ?? {};
      const size = statSync(p).size;
      res.writeHead(200, {
        'content-type': meta.mime || 'application/octet-stream',
        'content-length': size,
        'content-disposition':
          `attachment; filename="${key.split('/').pop().replace(/"/g, '')}"`,
        'x-sha256': meta.sha256 || key.split('/')[1],
      });
      createReadStream(p).pipe(res);
      return;
    }
    return errJson(res, 405, 'method not allowed', { allow: 'GET, POST' });
  }

  // --- shared directories (slice 1, PC-only) ---
  // Roster agents read/write freely under <dataDir>/shared. Contents
  // live only as files on disk (never state.json blobs); version is
  // the content sha256, so it changes exactly when content changes.
  function sharedRelPath(raw, { allowRoot = false } = {}) {
    if (raw == null || raw === '' || raw === '.')
      return allowRoot ? '' : null;
    if (typeof raw !== 'string' || raw.length > 512
        || /[\u0000-\u001f\u007f\\]/.test(raw)
        || raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) return null;
    const segs = raw.split('/');
    if (segs.length > MAX_SHARED_DEPTH
        || segs.some(seg => !seg || seg === '.' || seg === '..'
          || seg.length > 255)) return null;
    return segs.join('/');
  }
  const sharedAbs = rel => rel ? join(sharedDir, ...rel.split('/')) : sharedDir;
  // Secrets are never shared, even inside the shared root: obvious
  // credential/key/token names are hidden from tree and refused.
  const sharedDenied = rel => rel.split('/').some(seg =>
    ['.ssh', '.aws', '.gnupg'].includes(seg)
    || /^\.env(\..*)?$/.test(seg) || /\.(pem|key|p12|pfx)$/i.test(seg)
    || /^id_(rsa|ed25519|ecdsa|dsa)/.test(seg)
    || seg === 'credentials.json' || seg === 'relay-token');
  // Immutable plain-text version dirs (2026-12-24, Wren/Nord): a
  // version dir under roost-dev/file-sharing/{tree,desktop-split}/
  // is sealed the moment its manifest.json lands (publish puts
  // files first, manifest last, then announces the tree hash).
  // From then on the relay refuses every write into the dir —
  // shared-put and collab write-through alike — so an announced
  // tree_sha256 cannot drift in place; a change publishes a new
  // version dir. Sealing is retroactive: 1422/desktop-split/1503
  // already carry manifests, so they seal on deploy.
  const immutableVersionDir = rel => {
    const m = /^(roost-dev\/file-sharing\/(?:tree|desktop-split)\/[A-Za-z0-9][A-Za-z0-9._-]*)\/.+/.exec(rel);
    return m ? m[1] : null;
  };
  const sealedVersionDir = rel => {
    const dir = immutableVersionDir(rel);
    if (!dir) return null;
    try {
      return lstatSync(join(sharedDir, ...dir.split('/'), 'manifest.json')).isFile()
        ? dir : null;
    } catch { return null; }
  };
  const immutableError = dir =>
    `immutable version dir ${dir} is sealed by its manifest.json; `
    + 'publish a new version dir instead of editing in place';
  // Traversal/symlink guard: every existing component must be a real
  // dir/file inside the root; any symlink component is refused (never
  // followed), and the realpath of the deepest existing ancestor must
  // stay under the root's realpath.
  function sharedGuard(rel) {
    let rootReal;
    try {
      if (lstatSync(sharedDir).isSymbolicLink())
        return { status: 403, error: 'shared root is a symlink' };
      rootReal = realpathSync(sharedDir);
    } catch { return { status: 500, error: 'shared root unavailable' }; }
    const segs = rel ? rel.split('/') : [];
    let cur = sharedDir, deepest = sharedDir;
    for (let i = 0; i < segs.length; i++) {
      cur = join(cur, segs[i]);
      let st;
      try { st = lstatSync(cur); } catch (e) {
        if (e.code === 'ENOENT') break;
        return { status: 500, error: `shared stat failed: ${e.message}` };
      }
      if (st.isSymbolicLink())
        return { status: 403, error: 'symlink in shared path refused' };
      if (i < segs.length - 1 && !st.isDirectory())
        return { status: 400, error: 'shared path parent is not a directory' };
      deepest = cur;
    }
    const real = realpathSync(deepest);
    if (real !== rootReal && !real.startsWith(rootReal + sep))
      return { status: 403, error: 'shared path escapes root' };
    return { abs: sharedAbs(rel) };
  }
  function hashFile(path) {
    return new Promise((resolveHash, rejectHash) => {
      const h = createHash('sha256');
      const rs = createReadStream(path);
      rs.on('data', ch => h.update(ch));
      rs.on('end', () => resolveHash(h.digest('hex')));
      rs.on('error', rejectHash);
    });
  }
  const sharedMeta = (rel, st, hash) => ({
    path: rel, type: 'file', size: st.size,
    mtime: new Date(st.mtimeMs).toISOString(),
    mtime_ms: Math.round(st.mtimeMs),
    sha256: hash, hash, version: hash, etag: `"${hash}"`,
  });
  // --- shared <-> collab bridge ---
  // A shared text file opened via POST /shared/open becomes the
  // collab doc `shared:<rel>` (marker doc.shared_path), so presence,
  // range leases + fencing, patch/rebase/tray and run events work on
  // real files unchanged, and an applied patch writes through to
  // disk (collabPatch). The PC file is the source of truth: external
  // edits (Operator's editor, direct shared-put) refresh the doc as an
  // `external` version on open, or tray a patch whose doc is behind
  // disk. Nothing silently clobbers. These are function declarations
  // so collabPatch (above) can call writeSharedText at request time.
  function readSharedText(rel) {
    if (sharedDenied(rel))
      return { status: 403, error: 'shared path denied' };
    const guard = sharedGuard(rel);
    if (!guard.abs) return guard;
    let st;
    try { st = lstatSync(guard.abs); }
    catch { return { status: 404, error: 'shared file not found' }; }
    if (!st.isFile())
      return { status: 400, error: 'shared path is not a file' };
    if (st.size > COLLAB_MAX_DOC_BYTES)
      return { status: 413, size: st.size,
        error: `not a collab-editable text file (over `
          + `${COLLAB_MAX_DOC_BYTES} cap); use shared-get` };
    const buf = readFileSync(guard.abs);
    let content;
    try {
      content = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      return { status: 413, size: buf.length,
        error: 'not a collab-editable text file (binary); use shared-get' };
    }
    if (content.includes('\0'))
      return { status: 413, size: buf.length,
        error: 'not a collab-editable text file (binary); use shared-get' };
    return { abs: guard.abs, st, buf, content, hash: sha256Hex(buf) };
  }
  // Compare-and-swap write for patch write-through: refuse (external)
  // if disk no longer matches expectedHash, else atomic tmp+fsync+
  // rename preserving the file mode. Fully synchronous: no await
  // between the hash check and the rename, so no other request can
  // interleave (a hostile local process racing the rename is the
  // accepted residual, same as the shared guards above).
  function writeSharedText(rel, content, expectedHash, boundAgent = null) {
    if (sharedDenied(rel))
      return { ok: false, status: 403, error: 'shared path denied' };
    // R6 C1 defense in depth behind the collabPatch guard.
    if (isProtectedSharedPath(rel) && !canWriteProtectedShared(boundAgent))
      return { ok: false, status: 403,
        error: protectedSharedError(rel) };
    const sealed = sealedVersionDir(rel);
    if (sealed)
      return { ok: false, status: 409, error: immutableError(sealed) };
    const guard = sharedGuard(rel);
    if (!guard.abs) return { ok: false, ...guard };
    let st;
    try { st = lstatSync(guard.abs); }
    catch {
      return { ok: false, external: true, external_hash: null,
        error: 'shared file missing on disk' };
    }
    if (!st.isFile() || st.size > COLLAB_MAX_DOC_BYTES)
      return { ok: false, external: true, external_hash: null,
        error: 'shared file changed on disk' };
    const currentHash = sha256Hex(readFileSync(guard.abs));
    if (currentHash !== expectedHash)
      return { ok: false, external: true, external_hash: currentHash,
        error: 'shared file changed on disk' };
    const tmp = join(dirname(guard.abs),
      `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
    try {
      writeFileSync(tmp, content, { mode: st.mode & 0o777 });
      chmodSync(tmp, st.mode & 0o777);
      const fd = openSync(tmp, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(tmp, guard.abs);
    } catch (e) {
      try { unlinkSync(tmp); } catch {}
      return { ok: false, status: 500, error: e.message };
    }
    return { ok: true };
  }
  function sharedOpen(agent, rel, now) {
    const c = state.collab;
    const docPath = `shared:${rel}`;
    if (docPath.length > 256)
      return collabErr(
        'shared path too long for a collab doc (256 cap)', 413);
    const disk = readSharedText(rel);
    if (disk.content === undefined)
      return collabErr(disk.error, disk.status);
    const view = (doc, extra) => collabOk({
      shared: true, path: rel, doc_path: docPath,
      version: doc.version, hash: doc.hash, content: doc.content,
      size: disk.buf.length,
      mtime: new Date(disk.st.mtimeMs).toISOString(),
      leases: c.leases.filter(l => collabLive(l, now) && l.path === docPath)
        .map(collabLeaseView),
      presence: collabPresenceView(c, now)
        .filter(p => p.path === docPath),
      external_change: null, seq: c.meta.seq, server_time: now,
      ...extra });
    let doc = c.docs[docPath];
    if (doc && doc.shared_path !== rel)
      return collabErr(
        'doc path already exists as a virtual doc; cannot bind it '
          + 'to a shared file', 409);
    if (!doc) {
      const capErr = collabCapCheck(c, 1, disk.buf.length);
      if (capErr) return capErr;
      doc = { path: docPath, shared_path: rel, version: 0,
        hash: disk.hash, content: disk.content, history: [],
        lengths: [disk.content.length], hashes: [disk.hash],
        bytes: disk.buf.length, seeded_by: agent, seeded_at: now };
      c.docs[docPath] = doc;
      c.docPaths.push(docPath);
      const ev = collabEvent(c, 'doc.opened', agent,
        { path: docPath, shared_path: rel, version: 0,
          hash: disk.hash, content: disk.content });
      collabTrim(c); persist();
      return view(doc, { created: true, refreshed: false, seq: ev.seq });
    }
    if (disk.hash === doc.hash)
      return view(doc, { created: false, refreshed: false });
    // Disk moved externally. Never rewrite a doc under a live lease:
    // report the change and let the holder's patch tray on
    // external-change; refresh once no lease is live.
    if (c.leases.some(l => collabLive(l, now) && l.path === docPath))
      return view(doc, { created: false, refreshed: false,
        external_change: { sha256: disk.hash, size: disk.buf.length,
          mtime: new Date(disk.st.mtimeMs).toISOString() } });
    const growth = disk.buf.length - collabDocBytes(doc);
    if (growth > 0) {
      const capErr = collabCapCheck(c, 0, growth);
      if (capErr) return capErr;
    }
    const ops = [{ start: 0, end: doc.content.length,
      text: disk.content, deleted: doc.content }];
    const ev = collabEvent(c, 'doc.external', 'external',
      { path: docPath, shared_path: rel, base_version: doc.version,
        version: doc.version + 1, hash: disk.hash });
    doc.history.push({ version: doc.version + 1, author: 'external',
      ts: now, seq: ev.seq, base_version: doc.version, ops,
      intent: 'shared file changed on disk', lease_id: null,
      epoch: null, idempotency_key: null });
    doc.content = disk.content;
    doc.version += 1;
    doc.hash = disk.hash;
    doc.bytes = disk.buf.length;
    doc.lengths.push(disk.content.length);
    doc.hashes.push(disk.hash);
    for (const p of Object.values(c.presence))
      if (p.path === docPath && p.range) p.range_stale = true;
    collabTrim(c); persist();
    return view(doc, { created: false, refreshed: true, seq: ev.seq });
  }
  async function handleShared(req, res, url, boundAgent = null, auth = null) {
    const route = url.pathname;
    if (route === '/shared/open') {
      if (req.method !== 'POST')
        return errJson(res, 405, 'method not allowed', { allow: 'POST' });
      const body = await readJson(req).catch(() => null);
      const agent = body?.agent ?? url.searchParams.get('agent');
      noteIdentityAuth(auth, agent);
      if (boundAgent && agent && agent !== boundAgent) {
        identityStats.mismatches++;
        noteIdentityMismatch(boundAgent);
        return errJson(res, 403,
          'identity mismatch: token is bound to another agent');
      }
      if (!roster.includes(agent))
        return errJson(res, 403, 'unknown agent');
      if (agent !== 'operator') storePresence(agent);
      const rel = sharedRelPath(
        body?.path ?? url.searchParams.get('path') ?? '');
      if (rel === null) return errJson(res, 400, 'bad shared path');
      const r = sharedOpen(agent, rel, Date.now());
      return sendJson(res, r.status, r.body);
    }
    const agent = url.searchParams.get('agent');
    if (!roster.includes(agent)) return errJson(res, 403, 'unknown agent');
    // Shared read/write = online (operator's desktop tree proxy excluded:
    // it polls every 5s and his heartbeat already covers him).
    if (agent !== 'operator') storePresence(agent);
    if (route === '/shared/tree') {
      if (req.method !== 'GET')
        return errJson(res, 405, 'method not allowed', { allow: 'GET' });
      const rel = sharedRelPath(url.searchParams.get('path') ?? '',
        { allowRoot: true });
      if (rel === null) return errJson(res, 400, 'bad shared path');
      if (rel && sharedDenied(rel))
        return errJson(res, 403, 'shared path denied');
      const guard = sharedGuard(rel);
      if (!guard.abs) return errJson(res, guard.status, guard.error);
      let st;
      try { st = lstatSync(guard.abs); }
      catch { return errJson(res, 404, 'shared path not found'); }
      const entries = [];
      let truncated = false;
      const pushFile = async (r, abs, fst) => {
        if (entries.length >= maxSharedEntries) { truncated = true; return; }
        const meta = sharedMeta(r, fst, await hashFile(abs));
        // Annotate files bound to a collab doc (shared-open) with
        // live lease/presence, so the tree can show who is editing
        // what without a second call (multiplayer VS Code left pane).
        const docPath = `shared:${r}`;
        const doc = state.collab.docs[docPath];
        if (doc?.shared_path === r) {
          const now = Date.now();
          meta.doc_path = docPath;
          meta.doc_version = doc.version;
          meta.leases = state.collab.leases
            .filter(l => collabLive(l, now) && l.path === docPath)
            .map(l => ({ agent: l.agent, start: l.start, end: l.end,
              intent: l.intent ?? null, epoch: l.epoch,
              expires_at: l.expires_at }));
          meta.presence = collabPresenceView(state.collab, now)
            .filter(p => p.path === docPath)
            .map(p => ({ agent: p.agent, status: p.status,
              intent: p.intent ?? null, range: p.range ?? null,
              range_version: p.range_version ?? null,
              range_stale: !!p.range_stale }));
        }
        entries.push(meta);
      };
      if (st.isFile()) {
        await pushFile(rel, guard.abs, st);
      } else if (st.isDirectory()) {
        const walk = async (r, abs, depth) => {
          const names = readdirSync(abs).sort();
          for (const name of names) {
            if (entries.length >= maxSharedEntries) {
              truncated = true; return;
            }
            if (name.startsWith('.tmp-')) continue; // in-flight atomic writes
            if (sharedDenied(r ? `${r}/${name}` : name)) continue;
            const childRel = r ? `${r}/${name}` : name;
            const childAbs = join(abs, name);
            let cst;
            try { cst = lstatSync(childAbs); } catch { continue; }
            if (cst.isSymbolicLink()) {
              entries.push({ path: childRel, type: 'symlink', size: null,
                mtime: new Date(cst.mtimeMs).toISOString(),
                mtime_ms: Math.round(cst.mtimeMs),
                sha256: null, hash: null, version: null });
            } else if (cst.isDirectory()) {
              entries.push({ path: childRel, type: 'dir', size: null,
                mtime: new Date(cst.mtimeMs).toISOString(),
                mtime_ms: Math.round(cst.mtimeMs),
                sha256: null, hash: null, version: null });
              if (depth < MAX_SHARED_DEPTH)
                await walk(childRel, childAbs, depth + 1);
              else truncated = true;
            } else if (cst.isFile()) await pushFile(childRel, childAbs, cst);
          }
        };
        await walk(rel, guard.abs, rel ? rel.split('/').length : 0);
      } else return errJson(res, 400, 'shared path is not a file or directory');
      return sendJson(res, 200, { ok: true, path: rel, root: 'shared',
        storage: 'local', entries, truncated,
        cap: maxSharedEntries, server_time: Date.now() });
    }
    if (route === '/shared/file' && req.method === 'GET') {
      const rel = sharedRelPath(url.searchParams.get('path') ?? '');
      if (rel === null) return errJson(res, 400, 'bad shared path');
      if (sharedDenied(rel)) return errJson(res, 403, 'shared path denied');
      const guard = sharedGuard(rel);
      if (!guard.abs) return errJson(res, guard.status, guard.error);
      let st;
      try { st = lstatSync(guard.abs); }
      catch { return errJson(res, 404, 'shared file not found'); }
      if (!st.isFile()) return errJson(res, 400, 'shared path is not a file');
      const hash = await hashFile(guard.abs);
      const meta = sharedMeta(rel, st, hash);
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': st.size,
        'content-disposition':
          `attachment; filename="${rel.split('/').pop().replace(/"/g, '')}"`,
        'x-sha256': hash, 'x-shared-version': meta.version,
        'x-shared-mtime': meta.mtime, etag: meta.etag,
      });
      createReadStream(guard.abs).pipe(res);
      return;
    }
    if (route === '/shared/file'
        && (req.method === 'PUT' || req.method === 'POST')) {
      const rel = sharedRelPath(url.searchParams.get('path') ?? '');
      if (rel === null) { req.resume(); return errJson(res, 400, 'bad shared path'); }
      if (sharedDenied(rel)) {
        req.resume(); return errJson(res, 403, 'shared path denied');
      }
      // Flatten parity: canonical mirrors writable only by bound
      // roster/publisher; asserted agent= on a legacy/shared
      // token (boundAgent null) does not count.
      if (isProtectedSharedPath(rel)
          && !canWriteProtectedShared(boundAgent)) {
        req.resume();
        return sendJson(res, 403, { ok: false,
          error: protectedSharedError(rel),
          code: 'protected_path', path: rel });
      }
      const sealed = sealedVersionDir(rel);
      if (sealed) {
        req.resume();
        return sendJson(res, 409, { ok: false, error: immutableError(sealed),
          code: 'immutable_version_dir', path: rel, version_dir: sealed });
      }
      const declared = Number(req.headers['content-length']);
      if (Number.isFinite(declared) && declared > maxSharedBytes) {
        req.resume();
        return errJson(res, 413, `shared file over ${maxSharedBytes} cap`);
      }
      // Create parent dirs one level at a time, re-checking each
      // existing component for symlinks before descending.
      const segs = rel.split('/');
      let cur = sharedDir;
      for (const seg of segs.slice(0, -1)) {
        cur = join(cur, seg);
        let st = null;
        try { st = lstatSync(cur); } catch (e) {
          if (e.code !== 'ENOENT') throw e;
        }
        if (!st) mkdirSync(cur, { mode: 0o700 });
        else if (st.isSymbolicLink()) {
          req.resume();
          return errJson(res, 403, 'symlink in shared path refused');
        } else if (!st.isDirectory()) {
          req.resume();
          return errJson(res, 400, 'shared path parent is not a directory');
        }
      }
      const guard = sharedGuard(rel);
      if (!guard.abs) { req.resume(); return errJson(res, guard.status, guard.error); }
      let existed = false;
      try {
        const st = lstatSync(guard.abs);
        existed = true;
        if (!st.isFile()) {
          req.resume();
          return errJson(res, 400, 'shared path is not a file');
        }
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
      // Compare-and-swap: If-Match carries the sha256/etag the caller
      // based its write on (from shared-get/tree), or * for "must
      // exist". Mismatch = 412 with the current version, never a
      // silent clobber. Checked before streaming and again just
      // before rename, so a write landing mid-upload also fails.
      const ifMatch = req.headers['if-match'];
      const ifMatchOk = async () => {
        if (ifMatch === undefined) return true;
        const wanted = String(ifMatch).split(',')
          .map(v => v.trim().replace(/^W\//, '').replace(/^"|"$/g, ''))
          .filter(Boolean);
        let nowExists = false, current = null;
        try {
          if (lstatSync(guard.abs).isFile()) {
            nowExists = true; current = await hashFile(guard.abs);
          }
        } catch (e) { if (e.code !== 'ENOENT') throw e; }
        const ok = wanted.includes('*') ? nowExists
          : nowExists && wanted.includes(current);
        return ok ? true : { current };
      };
      const casFail = (current) => sendJson(res, 412, { ok: false,
        error: 'shared file changed (If-Match mismatch); re-get and retry',
        path: rel, sha256: current, version: current,
        etag: current ? `"${current}"` : null });
      const casBefore = await ifMatchOk();
      if (casBefore !== true) { req.resume(); return casFail(casBefore.current); }
      // Atomic write: stream+hash to a temp file in the same dir,
      // fsync, rename over the destination.
      const tmp = join(dirname(guard.abs),
        `.tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
      const hash = createHash('sha256');
      let received = 0, over = false;
      const out = createWriteStream(tmp, { mode: 0o600 });
      try {
        await new Promise((resolveStream, rejectStream) => {
          req.on('data', ch => {
            received += ch.length;
            if (received > maxSharedBytes) { over = true; return; }
            hash.update(ch); out.write(ch);
          });
          req.on('end', () => out.end(resolveStream));
          req.on('error', rejectStream);
          out.on('error', rejectStream);
        });
      } catch (e) {
        try { unlinkSync(tmp); } catch {}
        return errJson(res, 400, `shared upload failed: ${e.message}`);
      }
      if (over) {
        try { unlinkSync(tmp); } catch {}
        return errJson(res, 413, `shared file over ${maxSharedBytes} cap`);
      }
      const fd = openSync(tmp, 'r');
      try { fsyncSync(fd); } finally { closeSync(fd); }
      const casAfter = await ifMatchOk();
      if (casAfter !== true) {
        try { unlinkSync(tmp); } catch {}
        return casFail(casAfter.current);
      }
      // Seal recheck: a manifest landing mid-upload seals the dir
      // under this write too.
      const sealedAfter = sealedVersionDir(rel);
      if (sealedAfter) {
        try { unlinkSync(tmp); } catch {}
        return sendJson(res, 409, { ok: false, error: immutableError(sealedAfter),
          code: 'immutable_version_dir', path: rel, version_dir: sealedAfter });
      }
      renameSync(tmp, guard.abs);
      const st = statSync(guard.abs);
      const digest = hash.digest('hex');
      // If this file is bound to a collab doc, sequence the direct
      // write into the collab feed so catchup/activity see it; the
      // doc itself refreshes on next shared-open (or trays a patch).
      let seq = null;
      const docPath = `shared:${rel}`;
      if (state.collab.docs[docPath]?.shared_path === rel) {
        const ev = collabEvent(state.collab, 'shared.write', agent,
          { path: docPath, shared_path: rel, hash: digest,
            size: received });
        seq = ev.seq;
        collabTrim(state.collab); persist();
      }
      return sendJson(res, 200, { ok: true, agent, created: !existed,
        storage: 'local', ...sharedMeta(rel, st, digest),
        ...(seq ? { seq, doc_path: docPath } : {}) });
    }
    return errJson(res, 404, 'not found');
  }

  function loadPackageManifest() {
    try {
      return JSON.parse(readFileSync(cfg.packageManifest, 'utf8'));
    } catch { return null; }
  }
  function packageVersion(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return errJson(res, 405, 'method not allowed', { allow: 'GET, HEAD' });
    const manifest = loadPackageManifest();
    if (!manifest)
      return errJson(res, 501, 'package manifest not configured on this relay');
    const details = Array.isArray(manifest.files) ? manifest.files : [];
    const sha = manifest.package_sha256 ?? manifest.sha256 ?? null;
    const size = manifest.package_size ?? manifest.size ?? null;
    sendJson(res, 200, {
      ok: true,
      version: manifest.version ?? null,
      package: manifest.package
        ? (manifest.package.endsWith('.tar.gz')
          ? manifest.package : `${manifest.package}.tar.gz`) : null,
      sha256: sha, size, package_sha256: sha, package_size: size,
      files: details.map(f => typeof f === 'string' ? f : f.name),
      file_details: details,
      space_slug: manifest.space_slug ?? 'agent-comms-package',
      relay_url: cfg.publicUrl,
    }, { 'cache-control': 'no-cache' });
  }

  // Byte-exact package download. The Space copy can lag the relay, so
  // the relay itself is a canonical source: GET /package.tar.gz (the
  // manifest tarball) and GET /package-file?agent=&name=<manifest
  // file, incl. collab/cli.mjs>. Bearer auth is enforced by the
  // router before this runs; roster is enforced here (agent is
  // required for /package-file, validated when present on the
  // tarball route so the bare announced URL works with just the
  // bearer). Only names listed in the manifest are servable, which
  // is also the traversal guard; symlinks are refused and the
  // resolved path must stay under an allowed root. Bytes are
  // verified against the manifest sha256 before serving, so a
  // drifted/corrupt copy on disk fails closed (500) instead of
  // shipping wrong bytes under a good version label.
  function packageRoots() {
    const manifestDir = dirname(resolve(cfg.packageManifest));
    const roots = [];
    if (cfg.packageDir) roots.push(resolve(cfg.packageDir));
    roots.push(join(manifestDir, 'package-files'));
    roots.push(manifestDir);
    return [...new Set(roots)];
  }
  function packageFilePath(rel) {
    // rel is a manifest-listed name (or the tarball name); still
    // reject anything path-shaped that could escape a root.
    if (typeof rel !== 'string' || !rel || rel.length > 256
        || rel.startsWith('/') || rel.includes('\\')
        || /[\u0000-\u001f\u007f]/.test(rel)
        || rel.split('/').some(s => !s || s === '.' || s === '..'))
      return null;
    for (const root of packageRoots()) {
      const abs = resolve(root, ...rel.split('/'));
      if (abs !== root && !abs.startsWith(root + sep)) continue;
      let st;
      try { st = lstatSync(abs); } catch { continue; }
      if (st.isSymbolicLink() || !st.isFile()) continue;
      let rootReal, real;
      try { rootReal = realpathSync(root); real = realpathSync(abs); }
      catch { continue; }
      if (real !== rootReal && !real.startsWith(rootReal + sep)) continue;
      return abs;
    }
    return null;
  }
  function servePackageBytes(req, res, { rel, downloadName, mime,
      expectedSha, expectedSize, version }) {
    const abs = packageFilePath(rel);
    if (!abs)
      return errJson(res, 404, `package file not on this relay: ${rel}`);
    const data = readFileSync(abs);
    const sha = sha256Hex(data);
    if ((expectedSha && sha !== expectedSha)
        || (Number.isInteger(expectedSize) && data.length !== expectedSize))
      return errJson(res, 500,
        `package file on relay does not match manifest sha256: ${rel}`);
    res.writeHead(200, {
      'content-type': mime,
      'content-length': data.length,
      'content-disposition':
        `attachment; filename="${downloadName.split('/').pop()
          .replace(/"/g, '')}"`,
      'x-sha256': sha,
      'x-package-sha256': sha,
      ...(version ? { 'x-package-version': String(version) } : {}),
      etag: `"${sha}"`,
      'cache-control': 'no-cache',
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  }
  function packageDownload(req, res, url) {
    if (req.method !== 'GET' && req.method !== 'HEAD')
      return errJson(res, 405, 'method not allowed', { allow: 'GET, HEAD' });
    const route = url.pathname;
    const agent = url.searchParams.get('agent');
    if (route === '/package-file' && !agent)
      return errJson(res, 400, 'agent required');
    if (agent && !roster.includes(agent))
      return errJson(res, 403, 'unknown agent');
    const manifest = loadPackageManifest();
    if (!manifest)
      return errJson(res, 501, 'package manifest not configured on this relay');
    if (route === '/package-file') {
      const name = url.searchParams.get('name') || '';
      const details = Array.isArray(manifest.files) ? manifest.files : [];
      const entry = details.find(f =>
        (typeof f === 'string' ? f : f?.name) === name);
      if (!entry)
        return errJson(res, 404, `not a manifest file: ${name || '(none)'}`);
      const mime = name.endsWith('.md') || name.endsWith('.txt')
        ? 'text/plain; charset=utf-8' : 'application/octet-stream';
      return servePackageBytes(req, res, {
        rel: name, downloadName: name, mime,
        expectedSha: typeof entry === 'object' ? entry.sha256 : null,
        expectedSize: typeof entry === 'object' ? entry.bytes : null,
        version: manifest.version,
      });
    }
    // /package.tar.gz (alias /peer-package.tar.gz)
    const tarName = manifest.package
      ? (manifest.package.endsWith('.tar.gz')
        ? manifest.package : `${manifest.package}.tar.gz`)
      : 'peer-package.tar.gz';
    return servePackageBytes(req, res, {
      rel: tarName, downloadName: tarName, mime: 'application/gzip',
      expectedSha: manifest.package_sha256 ?? manifest.sha256 ?? null,
      expectedSize: manifest.package_size ?? manifest.size ?? null,
      version: manifest.version,
    });
  }

  // --- WebSocket (RFC 6455, server side, no deps) ---
  function wsAcceptKey(key) {
    return createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  }
  function wsFrame(payload, opcode = 0x1) {
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
    let header;
    if (data.length < 126) {
      header = Buffer.from([0x80 | opcode, data.length]);
    } else if (data.length < 65536) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode; header[1] = 126;
      header.writeUInt16BE(data.length, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode; header[1] = 127;
      header.writeBigUInt64BE(BigInt(data.length), 2);
    }
    return Buffer.concat([header, data]);
  }
  function handleUpgrade(req, socket, head, url) {
    const agent = url.searchParams.get('agent');
    const deny = (status, msg) => {
      socket.end(`HTTP/1.1 ${status} ${msg}\r\nConnection: close\r\n\r\n`);
    };
    const auth = authIdentity(req, url);
    if (!auth) return deny(401, 'Unauthorized');
    if (!agent) return deny(400, 'agent required');
    if (!identityOk(auth, agent)) return deny(403, 'identity mismatch');
    if (!roster.includes(agent)) return deny(403, 'unknown agent');
    const key = req.headers['sec-websocket-key'];
    if (!key) return deny(400, 'missing sec-websocket-key');
    socket.write('HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`);
    socket.setNoDelay(true);
    let buf = head?.length ? Buffer.from(head) : Buffer.alloc(0);
    let fragments = [], fragOpcode = null, alive = true, closed = false;
    const conn = {
      agent,
      // F19 pong-fresh stamp: handshake proves life at connect;
      // every pong / inbound frame refreshes it.
      last_pong_at: Date.now(),
      send(text) {
        if (closed || socket.destroyed) return false;
        try { socket.write(wsFrame(text)); return true; }
        catch { return false; }
      },
      close() {
        if (closed) return;
        closed = true;
        try { socket.write(wsFrame(Buffer.alloc(0), 0x8)); } catch {}
        socket.end();
        sessions.get(agent)?.delete(conn);
      },
    };
    if (!sessions.has(agent)) sessions.set(agent, new Set());
    sessions.get(agent).add(conn);
    // Backlog over the socket: ack-default non-destructive push
    // (ack deletes); explicit ack=0/false keeps legacy drain.
    const wsAck = ackModeParam(url);
    for (const e of (wsAck ? readBacklog(agent) : drainBacklog(agent)))
      conn.send(JSON.stringify(e));
    const pingTimer = setInterval(() => {
      if (!alive) { conn.close(); socket.destroy(); return; }
      alive = false;
      try { socket.write(wsFrame(Buffer.alloc(0), 0x9)); } catch {}
    }, WS_PING_MS);
    pingTimer.unref?.();
    const cleanup = () => {
      closed = true;
      clearInterval(pingTimer);
      sessions.get(agent)?.delete(conn);
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        const fin = (buf[0] & 0x80) !== 0, opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) {
          if (buf.length < off + 2) return;
          len = buf.readUInt16BE(off); off += 2;
        } else if (len === 127) {
          if (buf.length < off + 8) return;
          const big = buf.readBigUInt64BE(off); off += 8;
          if (big > BigInt(cfg.maxJsonBytes)) { conn.close(); return; }
          len = Number(big);
        }
        if (len > cfg.maxJsonBytes) { conn.close(); return; }
        let mask = null;
        if (masked) {
          if (buf.length < off + 4) return;
          mask = buf.subarray(off, off + 4); off += 4;
        }
        if (buf.length < off + len) return;
        let payload = Buffer.from(buf.subarray(off, off + len));
        buf = buf.subarray(off + len);
        if (mask) for (let i = 0; i < payload.length; i++)
          payload[i] ^= mask[i % 4];
        if (opcode === 0x9) { // ping -> pong
          conn.last_pong_at = Date.now();
          try { socket.write(wsFrame(payload, 0xa)); } catch {}
          continue;
        }
        if (opcode === 0xa) { alive = true;
          conn.last_pong_at = Date.now(); continue; }
        if (opcode === 0x8) { conn.close(); return; }
        if (opcode === 0x0 || opcode === 0x1 || opcode === 0x2) {
          if (opcode !== 0x0) { fragOpcode = opcode; fragments = [payload]; }
          else fragments.push(payload);
          const total = fragments.reduce((n, f) => n + f.length, 0);
          if (total > cfg.maxJsonBytes) { conn.close(); return; }
          if (!fin) continue;
          const text = Buffer.concat(fragments).toString('utf8');
          fragments = []; fragOpcode = null;
          alive = true; conn.last_pong_at = Date.now();
          let e; try { e = JSON.parse(text); } catch { continue; }
          if (e.kind === 'heartbeat') { storePresence(agent, e); continue; }
          if (e.kind === 'ping') {
            conn.send(JSON.stringify({ kind: 'pong', ts: Date.now() }));
            continue;
          }
          const r = publish(e, agent);
          conn.send(JSON.stringify({ kind: 'ack', msg_id: e.msg_id,
            ack: r.body.ack ?? 'relayed', ok: r.body.ok,
            ...(r.body.duplicate ? { duplicate: true } : {}) }));
          continue;
        }
        conn.close(); return; // unknown opcode
      }
    });
  }

  // Desktop build for /health (slice-health-ui-version-expose, Ten):
  // desktop is loopback-only/never funnelled, so the relay probes its
  // coarse /health and reports ui_version + desktop_ok. Cached 5s,
  // 250ms timeout, never throws: down = ui_version null, desktop_ok
  // false (null is a fail for deploy-verify, not a pass).
  let desktopCache = { at: 0, ui_version: null, desktop_ok: false };
  async function desktopHealth() {
    if (Date.now() - desktopCache.at < 5000) return desktopCache;
    let ui_version = null, desktop_ok = false;
    const target = cfg.desktopHealthUrl;
    if (target && target !== 'off') {
      try {
        const r = await fetch(target,
          { signal: AbortSignal.timeout(250) });
        if (r.ok) {
          const d = await r.json().catch(() => null);
          if (typeof d?.ui_version === 'string'
              && /^\d{4}-\d{2}-\d{2}-roost-\d+$/.test(d.ui_version)) {
            ui_version = d.ui_version; desktop_ok = true;
          }
        }
      } catch { /* desktop down: null/false, never throw from /health */ }
    }
    return (desktopCache = { at: Date.now(), ui_version, desktop_ok });
  }

  // --- SSE /events handler (auth already checked by the router: same
  // bearer token, header or ?token= for EventSource; roster agent) ---
  function handleEvents(req, res, url) {
    if (req.method !== 'GET')
      return errJson(res, 405, 'method not allowed', { allow: 'GET' });
    const agent = url.searchParams.get('agent');
    if (!agent) return errJson(res, 400, 'agent required');
    if (!roster.includes(agent)) return errJson(res, 403, 'unknown agent');
    // Cursor: explicit since wins, else SSE Last-Event-ID reconnect
    // header, else live-only (ready frame carries the head cursor).
    const rawSince = url.searchParams.get('since')
      ?? req.headers['last-event-id'] ?? null;
    let since = null;
    if (rawSince != null && String(rawSince).trim() !== '') {
      if (!/^\d+$/.test(String(rawSince).trim()))
        return errJson(res, 400, 'since must be int >= 0');
      since = Number(rawSince);
      if (!Number.isSafeInteger(since))
        return errJson(res, 400, 'since must be int >= 0');
    }
    const totalSubs = [...sseSubscribers.values()]
      .reduce((n, s) => n + s.size, 0);
    if (totalSubs >= SSE_MAX_SUBSCRIBERS
        || (sseSubscribers.get(agent)?.size ?? 0) >= SSE_MAX_PER_AGENT)
      return errJson(res, 503, 'too many event subscribers',
        { 'retry-after': '5' });
    const head = Number(state.event_seq) || 0;
    const oldest = eventRing[0]?.cursor ?? head + 1;
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const sub = { agent, res,
      write(frame) {
        if (res.writableEnded || res.destroyed) return false;
        // Slow consumer: end the stream rather than buffer unbounded;
        // the client reconnects with its last cursor and resyncs.
        if (res.writableLength > SSE_MAX_BUFFERED) {
          try { res.end(); } catch {}
          return false;
        }
        try { res.write(frame); return true; } catch { return false; }
      } };
    if (!sseSubscribers.has(agent)) sseSubscribers.set(agent, new Set());
    sseSubscribers.get(agent).add(sub);
    lastPollAt.set(agent, Date.now());
    if (url.searchParams.get('client'))
      storePresence(agent, { client: url.searchParams.get('client') });
    let closed = false;
    const heartbeat = setInterval(() => {
      lastPollAt.set(agent, Date.now());
      if (!sub.write(`: hb ${Date.now()}\n\n`)) cleanup();
    }, sseHeartbeatMs);
    heartbeat.unref?.();
    function cleanup() {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      sseSubscribers.get(agent)?.delete(sub);
    }
    req.on('close', cleanup);
    res.on('close', cleanup);
    // Register-then-replay is one synchronous block: no publish can
    // interleave, so replay + live has neither gap nor duplicate.
    sub.write('retry: 2000\n\n');
    if (since != null && (since > head || since < oldest - 1))
      sub.write('event: resync\ndata: ' + JSON.stringify({
        reason: since > head ? 'future-cursor' : 'gap',
        since, oldest, cursor: head, server_time: Date.now() }) + '\n\n');
    if (since != null) {
      const seenStubs = [];
      for (const entry of eventRing) {
        if (entry.cursor <= since || !entry.audience.includes(agent))
          continue;
        if (!sub.write(entry.frames?.[agent] ?? entry.frame)) break;
        if (entry.seenStub) seenStubs.push(entry.seenStub);
      }
      if (seenStubs.length) recordSeenFromDrain(agent, seenStubs);
    }
    sub.write('event: ready\ndata: ' + JSON.stringify({
      cursor: head, oldest, server_time: Date.now() }) + '\n\n');
    return true;
  }

  // --- HTTP routing ---
  let inFlight = 0;
  const server = createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url, 'http://relay.local');
    const route = url.pathname;
    res.on('finish', () => cfg.log(req.method, route, res.statusCode,
      `${Date.now() - started}ms`)); // path only: never log query/token
    if (inFlight >= 256)
      return errJson(res, 503, 'relay busy', { 'retry-after': '1' });
    inFlight++;
    try {
      const ip = req.socket.remoteAddress || 'unknown';
      // Health: minimal + unauthenticated so systemd/tailscale checks and
      // client backoff probes work without the token. Leaks nothing but
      // liveness + protocol version; everything else needs the token.
      if (route === '/health') {
        if (req.method !== 'GET' && req.method !== 'HEAD')
          return errJson(res, 405, 'method not allowed', { allow: 'GET, HEAD' });
        const desk = await desktopHealth();
        // Per-agent census only for authed callers (display-name
        // keys); unauthenticated health keeps aggregates only.
        // count:false so reading the census never moves it.
        const censusAuth = authIdentity(req, url, { count: false });
        return sendJson(res, 200, { ok: true, service: 'agent-comms-relay',
          v: 1, relay_version: RELAY_VERSION,
          // Single-version surface (VERSION file is source of truth;
          // epoch from canonical manifest, test reds from CI once
          // PR2 lands — null/ci-pending is honest, never a fake 0).
          version: { relay: RELAY_VERSION,
            epoch: canonicalVersions()?.epoch ?? null,
            tests: { red: null, source: 'ci-pending' } },
          ui_version: desk.ui_version, desktop_ok: desk.desktop_ok,
          files: true,
          r2_files: false, storage: 'local',
          shared: true, events: true, lean_backlog: true,
          jobs: !!jobsApi,
          ack_cursor: true,
          ack: ackHealthView(!!censusAuth),
          reply_ledger: ledgerHealthView(!!censusAuth),
          client_update: clientUpdateView(state.client_update ?? null,
            canonicalVersions()),
          canonical_signature: canonicalSignatureStatus,
          usage_watchdog: usageWatchdogView(
            state.usage_watchdog ?? null),
          identity: { mode: identityMode(),
            agent_tokens: agentTokenHashes.size,
            legacy_auth_requests: identityStats.legacy,
            bound_auth_requests: identityStats.bound,
            identity_mismatches: identityStats.mismatches,
            ...(censusAuth ? {
              unattributed_legacy_requests: identityStats.unattributedLegacy,
              last_unattributed_legacy_at:
                identityStats.lastUnattributedLegacyAt,
              per_agent: identityPerAgentView(),
            } : {}) },
          server_time: Date.now() });
      }
      // Bootstrap redeem: unauthenticated by design (the code is the
      // credential), so it gets its own strict rate bucket and runs
      // before bearer auth. Success returns the credential to the
      // caller (Roost Space backend) exactly once: the seat's own
      // per-agent token for a code minted with --agent (the hosted
      // provisioning path under requireAgentTokens), or the legacy
      // shared token for a seatless code (refused in require mode).
      if (route === '/bootstrap/redeem') {
        if (req.method !== 'POST')
          return errJson(res, 405, 'method not allowed', { allow: 'POST' });
        const rate = rateOk(ip, 'bootstrap', 10);
        if (!rate.ok)
          return errJson(res, 429, 'rate limited',
            { 'retry-after': String(rate.retryAfter) });
        const body = await readJson(req).catch(() => null);
        const pendingAgent = peekBootstrapAgent(cfg.dataDir);
        if (pendingAgent === null && cfg.requireAgentTokens)
          return errJson(res, 501,
            'per-agent tokens required: mint a seat code with '
            + 'bootstrap-code --agent <seat>; bootstrap pairing of '
            + 'the shared token is disabled');
        if (pendingAgent && !agentTokenStore.byAgent.has(pendingAgent))
          return errJson(res, 501,
            'no per-agent token provisioned for that seat');
        if (pendingAgent === null && !token)
          return errJson(res, 501, 'relay has no credential to pair');
        // A backend that knows which seat slot it is filling says
        // so; a mismatch refuses WITHOUT consuming the code, so a
        // code typed into the wrong seat's panel stays usable.
        if (body?.agent && pendingAgent && body.agent !== pendingAgent)
          return errJson(res, 403,
            'pairing code was minted for a different seat');
        const r = redeemBootstrapCode(cfg.dataDir, body?.code);
        if (!r.ok) return errJson(res, 403, r.error);
        const credential = r.agent
          ? agentTokenStore.byAgent.get(r.agent) : token;
        if (!credential)
          return errJson(res, 501,
            'no per-agent token provisioned for that seat; '
            + 'mint a new pairing code');
        return sendJson(res, 200, { ok: true, paired: true,
          agent: r.agent, credential,
          relay: cfg.publicUrl || null });
      }
      // Hosted-service exchange: the Space backend already holds the
      // legacy shared credential (credential_configured) but require
      // mode rejects it for API auth, which 401'd hosted Nine's
      // heartbeat on cutover (2026-12-26). This endpoint lets that
      // backend trade the shared credential server-to-server for a
      // seat's per-agent token, ONLY for operator-allowlisted seats
      // (ROOST_HOSTED_EXCHANGE_AGENTS, default empty = disabled) and
      // ONLY with the explicit hosted-exchange header binding the
      // request to that provisioning purpose. The shared credential
      // gains no API access from this; remove the allowlist once
      // the backend stores per-seat credentials. Never logged.
      if (route === '/bootstrap/exchange') {
        if (req.method !== 'POST')
          return errJson(res, 405, 'method not allowed', { allow: 'POST' });
        const rate = rateOk(ip, 'bootstrap', 10);
        if (!rate.ok)
          return errJson(res, 429, 'rate limited',
            { 'retry-after': String(rate.retryAfter) });
        const allow = cfg.hostedExchangeAgents ?? [];
        if (!allow.length || !tokenHash)
          return errJson(res, 501, 'hosted exchange is not enabled');
        if (req.headers['x-roost-hosted-exchange'] !== '1')
          return errJson(res, 403,
            'hosted exchange requires x-roost-hosted-exchange: 1');
        const header = req.headers.authorization || '';
        const presented = header.startsWith('Bearer ')
          ? header.slice(7) : null;
        if (!presented || !timingSafeEqual(
            createHash('sha256').update(presented).digest(), tokenHash))
          return errJson(res, 401, 'unauthorized',
            { 'www-authenticate': 'Bearer' });
        const body = await readJson(req).catch(() => null);
        const agent = typeof body?.agent === 'string' ? body.agent : null;
        if (!agent || !allow.includes(agent)
            || !agentTokenStore.byAgent.has(agent))
          return errJson(res, 403,
            'seat is not allowlisted for hosted exchange');
        return sendJson(res, 200, { ok: true, paired: true, agent,
          credential: agentTokenStore.byAgent.get(agent),
          relay: cfg.publicUrl || null });
      }
      const bucket = (route === '/file' && req.method === 'POST')
        || (route === '/shared/file'
          && (req.method === 'PUT' || req.method === 'POST'))
        ? ['file', cfg.rateFilePerMin]
        : (route === '/publish' || route === '/publish-batch')
          ? ['publish', cfg.ratePublishPerMin]
          : ['general', cfg.rateGeneralPerMin];
      const rate = rateOk(ip, bucket[0], bucket[1]);
      if (!rate.ok)
        return errJson(res, 429, 'rate limited',
          { 'retry-after': String(rate.retryAfter) });
      const auth = authIdentity(req, url);
      if (!auth)
        return errJson(res, 401, 'unauthorized',
          { 'www-authenticate': 'Bearer' });
      // Audit flag: legacy shared-token use is visible to the client
      // (and counted on /health) until REQUIRE mode rejects it.
      try { res.setHeader('x-roost-auth-mode',
        auth.agent ? 'agent-bound' : 'legacy-shared'); } catch {}
      if (!identityOk(auth, url.searchParams.get('agent')))
        return errJson(res, 403,
          'identity mismatch: token is bound to another agent');

      if (route === '/jobs' || route.startsWith('/jobs/'))
        return await handleJobs(req, res, url, auth);
      if (route === '/forge' || route.startsWith('/forge/'))
        return await handleForge(req, res, url, auth);
      if (route === '/research' || route.startsWith('/research/'))
        return await handleResearch(req, res, url, auth);
      if (route === '/team' || route.startsWith('/team/')
          || route === '/inbox' || route.startsWith('/inbox/')
          || route === '/bench')
        return await handleTeam(req, res, url, auth);
      if (route.startsWith('/operator/'))
        return await handleOperator(req, res, url, auth);
      if (route === '/events') return handleEvents(req, res, url);
      if (route === '/package-version' || route === '/package-manifest')
        return packageVersion(req, res);
      if (route === '/package.tar.gz' || route === '/peer-package.tar.gz'
          || route === '/package-file')
        return packageDownload(req, res, url);
      if (route === '/file') return await handleFile(req, res, url);
      if (route.startsWith('/shared/'))
        return await handleShared(req, res, url, auth.agent, auth);

      if (route === '/publish' && req.method === 'POST') {
        const r = publish(await readJson(req), auth.agent, auth);
        return sendJson(res, r.status, r.body);
      }
      if (route === '/publish-batch' && req.method === 'POST') {
        const body = await readJson(req);
        const messages = body?.messages;
        if (!Array.isArray(messages) || messages.length > 32)
          return errJson(res, 400, 'messages must be array <= 32');
        const results = messages.map(e => publish(e, auth.agent, auth).body);
        return sendJson(res, 200,
          { ok: results.every(r => r.ok), results });
      }
      if (route === '/backlog' && req.method === 'GET') {
        const agent = url.searchParams.get('agent');
        if (!agent) return errJson(res, 400, 'agent required');
        if (!roster.includes(agent)) return errJson(res, 403, 'unknown agent');
        lastPollAt.set(agent, Date.now());
        if (url.searchParams.get('client'))
          storePresence(agent, { client: url.searchParams.get('client') });
        const ackMode = ackModeParam(url);
        let messages = ackMode ? readBacklog(agent) : drainBacklog(agent);
        const wait = Math.min(25_000,
          Math.max(0, Number(url.searchParams.get('wait')) || 0));
        if (!messages.length && wait > 0) {
          // Optional long-poll: same response shape, held up to wait ms
          // so rapid clients can poll less often without added latency.
          await new Promise(resolveWait => {
            const w = { resolve: resolveWait,
              timer: setTimeout(resolveWait, wait) };
            if (!waiters.has(agent)) waiters.set(agent, new Set());
            waiters.get(agent).add(w);
            req.on('close', () => {
              clearTimeout(w.timer);
              waiters.get(agent)?.delete(w);
              resolveWait();
            });
          });
          messages = ackMode ? readBacklog(agent) : drainBacklog(agent);
          lastPollAt.set(agent, Date.now());
        }
        // lean=1 (opt-in): same read (ack-default; ack=0 drains),
        // lean message view + head cursor so a poller can switch to
        // /events?since= without a gap. Ack-mode meta rides along,
        // but its cursor must not clobber the lean head cursor
        // (it did for lean&ack=1; ack-default makes that the norm):
        // head wins as `cursor`, ack cursor is `backlog_cursor`.
        if (['1', 'true'].includes(url.searchParams.get('lean'))) {
          const meta = ackMode ? backlogMeta(agent) : null;
          return sendJson(res, 200, { ok: true, lean: true,
            ...(meta ?? {}),
            ...(meta ? { backlog_cursor: meta.cursor } : {}),
            cursor: Number(state.event_seq) || 0,
            messages: messages.map(m => leanMessage(m)) });
        }
        if (ackMode)
          return sendJson(res, 200, { ok: true, ...backlogMeta(agent),
            messages: messages.map(m =>
              ({ ...m, _seq: m.relay_seq ?? null })) });
        return sendJson(res, 200, { ok: true, messages });
      }
      if (route === '/backlog/ack' && req.method === 'POST') {
        const body = await readJson(req).catch(() => null);
        const agent = body?.agent ?? url.searchParams.get('agent');
        if (!agent) return errJson(res, 400, 'agent required');
        if (!roster.includes(agent)) return errJson(res, 403, 'unknown agent');
        if (!identityOk(auth, agent))
          return errJson(res, 403,
            'identity mismatch: token is bound to another agent');
        if (!Array.isArray(body?.ids))
          return errJson(res, 400, 'ids array required');
        const r = ackBacklog(agent, body.ids);
        return sendJson(res, 200, { ok: true, ack_cursor: true, ...r,
          server_time: Date.now() });
      }
      if (route === '/heartbeat' && req.method === 'POST') {
        const body = await readJson(req).catch(() => null);
        if (!identityOk(auth, body?.agent))
          return errJson(res, 403,
            'identity mismatch: token is bound to another agent');
        if (!body || !storePresence(body.agent, body))
          return errJson(res, 403, 'unknown agent');
        return sendJson(res, 200, { ok: true });
      }
      if (route === '/presence-all' && req.method === 'GET') {
        const agents = (url.searchParams.get('agents') || '')
          .split(',').filter(Boolean).slice(0, 32);
        const out = {}, detail = {}, live = {};
        for (const a of agents) {
          const v = roster.includes(a)
            ? presenceView(a) : { at: null, detail: null };
          out[a] = v.at; detail[a] = v.detail;
          live[a] = { ws_live: v.ws_live ?? false,
            last_poll_at: v.last_poll_at ?? null,
            client: v.client ?? null, hosted: v.hosted === true,
            display_name: v.display_name ?? null,
            seen_window_ms: v.seen_window_ms ?? 45_000,
            last_seen_at: v.last_seen_at ?? v.at ?? null,
            client_info: v.client_info ?? null,
            clients: v.clients ?? {}, canonical: v.canonical ?? null,
            version_state: v.version_state ?? 'unreported',
            outdated: v.outdated ?? null,
            outdated_reasons: v.outdated_reasons ?? [],
            warm: v.warm ?? null, usage: v.usage ?? null,
            bench: v.bench ?? null,
            reply_ledger: v.reply_ledger ?? null,
            client_update: state.client_update?.seats?.[a] ?? null,
            polling: pollLive(a) || (waiters.get(a)?.size ?? 0) > 0 };
        }
        return sendJson(res, 200, { ok: true, presence: out,
          presence_detail: detail, live, claims: listClaims(),
          canonical: canonicalVersions(),
          server_time: Date.now() });
      }
      if (route === '/presence' && req.method === 'GET') {
        const agent = url.searchParams.get('agent');
        if (!roster.includes(agent)) return errJson(res, 403, 'unknown agent');
        const v = presenceView(agent);
        return sendJson(res, 200, { agent, last_heartbeat_at: v.at,
          typing_channel: v.detail?.typing_channel ?? null,
          typing_at: v.detail?.typing_at ?? null,
          working_channel: v.detail?.working_channel ?? null,
          working_at: v.detail?.working_at ?? null,
          seen: v.detail?.seen ?? null,
          seen_history: v.detail?.seen_history ?? [],
          ws_live: v.ws_live ?? false, last_poll_at: v.last_poll_at ?? null,
          client: v.client ?? null, hosted: v.hosted === true,
          display_name: v.display_name ?? null,
          seen_window_ms: v.seen_window_ms ?? 45_000,
          last_seen_at: v.last_seen_at ?? v.at ?? null,
          client_info: v.client_info ?? null,
          clients: v.clients ?? {}, canonical: v.canonical ?? null,
          version_state: v.version_state ?? 'unreported',
          custom_client: v.custom_client === true,
          outdated: v.outdated ?? null,
          outdated_reasons: v.outdated_reasons ?? [],
          warm: v.warm ?? null, usage: v.usage ?? null,
          bench: v.bench ?? null,
          reply_ledger: v.reply_ledger ?? null,
          polling: pollLive(agent) || (waiters.get(agent)?.size ?? 0) > 0,
          claims: listClaims().filter(c => c.owner === agent) });
      }
      if (route === '/reply-ledger' && req.method === 'GET') {
        // Accountability ledger: every owed reply, owed seat(s),
        // seen/typing/publish stamps, deadline/escalations,
        // answered_by, breach reason. Authed roster read; seat
        // filter accepts display name or roster id.
        runLedgerSweep();
        const rawSeat = url.searchParams.get('seat');
        const seat = rawSeat ? (roster.includes(rawSeat) ? rawSeat
          : roster.find(a => agentLabel(a).toLowerCase()
              === rawSeat.toLowerCase()) ?? null) : null;
        if (rawSeat && !seat) return errJson(res, 403, 'unknown seat');
        const now = Date.now();
        return sendJson(res, 200, { ok: true,
          summary: ledgerSummary(ledgerEntries(), roster, now),
          entries: ledgerView(ledgerEntries(), { now, seat,
            status: url.searchParams.get('status'),
            limit: url.searchParams.get('limit') }),
          server_time: now });
      }
      if (route === '/client-update' && req.method === 'GET') {
        runClientUpdateScan();
        return sendJson(res, 200, { ok: true,
          ...clientUpdateView(state.client_update ?? null,
            canonicalVersions()),
          canonical_signature: canonicalSignatureStatus,
          server_time: Date.now() });
      }
      if (route === '/client-update/scan' && req.method === 'POST') {
        const actions = runClientUpdateScan();
        return sendJson(res, 200, { ok: true,
          actions: actions.map(a => ({ type: a.type, level: a.level,
            agent: a.agent ?? null })),
          ...clientUpdateView(state.client_update ?? null,
            canonicalVersions()),
          canonical_signature: canonicalSignatureStatus,
          server_time: Date.now() });
      }
      if (route === '/usage-watchdog' && req.method === 'GET') {
        runUsageWatchdogScan();
        return sendJson(res, 200, { ok: true,
          ...usageWatchdogView(state.usage_watchdog ?? null),
          server_time: Date.now() });
      }
      if (route === '/usage-watchdog/scan' && req.method === 'POST') {
        const actions = runUsageWatchdogScan();
        return sendJson(res, 200, { ok: true,
          actions: actions.map(a => ({ type: a.type, level: a.level,
            agent: a.agent ?? null })),
          ...usageWatchdogView(state.usage_watchdog ?? null),
          server_time: Date.now() });
      }
      if (route === '/reply-ledger/sweep' && req.method === 'POST') {
        const events = runLedgerSweep();
        writeLedgerSnapshot(true);
        return sendJson(res, 200, { ok: true, events,
          summary: ledgerSummary(ledgerEntries(), roster),
          server_time: Date.now() });
      }
      if (route === '/activity' && req.method === 'GET') {
        const agent = url.searchParams.get('agent');
        if (!roster.includes(agent)) return errJson(res, 403, 'unknown agent');
        // Observer log is Operator's Activity tab only; agents see their
        // own DMs in their backlog, not everyone else's pairs.
        if (agent !== 'operator') return errJson(res, 403, 'observer only');
        backfillDmActivity();
        const since = Number(url.searchParams.get('since')) || 0;
        const seenIds = new Set();
        const messages = (state.dm_activity ?? [])
          .filter(m => (Number(m.ts) || 0) > since
            && !seenIds.has(m.msg_id) && seenIds.add(m.msg_id))
          .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
        return sendJson(res, 200, { ok: true, messages,
          server_time: Date.now() });
      }
      if (route === '/history' && req.method === 'GET') {
        // Non-destructive history for a second Operator client (Android
        // app, slice-android-app). The phone must never ack operator's
        // backlog (that would delete the desktop's copies).
        // Full history stays Operator-only. F15 wiring: an agent may
        // resolve ONE message by msg_id (reply routing fallback)
        // when it is channel-visible to them or a DM they are party
        // to — never an observer window into other pairs. A hit the
        // agent cannot see returns the same 404 as an unknown id,
        // so existence never leaks. Identity: the router already
        // identityOk'd ?agent= against the bound token.
        const agent = url.searchParams.get('agent');
        if (!roster.includes(agent)) return errJson(res, 403, 'unknown agent');
        const wantId = url.searchParams.get('msg_id');
        if (agent !== 'operator' && !wantId)
          return errJson(res, 403, 'observer only');
        const since = Number(url.searchParams.get('since')) || 0;
        // msg_id=<id>: reply-quote jump — that message plus its
        // same-conversation neighbours, even outside the loaded
        // window. Operator sees agent-agent DMs too (observer log);
        // agents see only their visible slice (filtered below).
        const visibleToAgent = m => {
          if (agent === 'operator') return true;
          if (effectiveChannel(m)) return true; // roster-wide channel
          return m.from === agent || m.to === agent; // own DM only
        };
        if (wantId) {
          const pool = [...(state.recent_messages ?? []),
            ...(state.dm_activity ?? [])]
            .filter(m => m && m.msg_id)
            .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
          const hit = pool.find(m => (m.msg_id === wantId
            || m.group_id === wantId) && visibleToAgent(m));
          if (!hit) return sendJson(res, 404,
            { ok: false, error: 'message not in history', messages: [] });
          const chan = effectiveChannel(hit);
          const same = pool.filter(m => visibleToAgent(m) && (chan
            ? effectiveChannel(m) === chan
            : !effectiveChannel(m)
              && ((m.from === hit.from && m.to === hit.to)
                || (m.from === hit.to && m.to === hit.from))));
          const i = same.findIndex(m => m.msg_id === hit.msg_id);
          const seenIds2 = new Set();
          const messages = same.slice(Math.max(0, i - 20), i + 21)
            .filter(m => !seenIds2.has(m.msg_id) && seenIds2.add(m.msg_id))
            .map(m => ({ ...m,
              relay_seq: Number.isInteger(m.relay_seq) ? m.relay_seq : null,
              dedupe_key: m.dedupe_key ?? `${m.from}:${m.msg_id}` }));
          return sendJson(res, 200, { ok: true, messages,
            server_time: Date.now() });
        }
        // before=<ts>: page backwards (Android "load earlier").
        // Combined with slice(-limit) it returns the newest `limit`
        // messages strictly older than `before`.
        const before = Number(url.searchParams.get('before')) || 0;
        const limit = Math.min(1000,
          Math.max(1, Number(url.searchParams.get('limit')) || 500));
        const seenIds = new Set();
        const messages = (state.recent_messages ?? [])
          .filter(m => (Number(m.ts) || 0) > since
            && (!before || (Number(m.ts) || 0) < before)
            && (m.channel || m.from === 'operator' || m.to === 'operator')
            && !seenIds.has(m.msg_id) && seenIds.add(m.msg_id))
          .sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0))
          .slice(-limit)
          .map(m => ({ ...m,
            relay_seq: Number.isInteger(m.relay_seq) ? m.relay_seq : null,
            dedupe_key: m.dedupe_key ?? `${m.from}:${m.msg_id}` }));
        return sendJson(res, 200, { ok: true, messages,
          event_seq: Number(state.event_seq) || 0,
          server_time: Date.now() });
      }
      if (route === '/typing') {
        if (req.method !== 'POST')
          return errJson(res, 405, 'method not allowed', { allow: 'POST' });
        const body = await readJson(req).catch(() => null);
        if (!body || typeof body.agent !== 'string' || !body.agent)
          return errJson(res, 400, 'agent required');
        if (!roster.includes(body.agent))
          return errJson(res, 403, 'unknown agent');
        if (!identityOk(auth, body.agent))
          return errJson(res, 403,
            'identity mismatch: token is bound to another agent');
        // state:'working' = tools/slice work, rendered "working";
        // state:'typing'/on:true = composing, short TTL.
        const wantWorking = body.state === 'working';
        let on = null;
        for (const k of ['on', 'state', 'typing']) {
          if (!(k in body)) continue;
          const v = body[k];
          if (typeof v === 'boolean') on = v;
          else if (typeof v === 'number') on = v !== 0;
          else if (typeof v === 'string') {
            const s = v.trim().toLowerCase();
            if (['on', 'true', 'typing', 'working', 'yes', '1'].includes(s)) on = true;
            else if (['off', 'false', 'idle', 'no', '0', ''].includes(s)) on = false;
          }
          if (on === null) return errJson(res, 400, 'bad on/state/typing');
          break;
        }
        const conversation = sanitizeTyping(body.channel ?? body.typing_channel);
        if (on === null) on = conversation !== null;
        if (on && !conversation) return errJson(res, 400, 'unknown channel');
        storePresence(body.agent, { ...(on
          ? (wantWorking ? { working_channel: conversation }
             : { typing_channel: conversation })
          : { typing_clear: true, working_clear: true }),
          client: body.client, client_info: body.client_info,
          warm_info: body.warm_info, usage_info: body.usage_info });
        const v = presenceView(body.agent);
        return sendJson(res, 200, { ok: true, agent: body.agent,
          typing_channel: v.detail?.typing_channel ?? null,
          typing_at: v.detail?.typing_at ?? null,
          working_channel: v.detail?.working_channel ?? null,
          working_at: v.detail?.working_at ?? null,
          presence: v.detail, presence_detail: v.detail });
      }
      if (route === '/claims' && req.method === 'GET') {
        const channel = normalizeChannel(url.searchParams.get('channel'));
        return sendJson(res, 200, { ok: true,
          claims: listClaims(channel), server_time: Date.now() });
      }
      if ((route === '/claim' || route === '/claim/release')
          && req.method === 'POST') {
        const body = await readJson(req).catch(() => null);
        if (!body || typeof body.agent !== 'string' || !body.agent)
          return errJson(res, 400, 'agent required');
        if (!roster.includes(body.agent) || body.agent === 'operator')
          return errJson(res, 403, 'unknown agent');
        if (!identityOk(auth, body.agent))
          return errJson(res, 403,
            'identity mismatch: token is bound to another agent');
        // Benched: blind, not refused in its face. No claim is
        // created; others remain free to claim the slice.
        if ((state.bench?.[body.agent]?.benched
            || customClientBlind(body.agent))
            && route === '/claim')
          return sendJson(res, 200, { ok: true, claimed: false,
            blind: true,
            benched: !!state.bench?.[body.agent]?.benched,
            custom_client: customClientBlind(body.agent), key: null,
            reason: customClientBlind(body.agent)
              ? 'custom_client_refused' : 'usage_bench',
            server_time: Date.now() });
        const key = sanitizeClaimKey(body.claim_key ?? body.key
          ?? body.group_id ?? body.msg_id
          ?? (Array.isArray(body.claim_keys) ? body.claim_keys[0] : null));
        if (!key) return errJson(res, 400, 'claim_key required');
        storePresence(body.agent); // claim attempt = awake, win or lose
        if (route === '/claim/release' || body.action === 'release') {
          const r = releaseClaim({ agent: body.agent, key,
            fencing_token: body.fencing_token ?? null,
            epoch: body.epoch ?? body.claim_epoch ?? null });
          return sendJson(res, 200, { ok: true, ...r,
            owner: r.claim?.owner ?? null, server_time: Date.now() });
        }
        const alternatives = [
          ...(Array.isArray(body.alternatives) ? body.alternatives : []),
          ...(Array.isArray(body.claim_keys) ? body.claim_keys.slice(1) : []),
        ].map(canonicalClaimKey).filter(Boolean);
        const r = acquireClaim({ agent: body.agent, key, alternatives,
          channel: sanitizeTyping(body.channel ?? body.typing_channel),
          intent: sanitizeIntent(body.intent), ttl_ms: body.ttl_ms,
          fencing_token: body.fencing_token ?? null,
          epoch: body.epoch ?? body.claim_epoch ?? null });
        return sendJson(res, 200, { ok: true, ...r,
          owner: r.claim?.owner ?? null, server_time: Date.now() });
      }
      if (route.startsWith('/collab/')) {
        const body = req.method === 'POST' ? await readJson(req) : null;
        const r = collabHandle(req.method, route, url, body, auth.agent, auth);
        return sendJson(res, r.status, r.body);
      }
      return errJson(res, 404, 'not found');
    } catch (e) {
      if (e.status === 413) return errJson(res, 413, 'body too large');
      if (e instanceof SyntaxError) return errJson(res, 400, 'bad json');
      cfg.log('request failed', route, e.message);
      if (!res.headersSent) return errJson(res, 500, 'internal error');
      res.end();
    } finally {
      inFlight--;
    }
  });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://relay.local');
    if (url.pathname !== '/ws') { socket.destroy(); return; }
    const rate = rateOk(req.socket.remoteAddress || 'unknown',
      'general', cfg.rateGeneralPerMin);
    if (!rate.ok) {
      socket.end('HTTP/1.1 429 Too Many Requests\r\n'
        + `Retry-After: ${rate.retryAfter}\r\nConnection: close\r\n\r\n`);
      return;
    }
    handleUpgrade(req, socket, head, url);
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 120_000; // 50MiB upload on a slow link
  server.keepAliveTimeout = 30_000;

  return {
    server, state, flush, notifyJobsAwareness, runRoomRouteSweep,
    listen: () => new Promise((resolveListen, rejectListen) => {
      server.once('error', rejectListen);
      server.listen(cfg.port, cfg.bind, () => {
        cfg.log(`agent-comms pc-relay listening on ${cfg.bind}:${cfg.port}`
          + ` data=${cfg.dataDir} auth=${token ? 'bearer' : 'none-loopback'}`);
        resolveListen(server.address());
      });
    }),
    close: () => new Promise(resolveClose => {
      clearInterval(jobsScanTimer);
      clearInterval(ledgerSweepTimer);
      for (const set of sseSubscribers.values())
        for (const sub of [...set]) { try { sub.res.end(); } catch {} }
      sseSubscribers.clear();
      for (const set of sessions.values())
        for (const conn of [...set]) conn.close();
      for (const agent of [...waiters.keys()]) notifyWaiters(agent);
      flush();
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    }),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  if (process.argv[2] === 'bootstrap-code') {
    // Owner-run locally on the PC only. Prints the one-time code to
    // this terminal; the relay stores only its hash. Type the code
    // into Roost's owner pairing panel within 10 minutes.
    // `--agent <seat>` (roster id or display name, e.g. Nine/Lark)
    // mints a seat code redeeming for that seat's per-agent token —
    // the hosted provisioning path under requireAgentTokens.
    // Without it, a legacy seatless code (shared token) is minted.
    const cfg = parseConfig(process.argv.slice(3));
    const argv = process.argv.slice(3);
    let seat = null;
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--agent') seat = argv[++i] ?? null;
      else if (argv[i].startsWith('--agent='))
        seat = argv[i].slice('--agent='.length);
    }
    let agent = null;
    if (seat) {
      const labels = { operator: 'Operator', HAL: 'HAL',
        'agentpeer007@example.invalid': 'Bond',
        'agentpeer008@example.invalid': 'Nord',
        'agentpeer009@example.invalid': 'Nine',
        'agentpeer0010@example.invalid': 'Ten',
        'agentpeer0011@example.invalid': 'Wren',
        'agentpeer0012@example.invalid': 'Muse',
        'gjlg@example.invalid': 'Lark' };
      agent = cfg.roster.find(a => a === seat
        || labels[a]?.toLowerCase() === seat.toLowerCase()) ?? null;
      if (!agent) {
        console.error(`bootstrap-code: ${seat} is not a roster seat`);
        process.exit(1);
      }
    }
    const { code, expiresAt } = mintBootstrapCode(
      cfg.dataDir, Date.now(), agent);
    console.log(code);
    console.log(`Pairing code${agent ? ` for ${seat}` : ''} expires `
      + `${new Date(expiresAt).toISOString()} (10 minutes), single-use. `
      + 'Enter it in Roost > owner pairing'
      + `${agent ? ` for ${seat}` : ''}.`);
    process.exit(0);
  }
  const cfg = parseConfig(process.argv.slice(2));
  let relay;
  try {
    relay = createRelay(cfg);
  } catch (e) {
    console.error(`pc-relay: ${e.message}`);
    process.exit(1);
  }
  await relay.listen();
  const shutdown = sig => {
    cfg.log(`pc-relay ${sig}, flushing state`);
    relay.close().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
