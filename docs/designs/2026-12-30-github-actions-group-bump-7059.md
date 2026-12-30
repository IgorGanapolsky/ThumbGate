# GitHub Actions Group Dependency Bump (PR #7059)

- **Owner:** Igor Ganapolsky / ThumbGate release engineering
- **Date:** 2026-12-30
- **PR:** `#7059` (`dependabot/github_actions/github-actions-542d1e8381`)

## Problem

Dependabot opened PR `#7059` to update five GitHub Actions across 50 workflow files in `.github/workflows/`. Left unmerged, the workflows remain on older action releases (including unpinned `@v4` tags in four scheduled workflows and `actions/setup-node` `v7.1.0` with older `undici`). Because 18 of the 50 workflows fall under protected `billing`, `release`, or `gate-logic` paths in `config/design-review-policy.json` (more than 20 changed lines), the `design-review` gate requires an EGM design document and three independent Goldfish reviews (`GO`, `0` blockers). In addition, two unit tests (`tests/deployment.test.js` and `tests/sonarcloud-workflow.test.js`) hardcode `SonarSource/sonarqube-scan-action` to `v8.x.x` and fail when Dependabot advances the action to `v9.0.0`.

## Plan

1. **Pin every updated action to its verified full 40-character commit SHA** across all 50 touched workflows (replacing four unpinned `@v4 -> @v7` bumps in `design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml`, and `proofs.yml` with immutable commit SHAs):
   - `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1` (`v7.0.1`)
   - `actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce` (`v7.2.0` — bumps `undici` `6.29.0 -> 6.29.1`)
   - `SonarSource/sonarqube-scan-action@df8fcbf68e4d0aa897a60b23717c13dec6bfe079` (`v9.0.0` — breaking change removes Windows `unzip` dependency only; `.github/workflows/sonarcloud.yml` runs exclusively on `ubuntu-latest`)
   - `anthropics/claude-code-action@bbf0250c9672175517039bce8e01e0ec1dfc7b23` (`v1.0.298`)
   - `getsentry/action-release@83a53cd388fe80bdcb17f99958e3639774b6df01` (`v3.9.2`)
2. **Preserve all workflow permissions, triggers, concurrency groups, secrets, and step inputs unchanged.** Zero behavioral or permission changes are introduced to any billing, release, or gate-logic workflow.
3. **Update the two SonarCloud workflow contract tests** (`tests/deployment.test.js:1249` and `tests/sonarcloud-workflow.test.js:40`) from `v8\.\d+\.\d+` to `v[89]\.\d+\.\d+` while keeping commit-SHA format validation and pull-request/merge-queue quality-gate assertions intact.
4. **Validate all 50 workflow files** for strict YAML syntax (Ruby Psych / `js-yaml` via `scripts/pr-finish-check.js`) and confirm `tests/sonarcloud-workflow.test.js`, `tests/glama-mcp-start-contract.test.js`, `tests/ci-cd-hygiene-audit.test.js`, and `tests/deployment.test.js` SonarCloud assertions pass.

## Alternatives

- **Accept Dependabot's raw unpinned `@v7` tags in the 4 weekly workflows:** Rejected. Leaving mutable major tags in `design-drift.yml`, `eval-second-family.yml`, `learning-benchmark.yml`, and `proofs.yml` weakens supply-chain immutability compared to the 46 SHA-pinned workflows.
- **Skip `SonarSource/sonarqube-scan-action` `v9.0.0` or split PR `#7059` into per-action PRs:** Rejected. Splitting Dependabot's grouped PR leaves `#7059` open or causes Dependabot to reopen an identical grouped PR on the next schedule; `v9.0.0`'s sole breaking change affects Windows runners only, whereas `sonarcloud.yml` runs on `ubuntu-latest`.
- **Exempt Dependabot workflow bumps from `config/design-review-policy.json`:** Rejected. `AGENTS.md` forbids weakening protection rules to unblock a PR; reviewing the five upstream commit SHAs via EGM takes minutes and catches real supply-chain regressions such as unpinned tags.

## Files

### Protected files (`billing`, `release`, `gate-logic` — 18 workflows)
- `.github/workflows/audit-stripe-checkout-diagnostic.yml`
- `.github/workflows/deploy-railway.yml`
- `.github/workflows/deploy-verify.yml`
- `.github/workflows/design-review.yml`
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
- `.github/workflows/ship-gate.yml`
- `.github/workflows/stripe-bootstrap-catalog.yml`
- `.github/workflows/stripe-payment-link-update.yml`
- `.github/workflows/stripe-retire-service-offers.yml`

### Other updated workflows (32 workflows)
- `.github/workflows/agent-outcome-monitor.yml`, `branch-contamination-guard.yml`, `changeset-check.yml`, `ci.yml`, `claude-code-review.yml`, `claude-plugin-dist.yml`, `daily-user-journeys.yml`, `design-drift.yml`, `devto-publish.yml`, `docs-drift.yml`, `e2e.yml`, `enforcement-drift-watch.yml`, `eval-second-family.yml`, `freehand-real-binary.yml`, `learning-benchmark.yml`, `netlify-visual-check.yml`, `npm-legacy-redirect.yml`, `perplexity-command-center.yml`, `plugin-version-parity.yml`, `pq-receipts.yml`, `pr-stale-sweeper.yml`, `proofs.yml`, `railway-diagnostics.yml`, `refresh-proof-pack.yml`, `revenue-truth-audit.yml`, `rule-audit.yml`, `self-healing-auto-fix.yml`, `self-healing-monitor.yml`, `sonarcloud.yml`, `sync-github-about.yml`, `thumbgate-creator-platform-promo.yml`, `upstream-contribution-discovery.yml`

### Tests and EGM artifacts
- `tests/deployment.test.js`
- `tests/sonarcloud-workflow.test.js`
- `docs/designs/2026-12-30-github-actions-group-bump-7059.md`
- `docs/designs/reviews/2026-12-30-github-actions-group-bump-7059/comprehension.md`
- `docs/designs/reviews/2026-12-30-github-actions-group-bump-7059/adversarial.md`
- `docs/designs/reviews/2026-12-30-github-actions-group-bump-7059/readiness.md`
