---
name: thumbgate-autonomous-routine-loop
description: Zero-prompt autonomous steward routine for ThumbGate. Runs Actions queue reaping, verbatim claim-receipt verification, safe merged-worktree pruning, and ready-PR landing without branch-protection bypasses.
---

# ThumbGate Autonomous Routine Loop

Use this skill for continuous, zero-prompt repository stewardship across active coding sessions and scheduled sweeps.

## Single-Command Sweep

```bash
npm run autopilot:sweep
# Include active PR numbers and clean up merged rescue worktrees:
node scripts/autonomous-routine.js --prs 7061,7047,7025 --prune-worktrees
```

## Routine Loop Steps

1. **Reap superseded CI runs:** Runs `scripts/actions-queue-reaper.js --apply` so older `main` push runs never starve PR CI runners.
2. **Refresh verifiable scoreboard:** Runs `scripts/autonomous-backlog-preflight.js --claim-receipt` (GraphQL-accelerated with 75s budget) and persists `~/.local/state/thumbgate-routines/last-claim-receipt.json`.
3. **Prune disposable rescue worktrees:** Scans `git worktree list --porcelain` for `/tmp/tg-wt-fix-<N>` directories. Only clean worktrees whose PR `#N` is `MERGED` or `CLOSED` are removed; dirty or open worktrees are always preserved.
4. **Land terminal-green ready PRs:** For any ready PR with `CI full suite: SUCCESS`, `0` unresolved review threads, `0` open High/Medium Entire findings, `0` stacked children, and neither `do-not-merge` nor `igor-review` label, squash-merge via `gh pr merge <N> --squash` (never `--admin`, never `--delete-branch`).
5. **Log pulse artifact:** Appends a compact JSONL entry to `~/.local/state/thumbgate-routines/autonomous-routine.jsonl`.

## Scheduling in Active Sessions

Schedule a recurring 15-minute sweep via the session scheduler (`*/15 * * * *`) to keep draining PRs and security alerts without human nudges. Do not write to `~/Library/LaunchAgents/` without an explicit owner `override tg-sec-persistence`.
