---
'thumbgate': patch
---

`GET /v1/metrics/real` now includes `paidOrders` (`allTime`, `last30Days`, `last7Days`): a count of Stripe-verified paid orders from the owner revenue ledger. Owner, test, refunded and duplicate payments are excluded, and the response carries no amounts, emails or ids.
