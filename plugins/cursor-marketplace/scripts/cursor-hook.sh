#!/usr/bin/env bash
# One wrapper for the Cursor hooks that need ThumbGate's own JSON answer:
#   cursor-hook.sh mcp-gate   beforeMCPExecution: holds after a thumbs-down, chat send rules; deny = exit 2
#   cursor-hook.sh record     afterShellExecution / afterMCPExecution / afterAgentResponse: record the turn
#   cursor-hook.sh stop       stop: an unchecked status claim gets one follow-up message sending the agent to check
# Same time budget as gate-check.sh (THUMBGATE_HOOK_BUDGET_SECONDS, default 4): no answer means allow. The MCP gate's
# hard denies (secrets, self-protect) come from ThumbGate itself and still deny when it answers.
# THUMBGATE_CLI overrides the command for tests.

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=tg-run.sh
. "$HERE/tg-run.sh"

SUB="${1:-}"
case "$SUB" in
  mcp-gate) CMD="cursor-mcp-gate" ;;
  record) CMD="cursor-record" ;;
  stop) CMD="cursor-stop" ;;
  *) echo '{}'; exit 0 ;;
esac

INPUT=$(cat)

if ! tg_run "$CMD"; then
  if [ "$CMD" = "cursor-mcp-gate" ]; then echo '{"permission":"allow"}'; else echo '{}'; fi
  exit 0
fi
echo "$TG_RESULT"
if [ "$CMD" = "cursor-mcp-gate" ] && { [ "${TG_STATUS:-0}" -eq 2 ] || echo "$TG_RESULT" | grep -Eq '"permission":[[:space:]]*"deny"'; }; then
  exit 2
fi
exit 0
