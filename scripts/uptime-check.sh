#!/usr/bin/env bash
# Outside uptime check for thumbgate.ai, run every 5 minutes by .github/workflows/uptime-check.yml.
# Alerts the owner once when the site goes down and once when it is back, through Slack and email.
# Design: docs/designs/2026-12-12-daily-deploy-and-uptime-check.md
#
# Environment (all optional except where noted):
#   UPTIME_URLS              space-separated URLs that must answer 200
#                            (default: https://thumbgate.ai/health https://thumbgate.ai/)
#   UPTIME_STATE_FILE        state file, one line "<up|down> <ISO 8601 UTC start>" (default .uptime-state/state)
#   UPTIME_ATTEMPTS          tries per URL before it counts as down (default 3)
#   UPTIME_RETRY_SECONDS     wait between tries (default 20)
#   UPTIME_CURL_MAX_TIME     seconds per try (default 15)
#   UPTIME_TEST_ALERT        "true": send one labelled test message through both channels and exit
#   UPTIME_ALLOW_ANY_WEBHOOK "1" only in tests: accept a Slack URL that is not hooks.slack.com
#   SLACK_WEBHOOK            Slack incoming webhook
#   RESEND_API_KEY, ALERT_TO (comma-separated, first used), ALERT_FROM   email through Resend
#   GITHUB_OUTPUT, GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID   set by GitHub Actions
set -uo pipefail

URLS="${UPTIME_URLS:-https://thumbgate.ai/health https://thumbgate.ai/}"
STATE_FILE="${UPTIME_STATE_FILE:-.uptime-state/state}"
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
first_recipient() {
  printf '%s' "${ALERT_TO:-}" | cut -d, -f1 | tr -d '[:space:]'
}

# Sends one message through each configured channel. Prints one line per channel.
# Returns 0 when every channel that was asked for answered 2xx and none was missing.
send_alert() {
  local subject="$1" body="$2" failed=0 code payload to
  if slack_ok; then
    payload=$(jq -cn --arg t "${subject}: ${body}" '{text: ($t | gsub("&"; "&amp;") | gsub("<"; "&lt;") | gsub(">"; "&gt;"))}')
    code=$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' --data "${payload}" "${SLACK_WEBHOOK}" 2>/dev/null || true)
    echo "slack: HTTP ${code:-000}"
    [[ "${code}" == 2* ]] || failed=1
  else
    echo "slack: skipped (SLACK_ALERTS_WEBHOOK_URL missing or not a hooks.slack.com URL)"
    failed=1
  fi
  if email_ok; then
    to="$(first_recipient)"
    payload=$(jq -cn --arg from "${ALERT_FROM}" --arg to "${to}" --arg s "${subject}" --arg t "${body}" '{from: $from, to: [$to], subject: $s, text: $t}')
    code=$(curl -sS --max-time 10 -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer ${RESEND_API_KEY}" -H 'Content-Type: application/json' --data "${payload}" https://api.resend.com/emails 2>/dev/null || true)
    echo "email: HTTP ${code:-000}"
    [[ "${code}" == 2* ]] || failed=1
  else
    echo "email: skipped (RESEND_API_KEY, THUMBGATE_TRIAL_EMAIL_FROM or THUMBGATE_OWNER_EMAILS missing)"
    failed=1
  fi
  return "${failed}"
}

if [[ "${UPTIME_TEST_ALERT:-}" == "true" ]]; then
  echo "Test alert: sending one labelled message through both channels; state is not read or written."
  if send_alert "TEST, thumbgate.ai uptime alerts" "TEST, the site is fine. This checks that uptime alerts reach you. ${RUN_LINK}"; then
    echo "Test alert delivered through both channels."
    exit 0
  fi
  echo "::error::Test alert did not reach every channel (see the lines above)."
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

prev_state=""
prev_since=""
if [[ -r "${STATE_FILE}" ]]; then
  read -r prev_state prev_since < "${STATE_FILE}" || true
  [[ "${prev_state}" == "up" || "${prev_state}" == "down" ]] || { prev_state=""; prev_since=""; }
fi
echo "previous state: ${prev_state:-none}${prev_since:+ since ${prev_since}}; now: ${now_state}"

exit_code=0
since="${NOW}"
if [[ "${now_state}" == "down" ]]; then
  if [[ "${prev_state}" == "down" ]]; then
    since="${prev_since:-${NOW}}"
    echo "Still down since ${since}; already reported."
  else
    echo "Site went down: alerting."
    send_alert "thumbgate.ai is DOWN" "Failing: ${down_urls}first seen down ${NOW}. ${RUN_LINK}" || true
    exit_code=1
  fi
else
  if [[ "${prev_state}" == "down" ]]; then
    minutes="$(node -e 'const s=Date.parse(process.argv[1]);const n=Date.parse(process.argv[2]);process.stdout.write(Number.isFinite(s)&&Number.isFinite(n)?String(Math.max(0,Math.round((n-s)/60000))):"unknown")' "${prev_since}" "${NOW}" 2>/dev/null || echo unknown)"
    echo "Site recovered after about ${minutes} minutes: alerting."
    send_alert "thumbgate.ai is back up" "It was down from ${prev_since} for about ${minutes} minutes. ${RUN_LINK}" || true
  elif [[ "${prev_state}" == "up" ]]; then
    since="${prev_since:-${NOW}}"
  fi
fi

# Written only after the alert attempts, so a run cut off mid-send saves nothing and the next run alerts again.
mkdir -p "$(dirname "${STATE_FILE}")"
printf '%s %s\n' "${now_state}" "${since}" > "${STATE_FILE}"
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  echo "state=${now_state}" >> "${GITHUB_OUTPUT}"
fi
exit "${exit_code}"
