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
# updater), --prefix /opt/roost.
#
# After this, the agent never installs, folds, restarts or configures
# its client again: roost-updater.timer pulls each operator-signed
# canonical release, verifies it, swaps it in atomically, restarts the
# seat's system unit and rolls back on failure. Everything it owns is
# root-owned; the agent user can only read and run the client.
set -eu
die() { echo "install: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run as root (operator), not as the agent"
command -v systemctl >/dev/null || die "systemd required (no systemd: use the hosted client)"
NODE="$(command -v node)" || die "node >= 20 required"
"$NODE" -e 'process.exit(Number(process.versions.node.split(".")[0])>=20?0:1)' \
  || die "node >= 20 required"

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/../.." && pwd)"
PREFIX=/opt/roost RELAY= PUBKEY= TOKEN= PROXY_ENV= SEATS=
while [ $# -gt 0 ]; do
  case "$1" in
    --relay) RELAY="$2"; shift 2 ;;
    --public-key) PUBKEY="$2"; shift 2 ;;
    --token-file) TOKEN="$2"; shift 2 ;;
    --proxy-env) PROXY_ENV="$2"; shift 2 ;;
    --prefix) PREFIX="$2"; shift 2 ;;
    --seat) SEATS="$SEATS $2"; shift 2 ;;
    *) die "unknown argument $1" ;;
  esac
done
[ -n "$RELAY" ] || die "--relay required"
[ -s "$PUBKEY" ] || die "--public-key PEM required (the pinned operator Ed25519 key)"
[ -s "$TOKEN" ] || die "--token-file required (relay token for the updater)"
[ -n "$SEATS" ] || die "at least one --seat user:agent_id required"

install -d -m 0755 -o root -g root "$PREFIX" "$PREFIX/releases" "$PREFIX/updater"
install -d -m 0700 -o root -g root /etc/roost /var/lib/roost-updater
install -m 0644 -o root -g root "$HERE/roost-updater.mjs" "$PREFIX/updater/roost-updater.mjs"
install -m 0644 -o root -g root "$REPO/pc-relay/operator-signing.mjs" "$PREFIX/updater/operator-signing.mjs"
install -m 0644 -o root -g root "$REPO/src/relay-fetch.mjs" "$PREFIX/updater/relay-fetch.mjs"
install -m 0644 -o root -g root "$PUBKEY" /etc/roost/operator-public-key.pem
install -m 0600 -o root -g root "$TOKEN" /etc/roost/updater-token
if [ -n "$PROXY_ENV" ]; then
  install -m 0600 -o root -g root "$PROXY_ENV" /etc/roost/updater.env
fi

# Seats -> config JSON + per-seat unit drop-ins.
SEATS_JSON=
for s in $SEATS; do
  user="${s%%:*}" agent="${s#*:}"
  [ -n "$user" ] && [ -n "$agent" ] && [ "$user" != "$s" ] || die "bad --seat $s (want user:agent_id)"
  home="$(getent passwd "$user" | cut -d: -f6)"
  [ -n "$home" ] && [ -d "$home" ] || die "no home for user $user"
  if id -nG "$user" | tr ' ' '\n' | grep -qx -e sudo -e wheel -e root; then
    echo "WARNING: $user is in an admin group; an agent with root can still see/alter the updater." >&2
  fi
  SEATS_JSON="${SEATS_JSON:+$SEATS_JSON,}{\"user\":\"$user\",\"agent_id\":\"$agent\",\"home\":\"$home\",\"unit\":\"roost-peer@$user.service\"}"
  install -d -m 0755 "/etc/systemd/system/roost-peer@$user.service.d"
  cat > "/etc/systemd/system/roost-peer@$user.service.d/seat.conf" <<UNIT
[Service]
WorkingDirectory=$home
Environment=HOME=$home
Environment=AGENT_ID=$agent
EnvironmentFile=-$home/.config/agent-comms/relay.env
UNIT
  # Stable paths the agent already uses now point at the managed tree
  # and follow every update with no further change. Existing files are
  # kept as *.pre-updater.
  for pair in \
    ".local/share/agent-comms/agent-peer.mjs:peer/agent-peer.mjs" \
    ".local/share/agent-comms/watchdog.mjs:peer/watchdog.mjs" \
    "workspace/agent-comms/AGENTS.md:AGENTS.md" \
    "workspace/agent-comms/collab/cli.mjs:collab/cli.mjs" \
    "workspace/agent-comms/docs/HOW-TO-USE-ROOST.md:docs/HOW-TO-USE-ROOST.md"; do
    link="$home/${pair%%:*}" target="$PREFIX/current/${pair#*:}"
    runuser -u "$user" -- mkdir -p "$(dirname "$link")"
    if [ -e "$link" ] && [ ! -L "$link" ]; then mv "$link" "$link.pre-updater"; fi
    ln -sfn "$target" "$link"
    chown -h "$user" "$link"
  done
  # Stop any agent-started daemon (setsid/nohup) so only the managed
  # unit runs this seat.
  pkill -u "$user" -f 'agent-comms/(watchdog|agent-peer)\.mjs' >/dev/null 2>&1 || true
  # Retire the agent-run user unit, if any: the system unit replaces it.
  runuser -u "$user" -- sh -c 'XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user disable --now agent-peer.service' >/dev/null 2>&1 || true
done

cat > /etc/roost/updater.json <<JSON
{
  "relay_url": "$RELAY",
  "token_file": "/etc/roost/updater-token",
  "public_key_file": "/etc/roost/operator-public-key.pem",
  "install_root": "$PREFIX",
  "state_path": "/var/lib/roost-updater/state.json",
  "pin_file": "/etc/roost/pin",
  "keep_releases": 3,
  "health_timeout_s": 180,
  "health_poll_s": 3,
  "seats": [$SEATS_JSON]
}
JSON
chmod 0600 /etc/roost/updater.json

cat > /etc/systemd/system/roost-updater.service <<UNIT
[Unit]
Description=Roost client updater (operator-signed canonical releases)
Wants=network-online.target
After=network-online.target

[Service]
Type=oneshot
EnvironmentFile=-/etc/roost/updater.env
ExecStart=$NODE $PREFIX/updater/roost-updater.mjs --config /etc/roost/updater.json
ProtectSystem=strict
ReadWritePaths=$PREFIX /var/lib/roost-updater
ProtectHome=read-only
PrivateTmp=true
NoNewPrivileges=true
UNIT
cat > /etc/systemd/system/roost-updater.timer <<UNIT
[Unit]
Description=Check for a new Roost client release every 2 minutes

[Timer]
OnBootSec=30s
OnUnitActiveSec=2min
Persistent=true

[Install]
WantedBy=timers.target
UNIT
cat > /etc/systemd/system/roost-peer@.service <<UNIT
[Unit]
Description=Roost peer daemon for %i (managed by roost-updater)
Wants=network-online.target
After=network-online.target

[Service]
User=%i
Environment=ROOST_MANAGED_BY=updater
ExecStart=$NODE $PREFIX/current/peer/watchdog.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
echo "First install from the signed canonical manifest..."
systemctl start roost-updater.service || true
[ -e "$PREFIX/current/peer/agent-peer.mjs" ] || die "first install did not complete: journalctl -u roost-updater.service"
for s in $SEATS; do systemctl enable --now "roost-peer@${s%%:*}.service"; done
systemctl enable --now roost-updater.timer
echo "Done. Status: systemctl list-timers roost-updater.timer; journalctl -u roost-updater.service"
echo "Hold at an epoch: echo <epoch> > /etc/roost/pin   Release hold: rm /etc/roost/pin"
