---
'thumbgate': patch
---

`paidOrders` on `GET /v1/metrics/real` now counts from one listing of completed Stripe Checkout sessions (buyer address and livemode come with each session) instead of the per-charge reconciliation that timed out in production, so the figure can be `complete: true`. One-time pack checkouts are counted, trials and 100%-off sessions are not, and refunds are not subtracted.
