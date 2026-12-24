#!/usr/bin/env bash
# Outside uptime check for thumbgate.ai, run every 5 minutes by .github/workflows/uptime-check.yml.
# Alerts the owner once when the site goes down and once when it is back, through Slack and email.
# Design: docs/designs/2026-12-12-daily-deploy-and-uptime-check.md
#
# Environment (all optional except where noted):
#   UPTIME_URLS              space-separated URLs that must answer 200
#                            (default: https://thumbgate.ai/health https://thumbgate.ai/)
#   UPTIME_SIGNIN_URL        the site's Google sign-in start URL (format=json); unset skips that check
#   UPTIME_GOOGLE_TOKEN_URL  Google's token endpoint (a local server in tests)
#   UPTIME_STATE_FILE        state file, one line "<up|down|closing> <ISO 8601 UTC start> [when an unsent alert's
#                            event was first seen]" (default .uptime-state/state)
#   UPTIME_ATTEMPTS          tries per URL before it counts as down (default 3)
#   UPTIME_RETRY_SECONDS     wait between tries (default 20)
#   UPTIME_CURL_MAX_TIME     seconds per try (default 15)
#   UPTIME_TEST_ALERT        "true": send one labelled test message through both channels and exit
#   UPTIME_ALLOW_ANY_WEBHOOK "1" only in tests: accept a Slack URL that is not hooks.slack.com
#   SLACK_WEBHOOK            Slack incoming webhook
#   RESEND_API_KEY, ALERT_TO (comma-separated, first used), ALERT_FROM   email through Resend
#   GH_TOKEN                 token with issues:write: also opens a GitHub issue on down and closes it on
#                            recovery (GitHub emails the repository owner about new issues); needs no extra secret
#   GITHUB_API_URL           API base (default https://api.github.com; a local server in tests)
#   GITHUB_OUTPUT, GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID   set by GitHub Actions
set -uo pipefail

URLS="${UPTIME_URLS:-https://thumbgate.ai/health https://thumbgate.ai/}"
STATE_FILE="${UPTIME_STATE_FILE:-.uptime-state/state}"
SIGNIN_URL="${UPTIME_SIGNIN_URL:-}"
GOOGLE_TOKEN_URL="${UPTIME_GOOGLE_TOKEN_URL:-https://oauth2.googleapis.com/token}"
ATTEMPTS="${UPTIME_ATTEMPTS:-3}"
RETRY_SECONDS="${UPTIME_RETRY_SECONDS:-20}"
CURL_MAX_TIME="${UPTIME_CURL_MAX_TIME:-15}"
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
RUN_LINK=""
if [[ -n "${GITHUB_SERVER_URL:-}" && -n "${GITHUB_REPOSITORY:-}" && -n "${GITHUB_RUN_ID:-}" ]]; then
  RUN_LINK="${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}"
fi

slack_ok() {
  [[ -n "${SLACK_WEBHOOK:-}" ]] || return 1
  [[ "${SLACK_WEBHOOK}" == https://hooks.slack.com/* ]] && return 0
  [[ "${UPTIME_ALLOW_ANY_WEBHOOK:-}" == "1" ]] && return 0
  return 1
}
email_ok() {
  [[ -n "${RESEND_API_KEY:-}" && -n "${ALERT_FROM:-}" && -n "$(first_recipient)" ]]
}
ISSUE_TITLE="thumbgate.ai is down (uptime check)"
API="${GITHUB_API_URL:-https://api.github.com}"
issue_ok() {
  [[ -n "${GH_TOKEN:-}" && -n "${GITHUB_REPOSITORY:-}" ]]
}
gh_api() { # method path [json]; prints the HTTP status, body in $work_dir/gh-api.json
  local args=(-sS --max-time 10 -o "${work_dir:-/tmp}/gh-api.json" -w '%{http_code}' -X "$1"
    -H "Authorization: Bearer ${GH_TOKEN}" -H 'Accept: application/vnd.github+json')
  [[ -n "${3:-}" ]] && args+=(-H 'Content-Type: application/json' --data "$3")
  curl "${args[@]}" "${API}/repos/${GITHUB_REPOSITORY}$2" 2>/dev/null || true
}
# Opens (down), comments and closes (recovered), or opens and closes (test) the uptime issue.
issue_alert() {
  local kind="$1" body="$2" code number
  if [[ "${kind}" == "recovered" ]]; then
    code=$(gh_api GET "/issues?state=open&per_page=100")
    number=$(jq -r --arg t "${ISSUE_TITLE}" '[.[] | select(.title == $t and (.pull_request | not)) | .number][0] // empty' "${work_dir:-/tmp}/gh-api.json" 2>/dev/null)
    if [[ "${code}" != 2* ]]; then echo "issue: could not list open issues (HTTP ${code:-000})"; ISSUE_CLOSE_FAILED=1; return 1; fi
    if [[ -z "${number}" ]]; then echo "issue: no open uptime issue to close"; return 1; fi
    code=$(gh_api POST "/issues/${number}/comments" "$(jq -cn --arg b "${body}" '{body: $b}')")
    local closed
    closed=$(gh_api PATCH "/issues/${number}" '{"state":"closed","state_reason":"completed"}')
    echo "issue: commented on #${number} (HTTP ${code:-000}), closed it (HTTP ${closed:-000})"
    # A failed close keeps the state "down" (see below), so the next run retries it instead of leaving
    # the outage issue open and opening a second one at the next outage.
    [[ "${closed}" == 2* ]] || ISSUE_CLOSE_FAILED=1
    [[ "${closed}" == 2* ]]
    return
  fi
  local title="${ISSUE_TITLE}"
  [[ "${kind}" == "test" ]] && title="TEST: uptime alert check (the site is fine)"
  code=$(gh_api POST "/issues" "$(jq -cn --arg t "${title}" --arg b "${body}" '{title: $t, body: $b}')")
  number=$(jq -r '.number // empty' "${work_dir:-/tmp}/gh-api.json" 2>/dev/null)
  echo "issue: opened #${number:-?} (HTTP ${code:-000})"
  if [[ "${kind}" == "test" && -n "${number}" ]]; then
    gh_api PATCH "/issues/${number}" '{"state":"closed","state_reason":"completed"}' >/dev/null
  fi
  [[ "${code}" == 2* ]]
}
first_recipient() {
  printf '%s' "${ALERT_TO:-}" | cut -d, -f1 | tr -d '[:space:]'
}

# Sends one message through each configured channel. Prints one line per channel.
# Returns 0 when at least one channel answered 2xx.
send_alert() {
  local kind="$1" subject="$2" body="$3" delivered=0 code payload to
  if slack_ok; then
    payload=$(jq -cn --arg t "${subject}: ${body}" '{text: ($t | gsub("&"; "&amp;") | gsub("<"; "&lt;") | gsub(">"; "&gt;"))}')
    code=$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' --data "${payload}" "${SLACK_WEBHOOK}" 2>/dev/null || true)
    echo "slack: HTTP ${code:-000}"
    [[ "${code}" == 2* ]] && delivered=1
  else
    echo "::warning::slack: skipped (SLACK_ALERTS_WEBHOOK_URL missing or not a hooks.slack.com URL)"
  fi
  if email_ok; then
    to="$(first_recipient)"
    payload=$(jq -cn --arg from "${ALERT_FROM}" --arg to "${to}" --arg s "${subject}" --arg t "${body}" '{from: $from, to: [$to], subject: $s, text: $t}')
    code=$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer ${RESEND_API_KEY}" -H 'Content-Type: application/json' --data "${payload}" https://api.resend.com/emails 2>/dev/null || true)
    echo "email: HTTP ${code:-000}"
    [[ "${code}" == 2* ]] && delivered=1
  else
    echo "::warning::email: skipped (RESEND_API_KEY, THUMBGATE_TRIAL_EMAIL_FROM or THUMBGATE_OWNER_EMAILS missing)"
  fi
  if issue_ok; then
    issue_alert "${kind}" "${subject}: ${body}" && delivered=1
  else
    echo "::warning::issue: skipped (no GH_TOKEN)"
  fi
  [[ "${delivered}" == 1 ]]
}

if [[ "${UPTIME_TEST_ALERT:-}" == "true" ]]; then
  echo "Test alert: sending one labelled message through every configured channel; state is not read or written."
  work_dir="$(mktemp -d)"
  if send_alert test "TEST, thumbgate.ai uptime alerts" "TEST, the site is fine. This checks that uptime alerts reach you. ${RUN_LINK}"; then
    echo "Test alert delivered (see each channel above)."
    exit 0
  fi
  echo "::error::Test alert reached no channel (see the lines above)."
  exit 1
fi

# Probe one URL until its first 200, up to ATTEMPTS tries. Writes the last HTTP status to $2.
probe_url() {
  local url="$1" out="$2" code="000" attempt
  for ((attempt = 1; attempt <= ATTEMPTS; attempt++)); do
    code=$(curl -sS -L --max-time "${CURL_MAX_TIME}" -o /dev/null -w '%{http_code}' "${url}" 2>/dev/null || true)
    code="${code:-000}"
    [[ "${code}" == "200" ]] && break
    (( attempt < ATTEMPTS )) && sleep "${RETRY_SECONDS}"
  done
  printf '%s' "${code}" > "${out}"
}

work="$(mktemp -d)"
work_dir="${work}"
trap 'rm -rf "${work}"' EXIT
i=0
for url in ${URLS}; do
  probe_url "${url}" "${work}/${i}" &
  i=$((i + 1))
done
wait

down_urls=""
i=0
for url in ${URLS}; do
  code="$(cat "${work}/${i}" 2>/dev/null || echo 000)"
  echo "${url} -> HTTP ${code}"
  [[ "${code}" == "200" ]] || down_urls="${down_urls}${url} (HTTP ${code}); "
  i=$((i + 1))
done
now_state=up
[[ -n "${down_urls}" ]] && now_state=down

# One alert when a check turns down and one when it is back, with its own state file and outage issue.
# Sets TRACK_STATE to the saved state; returns 1 on the run that first sees it down.
track() { # label state_file now_state down_subject down_detail up_subject
  local label="$1" state_file="$2" state="$3" down_subject="$4" down_detail="$5" up_subject="$6"
  # unsent: when a change no channel has taken yet was first seen (the outage for "up", the recovery for "down").
  local prev_state="" prev_since="" prev_unsent="" since="${NOW}" rc=0 minutes saved="" unsent="" ended
  if [[ -r "${state_file}" ]]; then
    read -r prev_state prev_since prev_unsent < "${state_file}" || true
    # "closing": it is back and the recovery alert went out, but the outage issue has not closed yet.
    [[ "${prev_state}" == "up" || "${prev_state}" == "down" || "${prev_state}" == "closing" ]] || { prev_state=""; prev_since=""; prev_unsent=""; }
  fi
  echo "${label} previous state: ${prev_state:-none}${prev_since:+ since ${prev_since}}; now: ${state}"

  if [[ "${state}" == "down" ]]; then
    if [[ "${prev_state}" == "down" || "${prev_state}" == "closing" ]]; then
      # The outage issue is still open, so dropping again while closing is the same outage.
      since="${prev_since:-${NOW}}"
      echo "Still down since ${since}; already reported."
    else
      echo "${label} went down: alerting."
      since="${prev_unsent:-${NOW}}"
      if ! send_alert down "${down_subject}" "${down_detail}first seen down ${since}. ${RUN_LINK}"; then
        echo "::warning::No channel took the alert; the next run sends it again."
        saved="${prev_state:-up}"
        unsent="${since}"
      fi
      rc=1
    fi
  elif [[ "${prev_state}" == "down" ]]; then
    ended="${prev_unsent:-${NOW}}"
    minutes="$(node -e 'const s=Date.parse(process.argv[1]);const n=Date.parse(process.argv[2]);process.stdout.write(Number.isFinite(s)&&Number.isFinite(n)?String(Math.max(0,Math.round((n-s)/60000))):"unknown")' "${prev_since}" "${ended}" 2>/dev/null || echo unknown)"
    echo "${label} recovered after about ${minutes} minutes: alerting."
    ISSUE_CLOSE_FAILED=0
    if ! send_alert recovered "${up_subject}" "It was down from ${prev_since} for about ${minutes} minutes. ${RUN_LINK}"; then
      echo "::warning::No channel took the recovery alert; the next run sends it again."
      saved=down
      since="${prev_since:-${NOW}}"
      unsent="${ended}"
    elif [[ "${ISSUE_CLOSE_FAILED}" == 1 ]]; then
      echo "::warning::The outage issue did not close; the next run retries the close without re-sending the alert."
      state=closing
      since="${prev_since:-${NOW}}"
    fi
  elif [[ "${prev_state}" == "closing" ]]; then
    ISSUE_CLOSE_FAILED=0
    if issue_ok; then
      issue_alert recovered "${up_subject} (it was down from ${prev_since}). ${RUN_LINK}" || true
    fi
    if [[ "${ISSUE_CLOSE_FAILED}" == 1 ]]; then
      state=closing
      since="${prev_since:-${NOW}}"
    fi
  elif [[ "${prev_state}" == "up" && -z "${prev_unsent}" ]]; then
    since="${prev_since:-${NOW}}"
  fi

  # Written only after the alert attempts, so a run cut off mid-send saves nothing and the next run alerts again.
  mkdir -p "$(dirname "${state_file}")"
  printf '%s %s%s\n' "${saved:-${state}}" "${since}" "${unsent:+ ${unsent}}" > "${state_file}"
  TRACK_STATE="${state}"
  return "${rc}"
}

# Asks Google about the client id the site sends people to, with a made-up code and no credential:
# nothing is signed in. Sets SIGNIN_STATE to up, down or unknown, and SIGNIN_WHY.
# It cannot tell whether the site holds the right credential for that client.
probe_signin() {
  local body="${work}/signin.json" client error
  SIGNIN_STATE=unknown
  SIGNIN_WHY="no readable answer from the site"
  curl -sS --max-time "${CURL_MAX_TIME}" -o "${body}" "${SIGNIN_URL}" 2>/dev/null || return 0
  if [[ "$(jq -r '.error // empty' "${body}" 2>/dev/null)" == "sso_provider_not_configured" ]]; then
    SIGNIN_STATE=down
    SIGNIN_WHY="the site has no Google sign-in configured"
    return 0
  fi
  client="$(jq -r '.redirectUrl // empty | capture("[?&]client_id=(?<id>[^&]+)").id' "${body}" 2>/dev/null)"
  [[ -n "${client}" ]] || return 0
  SIGNIN_WHY="no readable answer from Google"
  curl -sS --max-time "${CURL_MAX_TIME}" -o "${body}" \
    --data-urlencode "client_id=${client}" \
    --data 'code=uptime-probe&grant_type=authorization_code' \
    "${GOOGLE_TOKEN_URL}" 2>/dev/null || return 0
  error="$(jq -r '"\(.error // ""): \(.error_description // "")"' "${body}" 2>/dev/null)"
  case "${error}" in
    deleted_client:*|disabled_client:*|invalid_client:*"not found"*)
      SIGNIN_STATE=down
      SIGNIN_WHY="Google says ${error}" ;;
    # A live web client refuses the request only because no credential was sent.
    invalid_request:*"client_secret is missing"*)
      SIGNIN_STATE=up
      SIGNIN_WHY="Google knows the client" ;;
    *) SIGNIN_WHY="unexpected answer from Google (${error})" ;;
  esac
}

exit_code=0
track Site "${STATE_FILE}" "${now_state}" "thumbgate.ai is DOWN" "Failing: ${down_urls}" "thumbgate.ai is back up" || exit_code=1
site_state="${TRACK_STATE}"

# Sign-in can break while every page still answers 200 (a deleted Google client did exactly that).
# Skipped while the site is down, and an unknown answer changes nothing.
if [[ -n "${SIGNIN_URL}" && "${site_state}" != "down" ]]; then
  probe_signin
  echo "Google sign-in check: ${SIGNIN_STATE} (${SIGNIN_WHY})"
  if [[ "${SIGNIN_STATE}" != "unknown" ]]; then
    ISSUE_TITLE="Google sign-in on thumbgate.ai is broken (uptime check)"
    track "Google sign-in" "${STATE_FILE}-signin" "${SIGNIN_STATE}" "Google sign-in on thumbgate.ai is BROKEN" "${SIGNIN_WHY}; " "Google knows thumbgate.ai's sign-in client again (a full sign-in is not checked)" || exit_code=1
  fi
fi

if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  echo "state=${site_state}" >> "${GITHUB_OUTPUT}"
fi
exit "${exit_code}"
