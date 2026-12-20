# CodeRabbit Operator Guide (`IgorGanapolsky/ThumbGate`)

Concise operating contract for CodeRabbit on this public repository under the **$0 extra-spend** policy.

## Active `.coderabbit.yaml` Contract (Schema V2)

Validated against `https://coderabbit.ai/integrations/schema.v2.json`:

| Setting | Value | Purpose |
| --- | --- | --- |
| `reviews.profile` | `chill` | High-signal bug, security, test, and workflow findings only (paired with `REVIEW.md` and `path_instructions`). |
| `reviews.request_changes_workflow` | `false` | Advisory review threads; `ship-gate.yml` still blocks auto-merge while any CodeRabbit thread is unresolved. |
| `reviews.auto_review.enabled` | `true` | Automatically reviews non-draft PRs targeting `main` (skipping `chore(release)`). |
| `reviews.auto_review.auto_incremental_review` | `true` | Automatically re-reviews each subsequent push without manual `@coderabbitai review` babysitting. |
| `reviews.auto_review.auto_pause_after_reviewed_commits` | `0` | Disables the default 5-push auto-pause so active PRs do not silently pause and require `@coderabbitai resume`. |
| `reviews.auto_review.drafts` | `false` | Keeps work-in-progress draft PRs from consuming the free OSS hourly review allowance. |
| `reviews.finishing_touches.autofix.enabled` | `true` | Keeps **one-off** `Fix comments` available (`@coderabbitai fix comments` or review-comment checkbox). |
| `reviews.path_filters` | Excludes lockfile, changelog, skills, changesets | Prevents review noise on `!**/package-lock.json`, `!CHANGELOG.md`, `!.agents/skills/**`, `!.changeset/**`. |
| `reviews.path_instructions` | `**/*.js`, `skills/**`, `tests/**`, `.github/workflows/**`, `public/**` | Focuses reviews on bugs, security/bypassed blocking gates (aligned with `REVIEW.md`), skill-vs-gate contradictions, weak mocks, unpinned workflow actions, and pricing/claim truth. |
| `chat.auto_reply` | `true` | Allows direct replies inside CodeRabbit review threads without extra mentions. |
| `knowledge_base.{learnings,issues,pull_requests}.scope` | `local` | Keeps review learnings and issue/PR context repo-local (omits deprecated `opt_out`; `reviews.pre_merge_checks` stays omitted). |

> **Schema note:** `.coderabbit.yaml` uses V2 keys (`auto_incremental_review`, `auto_pause_after_reviewed_commits`). Do not mix V3 keys (`incremental_review`, `pause_after_reviewed_commits`) into a V2 config.

## What Is Included Free vs. What Requires Paid Entitlement

Verified against official CodeRabbit docs and live personal account settings (inspected 2026-12-19):

1. **Automatic & incremental PR reviews (Included free for public OSS):**
   - Runs automatically on non-draft PRs to `main` within the free OSS rate limit (observed: **1 included review per hour**).
   - Automatic incremental reviews do **not** enable ongoing Autofix; they only keep reviews running on new pushes.
   - Because `auto_pause_after_reviewed_commits: 0` disables auto-pausing, batch local commits before pushing to avoid exhausting the hourly OSS allowance prematurely.
2. **One-off `Fix comments` (Free initial repair turn only):**
   - Controlled by `reviews.finishing_touches.autofix.enabled: true`.
   - Trigger with `@coderabbitai fix comments` (direct commit to PR branch), `@coderabbitai fix comments stacked pr`, or the **Fix comments** checkbox on the latest CodeRabbit review comment.
   - Per CodeRabbit access-and-billing docs, the **initial** Fix comments repair turn is free; follow-up steering or revision turns on the same task require metered Agent credits and are refused while metered billing is disabled.
3. **Ongoing `Autofix` (formerly Autopilot) & standing `PR Automations` (Not enabled — paid/metered):**
   - There is **no** `.coderabbit.yaml` key to enable ongoing standing Autofix.
   - Standing `Auto-fix PRs` rules in CodeRabbit Triage (`PR Automations`) require an active **Team plan or higher** (or active pay-per-review plan) plus Coding Agent access, and consume metered Agent credits (estimated 1–2 credits per repair at $1/credit).
   - Current repository account posture: no active paid plan, no active usage-based reviews, and no active metered `CodeRabbit Agent` billing (`0` saved PR Automations; Triage reports `"New Triage actions require an active Team plan or higher"`).
   - Do **not** upgrade plans, activate paid Agent usage, or enable usage-based overages.

## Troubleshooting: Two Distinct PR UI Signals

Do not conflate these two separate messages seen on PRs:

| Signal | Root Cause | Action |
| --- | --- | --- |
| **Stale GitHub checkbox rejected** | CodeRabbit checkboxes embed a revision-bound `checkboxId`. Checking a box on an older/superseded comment after a new push or concurrent comment update fails validation. | Refresh the PR page and use the **latest** CodeRabbit review comment, or post `@coderabbitai fix comments` / `@coderabbitai review` as a new PR comment. **Not a billing issue.** |
| **`Verify needs a billing update` / `Verify is unavailable`** | CodeRabbit **Verify** (cloud PR test execution, ~4–6 Agent credits/run) requires active metered `CodeRabbit Agent` billing after trial. Expected while metered Agent usage is disabled. | Ignore the Verify banner; do **not** enable paid billing. Free OSS PR reviews and one-off initial `Fix comments` turns are unaffected. |

## Reusing Existing Zero-Spend Repair & Protection Workflows

Instead of paid CodeRabbit standing Autofix or Verify:

- **PR hygiene & branch updates:** `.github/workflows/pr-stale-sweeper.yml` (`Stale PR Steward`, `scripts/pr-manager.js --sweep-stale`) runs hourly to keep open branches synced with `main`, label `needs-fix` / `needs-rebase` / `stale`, and re-dispatch `ship-gate.yml`.
- **Deterministic self-healing repairs (manual `workflow_dispatch`):** `.github/workflows/self-healing-auto-fix.yml` and `.github/workflows/self-healing-monitor.yml` (`scripts/self-heal.js`, `scripts/self-healing-check.js`) run repo-local remediation on demand without external AI spend.
- **CI & merge governance:** `.github/workflows/ci.yml` (`CI full suite`) and `.github/workflows/ship-gate.yml` (`config/ship-policy.json`) enforce tests and require zero open review threads before merge. Never enable `reviews.auto_approvals` or bypass repository rulesets.

## Verification

Run the schema and contract checks locally before opening or updating a PR:

```bash
node --test tests/coderabbit-config.test.js tests/workflow-contract.test.js
```
