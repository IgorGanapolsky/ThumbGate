---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-23-count-converted-trials-once.md
doc_sha256: 67b7146ec523a28b78e122335b3facf004b6880a41b26985041c4a636c2398d6
reviewer_run: af6668dbc1b67e752
verdict: GO
blockers: 0
---

# Comprehension review

The reviewer read only the design document. An earlier run (ac0e867eb298d3290) said NO-GO with 2 Blockers: the test list named a table the document did not contain, and nothing showed how a converted trial becomes one order in the billing summary. The revision added the table, "How the figures are built today", the walk-through and section 3. This report is the second, fresh run.

## Blocker

None.

## Major, and how each was resolved

1. Whether checkout rows have a buyer email contradicted itself. Resolved: the ledger's row has none, the listing's row has the session's.
2. The summary goal looked unreachable in production, and the added price reads had no budget. Resolved: Goals now says which columns are guaranteed and when; section 1 says the reads count against the 3.5 seconds and are kept in memory for an hour.
3. "Owner and test-mode converted trials are excluded" had no described rule. Resolved: an "Exclusions" bullet.
4. "The current override" was not described, nor how source and campaign survive. Resolved in the "Merging" bullet and section 4.
5. The cache rule assumed an undescribed cache. Resolved in the "Public paid-order count" bullet and section 2.
6. The two matchers and `relatedPrices` were not introduced. Resolved: a "Matching a charge to a plan" bullet.
7. "Funnel records" were undefined. Resolved: a "Funnel records" bullet.

## Nit

"Step 4" meant section 4; "oldest kept session" did not say which time; a fully discounted $0 session is treated like a trial; the renewal line did not say what `paidOrders` reads; "a good read" was undefined. All reworded.

Verdict: GO
