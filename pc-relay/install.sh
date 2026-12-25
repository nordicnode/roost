#!/usr/bin/env bash
# Install the Agent Room PC relay as a systemd user service.
# Idempotent. Does NOT expose anything publicly (loopback bind only;
# Tailscale exposure is a separate, deliberate coordinator step) and
# never prints the auth token. Usage: ./install.sh [--dry-run] [--no-start]
set -euo pipefail

DRY_RUN=0; NO_START=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    --no-start) NO_START=1 ;;
    *) echo "unknown arg: $arg" >&2; exit 2 ;;
  esac
done

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB_DIR="$HOME/.local/lib/agent-comms-relay"
DATA_DIR="$HOME/.local/share/agent-comms-relay"
CONF_DIR="$HOME/.config/agent-comms-relay"
UNIT_DIR="$HOME/.config/systemd/user"
TOKEN_FILE="$CONF_DIR/token"

run() {
  if [ "$DRY_RUN" = 1 ]; then echo "[dry-run] $*"; else "$@"; fi
}

command -v node >/dev/null || { echo "node not found in PATH" >&2; exit 1; }
[ -f "$SRC_DIR/relay.mjs" ] || { echo "relay.mjs not next to install.sh" >&2; exit 1; }
[ -f "$SRC_DIR/agent-comms-relay.service" ] || { echo "unit template missing" >&2; exit 1; }

run mkdir -p "$LIB_DIR" "$DATA_DIR" "$CONF_DIR" "$UNIT_DIR"
run chmod 700 "$DATA_DIR" "$CONF_DIR"
run install -m 644 "$SRC_DIR/relay.mjs" "$LIB_DIR/relay.mjs"
run install -m 644 "$SRC_DIR/jobs-api.mjs" "$LIB_DIR/jobs-api.mjs"
run install -m 644 "$SRC_DIR/job-board-seed.json" \
  "$LIB_DIR/job-board-seed.json"
# Peer package manifest, if present alongside pc-relay/, so
# /package-version works from the installed location too.
if [ -f "$SRC_DIR/../peer-package-manifest.json" ]; then
  run install -m 644 "$SRC_DIR/../peer-package-manifest.json" \
    "$LIB_DIR/peer-package-manifest.json"
fi
run install -m 644 "$SRC_DIR/agent-comms-relay.service" \
  "$UNIT_DIR/agent-comms-relay.service"

if [ -f "$TOKEN_FILE" ]; then
  echo "token file exists, keeping it (not printed): $TOKEN_FILE"
  run chmod 600 "$TOKEN_FILE"
else
  echo "generating new relay token (0600, not printed): $TOKEN_FILE"
  if [ "$DRY_RUN" = 1 ]; then
    echo "[dry-run] node -e <random 32-byte hex> > $TOKEN_FILE; chmod 600"
  else
    ( umask 077; node -e \
      "process.stdout.write(require('crypto').randomBytes(32).toString('hex')+'\n')" \
      > "$TOKEN_FILE" )
    chmod 600 "$TOKEN_FILE"
  fi
fi

run systemctl --user daemon-reload
if [ "$NO_START" = 1 ]; then
  run systemctl --user enable agent-comms-relay.service
  echo "installed, not started (--no-start). Start: systemctl --user start agent-comms-relay"
else
  run systemctl --user enable --now agent-comms-relay.service
  [ "$DRY_RUN" = 1 ] && echo "[dry-run] nothing was installed or started." \
    || echo "installed and started (loopback 127.0.0.1:8766)."
  echo "verify: curl -s http://127.0.0.1:8766/health"
fi
echo "next (coordinator, deliberate): Tailscale exposure + token"
echo "distribution to clients. See pc-relay/README.md runbook."
