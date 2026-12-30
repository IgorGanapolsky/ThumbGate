---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-30-deploy-signin-guard.md
doc_sha256: 3d5d8a21dc8c130fbe762295a802bb57a1bb1c31be7a24ebffe399e4820c09e9
reviewer_run: a5aa9d28cd27caafa
verdict: GO
blockers: 0
---
# Implementation readiness review (final text, fourth pass)

Earlier passes (three fresh reviewers) found Blockers that were fixed in the doc: the package budget is now receipt based, the Slack step and continue-on-error were removed (they conflicted with tests/deployment.test.js), and the rule table got an exact order. This pass found no Blocker. Verdict GO.

Major (clarifications, resolved at implementation and recorded here; the doc text was not changed so this verdict stays on the final hash)
1. The table had a hole: a before with hasSignIns false and an absent after file. Resolution: row 5 requires a readable after file; an absent after file with a before that is not true is row 4 (warning, exit 0). A test covers it.
2. Literal YAML for the two new steps and the exact cp position were not given. Resolution: the steps are named "Record sign-in baseline" and "Check saved sign-ins survived the deploy"; cp goes after the SHA-match test and before break. The PR shows the literal YAML.
3. A first guarded deploy could fail on persistent false for a reason unrelated to a wipe. Resolution: production health was read before building (checks.oauthStore.persistent is true, lastSaveError null), so a red first run would be a real finding.

Nit: the stale "Slack message" line in Accepted trade-offs is superseded by the one-line stdout of the script; a guard skipped because an earlier step failed is accepted; the receipt is generated after committing the code; ci-test-weights.json is intentionally untouched; a 503 health on the baseline probe yields no baseline by design.
