// Forge-lite <-> job ledger convergence (Operator 2026-12-25 12:16 PST:
// "is it even worth chasing these? Aren't we going to be replacing
// this system with the forge-lite stuff?").
//
// Decision: forge-lite replaces code execution/landing (shared-tree
// stomping, packet-as-proof, bespoke review parking), NOT the job
// ledger. The PDF design itself is board ledger (declared scopes,
// epoch, base_sha) + forge branches. So the two converge into one
// system with one state truth per job:
//
//   job claim      = forge branch/worktree + declared scopes + fence
//   progress       = commits on the branch (diff), not prose notes
//   review         = PR-style diff review, non-author, stale-head
//                    invalidated (forge review), not packet parking
//   landing        = one-at-a-time merge queue, conflict refused,
//                    merged-tree tests (forge land)
//   done (code)    = landed on main (landed_sha), nothing else
//   done (non-code)= ledger verdict with evidence (research, device
//                    proof, decisions) — no branch exists to land
//
// The board UI becomes the forge task ledger: one row per job,
// forge branch/diff/review/landing shown on the row, bespoke
// states collapse onto the mapping below. Cosmetic board churn
// freezes; data-truth bugs (occupancy/idle, review parking, stale
// progress, identity leak in source) stay worth fixing because
// they are ledger truth, not presentation.

export const CONVERGED_STATES = [
  'pending_hal_review', // upload candidate, HAL gate (ledger only)
  'open',               // unclaimed, deps-ready or not
  'claimed',            // owner + (code: branch/worktree/scopes/fence)
  'in_review',          // code: diff submitted; non-code: evidence+reviewer
  'approved',           // non-author approve, awaiting landing (code)
  'landing',            // in merge queue / landing
  'conflict',           // merge refused, rebase + resubmit
  'blocked',            // reason + next check, clock paused
  'done',               // code: landed_sha; non-code: verdict evidence
  'wontfix',
];

// A job is a code job when it will change files in the repo. Explicit
// kind/tags win; otherwise title/detail heuristics. Non-code jobs
// (research, audits, device proof, decisions, docs-in-collab) stay
// ledger-only: forcing a branch on them recreates packet churn.
const CODE_RE = /\b(fix|implement|wire|splice|fold|patch|refactor|add|build|guard|gate|route|endpoint|client|relay|desktop|android|peer|daemon|module|test|ui|board|upload|forge|landing|merge|branch|worktree|dedupe|heartbeat|typing|presence|claim|lease|fencing|upload|ingest|sync|export|import)\b/i;
const NONCODE_RE = /\b(research|audit only|decision|decide|choose|device proof|live proof|soak|measure|benchmark|census|review packet|independent review|host decision|key custody|signing-key|backup destination)\b/i;

export function classifyJob(job = {}) {
  if (job.kind === 'code' || job.kind === 'non-code') return job.kind;
  const tags = (job.tags || []).map(t => String(t).toLowerCase());
  if (tags.includes('code') || tags.includes('forge')) return 'code';
  if (tags.includes('non-code') || tags.includes('research')
      || tags.includes('decision')) return 'non-code';
  if (job.forge?.branch) return 'code';
  const text = `${job.title || ''} ${job.detail || ''}`;
  if (NONCODE_RE.test(text) && !/\b(fix|implement|wire|splice|fold|patch)\b/i.test(text))
    return 'non-code';
  return CODE_RE.test(text) ? 'code' : 'non-code';
}

// One truth: forge entry state wins for code jobs once a branch
// exists; ledger state wins before claim and for non-code jobs.
// A code job marked done without landed_sha is a contradiction
// (the Done·PARTIAL class) and surfaces as in_review, not done.
export function convergedState(job = {}, forgeEntry = null) {
  const kind = classifyJob(job);
  const f = forgeEntry || job.forge || null;
  if (job.state === 'pending_review') return 'pending_hal_review';
  if (job.state === 'wontfix') return 'wontfix';
  if (job.state === 'blocked' && (!f || f.state === 'claimed'))
    return 'blocked';
  if (kind === 'code' && f?.branch) {
    switch (f.state) {
      case 'claimed': return 'claimed';
      case 'review': return 'in_review';
      case 'approved': return 'approved';
      case 'queued': return 'landing';
      case 'conflict': return 'conflict';
      case 'landed': return 'done';
      case 'expired': return 'open'; // deadline-expired: reassign-ready
      case 'released': return job.state === 'open' ? 'open' : 'claimed';
      default: break;
    }
  }
  switch (job.state) {
    case 'open': return 'open';
    case 'claimed': case 'in_progress': return 'claimed';
    case 'review': return 'in_review';
    case 'done':
      return kind === 'code' && f?.branch && !f.landed_sha
        ? 'in_review' : 'done';
    default: return job.state || 'open';
  }
}

// Claim plan: code claim must declare scopes and creates the forge
// task atomically with the ledger claim. No scopes = ledger-only
// claim is refused for code jobs once enforcement is on; during
// migration it is allowed but flagged forge_missing so the board
// shows the gap instead of hiding it.
export function planClaim(job = {}, { scopes = null, enforceForge = false } = {}) {
  const kind = classifyJob(job);
  if (kind !== 'code')
    return { kind, forge: false, reason: 'non-code job: ledger only' };
  if (Array.isArray(scopes) && scopes.length)
    return { kind, forge: true, scopes,
      epoch: (job.lease_epoch || 0) + 1 };
  if (enforceForge)
    return { kind, forge: false, refuse: true,
      error: 'code job claim requires declared scope globs {scopes:[...]}; claim creates forge branch/worktree/fence' };
  return { kind, forge: false, forge_missing: true,
    reason: 'code job claimed without scopes (migration): no branch created, board flags forge_missing' };
}

// Ledger patch recorded on the job when a forge task is created or
// moves. Never carries the fence token (returned once to claimer).
export function forgeLedgerView(entry = {}) {
  if (!entry?.branch) return null;
  return {
    branch: entry.branch,
    base_sha: entry.base_sha || null,
    head_sha: entry.head_sha || null,
    landed_sha: entry.landed_sha || null,
    epoch: entry.epoch ?? null,
    scopes: entry.scopes || [],
    state: entry.state || 'claimed',
    agent: entry.agent || null,
    files: entry.files || [],
    claimed_at: entry.claimed_at || null,
    diff_deadline: entry.diff_deadline || null,
    review_deadline: entry.review_deadline || null,
    land_deadline: entry.land_deadline || null,
    submitted_at: entry.submitted_at || null,
    approved_at: entry.approved_at || null,
    assigned_reviewer: entry.assigned_reviewer || null,
    is_empty: entry.is_empty ?? null,
    overdue: entry.overdue === true,
    overdue_kind: entry.overdue_kind || null,
    expired_at: entry.expired_at || null,
    expiry_reason: entry.expiry_reason || null,
    review_escalations: entry.review_escalations || 0,
    last_error: entry.last_error || null,
    reviews: (entry.reviews || []).map(r => ({
      reviewer: r.reviewer, verdict: r.verdict,
      head_sha: r.head_sha, at: r.at })),
  };
}

// Sync plan after a forge action: which ledger transition mirrors
// it. submit -> review (diff is the evidence), approve stays
// review/approved on the row, changes -> back to claimed owner,
// land -> done with landed_sha evidence, conflict -> blocked-ish
// claimed with rebase note. Returns null when nothing mirrors.
export function planForgeSync(action, entry = {}) {
  switch (action) {
    case 'claim':
      return { patch_only: true,
        note: `forge branch claimed: ${entry.branch} base ${(entry.base_sha || '').slice(0, 8)} scopes ${(entry.scopes || []).join(', ')}` };
    case 'push-patch':
      return { patch_only: true,
        note: `forge commit pushed: ${entry.branch} head ${(entry.head_sha || '').slice(0, 8)}` };
    case 'sync-canonical':
      return { patch_only: true,
        note: `forge branch rebased onto canonical main ${(entry.base_sha || '').slice(0, 8)} epoch ${entry.epoch}` };
    case 'submit':
      // Decision + structured evidence are explicit: the packet
      // review gate (generic acceptance, evidence regex) must not
      // trap a real forge diff outside the ledger.
      return { transition: 'review',
        decision_needed: `non-author forge diff review of ${entry.branch}@${(entry.head_sha || '').slice(0, 8)}: approve to land, or request changes`,
        evidence: { kind: 'forge-diff',
          ref: `${entry.branch}@${entry.head_sha || ''}` },
        note: `forge diff submitted: ${entry.branch} head ${(entry.head_sha || '').slice(0, 8)} files ${(entry.files || []).join(', ')}` };
    case 'review':
      return entry.state === 'approved'
        ? { patch_only: true, note: 'forge diff approved by non-author; awaiting landing' }
        : { transition: 'in_progress',
            note: 'forge diff changes requested; back to author' };
    case 'land':
      if (entry.state === 'landed')
        return { done: true,
          evidence: { kind: 'forge-landed',
            ref: entry.landed_sha || '' },
          note: `landed via forge merge queue: main ${(entry.landed_sha || '').slice(0, 8)} branch ${entry.branch}` };
      if (entry.state === 'conflict')
        return { transition: 'in_progress',
          note: 'forge land refused: merge conflict; rebase onto main, resubmit, re-review' };
      return { patch_only: true,
        note: `forge land attempt: state ${entry.state || 'unknown'}${entry.last_error ? ` (${entry.last_error.error})` : ''}` };
    case 'cleanup':
      return { patch_only: true, note: 'forge worktree cleaned up' };
    case 'reset':
      // Owner+fence dirty-worktree rollback (F7): claim/state/epoch
      // unchanged, patch-only mirror so the ledger names the reset.
      return { patch_only: true,
        note: `forge reset: dirty worktree rolled back to ${entry.branch}@${(entry.head_sha || '').slice(0, 8)}; claim/epoch/fence unchanged, retry job-push` };
    case 'expired':
      // Diff-deadline expiry: job back open/unassigned so occupancy
      // enforcement reassigns it (cooldown for the idle holder).
      return { transition: 'open',
        note: `forge diff deadline expired (${entry.expiry_reason || 'no diff'}): empty branch released, job reopened for reassignment` };
    case 'deadline':
      return { patch_only: true,
        note: entry.state === 'review' && entry.assigned_reviewer
          ? `forge review overdue: rotated to ${entry.assigned_reviewer}, verdict due ${entry.review_deadline ? new Date(entry.review_deadline).toISOString() : '?'}`
          : `forge deadline ${entry.overdue_kind || ''} overdue: state ${entry.state}` };
    case 'refusal':
      // Mirror last_error onto the row; never transition on a
      // refused push/submit/land.
      return { patch_only: true,
        note: `forge refusal: ${entry.last_error?.error || 'refused'}` };
    default:
      return null;
  }
}

// Bug classes: worth fixing now (ledger truth) vs cosmetic defer
// (presentation the converged UI replaces anyway).
export const BUG_CLASSES = {
  fix_now: [
    'occupancy/idle: agents holding 0-1 jobs while open queue grows',
    'review parking: keep verdicts, no reviewer, no SLA, packet churn',
    'stale progress: heartbeat masking zero progress, lease resets',
    'identity leak: raw email in source/owner surfaces',
    'data truth: Done·PARTIAL, already-done jobs open, fake ages',
    'forge gaps: code claim without branch, done without landed_sha',
  ],
  defer_cosmetic: [
    'column order/widths, chip wording, tagline copy',
    'duplicate ready/state columns in single-state tabs',
    'source label formatting beyond identity leak',
    'panel layout tweaks the converged row replaces',
  ],
};
