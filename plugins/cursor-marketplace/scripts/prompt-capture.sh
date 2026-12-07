#!/usr/bin/env bash
# Runs on every prompt Cursor submits. A typed thumbs-down or thumbs-up becomes feedback, and two thumbs-downs from a
# person on one command become a gate (the same path Claude Code uses). Always lets the prompt through, and never
# waits longer than THUMBGATE_HOOK_BUDGET_SECONDS (default 4).
# THUMBGATE_CLI overrides the command for tests.

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=tg-run.sh
. "$HERE/tg-run.sh"

INPUT=$(cat)
if tg_run cursor-prompt; then echo "$TG_RESULT"; fi
exit 0
