---
name: thumbgate-actions-queue-reaper
description: Relieve GitHub Actions runner saturation on IgorGanapolsky/ThumbGate by cancelling superseded main CI runs and surfacing ready PRs stuck only on Entire Gates so they can be verified and merged cleanly.
---

# ThumbGate Actions queue reaper

## 1. Inspect queue and stalled ready PRs (read-only)

```bash
node scripts/actions-queue-reaper.js
```

## 2. Free superseded `main` CI runners

Cancels ONLY `in_progress`/`queued` `ci.yml` runs on `main` whose `headSha` is older than current `origin/main` tip:

```bash
node scripts/actions-queue-reaper.js --apply
```

Never cancel the current `origin/main` tip CI run and never modify protected workflows without Elephant-Goldfish design review.

## 3. Merge verified green PRs waiting only on `Entire Gates`

For each PR in `readyWaitingOnEntire`:
1. Confirm `0` open stacked child PRs: `gh pr list --repo IgorGanapolsky/ThumbGate --base <branch> --state open --json number --jq length`.
2. Confirm `0` Entire Trail findings: `ENTIRE_CONNECT_TIMEOUT_SECONDS=15 entire trail finding list --project gh/IgorGanapolsky --repo gh/IgorGanapolsky/ThumbGate --branch <branch>` returns `No findings found.`.
3. Confirm `design-review`, `pr-size`, and `CI full suite` are all `SUCCESS`, `0` failures, `0` unresolved threads, and no hold label (`do-not-merge`, `igor-review`).
4. Squash-merge cleanly (never `--admin`, never `--force`, never `--delete-branch`):
   ```bash
   gh pr merge <N> --repo IgorGanapolsky/ThumbGate --squash
   ```
5. Close with `node scripts/autonomous-backlog-preflight.js --claim-receipt`.
