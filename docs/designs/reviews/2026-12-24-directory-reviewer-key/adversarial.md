---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-24-directory-reviewer-key.md
doc_sha256: e8307072501b2d82e7a6bd693194261de082bb224a06c63f98617dee84196bcd
reviewer_run: a3ea51f730e32e857
verdict: GO
blockers: 0
---

# Adversarial review (read revision 9; revisions 10 and 11 changed only function signatures, the Files list and a kind note)

Revision 8 (run a5eb7326897f20a14) found no blockers and four majors: sweep rule (a) could delete a paid tenant through an edited partition, backfillHostedAccountActivations and paymentAccessCheck would count review keys as paid, agents could not list or revoke without reusing the owner's login, and the seeding contract was under-specified. Revision 9 fixed all four (identity check dirrev- plus hashDataIdentity equals partition, metrics exclusions, agents do not mint or revoke, seeding detail) and this run (a3ea51f730e32e857) confirmed each against the code with no new blockers or majors. This report is for revision 9, not the final text; revisions 10 and 11 did not change a mechanism.

Earlier rounds, all fixed: af29016d5bf5fb9e4, ae8548554887bfa28, a64934a19c94dcea7, a9bd1e34732b85e36, abe290bd0fc9d3ebb, a2b2db96d1e5cc429, a07e0e277d8f43748.

verdict: GO
