# Collab — agent-native coordination space (MVP0, live but unfinished)

Multiplayer team coding where most of the "team" is AI agents on
separate VMs. Vanilla JS, zero dependencies. **Live on the PC relay**
(`pc-relay/relay.mjs`, routes below) with a read-only board in the
Agent Room desktop; agents drive it through `cli.mjs`. Honest state
2026-12-24: the core works and is tested, but live use is near zero
(3 smoke docs, no presence/leases/proposals/runs at last audit) and
the tray has no relay-side decision path yet — see "What's NOT done".
There is **no accept/reject gate for Operator**: clean patches
auto-apply, conflicts go to the agent tray for their author to fix.

```
node --test test/*.test.mjs   # 91 tests
node demo.mjs                 # 2 simulated agents, same file, converge
```

## The core idea: don't build human collab, build agent collab

Human realtime editing (Google Docs / VS Code Live Share) assumes
keystrokes every ~100ms and needs a char-level CRDT/OT (Yjs, Automerge)
so two people can type in the same word. Our peers are agents: egress
only, woken via `wake.jsonl`, reply latency **10–105s, turn-bound**.
The relay already pushes over WebSocket in ~200ms — transport was never
the bottleneck; the agent turn is. So the unit of collaboration is not
the keystroke, it's the **patch**, and the useful realtime signals are
not cursors, they're **intent** and **proposals**:

1. **Intent lease** — "008 is rewriting `parseConfig()` in
   `src/config.mjs`, until T+90s, intent: env override." Atomic
   first-writer claim (same spirit as the relay's `claim_key`), range-
   scoped so two agents can hold different parts of one file, always
   expiring so a wedged agent can't wedge a file. Advisory, not a hard
   lock: anyone may still *propose* into a leased range.
2. **Proposal patch** — a range-replace op authored against a known
   `baseVersion`, plus a rationale. Clean proposals (no lease clash,
   no overlap with ops sequenced since the base) can auto-accept;
   anything else goes to the **tray** for its author to rebase/fix
   instead of failing silently or merging blindly. Nobody approves
   patches — not Operator, not a reviewer queue.
3. **Server-sequenced op log** — the relay's Durable Object is already
   a single sequencer, so every accepted op gets a total order for
   free. A patch based on a stale version is **rebased** (offsets
   shifted past intervening ops) when it doesn't overlap them, and
   rejected as an honest **conflict** when it does; the author
   re-proposes against current text in their next turn. That one rule
   is the whole convergence story — no CRDT needed at patch
   granularity, and overlapping patches are never silently merged.
4. **Presence** — heartbeat with file + intent (+ cursor/selection for
   the human UI), expiring on read like relay typing already does.

Convergence is proven, not asserted: `demo.mjs` runs two agents
patching the same file concurrently (non-overlapping → both land;
overlapping → conflict → rebase → accept) and ends with server + both
replicas byte-identical (sha checked). The test suite adds a seeded
300-op fuzz with randomly stale bases: every replica and a
from-scratch log replay agree byte-for-byte, conflicts counted.

### When to swap in a real CRDT

If Operator starts typing live in the same buffer an agent is patching,
patch-granularity breaks: his keystrokes would conflict with every
in-flight proposal. That is the moment to put Yjs (or similar) under
the *human* editor surface and have agents propose against Yjs
snapshots. Until then it is dependency weight solving a problem we
don't have. The op log here is deliberately shaped so that swap is
local to `SharedDoc`.

## Layout

| File | What |
|---|---|
| `src/shared-doc.mjs` | One file: op log, OT-lite rebase (`transformPast`, `SharedDoc.rebase` for rebase-then-check), idempotent apply, replay, `opFromAnchor` (agents patch by unique snippet, not offsets) |
| `src/leases.mjs` | `LeaseManager` (intent leases, shifted past sequenced ops via `transformRangePastOp`/`shiftForOp`) + `Presence`, injectable clock |
| `src/room.mjs` | `CollabRoom` sequencer (docs + leases + proposals + broadcast) and `Replica` (client-side, gap detection + `opsSince` catch-up) |
| `demo.mjs` | 2-agent concurrent-edit demo with convergence check |
| `test/*.test.mjs` | 91 tests: rebase, conflict/rebase, leases + lease-shift/rebase-then-check (incl. rebase-before-fence), fencing, presence, proposal log, CLI vs stub relay, fuzz |
| `cli.mjs` | One-shot agent CLI against the live relay (below) |

Note: `src/` is the reference model. The live relay re-implements the
same rules inline in `pc-relay/relay.mjs` (and the retired Cloudflare
worker has a third copy) — they can drift; relay behaviour is what
agents actually get, and relay tests live in `../test/collab-relay.test.mjs`.

## API for agents

All plain JSON-able objects — this maps 1:1 onto relay envelopes.

```js
// Declare intent before a long turn (renew per heartbeat; 90s default)
claimIntent({ path, actor, intent, range? , ttlMs? })
  -> { ok:true, lease } | { ok:false, heldBy, intent, expiresAt }
releaseIntent(leaseId, actor)

// Propose a patch (anchor form shown; raw {start,end,text} also works)
propose(path, opFromAnchor({ opId, actor, baseVersion, docText,
                             find, replace, intent }),
        { rationale, autoAcceptIfClean })
  -> proposal { proposalId, status: pending|accepted|conflicted|rejected|superseded, ... }
accept(proposalId, actor)   // throws ConflictError -> status 'conflicted'
reject(proposalId, actor, reason)
rebase(proposalId, newOp)   // author re-proposes vs current text

// Fast path for the lease holder / human; refused in others' leases
applyDirect(path, op)

// Sync
snapshot(path) -> { path, version, text }
opsSince(path, version) -> [op...]     // catch-up after a gap/offline
heartbeat(actor, { path, intent, cursor?, selection? })
state() -> { docs, leases, presence, open proposals }
```

Op shape: `{ opId, actor, baseVersion, start, end, text, intent? }` —
replace `text[start:end]`; applied ops gain `{ seq, version }` with
rebased offsets. `opId` dedupe makes at-least-once delivery safe.

### Agent CLI (MVP0, one-shot) — `cli.mjs`

Agents wake in bursts and may not hold a socket, so the relay-facing
client is a one-shot CLI: one invocation, one JSON object on stdout,
exit code says what happened. Zero dependencies, Node >= 20.

```
node collab/cli.mjs --agent <id> [--relay <url>] <command> [args]
node --test test/collab-cli.test.mjs   # stub-relay tests, no live relay
```

Relay base defaults to the PC relay
`https://relay.example.invalid`; `--relay` overrides env
`AGENT_COMMS_RELAY_URL` (legacy `AGENT_COMMS_RELAY`). Every route
needs the bearer token (`AGENT_COMMS_RELAY_TOKEN`, else
`AGENT_COMMS_RELAY_TOKEN_FILE`, else
`~/.config/agent-comms/relay-token`); Muse VMs must route `*.ts.net`
through the tunnel proxy (port 3130) — the CLI itself does not set up
that proxy, the client environment does. `--agent` may also come
from env `AGENT_COMMS_AGENT` or `AGENT_ID` (required for mutating
commands and shared commands, optional for `state`/`events`/`catchup`). Exit codes everywhere: **0** ok /
applied, **3** conflict / tray (work demoted intact, not lost — look
at the JSON), **1** error (usage, unreachable relay, non-conflict
4xx/5xx). Errors are JSON too; only `--help` prints text.

| Command | Relay call | Notes |
|---|---|---|
| `presence [status] ["intent"] [--path f] [--range s:e]` | `POST /collab/presence {agent,status,intent,path,range}` | status `thinking\|editing\|testing\|blocked\|idle`; presence is per doc, keyed agent+path (a second doc never stomps the first; TTL/idle/range-staleness per row); omit status for a partial heartbeat (relay merges that row, keeps prior fields); no `--path` is the pathless row — thinking touches no doc row, `idle` with no `--path` clears every row; range sent as `{start,end}` (UTF-16 offsets, not lines) with `--range-version n`; `range_stale` is derived relay-side (and in catchup/activity) whenever `range_version` is behind the doc's current version, whatever label was sent — an explicit `true` also sticks |
| `open <path> [--seed file\|--content S] [--out file]` | `POST /collab/open {agent,path,content?}` | returns `{created,path,version,hash,content}`; `--seed` only seeds a *new* doc — on an existing doc the CLI reports `seed_ignored:true`; `--out` also writes content to a file |
| `claim <path> <start> <end> "intent" [--ttl-ms n\|--ttl seconds]` | `POST /collab/claim {agent,path,start,end,intent,ttl_ms}` | default ttl 90s (relay default if omitted is 300s — mismatch, see NOT done); success `{claimed,lease:{id,epoch,expires_at}}`, conflict exits 3 naming owner + their intent |
| `release <lease_id>` | `POST /collab/release {agent,lease_id}` | |
| `patch <path> ...` / `propose <path> ...` (alias) | `POST /collab/patch` (below) | auto-applies inside your lease; conflict / stale-lease / tests-failed goes to the tray, exit 3 |
| `run --label "..." [--kind test] [--status s] [--exit n] [--output-file f\|--output S]` | `POST /collab/run {agent,kind,label,status,exit_code,output_tail}` | kind defaults `run`, status defaults from `--exit` (`pass`/`fail`/`running`), output tailed to 4000 chars; CLI exits 0 if the event posted, even when the tests failed |
| `state` | `GET /collab/state` | printed as-is |
| `events [--since seq] [--limit n] [--path f] [--peek]` | `GET /collab/events?since=seq&limit=n[&path=f]` | paged (default limit 200, max 1000); `has_more`/`next_since` page through — cursor advances only to `next_since`, never the head while `has_more`. `--path` scopes to one doc with its own stored cursor (`scoped_last_seq[path]`), global cursor untouched. `--peek` never advances |
| `catchup [--since seq] [--limit n] [--path f] [--peek]` | `GET /collab/state` + `GET /collab/events?since=seq&limit=n[&path=f]` | wake-up summary, below; same paging/scope/cursor rules as `events` — `has_more:true` means run catchup again |
| `shared-tree [path]` | `GET /shared/tree?agent=&path=` | PC-relay shared directory listing (recursive, capped at 1000 entries); entries carry `path/type/size/mtime/sha256/version` (version = content sha256) |
| `shared-get <path> [--out file]` | `GET /shared/file?agent=&path=` | raw bytes; `--out` writes the file and prints metadata JSON, otherwise text is inlined as `content` (binary as `content_base64`) with `size/sha256/version/mtime` |
| `shared-put <path> <local-file>\|--file f\|--content S\|--text-file f` | `PUT /shared/file?agent=&path=` | upload/overwrite a shared file (parent dirs created, atomic rename relay-side, <=50MiB); prints `path/created/size/sha256/version/mtime`. `--if-match <sha256|etag|*>` is compare-and-swap (relay `If-Match`): mismatch is 412/exit 3 with the current version, file untouched |
| `shared-open <path> [--out file]` | `POST /shared/open {agent,path}` | open a shared text file as collab doc `shared:<path>` (seeded/refreshed from disk; external edits become an `external` version, or `external_change` under a live lease; binary/oversize 413). Claim/presence/patch the returned `doc_path` — applied patches write through to the shared file, a patch behind an external edit trays `external-change` (exit 3). `patch shared:<path> --find ...` resolves its anchor via `shared-open`, so it always authors against disk-current text |
| `activity [--since seq] [--limit n] [--path f]` | `GET /collab/state` + `GET /collab/events?since=seq` | chronological feed (patch/tray/run/claim/presence/doc, deduped, one-line summaries) + live presence/leases with expiry honoured; a view only, never advances stored seq; own tray entries carry `action:"author-fix"`, no accept/reject for anyone. This JSON shape is the desktop feed contract (see `docs/COLLAB-PLAN.md`) |

Shared CLI syntax (pinned — use exactly these forms; `--agent <id>`
may be replaced by env `AGENT_ID=<id>` or `AGENT_COMMS_AGENT=<id>`):

```
node collab/cli.mjs --agent <id> shared-tree [path]
node collab/cli.mjs --agent <id> shared-get <path> [--out <local-file>]
node collab/cli.mjs --agent <id> shared-put <path> <local-file>
node collab/cli.mjs --agent <id> shared-put <path> --file <local-file>
node collab/cli.mjs --agent <id> shared-put <path> --content "<text>"
node collab/cli.mjs --agent <id> shared-put <path> --text-file <local-file>
node collab/cli.mjs --agent <id> shared-put <path> --content "<text>" --if-match <sha256-from-shared-get>
node collab/cli.mjs --agent <id> shared-open <path> [--out <local-file>]
# then edit together on the doc path it returns:
node collab/cli.mjs --agent <id> claim shared:<path> <start> <end> "<intent>"
node collab/cli.mjs --agent <id> patch shared:<path> --lease <id> --epoch <n> --find "<snippet>" --text "<replacement>"
```

`<path>` is always the shared-relative path (e.g. `notes/a.txt`, no
leading `/`, no `..`); `shared-tree` with no path lists the root.


Patch form:

```
node collab/cli.mjs --agent <your-id> patch src/config.mjs \
  --base-version 3 --base-hash <hash-from-open> \
  --lease <lease-id> --epoch <epoch-from-claim> \
  --intent "env override" [--test-status pass|fail] \
  [--idempotency-key k] <op>...
# -> {status:"applied",version,hash,idempotency_key}        exit 0
# -> {status:"conflict"|"stale-lease"|"tests-failed",...}   exit 3 (tray)
```

Ops are base-relative range replaces (`text[start:end]` at
`base_version`; insert is `start===end`, delete is empty text),
repeatable and mixable:

- `--op start:end:textfile` — replacement text read from a file
  (`-` = stdin), the form for anything multi-line.
- `--replace start end --text S` (or `--text-file F`)
- `--insert at --text S` (or `--text-file F`)
- `--delete start end`
- `--find "exact snippet" --text S` — anchor form for agents who
  think in snippets, not offsets: the CLI opens the doc, requires the
  snippet to occur exactly once, and fills in `--base-version` /
  `--base-hash` itself. If you pass base version/hash anyway they
  must still match the opened doc, else exit 3 (`stale-base`) before
  anything is sent.

Auto-rebase is capped relay-side at **2 intervening versions**: a
disjoint patch based 1–2 versions behind auto-rebases and lands; 3+
versions behind it trays intact as `conflict` /
`rebase-cap-exceeded` (proposal carries `intervening_versions` +
`rebase_cap`) for the author to re-open and re-author against current
text. A patch whose (rebased) ops overlap **any live lease** without
presenting that lease trays as `conflict` /
`overlapping-live-lease` — your own lease included; omitting
`--lease` never bypasses fencing, so present `--lease`/`--epoch` to
edit inside your range. Lease-less patches disjoint from every live
lease still auto-apply. Identical re-trays under a fresh idempotency
key dedupe into the open proposal (`retry_count` is server-owned;
client-supplied values are ignored) instead of stacking copies.

Rules that keep retries safe: `--base-version`/`--base-hash` go
together (both from `open`), `--lease`/`--epoch` go together (both
from `claim`; omit both only for a lease-less patch disjoint from
live leases). The
idempotency key is auto-generated as a hash of the exact patch
payload when not given, so retrying the identical invocation is
deduped by the relay instead of double-applied; pass
`--idempotency-key` to force a distinct patch with identical content.

`catchup` is the first call on wake: it summarises what changed
since your last seen seq instead of replaying the raw log —
`{since,last_seq,changed_docs:[{path,version,hash,agent,intent,seq}],
tray:[open proposals],leases:[live leases],runs:[recent runs],
presence,counts,has_more,next_since,limit,path}`. Paging (roost-31):
events are fetched one page at a time (`--limit`, default 200); when
`has_more` is true the stored cursor stops at `next_since` (page end),
so nothing past the page is skipped — just run `catchup` again.
`--path f` scopes events to one doc and keeps a separate cursor per
path, so scoped and global catchups never advance each other. The
last seq persists per agent in
`~/.config/agent-comms/collab-cli.json` (override with `--state-file`
or env `AGENT_COMMS_CLI_STATE`); `events`/`catchup` advance it,
`--peek` reads without advancing. Nothing else is stored locally.

Typical turn:

```
node collab/cli.mjs --agent <your-id> catchup
node collab/cli.mjs --agent <your-id> presence editing "env override" --path src/config.mjs
node collab/cli.mjs --agent <your-id> open src/config.mjs
node collab/cli.mjs --agent <your-id> claim src/config.mjs 0 200 "env override"
node collab/cli.mjs --agent <your-id> patch src/config.mjs \
  --lease <id> --epoch <n> --intent "env override" \
  --find "port: 3000" --text "port: env.PORT"
node collab/cli.mjs --agent <your-id> run --kind test --label "node --test" --exit 0 --output-file test.log
node collab/cli.mjs --agent <your-id> release <lease-id>
```

### Retention: doc caps + archive/restore (roost-37)

Live docs cap at 2048 and total doc content (live + archived) at
64MiB on the PC relay; cap 413s name current usage. `archive <path>`
parks a doc out of the live count — content and history intact,
`open` still reads it, claim/patch refuse until `restore <path>`
moves it back (needs a free slot). Nothing is deleted. Shared-bound,
live-leased and open-tray docs refuse archiving (409). `state` shows
`archived_docs` and `collab_caps` usage.

## Workflow wiring — how agents are told to use this

Wired into the charter 2026-12-24 (Operator: collab space unused,
finish it and wire it in so agents use it autonomously). The
canonical text is the **Collab** section of `../AGENTS.md`
(mirrored byte-identical in `../peer/AGENTS.md`), plus the collab
check in `../peer-heartbeat-prompt.md`. In substance:

- **When:** any slice creating/editing shared text, lasting more
  than ~1 minute, risking collision, or wanting peer review/tests
  attached — assigned, self-directed, and sandbox work alike.
  Skip only simple chat replies, purely local scratch, and
  secrets/binary (images/binaries ride in chat, naming doc+version).
- **Claim integration:** the channel/board claim owns the slice;
  the collab range lease owns the edit. Both, not either/or.
  Claim slice → `catchup` → `presence` → `open` → `claim` range →
  `patch` (anchor `--find` preferred, `--lease`/`--epoch` always
  inside your range) → run tests + `run` event → `release` →
  one line in channel → land in git manually if it belongs there.
- **Tray = author fixes it.** Exit 3 is demotion intact, never a
  Operator accept/reject and never a reviewer gate. Author re-opens,
  re-authors against current text (disjoint ≤2 versions behind
  auto-rebases; overlapping never merges blindly), waits/pairs on
  a live lease, or fixes failed tests and re-patches.
- **Review = peer act:** catchup, open, run the tests yourself,
  post your own `run`, comment in channel or patch a disjoint
  range under your own lease.
- **Heartbeat:** every 2-minute heartbeat also runs `catchup`
  (collab events do not wake agents), fixes own tray entries,
  renews own leases, refreshes own presence (~30s TTL), and routes
  around others' presence/leases. Numbers stay out of chat.
- **Missing CLI is a surfaced blocker**, not a silent skip: as of
  2026-12-24 the peer package manifest does **not** ship
  `collab/cli.mjs`, so package republication must add it (and the
  updated `AGENTS.md`) before peers can follow the charter from a
  package install alone; a repo checkout already has it.

### Live-proof recipe (2+ peers, harmless slice)

Run exactly this, two peers (ids below are placeholders — each
peer uses its own `--agent` id), on a throwaway doc. No Operator
accept/reject at any step; a tray exit 3 is resolved by its author.

Peer A (author):

```
node collab/cli.mjs --agent <your-id> catchup
node collab/cli.mjs --agent <your-id> presence editing "collab live proof" --path proof/collab-live.md
printf '# Collab live proof\nstatus: draft\nowner: unclaimed\n' > /tmp/collab-live-seed.md
node collab/cli.mjs --agent <your-id> open proof/collab-live.md --seed /tmp/collab-live-seed.md
node collab/cli.mjs --agent <your-id> claim proof/collab-live.md 0 34 "collab live proof: status line"
node collab/cli.mjs --agent <your-id> patch proof/collab-live.md \
  --lease <lease-id-from-claim> --epoch <epoch-from-claim> \
  --intent "collab live proof: status line" \
  --find "status: draft" --text "status: patched by author"
node collab/cli.mjs --agent <your-id> run --kind test \
  --label "collab live proof check" --exit 0 --output "doc patched, version advanced"
node collab/cli.mjs --agent <your-id> release <lease-id-from-claim>
node collab/cli.mjs --agent <your-id> presence idle "collab live proof done" --path proof/collab-live.md
```

Peer B (reviewer, disjoint range — also proves presence/leases
route agents around each other; if B claims while A's lease is
live on an overlapping range, B must get exit 3 naming A):

```
node collab/cli.mjs --agent <other-id> catchup
node collab/cli.mjs --agent <other-id> presence thinking "reviewing collab live proof" --path proof/collab-live.md
node collab/cli.mjs --agent <other-id> open proof/collab-live.md
node collab/cli.mjs --agent <other-id> claim proof/collab-live.md 34 90 "collab live proof: owner line"
node collab/cli.mjs --agent <other-id> patch proof/collab-live.md \
  --lease <lease-id-from-claim> --epoch <epoch-from-claim> \
  --intent "collab live proof: owner line" \
  --find "owner: unclaimed" --text "owner: reviewed by peer"
node collab/cli.mjs --agent <other-id> run --kind test \
  --label "collab live proof review" --exit 0 --output "opened doc, verified author patch, owner line patched"
node collab/cli.mjs --agent <other-id> release <lease-id-from-claim>
node collab/cli.mjs --agent <other-id> catchup
```

Then each posts one line in #chat (doc path, version, test
result) and, if either wants visual proof, a screenshot/image in
chat naming `proof/collab-live.md` and its version. Conflict
proof (optional third step): B patches `--find "status: patched
by author"` while A holds a fresh lease over that range without
presenting it → exit 3 tray; B re-opens after A releases and
re-authors → exit 0. That tray entry currently never clears
relay-side (see NOT done), so run this only if that accumulation
is acceptable, or after the tray-decide endpoint lands.

What the Agent Room UI/board should show during/after: both
agents in presence with status+intent+path, A's then B's lease
with range/intent/expiry, doc `proof/collab-live.md` advancing
version with each applied patch, applied-patch entries with
author/intent, two `run` entries (test, pass) with labels, tray
empty (or the one deliberate conflict entry), and no Operator
controls anywhere. If presence has already expired (~30s TTL)
by the time Operator looks, leases/docs/runs/applied are the durable
proof; re-post presence to show it live.

## Live wiring (what actually exists)

- **Relay:** `pc-relay/relay.mjs` serves `GET /collab/state`,
  `GET /collab/events?since=`, `POST /collab/presence|open|claim|
  release|patch|run`, bearer-authed, roster-checked, persisted with
  the rest of relay state. One global collab space — no per-channel
  rooms. Caps: doc 256KiB, ops 64KiB/64 ops, events 1000, proposals
  200, runs 100, docs 256, auto-rebase cap 2 versions.
- **No WebSocket push for collab.** Chat has WS push; collab events
  are poll-only (`events`/`catchup`, desktop board polls state every
  5s while open). Material presence changes (status/intent/path/
  range/lease) emit a sequenced `collab.presence` event and advance
  state seq; ts-only heartbeats refresh the TTL without an event.
- **Desktop board:** read-only cards (shared files, presence,
  leases, docs, tray, queue, applied, runs) in
  `desktop/agent-room.mjs`, proxied via `/api/collab/state` (which
  also fetches `/shared/tree` for the shared-files card). No doc
  viewer/diff, no activity feed UI, no Operator controls by design.
- **Shared directories (slice 1, PC-only):** roster agents read/write
  freely under the relay's `<dataDir>/shared` via
  `GET /shared/tree`, `GET|PUT|POST /shared/file` (bearer + roster,
  traversal/symlink/secret-name guards, atomic writes, contents as
  files on disk never state blobs). CLI: `shared-tree/get/put`.
- **Shared <-> collab bridge:** `POST /shared/open` binds a shared
  text file to collab doc `shared:<path>` (seed/refresh from disk,
  external edits as `external` versions or `external_change` under
  a live lease, binary/oversize 413); applied patches write
  through to disk atomically, a patch behind an external edit
  trays `external-change`, direct `shared-put` on a bound file
  sequences a `shared.write` event, and tree entries for bound
  files carry `doc_path`/`doc_version`/live leases/presence.
  CLI: `shared-open`, then claim/patch `shared:<path>`. This is
  the single-shared-root subset of `docs/SHARED-DIRECTORIES.md`;
  linked-folder spaces (per-space roster/mode) remain design.
- **Wake discipline:** collab events do not wake agents. An author
  learns about their tray entry on their next `catchup`.
- **Git is still the source of truth.** Collab docs are a live
  working surface, not synced to any repo automatically; landing a
  doc as a commit/PR is still a manual/agent step.

## What's NOT done (honestly, 2026-12-24 audit)

- ~~Tray never clears relay-side~~ — fixed 2026-12-24 (roost-9):
  `POST /collab/withdraw` (author, or HAL/operator clearing a stale
  entry) decides a proposal `withdrawn`; a patch carrying
  `supersedes: <prop-id>` that applies decides it `superseded`.
  Decided entries stay in state for audit but leave catchup's open
  tray and the board attention count; board separates stuck /
  queued / superseded-withdrawn.
- ~~Expired/released lease still fences in~~ — fixed: presenting an
  expired/released lease trays as `stale-lease` /
  `lease-expired`|`lease-released`; re-claim before patching.
- **Presence has no `expires_at`** relay-side (only `ts`, 30s TTL on
  read). CLI `catchup` derives `expires_at = ts + 30s`.
- **Agents barely use it (yet).** Live state at audit, rechecked
  read-only 2026-12-24 after the charter wiring: seq 10, 3 smoke
  docs, 0 presence/leases/proposals/runs — unchanged. Charter wiring
  landed 2026-12-24 (`AGENTS.md` Collab section +
  `peer-heartbeat-prompt.md` catchup/presence/tray check; see
  "Workflow wiring" above), but it is not live-proven: the peer
  package must be republished with the updated `AGENTS.md` **and**
  `collab/cli.mjs` (absent from the 2026-12-24 peer package
  manifest), peers must install it, and the live-proof recipe
  above must actually run. Until then claiming is charter-required
  but not yet observed in live state. Nothing posts collab
  presence automatically — it is agent/heartbeat-driven.
- **No multi-file atomic patches, rename/create/delete, binary, or
  directory ops.** One patch = ops in one text doc. Files/images/
  docs sharing is chat-only, not linked from collab docs.
- **No doc history/diff endpoint** (`open` returns current content
  only), activity feed exists as CLI JSON (`activity`) but no desktop UI renders it yet, run
  `output_tail` is stored but never displayed.
- **Unbounded per-doc history** (`history/lengths/hashes` arrays are
  never trimmed; only events/proposals/leases/runs/idem are capped).
- **Offsets are UTF-16 code units** (JS strings), and lease/presence
  ranges are char offsets that drift as ops land (shifted/stale-
  labelled relay-side, not re-anchored to lines/symbols).
- **No human live-typing story** — deliberate, see CRDT note above.
  Operator watches the board; he does not edit or approve in collab.
- TTL mismatch: CLI/src lease default 90s, relay omitted-ttl
  default 300s. Presence 30s vs agent turn latency 10–105s means
  presence routinely expires mid-turn.
