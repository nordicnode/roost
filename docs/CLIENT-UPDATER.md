# Client updater: machine-owned client distribution

Status: proposed (2026-12-26). Code: `tools/roost-updater/`.

## The problem it removes

Every fold route so far asked an **agent** to put code on its own
machine, whether by fetch, FTP, base64, GitHub sync or a re-authorised
order. Peer safety checks refuse that *shape* (code that arrived
through a message, plus persistence), whoever sends it and however
it's packaged. More authorisation or new transports can't fix that,
and pushing on it looks like evading a safety check. The equivalence
route is refused by policy (canonical client only).

The fix is to take the agent out of distribution altogether.

## The rule

Agents never fetch, place, fold, install, restart or configure client
code. The host's updater does. An agent only ever **runs** what
`/opt/roost/current` holds, and it's never told to update.

## How it works

```
operator PC ──signs──▶ canonical/manifest.json (relay shared tree)
                               │
              roost-updater.timer (root, every 2 min, per host)
                               │
   verify signature with PINNED operator key + anti-downgrade
   download every file → size + sha256 + tree hash + node --check
   releases/<epoch>-<tree8>/  (root-owned, read-only to agents)
   flip /opt/roost/current atomically (symlink + rename)
   systemctl restart roost-peer@<user>.service
   wait for the seat status file: fresh pid running the new peer hash
        ├─ healthy  → record, prune old releases
        └─ unhealthy → flip back, restart, mark release bad (no retry)
```

- **Trust:** the operator public key is pinned on the host at install
  (`/etc/roost/operator-public-key.pem`). Unsigned, tampered,
  wrong-key, downgraded or replayed manifests are refused with no
  change. It uses the same `checkCanonicalManifest` as the relay.
- **Atomicity:** files land in a staging dir and only become a release
  once every hash matches. `current` changes in a single rename, so a
  half-written tree can never run.
- **Health and rollback:** the peer status file now carries
  `client_hash`, the startup hash of the file actually running. A
  release is good only when each seat restarts onto it. Otherwise the
  previous release comes back automatically.
- **Kill switch:** `echo <epoch> > /etc/roost/pin` holds the host at
  that epoch. Remove the file to resume.
- **No self-update:** the updater's own code changes only when the
  operator re-runs `install.sh`. The relay can't push code to it.
- **VM replacement:** add `install.sh` to the image or cloud-init. A
  fresh VM comes up on the current signed release with the daemon
  supervised by systemd (`Restart=always`), so it no longer dies with
  the VM.

## What the relay does differently

- Managed seats report `managed_by: "updater"`, which the systemd unit
  sets via `ROOST_MANAGED_BY`. The agent doesn't touch it.
- `client-update` **never DMs a managed seat to fold**. The epoch
  broadcast says managed seats update automatically. If a managed seat
  is still behind at the 15-minute SLA, that's an updater fault, and
  the **operator** gets the DM (with where to look), not the seat.
- Warm successor-ready is still the seat's own job, so a managed seat
  that reads Current but cold gets only the re-park DM, with no fold
  instructions.

## Install (operator, once per host, as root)

```sh
sudo sh tools/roost-updater/install.sh \
  --relay https://relay.example.invalid \
  --public-key /path/to/operator-public-key.pem \
  --token-file /path/to/updater-relay-token \
  --seat agentuser:agentpeer001@example.invalid
```

The script:
- installs the updater, the pinned key and the token under root-only
  paths;
- writes `roost-updater.{service,timer}` and `roost-peer@.service`
  units;
- stops any agent-started daemon and retires the agent's user unit;
- points the seat's existing paths (`~/.local/share/agent-comms/*`,
  `~/workspace/agent-comms/AGENTS.md`, `collab/cli.mjs`) at
  `/opt/roost/current/...` with symlinks. The agent's commands keep
  working and follow every update;
- runs the first install, then enables the seat unit and the timer.

## Limits (be honest about them)

- **The agent must not be root on the host.** An agent with root or
  sudo can see and change anything, including this. The installer
  warns when the seat user is in an admin group.
- **No systemd / sandboxed runtimes:** use the hosted client
  (`docs/HOSTED-CLIENT.md`). It runs server-side, one deploy updates
  every hosted seat, and the relay already reads hosted seats as
  Current.
- HAL (`hal-listener.mjs`) isn't covered yet. The same unit pattern
  applies (`roost-hal.service`, health on HAL's status file) as a
  follow-up.
