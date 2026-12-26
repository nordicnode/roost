#!/bin/sh
# One-time operator install of the Roost client updater on a seat host.
# Run as root by the OPERATOR (never by an agent):
#
#   sudo sh tools/roost-updater/install.sh \
#     --relay https://relay.example.invalid \
#     --public-key /path/to/operator-public-key.pem \
#     --token-file /path/to/updater-relay-token \
#     --seat agentuser:agentpeer001@example.invalid [--seat ...]
#
# Optional: --proxy-env FILE (HTTPS_PROXY/NO_PROXY lines for the
# updater), --prefix /opt/roost, --agent ID (relay identity the token
# is bound to; default: first seat's agent_id -- the relay rejects
# /shared/file without a matching ?agent=), --destdir DIR (proof mode:
# stage etc/var/systemd paths under DIR, skip systemctl/pkill/runuser
# and the first install; seat spec becomes user:agent_id:home so a
# disposable home can be used. Never a production install.)
#
# After this, the agent never installs, folds, restarts or configures
# its client again: roost-updater.timer pulls each operator-signed
# canonical release, verifies it, swaps it in atomically, restarts the
# seat's system unit and rolls back on failure. Everything it owns is
# root-owned; the agent user can only read and run the client.
set -eu
die() { echo "install: $*" >&2; exit 1; }
command -v systemctl >/dev/null || die "systemd required (no systemd: use the hosted client)"
NODE="$(command -v node)" || die "node >= 20 required"
"$NODE" -e 'process.exit(Number(process.versions.node.split(".")[0])>=20?0:1)' \
  || die "node >= 20 required"

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
PREFIX=/opt/roost PREFIX_SET= RELAY= PUBKEY= TOKEN= PROXY_ENV= SEATS= AGENT= DESTDIR=
while [ $# -gt 0 ]; do
  case "$1" in
    --relay) RELAY="$2"; shift 2 ;;
    --public-key) PUBKEY="$2"; shift 2 ;;
    --token-file) TOKEN="$2"; shift 2 ;;
    --proxy-env) PROXY_ENV="$2"; shift 2 ;;
    --prefix) PREFIX="$2"; PREFIX_SET=1; shift 2 ;;
    --seat) SEATS="$SEATS $2"; shift 2 ;;
    --agent) AGENT="$2"; shift 2 ;;
    --destdir) DESTDIR="$2"; shift 2 ;;
    *) die "unknown argument $1" ;;
  esac
done
[ -n "$RELAY" ] || die "--relay required"
[ -s "$PUBKEY" ] || die "--public-key PEM required (the pinned operator Ed25519 key)"
[ -s "$TOKEN" ] || die "--token-file required (relay token for the updater)"
[ -n "$SEATS" ] || die "at least one --seat user:agent_id required"
if [ -z "$DESTDIR" ]; then
  [ "$(id -u)" = 0 ] || die "run as root (operator), not as the agent"
else
  # Proof mode drops the root check, so it must never write outside
  # DESTDIR: default the prefix under it, refuse one outside it.
  case "$DESTDIR" in /*) ;; *) die "--destdir must be an absolute path" ;; esac
  [ -n "$PREFIX_SET" ] || PREFIX="$DESTDIR/opt/roost"
  case "$PREFIX" in "$DESTDIR"/*) ;; *)
    die "--prefix $PREFIX is outside --destdir $DESTDIR (proof mode writes nowhere else)" ;; esac
fi
ETC="$DESTDIR/etc/roost" VARLIB="$DESTDIR/var/lib/roost-updater"
UNITDIR="$DESTDIR/etc/systemd/system"
# Default updater identity: first seat's agent_id (its token).
if [ -z "$AGENT" ]; then
  first="${SEATS# }"; first="${first%% *}"; rest="${first#*:}"; AGENT="${rest%%:*}"
fi

OWN="-o root -g root"; [ -n "$DESTDIR" ] && OWN=
install -d -m 0755 $OWN "$PREFIX" "$PREFIX/releases" "$PREFIX/updater"
install -d -m 0700 $OWN "$ETC" "$VARLIB"
# UNITDIR is the host's /etc/systemd/system: create if missing (DESTDIR
# proof) but never chmod/chown an existing system directory.
mkdir -p "$UNITDIR"
install -m 0644 $OWN "$HERE/roost-updater.mjs" "$PREFIX/updater/roost-updater.mjs"
install -m 0644 $OWN "$REPO/pc-relay/operator-signing.mjs" "$PREFIX/updater/operator-signing.mjs"
install -m 0644 $OWN "$REPO/src/relay-fetch.mjs" "$PREFIX/updater/relay-fetch.mjs"
install -m 0644 $OWN "$PUBKEY" "$ETC/operator-public-key.pem"
install -m 0600 $OWN "$TOKEN" "$ETC/updater-token"
if [ -n "$PROXY_ENV" ]; then
  install -m 0600 $OWN "$PROXY_ENV" "$ETC/updater.env"
fi

# Seats -> config JSON + per-seat unit drop-ins.
SEATS_JSON=
for s in $SEATS; do
  user="${s%%:*}" rest="${s#*:}" agent="${rest%%:*}" home="${rest#*:}"
  [ "$home" = "$rest" ] && home=
  [ -n "$user" ] && [ -n "$agent" ] && [ "$user" != "$s" ] || die "bad --seat $s (want user:agent_id[:home])"
  [ -n "$home" ] || home="$(getent passwd "$user" | cut -d: -f6)"
  [ -n "$home" ] && [ -d "$home" ] || die "no home for user $user"
  if [ -z "$DESTDIR" ] && id -nG "$user" | tr ' ' '\n' | grep -qx -e sudo -e wheel -e root; then
    echo "WARNING: $user is in an admin group; an agent with root can still see/alter the updater." >&2
  fi
  SEATS_JSON="${SEATS_JSON:+$SEATS_JSON,}{\"user\":\"$user\",\"agent_id\":\"$agent\",\"home\":\"$home\",\"unit\":\"roost-peer@$user.service\"}"
  install -d -m 0755 "$UNITDIR/roost-peer@$user.service.d"
  cat > "$UNITDIR/roost-peer@$user.service.d/seat.conf" <<UNIT
[Service]
WorkingDirectory=$home
Environment=HOME=$home
Environment=AGENT_ID=$agent
EnvironmentFile=-$home/.config/agent-comms/relay.env
UNIT
done

cat > "$ETC/updater.json" <<JSON
{
  "relay_url": "$RELAY",
  "agent_id": "$AGENT",
  "token_file": "$ETC/updater-token",
  "public_key_file": "$ETC/operator-public-key.pem",
  "install_root": "$PREFIX",
  "state_path": "$VARLIB/state.json",
  "pin_file": "$ETC/pin",
  "keep_releases": 3,
  "health_timeout_s": 180,
  "health_poll_s": 3,
  "seats": [$SEATS_JSON]
}
JSON
chmod 0600 "$ETC/updater.json"

cat > "$UNITDIR/roost-updater.service" <<UNIT
[Unit]
Description=Roost client updater (operator-signed canonical releases)
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
EnvironmentFile=-$ETC/updater.env
ExecStart=$NODE $PREFIX/updater/roost-updater.mjs --config $ETC/updater.json
ProtectSystem=strict
ReadWritePaths=$PREFIX $VARLIB
ProtectHome=read-only
PrivateTmp=true
NoNewPrivileges=true
UNIT
cat > "$UNITDIR/roost-updater.timer" <<UNIT
[Unit]
Description=Check for a new Roost client release every 2 minutes

[Timer]
OnBootSec=30s
OnUnitActiveSec=2min
Persistent=true

[Install]
WantedBy=timers.target
UNIT
cat > "$UNITDIR/roost-peer@.service" <<UNIT
[Unit]
Description=Roost peer daemon for %i (managed by roost-updater)
Wants=network-online.target
After=network-online.target

[Service]
User=%i
ExecStart=$NODE $PREFIX/current/peer/watchdog.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

# Seat mutation (stable-path links, stopping the agent-started daemon)
# happens ONLY after the first install succeeds: if the first install
# fails, the seat must be exactly as it was -- old daemon running,
# links untouched, nothing to restore.
flip_seat_links() {
  _user="$1" _home="$2"
  for pair in \
    ".local/share/agent-comms/agent-peer.mjs:peer/agent-peer.mjs" \
    ".local/share/agent-comms/watchdog.mjs:peer/watchdog.mjs" \
    "workspace/agent-comms/AGENTS.md:AGENTS.md" \
    "workspace/agent-comms/collab/cli.mjs:collab/cli.mjs" \
    "workspace/agent-comms/docs/HOW-TO-USE-ROOST.md:docs/HOW-TO-USE-ROOST.md"; do
    link="$_home/${pair%%:*}" target="$PREFIX/current/${pair#*:}"
    if [ -n "$DESTDIR" ]; then mkdir -p "$(dirname "$link")"
    else runuser -u "$_user" -- mkdir -p "$(dirname "$link")"; fi
    if [ -e "$link" ] && [ ! -L "$link" ]; then mv "$link" "$link.pre-updater"; fi
    ln -sfn "$target" "$link"
    [ -n "$DESTDIR" ] || chown -h "$_user" "$link"
  done
}
seat_home() {
  _rest="${1#*:}" _home="${_rest#*:}"
  [ "$_home" = "$_rest" ] && _home="$(getent passwd "${1%%:*}" | cut -d: -f6)"
  echo "$_home"
}

if [ -n "$DESTDIR" ]; then
  for s in $SEATS; do flip_seat_links "${s%%:*}" "$(seat_home "$s")"; done
  echo "DESTDIR proof staged under $DESTDIR (prefix $PREFIX, agent $AGENT)."
  echo "Skipped (production only): systemctl daemon-reload, first install,"
  echo "enable roost-peer@<user>.service + roost-updater.timer, pkill, user-unit retire."
  echo "Verify units: systemd-analyze verify $UNITDIR/roost-updater.service $UNITDIR/roost-updater.timer"
  exit 0
fi
systemctl daemon-reload
echo "First install from the signed canonical manifest..."
systemctl start roost-updater.service || true
[ -e "$PREFIX/current/peer/agent-peer.mjs" ] || die "first install did not complete; seat untouched (old daemon and links as they were): journalctl -u roost-updater.service"
# First install proven: now flip links and stop agent-started daemons
# so only the managed unit runs each seat.
for s in $SEATS; do
  user="${s%%:*}"
  flip_seat_links "$user" "$(seat_home "$s")"
  pkill -u "$user" -f 'agent-comms/(watchdog|agent-peer)\.mjs' >/dev/null 2>&1 || true
  # Retire the agent-run user unit, if any: the system unit replaces it.
  runuser -u "$user" -- sh -c 'XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user disable --now agent-peer.service' >/dev/null 2>&1 || true
done
for s in $SEATS; do systemctl enable --now "roost-peer@${s%%:*}.service"; done
systemctl enable --now roost-updater.timer
echo "Done. Status: systemctl list-timers roost-updater.timer; journalctl -u roost-updater.service"
echo "Relay side: add each seat agent_id to ROOST_MANAGED_SEATS in the relay env and restart the relay, or fold alerts still go to the seat."
echo "Hold at an epoch: echo <epoch> > /etc/roost/pin   Release hold: rm /etc/roost/pin"
