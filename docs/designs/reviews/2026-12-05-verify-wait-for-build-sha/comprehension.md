---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-05-verify-wait-for-build-sha.md
doc_sha256: 2c31b265f69307457eecb48196457c3f60457f3d81cab8cb523ae4317cbc0d44
reviewer_run: a65c37070794e3007
verdict: GO
blockers: 0
---

# Comprehension review (fresh reviewer, read only the doc)

No Blockers; the reviewer could paraphrase every section.

## Major (all resolved or explained in later doc revisions)

1. The proof's identity check is nearly circular and the ancestry test is exercised only by hand. Resolved: the doc says so plainly (Plan step 4) and Risks says the parse and `merge-base` were exercised by hand, with an acceptance run.
2. Timeout arithmetic (10.5, 13, 30 minutes) is hard to reconcile. Resolved: Plan step 6 itemizes the budget and labels it an estimate.
3. `workflow_run` semantics assumed (`head_sha` meaning, artifact download needs `actions: read`, descendant case). Resolved: Plan steps 1 to 3 state them.
4. How `shouldDeploy` maps to the listed reasons is unclear. Partly resolved: the artifact is the same one `verify-deploy-comment.yml` reads; the scope job log line records the decision.
5. The dropped per-push signal has no stated owner. Accepted and written under Risks (status attaches to the main tip; receipts live in `verify-deploy-comment.yml`).

## Nit
Header round count, undefined project terms, unlinked run ids, ambiguous "revert this file", the 40 to 60 minute aside. The aside is now reduced to a single sentence; the rest accepted.

Verdict: GO.
