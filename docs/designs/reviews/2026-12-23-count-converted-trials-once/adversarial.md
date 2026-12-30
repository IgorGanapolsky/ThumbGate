---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-23-count-converted-trials-once.md
doc_sha256: b2fd782c18d395c187cd3227c756357f2b30609507b108651b63584dd49f2e6a
reviewer_run: aab47f627bc4dc5a8
verdict: GO
blockers: 0
---

# Adversarial review

The reviewer read the design, `scripts/billing.js`, the tests and the Stripe SDK types.

## Blocker

None.

## Major

M1. Team checkout can fall back to the price found by lookup key `thumbgate_team_seat_24_monthly` (`scripts/billing.js` `ensureTeamSeatPrice`), so reading only the configured id can still drop Team charges, or report `ok` while doing it. Fix: also resolve the lookup-key price, read-only.
M2. "Catalog covers every plan sold" was not what the plan did: Pro annual and an overridden Pro monthly price can sit on other products. Fix: every id from `configuredCheckoutPrices()`.
M3. A truncated invoice list, newest first, can date a renewal as a new conversion. Fix: emit only when the list reaches back to the session.
M4. A failed invoice pass could replace a good public count with a lower one, and an invoice error inside the existing `try` would read `unavailable`. Fix: own `try` and a cache rule.
M5. The summary goal depended on per-charge reconciliation, which times out in production. Fix: feed the session-plus-invoice rows into the summary, or narrow the goal.
M6. The test plan named a missing table and could pass without production behaviour: fake charges must have no `invoice`; several cases missing.

## Nit

Merge precedence not listed; a pair that straddles a window edge shows in both windows; a checkout row written more than 72 hours after its charge is still counted twice; the converted row's `provider`, `status`, `amountKnown`, `customerId` and `event` were not specified; `tests/metrics-real-endpoint.test.js` has a $0 session and no `invoices`; "one Stripe call" can be five.

## Resolution

M1 and M2: section 1. M3 and M4: section 2. M5: new section 3. M6: table added and test list rewritten (step 6). Nits: section 4 lists the merge precedence, Risks records the window edge and 72-hour limits, section 2 specifies the row, the test file is in Files, and Risks gives the read caps.

Verdict: GO
