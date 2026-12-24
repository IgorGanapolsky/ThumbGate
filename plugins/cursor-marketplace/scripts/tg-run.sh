#!/usr/bin/env bash
# Shared runner for the ThumbGate Cursor plugin hooks. Sourced, never executed.
#
#   tg_run <subcommand>   feeds $INPUT to `thumbgate <subcommand>`; sets TG_RESULT and TG_STATUS.
#                         Returns 1 when ThumbGate did not answer inside the time budget, failed, or printed nothing.
#
# Resolve the plugin copy first, then the installed local executable.
# Startup must work offline. The caller still applies its own failure policy.
# THUMBGATE_CLI overrides the command for tests.

tg_budget_tenths() {
  local s="${THUMBGATE_HOOK_BUDGET_SECONDS:-4}"
  case "$s" in ''|*[!0-9]*) s=4 ;; esac
  [ "$s" -lt 1 ] && s=1
  [ "$s" -gt 8 ] && s=8
  echo $((s * 10))
}

# A Cursor/Grok checkout places this plugin two folders below the project root.
tg_plugin_cli() {
  local here root
  here="$(cd "$(dirname "${BASH_SOURCE[0]}")" 2>/dev/null && pwd)" || return 1
  for root in "${GROK_PLUGIN_ROOT:-}" "${CURSOR_PLUGIN_ROOT:-}" "$here/.."; do
    [ -n "$root" ] || continue
    root="$(cd "$root/../.." 2>/dev/null && pwd)" || continue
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
    if [ -x "$THUMBGATE_CLI" ]; then
      "$THUMBGATE_CLI" "$1"
    else
      # Existing tests also pass "node path/to/cli.js" as the override.
      local -a cmd
      read -r -a cmd <<< "$THUMBGATE_CLI"
      "${cmd[@]}" "$1"
    fi
  elif command -v node >/dev/null 2>&1 && plugin_cli="$(tg_plugin_cli)"; then
    node "$plugin_cli" "$1"
  elif [ -n "${HOME:-}" ] && [ -x "$HOME/.local/bin/thumbgate" ]; then
    "$HOME/.local/bin/thumbgate" "$1"
  elif command -v thumbgate >/dev/null 2>&1; then
    thumbgate "$1"
  else
    printf '%s\n' 'ThumbGate is missing. Install the local runtime from https://thumbgate.ai/install and restart your editor.' >&2
    return 127
  fi
}

# Kill a process and every descendant, including nested launchers.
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
