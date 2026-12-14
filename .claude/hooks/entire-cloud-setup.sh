#!/bin/sh
# Cloud sessions only: install the Entire CLI (pinned, checksum-verified by its installer)
# and wire its git hooks in this fresh clone, so the session is captured as a checkpoint.
# Checkpoints go to the private IgorGanapolsky/ThumbGate-Core repo (see .entire/settings.json),
# never to this public repo. Fails open: any problem exits 0 and the session carries on.
[ "${CLAUDE_CODE_REMOTE:-}" = "true" ] || exit 0
ENTIRE_VERSION=0.14.0
BIN="$HOME/.local/bin"
export PATH="$BIN:$PATH"
if ! command -v entire >/dev/null 2>&1; then
  tmp="$(mktemp -d)" || exit 0
  curl -fsSL --max-time 60 -o "$tmp/install.sh" https://entire.com/install.sh >/dev/null 2>&1 || exit 0
  bash "$tmp/install.sh" --version "$ENTIRE_VERSION" >/dev/null 2>&1 || exit 0
  rm -rf "$tmp"
fi
command -v entire >/dev/null 2>&1 || exit 0
# entire enable needs a git identity when no Entire login exists; local to this clone only.
git config user.email >/dev/null 2>&1 || git config --local user.email "noreply@anthropic.com"
git config user.name >/dev/null 2>&1 || git config --local user.name "Claude Code cloud session"
# Installs only the per-clone git hooks (configure --force). Do NOT run `entire enable` here: it
# rewrites .claude/settings.json and drops the permissions.deny block. Never pass --global.
# The checkpoint destination comes from the committed .entire/settings.json (private repo).
entire configure --force >/dev/null 2>&1 || true
exit 0
