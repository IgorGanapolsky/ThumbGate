#!/usr/bin/env bash
# Shared runner for the ThumbGate Cursor plugin hooks. Sourced, never executed.
#
#   tg_run <subcommand>   feeds $INPUT to `thumbgate <subcommand>`; sets TG_RESULT and TG_STATUS.
#                         Returns 1 when ThumbGate did not answer inside the time budget, failed, or printed nothing.
#
# Field report, 7 Dec 2026 (Cursor rated ThumbGate 30/100): the hooks ran `npx --yes --package thumbgate@latest` on
# every call, which asks the npm registry for `latest` each time, and a slow or offline npx then hit Cursor's own
# timeout and blocked work the person had already asked for. Now:
#   1. the plugin's own checkout is used first when it is on disk (see tg_plugin_cli), then an installed runtime (the
#      stable shim, then a `thumbgate` on PATH); if none is available, the hook fails without downloading anything.
#   2. the whole call gets THUMBGATE_HOOK_BUDGET_SECONDS (default 4, max 8), well inside Cursor's 10 s limit;
#   3. the caller decides what a missing answer means (gate-check.sh keeps a catastrophic-command floor).
# THUMBGATE_CLI overrides the command for tests.

tg_budget_tenths() {
  local s="${THUMBGATE_HOOK_BUDGET_SECONDS:-4}"
  case "$s" in ''|*[!0-9]*) s=4 ;; esac
  [ "$s" -lt 1 ] && s=1
  [ "$s" -gt 8 ] && s=8
  echo $((s * 10))
}

# The ThumbGate checkout this plugin was installed from, when it is on disk (12 Dec 2026: a fresh Grok Build install
# waited about 14 s for npm to download ThumbGate, which also only serves the frozen 1.93.0). A Grok or Cursor install
# of 'IgorGanapolsky/ThumbGate#plugins/cursor-marketplace' keeps the plugin two folders below the repository root, so
# bin/cli.js there is this plugin's own release and runs without npm or node_modules, like the Claude Code plugin.
tg_plugin_cli() {
  local here plugin_dir root expected
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)" || return 1
  for plugin_dir in "${GROK_PLUGIN_ROOT:-}" "${CURSOR_PLUGIN_ROOT:-}" "$here/.."; do
    [ -n "$plugin_dir" ] || continue
    plugin_dir="$(cd "$plugin_dir" 2>/dev/null && pwd -P)" || continue
    root="$(cd "$plugin_dir/../.." 2>/dev/null && pwd -P)" || continue
    expected="$(cd "$root/plugins/cursor-marketplace" 2>/dev/null && pwd -P)" || continue
    # Only the ThumbGate checkout that contains this plugin directory. A cli.js
    # two levels above a standalone plugin folder is not this plugin's runtime.
    [ "$plugin_dir" = "$expected" ] || continue
    if [ -f "$root/bin/cli.js" ] && grep -q '"name": *"thumbgate"' "$root/package.json" 2>/dev/null; then
      printf '%s' "$root/bin/cli.js"
      return 0
    fi
  done
  return 1
}

tg_cmd() {
  local plugin_cli
  if [ -n "${THUMBGATE_CLI:-}" ]; then
    # shellcheck disable=SC2086
    ${THUMBGATE_CLI} "$1"
  elif command -v node >/dev/null 2>&1 && plugin_cli="$(tg_plugin_cli)"; then
    node "$plugin_cli" "$1"
  elif [ -x "${HOME:-}/.thumbgate/bin/thumbgate-hook" ]; then
    "${HOME}/.thumbgate/bin/thumbgate-hook" "$1"
  elif command -v thumbgate >/dev/null 2>&1; then
    thumbgate "$1"
  else
    echo "ThumbGate runtime not found; reinstall the full ThumbGate plugin." >&2
    return 127
  fi
}

# Kill a process and every descendant (pkill -P only reaches direct children, so npx -> node would survive).
tg_kill_tree() {
  local child
  for child in $(pgrep -P "$1" 2>/dev/null); do tg_kill_tree "$child"; done
  kill "$1" 2>/dev/null
}

tg_run() {
  local out pid ticks=0 max status
  TG_RESULT=""
  TG_STATUS=1
  max=$(tg_budget_tenths)
  out=$(mktemp "${TMPDIR:-/tmp}/tg-hook.XXXXXX") || return 1
  ( printf '%s' "${INPUT:-}" | tg_cmd "$1" >"$out" 2>/dev/null ) &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$ticks" -ge "$max" ]; then
      tg_kill_tree "$pid"
      rm -f "$out"
      return 1
    fi
    sleep 0.1
    ticks=$((ticks + 1))
  done
  wait "$pid"
  status=$?
  TG_RESULT=$(cat "$out")
  rm -f "$out"
  TG_STATUS=$status
  [ -n "$TG_RESULT" ]
}
