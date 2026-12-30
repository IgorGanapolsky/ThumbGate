# GitHub Actions Group Dependency Bump (PR #7059)

- **Owner:** Igor Ganapolsky / ThumbGate release engineering
- **Date:** 2026-12-30
- **PR:** `#7059` (`dependabot/github_actions/github-actions-542d1e8381`)

## Problem

Dependabot opened PR `#7059` to bump five GitHub Actions across 50 workflow files in `.github/workflows/`. Leaving `#7059` unmerged keeps 46 workflows on older `actions/setup-node` `v7.1.0` (with older `undici` `6.29.0` and Node manifest rate-limit bugs), leaves four scheduled/verification workflows (`design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml`, and `proofs.yml`) on unpinned mutable `@v4` tags, and leaves `SonarSource/sonarqube-scan-action`, `anthropics/claude-code-action`, and `getsentry/action-release` behind upstream releases.

Two repository governance gates apply to this change:

1. **Elephant-Goldfish Model (EGM) design review (`config/design-review-policy.json`, vendored at `vendor/elephant-goldfish-model`):** In EGM, the author ("Elephant") writes a design document and three independent fresh subagents ("Goldfish" — `comprehension`, `adversarial`, and `readiness`) review it without conversation history, each issuing a `GO` (`blockers: 0`) verdict before `scripts/design-review-gate.js` stamps the document. PR `#7059` triggers this gate for two independent reasons:
   - **Threshold trigger (`minChangedLines: 20`):** 18 of the 50 touched workflows match protected `billing`, `release`, or `gate-logic` globs in `config/design-review-policy.json`.
   - **Zero-threshold trigger (`zeroThreshold`):** `.github/workflows/design-review.yml` and `.github/workflows/ship-gate.yml` require EGM review for any edit of even 1 line.
2. **Ship pipeline policy (`config/ship-policy.json`):** `.github/workflows/**` is listed in `humanReviewPaths` and 50+ files exceed `autoMerge.maxFiles: 40`, so `ship-gate.yml` labels `#7059` with `needs-igor` instead of auto-merging.

In addition, three unit-test assertions (`tests/deployment.test.js:1249` and `tests/sonarcloud-workflow.test.js:40,61`) hardcode `SonarSource/sonarqube-scan-action` to `v8\.\d+\.\d+` and fail when Dependabot advances `.github/workflows/sonarcloud.yml` to `v9.0.0`. Dependabot's raw PR also introduced unpinned `@v7` tags in the four `@v4` workflows instead of 40-character commit SHAs and did not account for `actions/setup-node`'s `v6+` default `package-manager-cache` behavior change.

## Goals & Non-Goals

### Goals
- Pin all five actions updated by PR `#7059` to verified 40-character immutable commit SHAs with trailing `# vX.Y.Z` (or `# v3` for `getsentry/action-release`) version comments across all 50 touched workflows.
- Mitigate the `v4 -> v7` `actions/setup-node` auto-cache breaking change in `design-drift.yml`, `eval-second-family.yml`, and `learning-benchmark.yml` by setting `package-manager-cache: false`.
- Tighten SonarCloud contract tests (`tests/deployment.test.js:1249`, `tests/sonarcloud-workflow.test.js:40,61`) to strictly require 40-character commit SHAs while accepting `v[89]\.\d+\.\d+`.
- Satisfy `design-review.yml` with three real Goldfish reviews and a valid EGM stamp without weakening any branch-protection or policy rule.

### Non-Goals
- Refactoring or pinning pre-existing third-party references outside this Dependabot group, specifically:
  - `tesslio/publish@main` in `.github/workflows/publish-tessl.yml` (covered by `tests/deployment.test.js:1368`; tracked separately as pre-existing supply-chain tech debt),
  - `makarius/isabelle:Isabelle2025` Docker image tag (`.github/workflows/proofs.yml:31`), and
  - `curl ... elan/master/elan-init.sh` (`.github/workflows/proofs.yml:41`).
- Changing workflow permissions, triggers, schedules, concurrency groups, secrets, or Node versions.

## Plan

### 1. Verified Action Transitions (All 5 Actions, 50 Workflows)

Every commit SHA below was resolved directly against the upstream GitHub tag ref (`gh api repos/<owner>/<repo>/git/ref/tags/<tag>`, dereferencing annotated tag objects to the target commit SHA) and audited against upstream release notes:

| Action | From -> To | Verified 40-char Commit SHA & Comment | Touched Workflows (Protected vs Other) | Upstream Release & Compatibility Audit |
|---|---|---|---|---|
| `actions/checkout` | `@v4` -> `v7.0.1` | `3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1` | 4 non-protected (`design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml`, `proofs.yml`) | [v7.0.1](https://github.com/actions/checkout/releases/tag/v7.0.1) (2026-07-20). `v4 -> v7` moves to Node 24 runner runtime (supported on `ubuntu-latest`) and stores persisted credentials in `$RUNNER_TEMP` external git config rather than `.git/config`; compatible with `learning-benchmark.yml`'s `git fetch`/`git push origin benchmark-history`. The other 46 workflows already run this exact SHA. |
| `actions/setup-node` | `v7.1.0` (`949feb2413`) -> `v7.2.0` (55 steps, 46 files); `@v4` -> `v7.2.0` (3 steps, 3 files) | `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0` | 49 total: **17 protected** (all protected files below except `sentry-release.yml`) + **32 non-protected** (including `design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml`) | [v7.2.0](https://github.com/actions/setup-node/releases/tag/v7.2.0) (2026-12-02). Fixes GitHub API rate limits on Node manifest lookup, excludes prereleases for `latest`/`current`/`node`, adds `allow-alpha`, and performs a routine patch bump of internal `undici` (`6.29.0 -> 6.29.1`). For the 3 workflows jumping `v4 -> v7`, `setup-node` v6+ enables `package-manager-cache` automatically whenever a lockfile is present — mitigated below by adding `package-manager-cache: false`. |
| `SonarSource/sonarqube-scan-action` | `v8.5.1` (`70bad23216`) -> `v9.0.0` | `df8fcbf68e4d0aa897a60b23717c13dec6bfe079 # v9.0.0` | 1 non-protected (`.github/workflows/sonarcloud.yml`, 2 steps: PR/tag scan + default-branch refresh) | [v9.0.0](https://github.com/SonarSource/sonarqube-scan-action/releases/tag/v9.0.0) (2026-12-16). Sole breaking change (`SQSCANGHA-211`, PR #320) removes the Windows `unzip` dependency; also fixes GPG socket path limit (`SQSCANGHA-207`) and updates `rollup` to `v4.68.7`. `sonarcloud.yml` runs exclusively on `ubuntu-latest`, preserving `args:`, coverage paths (`coverage/lcov.info`, `coverage/python-coverage.xml`), and `.scannerwork/report-task.txt` handoff to `SonarSource/sonarqube-quality-gate-action@7a5fffe8e523c40e0c740b6bc2712ab503e52efa # v1.2.1`. |
| `anthropics/claude-code-action` | `v1.0.296` (`d305b0f28a`) -> `v1.0.298` | `bbf0250c9672175517039bce8e01e0ec1dfc7b23 # v1.0.298` | 1 non-protected (`.github/workflows/claude-code-review.yml`) | [v1.0.298](https://github.com/anthropics/claude-code-action/releases/tag/v1.0.298) (2026-12-12). 5 commits: bumps Claude Code to `2.1.345`, adds approvals policy, safer base-branch config restore, `gh.sh` flag validation, rendered HTML prompt building. No breaking input changes. |
| `getsentry/action-release` | `v3.9.1` (`2e505a70ff`) -> `v3.9.2` | `83a53cd388fe80bdcb17f99958e3639774b6df01 # v3` | 1 protected (`.github/workflows/sentry-release.yml`) | [v3.9.2](https://github.com/getsentry/action-release/releases/tag/v3.9.2) (2026-12-10). 6 commits: bumps Node to `24.24.0`, bumps `cross-spawn` `7.0.6 -> 7.1.2`, doc snippet update. Retains `# v3` inline tag comment to stay consistent with `tests/deployment.test.js:1533`. |

### 2. Exact Changes in the 4 Newly-Pinned Workflows and 18 Protected Workflows

- **Four previously unpinned `@v4` workflows (all non-protected):**
  - `.github/workflows/design-drift.yml` (weekly Monday cron + `workflow_dispatch`): pins `actions/checkout` (`@v4 -> 3d3c42e... # v7.0.1`) and `actions/setup-node` (`@v4 -> 8fccf15... # v7.2.0`), and sets `package-manager-cache: false` (workflow never runs `npm ci`, avoiding unnecessary cache restore/save and cache-service failure risk).
  - `.github/workflows/eval-second-family.yml` (weekly Monday cron + `workflow_dispatch`): pins `actions/checkout` and `actions/setup-node` to the same SHAs and sets `package-manager-cache: false` (workflow never runs `npm ci`).
  - `.github/workflows/learning-benchmark.yml` (daily cron + `workflow_dispatch`): pins `actions/checkout` and `actions/setup-node` to the same SHAs and sets `package-manager-cache: false` because step 5 replaces the working tree with the orphan `benchmark-history` branch (`git checkout -B benchmark-history` / `git rm -rf .`), deleting `package-lock.json` before `setup-node`'s post-job cache-save hook runs.
  - `.github/workflows/proofs.yml` (`pull_request` on proof paths + `workflow_dispatch`): pins `actions/checkout` in the `isabelle` job (`@v4 -> 3d3c42e... # v7.0.1`) and aligns the `lean` job's existing `3d3c42e...` inline comment from `# v7` to `# v7.0.1` so Dependabot tracks both steps uniformly. (`proofs.yml` does not use `actions/setup-node`.)
- **Eighteen protected workflows (`billing`, `release`, `gate-logic`):**
  - 17 of the 18 protected workflows change **only** `actions/setup-node` from `949feb2413... # v7.1.0` to `8fccf151e3... # v7.2.0` (a minor version bump within `v7`).
  - The 18th protected workflow (`.github/workflows/sentry-release.yml`) changes **only** `getsentry/action-release` from `2e505a70ff... # v3` (`v3.9.1`) to `83a53cd388... # v3` (`v3.9.2`, a patch bump within `v3`).
  - Zero permission, trigger, concurrency, secret, or step-input changes occur in any of the 18 protected workflows.

### 3. Inline Version-Comment Convention & Contract Test Tightening

ThumbGate workflows follow Dependabot's standard SHA-pin format `uses: <owner>/<repo>@<40-hex-sha> # <tag>` (e.g. `# v9.0.0`, `# v7.2.0`, `# v7.0.1`, `# v3`) so Dependabot and static contract tests can read the human version while GitHub Actions executes an immutable commit SHA.

Update all three SonarCloud assertions to match `v[89]\.\d+\.\d+` AND strictly enforce a 40-character commit SHA (dropping the legacy unpinned `v[89]\.\d+\.\d+|` branch that previously allowed unpinned tags):
- `tests/deployment.test.js:1249` (`pullRequestScanStep`): `/uses:\s*SonarSource\/sonarqube-scan-action@[0-9a-f]{40} # v[89]\.\d+\.\d+(?=\s|$)/`
- `tests/sonarcloud-workflow.test.js:40` (`scanSection`): `/uses:\s*SonarSource\/sonarqube-scan-action@[0-9a-f]{40} # v[89]\.\d+\.\d+(?=\s|$)/`
- `tests/sonarcloud-workflow.test.js:61` (`refreshSection`): `/uses:\s*SonarSource\/sonarqube-scan-action@[0-9a-f]{40} # v[89]\.\d+\.\d+/`

**Why `v[89]\.\d+\.\d+` instead of `v9\.\d+\.\d+`:** Accepting both `v8` and `v9` SHA pins allows an immediate single-action rollback of `.github/workflows/sonarcloud.yml` from `v9.0.0` back to `v8.5.1` (`70bad23216`) without also requiring test edits or risking red CI during an incident.

## Detailed Implementation Plan

1. **Verify upstream SHAs programmatically:**
   ```bash
   for spec in "actions/checkout v7.0.1" "actions/setup-node v7.2.0" "SonarSource/sonarqube-scan-action v9.0.0" "anthropics/claude-code-action v1.0.298" "getsentry/action-release v3.9.2"; do
     repo=${spec% *}; tag=${spec#* }
     gh api "repos/$repo/git/ref/tags/$tag" --jq '{repo: "'"$repo"'", tag: "'"$tag"'", type: .object.type, sha: .object.sha}'
   done
   ```
   (For annotated tags where `.object.type == "tag"`, dereference `repos/$repo/git/tags/<tag_sha>` to `.object.sha`.)
2. **Apply workflow & test changes in the `#7059` branch:**
   - Merge latest `origin/main` cleanly onto `dependabot/github_actions/github-actions-542d1e8381`.
   - Pin the 7 `@v7` lines across `design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml`, and `proofs.yml` to their verified 40-char SHAs, set `package-manager-cache: false` in the first three, and align `proofs.yml:38` to `# v7.0.1`.
   - Update `tests/deployment.test.js:1249` and `tests/sonarcloud-workflow.test.js:40,61` to require `@[0-9a-f]{40} # v[89]\.\d+\.\d+`.
3. **Run EGM Goldfish reviews and stamp the design document:**
   - Commit the design doc before each review round so every recorded `doc_sha256` exists in git history (`node scripts/design-review-gate.js hash docs/designs/2026-12-30-github-actions-group-bump-7059.md`).
   - Run fresh independent Goldfish subagents (`comprehension`, `adversarial`, then `readiness` last on the final doc SHA with the adversarial report).
   - Write the three reports to `docs/designs/reviews/2026-12-30-github-actions-group-bump-7059/{comprehension,adversarial,readiness}.md` with exact `doc_sha256` and `reviewer_run` IDs, each `verdict: GO` and `blockers: 0`.
   - Run `node scripts/design-review-gate.js stamp docs/designs/2026-12-30-github-actions-group-bump-7059.md --author-run <session-id>` and verify with `node scripts/design-review-gate.js check --base origin/main`.
   - Add `Design-Doc: docs/designs/2026-12-30-github-actions-group-bump-7059.md` on its own line in PR `#7059`'s description.
4. **Run local static, YAML, and contract-test verification before pushing:**
   - **All workflow YAML files (Ruby Psych + `js-yaml` via `scripts/pr-finish-check.js`):**
     `node scripts/pr-finish-check.js --base origin/main --head HEAD` (validates PR line ceiling `<= 1000`, workflow YAML syntax via Ruby Psych / `js-yaml`, CodeQL preflight on changed JS files, changeset check, package-budget receipt check, and EGM gate check).
   - **Deterministic unpinned-action scan across all 50 changed workflows:**
     Confirm zero changed `uses:` lines referencing the 5 updated actions lack a 40-character hex commit SHA:
     `git diff origin/main -- .github/workflows | grep -E '^\+.*uses:\s*(actions/checkout|actions/setup-node|SonarSource/sonarqube-scan-action|anthropics/claude-code-action|getsentry/action-release)@' | grep -vE '@[0-9a-f]{40}\b'` must return zero matches.
   - **Contract test suites:**
     - `node --test tests/sonarcloud-workflow.test.js` (verifies SonarCloud scan/refresh SHA pinning, quality-gate polling, and Python coverage wiring),
     - `node --test tests/glama-mcp-start-contract.test.js` (verifies `.github/workflows/mcp-registry-publish.yml` and MCP registry manifests stay intact after `setup-node` bump),
     - `node --test tests/ci-cd-hygiene-audit.test.js` (verifies GitHub Actions workflow schedules and CI/CD hygiene invariants),
     - `node --test tests/deployment.test.js` (validates `deploy-railway.yml`, `sentry-release.yml`, `publish-npm.yml`, `publish-claude-plugin.yml`, `publish-codex-plugin.yml`, `ci.yml`, `ship-gate.yml`, and `sonarcloud.yml`; note: `tests/deployment.test.js:759` uses GNU `date -d` and is verified on Ubuntu runners in `CI full suite`, while all non-GNU assertions run locally on macOS).
5. **Push to PR `#7059` (Dependabot branch handling):**
   - Push the verified commits directly to `origin/dependabot/github_actions/github-actions-542d1e8381`. Dependabot preserves user commits on its PR branch and does not force-push over them unless explicitly instructed with `@dependabot rebase` or `@dependabot recreate`. If GitHub rejects pushing to the Dependabot branch due to branch ownership, open a replacement PR from a `chore/actions-group-bump-7059` branch referencing `Replaces #7059` and close `#7059` only after the replacement lands.
6. **Runtime verification of non-PR-triggered workflows (post-merge / before next `v*` tag):**
   - `proofs.yml`, `ci.yml`, `design-review.yml`, and `ship-gate.yml` execute directly on PR `#7059` CI.
   - Because `sonarcloud.yml` (`push: tags: ['v*']` + `workflow_dispatch`), `design-drift.yml`, `eval-second-family.yml`, and `learning-benchmark.yml` (`schedule` + `workflow_dispatch`) do not run on `pull_request`, trigger one `gh workflow run` (`workflow_dispatch`) on `main` immediately after merge (starting with `sonarcloud.yml`, `design-drift.yml`, and `eval-second-family.yml`) to verify runtime execution of `sonarqube-scan-action@v9.0.0`, `actions/checkout@v7.0.1`, and `actions/setup-node@v7.2.0` before the next `v*` release tag or scheduled cron fires.

## Risks, Limits & Rollback

### Risks & Mitigations
- **Self-governing `zeroThreshold` meta-gates (`design-review.yml`, `ship-gate.yml`):** Both bump only `actions/setup-node` `v7.1.0 -> v7.2.0` and execute on PR `#7059` itself, proving they still pass before merge.
- **Billing & release workflows (16 other protected workflows):** 15 bump only `actions/setup-node` `v7.1.0 -> v7.2.0` and `sentry-release.yml` bumps `getsentry/action-release` `v3.9.1 -> v3.9.2`. No secrets, Stripe scripts, npm/plugin publish logic, or runner inputs change.
- **Non-PR-triggered workflows (`sonarcloud.yml`, `design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml`):** Mitigated by setting `package-manager-cache: false` on the three `v4 -> v7` `setup-node` workflows, auditing upstream release notes, and running `workflow_dispatch` verification immediately after merge.
- **Human-review / merge-gate behavior:** `ship-gate.yml` will classify `#7059` as `needs-igor` (due to `.github/workflows/**` in `humanReviewPaths` and >40 files). Merge only after terminal-green `CI full suite`, `design-review` PASS, `0` unresolved review threads, and `0` blocking Entire findings — never using `--admin` or bypassing branch protection.

### Rollback Plan
1. **Single-action rollback (preferred, minimal blast radius):** If any one action regresses post-merge, revert only that action's SHA pin:
   - Example (`SonarSource/sonarqube-scan-action` `v9.0.0 -> v8.5.1`): revert the 2 lines in `.github/workflows/sonarcloud.yml` back to `70bad232163b09d998ea0707ee80c0ec80798c16 # v8.5.1`. Because `sonarcloud.yml` is non-protected and tests accept `v[89]\.\d+\.\d+`, this ships cleanly without EGM or test edits.
   - Example (`actions/checkout` or `actions/setup-node` in a scheduled workflow): revert the single workflow file to its prior SHA.
2. **Meta-gate recovery (if `design-review.yml` or `ship-gate.yml` regresses):** Because `pull_request` workflows execute the PR head's YAML, a PR reverting `actions/setup-node` in `design-review.yml` / `ship-gate.yml` immediately restores working PR checks. If `main` push checks are broken and block PR merge, push an isolated single-action revert directly to `main` (hotfix path; `design-review.yml:72-82` automatically opens a tracking issue for retroactive EGM review).
3. **Full PR revert:** `git revert <merge-sha>` touches all 18 protected workflows and `zeroThreshold` gates, so a full revert PR requires an EGM doc/stamp or the direct `main` hotfix path above.

## Alternatives

- **Accept Dependabot's raw unpinned `@v7` tags in the 4 scheduled/proof workflows:** Rejected. Mutable major tags weaken supply-chain immutability relative to the SHA-pinned action lines in this PR and risk silent tag retargeting on workflows holding `contents: write` (`learning-benchmark.yml`).
- **Skip `SonarSource/sonarqube-scan-action` `v9.0.0` or split PR `#7059` into per-action PRs:** Rejected. Splitting Dependabot's grouped PR causes Dependabot to reopen the same grouped PR on the next schedule, and `v9.0.0`'s sole breaking change (`SQSCANGHA-211`) removes a Windows `unzip` dependency while `sonarcloud.yml` runs solely on `ubuntu-latest`.
- **Exempt Dependabot workflow bumps from `config/design-review-policy.json`:** Rejected. Dependabot grouped bumps routinely cross major versions (`v4 -> v7`, `v8 -> v9`) and touch `zeroThreshold` billing, release, and gate workflows — as demonstrated by this review catching the `actions/setup-node` `v6+` auto-cache hazard in `learning-benchmark.yml` and the unpinned `@v7` tags.

## Files

### Protected files (`billing`, `release`, `gate-logic` — 18 workflows)
- `.github/workflows/audit-stripe-checkout-diagnostic.yml`
- `.github/workflows/deploy-railway.yml`
- `.github/workflows/deploy-verify.yml`
- `.github/workflows/design-review.yml` (`zeroThreshold`)
- `.github/workflows/mcp-registry-publish.yml`
- `.github/workflows/npm-published-versions.yml`
- `.github/workflows/publish-claude-plugin.yml`
- `.github/workflows/publish-codex-plugin.yml`
- `.github/workflows/publish-github-tarball.yml`
- `.github/workflows/publish-ide-marketplace.yml`
- `.github/workflows/publish-npm.yml`
- `.github/workflows/publish-tessl.yml`
- `.github/workflows/rotate-stripe-webhook-secret.yml`
- `.github/workflows/sentry-release.yml`
- `.github/workflows/ship-gate.yml` (`zeroThreshold`)
- `.github/workflows/stripe-bootstrap-catalog.yml`
- `.github/workflows/stripe-payment-link-update.yml`
- `.github/workflows/stripe-retire-service-offers.yml`

### Other updated workflows (32 workflows)
- `.github/workflows/agent-outcome-monitor.yml`
- `.github/workflows/branch-contamination-guard.yml`
- `.github/workflows/changeset-check.yml`
- `.github/workflows/ci.yml`
- `.github/workflows/claude-code-review.yml`
- `.github/workflows/claude-plugin-dist.yml`
- `.github/workflows/daily-user-journeys.yml`
- `.github/workflows/design-drift.yml`
- `.github/workflows/devto-publish.yml`
- `.github/workflows/docs-drift.yml`
- `.github/workflows/e2e.yml`
- `.github/workflows/enforcement-drift-watch.yml`
- `.github/workflows/eval-second-family.yml`
- `.github/workflows/freehand-real-binary.yml`
- `.github/workflows/learning-benchmark.yml`
- `.github/workflows/netlify-visual-check.yml`
- `.github/workflows/npm-legacy-redirect.yml`
- `.github/workflows/perplexity-command-center.yml`
- `.github/workflows/plugin-version-parity.yml`
- `.github/workflows/pq-receipts.yml`
- `.github/workflows/pr-stale-sweeper.yml`
- `.github/workflows/proofs.yml`
- `.github/workflows/railway-diagnostics.yml`
- `.github/workflows/refresh-proof-pack.yml`
- `.github/workflows/revenue-truth-audit.yml`
- `.github/workflows/rule-audit.yml`
- `.github/workflows/self-healing-auto-fix.yml`
- `.github/workflows/self-healing-monitor.yml`
- `.github/workflows/sonarcloud.yml`
- `.github/workflows/sync-github-about.yml`
- `.github/workflows/thumbgate-creator-platform-promo.yml`
- `.github/workflows/upstream-contribution-discovery.yml`

### Tests and EGM artifacts
- `tests/deployment.test.js`
- `tests/sonarcloud-workflow.test.js`
- `docs/designs/2026-12-30-github-actions-group-bump-7059.md`
- `docs/designs/reviews/2026-12-30-github-actions-group-bump-7059/comprehension.md`
- `docs/designs/reviews/2026-12-30-github-actions-group-bump-7059/adversarial.md`
- `docs/designs/reviews/2026-12-30-github-actions-group-bump-7059/readiness.md`
