#!/usr/bin/env bash
# ---------------------------------------------------------------------------
# fleet-coordination-check.sh — mandatory session-start coordination sweep.
#
# Runs ONCE per session start (wired into .claude/settings.json SessionStart).
# Surfaces which OTHER agents own what, so we never overwrite another agent's
# work. Read-only: prints findings; NEVER mutates vault/Linear/GitHub.
#
# Never blocks an agent (Igor, 2026-12-15). When another live agent holds THIS
# checkout's lease, a live vault claim covers ThumbGate, or
# THUMBGATE_SESSION_AGENT is unset, it prints an ISOLATE note with the exact
# `git worktree add` command: do not edit or commit in this checkout, work in
# your own worktree and branch instead. Checkout overwrite protection stays
# real: scripts/session-lease.js guard (and git-at-scale) still refuse mutating
# git commands in a checkout whose live lease belongs to another session.
# Full rules: docs/agents/agent-coordination.md.
#
# Exit code: always 0 (continue). Isolation is signalled on stdout.
# ---------------------------------------------------------------------------
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
VAULT="${AI_AGENT_SYNC_VAULT:-$HOME/Documents/AI-Agent-Sync}"

ISOLATE=0
ISOLATE_REASONS=""
isolate() {
  ISOLATE=1
  ISOLATE_REASONS="${ISOLATE_REASONS}  - $1
"
}

# Without a unique id, foreign leases cannot be told apart from ours, so the
# shared checkout is unsafe to write: isolate instead of stopping the agent.
if [ -z "${THUMBGATE_SESSION_AGENT:-}" ]; then
  isolate "THUMBGATE_SESSION_AGENT unset, so this checkout's lease owner cannot be verified"
  SESSION_AGENT="unset-$$-$RANDOM"
else
  SESSION_AGENT="$THUMBGATE_SESSION_AGENT"
fi
SAFE_AGENT="$(printf '%s' "$SESSION_AGENT" | tr -c 'A-Za-z0-9._-' '-' | cut -c1-40)"

# A linked worktree (git-dir differs from the common dir) is already an
# independent checkout: task claims there are advisory, so isolation always has
# a terminating condition (Codex P2 on #6415).
GIT_DIR_ABS="$(cd "$REPO_ROOT" && git rev-parse --absolute-git-dir 2>/dev/null || true)"
GIT_COMMON_ABS="$(cd "$REPO_ROOT" && cd "$(git rev-parse --git-common-dir 2>/dev/null || echo .)" 2>/dev/null && pwd -P || true)"
IN_LINKED_WORKTREE=0
if [ -n "$GIT_DIR_ABS" ] && [ -n "$GIT_COMMON_ABS" ] && [ "$(cd "$GIT_DIR_ABS" && pwd -P)" != "$GIT_COMMON_ABS" ]; then
  IN_LINKED_WORKTREE=1
fi

echo "=== Fleet Coordination Check (session: ${SESSION_AGENT}) ==="

# 1) Checkout lease via canonical checker (exit 1 = foreign live lease).
# scripts/session-lease.js check: 0 = ours/none-or-stale reclaimable, 1 = foreign live.
if [ -f "$REPO_ROOT/scripts/session-lease.js" ]; then
  CHECK_OUT="$(cd "$REPO_ROOT" && THUMBGATE_SESSION_AGENT="$SESSION_AGENT" node scripts/session-lease.js check 2>&1)"
  CHECK_RC=$?
  if [ "$CHECK_RC" -eq 1 ]; then
    echo "lease: $CHECK_OUT"
    isolate "another live session holds this checkout's lease"
  else
    echo "lease: $CHECK_OUT (rc=$CHECK_RC) OK"
  fi
elif [ -f "$REPO_ROOT/.git/thumbgate-session-lease.json" ]; then
  # Fallback: pass path as argv data (never interpolate into JS source).
  LEASE_PATH="$REPO_ROOT/.git/thumbgate-session-lease.json"
  LEASE_AGENT="$(node -e "const fs=require('fs');const l=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));process.stdout.write(l.agent||'unknown')" "$LEASE_PATH" 2>/dev/null || echo unknown)"
  echo "lease: file present agent=$LEASE_AGENT (canonical checker missing — claim/check manually)"
else
  echo "lease: none present - claim before mutating shared state"
fi

# 2) Vault running claims touching this repo -------------------------------
echo "--- Vault claims (AI-Agent-Sync) ---"
if [ -d "$VAULT/Agent-Jobs/running" ]; then
  CLAIMS="$(grep -rilE 'ThumbGate|thumbgate' "$VAULT/Agent-Jobs/running" 2>/dev/null | grep -v '.thumbgate' || true)"
  LIVE_CLAIM=0
  if [ -n "$CLAIMS" ]; then
    while read -r f; do
      [ -z "$f" ] && continue
      if [ -n "$(find "$f" -mtime +1 2>/dev/null)" ]; then
        echo "  claim(stale): $(basename "$f") — ignore for HARD block"
        continue
      fi
      OWNER="$(grep -iE '^(agent|owner|claimed_by):' "$f" 2>/dev/null | head -1 | sed 's/^[^:]*:[[:space:]]*//')"
      echo "  claim(live): $(basename "$f") owner=${OWNER:-unknown}"
      grep -iE 'repository|repo|scope|project|ttl' "$f" 2>/dev/null | head -3 | sed 's/^/    /'
      # Foreign live claim on this repo is a HARD blocker.
      if [ -n "$OWNER" ] && [ "$OWNER" != "$SESSION_AGENT" ] && [ "$OWNER" != "grok" ]; then
        LIVE_CLAIM=1
      elif [ -z "$OWNER" ]; then
        LIVE_CLAIM=1
      fi
    done <<< "$CLAIMS"
    if [ "$LIVE_CLAIM" -eq 1 ]; then
      if [ "$IN_LINKED_WORKTREE" -eq 1 ]; then
        echo "  live claim is advisory here: this is your own worktree, keep working (do not edit files the claim names)"
      else
        isolate "a live vault claim by another agent covers ThumbGate"
      fi
    fi
  else
    echo "  none"
  fi
else
  echo "  vault Agent-Jobs/running missing (VAULT=$VAULT)"
fi

# 3) Vault dirty state (who is mid-flight) ---------------------------------
if [ -d "$VAULT/.git" ]; then
  DIRTY="$(git -C "$VAULT" status --porcelain 2>/dev/null | wc -l | tr -d ' ')"
  # Modified coordination files signal live writers; list the most recent few
  RECENT="$(git -C "$VAULT" status --porcelain 2>/dev/null | grep -E 'Agent-State|Handoffs|Agent-Jobs/running' | head -5 || true)"
  echo "vault dirty files: $DIRTY"
  if [ -n "$RECENT" ]; then
    echo "  recent coordination writes:"
    echo "$RECENT" | sed 's/^/    /'
  fi
fi

# 4) Live agents via herdr (CLI socket + GUI app check) --------------------
if command -v herdr >/dev/null 2>&1; then
  if herdr status 2>/dev/null | grep -q 'status: running'; then
    echo "--- Live agents (herdr) ---"
    herdr agent list 2>/dev/null | python3 -c "
import sys, json
try:
    d = json.load(sys.stdin)
    agents = d.get('agents', d if isinstance(d, list) else [])
    for a in agents:
        cwd = a.get('cwd','')
        print(f\"  {a.get('id','?')} state={a.get('state','?')} cwd={cwd} title={(a.get('terminal_title') or '')[:60]}\")
except Exception as e:
    print(f'  herdr census parse failed: {e}', file=sys.stderr)
    raise SystemExit(1)
" || herdr agent list 2>/dev/null | head -10
  elif pgrep -x Herdr >/dev/null 2>&1; then
    echo "herdr: Herdr.app GUI running, but CLI server socket (~/.config/herdr/herdr.sock) is not attached"
  else
    echo "herdr: gateway not running (no live pane view)"
  fi
fi

# 4b) Free-token Slack/WhatsApp fleet surfaces (BrowserOS Neo, read-only) --
if pgrep -f 'BrowserOS neo' >/dev/null 2>&1; then
  echo "fleet messaging: BrowserOS neo running (use thumbgate-slack-agent-driver / thumbgate-whatsapp-agent-driver for allowlisted free agents)"
fi

# 5) Linear in-progress issues touching this repo --------------------------
KEY_FILE="$HOME/.config/linear/api_key"
if [ -f "$KEY_FILE" ]; then
  echo "--- Linear in-flight issues (thumbgate/radware/circuit/hygiene) ---"
  KEY="$(cat "$KEY_FILE")"
  curl -s -m 8 -X POST https://api.linear.app/graphql \
    -H "Content-Type: application/json" -H "Authorization: $KEY" \
    -d '{"query":"{ issues(filter: { and: [ { or: [ { title: { containsIgnoreCase: \"thumbgate\" } }, { title: { containsIgnoreCase: \"radware\" } }, { title: { containsIgnoreCase: \"circuit breaker\" } }, { title: { containsIgnoreCase: \"pr hygiene\" } } ] }, { state: { name: { in: [\"In Progress\",\"In Review\"] } } } ] }, first: 50) { nodes { identifier title state { name } } } }"}' 2>/dev/null \
    | python3 -c "
import sys, json
try:
    nodes = json.load(sys.stdin)['data']['issues']['nodes']
    for n in nodes:
        print(f\"  {n['identifier']} [{n['state']['name']}] {n['title'][:70]}\")
    if not nodes:
        print('  none')
except Exception as e:
    print(f'  linear query failed: {e}')
" || echo "  linear unreachable"
else
  echo "linear: no api_key at ~/.config/linear/api_key"
fi

# 6) Open PRs on this repo (quick census) ----------------------------------
if command -v gh >/dev/null 2>&1; then
  echo "--- Open PR census ---"
  if PRS="$(gh pr list --repo IgorGanapolsky/ThumbGate --state open --limit 100 \
    --json number,mergeStateStatus,headRefName \
    --jq '.[] | "#\(.number) [\(.mergeStateStatus)] \(.headRefName)"' 2>/dev/null)"; then
    if [ -n "$PRS" ]; then
      echo "$PRS" | sed 's/^/  /'
    else
      echo "  none open"
    fi
  else
    echo "  gh pr list failed (auth or network)"
  fi
  if [ -f "$REPO_ROOT/scripts/autonomous-backlog-preflight.js" ]; then
    echo "--- Open-PR hot-file collisions (2+ open PRs) ---"
    node "$REPO_ROOT/scripts/autonomous-backlog-preflight.js" --hot-files 2>/dev/null || echo "  (hot-file scan skipped)"
  fi
fi

if [ "$ISOLATE" -eq 1 ]; then
  WT_PATH="$(dirname "$REPO_ROOT")/ThumbGate-wt-${SAFE_AGENT}-$(date +%Y%m%d%H%M%S)"
  WT_BRANCH="agent/${SAFE_AGENT}-$(date +%Y%m%d%H%M%S)"
  echo "--- ISOLATE (not a stop: keep working) ---"
  printf '%s' "$ISOLATE_REASONS"
  echo "  Do not edit or commit in $REPO_ROOT; another agent's work may be there."
  echo "  Work in your own worktree and branch instead:"
  if [ -z "${THUMBGATE_SESSION_AGENT:-}" ]; then
    NEW_ID="$(hostname -s 2>/dev/null || echo agent)-$$-$(date +%s)-$(od -An -N6 -tx1 /dev/urandom 2>/dev/null | tr -d ' \n')"
    echo "    export THUMBGATE_SESSION_AGENT=\"$NEW_ID\"   # unique (pid + time + random), keep it for this session"
  fi
  echo "    git -C \"$REPO_ROOT\" fetch origin main && git -C \"$REPO_ROOT\" worktree add -b \"$WT_BRANCH\" \"$WT_PATH\" origin/main"
  echo "    cd \"$WT_PATH\" && node scripts/session-lease.js claim"
  echo "  The next sweep in that worktree is clear: it has its own lease, and task claims are advisory there."
fi

echo "=== Coordination sweep complete ==="
exit 0
