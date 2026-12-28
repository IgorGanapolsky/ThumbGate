#!/bin/bash
# ThumbGate Status Line for Claude Code and Codex
# Shows ThumbGate feedback stats + package version/tier at a glance.
# Installed by: npx thumbgate init --agent claude-code|codex

# Resolve script directory safely (CodeQL: no uncontrolled paths)
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
case "$SCRIPT_DIR" in *[!a-zA-Z0-9/_.-]*) echo "ThumbGate: invalid script path"; exit 1;; esac
LOCAL_API_ORIGIN="${THUMBGATE_LOCAL_API_ORIGIN:-http://localhost:3456}"
STATUSLINE_VERBOSE="${THUMBGATE_STATUSLINE_VERBOSE:-0}"

# ── Parse Claude Code session JSON from stdin ─────────────────────
eval "$(cat | jq -r '
  def n(f): f // 0;
  @sh "CTX_PCT=\(n(.context_window.used_percentage) | floor)",
  @sh "PROJECT_CWD=\(.cwd // .working_directory // "")",
  @sh "CLAUDE_PROJECT_ROOT=\(.workspace.project_dir // "")"
' 2>/dev/null)"
CTX_PCT="${CTX_PCT:-0}"
PROJECT_CWD="${PROJECT_CWD:-}"
CLAUDE_PROJECT_ROOT="${CLAUDE_PROJECT_ROOT:-}"

# Feedback is captured against the project root, not whichever subfolder the session
# has cd'd into. Use the project dir Claude reports, else the git root of the cwd,
# else the cwd itself, so "this project" counts the same thumbs the captures wrote.
if [ -n "$PROJECT_CWD" ] && [ -d "$PROJECT_CWD" ]; then
  if [ -n "$CLAUDE_PROJECT_ROOT" ] && [ -d "$CLAUDE_PROJECT_ROOT" ]; then
    PROJECT_CWD="$CLAUDE_PROJECT_ROOT"
  else
    _GIT_ROOT="$(git -C "$PROJECT_CWD" rev-parse --show-toplevel 2>/dev/null)"
    if [ -n "$_GIT_ROOT" ] && [ -d "$_GIT_ROOT" ]; then
      PROJECT_CWD="$_GIT_ROOT"
    fi
  fi
fi

# A folder in the Trash is a deleted project, not this one (macOS keeps a session's cwd on the folder after it is
# trashed). Leave the project unset so the counter falls back to the last real project, never the deleted one.
case "/${PROJECT_CWD}/" in
  */.Trash/*|*/.Trashes/*|*/.local/share/Trash/*) PROJECT_CWD="" ;;
esac

if [ -n "$PROJECT_CWD" ] && [ -d "$PROJECT_CWD" ]; then
  export THUMBGATE_PROJECT_DIR="$PROJECT_CWD"
  if [ -z "${THUMBGATE_FEEDBACK_DIR:-}" ]; then
    THUMBGATE_FEEDBACK_DIR="$(node -e '
      const { resolveFeedbackDir } = require(process.argv[1]);
      process.stdout.write(resolveFeedbackDir({
        projectDir: process.env.THUMBGATE_PROJECT_DIR,
        env: process.env,
      }));
    ' "${SCRIPT_DIR}/feedback-paths.js" 2>/dev/null)"
    export THUMBGATE_FEEDBACK_DIR="${THUMBGATE_FEEDBACK_DIR:-${PROJECT_CWD}/.thumbgate}"
  fi
fi

# ── ThumbGate stats from cache ────────────────────────────────────────
THUMBGATE_CACHE=""
_CACHE_CANDIDATES_JSON=$(node "${SCRIPT_DIR}/statusline-cache-path.js" 2>/dev/null)
if [ -n "$_CACHE_CANDIDATES_JSON" ]; then
  while IFS= read -r candidate; do
    [ -z "$candidate" ] && continue
    if [ -f "$candidate" ]; then
      THUMBGATE_CACHE="$candidate"
      break
    fi
  done < <(echo "$_CACHE_CANDIDATES_JSON" | jq -r '.candidates[]?' 2>/dev/null)
fi
if [ -z "$THUMBGATE_CACHE" ]; then
  THUMBGATE_CACHE="$(echo "$_CACHE_CANDIDATES_JSON" | jq -r '.candidates[0] // empty' 2>/dev/null)"
fi
if [ -z "$THUMBGATE_CACHE" ]; then
  THUMBGATE_CACHE="${THUMBGATE_FEEDBACK_DIR:-.}/statusline_cache.json"
fi

UP="0"; DOWN="0"; LESSONS="0"; TREND="?"; CACHE_TS="0"
# Display reads aggregate across every per-folder cache so the statusline
# reflects true totals, not whichever folder happens to be cwd. Writes still
# target $THUMBGATE_CACHE (per-folder), so attribution is preserved.
_RESOLVED_CACHE_JSON=$(node "${SCRIPT_DIR}/statusline-cache-read.js" 2>/dev/null)
if [[ -n "$_RESOLVED_CACHE_JSON" ]]; then
  eval "$(echo "$_RESOLVED_CACHE_JSON" | jq -r '
    @sh "UP=\(.thumbs_up // "0")",
    @sh "DOWN=\(.thumbs_down // "0")",
    @sh "LESSONS=\(.lessons // "0")",
    @sh "TREND=\(.trend // "?")",
    @sh "CACHE_TS=\(.updated_at // "0")"
  ' 2>/dev/null)"
elif [[ -f "$THUMBGATE_CACHE" ]]; then
  eval "$(jq -r '
    @sh "UP=\(.thumbs_up // "0")",
    @sh "DOWN=\(.thumbs_down // "0")",
    @sh "LESSONS=\(.lessons // "0")",
    @sh "TREND=\(.trend // "?")",
    @sh "CACHE_TS=\(.updated_at // "0")"
  ' "$THUMBGATE_CACHE" 2>/dev/null)"
fi

_NOW=$(date +%s)
if [ "$UP" = "0" ] && [ "$DOWN" = "0" ] || [ $(( _NOW - ${CACHE_TS:-0} )) -gt 120 ]; then
  _LOCAL_STATS_JSON=$(node "${SCRIPT_DIR}/statusline-local-stats.js" 2>/dev/null)
  if [ -n "$_LOCAL_STATS_JSON" ]; then
    mkdir -p "$(dirname "$THUMBGATE_CACHE")"
    printf '%s' "$_LOCAL_STATS_JSON" > "$THUMBGATE_CACHE"
    eval "$(echo "$_LOCAL_STATS_JSON" | jq -r '
      @sh "UP=\(.thumbs_up // "0")",
      @sh "DOWN=\(.thumbs_down // "0")",
      @sh "LESSONS=\(.lessons // "0")",
      @sh "TREND=\(.trend // "?")",
      @sh "CACHE_TS=\(.updated_at // "0")"
    ' 2>/dev/null)"
  fi
fi

# Thumb counts shown on the line are human feedback for this project only. The
# caches above are global sums that include automated entries, so they feed
# lessons and trend, never the thumbs.
SCOPE_LABEL="this project"
LD_TS=""; LD_LABEL=""; LD_TEXT=""
_HUMAN_JSON="${_TEST_THUMBGATE_STATUSLINE_HUMAN_JSON:-$(node "${SCRIPT_DIR}/statusline-human-counts.js" 2>/dev/null)}"
if [ -n "$_HUMAN_JSON" ]; then
  eval "$(echo "$_HUMAN_JSON" | jq -r '
    @sh "UP=\(.up // 0)",
    @sh "DOWN=\(.down // 0)",
    @sh "SCOPE_LABEL=\(.label // "this project")",
    @sh "EXCLUDED_FOLDER=\(if .excludedFolder then "1" else "0" end)",
    @sh "PROJECT_NAME=\(.project // "")",
    @sh "PROJECT_PATH=\(.projectDir // "")",
    @sh "LD_TS=\(.latestDown.timestamp // "")",
    @sh "LD_LABEL=\(.latestDown.label // "")",
    @sh "LD_TEXT=\(.latestDown.text // "")",
    @sh "LE_PER100=\(.lessonEffect.repeatMissesPer100 // "")",
    @sh "LE_INJ=\(.lessonEffect.injections // 0)",
    @sh "BE_PCT=\(.blockEffect.overriddenPct // "")",
    @sh "BE_BLOCKS=\(.blockEffect.blocks // 0)",
    @sh "LE_TOP=\([.lessonEffect.topRepeats[]? | .topic] | join(", "))",
    @sh "BE_TOP=\([.blockEffect.topGates[]? | .gateId] | join(", "))",
    @sh "BE_RECENT=\(if .blockEffect.recentOnly then "recent " else "" end)",
    @sh "BE_REVIEW=\([.blockEffect.reviewQueue[]?] | join(", "))",
    @sh "GUESSED=\(.filter.guessed // 0)",
    @sh "ALL_UP=\(.allProjects.up // "")",
    @sh "ALL_DOWN=\(.allProjects.down // "")",
    @sh "ALL_NOT_COUNTED=\(.allProjects.notCounted // 0)"
  ' 2>/dev/null)"
else
  # The counter printed nothing. That is a failure, not an absence of feedback.
  UP="0"; DOWN="0"; HUMAN_COUNTS_UNAVAILABLE="1"
fi
# Name the project the counts belong to, so another project's pane does not read as this one's.
PROJECT_NAME="$(printf '%s' "${PROJECT_NAME:-}" | tr -cd 'A-Za-z0-9._ -' | cut -c1-40)"
# And where it lives, so a same-named folder elsewhere (or a stale one) is obvious: "(iphone · ~/workspace)".
PROJECT_PARENT=""
if [[ -n "${PROJECT_PATH:-}" ]]; then
  PROJECT_PARENT="$(dirname "$PROJECT_PATH")"
  [[ -n "${HOME:-}" && "$PROJECT_PARENT" == "$HOME"* ]] && PROJECT_PARENT="~${PROJECT_PARENT#"$HOME"}"
  PROJECT_PARENT="$(printf '%s' "$PROJECT_PARENT" | tr -cd 'A-Za-z0-9._/~ -' | tail -c 30)"
fi
if [[ -n "$PROJECT_NAME" && -n "$PROJECT_PARENT" ]]; then
  SCOPE_LABEL="${SCOPE_LABEL} (${PROJECT_NAME} · ${PROJECT_PARENT})"
elif [[ -n "$PROJECT_NAME" ]]; then
  SCOPE_LABEL="${SCOPE_LABEL} (${PROJECT_NAME})"
fi

# Background refresh from REST API when cache is stale (>120s)
if [ $(( _NOW - ${CACHE_TS:-0} )) -gt 120 ]; then
  (
    _R=$(curl -s --max-time 3 "${LOCAL_API_ORIGIN}/v1/feedback/stats" -H "Authorization: Bearer ${THUMBGATE_API_KEY:-tg_creator_dev_enterprise}" 2>/dev/null)
    [ -z "$_R" ] && exit 0
    echo "$_R" | python3 -c "
import json,sys,time,os
try:
  d=json.load(sys.stdin)
  c={'thumbs_up':str(d.get('totalPositive',0)),'thumbs_down':str(d.get('totalNegative',0)),'lessons':str(d.get('rubric',{}).get('samples',0)),'approval_rate':str(round(d.get('approvalRate',0)*100,1)),'trend':d.get('trend','?'),'total_feedback':str(d.get('total',0)),'updated_at':str(int(time.time()))}
  os.makedirs(os.path.dirname('$THUMBGATE_CACHE'),exist_ok=True)
  json.dump(c,open('$THUMBGATE_CACHE','w'))
except:pass
" 2>/dev/null
  ) &>/dev/null &
  disown 2>/dev/null
fi

# ── Clickable statusline affordances ─────────────────────────────
LINK_STATE="offline"
UP_URL=""; DOWN_URL=""; DASHBOARD_URL=""; LESSONS_URL=""
DASHBOARD_LABEL="Dashboard"; LESSONS_LABEL="Lessons"
_LINKS_JSON=$(node "${SCRIPT_DIR}/statusline-links.js" 2>/dev/null)
if [ -n "$_LINKS_JSON" ]; then
  eval "$(echo "$_LINKS_JSON" | jq -r '
    @sh "LINK_STATE=\(.state // "offline")",
    @sh "UP_URL=\(.upUrl // "")",
    @sh "DOWN_URL=\(.downUrl // "")",
    @sh "DASHBOARD_URL=\(.dashboardUrl // "")",
    @sh "LESSONS_URL=\(.lessonsUrl // "")",
    @sh "DASHBOARD_LABEL=\(.dashboardLabel // "Dashboard")",
    @sh "LESSONS_LABEL=\(.lessonsLabel // "Lessons")"
  ' 2>/dev/null)"
fi

# ── ThumbGate package metadata ────────────────────────────────────────
TG_VERSION="unknown"; TG_TIER="Free"; TG_LATEST=""
_META_JSON=$(node "${SCRIPT_DIR}/statusline-meta.js" 2>/dev/null)
if [[ -n "$_META_JSON" ]]; then
  eval "$(echo "$_META_JSON" | jq -r '
    @sh "TG_VERSION=\(.version // "unknown")",
    @sh "TG_TIER=\(.tier // "Free")",
    @sh "TG_LATEST=\(.latest // "")"
  ' 2>/dev/null)"
fi

# ── Repo context (branch / work item / PR) ───────────────────────────
BRANCH_NAME=""; WORK_ITEM_LABEL=""; PR_LABEL=""
_CONTEXT_JSON=$(node "${SCRIPT_DIR}/statusline-context.js" 2>/dev/null)
if [[ -n "$_CONTEXT_JSON" ]]; then
  eval "$(echo "$_CONTEXT_JSON" | jq -r '
    @sh "BRANCH_NAME=\(.branchName // "")",
    @sh "WORK_ITEM_LABEL=\(.workItemLabel // "")",
    @sh "PR_LABEL=\(.prLabel // "")"
  ' 2>/dev/null)"
fi

# ── Control Tower stats ──────────────────────────────────────────
SLO_V="0"; AT_RISK="0"; ANOMALIES="0"
_TOWER_JSON=$(node "${SCRIPT_DIR}/statusline-tower.js" 2>/dev/null)
if [[ -n "$_TOWER_JSON" ]]; then
  eval "$(echo "$_TOWER_JSON" | jq -r '
    @sh "SLO_V=\(.sloViolations // 0)",
    @sh "AT_RISK=\(.atRiskToolCount // 0)",
    @sh "ANOMALIES=\(.anomalyCount // 0)"
  ' 2>/dev/null)"
fi

# ── Latest lesson (data available for extensions; not rendered in statusbar) ──
LESSON_TEXT=""; LESSON_ID=""; LESSON_LABEL=""; LESSON_LINK=""
_LESSON_JSON=$(node "${SCRIPT_DIR}/statusline-lesson.js" 2>/dev/null)
if [[ -n "$_LESSON_JSON" ]]; then
  eval "$(echo "$_LESSON_JSON" | jq -r '
    @sh "LESSON_TEXT=\(.text // "")",
    @sh "LESSON_ID=\(.lessonId // "")",
    @sh "LESSON_LABEL=\(.label // "")",
    @sh "LESSON_LINK=\(.link // "")",
    @sh "LESSON_CREATED=\(.createdAt // "")"
  ' 2>/dev/null)"
fi
# "Latest mistake" is the newest thumbs-down a person gave this project. The
# lesson store only fills when a lesson is inferred, so it can lag far behind;
# the thumb log is the fresher record. Both are ISO UTC, so a string compare orders them.
LESSON_CREATED="${LESSON_CREATED:-}"
if [[ -n "$LD_TS" ]] && [[ -z "$LESSON_CREATED" || ! "$LD_TS" < "$LESSON_CREATED" ]]; then
  LESSON_LABEL="$LD_LABEL"; LESSON_TEXT="$LD_TEXT"
  if [[ "$LD_TS" != "$LESSON_CREATED" ]]; then LESSON_ID=""; LESSON_LINK=""; fi
fi

# ── Gamified thumbs: a fresh thumb lights up (flashes when re-run on a timer) ──
PULSE_STYLE=""
_PULSE_JSON=$(node "${SCRIPT_DIR}/statusline-pulse.js" 2>/dev/null)
[[ -n "$_PULSE_JSON" ]] && PULSE_STYLE="$(echo "$_PULSE_JSON" | jq -r '.style // ""' 2>/dev/null)"

# ── Colors ────────────────────────────────────────────────────────
G='\033[32m'; R='\033[31m'; M='\033[35m'; C='\033[36m'; D='\033[90m'; BD='\033[1m'; RST='\033[0m'

# Trend arrow
case "${TREND}" in
  improving) ARROW="↗" ;; degrading) ARROW="↘" ;; stable) ARROW="→" ;; *) ARROW="?" ;;
esac

# OSC 8 hyperlink: \e]8;;URL\a LABEL \e]8;;\a
# Falls back to plain label when URL is empty or localhost.
osc_link() {
  local url="$1"
  local label="$2"
  # THUMBGATE_STATUSLINE_PLAIN=1 suppresses OSC 8 hyperlinks. Consumers that embed
  # ThumbGate as a non-last row in a multi-line statusline should set this, because
  # some agents (Claude Code) silently drop downstream rows when a preceding row
  # contains OSC 8 sequences.
  if [[ "${THUMBGATE_STATUSLINE_PLAIN:-0}" = "1" ]]; then
    printf '%s' "$label"
    return 0
  fi
  case "$url" in
    "") printf '%s' "$label" ;;
    *) printf '\033]8;;%s\007%s\033]8;;\007' "$url" "$label" ;;
  esac
  return 0
}

UP_LINK="$(osc_link "$UP_URL" "👍")"
DOWN_LINK="$(osc_link "$DOWN_URL" "👎")"
DASHBOARD_LINK="$(osc_link "$DASHBOARD_URL" "$DASHBOARD_LABEL")"
LESSONS_LINK="$(osc_link "$LESSONS_URL" "$LESSONS_LABEL")"
LATEST_LESSON_LINK=""
if [[ -n "$LESSON_LABEL" ]]; then
  _DISPLAY_LINK="$LESSON_LINK"
  if [[ -n "$LESSON_TEXT" ]]; then
    LATEST_LESSON_LINK="$(osc_link "$_DISPLAY_LINK" "${LESSON_LABEL}: ${LESSON_TEXT}")"
  else
    LATEST_LESSON_LINK="$(osc_link "$_DISPLAY_LINK" "$LESSON_LABEL")"
  fi
fi

# ── Output (single line) ─────────────────────────────────────────
LINE=""
[[ -n "$BRANCH_NAME" ]] && LINE="${BRANCH_NAME}"
[[ -n "$WORK_ITEM_LABEL" ]] && LINE="${LINE:+${LINE} · }${WORK_ITEM_LABEL}"
TG_VERSION_LABEL="v${TG_VERSION}"
# npm has a newer release than this install (cached by the hourly check; the update installs in the background).
[[ -n "$TG_LATEST" ]] && TG_VERSION_LABEL="v${TG_VERSION} → ${TG_LATEST} available"
LINE="${LINE:+${LINE} · }ThumbGate ${TG_VERSION_LABEL} · ${TG_TIER}"
# One counter across every project on this machine, so a thumb given elsewhere is never invisible.
ALL_LABEL=""
if [[ -n "${ALL_UP:-}" && -n "${ALL_DOWN:-}" && ( "$ALL_UP" != "$UP" || "$ALL_DOWN" != "$DOWN" ) ]]; then
  # Same words on every surface (scripts/human-feedback.js): this project, this machine, account. The filter rides along.
  ALL_LABEL=" · ${D}all projects on this machine ${ALL_UP}👍 ${ALL_DOWN}👎"
  [[ "${ALL_NOT_COUNTED:-0}" != "0" ]] && ALL_LABEL="${ALL_LABEL} (+${ALL_NOT_COUNTED} auto-recorded rows, not thumbs)"
  ALL_LABEL="${ALL_LABEL}${RST}"
fi
if [[ "$UP" = "0" && "$DOWN" = "0" ]]; then
  if [[ "${EXCLUDED_FOLDER:-0}" = "1" ]]; then
    # The owner excluded this folder: ThumbGate reads and counts nothing here, so say that, not "no feedback".
    LINE="${D}${LINE}${RST} · ${D}excluded folder: ThumbGate does not read or count feedback here${RST}"
  elif [[ "${HUMAN_COUNTS_UNAVAILABLE:-0}" = "1" ]]; then
    LINE="${D}${LINE}${RST} · ${UP_LINK} ${DOWN_LINK} ${D}feedback count unavailable${RST}"
  else
    LINE="${D}${LINE}${RST} · ${UP_LINK} ${DOWN_LINK} ${D}no human feedback ${SCOPE_LABEL}${RST}${ALL_LABEL}"
  fi
  [[ -n "$PR_LABEL" ]] && LINE="${LINE} · ${D}${PR_LABEL}${RST}"
  
  LINE="${LINE} · ${C}${DASHBOARD_LINK}${RST}"
  [[ -n "$LATEST_LESSON_LINK" ]] && LINE="${LINE} · ${D}${LATEST_LESSON_LINK}${RST}"
  
  printf '%b\n' "$LINE"
else
  UP_STYLE="${G}${BD}"; DOWN_STYLE="${R}${BD}"
  case "$_PULSE_JSON" in *'"side":"up"'*) UP_STYLE="$PULSE_STYLE" ;; *'"side":"down"'*) DOWN_STYLE="$PULSE_STYLE" ;; esac
  LINE="${LINE} · ${UP_STYLE}${UP}${RST}${UP_LINK} ${DOWN_STYLE}${DOWN}${RST}${DOWN_LINK} ${D}${SCOPE_LABEL}${RST}"
  # Thumbs ThumbGate inferred on its own are kept out of your count and shown apart from it.
  [[ "${GUESSED:-0}" != "0" ]] && LINE="${LINE} ${D}(+${GUESSED} inferred by ThumbGate, not yours)${RST}"
  LINE="${LINE}${ALL_LABEL}"
  # One scorecard, the same numbers `thumbgate effect` prints, worded so it reads without the docs:
  # how often the same mistake came back after its lesson was shown, and how often a block was overridden.
  EFFECT=""
  [[ -n "${LE_PER100:-}" ]] && EFFECT="same mistake came back within 7 days after ${LE_PER100}% of ${LE_INJ} lessons shown${LE_TOP:+ (most: ${LE_TOP})}"
  [[ -n "${BE_PCT:-}" ]] && EFFECT="${EFFECT:+${EFFECT}, }${BE_PCT}% of ${BE_RECENT}${BE_BLOCKS} blocks were bypassed by re-running the same command${BE_TOP:+ (most: ${BE_TOP})}${BE_REVIEW:+, needs review${BE_RECENT:+ lately}: ${BE_REVIEW}}"
  [[ -n "$EFFECT" ]] && LINE="${LINE} · ${D}${EFFECT}${RST}"

  # Control Tower alerts (if any)
  [[ "${SLO_V:-0}" -gt 0 ]] && LINE="${LINE} ${R}${SLO_V} SLO${RST}"
  [[ "${AT_RISK:-0}" -gt 0 ]] && LINE="${LINE} ${R}${AT_RISK}⚠${RST}"
  [[ "${ANOMALIES:-0}" -gt 0 ]] && LINE="${LINE} ${R}${ANOMALIES}☠${RST}"
  [[ -n "$PR_LABEL" ]] && LINE="${LINE} · ${D}${PR_LABEL}${RST}"
  
  LINE="${LINE} · ${C}${DASHBOARD_LINK}${RST}"
  [[ -n "$LATEST_LESSON_LINK" ]] && LINE="${LINE} · ${D}${LATEST_LESSON_LINK}${RST}"
  
  printf '%b\n' "$LINE"
fi

# ── Honest feedback-loop progress line (optional, on by default) ──
if [[ "${EXCLUDED_FOLDER:-0}" != "1" ]]; then
  _PROGRESS_LINE="${_TEST_THUMBGATE_STATUSLINE_PROGRESS_LINE:-$(node "${SCRIPT_DIR}/thumb-progress.js" --line 2>/dev/null)}"
  if [[ -n "$_PROGRESS_LINE" ]]; then
    printf '%b\n' "${D}${_PROGRESS_LINE}${RST}"
  fi
fi
