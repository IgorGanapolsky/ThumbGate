---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-23-zero-dollar-trial-not-paid.md
doc_sha256: bc37928d4b110e83bf5fbd810affdcc718db450e127f7060bf2a14493a79440c
reviewer_run: a2df7f634fc3f7aa4
verdict: GO
blockers: 0
---

Every Blocker and Major in the adversarial report was confirmed resolved in the document or the code, as far as the reviewer read it. The reviewer ran no tests (read tools only) and disregarded injected project instructions.

## Blocker

None.

## Major, and how each was resolved

1. Provisional: `reportPosthogPayment` is not gated at its call site, and the reviewer had not read the function. Resolved by reading it (`scripts/billing.js`, function `reportPosthogPayment`): it returns early when `session.amount_total <= 0`, so no payment or revenue event is sent for a $0 trial. The reviewer said to drop the finding in that case.

## Nit

1. "Known amount" in the Terms paragraph includes a currency; the ledger and cohort filters check `amountKnown` and an amount of 0. A $0 row is $0 in any currency, so the filters are intentionally looser.
2. `scripts/activation-tracker.js` counts only `checkout_success_page_view` as a paid checkout, so a $0 trial is no longer counted there. That matches the goal.
3. No test asserts that `purchase_attribution` is still sent for $0. Left as is.
4. Step 4 gives no command: the files are run with `node --test <files>`.

## Not checked by the reviewer

The reviewer did not locate the Marketplace test. It is `tests/billing.test.js`, "a free GitHub Marketplace plan keeps its row and reconciles, but is not an external paid order", and it passes.
