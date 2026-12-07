#!/usr/bin/env bash
# After swarm-claim.py runs, record exit 3 so the next edit, commit, or push is denied.
# Called by hooks/hooks.json afterShellExecution. Time-boxed like the other hooks (THUMBGATE_HOOK_BUDGET_SECONDS).

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=tg-run.sh
. "$HERE/tg-run.sh"

INPUT=$(cat)
tg_run observe-tool-result || exit 0
echo "$TG_RESULT"
if echo "$TG_RESULT" | grep -Eq '"continue":[[:space:]]*false|"permissionDecision":[[:space:]]*"deny"'; then
  exit 2
fi
exit 0
