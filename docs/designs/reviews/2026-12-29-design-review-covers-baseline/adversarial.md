---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-29-design-review-covers-baseline.md
doc_sha256: 72aa4ae872ec980405fa1fa94044655f866600d7d1e697f96918a42fa38e4d5a
reviewer_run: ad4e7b887652ca92b
verdict: GO
blockers: 0
---

Verdict GO, no Blocker. A first adversarial run (a4ea5a7fbd1e02e4b) said NO-GO: it saw the change already in the working tree and could not tell the base branch lacked it, and raised two Majors (open pull requests are not re-checked on merge; changes under 20 lines go unreviewed). The doc was revised and this new run re-audited it.

## Findings and resolution

- Major: the run on `main` that would flag a missed pull request does not start for merges made with the workflow token. Recorded under Accepted trade-offs, with the follow-up of asking for a new push on open pull requests that change the file.
- Nit: the assertion checks a path string, not that the file exists. Recorded under Accepted trade-offs.
- Nit: a new push is the reliable way to apply the new rule. Recorded.
- Nit: there is no urgent route around the review. Recorded.
- Nit: a revert's design needs all three reviews. Recorded.
