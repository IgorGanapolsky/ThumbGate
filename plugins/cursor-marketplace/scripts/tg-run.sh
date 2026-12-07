#!/usr/bin/env bash
# Shared runner for the ThumbGate Cursor plugin hooks. Sourced, never executed.
#
#   tg_run <subcommand>   feeds $INPUT to `thumbgate <subcommand>`; sets TG_RESULT and TG_STATUS.
#                         Returns 1 when ThumbGate did not answer inside the time budget, failed, or printed nothing.
#
# Field report, 7 Dec 2026 (Cursor rated ThumbGate 30/100): the hooks ran `npx --yes --package thumbgate@latest` on
# every call, which asks the npm registry for `latest` each time, and a slow or offline npx then hit Cursor's own
# timeout and blocked work the person had already asked for. Now:
#   1. an installed runtime is used first (the stable shim, then a `thumbgate` on PATH); npx is the last resort and
#      runs with --prefer-offline, so a warm cache never asks the registry;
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

tg_cmd() {
  if [ -n "${THUMBGATE_CLI:-}" ]; then
    # shellcheck disable=SC2086
    ${THUMBGATE_CLI} "$1"
  elif [ -x "${HOME:-}/.thumbgate/bin/thumbgate-hook" ]; then
    "${HOME}/.thumbgate/bin/thumbgate-hook" "$1"
  elif command -v thumbgate >/dev/null 2>&1; then
    thumbgate "$1"
  else
    npx --yes --prefer-offline --no-update-notifier --package thumbgate@latest thumbgate "$1"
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
