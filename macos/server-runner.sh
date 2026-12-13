#!/bin/zsh
# The real work of "Trail Train Server.app" (LSUIElement — faceless). Runs the
# dev server (in accounts mode, the gate that runs it) with this process as
# its parent. Since macOS 26.6.2 this script
# is NOT the bundle's executable — a compiled shim (server-shim.c) execs it,
# because tccd stopped attributing TCC to script-executable bundles (the
# process is /bin/zsh, a platform binary: silently denied, no prompt, and
# Full Disk Access rows never match). The shim carries the bundle identity;
# this script keeps the TCC-safe-cwd and blocking-child behavior.
# cd / first: the inherited cwd can be an unreadable Documents path, which
# makes every login-shell init (brew shellenv) and npm getcwd explode before
# the real work starts.
#
# Accounts mode (docs/PRD-accounts.md): when the gate's config exists, the
# sign-in gate runs on the port instead of vite, and it starts (and stops)
# the owner's vite and everyone else's itself. The Dock app checks the same
# file to know which health check to use and what to stop on Quit. Started as
# `node <absolute path>` rather than `npm start`: the Dock app finds it by that
# path, and its TERM must reach the gate itself, which stops its backends on
# the way out.
cd /
REPO="/Users/brooks/Documents/git/trail-train"
LOG="$HOME/Library/Logs/TrailTrain.log"
GATE_HOME="$HOME/.trail-train"
: > "$LOG"
{
  echo "trail-train server starting $(date)"
  if [ -f "$GATE_HOME/gate.json" ]; then
    cd "$REPO/gate" || { echo "cannot read $REPO — grant Trail Train Server access in System Settings > Privacy & Security > Files and Folders"; exit 1; }
    [ -d node_modules/jose ] || { echo "$GATE_HOME/gate.json is there but the gate is not installed — run \`npm ci\` in $REPO/gate (or move gate.json aside to run without accounts)"; exit 1; }
    # The Dock app opens and health-checks this address; the gate refuses
    # any host its origins do not name.
    grep -q 'http://localhost:38100' "$GATE_HOME/gate.json" \
      || echo "warning: \"origins\" in $GATE_HOME/gate.json lacks http://localhost:38100 — the Dock app opens and checks that address, and the gate will refuse it"
    echo "accounts mode: starting the gate ($GATE_HOME/gate.json)"
    exec /bin/zsh -lc "TRAIL_GATE_HOME='$GATE_HOME' exec node '$REPO/gate/server.mjs'"
  fi
  cd "$REPO/web" || { echo "cannot read $REPO — grant Trail Train Server access in System Settings > Privacy & Security > Files and Folders"; exit 1; }
  exec /bin/zsh -lc 'exec npm run dev'
} >> "$LOG" 2>&1 < /dev/null
