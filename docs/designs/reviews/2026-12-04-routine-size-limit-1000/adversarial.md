---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-04-routine-size-limit-1000.md
doc_sha256: c540fbd39fa02d25531d32a4ce42509629dad418688dcfeee73a56a6f2c2c1b8
reviewer_run: a1ad568c94e4f7c32
verdict: GO
blockers: 0
---

# Adversarial (design critic) review

Fresh egm-design subagent, persona agents/design_critic.md, standard feature-spec-standard.md. Read the doc, config/ship-policy.json, scripts/ship-policy.js, tests/ship-policy.test.js, docs/ops/ship-pipeline.md and .github/workflows/ship-gate.yml. Confirmed: no code change needed (ship-policy.js:146-149 read auto.maxChangedLines), Dependabot skips the size check (:135-138), the gate rejects only when changedLines > maxLines (:152), 20 tests, policy read from main (ship-gate.yml:70-74).

## Blockers

None.

## Majors (and resolution)

1. Drift mitigation overstated: file() adds 1 deletion, so the cases are 901 and 1,101 lines and any limit 901-1,100 passes; CLAUDE.md is never read. Resolved: the test asserts the value is 1000 and checks 1,000 lines auto and 1,001 human (with the reason text). Risks now say CLAUDE.md and ship-pipeline.md wording are not tested.
2. Benefit not measured and success check cannot fail. Resolved in part: the doc says the 601-1,000 band was not counted per PR, and the success check is now concrete: from 2026-12-04 to 2026-12-11, zero ship-gate comments whose only needs-Igor reason is a size between 601 and 1,000 lines with 40 files or fewer.
3. Risks omit weaker review on the newly auto-merged band (AI review not required, CodeRabbit rate-limited; gate tests selected by name, full suite only on release tags). Resolved: both named under Accepted trade-offs, with the mitigation of tracking reverts for the band in the weekly npm run claude:value run (revert count was 0 of 299 in the baseline week).

## Nits (and resolution)

4. "only the label remains" misstates the gate: the merge job runs only on an auto verdict. Resolved in the Problem and Alternatives wording.
5. Rollback described two ways. Resolved: both say revert the squash commit.
6. Coordinator request and zero-threshold claim unsourced. Resolved: zero-threshold cited to config/design-review-policy.json (zeroThreshold.paths lists config/ship-policy.json); the coordinator request is in the project thread linked from the PR body.
7. Lockfile trade-off covers bots only. Resolved: one sentence on agent PRs that bump dependencies; not measured.

VERDICT: GO
