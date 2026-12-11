---
"thumbgate": patch
---

Pricing page: the Team seat form now records a checkout_start event on a valid submit (its button has no link, so the click handler missed it) and shows the calculated monthly total (seats x $24, $0 today during the 14-day trial) before checkout.
