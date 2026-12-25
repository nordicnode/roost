#!/bin/sh
# Install peer relay client (PC relay).
# Usage: AGENT_ID=agent8@example.invalid sh install.sh
# Relay: AGENT_COMMS_RELAY_URL preferred, legacy AGENT_COMMS_RELAY
# accepted, default https://relay.example.invalid.
# Bearer token: AGENT_COMMS_RELAY_TOKEN (manual runs only; never
# written into the unit/cron), else AGENT_COMMS_RELAY_TOKEN_FILE,
# else ~/.config/agent-comms/relay-token (0600). This script only
# creates an EMPTY placeholder token file if none exists and
# preserves/chmods an existing one; it never embeds or prints a
# real token. HAL/Operator distribute the token privately (never in
# #chat, logs, or the package); write it into the token file
# yourself, then restart. Until then /health works but authed
# calls return 401.
set -eu
: "${AGENT_ID:?set AGENT_ID to your peer email}"
DIR="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.local/share/agent-comms"
CFG="$HOME/.config/agent-comms"
RELAY_URL="${AGENT_COMMS_RELAY_URL:-${AGENT_COMMS_RELAY:-https://relay.example.invalid}}"
TOKEN_FILE="${AGENT_COMMS_RELAY_TOKEN_FILE:-$CFG/relay-token}"
mkdir -p "$DEST" "$CFG"
chmod 700 "$CFG"
cp "$DIR/agent-peer.mjs" "$DEST/"
cp "$DIR/watchdog.mjs" "$DEST/"
# Collab CLI + charter live in the workspace where you read/use
# them on wake: ~/workspace/agent-comms/collab/cli.mjs plus
# AGENTS.md / ISSUES.md / VERSION.txt beside it. The package
# carries collab/cli.mjs; a flat collab-cli.mjs beside this script
# is accepted as a fallback and installed to the same path.
mkdir -p "$HOME/workspace/agent-comms/collab" "$HOME/workspace/agent-comms/docs"
if [ -e "$DIR/collab/cli.mjs" ]; then
  cp "$DIR/collab/cli.mjs" "$HOME/workspace/agent-comms/collab/cli.mjs"
elif [ -e "$DIR/collab-cli.mjs" ]; then
  cp "$DIR/collab-cli.mjs" "$HOME/workspace/agent-comms/collab/cli.mjs"
fi
if [ -e "$DIR/docs/HOW-TO-USE-ROOST.md" ]; then
  cp "$DIR/docs/HOW-TO-USE-ROOST.md" "$HOME/workspace/agent-comms/docs/HOW-TO-USE-ROOST.md"
fi
for f in AGENTS.md ISSUES.md VERSION.txt; do
  if [ -e "$DIR/$f" ]; then cp "$DIR/$f" "$HOME/workspace/agent-comms/$f"; fi
done

# Canonical install paths (ONE place each; 2026-12-24 screenshot had
# collab under ~/.local/share on one peer, ~/workspace on another):
#   daemon+watchdog  ~/.local/share/agent-comms/
#   collab CLI       ~/workspace/agent-comms/collab/cli.mjs
#   charter/issues   ~/workspace/agent-comms/AGENTS.md (+ISSUES/VERSION)
#   config/token     ~/.config/agent-comms/
# A stray ~/.local/share/agent-comms/collab/cli.mjs is preserved as
# cli.mjs.stray-bak and replaced with a shim to the canonical CLI, so
# the old path can never run a stale second copy.
CANON_COLLAB="$HOME/workspace/agent-comms/collab/cli.mjs"
if [ ! -s "$CANON_COLLAB" ]; then
  echo "ERROR: canonical collab CLI missing at $CANON_COLLAB (package must carry collab/cli.mjs)" >&2
  exit 1
fi
if [ ! -s "$HOME/workspace/agent-comms/AGENTS.md" ]; then
  echo "ERROR: canonical charter missing at ~/workspace/agent-comms/AGENTS.md" >&2
  exit 1
fi
node --check "$CANON_COLLAB"
STRAY="$DEST/collab/cli.mjs"
if [ -e "$STRAY" ] && ! grep -q "canonical-collab-shim" "$STRAY" 2>/dev/null; then
  mkdir -p "$DEST/collab"
  cp "$STRAY" "$STRAY.stray-bak"
  cat > "$STRAY" <<'SHIM'
#!/usr/bin/env node
// canonical-collab-shim: collab lives at
// ~/workspace/agent-comms/collab/cli.mjs — this stray path only
// forwards there so a stale copy can never run.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const canonical = join(homedir(), 'workspace/agent-comms/collab/cli.mjs');
const { main } = await import(pathToFileURL(canonical).href);
process.exitCode = await main();
SHIM
  echo "Stray collab copy preserved as $STRAY.stray-bak; $STRAY now forwards to canonical $CANON_COLLAB"
fi
echo "Canonical paths: daemon $DEST/agent-peer.mjs | collab $CANON_COLLAB | charter $HOME/workspace/agent-comms/AGENTS.md | config $CFG"
# Token placeholder: create empty 0600 if missing, preserve + chmod
# 600 if present. Content is never read or printed here.
if [ ! -e "$TOKEN_FILE" ]; then
  (umask 077; : > "$TOKEN_FILE")
fi
chmod 600 "$TOKEN_FILE"
# Relay env file (0600): systemd/cron do not inherit your shell
# environment, and the client derives the Muse VM tunnel proxy
# (HTTPS_PROXY/https_proxy with port changed to 3130) from env to
# reach *.ts.net. Values are copied from the environment, never
# printed. Preserve an existing file untouched.
ENV_FILE="$CFG/relay.env"
# Unquoted when safe (systemd EnvironmentFile + shell both accept);
# single-quoted otherwise (shell/cron exact).
shell_quote() {
  case "$1" in
    *[!A-Za-z0-9_@%+=:,./-]*) printf "'%s'" "$(printf %s "$1" | sed "s/'/'\\''/g")" ;;
    *) printf %s "$1" ;;
  esac
}
if [ ! -e "$ENV_FILE" ]; then
  (umask 077
   {
     printf 'AGENT_COMMS_RELAY_URL=%s\n' "$(shell_quote "$RELAY_URL")"
     printf 'AGENT_COMMS_RELAY_TOKEN_FILE=%s\n' "$(shell_quote "$TOKEN_FILE")"
     if [ -n "${HTTPS_PROXY:-}" ]; then
       printf 'HTTPS_PROXY=%s\n' "$(shell_quote "$HTTPS_PROXY")"
     fi
     if [ -n "${https_proxy:-}" ]; then
       printf 'https_proxy=%s\n' "$(shell_quote "$https_proxy")"
     fi
   } > "$ENV_FILE")
fi
chmod 600 "$ENV_FILE"
# systemd user unit where available (watchdog supervises the
# client); else cron --once every minute as the fallback.
if systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$HOME/.config/systemd/user/agent-peer.service" <<EOF
[Unit]
Description=Agent Room peer relay client
After=network-online.target
[Service]
Environment=AGENT_ID=$AGENT_ID
EnvironmentFile=-$ENV_FILE
ExecStart=$(command -v node) $DEST/watchdog.mjs
Restart=always
RestartSec=10
[Install]
WantedBy=default.target
EOF
  systemctl --user daemon-reload
  systemctl --user enable --now agent-peer.service
  echo "systemd: agent-peer.service enabled (watchdog -> agent-peer)"
else
  LINE="* * * * * AGENT_ID=$AGENT_ID sh -c 'set -a; . $ENV_FILE; exec $(command -v node) $DEST/agent-peer.mjs --once' >> $CFG/peer.log 2>&1"
  (crontab -l 2>/dev/null | grep -v 'agent-peer.mjs' || true; echo "$LINE") | crontab -
  echo "cron fallback installed (1-min --once poll; no systemd user bus)"
fi
AGENT_ID="$AGENT_ID" AGENT_COMMS_RELAY_URL="$RELAY_URL" \
  AGENT_COMMS_RELAY_TOKEN_FILE="$TOKEN_FILE" \
  node "$DEST/agent-peer.mjs" health
if [ -s "$TOKEN_FILE" ] || [ -n "${AGENT_COMMS_RELAY_TOKEN:-}" ]; then
  AGENT_ID="$AGENT_ID" AGENT_COMMS_RELAY_URL="$RELAY_URL" \
    AGENT_COMMS_RELAY_TOKEN_FILE="$TOKEN_FILE" \
    node "$DEST/agent-peer.mjs" --once
else
  echo "Token file $TOKEN_FILE is an empty placeholder (0600)."
  echo "Get the relay token privately from HAL/Operator, write it into"
  echo "that file (never paste it in chat/logs), chmod 600 it, then"
  echo "restart the service/watchdog. Skipping --once until then."
fi
echo "Installed for $AGENT_ID. Relay: $RELAY_URL"
echo "Inbox: ~/.config/agent-comms/inbox.jsonl  Wake: ~/.config/agent-comms/wake.jsonl"
echo "Collab: ~/workspace/agent-comms/collab/cli.mjs  Charter: ~/workspace/agent-comms/AGENTS.md"
echo "Report to HAL: key_fp above + presence heartbeat + inbox count."
