# Concepts brief: save converted-trial revenue

Written without a live question-and-answer round (autonomous run). Assumptions come from the repository.

- A trial checkout records a $0 row in the revenue ledger. The first payment, about 14 days later, records nothing.
- Stripe-backed views already derive the sale at read time from the completed-checkout listing plus paid invoices (`addConvertedTrials` in `scripts/billing.js`, added by PR 6904).
- Ledger-only views (`getFunnelAnalytics`, `getBusinessAnalytics`, `getBillingSummary`) therefore show a paying ex-trial customer as no sale.
- Goal: ledger-only views count that sale once, with the right amount and date.
- Constraints: no change to Stripe settings, prices or secrets; no new personal data stored; never count a trial that has not paid.
