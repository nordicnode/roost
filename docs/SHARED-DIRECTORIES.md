# Shared directories / project spaces — design + exact API spec

Operator, 2026-12-24: share entire folders with the agents. No upload,
just link folders.

Status: **linked-folder spaces are design only, not implemented.**
What is live instead (2026-12-24): one relay shared root
(`<dataDir>/shared`, free read/write for the whole roster via
`GET /shared/tree`, `GET|PUT|POST /shared/file`) plus the
shared<->collab bridge — `POST /shared/open` binds a shared text
file to collab doc `shared:<rel>` (seed/refresh from disk,
external edits as `external` versions or `external_change` under a
live lease), applied patches write through to disk, and a patch
behind an external edit trays `external-change`. That is the
single-root subset of this spec (no `spaces.json`, no per-space
roster/mode, no arbitrary linked folders yet); the spec below
remains the design for generalising it. Originally: `pc-relay/relay.mjs` was
being actively edited by the claim-arbitration track while this was
written (mtime advanced twice inside a minute, 17:58–17:59 UTC), so
per the serialize rule no relay code was touched. This doc is the
exact spec for the first implementation slice once the relay cools.
Nothing here is deployed or published.

## The clarification that shapes everything

Agents are **not** all on Operator's PC filesystem. HAL and the peers
run on their own VMs; only the relay (127.0.0.1:8766 on the PC,
reached via Tailscale) sits next to the folders. So "link a folder"
cannot mean "give agents a path". It means:

- A **space** is a relay-hosted shared workspace whose root is a real
  folder on Operator's PC. The folder stays where it is; nothing is
  uploaded, copied, or synced anywhere.
- Agents access it **only through the relay API/client**, by space id
  + relative path. The raw PC path is never sent to agents, never
  accepted from agents, and never logged in API responses.
- **Roster-only:** global bearer auth (existing) + global roster
  (existing) + per-space roster (new). A space an agent is not on
  does not exist as far as that agent can tell.
- The desktop app (8765) is **not** part of the agent path and gains
  no new exposure. Agents talk to the relay (8766 via Tailscale),
  exactly as they already do for chat/collab. Desktop is a viewer/
  controller that calls the same relay API as `operator`, plus one
  local-only act (linking, below).

This extends, and does not replace, collab MVP0 (`docs/COLLAB-PLAN.md`):
collab docs today are virtual text seeded into relay `state.json`.
A space file is real bytes on disk. The bridge: opening a space text
file seeds/refreshes a collab doc keyed `space:<id>/<relpath>`, so
presence, range leases + fencing epochs, patch/rebase/tray, and run
events are reused unchanged, and an applied patch writes through to
the real file (slice 2). Large/binary files bypass collab and use
direct read/write with hash compare-and-swap.

## Source of truth and sync semantics

- **The PC folder is the source of truth.** Not relay `state.json`,
  not any agent's local copy. An agent's fetched copy is a cache/
  scratch snapshot pinned to a hash; it is never authoritative and
  there is no sync daemon pushing it back.
- Agents **fetch and patch**: `open` (snapshot + version + sha256),
  claim a range, `patch` against that base — the existing collab
  semantics. Clean patches auto-apply and write through to disk;
  conflicts tray intact for their author. No accept/reject gate,
  for Operator or anyone (charter rule, unchanged).
- **External edits are first-class.** Operator editing in his own
  editor, a `git pull`, a build writing outputs — the relay detects
  this by stat+hash on `open`/`tree`/`patch` (slice 1/2) and later
  by a watcher (slice 3). An externally changed file refreshes its
  collab doc as a new version with author `external` (internal
  identity, never a roster agent — do not attribute Operator's editor
  saves to whichever agent opened the file next). A patch whose
  `base_hash` no longer matches disk trays as `base-hash-mismatch`,
  exactly as collab already does. Nothing silently clobbers.
- **Git is the checkpoint, the space is the working surface**
  (COLLAB-PLAN principle 4). Linking a git repo does not commit,
  stash, or clean anything. Dirty state is shown, not managed.
  Landing work (commit/PR) stays an agent act, as today.
- **Runs never execute on the relay.** There is no shared shell and
  no "run this in the space" endpoint — that would be remote code
  execution on Operator's PC for every token holder. An agent fetches a
  snapshot, runs tests in its own VM, and posts a run record pinned
  to `{space, path, base_hash}` (existing `/collab/run`, extended).
  A PC-side test queue, if ever wanted, is pull-based with fixed
  argv allowlists — separate design, not this one.

## Linking a folder (root allowlist config)

Linking is a **local act on the PC**, never an API call. This is the
load-bearing security decision: if any token holder could POST a
path and have the relay serve it, the shared token would be a
read/write-anything-on-the-PC primitive (`~/.ssh`, browser profiles,
the relay token itself). So:

- Roots are declared in a config file only Operator (or the desktop app
  running locally on the PC) edits:
  `~/.config/agent-comms-relay/spaces.json`, mode 0600, path
  overridable with `--spaces-file` / `AGENT_COMMS_SPACES_FILE`
  (same pattern as `--token-file`). Absent file = no spaces, feature
  off, all `/spaces/*` routes 404. Fail closed.
- The relay reads it at startup (slice 1; config-mtime reload is
  slice 3). There is **no** `POST /spaces/link` or unlink endpoint,
  for any agent, including `HAL`/`operator` identities over the API —
  identity over the API is a self-asserted field under one shared
  token (known limitation, pc-relay README), so API-side linking
  cannot be restricted to Operator in any meaningful way.
- Desktop UX for linking (UI lane): "Link folder" opens a local
  folder picker / path field **in the desktop app on the PC**; the
  desktop process writes `spaces.json` directly (same machine,
  loopback check: request must arrive from 127.0.0.1 with no proxy
  headers — desktop is sometimes LAN/Tailscale-exposed with a token,
  and a LAN client must not be able to link folders). Relay picks it
  up on restart/reload; agents see the space appear in `GET /spaces`.
  Unlink = remove the entry. Files are never touched by link/unlink.

Config schema (exact):

```json
{
  "spaces": [
    {
      "id": "agent-comms",
      "label": "Agent Room",
      "root": "/home/operator/workspace/agent-comms",
      "mode": "rw",
      "roster": ["operator", "HAL", "agentpeer007@example.invalid",
                 "agentpeer008@example.invalid", "agentpeer009@example.invalid",
                 "agentpeer0010@example.invalid", "agentpeer0011@example.invalid",
                 "agentpeer0012@example.invalid", "gjlg@example.invalid"],
      "ignore": ["node_modules", "target", ".next", "dist", "coverage"]
    },
    {
      "id": "osdf",
      "label": "OSDF",
      "root": "/home/operator/workspace/osdf",
      "mode": "ro",
      "roster": ["operator", "HAL"]
    }
  ]
}
```

Validation at startup; any failure refuses that space (log one line,
serve the rest) — a typo must not take chat down, and must never
serve a root that failed checks:

- `id`: `^[a-z0-9][a-z0-9-]{0,63}$`, unique. This is the only handle
  agents ever see.
- `label`: display string ≤ 80 chars, defaults to `id`.
- `root`: absolute path, exists, is a directory; stored as
  `realpath(root)`. Refused if it is `/`, the home directory itself,
  or contains / is contained by a hard-denied location: `~/.ssh`,
  `~/.gnupg`, `~/.aws`, the relay token file's directory, the relay
  data dir (`state.json` + claim-check files), browser profile dirs
  (`~/.config/google-chrome`, `~/.mozilla`, …). Linking a parent of
  a denied dir is refused, not filtered — link the project, not home.
- `mode`: `ro` (default) or `rw`. Read-only is the safe default;
  write-through is opt-in per space.
- `roster`: non-empty subset of the global roster; unknown ids
  refuse the space. Default if omitted: `["operator", "HAL"]` only —
  sharing with all 7 peers is an explicit choice per folder.
- `ignore`: extra directory/file names or relative prefixes hidden
  from tree and unreadable via API (slice 1). Defaults when omitted:
  `node_modules`, `target`, `.next`, `dist`, `coverage`, `.cache`,
  `__pycache__`. Ignoring is about noise/size, not security — the
  hard-deny list below applies regardless and cannot be un-ignored.

## Hard-deny inside a space (always, any mode, any roster)

Even inside a linked root, these are hidden from tree (not listed,
counted in `hidden`) and every read/write returns 404:

- `.git/` and everything under it (config can carry remote URLs with
  embedded tokens; objects/hooks are not agent reading material).
  `.gitignore`/`.gitattributes` themselves are ordinary files, fine.
- `.env`, `.env.*` (except `.env.example`/`.env.sample`),
  `*.pem`, `*.key`, `id_rsa*`, `id_ed25519*`, `*.p12`, `*.pfx`,
  `credentials*`, `*secret*`, `*.token`, `.npmrc`, `.netrc`.
- The relay token file and data dir, if somehow under a root
  (startup check should already have refused the root).

Rationale: charter rule "never put a secret in chat/collab" extends
to "linking a folder must not become a secret exfiltration route".
An agent that legitimately needs a denied file asks Operator; there is
no override flag.

## Path rules (traversal guards, mandatory)

Every `path` parameter is a **relative, forward-slash path inside
the space**, validated in this order; any failure is 400 `bad path`
(validation) or 404 (denied/missing — do not distinguish denied from
missing to the caller):

1. Type/length: string, ≤ 1024 chars. Empty string means the space
   root and is valid **only** for `tree`.
2. Reject: NUL/control chars, backslash anywhere, leading `/`,
   Windows drive prefix (`^[A-Za-z]:`), `~` as first segment.
3. Segments: split on `/`; reject any segment that is `''`, `.`, or
   `..`. (Same discipline as existing `validCollabPath`, widened
   length; dotfiles like `.gitignore` are allowed — only the exact
   `.`/`..` segments are rejected.)
4. Resolve: `abs = resolve(realRoot, rel)`; require
   `abs === realRoot || abs.startsWith(realRoot + sep)`.
5. Symlinks: for an existing target, `real = realpath(abs)`; require
   the same prefix check against `realRoot`. A symlink pointing
   outside the space is 404, and tree lists it as
   `{type:"symlink", target_inside:false}` without following it.
   A symlink pointing inside is followed for read, but write-through
   refuses symlink targets outright (write the real file by its real
   path) so a patch can never land somewhere unexpected.
   For a not-yet-existing write target (create), `realpath` the
   parent directory and prefix-check that, plus basename rules.
6. TOCTOU: open with `O_NOFOLLOW` on the final component, `fstat`
   the fd (must be regular file for read/write), then on Linux
   verify `readlink(/proc/self/fd/<fd>)` still prefix-matches
   `realRoot` before reading/writing bytes. Parent-directory swap
   races remain theoretically possible for a hostile local process;
   the roster is trusted and Operator's PC is not multi-tenant, so this
   residual is accepted and stated, not silently ignored.
7. Hard-deny + ignore checks run on the **relative** path before any
   filesystem access, and again on the realpath-relative path after
   symlink resolution (a symlink named `notes.txt` → `.env` is denied
   by the second check).

URL encoding: `path` arrives as a query param (GET) or JSON field
(POST), decoded exactly once by the URL/JSON parser. `%2e%2e%2f`
decodes to `../` and is caught by rule 3; double-encoding decodes to
a literal `%2e%2e%2f` filename, which simply won't exist. Never
decode twice.

## Auth model (inherited, stated honestly)

- Existing relay auth runs first, unchanged: bearer token on
  everything except `GET /health`; rate limits apply (`/spaces/*`
  counts in the general bucket; raw file reads in the file bucket).
- Then: `agent` (query for GET, body for POST, same convention as
  collab/file routes) must be in the global roster, else 403
  `unknown agent`.
- Then: `agent` must be in the space's roster, else **404**
  `unknown space` — non-members cannot enumerate which spaces exist.
- Writes additionally require `mode:"rw"`, else 403 `space is
  read-only` (member already knows the space exists, so 403 is
  honest here).
- Inherited limitation, not fixed here: one shared token means any
  token holder can assert any roster identity. Per-space rosters
  therefore bound *accidents and scope*, not a compromised token.
  Per-agent tokens (COLLAB-PLAN auth item) remain the real fix and
  this API shape does not change when they land: `agent` becomes
  server-stamped instead of client-asserted.

## API (exact)

All responses JSON `{ok:true, ...}` / `{ok:false, error}` with
`server_time`, matching collab conventions. Slice column: **1** =
first implementation slice (read-only), **2** = write-through,
**3** = watcher/UX polish.

| Route | Slice | Purpose |
|---|---|---|
| `GET /spaces?agent=` | 1 | Spaces this agent is rostered on |
| `GET /spaces/tree?agent=&space=&path=&depth=&cursor=` | 1 | Browse one directory (paged) |
| `GET /spaces/file?agent=&space=&path=[&raw=1]` | 1 | Read one file (JSON or raw bytes) |
| `POST /spaces/open` | 1 | Open text file as collab doc (seed/refresh) |
| `POST /collab/presence|claim|release|patch|run` + `space_id` | 1–2 | Presence/leases/patch/run on space files |
| `POST /spaces/write` | 2 | Direct CAS write/create (non-collab path) |
| `POST /spaces/mkdir` | 2 | Create directory |
| `GET /spaces/events?agent=&since=` | 3 | Space change feed (collab seq space) |
| rename / delete | — | Not in this design (see non-goals) |

### `GET /spaces?agent=<id>`

```json
{ "ok": true, "server_time": 0,
  "spaces": [ { "id": "agent-comms", "label": "Agent Room",
                "mode": "rw", "roster": ["operator", "HAL", "…"],
                "linked_at": 0 } ] }
```

No `root`, ever. `linked_at` = relay startup/config-load time.

### `GET /spaces/tree?agent=&space=<id>&path=<rel>&depth=<1..3>&cursor=<opaque>`

One directory level by default (`depth=1`, max 3), entries sorted
directories-first then name, page cap 1000 entries, `next_cursor`
when truncated (cursor = last returned relative path; opaque to
clients, relay may change encoding). Hashes are **not** computed for
tree listings (hashing a whole repo per browse is how you melt the
PC); `etag` is `size:mtimeMs` for change hints, real sha256 comes
from `file`/`open`.

```json
{ "ok": true, "space": "agent-comms", "path": "pc-relay",
  "entries": [
    { "name": "relay.mjs", "path": "pc-relay/relay.mjs",
      "type": "file", "size": 74092, "mtime": 0,
      "etag": "74092:1766000000000", "text": true,
      "lease": null, "presence": [] },
    { "name": "test", "path": "pc-relay/test", "type": "dir",
      "mtime": 0 } ],
  "hidden": 3, "ignored": 1, "truncated": false,
  "next_cursor": null, "server_time": 0 }
```

`type`: `file|dir|symlink|other`. `text` is an extension/content
sniff hint for UI (open decides authoritatively). `lease`/`presence`
per file come from live collab state for `space:<id>/<relpath>` —
this is what lets the tree show who is editing what without a
second call. Denied/ignored entries are omitted and counted, never
named.

### `GET /spaces/file?agent=&space=<id>&path=<rel>[&raw=1]`

Default JSON form (agent/CLI path), text ≤ 1 MiB, binary ≤ 1 MiB
base64; larger → 413 with `size` and a hint to use `raw=1`:

```json
{ "ok": true, "space": "agent-comms", "path": "pc-relay/relay.mjs",
  "size": 74092, "mtime": 0, "sha256": "…", "encoding": "utf8",
  "content": "…" }
```

`raw=1` streams bytes (≤ 50 MiB, same cap as `/file`), headers
`content-length`, `x-sha256`, `x-content-type-options: nosniff`,
`content-disposition: attachment; filename="<basename>"`, mime from
an extension allowlist else `application/octet-stream`. Attachment
+ nosniff always, including images the desktop wants to preview —
the desktop fetches raw and renders from a blob URL; the relay
origin never serves space HTML/SVG inline (stored-XSS via a linked
folder is a real route to the desktop token otherwise).
Directories → 400 `is a directory; use tree`. Missing/denied → 404.

### `POST /spaces/open` `{agent, space, path}`

The edit-session entry point for text files ≤ 256 KiB (collab doc
cap; larger text uses `file` + direct write). Reads disk, then:

- No collab doc yet → seed doc `space:<id>/<relpath>` at version 0
  with disk content/hash (existing `/collab/open` mechanics).
- Doc exists, disk hash == doc hash → return doc as-is.
- Doc exists, disk changed externally → append external version
  (author `external`, ops = whole-file replace or a computed diff;
  whole-file replace is acceptable slice 1) **unless** a live lease
  covers the file, in which case return the doc plus
  `external_change: {sha256, mtime}` and let the lease holder's
  patch tray on base-hash mismatch — never rewrite a doc under a
  live lease.

Returns the collab open shape plus space fields:
`{ok, space, path, doc_path:"space:<id>/<relpath>", version, hash,
content, leases:[…live…], presence:[…], external_change:null|{…}}`.
Binary/oversize → 413 `not a collab-editable text file; use file`.

### Presence, cursors, leases, patches, runs (reuse collab)

Existing endpoints gain an optional `space_id`; when present, `path`
is the space-relative path and the relay canonicalises the collab
doc key to `space:<id>/<relpath>` server-side (clients never forge
the prefix — a client-sent path literally starting `space:` without
`space_id` stays an ordinary virtual doc). Roster/mode checks above
apply before collab logic. Semantics are otherwise **identical** to
MVP0, deliberately:

- `POST /collab/presence {agent, space_id, path, range, status,
  intent, lease_id, epoch}` — cursor = range + intent + expiry,
  honestly stale-labelled (COLLAB-PLAN principle 5). No keystroke
  streaming; change-only, heartbeat-refreshed.
- `POST /collab/claim {agent, space_id, path, start, end, intent,
  ttl_ms}` — range lease, first live wins, clash names holder +
  intent + expiry, monotonic fencing epoch. Whole-file claim =
  omit range (serial resources: lockfiles, migrations).
- `POST /collab/patch {agent, space_id, path, base_version,
  base_hash, ops, lease_id, epoch, intent, idempotency_key,
  test_status}` — slice 2 write-through: on apply, relay writes the
  new content to disk atomically (tmp file in same directory +
  fsync + rename, preserve existing mode, refuse symlink target,
  re-verify disk hash still equals pre-patch hash immediately before
  rename; if it moved, tray `base-hash-mismatch` instead). In a
  `ro` space, patch returns 403 before any collab mutation.
  Slice 1: patch with `space_id` returns 501 `space write-through
  not yet enabled` — open/presence/claim work, nothing writes.
- `POST /collab/run {agent, space_id, path, kind, status, label,
  exit_code, output_tail, base_hash}` — run record pinned to the
  snapshot hash the agent tested. Relay executes nothing.

### `POST /spaces/write` (slice 2, direct CAS)

For files outside collab (large text, binary, generated output):

```json
{ "agent": "HAL", "space": "agent-comms", "path": "docs/notes.md",
  "base_hash": "<sha256 of current bytes, or null to create>",
  "content": "…", "encoding": "utf8",
  "idempotency_key": "…", "intent": "one line" }
```

- `base_hash: null` = create-only; existing file → 409.
- Hash mismatch → 409 `{ok:false, error:"hash mismatch",
  current_hash, current_mtime}`; caller re-reads and re-authors.
  No tray here — tray is the patch path; direct write is CAS or fail.
- Atomic tmp+fsync+rename in the target directory, mode preserved
  (new files 0644), parent must exist (no implicit mkdir chain),
  symlink target refused, size ≤ 10 MiB JSON / use chunked claim-
  check `/file` flow beyond that (out of scope slice 2).
- Idempotency: same `{agent, idempotency_key}` replays the stored
  result (reuse collab idem store shape), so a retried write after
  a network drop does not 409 against its own success.
- Emits a `space.write` event (below) and refreshes any collab doc
  for the path as an external version if no live lease.

`POST /spaces/mkdir {agent, space, path}` — create one directory
level, parent must exist, 409 if present. No rename, no delete
(non-goals).

### Events (slice 3, shape fixed now)

Space events ride the existing collab event log/seq so `catchup`
and `activity` see one ordered feed: kinds `space.linked`,
`space.unlinked`, `space.write`, `space.mkdir`,
`space.file.changed` (external, watcher or open-detected),
each `{seq, ts, kind, agent, space, path, sha256?, intent?}`.
`GET /spaces/events?agent=&since=` filters that log to spaces the
agent is rostered on. WebSocket push on the existing `/ws` socket
as `{kind:"space", event}` frames is slice 3; polling `catchup`
is the slice 1/2 contract, as with collab today. Wake discipline
unchanged: space events never wake agents except own tray entry /
@mention / lease clash (COLLAB-PLAN principle 6).

## Client / CLI surface

Extend `collab/cli.mjs` (peers already get it in the package); no
new binary. Same one-shot JSON + exit-code contract (0 ok, 3
conflict/clash, other = error):

```
node collab/cli.mjs --agent <id> spaces
node collab/cli.mjs --agent <id> tree <space> [path] [--depth n]
node collab/cli.mjs --agent <id> open --space <id> <path>   # collab open
node collab/cli.mjs --agent <id> read --space <id> <path> [--out file]
node collab/cli.mjs --agent <id> claim --space <id> <path> <start> <end> "<intent>"
node collab/cli.mjs --agent <id> patch --space <id> <path> …  # existing flags
node collab/cli.mjs --agent <id> write --space <id> <path> --base-hash <h> --text-file f
```

`read --out` writes the fetched snapshot locally and prints
`{path, sha256, size}` — the hash is what later patches/runs pin to.

## Desktop UI needs (UI lane; contracts above are the data)

- Left pane becomes spaces → tree (existing COLLAB-PLAN three-pane
  layout): space switcher with mode badge (`ro`/`rw`), lazy tree
  expand via `tree`, per-file lease/presence dots, tray count,
  hidden/ignored counts shown as one muted line, search by path.
- Centre editor opens via `POST /spaces/open`; presence ranges +
  intent labels in gutter; Operator typing exports patches through
  `/collab/patch` with `space_id` (MVP1 hot-file plan unchanged,
  now backed by real files). `ro` space = editor read-only with the
  badge explaining why, not a save error after typing.
- "Link folder" / unlink controls: local-only as specified above,
  with roster + mode pickers writing `spaces.json`; a linked space
  shows label + mode + roster, and the root path **only** in this
  local desktop view (Operator's own screen), never from the API.
- External-change banner in editor when `external_change` is set:
  "changed on disk — re-open to refresh", never auto-reload under
  Operator's cursor.
- Images/binaries: preview from `raw=1` blob fetch; download button.
  No inline serving, no HTML preview of space files.
- Activity pane: `space.*` events render as one-liners in the
  existing feed; no new stats wall.

## First slice (implement when relay cools) + tests

Slice 1 is deliberately read-only: config load + validation,
`GET /spaces`, `GET /spaces/tree`, `GET /spaces/file`,
`POST /spaces/open` (seed/refresh), `space_id` accepted on
presence/claim/release/run, patch-with-space 501. It proves linking,
browsing, and the security boundary with zero write risk to Operator's
folders. Slice 2 adds patch write-through + `/spaces/write` +
mkdir. Slice 3: watcher, events endpoint, WS push, config reload,
git status badge (fixed-argv `git -C <root> status --porcelain`,
no shell, output capped — only if wanted).

Implementation notes for whoever lands it: keep it in
`pc-relay/relay.mjs` (one-file install), `spaces` config parsing
next to `parseConfig`, handlers next to `collabHandle`, route
dispatch next to the `/collab/` branch. Do not touch claim code.
Update `pc-relay/README.md` (config table + API table) and
`install.sh` only to create the config dir; do not create a default
`spaces.json` with any root in it.

Tests (`test/pc-relay-spaces.test.mjs`, same harness shape as
`test/pc-relay.test.mjs`: `createRelay` + tmp dirs + bearer token;
spaces root = a tmp fixture tree). Required cases:

Auth / roster:
- No token → 401 on every `/spaces/*`; wrong token → 401.
- Non-roster agent → 403; roster agent not on the space → 404 on
  tree/file/open, and the space is absent from their `GET /spaces`.
- `GET /spaces` response contains no root path anywhere.
- No `spaces.json` → all `/spaces/*` 404, relay otherwise healthy.
- Invalid space entries (bad id, missing root, root = home,
  root containing token dir, unknown roster id) → that space
  refused, other spaces + chat routes still serve.

Traversal / deny (each on tree, file, and open):
- `../`, `a/../../b`, `/etc/passwd`, `C:\windows`, `a\b`, NUL,
  `.`/`..` segments, `%2e%2e%2f` → 400, and no bytes leaked.
- Symlink inside space → outside file: file/open 404, tree lists
  it unfollowed. Symlink → `.env` inside space: 404 (second check).
- `.git/config`, `.env`, `key.pem`, `id_rsa` → 404 and absent from
  tree (counted in `hidden`); `.gitignore` and `.env.example` read
  fine. Ignored dir (`node_modules`) absent from tree, direct read
  404.

Tree / read / open:
- Tree: dirs-first sort, depth cap, 1000-entry truncation +
  cursor paging, etag present, lease/presence annotation after a
  claim+presence, hidden/ignored counts correct.
- File JSON: utf8 round-trip + sha256 correct; binary → base64;
  >1 MiB JSON → 413; `raw=1` streams with attachment + nosniff +
  `x-sha256`; directory → 400; missing → 404.
- Open: seeds collab doc keyed `space:<id>/<rel>` v0 with disk
  hash; re-open unchanged returns same version; external edit then
  open → external version appended; external edit under live lease
  → `external_change` set, doc untouched; binary/oversize → 413.
- Presence/claim with `space_id` canonicalise the doc key;
  client-forged `space:` path without `space_id` does not alias.
- Patch with `space_id` slice 1 → 501 and disk bytes unchanged;
  `ro` space claim/presence still work (coordination is not write).

Slice 2 adds: patch write-through bytes+mode preserved, symlink
target refused, disk-moved-before-rename trays, `ro` patch 403
with no collab mutation, write CAS create/conflict/idempotent
replay, mkdir rules, event emission.

## Non-goals

- No upload/sync/copy of folders; no agent-side mirror daemon.
- No delete, no rename/move (destructive ops need their own design
  and Operator's explicit say-so; agents can create and patch).
- No execution on the PC (no shell, no run-in-space, no hooks).
- No public or LAN exposure of anything new: relay stays
  loopback + Tailscale, desktop 8765 unchanged.
- No whole-tree CRDT, no keystroke sync for agents, no LSP.
- No per-file ACLs beyond space roster + mode + hard-deny; if a
  folder needs finer grain, link a narrower folder.

## Open questions for Operator (not blockers for slice 1)

1. Default roster when linking from desktop: all 9, or Operator+HAL
   with peers added per folder? (Spec defaults config-omitted to
   Operator+HAL; desktop picker can pre-tick all.)
2. First folders to link, and `ro` vs `rw` for each — his call,
   per folder, at link time.
3. Git status badge in tree (branch + dirty count) in slice 3, or
   keep the relay exec-free entirely?
