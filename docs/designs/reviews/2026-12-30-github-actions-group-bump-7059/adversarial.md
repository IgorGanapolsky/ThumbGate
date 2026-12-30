---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-30-github-actions-group-bump-7059.md
doc_sha256: 1f396c1679f1891a2feb14198296351f4dda61bfd24872aa6ef2382033385863
reviewer_run: subagent:205ce95e-0c92-49b7-8115-98f318abc9ec
verdict: GO
blockers: 0
---

# Adversarial Design Critic Review (`egm-design`)

Audited `docs/designs/2026-12-30-github-actions-group-bump-7059.md` (`1f396c16...`) against `vendor/elephant-goldfish-model/resources/document_standards/feature-spec-standard.md` and actual workflows, policies, rulesets, and tests in `/tmp/tg-wt-fix-7059`.

## Verified Controls (Pass)
- **Standard Compliance:** Covers Problem, Goals & Non-Goals, Plan, five technical Alternatives, Risks/Limits/Accepted Trade-offs, and two-tier Rollback matching `config/design-review-policy.json`.
- **Protected Inventory & SHA Accuracy:** All 18 protected workflows match `config/design-review-policy.json:62-120` (`zeroThreshold` on `design-review.yml`, `ship-gate.yml`), 0/32 non-protected match protected globs, and all 5 target 40-char SHAs match the inspected workflows and upstream tag refs.
- **Auto-merge Isolation & `ship-gate` Outcomes:** Branch `ops/actions-group-bump-7059` without `automerge` exits 0 in `agent-automerge.yml:105-117`; `ship-policy.json` forces `verdict=human` (`policy: SUCCESS` + `needs-igor`, `test: SUCCESS`, `flag: SKIPPED`, `merge: SKIPPED`).
- **Contract Tests & `PR_BODY` Gate Mode:** `tests/deployment.test.js:1249,1260,1534,1537-1618` and `tests/sonarcloud-workflow.test.js:40,62-64` enforce 40-char SHAs, SonarCloud parity, `v[89]` rollback compatibility, Ruby Psych `aliases: true` fallback, missing-`@` fail-closed guard, YAML/comment parity, and `package-manager-cache: false`.
- **Rollback Safety:** Single-action rollbacks stay CI-green without EGM; repo-wide/zero-threshold rollback aligns with `$BASE` gate execution and `config/main-branch-ruleset.json:13-21`.

## Findings (0 Blockers, 3 Majors, 5 Nits)

### Majors (resolved / accepted)
1. **Post-merge `push: branches: [main]` squash-commit check (`design-review.yml:14-15,52`):** Verified against `scripts/design-review-gate.js` that push-mode (`PR_BODY` unset) sets `revisions = null` and verifies stamp/review frontmatter cleanly without requiring intermediate commits, and we verify both `PR_BODY`-set and `PR_BODY`-unset gate checks locally before pushing.
2. **TOCTOU guard on merge (`ship-gate.yml:265`):** Accepted — when merging, execute `gh pr merge <N> --squash --match-head-commit <HEAD_SHA>` (re-confirming zero `do-not-merge`/`igor-review` labels) and delete `ops/actions-group-bump-7059` via `git push origin --delete` immediately after merge.
3. **Case-insensitive / subpath matching in `tests/deployment.test.js:1548`:** Fixed in `tests/deployment.test.js` by adding `/i` and optional `/[^\s@]+` subpath support to `managedActionRe` and `expectedCounts`, plus null-safe `jobs` guards and YAML parse caching.

### Nits (resolved / noted)
1. Line-range citations `design-review.yml:56-61` and `69-82` noted.
2. Both `Check branch protection congruence` (`ci.yml:145`) and `Check repository ruleset congruence` (`ci.yml:153`) share the `dependabot[bot]` skip condition and `GH_PAT || github.token`.
3. Fixed null-safe `jobs` check, redundant `execFileSync` require, and cached parsed YAML in `tests/deployment.test.js`.
4. Step 4 YAML check is covered by the YAML-parsed test; `codeql-preflight` confirmed zero new hits in our `tests/deployment.test.js` additions; Ubuntu CI runs the full `tests/deployment.test.js`.
5. `coverage-lcov` has `retention-days: 1` (`ci.yml:405`), so dispatch `sonarcloud.yml` within 24h of `CI lcov` upload; verify `pr-size` after adding all three concise reports.

Verdict: GO
Blockers: 0
