---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-23-zero-dollar-trial-not-paid.md
doc_sha256: f27a5034e8af9d74deea495344e34a16a70d1be93b7a9a48cd4659c7902ffe16
reviewer_run: a792a48a3e1f6838d
verdict: GO
blockers: 0
---

Third adversarial round, each in a new reviewer. This report is the third round's findings. The first two rounds said NO-GO.

## Earlier rounds

- Round 1 (run a751b6276be38deae, doc 7d63e31d): NO-GO, 2 Blockers. The billing summary still counted $0 rows as paid orders and customers; the success page, GA, Plausible, the funnel `paid` rows and checkout depth were missed. Major: access gates must not read the amount; $0 groups were skipped after classification; no risks section. All fixed in code and text.
- Round 2 (run a5b14ae35fef4f717, doc 2044b957): NO-GO, 1 Blocker. The ledger filter also dropped free GitHub Marketplace rows, which created false unreconciled paid events. Fixed by filtering Stripe rows only. Its Majors (cohort funnel, visitor journey, signals that stop firing) were fixed or recorded as limits.

## Round 3 findings and resolutions

No Blockers.

Major
1. The rollback claim was false: events not sent are not backfilled. Resolved: Risks and limits now says so.
2. Suppressing `purchase_attribution` destroyed data without helping the goal, and GA and attribution were not in the follow-up. Resolved: the beacon is sent again, and the follow-up now names GA and AI attribution.

Nit
3. The diagnostic script is not only manual. Resolved: the reason is corrected.
4. Cohort Paid and external paid orders leave out free Marketplace rows while `revenue.paidOrders` keeps them. Resolved: stated as intended.
5. Test claims were thin. Resolved in part: the sentence now claims only the webhook test, and a cohort test was added. No separate $0 test exists for `getCheckoutSessionStatus`; its access gate is not edited.
6. No security or scale statement. Resolved: added.

## Outside this change

The reviewer read, without running it, that the webhook's `sessionId` is overwritten by the visitor's session id, so a charged checkout may be counted twice in `revenue.paidOrders`. Not changed here; reported as a follow-up.
