---
name: thumbgate-pr-thread-finisher
description: Autonomously finish idle ready PRs blocked on merge conflicts or unresolved Codex/CodeRabbit review threads without force-pushing or bypassing branch protection.
---

# ThumbGate PR thread finisher

## 1. Pick an idle, unclaimed ready PR

1. Run `node scripts/actions-queue-reaper.js --json` to list `threadOnlyBlockers` and `conflictingReady`.
2. Check `~/Documents/AI-Agent-Sync/Agent-Jobs/running/` (Fleet Coordination Contract) and PR `updatedAt` so you never collide with a live agent session.
3. Prefer ready PRs whose `files` do not require re-stamping a missing EGM design doc.

## 2. Merge `origin/main` cleanly in an isolated worktree

Never use `--force` or `git push --force` on a PR branch, and never reset an existing local branch ref without inspecting it for unpushed commits first.

```bash
git fetch origin main <branch> --quiet
# Preserve any unpushed local commits before starting a rescue
git log --oneline origin/<branch>..<branch> 2>/dev/null || true
git worktree add -b rescue-pr-<N> /tmp/tg-wt-fix-<N> origin/<branch>
cd /tmp/tg-wt-fix-<N>
git merge --no-edit origin/main
# Push cleanly to the PR head branch without resetting local refs:
# git push origin HEAD:refs/heads/<branch>
```

Resolve any conflicts faithfully (preserving both the PR's intent and `main`'s newer tests/budgets).

## 3. Fix every unresolved review thread with regression tests

1. Read the full body of every unresolved thread via GraphQL.
2. Implement the real fix (never silence or bypass checks) and add a regression test covering each finding.
3. Run covering tests, `node scripts/egm-preflight.js --base origin/main --head HEAD`, `node scripts/codeql-preflight.js --base origin/main --head HEAD`, and `node scripts/pr-size-check.js --base origin/main --head HEAD`.
4. Commit, push cleanly through `pre-push` (never `--no-verify`), reply to and resolve each addressed thread with the exact commit SHA.
5. Remove `/tmp/tg-wt-fix-<N>` after the PR merges.
