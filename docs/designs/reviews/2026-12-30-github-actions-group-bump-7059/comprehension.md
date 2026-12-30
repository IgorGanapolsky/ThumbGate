---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-30-github-actions-group-bump-7059.md
doc_sha256: 094f36407c5cae8e6809af6c6b29b0de4f0a8a3be6125749797d621dc22970bd
reviewer_run: subagent:c69612d5-b7d0-47e4-a449-71c3c1411e86
verdict: GO
blockers: 0
---

# Comprehension Goldfish Review

## Summary
Standalone comprehension pass of `docs/designs/2026-12-30-github-actions-group-bump-7059.md` (`094f3640...`). The document clearly proposes replacing Dependabot PR `#7059` with a clean non-Dependabot PR pinning five GitHub Actions across 50 workflow files to 40-char commit SHAs with trailing version comments, setting `package-manager-cache: false` on the three `v4 -> v7` `actions/setup-node` workflows, hardening contract tests in `tests/deployment.test.js` and `tests/sonarcloud-workflow.test.js`, completing EGM reviews/stamping, and defining pre-push, post-merge, and rollback procedures.

## Findings (0 Blockers, 5 Majors, 3 Nits)

### Majors (all resolved in subsequent doc revisions before Readiness)
1. **Trigger model (`pull_request` vs `pull_request_target`) on `design-review.yml` / `ship-gate.yml`:** Clarified that both run on `pull_request` (executing the PR head's YAML) and removed the inaccurate `pull_request_target` mention from Rollback Plan.
2. **Inline definitions for `Check branch protection congruence` and `pr-size`:** Defined both checks inline (`ci.yml:138-157` non-blocking drift-monitor steps inside `suite`, plus local `npm run rulesets:check`; `.github/workflows/pr-size.yml` enforcing `<= 1,000` lines).
3. **Merge authority, `ship-gate` check outcomes, and direct-push ruleset:** Reconciled `AGENTS.md` (2026-12-01 directive) with `config/ship-policy.json` (`needs-igor`), explicitly documented `ship-gate` outcomes (`policy: SUCCESS`, `test: SUCCESS`, `flag: SKIPPED`, `merge: SKIPPED`), and cited `config/main-branch-ruleset.json` (`bypass_actors: []`, fast-forward direct owner push).
4. **GitHub-optional vs team-blocking Entire gates:** Clarified that `Entire Gates` is optional in GitHub branch protection (`optionalChecks`) while team policy (`docs/agents/entire-review.md`) treats open `High`/`Medium` trail findings as merge-blocking, and defined "trail".
5. **`package-manager-cache: false` rationale vs `design-review.yml`:** Clarified cache restore/save overhead and flake risk on `design-drift.yml` / `eval-second-family.yml` vs pre-existing `design-review.yml:39-41` left untouched under Non-Goals.

### Nits (resolved)
1. Clarified branch creation (`ops/actions-group-bump-7059` from `origin/main` with `#7059` commits, never merging `#7059` into `main`) and macOS BSD `date -d` local behavior on `tests/deployment.test.js:759`.
2. Reconciled all 50 workflows in Step 6 (11 PR-triggered + 33 `setup-node`-only + 6 post-merge/observed) and replaced "read-only" with "repo-read-only" noting SonarCloud/OpenRouter side effects.
3. Aligned `push: tags`, "four contract-test updates", `readiness` adversarial-report input, and `$BASE` (`main`) script provenance wording.

Verdict: GO
Blockers: 0
