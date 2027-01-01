#!/bin/bash
# Autonomous daily ThumbGate Zero-Backlog Steward (zero-token preflight gate).
set -u
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
REPO_DIR="${THUMBGATE_AUTOPILOT_REPO:-$HOME/.local/share/thumbgate-autopilot/repo}"
STATE_DIR="$HOME/.local/state/thumbgate-routines"
LOG_DIR="$HOME/Library/Logs/thumbgate-routines"
LOCK="$STATE_DIR/.steward.lock"
LAST_OK="$STATE_DIR/steward-last-success-day"
TODAY="$(date +%Y-%m-%d)"
STAMP="$(date +%Y-%m-%d_%H%M)"
mkdir -p "$STATE_DIR" "$LOG_DIR"
ATTEMPTS_FILE="$STATE_DIR/steward-attempts-$TODAY"
if [ "${FORCE_RUN:-0}" != "1" ] && [ -f "$LAST_OK" ] && [ "$(cat "$LAST_OK" 2>/dev/null)" = "$TODAY" ]; then
  echo "$STAMP status=already_completed_today" >> "$LOG_DIR/runs.log"
  exit 0
fi
if [ "${FORCE_RUN:-0}" != "1" ] && [ -f "$ATTEMPTS_FILE" ] && [ "$(cat "$ATTEMPTS_FILE" 2>/dev/null || echo 0)" -ge 2 ] 2>/dev/null; then
  echo "$STAMP status=max_daily_attempts_reached" >> "$LOG_DIR/runs.log"
  exit 0
fi
ACQUIRED=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if mkdir "$LOCK" 2>/dev/null; then ACQUIRED=1; break; fi
  if node -e 'process.exit((Date.now()-require("fs").statSync(process.argv[1]).mtimeMs)>10800000?0:1)' "$LOCK" 2>/dev/null; then
    rmdir "$LOCK" 2>/dev/null || true
    if mkdir "$LOCK" 2>/dev/null; then ACQUIRED=1; break; fi
  fi
  sleep 10
done
if [ "$ACQUIRED" != "1" ]; then echo "$STAMP already_running" >> "$LOG_DIR/runs.log"; exit 0; fi
trap 'rmdir "$LOCK" 2>/dev/null || true' EXIT
if [ "${FORCE_RUN:-0}" != "1" ] && [ -f "$LAST_OK" ] && [ "$(cat "$LAST_OK" 2>/dev/null)" = "$TODAY" ]; then
  echo "$STAMP status=already_completed_today" >> "$LOG_DIR/runs.log"
  exit 0
fi
[ -d "$REPO_DIR/.git" ] || git clone https://github.com/IgorGanapolsky/ThumbGate.git "$REPO_DIR" >> "$LOG_DIR/clone.log" 2>&1 || exit 1
if ! (cd "$REPO_DIR" && node scripts/session-lease.js check >/dev/null 2>&1); then echo "$STAMP checkout_leased_skip" >> "$LOG_DIR/runs.log"; exit 0; fi
git -C "$REPO_DIR" fetch origin --quiet && git -C "$REPO_DIR" checkout -q main && git -C "$REPO_DIR" reset --hard origin/main --quiet || exit 1
INSTALLED_PLIST="$HOME/Library/LaunchAgents/com.thumbgate.autonomous-steward.plist"
if [ -f "$INSTALLED_PLIST" ] && grep -A1 '<key>StartCalendarInterval</key>' "$INSTALLED_PLIST" 2>/dev/null | grep -q '<array>'; then
  echo "$STAMP notice=legacy_multi_interval_plist_detected_reload_recommended" >> "$LOG_DIR/runs.log"
fi
git -C "$REPO_DIR" worktree prune || true
[ -d "$REPO_DIR/node_modules" ] || (cd "$REPO_DIR" && npm ci --silent) >> "$LOG_DIR/npm-ci.log" 2>&1 || true
PREFLIGHT_FILE="$LOG_DIR/preflight-$STAMP.json"
(cd "$REPO_DIR" && node scripts/autonomous-backlog-preflight.js --json > "$PREFLIGHT_FILE") 2>> "$LOG_DIR/preflight-err.log"
PREFLIGHT_OK="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const bad=(Array.isArray(r.collectionErrors)&&r.collectionErrors.length>0)||(Array.isArray(r.errors)&&r.errors.length>0);console.log(bad?"false":"true")}catch{console.log("false")}' "$PREFLIGHT_FILE")"
NEEDS_AGENT="$(node -e 'try{const r=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));console.log(r.needsAgent?"true":"false")}catch{console.log("true")}' "$PREFLIGHT_FILE")"
if [ "$PREFLIGHT_OK" = "true" ] && [ "$NEEDS_AGENT" = "false" ] && [ "${FORCE_RUN:-0}" != "1" ]; then
  printf '%s\n' "$TODAY" > "$LAST_OK"
  echo "$STAMP provider=none exit=0 status=CLEAN_ZERO_TOKENS" >> "$LOG_DIR/runs.log"
  exit 0
fi
ATTEMPTS="$(cat "$ATTEMPTS_FILE" 2>/dev/null || echo 0)"
printf '%s\n' "$((ATTEMPTS + 1))" > "$ATTEMPTS_FILE"
find "$STATE_DIR" -maxdepth 1 -name 'steward-attempts-*' ! -name "steward-attempts-$TODAY" -delete 2>/dev/null || true
OUT="$LOG_DIR/run-$STAMP.md"
PROMPT="$(cat "$REPO_DIR/.agents/skills/thumbgate-autonomous-steward/SKILL.md")"$'\n\nLive preflight JSON:\n```json\n'"$(cat "$PREFLIGHT_FILE")"$'\n```\n'
valid() { [ "$1" = 0 ] && for l in PRS ISSUES SECURITY MAIN_CI BLOCKED; do grep -q "^${l}:" "$OUT" 2>/dev/null || return 1; done; }
RC=1; PROVIDER="none"
if command -v agy >/dev/null 2>&1; then (cd "$REPO_DIR" && agy --print --dangerously-skip-permissions --effort medium --print-timeout 45m "$PROMPT") > "$OUT" 2>&1; RC=$?; PROVIDER="agy"; fi
if ! valid "$RC" && command -v claude >/dev/null 2>&1; then [ -f "$OUT" ] && mv "$OUT" "$LOG_DIR/run-$STAMP.${PROVIDER}-failed.md"; (cd "$REPO_DIR" && claude -p "$PROMPT" --model sonnet --effort medium --permission-mode bypassPermissions --max-turns 30 --max-budget-usd 5) > "$OUT" 2>&1; RC=$?; PROVIDER="claude"; fi
if ! valid "$RC" && command -v codex >/dev/null 2>&1; then [ -f "$OUT" ] && mv "$OUT" "$LOG_DIR/run-$STAMP.${PROVIDER}-failed.md"; codex exec --dangerously-bypass-approvals-and-sandbox -C "$REPO_DIR" -o "$OUT" "$PROMPT" > "$LOG_DIR/run-$STAMP.codex-trace.log" 2>&1; RC=$?; PROVIDER="codex"; fi
if valid "$RC"; then
  if [ "$PREFLIGHT_OK" = "true" ] && ! grep -qiE '^BLOCKED:.*(error|failed|unreachable|timeout)' "$OUT" 2>/dev/null; then
    printf '%s\n' "$TODAY" > "$LAST_OK"
  fi
else
  PROVIDER="${PROVIDER}-invalid"
fi
echo "$STAMP provider=$PROVIDER exit=$RC" >> "$LOG_DIR/runs.log"
ls -1t "$LOG_DIR"/run-* "$LOG_DIR"/preflight-*.json 2>/dev/null | tail -n +101 | xargs rm -f 2>/dev/null || true
