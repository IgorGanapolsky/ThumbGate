#!/usr/bin/env bash
set -eu

DEPLOYABLE_PATTERN='^(src/|scripts/.*\.(js|mjs|cjs)$|config/|adapters/.*\.(js|mjs|cjs|json|ya?ml|toml)$|public/|\.well-known/|openapi/|\.github/workflows/deploy-railway\.yml$|Dockerfile$|railway\.json$|package\.json$|package-lock\.json$)'

BEFORE_SHA="${BEFORE_SHA:-}"
HEAD_SHA="${HEAD_SHA:-${GITHUB_SHA:-}}"
EVENT_NAME="${EVENT_NAME:-${GITHUB_EVENT_NAME:-}}"
CHANGED_FILES=''
SHOULD_DEPLOY=true
SCOPE_REASON='default_deploy'
DEPLOYED_SHA=''

# Positively determine production's currently-deployed commit SHA, if we can.
# Order: explicit override (tests / pre-fetched) then the live /health buildSha.
# Prints the SHA on success; prints nothing when unknown/unreachable. Always exits 0
# so `set -e` never trips on a transient health blip.
get_deployed_sha() {
  if [[ -n "${DEPLOY_SCOPE_DEPLOYED_SHA:-}" ]]; then
    printf '%s' "$DEPLOY_SCOPE_DEPLOYED_SHA"
    return 0
  fi
  local url="${RAILWAY_HEALTHCHECK_URL:-}"
  if [[ -z "$url" ]]; then
    return 0
  fi
  local body
  body="$(curl -fsS --max-time 10 "$url" 2>/dev/null || true)"
  if [[ -z "$body" ]]; then
    return 0
  fi
  printf '%s' "$body" | node -e 'let s="";process.stdin.on("data",(d)=>{s+=d;}).on("end",()=>{try{process.stdout.write(String(JSON.parse(s).buildSha||""));}catch(_){process.stdout.write("");}});' 2>/dev/null || true
  return 0
}

DISPATCH_URGENT_FLAG=false
DISPATCH_REASON_CLEAN=''

# A manual dispatch deploys only from main, marked urgent, with a reason, and only when production
# is not already serving HEAD. Routine merges ship in the daily 07:17 UTC run (2:17 AM EST / 3:17 AM EDT),
# because every deploy of the volume-backed service drops the site for about 30 seconds.
if [[ "$EVENT_NAME" == "workflow_dispatch" ]]; then
  DEPLOYED_SHA="$(get_deployed_sha || true)"
  [[ "${DISPATCH_URGENT:-}" == "true" ]] && DISPATCH_URGENT_FLAG=true
  # Clean the free-text reason: no line breaks, trimmed, at most 200 characters (character-based in a UTF-8 locale).
  DISPATCH_REASON_CLEAN="${DISPATCH_REASON:-}"
  DISPATCH_REASON_CLEAN="${DISPATCH_REASON_CLEAN//$'\r'/ }"
  DISPATCH_REASON_CLEAN="${DISPATCH_REASON_CLEAN//$'\n'/ }"
  DISPATCH_REASON_CLEAN="$(printf '%s' "$DISPATCH_REASON_CLEAN" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//')"
  DISPATCH_REASON_CLEAN="$(LC_ALL=C.UTF-8 bash -c 'r="$1"; printf "%s" "${r:0:200}"' _ "$DISPATCH_REASON_CLEAN")"
  NEXT_DEPLOY_NOTE='main ships in the daily deploy at 07:17 UTC (2:17 AM EST / 3:17 AM EDT). For an urgent fix: gh workflow run deploy-railway.yml -f urgent=true -f reason="..." (ships all of main).'
  if [[ -n "${DISPATCH_REF:-}" && "${DISPATCH_REF}" != "refs/heads/main" ]]; then
    SHOULD_DEPLOY=false
    SCOPE_REASON='dispatch_not_main'
  elif [[ "$DISPATCH_URGENT_FLAG" != "true" || -z "$DISPATCH_REASON_CLEAN" ]]; then
    SHOULD_DEPLOY=false
    SCOPE_REASON='dispatch_not_urgent'
  elif [[ -n "$DEPLOYED_SHA" && "$DEPLOYED_SHA" == "$HEAD_SHA" ]]; then
    SHOULD_DEPLOY=false
    SCOPE_REASON='dispatch_prod_at_head'
  else
    SHOULD_DEPLOY=true
    SCOPE_REASON='workflow_dispatch'
  fi
  if [[ "$SHOULD_DEPLOY" == "true" ]]; then
    echo "::notice::Urgent deploy of all of main: ${DISPATCH_REASON_CLEAN//%/%25}"
  else
    echo "::notice::Held (${SCOPE_REASON}). ${NEXT_DEPLOY_NOTE//%/%25}"
  fi
elif [[ "$EVENT_NAME" == "schedule" ]]; then
  # The hourly run deploys main HEAD only when production is not already serving it,
  # so a quiet hour adds nothing to Railway's queue. Unknown live SHA -> deploy (fail-safe to ship).
  DEPLOYED_SHA="$(get_deployed_sha || true)"
  if [[ -n "$DEPLOYED_SHA" && "$DEPLOYED_SHA" == "$HEAD_SHA" ]]; then
    SHOULD_DEPLOY=false
    SCOPE_REASON='scheduled_prod_at_head'
  elif [[ -n "${DEPLOY_SCOPE_RECENT_SUBMIT_SHA:-}" && "${DEPLOY_SCOPE_RECENT_SUBMIT_SHA}" == "$HEAD_SHA" ]]; then
    # An earlier hourly run (last 3h) already submitted HEAD and Railway is still holding it.
    # Re-uploading the same commit only replaces it in the queue (seen 2026-11-26 05:22Z).
    SHOULD_DEPLOY=false
    SCOPE_REASON='scheduled_head_already_submitted'
  else
    SHOULD_DEPLOY=true
    SCOPE_REASON='scheduled_catch_up'
  fi
elif [[ "$EVENT_NAME" == "push" && -n "$BEFORE_SHA" && "$BEFORE_SHA" != "0000000000000000000000000000000000000000" ]]; then
  if git cat-file -e "$BEFORE_SHA" 2>/dev/null; then
    CHANGED_FILES="$(git diff --name-only "$BEFORE_SHA" "$HEAD_SHA" | sed '/^$/d')"
    if [[ -n "$CHANGED_FILES" ]] && ! printf '%s\n' "$CHANGED_FILES" | grep -Eq "$DEPLOYABLE_PATTERN"; then
      # No runtime-serving files changed in this push, so normally we skip the deploy.
      # BUT only skip if production is already serving HEAD. If we can positively confirm
      # the live build SHA is behind HEAD, an earlier deploy was skipped or failed and prod
      # has drifted behind main — force a catch-up deploy so main HEAD actually ships.
      # When the deployed SHA is unknown/unreachable we preserve the historical skip
      # (fail-safe: never block a merge on a health blip).
      DEPLOYED_SHA="$(get_deployed_sha || true)"
      if [[ -n "$DEPLOYED_SHA" && "$DEPLOYED_SHA" != "$HEAD_SHA" ]]; then
        SHOULD_DEPLOY=true
        SCOPE_REASON='prod_behind_head'
        echo "::notice::Deploy forced: live build ${DEPLOYED_SHA} is behind main HEAD ${HEAD_SHA}; catching up despite a non-runtime push."
      else
        SHOULD_DEPLOY=false
        SCOPE_REASON='non_runtime_changes'
      fi
    elif [[ -n "$CHANGED_FILES" ]]; then
      SHOULD_DEPLOY=true
      SCOPE_REASON='deployable_changes'
    else
      SHOULD_DEPLOY=true
      SCOPE_REASON='empty_push_range'
    fi
  else
    SHOULD_DEPLOY=true
    SCOPE_REASON='before_sha_unreachable'
    echo "::warning::BEFORE_SHA ($BEFORE_SHA) not reachable in shallow clone - deploying unconditionally"
  fi
fi

echo "before_sha=${BEFORE_SHA:-<none>}"
echo "head_sha=${HEAD_SHA:-<none>}"
echo "event_name=${EVENT_NAME:-<none>}"
echo 'changed_files:'
printf '%s\n' "${CHANGED_FILES:-<none>}"
echo "deployable_pattern=$DEPLOYABLE_PATTERN"
echo "should_deploy=$SHOULD_DEPLOY"
echo "scope_reason=$SCOPE_REASON"
echo "previous_deployed_sha=${DEPLOYED_SHA:-<none>}"
echo "dispatch_urgent=${DISPATCH_URGENT_FLAG}"

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  {
    echo "changed_files<<EOF"
    printf '%s\n' "$CHANGED_FILES"
    echo "EOF"
    echo "should_deploy=$SHOULD_DEPLOY"
    echo "scope_reason=$SCOPE_REASON"
    echo "deployable_pattern=$DEPLOYABLE_PATTERN"
  } >> "$GITHUB_OUTPUT"
fi

if [[ -n "${DEPLOY_SCOPE_OUTPUT_JSON:-}" ]]; then
  node - "$DEPLOY_SCOPE_OUTPUT_JSON" "$BEFORE_SHA" "$HEAD_SHA" "$EVENT_NAME" "$SHOULD_DEPLOY" "$SCOPE_REASON" "$DEPLOYABLE_PATTERN" "$CHANGED_FILES" "$DEPLOYED_SHA" "$DISPATCH_URGENT_FLAG" "$DISPATCH_REASON_CLEAN" <<'NODE'
const fs = require('fs');
const [
  outputPath,
  beforeSha,
  headSha,
  eventName,
  shouldDeploy,
  scopeReason,
  deployablePattern,
  changedFilesRaw,
  previousDeployedSha,
  dispatchUrgent,
  dispatchReason,
] = process.argv.slice(2);

const changedFiles = String(changedFilesRaw || '')
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean);

fs.writeFileSync(outputPath, JSON.stringify({
  beforeSha: beforeSha || null,
  headSha: headSha || null,
  eventName: eventName || null,
  shouldDeploy: shouldDeploy === 'true',
  scopeReason,
  deployablePattern,
  changedFiles,
  // Live /health buildSha read before this run (empty when not read or unknown). The deploy
  // verifier uses it as the start of the batch an hourly deploy ships.
  previousDeployedSha: previousDeployedSha || null,
  // Manual dispatch only: whether it was marked urgent and its cleaned reason (false/null otherwise).
  dispatchUrgent: dispatchUrgent === 'true',
  dispatchReason: dispatchReason || null,
}, null, 2) + '\n');
NODE
fi
