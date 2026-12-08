# Concepts brief: public paid-order count

Agreed idea: `GET /v1/metrics/real` (public, read by Carly's daily revenue brief) gains `paidOrders {allTime,last30Days,last7Days,basis}`: counts only. Source is Stripe: webhook ledger rows merged with Stripe-reconciled charges, because ledger rows have no buyer identity and reconciliation is what lets owner and test orders be excluded.

Assumptions (no one to ask, so decided from the repository): publishing a count is acceptable (the site already shows funnel counts); no amounts, addresses or ids ever leave; a Stripe failure must not break the endpoint.
