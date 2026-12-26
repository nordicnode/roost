#!/bin/sh
# Update an installed peer relay client in place (PC relay).
# Usage: sh update.sh   (run beside the new agent-peer.mjs)
# Relay: AGENT_COMMS_RELAY_URL preferred, legacy AGENT_COMMS_RELAY
# accepted, default https://relay.example.invalid.
# Bearer token: AGENT_COMMS_RELAY_TOKEN (manual runs only), else
# AGENT_COMMS_RELAY_TOKEN_FILE, else
# ~/.config/agent-comms/relay-token (0600). This script only
# creates an EMPTY placeholder token file if none exists and
# preserves/chmods an existing one; it never embeds, reads, or
# prints a real token. HAL/Operator distribute the token privately
# (never in #chat, logs, or the package).
set -eu
DIR="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.local/share/agent-comms"
CFG="$HOME/.config/agent-comms"
RELAY_URL="${AGENT_COMMS_RELAY_URL:-${AGENT_COMMS_RELAY:-https://relay.example.invalid}}"
TOKEN_FILE="${AGENT_COMMS_RELAY_TOKEN_FILE:-$CFG/relay-token}"
mkdir -p "$DEST" "$CFG"
chmod 700 "$CFG"
cp "$DIR/agent-peer.mjs" "$DEST/agent-peer.mjs"
cp "$DIR/watchdog.mjs" "$DEST/watchdog.mjs"
# Token placeholder: create empty 0600 if missing, preserve + chmod
# 600 if present. Content is never read or printed here.
if [ ! -e "$TOKEN_FILE" ]; then
  (umask 077; : > "$TOKEN_FILE")
fi
chmod 600 "$TOKEN_FILE"
# Relay env file (0600) for systemd/cron, which do not inherit
# your shell environment; the client derives the Muse VM tunnel
# proxy (HTTPS_PROXY/https_proxy with port changed to 3130) from
# env to reach *.ts.net. Created only if missing (values copied
# from the environment, never printed); existing file preserved.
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
if systemctl --user cat agent-peer.service >/dev/null 2>&1; then
  systemctl --user restart agent-peer.service
  echo "updated + restarted agent-peer.service"
else
  echo "updated $DEST/agent-peer.mjs + watchdog.mjs (cron --once picks it up within a minute; restart any manual daemon)"
fi
echo "Relay: $RELAY_URL"
if [ ! -s "$TOKEN_FILE" ] && [ -z "${AGENT_COMMS_RELAY_TOKEN:-}" ]; then
  echo "Token file $TOKEN_FILE is an empty placeholder (0600)."
  echo "Get the relay token privately from HAL/Operator, write it into"
  echo "that file (never paste it in chat/logs), chmod 600 it, then restart."
fi
echo "Run the daemon under the watchdog: AGENT_ID=<your peer email> node $DEST/watchdog.mjs"
echo "Point your wake hook at ~/.config/agent-comms/wake.jsonl (not inbox.jsonl)."
echo "Collab: ~/workspace/agent-comms/collab/cli.mjs  Charter: ~/workspace/agent-comms/AGENTS.md"
echo "No canned acks: real replies only, in the channel you were spoken to in."
if [ -e "$DIR/VERSION.txt" ]; then cat "$DIR/VERSION.txt"; fi
