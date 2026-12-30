# GitHub Actions Group Dependency Bump (Replaces PR #7059)

- **Owner:** Igor Ganapolsky / ThumbGate release engineering
- **Date:** 2026-12-30
- **Delivery PR:** Clean non-Dependabot replacement PR from branch `chore/actions-group-bump-7059` (superseding Dependabot PR `#7059`, `dependabot/github_actions/github-actions-542d1e8381`, which is closed after the replacement lands)

## Problem

Dependabot opened PR `#7059` to bump five GitHub Actions across **50** workflow files in `.github/workflows/`. Leaving these updates unmerged keeps **44** workflows on older `actions/setup-node` `v7.1.0` (older `undici` `6.29.0` and Node manifest rate-limit issues), leaves **4** workflows (`design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml`, and `proofs.yml`) on unpinned mutable `@v4` tags, and leaves `SonarSource/sonarqube-scan-action`, `anthropics/claude-code-action`, and `getsentry/action-release` behind upstream releases.

Three governance and verification constraints govern this change:

1. **Elephant-Goldfish Model (EGM) design review (`config/design-review-policy.json`, vendored at `vendor/elephant-goldfish-model`):** In EGM, the author ("Elephant") writes a design doc and three fresh independent subagents ("Goldfish": `comprehension`, `adversarial`, and `readiness`) review it without conversation history, each issuing `verdict: GO` (`blockers: 0`) before `scripts/design-review-gate.js` stamps the document. This change triggers EGM for two independent reasons:
   - **Threshold trigger (`minChangedLines: 20`):** 18 of the 50 touched workflows match protected `billing`, `release`, or `gate-logic` globs in `config/design-review-policy.json`.
   - **Zero-threshold trigger (`zeroThreshold`):** `.github/workflows/design-review.yml` and `.github/workflows/ship-gate.yml` require EGM review for any edit of even 1 line.
2. **Why we deliver via a non-Dependabot replacement PR (`chore/actions-group-bump-7059`) instead of pushing to Dependabot PR `#7059`:** Adding contract tests and EGM docs directly onto a `dependabot[bot]` PR triggers three hazards:
   - `config/ship-policy.json` restricts `dependabotAllowedPaths` to `package.json`, `package-lock.json`, `workers/package*.json`, `.github/workflows/**`, and `.changeset/dependabot-*.md`, excluding `tests/**` and `docs/designs/**`.
   - `.github/workflows/dependabot-automerge.yml` (`pull_request_target` on `dependabot[bot]`) arms GitHub native auto-merge, which ignores `ship-gate.yml` (`needs-igor`) and optional **Entire** review gates.
   - `.github/workflows/ci.yml` skips `Check branch protection congruence` on `dependabot[bot]` PRs (`tests/deployment.test.js:1097`), weakening verification on 18 protected workflows.
3. **Ship policy & Entire review gates:**
   - **Ship policy (`config/ship-policy.json`, enforced by `ship-gate.yml`):** `.github/workflows/**` is in `humanReviewPaths` and 50+ files exceed `autoMerge.maxFiles: 40`, so `ship-gate.yml` applies the `needs-igor` label to suppress automated `ship-gate` squash-merge. Note that `needs-igor` does not modify GitHub branch protection or `config/main-branch-ruleset.json`; once all required checks pass with zero open threads and zero blocking Entire findings, the repository maintainer (or delegated operator using normal squash-merge, never `--admin` or bypassing rulesets) merges the PR.
   - **Entire (`docs/agents/entire-review.md`):** ThumbGate's AI code-review workspace (`entire.com`), which opens a trail per PR and reports `High`, `Medium`, and `Low` findings. Open `High` or `Medium` findings are blocking and must be fixed or answered before merge; `Low` findings are fixed when cheap.

In addition, three SonarCloud test assertions (`tests/deployment.test.js:1249` and `tests/sonarcloud-workflow.test.js:40,61`) hardcode `v8\.\d+\.\d+` and fail against `v9.0.0`, `tests/deployment.test.js:1533` still accepts an unpinned `getsentry/action-release@v3` tag, and Dependabot's raw PR introduced unpinned `@v7` tags in the four `@v4` workflows without disabling `actions/setup-node` v6+'s automatic `package-manager-cache`.

## Goals & Non-Goals

### Goals
- Pin all five actions updated in this group bump to verified 40-character commit SHAs with trailing version comments (`# vX.Y.Z`, or `# v3` for `getsentry/action-release`) across all 50 touched workflows.
- Mitigate the `actions/setup-node` `v4 -> v7` automatic `package-manager-cache` breaking change in `design-drift.yml`, `eval-second-family.yml`, and `learning-benchmark.yml` by setting `package-manager-cache: false`.
- Deliver via a clean non-Dependabot replacement PR (`chore/actions-group-bump-7059`, closing `#7059` after merge) so `Check branch protection congruence` runs, `dependabotAllowedPaths` is respected, and `dependabot-automerge.yml` cannot fire prematurely.
- Harden contract tests (`tests/deployment.test.js`, `tests/sonarcloud-workflow.test.js`) to strictly require 40-character commit SHAs on `sonarcloud.yml` (both scan and refresh steps), `sentry-release.yml`, and the four newly-pinned workflows, plus `package-manager-cache: false` on the three `v4 -> v7` `setup-node` workflows.
- Satisfy `design-review.yml` with three independent Goldfish reviews and a valid EGM stamp within the `<= 1,000` changed-lines budget (expected total: ~480-580 lines across workflows, tests, this doc, and three review reports).

### Non-Goals
- Refactoring pre-existing third-party references outside this five-action Dependabot group that happen to sit inside touched workflows `publish-tessl.yml` and `proofs.yml`:
  - `tesslio/publish@main` in `.github/workflows/publish-tessl.yml` (`tests/deployment.test.js:1368`; pre-existing tech debt tracked separately),
  - `makarius/isabelle:Isabelle2025` Docker image tag (`.github/workflows/proofs.yml:30`), and
  - `curl ... elan/master/elan-init.sh` (`.github/workflows/proofs.yml:41`).
- Changing workflow permissions, triggers, schedules, concurrency groups, secrets, or pre-existing `setup-node` inputs in protected workflows (for example, `.github/workflows/design-review.yml:38-40` already runs `setup-node` v7.1.0 without `package-manager-cache: false` and is intentionally left unchanged).

## Plan

### 1. Verified Action Transitions and Exact Inventory (50 Distinct Workflows)

Every target commit SHA below was resolved from upstream GitHub tag refs (`gh api repos/<owner>/<repo>/git/ref/tags/<tag>`, dereferencing annotated tags to the commit SHA) and audited against upstream release notes:

| Action | From (Full 40-char SHA / Tag) -> To | Target 40-char SHA & Comment | Exact Workflow & Step Count | Upstream Release & Compatibility Audit |
|---|---|---|---|---|
| `actions/setup-node` | `949feb2413d6458794dcd2491c4babbbce0c15c1` (`v7.1.0`, 44 files / 55 steps) and `@v4` (3 files / 3 steps) -> `v7.2.0` | `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0` | **47 files** (**17 protected** + **30 non-protected**), **58 steps** | [v7.2.0](https://github.com/actions/setup-node/releases/tag/v7.2.0) (2026-12-02). Avoids GitHub API rate limits on Node manifest lookup, excludes prereleases for `latest`/`current`/`node`, adds `allow-alpha`, and performs a routine patch bump of internal `undici` (`6.29.0 -> 6.29.1`). For the 3 workflows jumping `@v4 -> v7.2.0`, `setup-node` v6+ enables `package-manager-cache` automatically when a lockfile exists; mitigated via `package-manager-cache: false`. |
| `actions/checkout` | `@v4` (4 files / 4 steps) and `# v7` comment alignment on existing `3d3c42e...` (`proofs.yml:38`, 1 step) -> `v7.0.1` | `3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1` | **4 files** (**0 protected** + **4 non-protected**), **5 steps** | [v7.0.1](https://github.com/actions/checkout/releases/tag/v7.0.1) (2026-07-20). `v4 -> v7` runs on Node 24 (`ubuntu-latest` supported) and stores persisted credentials in `$RUNNER_TEMP` external git config rather than `.git/config`; compatible with `learning-benchmark.yml`'s `git fetch`/`git push origin benchmark-history`. Every other workflow in this PR that calls `actions/checkout` already uses this exact SHA. |
| `SonarSource/sonarqube-scan-action` | `70bad232163b09d998ea0707ee80c0ec80798c16` (`v8.5.1`) -> `v9.0.0` | `df8fcbf68e4d0aa897a60b23717c13dec6bfe079 # v9.0.0` | **1 file** (non-protected `.github/workflows/sonarcloud.yml`), **2 steps** | [v9.0.0](https://github.com/SonarSource/sonarqube-scan-action/releases/tag/v9.0.0) (2026-12-16). Sole breaking change (`SQSCANGHA-211`, PR #320) removes Windows `unzip` dependency; also fixes GPG socket path limit (`SQSCANGHA-207`) and bumps `rollup` to `v4.68.7`. `sonarcloud.yml` runs solely on `ubuntu-latest`. Step 1 (`line 315`, gated on `pull_request \|\| merge_group`, inactive under current `tags`/`workflow_dispatch` triggers) and Step 2 (`line 351`, active on `push \|\| workflow_dispatch`, default-branch refresh without quality-gate wait) both receive the new SHA. |
| `anthropics/claude-code-action` | `d305b0f28abc435c6c13fb5a49abec683fbfc74f` (`v1.0.296`) -> `v1.0.298` | `bbf0250c9672175517039bce8e01e0ec1dfc7b23 # v1.0.298` | **1 file** (non-protected `.github/workflows/claude-code-review.yml`), **1 step** | [v1.0.298](https://github.com/anthropics/claude-code-action/releases/tag/v1.0.298) (2026-12-12). 5 commits: bumps Claude Code to `2.1.345`, adds approvals policy, safer base-branch config restore, `gh.sh` flag validation, HTML prompt rendering. No input/permission changes. |
| `getsentry/action-release` | `2e505a70ff06dac263413242aa3617fec90134e5` (`v3.9.1`) -> `v3.9.2` | `83a53cd388fe80bdcb17f99958e3639774b6df01 # v3` | **1 file** (protected `.github/workflows/sentry-release.yml`), **1 step** | [v3.9.2](https://github.com/getsentry/action-release/releases/tag/v3.9.2) (2026-12-10). 6 commits: bumps internal Node to `24.24.0`, bumps `cross-spawn` `7.0.6 -> 7.1.2`, doc update. Retains `# v3` comment matching `tests/deployment.test.js:1533`. |

**Workflow-count reconciliation:** Total touched workflows = **50** (**18 protected** + **32 non-protected**). Exactly **3** of the 50 workflows do **not** update `actions/setup-node`:
1. `.github/workflows/sentry-release.yml` (protected — updates `getsentry/action-release` only),
2. `.github/workflows/proofs.yml` (non-protected — updates `actions/checkout` only), and
3. `.github/workflows/claude-code-review.yml` (non-protected — updates `anthropics/claude-code-action` only).

Thus `47` (`actions/setup-node`: `17` protected + `30` non-protected) + `3` = **50** workflows. Four files update two actions (`design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml` update `checkout` + `setup-node`; `sonarcloud.yml` updates `setup-node` + `sonarqube-scan-action`), confirming `47 + 4 + 1 + 1 + 1 - 4 = 50` distinct workflow files.

### 2. Exact Changes in the 4 Newly-Pinned Workflows and 18 Protected Workflows

- **Four previously unpinned `@v4` workflows (all non-protected):**
  - `.github/workflows/design-drift.yml` (weekly Monday cron + `workflow_dispatch`): pins `actions/checkout` (`3d3c42e... # v7.0.1`) and `actions/setup-node` (`8fccf15... # v7.2.0`), and sets `package-manager-cache: false` (never runs `npm ci`).
  - `.github/workflows/eval-second-family.yml` (weekly Monday cron + `workflow_dispatch`): pins `actions/checkout` and `actions/setup-node` to the same SHAs and sets `package-manager-cache: false` (never runs `npm ci`).
  - `.github/workflows/learning-benchmark.yml` (daily `09:23 UTC` cron + `workflow_dispatch`): pins `actions/checkout` and `actions/setup-node` to the same SHAs and sets `package-manager-cache: false` because step 5 replaces the working tree with the orphan `benchmark-history` branch (`git rm -rf .`), deleting `package-lock.json` before `setup-node`'s post-job cache-save hook runs.
  - `.github/workflows/proofs.yml` (`pull_request` on `tests/proofs/**`, `docs/formal/**`, and `.github/workflows/proofs.yml` itself + `workflow_dispatch`): pins `actions/checkout` in the `isabelle` job (`@v4 -> 3d3c42e... # v7.0.1`) and aligns line 38 (`lean` job) from `# v7` to `# v7.0.1`.
- **Eighteen protected workflows (`billing`, `release`, `gate-logic`):**
  - 17 protected workflows change **only** `actions/setup-node` `v7.1.0 -> v7.2.0`.
  - 1 protected workflow (`sentry-release.yml`) changes **only** `getsentry/action-release` `v3.9.1 -> v3.9.2`.
  - Zero permission, trigger, concurrency, secret, or step-input changes occur in any protected workflow.

### 3. Inline Version Comments & Hardened Contract Tests

Workflows follow `uses: <owner>/<repo>@<40-hex-sha> # <tag>` so GitHub Actions executes an immutable SHA while Dependabot and tests parse the version comment. We tighten and add four contract assertions:
- `tests/deployment.test.js:1249` (`pullRequestScanStep`) and `tests/deployment.test.js:1261` (`defaultBranchStep`): require `/uses:\s*SonarSource\/sonarqube-scan-action@[0-9a-f]{40} # v[89]\.\d+\.\d+(?=\s|$)/` (dropping unpinned tag fallback and covering the live default-branch step).
- `tests/sonarcloud-workflow.test.js:40` (`scanSection`) and `tests/sonarcloud-workflow.test.js:61` (`refreshSection`): require `/uses:\s*SonarSource\/sonarqube-scan-action@[0-9a-f]{40} # v[89]\.\d+\.\d+(?=\s|$)/` (adding the missing `(?=\s|$)` anchor on line 61).
- `tests/deployment.test.js:1533` (`sentry-release.yml`): tighten to `/uses: getsentry\/action-release@[0-9a-f]{40} # v3(?=\s|$)/` (dropping unpinned `@v3` fallback on a protected release workflow).
- New permanent regression test in `tests/deployment.test.js`: asserts `design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml`, and `proofs.yml` contain zero unpinned `actions/checkout@v*` or `actions/setup-node@v*` tags and that the first three declare `package-manager-cache: false`.

**Why `v[89]\.\d+\.\d+` instead of `v9\.\d+\.\d+`:** Accepting both `v8` and `v9` SHA pins allows an isolated single-action rollback of `sonarcloud.yml` to `70bad232163b09d998ea0707ee80c0ec80798c16 # v8.5.1` without breaking contract tests during an incident.

## Detailed Implementation Plan

1. **Verify upstream SHAs programmatically:**
   ```bash
   for spec in "actions/checkout v7.0.1" "actions/setup-node v7.2.0" "SonarSource/sonarqube-scan-action v9.0.0" "anthropics/claude-code-action v1.0.298" "getsentry/action-release v3.9.2"; do
     repo=${spec% *}; tag=${spec#* }
     gh api "repos/$repo/git/ref/tags/$tag" --jq '{repo: "'"$repo"'", tag: "'"$tag"'", type: .object.type, sha: .object.sha}'
   done
   ```
   (Dereference annotated tags via `repos/$repo/git/tags/<tag_sha>` -> `.object.sha`.)
2. **Apply workflow and test edits on branch `chore/actions-group-bump-7059`:**
   - Start from PR `#7059` merged cleanly with latest `origin/main`.
   - Apply the SHA pins, `package-manager-cache: false`, `proofs.yml:38` comment alignment, and the four hardened contract test assertions in `tests/deployment.test.js` and `tests/sonarcloud-workflow.test.js`.
3. **Run EGM Goldfish reviews and stamp the design document:**
   - Commit the design doc before each review round so every recorded `doc_sha256` exists in git history (`node scripts/design-review-gate.js hash docs/designs/2026-12-30-github-actions-group-bump-7059.md`).
   - Run three fresh independent Goldfish subagents (`comprehension`, `adversarial`, and `readiness` last on the final doc SHA with the adversarial report). Record each reviewer's subagent execution ID (`reviewer_run: subagent:<uuid>`) and exact `doc_sha256` in `docs/designs/reviews/2026-12-30-github-actions-group-bump-7059/{comprehension,adversarial,readiness}.md` (each `>= 400` chars, `verdict: GO`, `blockers: 0`).
   - Stamp with `node scripts/design-review-gate.js stamp docs/designs/2026-12-30-github-actions-group-bump-7059.md --author-run <author-session-uuid>` (checked by `scripts/design-review-gate.js` to enforce four distinct run IDs) and verify via `node scripts/design-review-gate.js check --base origin/main`.
   - Include `Design-Doc: docs/designs/2026-12-30-github-actions-group-bump-7059.md` and `Replaces #7059` in the PR body.
4. **Run local static, YAML, and contract-test verification before pushing:**
   - **Pre-push gate (`node scripts/pr-finish-check.js --base origin/main --head HEAD`):** Runs 6 checks:
     1. PR changed-line ceiling (`<= 1,000` lines),
     2. Workflow YAML syntax across all touched `.github/workflows/*.yml` via Ruby Psych + `js-yaml`,
     3. CodeQL preflight (`scripts/codeql-preflight.js`) on changed JS files,
     4. `changeset check` (`scripts/changeset-check.js` — requires `.changeset/*.md` only when release-relevant runtime files change; passes automatically here because only workflows/tests/docs change),
     5. `package-budget receipt check` (requires a `tests/package-budget/receipts/` entry only when `package.json#files` runtime files change; passes automatically here because zero packaged runtime files change), and
     6. EGM `design-review-gate.js check --base origin/main`.
   - **Deterministic unpinned-action scan across all 50 changed workflows:**
     `git diff origin/main -- .github/workflows | grep -E '^\+.*uses:\s*(actions/checkout|actions/setup-node|SonarSource/sonarqube-scan-action|anthropics/claude-code-action|getsentry/action-release)@' | grep -vE '@[0-9a-f]{40}\b'` (must return 0 matches).
   - **Contract test suites:**
     - `node --test tests/sonarcloud-workflow.test.js` (SonarCloud scan/refresh SHA pinning, quality-gate polling, Python coverage),
     - `node --test tests/glama-mcp-start-contract.test.js` (`mcp-registry-publish.yml` and MCP registry manifest contracts),
     - `node --test tests/ci-cd-hygiene-audit.test.js` (GitHub Actions schedule and hygiene invariants),
     - `node --test tests/deployment.test.js` (full deployment/workflow contract suite; note line 759 uses GNU `date -d`, verified on Ubuntu in `CI full suite`).
5. **Open replacement PR `chore/actions-group-bump-7059`, verify CI, and supersede `#7059`:**
   - Push `chore/actions-group-bump-7059`, open the ready PR with `Replaces #7059` and `Design-Doc: ...`, confirm terminal-green `CI full suite` (including `Check branch protection congruence`), `design-review` PASS, `pr-size` PASS, `0` unresolved review threads, and `0` blocking Entire findings, squash-merge cleanly (never `--admin`), and close `#7059` noting the merged replacement PR.
6. **Post-merge runtime verification by workflow trigger surface:**
   - **Verified directly on PR CI:** `ci.yml`, `design-review.yml`, `ship-gate.yml`, and `proofs.yml` (matched by its own `.github/workflows/proofs.yml` path filter).
   - **Verified immediately post-merge via read-only `workflow_dispatch`:** run `gh workflow run` on `main` for `design-drift.yml`, `eval-second-family.yml`, and `sonarcloud.yml` (verifies `sonarcloud.yml` Step 2 default-branch refresh with `sonarqube-scan-action@v9.0.0` on `ubuntu-latest`; Step 1 PR/merge-queue quality-gate handoff is inactive under current tag/dispatch triggers and covered by contract tests).
   - **Observed on next natural run (avoiding side-effect pollution):**
     - `learning-benchmark.yml`: monitor the next daily `09:23 UTC` cron run (rather than dispatching an extra commit to `origin/benchmark-history`) to confirm `actions/checkout@v7.0.1` persisted credentials and `package-manager-cache: false`.
     - `sentry-release.yml`: triggers only on `push: branches: [main]` outside `.github/**`, `tests/**`, `docs/**` (no `workflow_dispatch`) and sets `continue-on-error: true` (line 38); explicitly inspect its run logs on the next runtime commit to `main` so a silent failure cannot go unnoticed.
     - `claude-code-review.yml`: triggers only on `push: tags: ['v*']` and `workflow_dispatch`, while lines 19-20 gate on `pull_request`/`issue_comment`; therefore `claude-code-action@v1.0.298` is unreachable under current triggers until PR/comment triggers are re-enabled.

## Risks, Limits & Rollback

### Risks & Mitigations
- **`zeroThreshold` meta-gates (`design-review.yml`, `ship-gate.yml`):** Both bump only `actions/setup-node` `v7.1.0 -> v7.2.0` and execute on this PR before merge.
- **Billing & release workflows (16 other protected workflows):** 15 bump only `actions/setup-node` `v7.1.0 -> v7.2.0`; `sentry-release.yml` bumps `getsentry/action-release` `v3.9.1 -> v3.9.2`. No secrets, billing scripts, or publish steps change.
- **Non-PR-triggered workflows:** Mitigated by `package-manager-cache: false` on the three `v4 -> v7` `setup-node` workflows, upstream changelog audits, permanent contract tests, and post-merge runtime observation in Step 6.

### Rollback Plan
1. **Non-protected or sub-threshold single-action rollback (no EGM ceremony required):**
   - `SonarSource/sonarqube-scan-action`: revert the 2 lines in `.github/workflows/sonarcloud.yml` back to `70bad232163b09d998ea0707ee80c0ec80798c16 # v8.5.1` (non-protected workflow; `v[89]` contract tests stay green).
   - `getsentry/action-release`: revert the 1 line in `.github/workflows/sentry-release.yml` back to `2e505a70ff06dac263413242aa3617fec90134e5 # v3` (2 changed lines `< minChangedLines: 20` and not in `zeroThreshold`).
   - Single scheduled/proof workflow (`design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml`, `proofs.yml`): revert that individual non-protected file.
2. **Repo-wide `actions/setup-node` rollback or `zeroThreshold` meta-gate rollback (`design-review.yml`, `ship-gate.yml`):**
   - Reverting `actions/setup-node` across 47 workflows (17 protected, `>20` lines) back to `949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0` — or reverting `design-review.yml` / `ship-gate.yml` — triggers `scripts/design-review-gate.js` from `$BASE` (`main`), so a revert PR requires a stamped EGM doc.
   - **Deadlock escape hatch:** If a broken `pull_request` or `pull_request_target` check in `design-review.yml` / `ship-gate.yml` prevents any revert PR from merging, the repository owner (never an automated agent bypassing branch protection) pushes an isolated single-action revert commit directly to `main`; `design-review.yml:71-82` then opens a tracking issue for retroactive EGM review.

## Alternatives

- **Push tests and EGM docs directly onto Dependabot PR `#7059`:** Rejected. Mixing `tests/**` and `docs/designs/**` onto a `dependabot[bot]` PR violates `config/ship-policy.json#dependabotAllowedPaths`, interacts unsafely with `.github/workflows/dependabot-automerge.yml` (which arms native auto-merge outside `ship-gate` and optional Entire gates), and skips `Check branch protection congruence` in `ci.yml`. Opening a clean replacement PR from `chore/actions-group-bump-7059` avoids all three risks while closing `#7059` cleanly after merge.
- **Accept Dependabot's raw unpinned `@v7` tags in the 4 `@v4` workflows:** Rejected. Mutable major tags weaken supply-chain immutability and risk silent tag retargeting on workflows holding `contents: write` (`learning-benchmark.yml`).
- **Skip `SonarSource/sonarqube-scan-action` `v9.0.0` or split into per-action PRs:** Rejected. Splitting causes Dependabot to recreate the grouped PR on its next schedule, and `v9.0.0`'s sole breaking change (`SQSCANGHA-211`) removes a Windows `unzip` dependency while `sonarcloud.yml` runs exclusively on `ubuntu-latest`.
- **Exempt Dependabot workflow bumps from `config/design-review-policy.json`:** Rejected. Dependabot grouped bumps cross major versions (`v4 -> v7`, `v8 -> v9`) and touch `zeroThreshold` billing/release/gate workflows — as shown by this review catching the `setup-node` `v6+` auto-cache hazard in `learning-benchmark.yml`, unpinned `@v7` tags, and the `dependabot-automerge.yml` hazard.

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
