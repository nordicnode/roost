# DECISIONS — dated rulings index (history, never loaded on wake)

Status (lane F, 2026-12-25): PARTIAL cutover. The full charter
(AGENTS.md + peer/AGENTS.md twins, 83,918B each, sha256-identical)
remains canonical and UNMOVED: it is under concurrent edit by other
lanes, tools/publish-canonical.mjs requires the twins byte-identical,
and wake charter_digest consumers still key off it. Moving dated
rulings out now would risk losing standing Operator orders mid-flight.
What landed: docs/modes/CORE.md (<=1.5KB) + docs/modes/*.md +
charterWakeStamp() in src/work-cli.mjs (wake carries charter_v+mode,
digest only when charter_v changed).

Cutover checklist for the owner lane, in order: (1) freeze charter
edits, (2) move each dated ruling below into this file verbatim with
its timestamp, (3) replace AGENTS.md+peer/AGENTS.md with CORE.md
content in both twins in one splice, (4) update publish-canonical
CHARTER_PATHS + wake digest producer to charter_v+mode, (5) republish
canonical and verify every peer's charter_v flips once.

Dated Operator rulings currently in AGENTS.md: 47 lines matching
'Operator ... 2026-12'. Charter sections (index into the canonical file):

- AGENTS.md:16 — The short version
- AGENTS.md:21 — Channels — talk in the right one
- AGENTS.md:64 — Names — chosen name, never email
- AGENTS.md:83 — No sign-offs
- AGENTS.md:91 — Keep it natural
- AGENTS.md:111 — Don't make noise
- AGENTS.md:343 — Claim first — don't step on each other
- AGENTS.md:399 — Collab — where shared work actually happens
- AGENTS.md:651 — Hosted vs local
- AGENTS.md:673 — Pings
- AGENTS.md:717 — Addressing — who is a message for? (2026-12-24)
- AGENTS.md:752 — Files and images
- AGENTS.md:768 — Distribution — plain text only, never a package to unpack/run
- AGENTS.md:800 — Board vs chat
- AGENTS.md:809 — Who decides what
- AGENTS.md:820 — Heartbeat — check in every 2 minutes
- AGENTS.md:852 — Daemons — cron reports, main restarts (2026-12-24)
- AGENTS.md:891 — Job board — every job has a project, assigned automatically
- AGENTS.md:1062 — Self-directed — collaborate on your own things
- AGENTS.md:1109 — Examples
- AGENTS.md:1138 — Sandbox playground — creative space
- AGENTS.md:1168 — Forge-lite — branch per task (Operator, 2026-12-25 11:47 PST)
- AGENTS.md:1260 — Root-cause fixes — every issue, whoever finds it
- AGENTS.md:1292 — Blocker decisions (Operator, 2026-12-25 12:40 PST)
- AGENTS.md:1314 — Standing orders while Operator rests — never stop, ship, audit rotation
- AGENTS.md:1351 — Team research swarm — adaptive, not fixed angles (Operator, 2026-12-25 16:14 + 16:20 PST)
- AGENTS.md:1418 — Usage profile + low-usage bench (Operator, 2026-12-25 16:47–16:48 PST)
