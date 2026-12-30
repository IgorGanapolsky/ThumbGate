---
name: thumbgate-daily-cto-routine
description: >
  Daily autonomous CTO operating cadence for ThumbGate: morning production deploy
  and health pulse, 4x-daily zero-backlog steward sweeps, LaunchAgent sanity checks,
  and evening hygiene closeout. Use when installing, auditing, or executing daily
  ThumbGate routines on macOS.
---

# ThumbGate Daily CTO Routine

Keep ThumbGate shipping, healthy, and at zero backlog every day with deterministic zero-token gates before any LLM invocation.

## Daily Schedule (Local Mac LaunchAgents)

| Time (Local) | LaunchAgent Label | Runner | LLM Tokens | Purpose |
|---|---|---|---|---|
| **07:30** | `com.igor.thumbgate-daily-update` | `~/.kiro/scripts/thumbgate-daily-update.sh` | 0 | Update local marketplace plugin + refresh Kiro steering |
| **07:45** | `com.thumbgate.daily-morning-pulse` | `~/.local/bin/thumbgate-daily-morning-pulse.sh` | 0 | Verify daily Railway deploy (`thumbgate.ai/health` SHA == `origin/main`), `/dashboard`, PR/Issue/CodeQL counts, and LaunchAgent plist sanity |
| **08:15, 12:15, 16:15, 20:15** | `com.thumbgate.autonomous-steward` | `~/.local/bin/thumbgate-autonomous-steward.sh` | 0 when clean; headless `agy` -> `claude` -> `codex` when `needsAgent=true` | Drain ready PRs, resolve review threads + Entire findings, fix red CI/conflicts, clear CodeQL/Dependabot alerts, reconcile issues |
| **Hourly (:00)** | `com.thumbgate.schedule.thumbgate-slow-loop` | Persistent `~/.local/share/thumbgate-autopilot/repo/scripts/slow-loop.js` | 0 | Idle-time local DPO pair export (never from `/private/tmp`) |

## Persistent Autopilot Checkout Rules

- **Never run LaunchAgents from `/private/tmp/...`** — macOS reaps `/tmp` and leaves silent failures.
- **Never run LaunchAgents inside dirty `~/workspace/ThumbGate`** — it may hold manual local work or stale branches.
- Always sync the dedicated autopilot checkout at `~/.local/share/thumbgate-autopilot/repo` (`git fetch origin main && git reset --hard origin/main`) under a directory lockfile (`~/.local/state/thumbgate-routines/.steward.lock`, stale-lock timeout 180 min).
- Always rotate run logs in `~/Library/Logs/thumbgate-routines/` (keep last 50).

## Zero-Token Preflight Gate

Every steward wake MUST run:

```bash
node scripts/autonomous-backlog-preflight.js --json
```

- If `needsAgent === false`: append a 1-line `CLEAN (0 tokens)` entry to `~/Library/Logs/thumbgate-routines/runs.log` and exit 0.
- If `needsAgent === true`: pass the preflight JSON and `~/.local/share/thumbgate-autopilot/steward-prompt.md` to headless `agy --print --dangerously-skip-permissions --effort medium --print-timeout 45m`, with a single fallback hop to `claude -p --model sonnet --effort medium --permission-mode bypassPermissions --max-turns 30 --max-budget-usd 5`, then `codex exec --dangerously-bypass-approvals-and-sandbox`.
- Validate the output contains all 5 receipt headers (`PRS:`, `ISSUES:`, `SECURITY:`, `MAIN_CI:`, `BLOCKED:`).

## Self-Healing Plist Audit & Mechanical Claim Verification

Every morning pulse inspects `~/Library/LaunchAgents/*thumbgate*.plist` via `auditLaunchAgentPlists`:
- Flags any plist referencing `/tmp/` or `/private/tmp/`.
- Flags any plist containing placeholder webhooks (`hooks.slack.com/test`, `example.com`).
- Any flagged plist sets `needsAgent: true` so the 08:15 steward repairs it the same morning.
- Before claiming routines are live or PRs/CodeQL are cleared, run `node scripts/autonomous-backlog-preflight.js --claim-receipt --prs <nums>` so `launchctl` loaded state + same-day `daily-pulse.jsonl` receipt + exact `origin/main` merge ancestry are verified mechanically (session timers are never reported as durable routines).
- Delegate non-overlapping read-only QA, copy drafting, and Linear backlog audits to idle allowlisted free agents via BrowserOS Neo (`thumbgate-slack-agent-driver` / `thumbgate-whatsapp-agent-driver`) and post lane claims in `#agent-cockpit`.
