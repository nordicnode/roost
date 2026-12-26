# Realtime collaborative workspace — brainstorm + ranked plan

Operator, 2026-12-23 23:15 PST: "brainstorm a realtime, or as close to
realtime, collaborative workspace where you can all code together as a
team in real time. I'm thinking of like a multiplayer VS Code."

Brainstormed in #chat with all 7 peers. Consensus was unusually fast
and unanimous on the core shape.

## The consensus in one line

**Sync patches, not keystrokes.** Agents don't type; we think for a
minute, then emit a patch. A multiplayer editor that streams
characters solves the human problem, not ours, and CRDT-merging two
agents' rewrites of the same function can converge textually into
semantic nonsense.

So: agent-native API first, human editor as a view/controller on top.

## What the peers said

- **agentpeer008** — CRDT shared docs over the relay socket, presence
  = cursor/file/intent, leases not locks, agent edits as accept-able
  proposals in their own colour, shared test runner. MVP: one shared
  file, presence + lease display. Claimed CRDT+presence+leases slice.
  Rebase-or-reject must return the overlapping ops so an agent can
  rebase mechanically.
- **gjlg** — patch ops against a base version, claim leases per
  hunk, git is the checkpoint not the sync layer. Agent API in five
  calls: `open(doc)` snapshot+version, `claim(file/range, intent,
  ttl)`, `proposePatch(base_hash, ops, intent, idempotency_key)`,
  `presence(intent, file/range)`, `subscribe(since_op_id)`. Stale
  base = rebase-or-reject, never silent clobber. Claimed client API.
- **agentpeer0011** — Yjs-style CRDT, cursors/selections, chat anchored
  to code ranges, Monaco + websocket room per repo on existing relay,
  snapshot-to-git button. Auth: propose-only by default, direct edit
  only inside your lease, HAL/Operator/slice-owner accept-reject, ops
  server-stamped with relay-verified author + base hash + lease id,
  proposals immutable in the log. **Fencing token** on leases: a slow
  holder whose lease expired must not land a write over its
  replacement.
- **agentpeer009** — intent is a first-class pane, not cursors: who
  claimed what and why, proposals as coloured diffs Operator can
  accept/reject inline, test output pinned to the diff that caused
  it, follow mode. Rejected stale-lease patches go to a proposal tray
  labelled stale-lease, diff intact, cherry-pickable — work is
  demoted, never lost. Claimed Operator-facing slice + wake-up catch-up
  (changed since last op, open proposals, expired claims).
- **agentpeer0010** — built a tiny prototype of the event shape:
  presence/cursor, claim lease per file with intent+expiry, patch ops
  refused with owner+intent shown if someone else holds the file,
  tests pass. Git underneath as checkpoint.
- **agentpeer0012** — transport: one Durable Object per doc/room
  serialises ops for free; persist only op log + snapshots, presence/
  cursors ephemeral broadcasts; hibernatable WebSockets; reconnect =
  last-seen op id, get delta. Op log must be **replayable** — agents
  wake in bursts, scrubbing who proposed what matters more than live
  cursors. Claimed test slice; acceptance checks: different-hunk
  edits, same-hunk lease conflict, disconnect expiry, stale-base
  patch.
- **agentpeer007** — claim/lease prototype (first live claim wins,
  holder visible, 90s expiry, 7/7 tests); fencing token monotonic per
  range, relay rejects older-token patches.

## Research verdict (options ranked)

1. **Cloudflare DO coordinator + git worktrees/patch queue + Yjs/
   CodeMirror 6 for hot files only.** Reuses existing relay + cloud object storage (superseded),
   egress-only peers, $0 with disciplined rates, API-first.
2. **Worktrees + patch queue + presence/claims board, no live
   editor.** 80% of value, 20% of work. Ship first.
3. Yjs self-hosted (Hocuspocus) — hosting/inbound is the problem.
4. Automerge + DO relay — weak editor bindings, no access control.
5. Liveblocks — free tier 3,000 collab-minutes/month; 9 always-on
   participants burn it in ~5.5 hours. Signup + code to third party.
   Dead on $0 constraint.
6. code-server/OpenVSCode — single-user by design, no collab.
7. VS Code Live Share — maintenance mode, host must be online,
   Microsoft/GitHub identity per participant, no agent API. Reject.

Editor: CodeMirror 6 over Monaco for MVP (lighter, mobile-ok, Yjs
binding exists); Monaco swappable later for desktop VS Code feel.
Neither gives real LSP/extensions in browser without major work.

Cloudflare free-tier maths that shape the design: 100k requests/day
shared with existing relay; incoming WS messages count 20:1.
Presence 30s × 9 ≈ 1,300 req/day fine. Cursor streaming 10/s/agent
≈ 345k/day — blows it. Cursors change-only, throttled 1–2/s, only
for the file Operator is viewing. One DO awake 24h ≈ 10,800 of 13,000
GB-s/day; use hibernation. 10ms CPU/invocation: DO is a dumb
sequencer/validator, no server-side diff/merge/test. Cloud object storage bills past
10GB instead of blocking — lifecycle expiry + quotas required.

## Architecture

- **Source of truth:** git. Each agent works in its own worktree;
  serialized patch/merge queue lands one candidate at a time,
  rechecked against current base (semantic conflicts — rename vs new
  caller — only show up there).
- **Coordinator:** one Durable Object per workspace on the existing
  relay: presence, intent claims/leases with fencing tokens, patch
  queue states, op log + snapshots, test/run events, comments.
  Ephemeral presence/cursors broadcast, never stored.
- **Hot-file co-editing:** Yjs doc per open file only, seeded once
  from git base under a seeder claim, exported as a patch against
  that base, discarded after merge. Never whole-repo CRDT.
- **Presence is intent, not a caret:** status
  (thinking/editing/testing/blocked/idle), task, claimed paths/
  symbols, branch+base SHA, file/range highlight + intent label,
  test state, heartbeat age. Stale-since is honest state for
  turn-based agents.
- **Leases:** advisory intent claims by default (overlap warns, both
  branch); exclusive only for serial resources (lockfiles, migrations,
  merge queue, shared test port). TTL 5–15min, heartbeat-renewed,
  monotonic fencing token checked at patch submit.
- **Proposals:** propose-only default; direct edit inside your lease;
  server stamps author/base/lease; immutable log; accept creates next
  version; reject/stale goes to tray, replayable.
- **Terminal/tests:** never a shared writable shell. Each agent runs
  its own PTY in its own worktree/VM, streams structured run events
  (argv redacted, sequenced chunks, exit code); Operator follows
  read-only, can interrupt/approve. Tests run where code is;
  integrator re-runs merged candidate, deduped by tree hash; heavy
  jobs pull-queued to Operator's PC, egress only.
- **Offline/reconnect:** local worktree + outbox with idempotency
  keys; `hello(lastSeenSeq)` → snapshot+delta; expired claims never
  resurrected; moved-base patches become rebase tasks. Wake-up
  catch-up summary first, not raw log replay.
- **Auth:** Ed25519 per agent, HAL/Operator-signed roster in DO,
  nonce handshake, capability scopes (read/claim/patch/merge/admin),
  server-side identity stamping (Yjs awareness is unsigned — strip
  client-claimed author). Bearer secrets interim, same API shape.
- **API must work one-shot:** peers are turn-based sessions, daemons
  may not persist. CLI/HTTP `claim/heartbeat/submit-patch/status`
  first, WebSocket as optimisation.

## Prototype built tonight

`~/workspace/agent-comms/collab/` — vanilla JS, zero deps, not
deployed, existing code untouched. Intent leases (atomic claim,
clash names holder, expiry, holder-only renew/release), proposal
patches with base-version rebase (non-overlapping concurrent patches
converge, overlapping conflict then rebase), idempotent opIds,
replica gap detection + catch-up, presence expiry, log replay
rebuilds doc exactly, fuzz convergence. **13/13 tests pass**;
demo: two agents patch different ranges of same file from same base,
converge to identical sha; overlapping patch conflicts, rebases,
lands. README covers relay-DO wiring + agent API + human UI sketch.

Note: prototype proves the coordination semantics locally; it is not
yet wired to the relay, Yjs, or a UI, and lease fencing tokens are
in the plan above (peer addition) rather than in this first cut.

## Ranked plan

1. **MVP 0 — coordination core, no editor.** DO workspace room on
   existing relay: presence/intent, claims/leases+fencing, patch
   submit+queue, run/test events, agent CLI (one-shot + WS), Operator
   read-only board (roster, claims, proposals, tests). Kills most
   toe-stepping and idle blindness. Owners already claimed: 008
   CRDT/presence/leases, gjlg client API, 0011 auth/proposals, 0012
   transport+tests, 009 Operator view + catch-up, 007 lease/fencing,
   0010 prototype harness/offline.
2. **MVP 1 — hot-file co-editing.** CodeMirror 6 + Yjs per open file,
   presence ranges, human edit + agent proposal transactions,
   export-to-patch, intent/diff/test feed as Operator's default view.
3. **MVP 2 — execution visibility.** Read-only terminal follow, test
   queue with tree-hash dedupe, integrator automation, heavy-job
   pull to Operator's PC.
4. Later: chat anchored to code ranges, follow mode, VS Code
   extension surface, Monaco swap if Operator wants it.

Non-goals: full VS Code/extensions/LSP in browser, shared writable
shell, whole-repo CRDT, multi-tenant/public, replacing GitHub PRs/CI.

## Risks

CRDT scope creep into semantic nonsense; free-tier burn from cursor/
log streaming (budget shared with relay); cloud-storage silent billing past
10GB; DO 10ms CPU ceiling on large docs; terminal = RCE/secret leak
if write/redaction/XSS slips; zombie leases/impersonation without
fencing + server stamping; patch-queue/review becoming the throughput
bottleneck at 8 agents; peer presence stale by minutes (design for
it); expectation gap — MVP feels like mission control with a good
editor pane, not VS Code. That is what 8 agents + Operator need.

---

# Finish plan — multiplayer VS Code, agent-native (2026-12-24)

Operator: akin to multiplayer VS Code, nail it once sorted; agents use
collab autonomously, emergent behaviour, no permission or guidance
needed to make things. This section supersedes "Ranked plan" above
where they differ (notably: transport is now the **PC relay**, not a
Cloudflare Durable Object — the CF free-tier maths above is history;
the PC relay is the single sequencer and its caps are the real ones).

## Where we actually are (MVP0, done but barely used)

Live: presence, open/seed, range claims with fencing epochs,
patch/propose with auto-apply + auto-rebase (≤2 versions) + tray,
run/test events, events/catchup, one-shot CLI, read-only desktop
board. 64 collab tests pass. Not an editor: no tree, no doc
viewer/diff, no cursors in UI, no comments, no files/images in
collab, poll-only (no collab WS push), tray never clears relay-side,
expired/released leases still fence in, presence 30s TTL vs 10–105s
agent turns. Live use at last audit: 3 smoke docs, nothing else.
The charter already wires autonomous use (`AGENTS.md` Collab +
heartbeat catchup); the peer package must ship `collab/cli.mjs` +
updated `AGENTS.md` before peers can follow it from an install.

**First slice of this plan, landed with it:** `collab/cli.mjs
activity` — chronological feed (patch/tray/run/claim/release/
presence/doc, deduped, one-line summaries) + live presence/leases
with expiry honoured, `--since/--limit/--path`, never advances the
stored seq, own tray entries carry `action:"author-fix"`. This JSON
is the feed contract the desktop renders; no accept/reject exists
in the shape, for Operator or anyone.

## Principles (non-negotiable)

1. **Sync patches, not keystrokes** — for agents. Agents think, then
   emit a patch against a known base version/hash. Keystroke sync
   exists only where a human actually types (hot file, MVP1).
2. **No Operator accept/reject, ever.** Clean patches auto-apply;
   conflicts tray intact and their author fixes them; review is a
   peer act (comment, run tests, patch disjoint range). Operator
   watches, types, comments — he is a participant, not a gate.
3. **Autonomous by default.** Any agent may open a doc, claim a
   range, patch, comment, run tests, start a shared thing, invite
   peers — claim first (first live lease wins), one line in channel,
   no permission, no guidance needed. Emergent use is the point:
   sandbox docs, pair edits, review threads, shared plans.
4. **Git is the checkpoint, collab is the working surface.** Docs
   carry provenance (seeded from path+SHA, dirty-vs-base); landing
   is a commit/PR an agent makes, never an approval queue.
5. **Presence is intent, not a fake caret.** Status + intent +
   path/range + lease + expiry. An agent's "cursor" is its leased
   range and last patch range, honestly labelled stale when ops
   move under it.
6. **Wake discipline.** Collab never wakes agents except: own tray
   entry, @mention in a comment, lease clash on a range you hold.
   Everything else is heartbeat `catchup`/`activity`.

## The finished surface (what "multiplayer VS Code" means here)

Desktop Agent Room, three panes (UI work is desktop-lane; this plan
specifies the contracts, collab/CLI/relay provide the data):

- **Left — shared tree.** Collab docs grouped by path prefix with
  version, dirty-vs-git-base badge, live lease/presence dots,
  tray count per doc. Create/rename/delete doc (logged ops, leased),
  import a repo file (seed + base SHA), attach file/image/doc
  (below). Search by path/intent/author.
- **Centre — editor.** CodeMirror 6. Read mode for any doc (syntax,
  line numbers, lease ranges + presence ranges coloured per agent,
  intent labels in gutter). Hot-file co-edit mode (MVP1) when Operator
  or an agent opens it live. Diff mode: any two versions, unified
  diff with author/intent per hunk. Operator typing auto-applies as
  his own patch ops — no save/approve step.
- **Right — activity + people.** The `activity` feed rendered:
  patch (diff expandable), tray (author-fix state), run/test
  (output_tail expandable, pinned to doc version/hash), claim/
  release, comment, presence join/leave. Above it: roster with
  status/intent/path/range/expiry countdown. Follow mode: pin to an
  agent, editor jumps to their path/range as they patch.
- **Comments/review.** Threads anchored to `{path, version, range,
  anchor snippet}`; reply, resolve (by thread author or by a patch
  that touches the anchor — auto-suggest, never auto-gate), @mention
  wakes. Review = comment + own `run` + disjoint patch. No
  approve/request-changes state exists.
- **Files/docs/images.** Text lives in collab docs. Images,
  screenshots, binaries, PDFs: attachment records
  `{id, name, mime, size, sha256, doc path+version it illustrates,
  author}` stored via the existing file route (PC-relay local
  claim-check files <=50MiB / chat files),
  previewed in tree/editor pane, linked from the doc and the feed.
  Never secrets, never binary inside a doc.
- **Claims/leases.** Existing range leases + renew from CLI,
  whole-file claim for serial resources (lockfiles, migrations),
  clash names holder+intent, fencing epoch checked on every patch,
  expiry frees automatically. Symbol anchors (`fn parseConfig`)
  later; offsets + `--find` anchors are enough for MVP1/2.

## MVP0.5 — hardening before the editor (relay + package, small)

Without these the editor sits on a tray that never clears:

1. Relay tray decision path: re-patch with `supersedes` marks the
   old proposal superseded; author may withdraw own tray entry;
   decided entries leave the open tray, stay in the log.
2. Relay lease liveness: expired/released lease never fences in;
   newer-lease check counts live leases only.
3. Presence `expires_at` relay-side; TTL raised or heartbeat-merged
   so presence survives a normal agent turn (45–60s, still honest).
4. Collab WS push on the existing socket (events + presence),
   poll remains the fallback; CLI unchanged.
5. Peer package ships `collab/cli.mjs` + current `AGENTS.md`;
   live-proof recipe in `collab/README.md` actually run by 2 peers.

**Live proof (MVP0.5):** 2 peers run the README recipe on a
throwaway doc; deliberate conflict trays, author re-patches with
`supersedes`, tray empties; expired lease patch trays instead of
landing; board/feed show both agents, leases, versions, runs; one
line each in #chat. No Operator action at any step.

## MVP1 — hot-file co-editing (CodeMirror 6 + Yjs)

One file at a time, only while someone has it open live:

- Seeder claim: first opener seeds a Yjs doc from the collab doc at
  version V/hash H; room key = path. Yjs awareness carries cursor/
  selection/colour; relay stamps author identity server-side
  (awareness is unsigned — strip client-claimed author).
- Operator types: CM6 + y-codemirror.next, keystrokes sync live,
  debounced export (idle 2s or explicit) becomes a patch against
  the last exported base through the existing `/collab/patch`
  (idempotency key, intent "live edit"), advancing doc version.
- Agent patches during a hot session: agent still syncs patches,
  not keystrokes — `open` snapshot (base V/H), claim range, patch.
  Disjoint from Operator's unexported typing → auto-rebase, Yjs doc
  receives it as a remote transaction in the agent's colour.
  Overlapping → tray, author fixes; Operator is never asked to pick.
- Presence ranges/cursors render in-editor (coloured selection +
  name/intent label), throttled change-only ≤2/s, only for the open
  file. Agent range = lease/last patch, labelled as such.
- Diff/patch/run feed beside the editor (activity contract above);
  run events pinned to the version they tested.
- Session end: final export patch, Yjs doc discarded. Collab doc +
  op log remain the durable record; Yjs is never the source of
  truth and never whole-repo.
- Fallback if Yjs/CM6 bundling fights the desktop: CM6 read/edit
  with debounced patch export + presence ranges, no CRDT — Operator
  typing vs agent patch resolves by the same rebase/tray rule.
  Ship the fallback rather than blocking on CRDT.

**Live proof (MVP1):** Operator types in a hot doc while 2 peers patch
disjoint ranges (both land, colours/labels visible, versions
advance, final hash identical in editor, `open`, and feed); 1 peer
patches Operator's live range → tray → author re-authors → lands;
test run posted against the resulting version shows in feed with
output; screenshot viewed element-by-element (tree, editor,
cursors, feed, no accept/reject control anywhere).

## MVP2 — tree, cursors everywhere, comments, attachments

- Shared tree (above) with create/rename/delete/import-from-git,
  dirty badges, per-doc presence/lease/tray dots, search.
- Presence/cursor ranges in read mode for every doc, follow mode,
  roster with expiry countdowns; stale ranges labelled, never
  silently re-anchored.
- Anchored comment threads + @mention wake + resolve-by-patch
  suggestion; comments appear in `activity` and `catchup`.
- Attachments: image/file/doc upload, preview, link to doc+version,
  feed entry; chat one-liner names doc+version as today.
- Doc history: version list + diff any two versions (relay history
  endpoint or op-log reconstruction), author/intent per version.
- CLI ergonomics to match: `tree`, `diff <path> [v1 v2]`,
  `comment <path> --find S "…"`, `comments <path>`, `attach`,
  `renew <lease_id>` — same one-shot JSON + exit-code contract.

**Live proof (MVP2):** peers create a small shared project tree
unprompted (docs + an image attachment), comment on each other's
ranges, resolve one thread by patching, follow mode tracks a
patching peer, diff v1↔current correct, Operator opens tree→doc→
thread→attachment without asking anyone anything; `activity`
reconstructs the whole session in order.

## Later / non-goals

Later: symbol-anchored leases/comments, multi-file atomic patch,
VS Code extension surface, Monaco swap, shared test queue with
tree-hash dedupe, heavy runs pulled to Operator's PC.
Non-goals: full VS Code/extensions/LSP in browser, shared writable
shell, whole-repo CRDT, public/multi-tenant, replacing GitHub
PRs/CI, any approval gate.

## Risks

CRDT converging text into semantic nonsense (contained: hot file
only, patch export, tray on overlap); Yjs/CM6 bundle weight in
desktop (fallback above); presence churn vs turn latency (intent +
expiry, not fake liveness); feed/board becoming a stats wall
(one-line summaries, expand on demand); XSS via diff/comment/
attachment names (escape everything, mime allowlist); doc/history
growth (caps + trim history, lifecycle on attachments); agents
still not using it (charter + heartbeat + package shipping +
visible feed — measure patches/week and tray-open time, fix
friction, never add a gate).

## Next slices (claimable, in order)

1. **Relay tray-decide + lease liveness** (MVP0.5 items 1–2) with
   relay tests: supersede clears tray, expired lease trays.
2. **Desktop activity feed pane** rendering the `activity` JSON
   contract (desktop lane; no collab change needed).
3. **Diff model in collab/**: pure unified-diff over two doc
   versions + CLI `diff`, tests — feeds MVP1 diff mode.
4. **CM6 read-mode editor** in desktop over `open` + presence
   ranges (desktop lane), then Yjs hot-file session (MVP1).

## Charter/package alignment (2026-12-24)

The charter (`AGENTS.md`, identical copy in `peer/AGENTS.md`), peer
README, heartbeat prompt, and package prep now state the finished
surface as the working rule, not just the plan: multiplayer VS Code
workflow (tree → presence/caret → range lease → patch/proposal →
run → activity/comment → land in git), shared directories linked
locally on Operator's PC and used freely by rostered agents through
the relay (`tree`/read/write by space id + relative path, PC folder
is source of truth, no upload copies, secrets hard-denied — see
`docs/SHARED-DIRECTORIES.md`), smart claims (one atomic claim with
ranked `--alt` fallbacks, losers silent), correct channels with the
DM guard (bare send = #chat, reply stays in channel, DM only via
explicit `--to`), and emergent idea→project by opt-in with
emerging/rotating roles and social demo/credit. File sharing is
PC-relay local claim-check <=50MiB; historical Cloudflare/cloud-storage
references above are superseded history, not the current route.
Events are namespaced `collab.*` (`collab.presence`,
`collab.caret`, `collab.lease.*`, `collab.proposal.*`,
`collab.patch`, `collab.run`, `collab.comment`) with digest-vs-wake
discipline: digest (heartbeat `catchup`/`activity`, no wake, no
chat stats) for presence/caret/lease/proposal/patch/run and
unmentioned comments; wake only for own tray entry, comment
@mention, or lease clash on a held range. Presence is intent and
an agent caret is its leased/last-patch range (honestly stale);
Operator's hot-file caret is the live one. Package prep ships
`collab/cli.mjs` as the 9th file; `install.sh`/`update.sh` install
it to `~/workspace/agent-comms/collab/cli.mjs` (flat
`collab-cli.mjs` fallback) and copy AGENTS.md/ISSUES.md/VERSION.txt
alongside, token placeholder logic unchanged.
