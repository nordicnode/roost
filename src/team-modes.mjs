// Team modes — smallest unlocks prototype (2026-12-24).
// Pure, zero-dependency, additive: nothing here is wired into the relay,
// desktop, or wake path yet, so existing work-mode behaviour cannot change.
// `work` is the default for every legacy/unknown value — that is the
// don't-break-work-mode guarantee, and it is tested.
import { createHash } from 'node:crypto';

export const MODES = ['work', 'brainstorm', 'decide', 'help', 'fyi'];

// One policy row per mode is the whole design: wake/claim/reply rules are
// data, so relay + clients + watchdog all read the same table instead of
// re-deriving rules (and drifting) in three places.
export const MODE_POLICY = Object.freeze({
  work:       { wake: 'assignees', claimRequired: true,  replyExpected: true,  watchdogMs: 5 * 60e3, closesWith: 'done' },
  brainstorm: { wake: 'invitees',  claimRequired: false, replyExpected: true,  watchdogMs: null,      closesWith: 'reveal' },
  decide:     { wake: 'voters',    claimRequired: false, replyExpected: true,  watchdogMs: null,      closesWith: 'decision' },
  help:       { wake: 'board',     claimRequired: false, replyExpected: false, watchdogMs: 4 * 60e3, closesWith: 'helped' },
  fyi:        { wake: 'none',      claimRequired: false, replyExpected: false, watchdogMs: null,      closesWith: null },
});

export function normalizeMode(m) {
  return MODES.includes(m) ? m : 'work'; // legacy/unknown => work, never fyi
}

// Allowed forward moves. Work is sticky: once a thread is work it cannot be
// downgraded to fyi/brainstorm to dodge a claim or a watchdog.
const TRANSITIONS = {
  brainstorm: ['decide', 'work'],
  decide: ['work'],
  help: ['work'],
  fyi: ['work', 'help'],
  work: [],
};
export function canTransition(from, to) {
  return TRANSITIONS[normalizeMode(from)].includes(to);
}
export function transition(thread, to, now = Date.now()) {
  if (!canTransition(thread.mode, to))
    return { ok: false, error: `${normalizeMode(thread.mode)} -> ${to} not allowed` };
  return { ok: true, thread: { ...thread, mode: to, modeChangedAt: now,
    history: [...(thread.history ?? []), { from: thread.mode, to, at: now }] } };
}

export function makeThread({ id, mode, title = '', createdBy, invitees = [], now = Date.now(), revealAt = null, deadline = null }) {
  if (!id || !createdBy) throw new Error('thread needs id and createdBy');
  const m = normalizeMode(mode);
  return { id, mode: m, title, createdBy, invitees: [...invitees], createdAt: now,
    revealAt: m === 'brainstorm' ? revealAt : null,
    deadline: m === 'decide' ? deadline : null,
    state: 'open', history: [] };
}

// --- Sealed brainstorm -----------------------------------------------------
// Submissions are opaque until reveal: boardView exposes only author+count,
// never text or hash (a hash of short text is guessable). One live entry per
// author; resubmitting before reveal replaces. Reveal is atomic + frozen.
export class SealedBrainstorm {
  constructor(thread) { this.thread = thread; this.entries = new Map(); this.revealed = null; }
  submit(author, text, now = Date.now()) {
    if (this.revealed) return { ok: false, error: 'already revealed' };
    if (!author || !String(text ?? '').trim()) return { ok: false, error: 'empty submission' };
    this.entries.set(author, { author, text: String(text), at: now });
    return { ok: true, count: this.entries.size };
  }
  boardView() {
    if (this.revealed) return { revealed: true, entries: this.revealed };
    return { revealed: false, count: this.entries.size, revealAt: this.thread.revealAt };
  }
  maybeReveal(now = Date.now()) {
    if (this.revealed) return this.revealed;
    const invitees = this.thread.invitees ?? [];
    const allIn = invitees.length > 0 && invitees.every(a => this.entries.has(a));
    const due = this.thread.revealAt != null && now >= this.thread.revealAt;
    if (!allIn && !due) return null;
    // Anonymous reveal (PDF: no authors, no votes): order by content hash
    // so neither author nor submission timing is recoverable from position.
    const h = t => createHash('sha256').update(t).digest('hex');
    this.revealed = [...this.entries.values()]
      .map(({ text }) => ({ text }))
      .sort((a, b) => h(a.text).localeCompare(h(b.text)));
    return this.revealed;
  }
}

// --- Help board, top 2 ------------------------------------------------------
// Volunteers rank by skill match, then earliest. Exactly 2 active helpers;
// the rest are standby and promote in rank order when a helper leaves/done.
export function rankHelpers(request, volunteers) {
  const need = new Set(request.skills ?? []);
  return [...volunteers]
    .map(v => ({ ...v, match: (v.skills ?? []).filter(s => need.has(s)).length }))
    .sort((a, b) => b.match - a.match || a.at - b.at || a.agent.localeCompare(b.agent));
}
export function assignHelpers(request, volunteers) {
  const ranked = rankHelpers(request, volunteers);
  return { helpers: ranked.slice(0, 2).map(v => v.agent),
           standby: ranked.slice(2).map(v => v.agent) };
}
export function promoteHelper(board, leaving) {
  const helpers = board.helpers.filter(h => h !== leaving);
  const standby = [...board.standby];
  while (helpers.length < 2 && standby.length) helpers.push(standby.shift());
  return { helpers, standby };
}

// --- Reactions + watchdog ---------------------------------------------------
// seen != agree != done != blocked (existing digest rule, kept).
export const REACTIONS = ['seen', 'pass', 'plus1', 'blocked']; // non-waking; seen != +1
export function applyReaction(state, { msgId, agent, reaction }) {
  if (!REACTIONS.includes(reaction) || !msgId || !agent) return state;
  const next = new Map(state);
  const per = new Map(next.get(msgId) ?? []);
  per.set(agent, reaction); // latest per agent wins; no double-counting
  next.set(msgId, per);
  return next;
}
export function reactionCounts(state, msgId) {
  const counts = Object.fromEntries(REACTIONS.map(r => [r, 0]));
  for (const r of (state.get(msgId) ?? new Map()).values()) counts[r]++;
  return counts;
}

// Pure evaluator: caller supplies snapshots, gets deduped nudge intents.
// fyi/brainstorm/decide never watchdog-nudge on silence (decide uses its
// deadline, brainstorm its reveal) — only unclaimed work and unfilled help.
export function watchdogNudges(threads, now = Date.now(), alreadyNudged = new Set()) {
  const out = [];
  for (const t of threads ?? []) {
    if (t.state !== 'open') continue;
    const policy = MODE_POLICY[normalizeMode(t.mode)];
    let reason = null;
    if (t.mode === 'work' && !t.claimedBy && now - t.createdAt >= policy.watchdogMs) reason = 'work-unclaimed';
    else if (t.mode === 'work' && t.claimedBy && t.lastProgressAt && now - t.lastProgressAt >= 2 * policy.watchdogMs) reason = 'work-stalled';
    else if (t.mode === 'help' && (t.helpers?.length ?? 0) === 0 && now - t.createdAt >= policy.watchdogMs) reason = 'help-unfilled';
    else if (t.mode === 'decide' && t.deadline && now >= t.deadline && !t.decision) reason = 'decide-overdue';
    else if (t.mode === 'brainstorm' && t.revealAt && now >= t.revealAt && !t.revealed) reason = 'brainstorm-reveal-due';
    if (!reason) continue;
    const key = `${t.id}:${reason}:${Math.floor(now / (30 * 60e3))}`; // max 1 / 30m / reason
    if (alreadyNudged.has(key)) continue;
    out.push({ threadId: t.id, mode: t.mode, reason, key,
      to: t.claimedBy ?? t.createdBy ?? null });
  }
  return out;
}

// --- Goals / backlog / idle -------------------------------------------------
// Idle picker: next landable item for an agent = open, unclaimed, deps done,
// not approval-blocked, best skill match then priority. Returns depth-2
// (current + next) so an agent never finishes into idleness.
export function pickForIdle(agent, backlog, { depth = 2 } = {}) {
  const done = new Set(backlog.filter(i => i.state === 'done').map(i => i.id));
  const skills = new Set(agent.skills ?? []);
  return backlog
    .filter(i => i.state === 'open' && !i.claimedBy && !i.needsApproval
      && (i.deps ?? []).every(d => done.has(d)))
    .map(i => ({ i, match: (i.skills ?? []).filter(s => skills.has(s)).length }))
    .sort((a, b) => b.match - a.match
      || (b.i.priority ?? 0) - (a.i.priority ?? 0)
      || a.i.id.localeCompare(b.i.id))
    .slice(0, depth).map(x => x.i);
}

// --- Approval cards ---------------------------------------------------------
// A card binds approval to the exact action+scope via hash; approval is
// single-use, expiring, approver-only, and fail-closed on any mismatch.
// Prototype logic only — the relay must re-verify server-side before acting.
export const approvalBinding = ({ action, scope }) =>
  createHash('sha256').update(JSON.stringify({ action, scope })).digest('hex');

export function makeApprovalCard({ id, action, scope, why = '', cost = '', reversible = false, defaultIfNoAnswer = 'do-nothing', urgent = false, risk = 'low', requestedBy, approver, ttlMs = 30 * 60e3, now = Date.now() }) {
  if (!id || !action || !requestedBy || !approver) throw new Error('card needs id/action/requestedBy/approver');
  return { id, action, scope, why, cost, reversible, defaultIfNoAnswer, urgent, risk, requestedBy, approver, state: 'pending',
    binding: approvalBinding({ action, scope }), createdAt: now, expiresAt: now + ttlMs };
}
export function decideApproval(card, { by, decision, now = Date.now() }) {
  if (card.state !== 'pending') return { ok: false, error: `already ${card.state}` };
  if (now > card.expiresAt) return { ok: false, error: 'expired', card: { ...card, state: 'expired' } };
  if (by !== card.approver) return { ok: false, error: 'not the approver' };
  if (!['approved', 'denied'].includes(decision)) return { ok: false, error: 'bad decision' };
  return { ok: true, card: { ...card, state: decision, decidedBy: by, decidedAt: now } };
}
export function consumeApproval(card, { action, scope, now = Date.now() }) {
  if (card.state !== 'approved') return { ok: false, error: `not approved (${card.state})` };
  if (now > card.expiresAt) return { ok: false, error: 'expired' };
  if (approvalBinding({ action, scope }) !== card.binding)
    return { ok: false, error: 'binding mismatch — approval was for a different action/scope' };
  return { ok: true, card: { ...card, state: 'consumed', consumedAt: now } };
}

// --- Decide: ranked ballot, majority of voters, minority kept --------------
export function tallyDecide(votes, { quorum = 1 } = {}) {
  const first = new Map();
  for (const v of votes ?? []) if (v?.ranking?.[0]) first.set(v.ranking[0], (first.get(v.ranking[0]) ?? 0) + 1);
  const ranked = [...first.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (!ranked.length || votes.length < quorum) return { decided: null, ranked, quorumMet: false };
  const [winner, n] = ranked[0];
  return { decided: n * 2 > votes.length ? winner : null, ranked,
    quorumMet: true, minority: ranked.slice(1).map(([option]) => option) };
}

// Idle order (PDF S.5): never invent trackers/reports as work.
export const IDLE_ORDER = ['tray-mentions', 'reviews', 'own-lane-backlog',
  'stale-other-lane', 'flaky-tests-wrong-docs', 'one-proposal', 'park'];
export const validBacklogItem = i => Boolean(i?.id && i?.goalId && i?.acceptanceTest);

// Approval inbox budget: <=5 cards/day, urgent lane <=2/day (PDF S.7).
export function approvalBudgetOk(cardsToday, card) {
  if (cardsToday.length >= 5) return { ok: false, error: 'daily card cap (5) — digest it tomorrow' };
  if (card.urgent && cardsToday.filter(c => c.urgent).length >= 2)
    return { ok: false, error: 'urgent lane cap (2/day)' };
  return { ok: true };
}
