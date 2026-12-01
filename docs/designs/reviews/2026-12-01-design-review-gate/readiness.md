---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-01-design-review-gate.md
doc_sha256: 29566b591fc5ddb13da55c0ada4cabb704182f10c19f14c33a5fedc680702c14
reviewer_run: subagent:13ee30e38e1fd366
verdict: GO
blockers: 0
---

# Implementation-readiness review (Goldfish)

Persona `vendor/elephant-goldfish-model/agents/implementation_readiness.md`, standard `resources/document_standards/implementation-readiness-standard.md`. Each round was a new subagent of type `egm-implementation-readiness`, given the doc, the adversarial report and the linked code. The front matter records round 2, which read the final text (revision 6). Round 1 said NO-GO and is kept below.

## Round 2: GO (0 Blockers, 1 Major, 3 Nits) on doc_sha256 29566b59…

The reviewer verified every round 1 resolution against the code (with line references), every adversarial Round 4 Major, and spot-checked the Round 1 to 3 Blockers and Majors: all fixed and tested, or recorded as trade-offs.

| # | Severity | Finding | Resolution |
| --- | --- | --- | --- |
| 1 | Major | A Goldfish is not fully isolated: although the adapter sets `omitClaudeMd: true`, reading repository files injected `CLAUDE.md` and `.claude/rules/**` into this reviewer's context. The doc's claim that the setting keeps CLAUDE.md out is not true in this harness. It does not affect the CI gate's logic. | Recorded in the skill's and `docs/ops/design-review.md`'s Honest limits; the skill now tells each reviewer to disregard injected project instructions; empirical isolation check is a follow-up. The design doc's text is left as reviewed so this GO stays bound to it; the next revision of the doc corrects line 63. |
| 2 | Nit | The plan has no phases. | Accepted: the work is built; phases matter only for a re-implementation. |
| 3 | Nit | Plan item 8 does not name the scorecard fields. | Accepted: `docs/ops/design-review.md` lists them. |
| 4 | Nit | No temporary-repo test of the PR revision range (merge-base..head). | Accepted: the rule is tested in memory through `stamp`; a CLI case is a follow-up. |

## Round 1: NO-GO (1 Blocker, 1 Major, 4 Nits) on revision 5

Fresh subagent of type `egm-implementation-readiness`, given the doc, the persona, the standard, the adversarial report and the linked code. It confirmed every Round 1-3 adversarial Blocker fixed in code and tested, and Round 4 Majors 1 and 3 resolved.

| # | Severity | Finding | Resolution |
| --- | --- | --- | --- |
| 1 | Blocker | Adversarial Round 4 Major 2 was only half fixed: `verifyVendor` accepted the head manifest pin, but `verifyDoc` still compared `egm_commit` with the base policy's `upstream.commit`, so an upstream update's own design doc could never pass. | `evaluate` accepts the head policy's `upstream.commit` for `egm_commit` when `config/design-review-policy.json` is in the change. `evaluate`-level test added (refused without the policy change, accepted with it). Policy text corrected. |
| 2 | Major | The push path (no `PR_BODY`: links from commit messages and docs in the range, revision check skipped, real merge base) had no automated test. | New CLI test on a temporary git repo with `PR_BODY` unset: a range adding a stamped doc and its reports passes; a range with only an unstamped draft doc fails. Listed in Plan item 6. |
| 3 | Nit | `evaluate` signature in the plan omitted `readBase`; export list omitted `splitStamp` and `verifyVendor`. | Plan item 3 updated. |
| 4 | Nit | "`verify` runs the same checks" was not true: it skipped the earlier-revision check. | `verify` now checks earlier revisions across history; the doc says only `check` knows the change's range. |
| 5 | Nit | Linked doc paths with `..` passed the doc-root prefix check. | Refused. |
| 6 | Nit | On the installing PR the ship gate reads `ship-policy.js` from `main`, so `expectedChecks` is not enforced for it. | Stated under "Bootstrap run". |
