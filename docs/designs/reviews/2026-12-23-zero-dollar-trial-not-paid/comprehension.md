---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-23-zero-dollar-trial-not-paid.md
doc_sha256: 7d63e31d457f25f298a49b9d488e61c0ec131c9b96259c0fe18df2662a6e3d9f
reviewer_run: adea40b2e69a3990e
verdict: GO
blockers: 0
---

The reviewer read only the document and its persona file.

## Blocker

None.

## Major, and how each was resolved in the current text

1. Plan item 6 did not say whether the mailer changes. Resolved: the Plan now says the mailer already renders Team trial wording from `trialing`, and that this PR's other mailer edits are setup steps, not billing logic.
2. The grouping rule could not be followed from the document (which key, what a "known amount" is). Resolved: the Terms paragraph defines the ledgers, `groupRevenuePayments` and a known amount.
3. "Paying customer" was named in the goal with no plan step, and the list of places was not said to be complete. Resolved: the Plan table lists every changed place; Risks and limits lists the unchanged ones.
4. The effect on the public count after a trial converts was not stated. Resolved: Risks and limits says it will read complete while omitting a converted trial.

## Nit

1. "Money charged decides paid" overstated the rule: resolved by separating access from counting.
2. A group with a $0 record and an unknown-amount record was not in the table: the rule is stated as "a known amount and none above 0 is skipped".
3. Team trial end date when the trial is off: the $0-for-another-reason limit is recorded.
4. Only the success page headline changes: intended.
5. Undefined names: the Terms paragraph and the table name each function.
6. Missing tests: test list extended.
