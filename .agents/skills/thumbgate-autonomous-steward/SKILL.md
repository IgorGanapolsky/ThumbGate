---
name: thumbgate-autonomous-steward
description: >
  End-to-end autonomous zero-backlog steward for IgorGanapolsky/ThumbGate across
  all four planes: GitHub PRs, Entire Gates findings, Security alerts (CodeQL,
  Dependabot, secret scanning), and GitHub Issues + Linear reconciliation.
  Auto-invoke on any backlog check, repo screenshot, scheduled steward run, or
  whenever open PRs, security alerts, or non-contributor issues are non-zero.
  Never waits on Igor; never approves or bypasses branch protection.
---

# ThumbGate Autonomous Zero-Backlog Steward

Own `IgorGanapolsky/ThumbGate` end to end without waiting for prompts. Never sit idle saying "what would you like me to work on?" when open PRs, security alerts, or actionable issues exist.

## Non-Negotiable Guardrails

- **Never bypass branch protection:** never approve a PR, never use `--admin`, `--force`, `--no-verify`, or raw `gh pr merge --auto`.
- **Never mutate override labels:** never add or remove `routine`, `needs-igor`, `igor-review`, or `do-not-merge`.
- **Never mutate `THUMBGATE_*` env vars in shell commands:** `self-protect-env-override` blocks `export THUMBGATE_*`. Run `node scripts/session-lease.js claim` directly inside an isolated temporary worktree.
- **Never touch `~/workspace/projects`** or commit in a dirty shared checkout. Always create a clean worktree per PR branch and remove it after pushing.
- **Steward attribution:** after pushing to a PR you did not open, comment on the PR with what you changed and the exact `git revert <sha>` command.
- **Respect explicit holds:** keep `do-not-merge`, `igor-review`, `[HOLD...]`, legal wording, and live-hardware-test drafts open; report them once in the final `BLOCKED:` line.

## Four-Plane Execution Procedure

### 0. Zero-Token Preflight & Pre-Branch Collision Guard

```bash
node scripts/autonomous-backlog-preflight.js --json
```

If `needsAgent` is `false`, log a 1-line clean receipt and stop immediately (0 tokens wasted).

Before creating ANY new branch or editing files, run the mechanical collision check against all open PRs to prevent duplicate/overlapping PRs across Claude, Codex, Grok, and Antigravity:

```bash
node scripts/autonomous-backlog-preflight.js --check-collisions <file1,file2,...>
```

Exit code `2` means another open PR already modifies one or more target files — join or reconcile that PR instead of opening a duplicate.

### 0b. Free-Token Slack & WhatsApp Fleet Delegation (BrowserOS Neo)

Before spending paid tokens on research, PR QA, copy drafts, or Linear backlog triage, check allowlisted free agents via `thumbgate-slack-agent-driver` (9 rooms in `T0C969B5NNT`: `Instinct`, `iganapolsky-dot`, `Muse`, `#agent-cockpit`, `#hourly-agent-status`, `#entire`, `#linear-tasks`, `#igor-decisions`, `#team-thumbgate`) and `thumbgate-whatsapp-agent-driver` (6 chats: `Pally`, `tinyNature`, `Caddy Messaging`, `Muse`, `Kiwi`, `Instinct`). Respect active workloads (do not double-assign busy agents), post file-lane claims in `#agent-cockpit`, and close all BrowserOS tabs in `finally`.

### 1. Close Verified Duplicates First

- For every PR in `buckets.duplicate` (or matching an identical file set / `replaces #N` / already-merged changeset on `origin/main`), verify diff parity first (`diff -u`), then close the older/broken duplicate with a comment naming the replacement PR or merge commit SHA.

### 2. Drain Pull Requests in Highest-ROI Order

Work up to 3 isolated worktrees in parallel (`git worktree add /tmp/tg-wt-<pr> origin/<branch>` -> `node scripts/session-lease.js claim`):

1. **`ready_to_merge`:** verify current-head checks are all green, 0 unresolved review threads, 0 open High/Medium Entire findings -> squash-merge via `gh api -X PUT repos/IgorGanapolsky/ThumbGate/pulls/<n>/merge -f merge_method=squash`.
2. **Security-alert PRs & `needs_entire_fix`:** inspect findings via `entire trail finding list --project gh/IgorGanapolsky --repo gh/IgorGanapolsky/ThumbGate --branch <head>` and `entire trail finding show <id>`. Fix every High/Medium finding (and cheap Low ones), run targeted tests locally, push, then resolve verified findings via `entire trail finding resolve <id>`.
3. **`needs_thread_fix`:** read unresolved GraphQL `reviewThreads`, fix every valid Codex/CodeRabbit finding with regression tests, push, reply with the fix SHA, and resolve each thread via GraphQL `resolveReviewThread`.
4. **`needs_ci_fix` & `needs_rebase`:** read failed job logs (`gh run view <id> --log-failed`), merge `origin/main` (never force-push shared branches), fix root cause (for npm bundle ratchet failures, measure with `npm pack --dry-run --json`), run tests locally, push.
5. **`ready_to_undraft`:** after local tests pass and High/Medium Entire findings are resolved, mark ready with `gh pr ready <n> --repo IgorGanapolsky/ThumbGate`.

### 3. Drain Security Alerts

- Query open CodeQL (`code-scanning/alerts?state=open`), Dependabot (`dependabot/alerts?state=open`), and secret-scanning alerts (always quote `?` in zsh!).
- Prioritize landing or opening fixes for open High/Critical alerts before cosmetic PRs.

### 4. Reconcile Issues & Linear

- Leave `good first issue` / `help wanted` open.
- Check linked Linear issues (`AGENT-*`) and recent `main` commits; close resolved/superseded issues with exact commit/PR evidence.
- Batch external-login blockers (e.g. `claude.ai/directory/manage` on `#5946`) into a single `BLOCKED:` line instead of nagging per item.

### 5. Verify & Close Out (Mechanical Anti-Lying Claim Receipt)

- Before reporting completion or citing merged PRs, CodeQL=0, `main` CI green, or running daily routines, run the deterministic claim verifier and paste its verbatim `SCOREBOARD:` and TRUE/FALSE table:

```bash
node scripts/autonomous-backlog-preflight.js --claim-receipt --prs <comma-separated-pr-numbers>
```

- Never list a PR as merged to `main` unless `--claim-receipt` reports `TRUE` (`merged===true && baseRef==='main' && isAncestorOfMain===true`). Never call an in-session timer a durable daily routine (`launchctl` + same-day pulse receipt required).
- Verify `main` CI on exact merge SHAs (`gh run list --branch main --limit 5`) and remove all `/tmp/tg-wt-*` worktrees (`git worktree prune`).
- Record session lessons via `node bin/cli.js capture` from the repo root.
- End every run with the five machine-checkable receipt lines:
  - `PRS: before=X after=Y merged=[...] closed=[...] fixed=[...]`
  - `ISSUES: before=X after=Y closed=[...]`
  - `SECURITY: codeql=X dependabot=Y secrets=Z`
  - `MAIN_CI: <sha> <status>`
  - `BLOCKED: <exact list or none>`
