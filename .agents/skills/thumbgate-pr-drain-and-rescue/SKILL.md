---
name: thumbgate-pr-drain-and-rescue
description: Autonomous PR drain and hung-CI rescue routine for IgorGanapolsky/ThumbGate. Classifies every open PR in one GraphQL call, merges green PRs, undrafts idle green drafts, rescues hung CI shards, closes confirmed duplicates and 5-day stale conflicts, and never bypasses branch protection.
---

# ThumbGate PR drain and rescue

## 1. Run deterministic triage

```bash
node scripts/pr-drain-triage.js
```

## 2. Execute each bucket in order

1. **`MERGE_READY`:** verify `0` unresolved review threads, `0` Entire Trail findings (`entire trail finding list --project gh/IgorGanapolsky --repo gh/IgorGanapolsky/ThumbGate --branch <branch>`), `reviewDecision` not `REVIEW_REQUIRED`/`CHANGES_REQUESTED`, `mergeStateStatus` not `BLOCKED`, and `0` open stacked child PRs (`gh pr list --base <branch> --state open`). Merge cleanly with `gh pr merge <N> --repo IgorGanapolsky/ThumbGate --squash` (omit `--delete-branch`; delete merged branches separately only after approval, live safety checks, and logging the branch head SHA per `AGENTS.md`). Never use `--admin`, `--force`, or PR approvals.
2. **`GREEN_IDLE_DRAFT` (idle >= 2h, `CI full suite` green, 0 threads):** verify 0 Entire findings, 0 stacked children, no review blocker, and no safety-gate weakening. Mark ready (`gh pr ready <N>`), then rerun `node scripts/pr-drain-triage.js`, wait for all required checks (including `Entire Gates`) to reach terminal green, and re-verify 0 unresolved threads and 0 Entire findings before merging under step 1 (`MERGE_READY`).
3. **`HUNG_CI_RESCUE` (check `in_progress` >= 45m):** cancel the stuck workflow run (`gh run cancel <run-id>`) and re-run (`gh run rerun <run-id>`).
4. **Superseded or `STALE_5D`:** verify the feature is already on `origin/main` (cite exact merge commit SHAs) or conflicting >= 5 days, then close with a factual comment.
5. **`HELD` (`do-not-merge`, `igor-review`, `HOLD`, `awaits live`):** leave untouched and report once.

## 3. Close with live truth receipt

```bash
node scripts/autonomous-backlog-preflight.js --claim-receipt
```

Paste the verbatim TRUE/FALSE table first in every report.
