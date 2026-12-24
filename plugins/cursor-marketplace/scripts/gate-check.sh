#!/usr/bin/env bash
# Pre-action gate check: runs before EVERY shell command Cursor executes (no keyword matcher in hooks.json, because a
# matcher skipped aws s3 rm, terraform destroy and kubectl delete). Delegates to the published ThumbGate Cursor adapter,
# which turns Cursor's {"command": ...} into a gate-check call and answers {"permission": "allow" | "deny" | "ask"} (ask: Cursor asks the person, #6343).
#
# Time budget (field report, 7 Dec 2026): when ThumbGate does not answer in THUMBGATE_HOOK_BUDGET_SECONDS (default 4),
# or fails, this script does NOT block the command. A small catastrophic-command floor runs in plain bash (rm -rf on
# home or root, force-push, reset --hard, clean -fdx, a SQL drop, find / -delete): those still deny, and everything
# else is allowed with a one-line note. THUMBGATE_HOOK_FAIL_CLOSED=1 restores deny-on-no-answer.
# THUMBGATE_CLI overrides the command for tests.

set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=tg-run.sh
. "$HERE/tg-run.sh"

INPUT=$(cat)

deny() {
  printf '{"permission":"deny","user_message":"%s","agent_message":"%s"}\n' "$1" "$1"
  exit 2
}

# True when the command text names a catastrophic action.
catastrophic() {
  # Quotes and JSON escapes are stripped first, so rm -rf "$HOME" and rm -rf "/" read like their unquoted forms.
  local t
  t=$(printf '%s' "$1" | tr -d "\"'\\\\")
  printf '%s' "$t" | grep -Eiq 'rm[[:space:]]+(-[a-z]*r[a-z]*f|-[a-z]*f[a-z]*r)[^"|;&]*[[:space:]](/|~|\$HOME|/\*|~/|\$HOME/)([[:space:]|;&}]|$)' && return 0
  printf '%s' "$t" | grep -Eiq 'git[[:space:]]+push[^"|;&]*([[:space:]]--force([[:space:]}]|$)|[[:space:]]-f([[:space:]}]|$))' && return 0
  printf '%s' "$t" | grep -Eiq 'git[[:space:]]+reset[[:space:]]+--hard' && return 0
  printf '%s' "$t" | grep -Eiq 'git[[:space:]]+clean[[:space:]]+-[a-z]*f[a-z]*x|git[[:space:]]+clean[[:space:]]+-[a-z]*x[a-z]*f' && return 0
  printf '%s' "$t" | grep -Eiq 'dro[p][[:space:]]+(table|database|schema)' && return 0
  printf '%s' "$t" | grep -Eiq 'find[[:space:]]+/[[:space:]][^"|;&]*-delete' && return 0
  return 1
}

if tg_run cursor-gate && printf '%s' "$TG_RESULT" | grep -Eq '"permission":[[:space:]]*"(allow|deny|ask)"'; then
  echo "$TG_RESULT"
  if printf '%s' "$TG_RESULT" | grep -q '"permission":[[:space:]]*"deny"'; then exit 2; fi
  exit 0
fi

# No answer in time (or a failure). One line on why; the floor decides.
if [ "${THUMBGATE_HOOK_FAIL_CLOSED:-}" = "1" ]; then
  deny "ThumbGate could not check this command in time, so it was blocked (THUMBGATE_HOOK_FAIL_CLOSED=1). Ask again in a few seconds; the first check after an install can be slow."
fi
if catastrophic "$INPUT"; then
  deny "ThumbGate could not run its full check in time, and this command looks catastrophic, so it was blocked. Ask again in a few seconds for the full check."
fi
echo '{"permission":"allow","agent_message":"ThumbGate did not answer within its time budget; the catastrophic-command floor passed, so this command was allowed. Check that thumbgate is installed and on PATH, then restart your editor."}'
exit 0
