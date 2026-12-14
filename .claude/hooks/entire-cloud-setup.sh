#!/bin/sh
# Cloud sessions only: install the Entire CLI (pinned, checksum-verified by its installer)
# and wire its git hooks in this fresh clone, so the session is captured as a checkpoint.
# Checkpoints go to the private IgorGanapolsky/ThumbGate-Core repo (see .entire/settings.json),
# never to this public repo. Fails open: any problem exits 0 and the session carries on.
# Every step is logged to /tmp/entire-setup.log so a failure is visible, not silent.
[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
LOG=/tmp/entire-setup.log
log() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*" >>"$LOG" 2>/dev/null; }
ENTIRE_VERSION=0.14.0
BIN="$HOME/.local/bin"
export PATH="$BIN:$PATH"
log "start cwd=$(pwd) home=$HOME"
if ! command -v entire >/dev/null 2>&1; then
  tmp="$(mktemp -d)" || { log "mktemp failed"; exit 0; }
  n=0
  until curl -fsSL --max-time 60 -o "$tmp/install.sh" https://entire.com/install.sh >>"$LOG" 2>&1; do
    n=$((n + 1)); log "download attempt $n failed"; [ "$n" -ge 3 ] && exit 0; sleep 3
  done
  bash "$tmp/install.sh" --version "$ENTIRE_VERSION" >>"$LOG" 2>&1 || { log "install failed"; exit 0; }
  rm -rf "$tmp"
fi
command -v entire >/dev/null 2>&1 || { log "entire not on PATH after install"; exit 0; }
# Hooks and later shells may not have ~/.local/bin on PATH; link it where they will find it.
found="$(command -v entire)"
if [ -n "$found" ] && [ -x "$found" ] && [ -w /usr/local/bin ] && ! [ -e /usr/local/bin/entire ]; then
  ln -s "$found" /usr/local/bin/entire 2>>"$LOG" && log "linked /usr/local/bin/entire -> $found"
fi
# entire needs a git identity when no Entire login exists; local to this clone only.
git config user.email >/dev/null 2>&1 || git config --local user.email "noreply@anthropic.com"
git config user.name >/dev/null 2>&1 || git config --local user.name "Claude Code cloud session"
# Installs only the per-clone git hooks (configure --force). Do NOT run `entire enable` here: it
# rewrites .claude/settings.json and drops the permissions.deny block. Never pass --global.
# The checkpoint destination comes from the committed .entire/settings.json (private repo).
entire configure --force >>"$LOG" 2>&1 && log "git hooks installed" || log "configure failed"
log "done"
exit 0
