# GitHub Actions Group Dependency Bump (Replaces PR #7059)

- **Owner:** Igor Ganapolsky / ThumbGate release engineering
- **Date:** 2026-12-30
- **Delivery PR:** Clean non-Dependabot replacement PR from branch `ops/actions-group-bump-7059` (superseding Dependabot PR `#7059`, `dependabot/github_actions/github-actions-542d1e8381`, which is closed after the replacement lands)

## Problem

Dependabot opened PR `#7059` to bump five GitHub Actions across **50** workflow files in `.github/workflows/`. Leaving these updates unmerged keeps **44** workflows on older `actions/setup-node` `v7.1.0` (older `undici` `6.29.0` and Node manifest rate-limit issues), leaves **4** workflows (`design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml`, and `proofs.yml`) on unpinned mutable `@v4` tags, and leaves `SonarSource/sonarqube-scan-action`, `anthropics/claude-code-action`, and `getsentry/action-release` behind upstream releases.

Three governance and verification constraints govern this change:

1. **Elephant-Goldfish Model (EGM) design review (`config/design-review-policy.json`, vendored at `vendor/elephant-goldfish-model`):** In EGM, the author ("Elephant") writes a design doc and three fresh independent subagents ("Goldfish": `comprehension`, `adversarial`, and `readiness`) review it without conversation history, each issuing `verdict: GO` (`blockers: 0`) before `scripts/design-review-gate.js` stamps the document. This change triggers EGM for two independent reasons:
   - **Threshold trigger (`minChangedLines: 20`):** 18 of the 50 touched workflows match protected `billing`, `release`, or `gate-logic` globs in `config/design-review-policy.json`.
   - **Zero-threshold trigger (`zeroThreshold`):** `.github/workflows/design-review.yml` and `.github/workflows/ship-gate.yml` require EGM review for any edit of even 1 line.
2. **Why we deliver via branch `ops/actions-group-bump-7059` instead of Dependabot PR `#7059` or a `chore/*` branch:**
   - **Dependabot PR `#7059` hazards:** Adding contract tests and EGM docs onto a `dependabot[bot]` PR violates `config/ship-policy.json#dependabotAllowedPaths` (allowing only `package*.json`, `workers/package*.json`, `.github/workflows/**`, and `.changeset/dependabot-*.md`) and triggers `.github/workflows/dependabot-automerge.yml` (`pull_request_target` arming GitHub native auto-merge outside `ship-gate` and GitHub-optional Entire checks). In addition, `.github/workflows/ci.yml:138-157` skips the `Check branch protection congruence` step on `dependabot[bot]` PRs (`tests/deployment.test.js:1097`) — note that both `Check branch protection congruence` (`ci.yml:138-149`) and `Check repository ruleset congruence` (`ci.yml:150-157`) are `continue-on-error: true` non-blocking drift-monitor steps inside the `suite` job (running with `github.token` on PRs and `secrets.GH_PAT` on `push` to `main`), so authoritative ruleset congruence is verified locally via `npm run rulesets:check` and on post-merge `main` CI.
   - **Avoiding `agent-automerge.yml`:** `.github/workflows/agent-automerge.yml` (`pull_request_target` / `workflow_run`) matches `claude/*|codex/*|auto/*|agent/*|fix/*|feat/*|chore/*|dependabot/*` (or the `automerge` label) and submits matching PRs through `node scripts/pr-manager.js` (`THUMBGATE_MAIN_MERGE_PROVIDER: trunk`). Using prefix **`ops/actions-group-bump-7059`** without the `automerge` label keeps this PR completely outside both `dependabot-automerge.yml` and `agent-automerge.yml`, so no automated workflow can queue or merge it prematurely.
3. **Ship policy, ruleset, and Entire merge authority:**
   - **`config/ship-policy.json` (`ship-gate.yml`):** Three independent policy rules cause `ship-gate` to output `verdict=human`: `.github/workflows/**` matches `humanReviewPaths` (`config/ship-policy.json:60-61`), 50+ files exceed `autoMerge.maxFiles: 40`, and `ops/` is outside `autoMerge.allowedBranchPrefixes` (`config/ship-policy.json:28-40`). On a passing PR with `verdict=human`, `.github/workflows/ship-gate.yml` (`pull_request` / `pull_request_review` / `workflow_dispatch`; explicitly outside branch protection per `ship-gate.yml:10`) produces:
     - `policy: SUCCESS` (applies the `needs-igor` label directly at `ship-gate.yml:111-115`),
     - `test: SUCCESS` (runs whenever `verdict != 'hold'`, executing `actions/setup-node@v7.2.0` and selected fast tests at `ship-gate.yml:118-156`),
     - `flag: SKIPPED` (`ship-gate.yml:158-171` runs only when `test` fails and applies `needs-fix`, so `flag: SKIPPED` is required for a green PR), and
     - `merge: SKIPPED` (`ship-gate.yml:173-176` runs only when `verdict == 'auto'`).
   - **Merge authority & rulesets (`config/main-branch-ruleset.json`, `AGENTS.md`):** `config/main-branch-ruleset.json` pins `bypass_actors: []` and enforces `required_linear_history`, `deletion`, and `non_fast_forward` (per its 2026-11-18 note, direct fast-forward pushes to `main` are allowed without a bypass actor, and `CODEOWNERS` `/.github/workflows/* @IgorGanapolsky` is informational rather than a ruleset merge blocker). Under the owner's standing repository directive in `AGENTS.md` ("Own the Repo: Zero Backlog (Igor, 2026-12-01)"), the repository's CTO/maintainer agent is explicitly authorized to squash-merge green PRs that have terminal-green CI, a valid EGM `design-review` GO stamp, `0` open review threads, and `0` blocking Entire findings (`needs-igor` suppresses unattended `ship-gate` auto-merge and does not block a verified merge; only `do-not-merge` and `igor-review` hold for Igor's manual review). Reconciling the older comment wording in `config/ship-policy.json:2` (`"waits for Igor"`) and `ship-gate.yml:104` with the 2026-12-01 directive is tracked as a separate policy follow-up (see `## Accepted trade-offs`). Merging always uses standard GitHub squash-merge, never `--admin` or ruleset bypasses.
   - **Entire (`docs/agents/entire-review.md`):** ThumbGate's AI code-review workspace (`entire.com`), which creates a review trail (per-PR review log) reporting `High`, `Medium`, and `Low` findings. `Entire Gates` is listed in `config/ship-policy.json#optionalChecks` (optional as a GitHub status check so GitHub native auto-merge does not wait on it), while team merge policy (`docs/agents/entire-review.md`) treats open `High` and `Medium` Entire findings as merge-blocking until fixed or answered (`Low` findings are fixed when cheap).

In addition, three SonarCloud test assertions (`tests/deployment.test.js:1249`, `tests/sonarcloud-workflow.test.js:40,62`) hardcoded `v8\.\d+\.\d+` and fail against `v9.0.0`, `tests/deployment.test.js:1534` still accepted an unpinned `getsentry/action-release@v3` tag, and Dependabot's raw PR introduced unpinned `@v7` tags in the four `@v4` workflows without disabling `actions/setup-node` v6+'s automatic `package-manager-cache`.

## Goals & Non-Goals

### Goals
- Pin all five actions updated in this group bump to verified 40-character commit SHAs with trailing version comments (`# vX.Y.Z`, or `# v3` for `getsentry/action-release`) across all 50 touched workflows.
- Mitigate `actions/setup-node` v6+'s automatic `package-manager-cache` behavior in `design-drift.yml`, `eval-second-family.yml`, and `learning-benchmark.yml` by setting `package-manager-cache: false` inside each `actions/setup-node` `with:` block.
- Deliver via clean branch `ops/actions-group-bump-7059` (closing `#7059` after merge) so `dependabotAllowedPaths` is respected and neither `dependabot-automerge.yml` nor `agent-automerge.yml` can merge prematurely.
- Harden permanent contract tests (`tests/deployment.test.js`, `tests/sonarcloud-workflow.test.js`) using YAML parsing (`js-yaml`, with Ruby Psych `safe_load(..., aliases: true)` fallback in zero-`node_modules` worktrees) to positively enforce 40-character commit SHAs, fail closed on missing `@`, enforce 1-to-1 parity between YAML-parsed managed steps and trailing `# vX[.Y.Z]` version comments across all 66 non-legacy `.github/workflows/*.{yml,yaml}` files (50 touched + 9 other workflows with managed pins + 7 with none = 137 managed pins), enforce matching SHAs between SonarCloud's scan and refresh steps, tighten `sentry-release.yml`, and verify `step.with['package-manager-cache'] === false` directly inside the parsed `actions/setup-node` step of the three `v4 -> v7` `setup-node` workflows.
- Satisfy `design-review.yml` with three independent Goldfish reviews and a valid EGM stamp within the `<= 1,000` changed-lines budget enforced by `.github/workflows/pr-size.yml` (`pr-size` check, running `scripts/pr-size-check.js`; keep the three review reports concise at <= ~120 lines each so the total stays safely around ~650-800/1,000 lines).

### Non-Goals
- Refactoring pre-existing external references outside this five-action Dependabot group that reside inside touched workflows `publish-tessl.yml` and `proofs.yml`:
  - `tesslio/publish@main` in `.github/workflows/publish-tessl.yml` (`tests/deployment.test.js:1369`; pre-existing tech debt tracked separately),
  - `makarius/isabelle:Isabelle2025` Docker image tag (`.github/workflows/proofs.yml:31`), and
  - `curl ... elan/master/elan-init.sh` (`.github/workflows/proofs.yml:41`).
- Pinning the 5 pre-existing untouched workflows on `main` (`agent-arm-benchmark.yml`, `find-ga-env.yml`, `find-ga-id.yml`, `ga4-fix.yml`, `plugin-eval.yml`) that already carry `@v7` tags outside `#7059`'s diff (explicitly allowlisted in the new all-workflow test for follow-up).
- Changing workflow permissions, triggers, schedules, concurrency groups, secrets, or pre-existing `setup-node` inputs in protected workflows (for example, `.github/workflows/design-review.yml:39-41` already runs `setup-node` `v7.1.0` without `npm ci` or `package-manager-cache: false` on every PR without failing, so its inputs stay unchanged).

## Plan

### 1. Verified Action Transitions and Exact Inventory (50 Distinct Workflows)

Every target commit SHA below was resolved from upstream GitHub tag refs (`gh api repos/<owner>/<repo>/git/ref/tags/<tag>`, dereferencing annotated tags to the commit SHA) and audited against upstream release notes:

| Action | From (Full 40-char SHA / Tag) -> To | Target 40-char SHA & Comment | Exact Workflow & Step Count | Upstream Release & Compatibility Audit |
|---|---|---|---|---|
| `actions/setup-node` | `949feb2413d6458794dcd2491c4babbbce0c15c1` (`v7.1.0`, 44 files / 55 steps) and `@v4` (3 files / 3 steps) -> `v7.2.0` | `8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0` | **47 files** (**17 protected** + **30 non-protected**), **58 steps** | [v7.2.0](https://github.com/actions/setup-node/releases/tag/v7.2.0) (2026-12-02). Avoids GitHub API rate limits on Node manifest lookup, excludes prereleases for `latest`/`current`/`node`, adds `allow-alpha`, and performs a routine patch bump of internal `undici` (`6.29.0 -> 6.29.1`). For the 3 workflows jumping `@v4 -> v7.2.0`, `setup-node` v6+ enables `package-manager-cache` automatically when a lockfile exists; mitigated via `package-manager-cache: false`. |
| `actions/checkout` | `@v4` (4 files / 4 steps) and `# v7` comment alignment on existing `3d3c42e...` (`proofs.yml:38`, 1 step) -> `v7.0.1` | `3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1` | **4 files** (**0 protected** + **4 non-protected**), **5 steps** | [v7.0.1](https://github.com/actions/checkout/releases/tag/v7.0.1) (2026-07-20). `v4 -> v7` runs on Node 24 (`ubuntu-latest` supported) and stores persisted credentials in `$RUNNER_TEMP` external git config rather than `.git/config`; compatible with `learning-benchmark.yml`'s `git fetch`/`git push origin benchmark-history`. Every other touched workflow that invokes `actions/checkout` already uses this exact SHA. |
| `SonarSource/sonarqube-scan-action` | `70bad232163b09d998ea0707ee80c0ec80798c16` (`v8.5.1`) -> `v9.0.0` | `df8fcbf68e4d0aa897a60b23717c13dec6bfe079 # v9.0.0` | **1 file** (non-protected `.github/workflows/sonarcloud.yml`), **2 steps** | [v9.0.0](https://github.com/SonarSource/sonarqube-scan-action/releases/tag/v9.0.0) (2026-12-16). Sole breaking change (`SQSCANGHA-211`, PR #320) removes Windows `unzip` dependency; also fixes GPG socket path limit (`SQSCANGHA-207`) and bumps `rollup` to `v4.68.7`. `sonarcloud.yml` runs solely on `ubuntu-latest`. Step 1 (`lines 317-325`, `uses:` at line 319, gated on `pull_request \|\| merge_group`, inactive under current `push: tags` / `workflow_dispatch` triggers) and Step 2 (`lines 351-364`, `uses:` at line 359, active on `push \|\| workflow_dispatch`, default-branch refresh without quality-gate wait) both receive the new SHA. |
| `anthropics/claude-code-action` | `d305b0f28abc435c6c13fb5a49abec683fbfc74f` (`v1.0.296`) -> `v1.0.298` | `bbf0250c9672175517039bce8e01e0ec1dfc7b23 # v1.0.298` | **1 file** (non-protected `.github/workflows/claude-code-review.yml`), **1 step** | [v1.0.298](https://github.com/anthropics/claude-code-action/releases/tag/v1.0.298) (2026-12-12). 5 commits: bumps Claude Code to `2.1.345`, adds approvals policy, safer base-branch config restore, `gh.sh` flag validation, HTML prompt rendering. No input/permission changes. |
| `getsentry/action-release` | `2e505a70ff06dac263413242aa3617fec90134e5` (`v3.9.1`) -> `v3.9.2` | `83a53cd388fe80bdcb17f99958e3639774b6df01 # v3` | **1 file** (protected `.github/workflows/sentry-release.yml`), **1 step** | [v3.9.2](https://github.com/getsentry/action-release/releases/tag/v3.9.2) (2026-12-10). 6 commits: bumps internal Node to `24.24.0`, bumps `cross-spawn` `7.0.6 -> 7.1.2`, doc update. Retains `# v3` comment matching `tests/deployment.test.js:1534`. |

**Workflow-count reconciliation:** Total touched workflows = **50** (**18 protected** + **32 non-protected**). Exactly **3** of the 50 workflows do **not** update `actions/setup-node`:
1. `.github/workflows/sentry-release.yml` (protected — updates `getsentry/action-release` only),
2. `.github/workflows/proofs.yml` (non-protected — updates `actions/checkout` only), and
3. `.github/workflows/claude-code-review.yml` (non-protected — updates `anthropics/claude-code-action` only).

Thus `47` (`actions/setup-node`: `17` protected + `30` non-protected) + `3` = **50** workflows. Four files update two actions (`design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml` update `checkout` + `setup-node`; `sonarcloud.yml` updates `setup-node` + `sonarqube-scan-action`), confirming `47 + 4 + 1 + 1 + 1 - 4 = 50` distinct workflow files.

### 2. Exact Changes in the 4 Newly-Pinned Workflows and 18 Protected Workflows

- **Four previously unpinned `@v4` workflows (all non-protected):**
  - `.github/workflows/design-drift.yml` (weekly Monday cron + `workflow_dispatch`): pins `actions/checkout` (`3d3c42e... # v7.0.1`) and `actions/setup-node` (`8fccf15... # v7.2.0`), and sets `package-manager-cache: false` (never runs `npm ci`, avoiding needless cache restore/save overhead and cache-service flake exposure on weekly runs).
  - `.github/workflows/eval-second-family.yml` (weekly Monday cron + `workflow_dispatch`): pins `actions/checkout` and `actions/setup-node` to the same SHAs and sets `package-manager-cache: false` (never runs `npm ci`, avoiding needless cache overhead/flake exposure).
  - `.github/workflows/learning-benchmark.yml` (daily `09:23 UTC` cron + `workflow_dispatch`): pins `actions/checkout` and `actions/setup-node` to the same SHAs and sets `package-manager-cache: false` because step 5 replaces the working tree with the `benchmark-history` branch on every run (`git checkout -B benchmark-history FETCH_HEAD` at lines 37–39, or `git checkout --orphan benchmark-history && git rm -rf .` at lines 41–42 on first run), removing `package-lock.json` before `setup-node`'s post-job cache-save hook runs.
  - `.github/workflows/proofs.yml` (`pull_request` on `tests/proofs/**`, `docs/formal/**`, and `.github/workflows/proofs.yml` itself + `workflow_dispatch`): pins `actions/checkout` in the `isabelle` job (`@v4 -> 3d3c42e... # v7.0.1`) and aligns line 38 (`lean` job) from `# v7` to `# v7.0.1`.
- **Eighteen protected workflows (`billing`, `release`, `gate-logic`):**
  - 17 protected workflows change **only** `actions/setup-node` `v7.1.0 -> v7.2.0`.
  - 1 protected workflow (`sentry-release.yml`) changes **only** `getsentry/action-release` `v3.9.1 -> v3.9.2`.
  - Zero permission, trigger, concurrency, secret, or step-input changes occur in any protected workflow.

### 3. Inline Version Comments & Hardened Permanent Contract Tests

Workflows follow `uses: <owner>/<repo>@<40-hex-sha> # <tag>` so GitHub Actions executes an immutable SHA while Dependabot and tests parse the version comment. We make four contract-test updates:
- `tests/deployment.test.js:1249` (`pullRequestScanStep`) and `tests/deployment.test.js:1260` (`defaultBranchStep`): strictly require `/uses:\s*SonarSource\/sonarqube-scan-action@[0-9a-f]{40} # v[89]\.\d+\.\d+(?=\s|$)/` (dropping the unpinned tag fallback and covering the live default-branch step).
- `tests/sonarcloud-workflow.test.js:40` (`scanSection`) and `tests/sonarcloud-workflow.test.js:62` (`refreshSection`): require `/uses:\s*SonarSource\/sonarqube-scan-action@([0-9a-f]{40}) # v[89]\.\d+\.\d+(?=\s|$)/` AND assert `refreshSha === scanSha` so PR scans and mainline refreshes cannot silently skew across versions.
- `tests/deployment.test.js:1534` (`sentry-release.yml`): tighten to `/uses: getsentry\/action-release@[0-9a-f]{40} # v3(?=\s|$)/` (dropping the unpinned `@v3` fallback on a protected release workflow).
- New permanent all-workflow YAML-parsed test in `tests/deployment.test.js`: loads every `.github/workflows/*.{yml,yaml}` file with `js-yaml` (falling back to Ruby Psych `YAML.safe_load(..., aliases: true, permitted_classes: [Date, Time])` in zero-`node_modules` worktrees, excluding only the 5 pre-existing untouched legacy `@v7` files allowlisted above — scanning 66 workflows: 50 touched + 9 other workflows with managed pins + 7 with none = 137 managed pins), fails closed if a managed action omits `@`, positively asserts every parsed `step.uses` resolves to `/^[0-9a-f]{40}$/`, asserts per-file 1-to-1 parity (`lineCommentCount === yamlManagedCount`) with trailing `# v\d+(?:\.\d+\.\d+)?` comments on non-comment `uses:` lines, verifies exact checkout/setup-node step counts on `design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml`, and `proofs.yml`, and asserts `step.with['package-manager-cache'] === false` directly on each parsed `actions/setup-node` step in the first three.

**Why `v[89]\.\d+\.\d+` instead of `v9\.\d+\.\d+`:** Accepting both `v8` and `v9` SHA pins (while requiring both SonarCloud steps to match each other) allows an isolated single-action rollback of `sonarcloud.yml` back to `70bad232163b09d998ea0707ee80c0ec80798c16 # v8.5.1` without breaking contract tests during an incident.

## Detailed Implementation Plan

1. **Verify upstream SHAs programmatically:**
   ```bash
   for spec in "actions/checkout v7.0.1" "actions/setup-node v7.2.0" "SonarSource/sonarqube-scan-action v9.0.0" "anthropics/claude-code-action v1.0.298" "getsentry/action-release v3.9.2"; do
     repo=${spec% *}; tag=${spec#* }
     gh api "repos/$repo/git/ref/tags/$tag" --jq '{repo: "'"$repo"'", tag: "'"$tag"'", type: .object.type, sha: .object.sha}'
   done
   ```
   (Dereference annotated tags via `repos/$repo/git/tags/<tag_sha>` -> `.object.sha`.)
2. **Preserve the reviewed commit chain when publishing branch `ops/actions-group-bump-7059`:**
   - Start from PR `#7059`'s workflow bump commits merged cleanly with latest `origin/main` (never merging `#7059` into `origin/main`), apply the SHA pins, `package-manager-cache: false`, `proofs.yml:38` comment alignment, and the four hardened contract-test updates.
   - Publish directly from the reviewed commit chain (`git push origin HEAD:refs/heads/ops/actions-group-bump-7059`, never squashing or dropping intermediate commits) so every committed `doc_sha256` referenced by `comprehension`/`adversarial` remains reachable for `scripts/design-review-gate.js`'s `revisionHashesAt` check on PR CI.
3. **Run EGM Goldfish reviews and stamp the design document:**
   - Commit the design doc before each review round so every recorded `doc_sha256` exists in git history (`node scripts/design-review-gate.js hash docs/designs/2026-12-30-github-actions-group-bump-7059.md`).
   - Run three fresh independent Goldfish subagents (`comprehension`, `adversarial`, and `readiness` last on the final doc SHA, giving `readiness` the `adversarial` report per `.claude/skills/design-review/SKILL.md` so it confirms every Blocker and Major was resolved). Record each reviewer's unique execution ID (`reviewer_run: subagent:<uuid>`) and exact `doc_sha256` in `docs/designs/reviews/2026-12-30-github-actions-group-bump-7059/{comprehension,adversarial,readiness}.md` (each `>= 400` chars and concise <= ~120 lines to preserve `pr-size` headroom, `verdict: GO`, `blockers: 0`).
   - Stamp with `node scripts/design-review-gate.js stamp docs/designs/2026-12-30-github-actions-group-bump-7059.md --author-run <author-session-uuid>` (enforcing four distinct run IDs) and verify in exact PR mode with `PR_BODY` exported so `revisionHashesAt` runs locally:
     `PR_BODY="Design-Doc: docs/designs/2026-12-30-github-actions-group-bump-7059.md" node scripts/design-review-gate.js check --base origin/main`.
   - Include `Design-Doc: docs/designs/2026-12-30-github-actions-group-bump-7059.md` and `Replaces #7059` in the PR body.
4. **Run the executable pre-push verification sequence (all checks must exit 0):**
   - **PR changed-line ceiling (`<= 1,000` lines, matching `.github/workflows/pr-size.yml`):** `node scripts/pr-size-check.js --base origin/main --head HEAD`
   - **Workflow YAML validation:** validate all 50 touched `.github/workflows/*.yml` files via `validateWorkflowYamlFiles` (`scripts/pr-finish-check.js` / Ruby Psych + `js-yaml`)
   - **Changeset check:** `node scripts/changeset-check.js --base=origin/main` (passes automatically because only workflows/tests/docs change, zero `package.json#files` runtime files change)
   - **Diff-scoped security-smell & CodeQL check:**
     - `node scripts/egm-preflight.js --base origin/main --doc docs/designs/2026-12-30-github-actions-group-bump-7059.md --json` (scans only `+` diff lines via `scanFilePatchesForSecuritySmells`, matching `pr-size.yml:79`; must report `securitySmells: []`), and
     - `node scripts/codeql-preflight.js --files tests/sonarcloud-workflow.test.js` (0 errors). Note: `node scripts/pr-finish-check.js` invokes whole-file `scripts/codeql-preflight.js` on `tests/deployment.test.js`, which flags 4 pre-existing untouched `execFileSync('bash', ...)` calls at lines `65, 738, 958, 1174` outside our diff; diff-scoped `egm-preflight.js` confirms zero new smells in our edits.
   - **EGM gate (PR mode with `PR_BODY`):** `PR_BODY="Design-Doc: docs/designs/2026-12-30-github-actions-group-bump-7059.md" node scripts/design-review-gate.js check --base origin/main`
   - **Authoritative ruleset congruence check:** `npm run rulesets:check`
   - **Permanent contract test suites:**
     - `node --test tests/sonarcloud-workflow.test.js` (SonarCloud scan/refresh SHA pinning + SHA parity, quality-gate polling, Python coverage),
     - `node --test tests/glama-mcp-start-contract.test.js` (`mcp-registry-publish.yml` and MCP registry manifest contracts),
     - `node --test tests/ci-cd-hygiene-audit.test.js` (GitHub Actions schedule and hygiene invariants),
     - `node --test --test-name-pattern="SonarCloud|Sentry release|managed GitHub Actions workflows" tests/deployment.test.js` locally on macOS (plus full `tests/deployment.test.js` on Ubuntu in `CI full suite`, since `tests/deployment.test.js:759` shells out to GNU `date -d` which exits non-zero on macOS BSD `date`).
5. **Open replacement PR `ops/actions-group-bump-7059`, verify all 11 PR-triggered checks, supersede `#7059`, and clean up the `ops/*` branch:**
   - Push `HEAD` to `origin/ops/actions-group-bump-7059` (no `automerge` label), open the ready PR with `Replaces #7059` and `Design-Doc: ...`, and confirm ALL triggered PR checks pass before merging:
     - `CI full suite`, `design-review` PASS, `pr-size` PASS,
     - `ship-gate`: `policy: SUCCESS` (applies `needs-igor`), `test: SUCCESS`, `flag: SKIPPED` (no `needs-fix`), `merge: SKIPPED`,
     - All other PR-triggered workflows on this diff: `proofs.yml`, `branch-contamination-guard.yml`, `npm-published-versions.yml` (protected), `docs-drift.yml`, `daily-user-journeys.yml` (triggers 3 matrix jobs: `checkout`, `claude-code`, `grok-build`), `netlify-visual-check.yml`, `freehand-real-binary.yml`, and `pq-receipts.yml`,
     - `0` unresolved review threads and `0` blocking (`High`/`Medium`) Entire findings.
   - Squash-merge cleanly via `gh pr merge <N> --squash` (never `--admin`), delete the remote `ops/actions-group-bump-7059` branch explicitly (`git push origin --delete ops/actions-group-bump-7059`, since `issue-pr-shepherd.yml:117` does not auto-prune `ops/*` branches), and close `#7059` referencing the merged replacement PR.
6. **Post-merge runtime verification across all 50 workflows:**
   - **Verified directly on PR CI (11 workflows, covering `actions/setup-node@v7.2.0` on Node `20`, `22`, `24`, and `24.x`):**
     1. `ci.yml` (Node `'20'`), 2. `design-review.yml` (Node `'20'`), 3. `ship-gate.yml` (Node `'20'`), 4. `branch-contamination-guard.yml` (Node `'20'`), 5. `docs-drift.yml` (Node `'20'`), 6. `daily-user-journeys.yml` (Node `'22'`), 7. `netlify-visual-check.yml` (Node `'22'`), 8. `pq-receipts.yml` (Node `'24'`), 9. `freehand-real-binary.yml` (Node `'24.x'`), 10. `npm-published-versions.yml` (**protected**, Node `'24.x'`), and 11. `proofs.yml` (`actions/checkout@v7.0.1`, matched by its `.github/workflows/proofs.yml` path filter).
   - **Remaining 33 `setup-node`-only workflows:** All 33 change **only** `actions/setup-node` `v7.1.0 -> v7.2.0` and are covered by PR CI's Node `20`/`22`/`24`/`24.x` runs above. Three protected Node `24`/`24.x` release workflows (`publish-npm.yml`, `publish-github-tarball.yml`, `mcp-registry-publish.yml`) do not execute on PR CI and must be verified on the next release/staging run.
   - **Verified post-merge via repo-read-only `workflow_dispatch` (no git commits or branch writes):**
     - Dispatch `design-drift.yml` and `eval-second-family.yml` (note: `eval-second-family.yml` calls OpenRouter if `OPENROUTER_API_KEY` is configured).
     - **Wait for `main`'s post-merge `CI` run (`CI lcov` job) to upload `coverage-lcov` FIRST**, then dispatch `sonarcloud.yml` (`sonarcloud.yml:131-133, 139-174` sets `MAX_ATTEMPTS=2; SLEEP_SECS=5` before falling back to a ~17-minute rebuild inside its 20-minute timeout). Note: Step 2 publishes a mainline baseline refresh to SonarCloud via `SONAR_TOKEN`, directly verifying `sonarqube-scan-action@v9.0.0` on `ubuntu-latest`; Step 1 PR/merge-queue quality-gate handoff is inactive under current `push: tags`/`workflow_dispatch` triggers and covered statically by contract tests.
   - **Observed on next natural run (avoiding side-effect pollution):**
     - `learning-benchmark.yml`: monitor the next daily `09:23 UTC` cron run (rather than pushing an extra row to `origin/benchmark-history`) to confirm `actions/checkout@v7.0.1` persisted credentials and `package-manager-cache: false`.
     - `sentry-release.yml`: triggers only on `push: branches: [main]` outside `.github/**`, `tests/**`, `docs/**` (no `workflow_dispatch`) and sets `continue-on-error: true` (line 38); explicitly inspect its run logs on the next runtime commit to `main` so a silent failure cannot go unnoticed.
     - `claude-code-review.yml`: triggers only on `push: tags: ['v*']` and `workflow_dispatch`, while lines 20–21 gate execution on `pull_request`/`issue_comment`; therefore `claude-code-action@v1.0.298` is unreachable under current triggers until PR/comment triggers are re-enabled.

## Risks, Limits & Rollback

### Risks & Mitigations
- **`zeroThreshold` meta-gates (`design-review.yml`, `ship-gate.yml`):** Both trigger on `pull_request` (executing the PR head's YAML), bump only `actions/setup-node` `v7.1.0 -> v7.2.0`, and are verified on this PR before merge.
- **Billing & release workflows (16 other protected workflows):** `npm-published-versions.yml` (Node `24.x`) executes on this PR; 14 others bump only `actions/setup-node` `v7.1.0 -> v7.2.0` (with `publish-npm.yml`, `publish-github-tarball.yml`, and `mcp-registry-publish.yml` flagged for next-release observation on Node `24`/`24.x`), and `sentry-release.yml` bumps `getsentry/action-release` `v3.9.1 -> v3.9.2`. No secrets, billing scripts, or publish steps change.
- **Non-PR-triggered workflows:** Mitigated by `package-manager-cache: false` on the three `v4 -> v7` `setup-node` workflows, upstream changelog audits, permanent YAML-parsed contract tests, and Step 6 post-merge verification.

### Accepted trade-offs
- **`config/ship-policy.json` comment wording vs. `AGENTS.md` merge authority:** `config/ship-policy.json:2` and `ship-gate.yml:104` still describe `needs-igor` as `"waits for Igor"`, while the later owner directive in `AGENTS.md` (2026-12-01) specifies that `needs-igor` suppresses unattended `ship-gate` auto-merge without holding a fully verified, EGM-stamped PR (only `do-not-merge` and `igor-review` hold). We do not modify `config/ship-policy.json` in this dependency-bump PR to keep scope strictly focused on workflow SHA updates; aligning the policy comment wording is deferred to a dedicated policy PR.

### Rollback Plan
Note: every `.github/workflows/**` path matches `config/ship-policy.json#humanReviewPaths` (lines 60–61), so even a single-file workflow rollback PR receives `needs-igor` from `ship-gate.yml` and merges via normal squash-merge rather than `ship-gate` auto-merge.
1. **Non-protected or sub-threshold single-action rollback (no EGM ceremony required):**
   - `SonarSource/sonarqube-scan-action`: revert both steps in `.github/workflows/sonarcloud.yml` back to `70bad232163b09d998ea0707ee80c0ec80798c16 # v8.5.1` (non-protected workflow; `v[89]` contract tests and SHA-parity assertion stay green).
   - `anthropics/claude-code-action`: revert the 1 line in `.github/workflows/claude-code-review.yml` back to `d305b0f28abc435c6c13fb5a49abec683fbfc74f # v1.0.296` (non-protected workflow).
   - `getsentry/action-release`: revert the 1 line in `.github/workflows/sentry-release.yml` back to `2e505a70ff06dac263413242aa3617fec90134e5 # v3` (2 changed lines `< minChangedLines: 20` and not in `zeroThreshold`).
   - Single scheduled/proof workflow (`design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml`, `proofs.yml`): for a CI-green rollback of `actions/setup-node` alone, downgrade the SHA to `949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0` while keeping `package-manager-cache: false` and `actions/checkout@v7.0.1`. If an incident requires rolling all the way back to `v4`, pin the 40-char `v4` commit SHAs and update the new regression test in `tests/deployment.test.js` in the same rollback PR (since `setup-node@v4` warns on the unknown `package-manager-cache` input).
2. **Repo-wide `actions/setup-node` rollback or `zeroThreshold` meta-gate rollback (`design-review.yml`, `ship-gate.yml`):**
   - Reverting `actions/setup-node` across 47 workflows (17 protected, `>20` lines) back to `949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0` — or reverting `design-review.yml` / `ship-gate.yml` — executes the `$BASE` (`main`) copy of `scripts/design-review-gate.js` and `config/design-review-policy.json` (`design-review.yml:57-62`), so a revert PR requires a stamped EGM doc.
   - **Emergency escape hatch:** If EGM ceremony latency or a broken `setup-node@v7.2.0` on a required PR check prevents a revert PR from landing promptly during an outage, the repository owner (never an automated agent bypassing controls) may push an isolated fast-forward revert commit directly to `main`, which is permitted by `config/main-branch-ruleset.json` (`bypass_actors: []`, enforcing linear history, no deletion, and no force-push); `design-review.yml:71-82` automatically opens a tracking issue for retroactive EGM review.

## Alternatives

- **Push tests and EGM docs directly onto Dependabot PR `#7059`:** Rejected. Violates `config/ship-policy.json#dependabotAllowedPaths`, triggers `.github/workflows/dependabot-automerge.yml` (arming native auto-merge outside `ship-gate` and GitHub-optional Entire checks), and skips `Check branch protection congruence` in `ci.yml`.
- **Use a `chore/*` replacement branch (`chore/actions-group-bump-7059`):** Rejected. `.github/workflows/agent-automerge.yml` matches `chore/*` and submits matching PRs to `scripts/pr-manager.js` (`trunk`). Using `ops/actions-group-bump-7059` without `automerge` keeps the PR outside both auto-merge workflows.
- **Accept Dependabot's raw unpinned `@v7` tags in the 4 `@v4` workflows:** Rejected. Mutable major tags weaken supply-chain immutability and risk silent tag retargeting on workflows holding `contents: write` (`learning-benchmark.yml`).
- **Skip `SonarSource/sonarqube-scan-action` `v9.0.0` or split into per-action PRs:** Rejected. Splitting causes Dependabot to recreate the grouped PR on its next schedule, and `v9.0.0`'s sole breaking change (`SQSCANGHA-211`) removes a Windows `unzip` dependency while `sonarcloud.yml` runs exclusively on `ubuntu-latest`.
- **Exempt Dependabot workflow bumps from `config/design-review-policy.json`:** Rejected. Dependabot grouped bumps cross major versions (`v4 -> v7`, `v8 -> v9`) and touch `zeroThreshold` billing/release/gate workflows — as shown by this review catching `setup-node` v6+ auto-cache in `learning-benchmark.yml`, unpinned `@v7` tags, `dependabot-automerge.yml`, and `agent-automerge.yml`.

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

<!-- design-review
verdict: GO
doc_sha256: 1f396c1679f1891a2feb14198296351f4dda61bfd24872aa6ef2382033385863
author_run: d7588621-19dc-43cd-9376-c86998995bb5
stamped_at: 2026-12-30T20:35:39Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-30-github-actions-group-bump-7059/comprehension.md
report_sha256 comprehension: 23f068d140ff6a679799298f6bfaaf6d990d57e92da89e88cbcb70bc64df88aa
review adversarial: docs/designs/reviews/2026-12-30-github-actions-group-bump-7059/adversarial.md
report_sha256 adversarial: 0a5d966bfe7e6759d95e75a48185e9520b34e8e4f0189f940fc2b8eff79e92ef
review readiness: docs/designs/reviews/2026-12-30-github-actions-group-bump-7059/readiness.md
report_sha256 readiness: 298648aea48d5d2ac53a4e74b6a0f54e9208493a115c83a354d5b72f3534d9a6
-->
