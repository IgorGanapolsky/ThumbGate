# Concepts brief: a $0 trial is not a paid order

Written by the Elephant for an autonomous run, so the questions below were answered from the repository and project memory. Honest order of events: most of the code in PR 6883 was written before this brief. The design review was started when the second review round took the billing change to 20 lines and the `design-review` check failed.

## Questions and assumptions

- What counts as paid? Money charged above zero. Assumption: Stripe's `payment_status` alone is not enough, because a $0 trial checkout can report `paid` (seen on a live Team trial checkout on 2026-12-23).
- Who reads this? The buyer (welcome email, success page) and the owner (checkout funnel, Money view, paid-order counts).
- Do old ledger rows need rewriting? No. The rule is applied when rows are read.
- Out of scope: prices, trial length, who gets a trial, recording invoice payments.

## Agreed direction

Read the amount, not only the status, everywhere a checkout is called paid or a trial. A record that only ever charged $0 is not an order at all, so it must not be counted as paid and must not be counted as an unidentified order either.
