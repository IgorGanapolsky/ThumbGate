#!/bin/bash
# Daily 07:45 AM ThumbGate Morning Pulse (zero LLM tokens).
set -euo pipefail
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
REPO_DIR="${THUMBGATE_AUTOPILOT_REPO:-$HOME/.local/share/thumbgate-autopilot/repo}"
STATE_DIR="$HOME/.local/state/thumbgate-routines"
LOG_DIR="$HOME/Library/Logs/thumbgate-routines"
LOCK="$STATE_DIR/.steward.lock"
mkdir -p "$STATE_DIR" "$LOG_DIR"
STAMP="$(date '+%Y-%m-%dT%H:%M:%S%z')"
if mkdir "$LOCK" 2>/dev/null; then
  trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT
  [ -d "$REPO_DIR/.git" ] || git clone --depth=200 https://github.com/IgorGanapolsky/ThumbGate.git "$REPO_DIR" >> "$LOG_DIR/morning-pulse.log" 2>&1
  (cd "$REPO_DIR" && node scripts/session-lease.js check >/dev/null 2>&1) && git -C "$REPO_DIR" fetch origin main --quiet && git -C "$REPO_DIR" checkout -q main && git -C "$REPO_DIR" reset --hard origin/main --quiet
fi
MAIN_SHA="$(gh api repos/IgorGanapolsky/ThumbGate/git/ref/heads/main --jq .object.sha 2>/dev/null || git -C "$REPO_DIR" rev-parse HEAD)"
DASH_CODE="$(curl -sS -o /dev/null -w '%{http_code}' -L --max-time 15 https://thumbgate.ai/dashboard || echo '000')"
PREFLIGHT_JSON="$(cd "$REPO_DIR" && node scripts/autonomous-backlog-preflight.js --json --skip-entire)"
SUMMARY="$(printf '%s' "$PREFLIGHT_JSON" | node -e 'const r=JSON.parse(require("fs").readFileSync(0,"utf8")),h=r.prodHealth||{};console.log(JSON.stringify({timestamp:process.argv[3],mainSha:process.argv[1],prodVersion:h.version||null,prodBuildSha:h.buildSha||null,prodShaMatchesMain:Boolean(h.buildSha&&h.buildSha===process.argv[1]),prodOk:Boolean(h.ok&&!h.degraded),dashboardHttp:Number(process.argv[2]),counts:r.counts,needsAgent:r.needsAgent,plistIssues:r.plistIssues}));' "$MAIN_SHA" "$DASH_CODE" "$STAMP")"
printf '%s\n' "$SUMMARY" >> "$STATE_DIR/daily-pulse.jsonl"
printf '[%s] %s\n' "$STAMP" "$SUMMARY" >> "$LOG_DIR/morning-pulse.log"
tail -n 500 "$LOG_DIR/morning-pulse.log" > "$LOG_DIR/morning-pulse.log.tmp" && mv "$LOG_DIR/morning-pulse.log.tmp" "$LOG_DIR/morning-pulse.log"
printf '%s\n' "$SUMMARY"
