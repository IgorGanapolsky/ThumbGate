---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-04-routine-size-limit-1000.md
doc_sha256: 0bc9730f7874861c1a36dcb3a560539dde01382636fec06f2eb3f46d4cbd1019
reviewer_run: a22fd66927fad5c48
verdict: GO
blockers: 0
---

# Implementation readiness review

Fresh egm-implementation-readiness subagent, persona agents/implementation_readiness.md, standard implementation-readiness-standard.md. Read the final doc, the adversarial report, config/ship-policy.json, scripts/ship-policy.js, tests/ship-policy.test.js, docs/ops/ship-pipeline.md, .github/workflows/ship-gate.yml and config/design-review-policy.json.

The doc matches the working tree on every point: ship-policy.json:16 is 1000 (copy-only :78 still 4000); ship-policy.js:146-152 reads auto.maxChangedLines and fails only on changedLines > maxLines, with the reason text the test expects; ship-pipeline.md:17 says 1,000; the test at tests/ship-policy.test.js:57-65 pins 1000, 1,000 lines auto and 1,001 human; 20 test blocks; withCode copy-only case still human on 79 files; design-review-policy.json:152 lists config/ship-policy.json under zeroThreshold.paths; ship-gate.yml:70-74 reads policy from main and the merge job (:173) runs only on auto; Dependabot skips the size check (:135-138).

Adversarial Major 1 resolved (exact-value and boundary asserts; untested wording named in Risks). Major 2 partly resolved and accepted (band not counted; falsifiable success check with a dated window). Major 3 accepted under Accepted trade-offs with revert tracking as mitigation. Zero-decision check passes: an engineer could make every change without asking.

## Blockers

None.

## Majors

None.

## Nits (recorded, not applied, to keep this review on the final text)

1. The doc does not say this PR itself edits a humanReviewPaths file, so the gate labels it needs-igor and the agent merges it by hand once green with zero open threads.
2. "Most of the remaining 26" does not say whether it was measured or estimated.
3. No mention of whether a .changeset note is needed (a config-only gate change is probably not release-relevant).

VERDICT: GO
