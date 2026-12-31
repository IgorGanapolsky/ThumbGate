---
"thumbgate": patch
---

Fix quadratic `accountAttribution` map copies in `scripts/project-catalog.js`, share `accountAttribution` across feedback and memory reads in `scripts/lesson-search.js` and `scripts/filesystem-search.js`, omit volatile `paidOrders.asOf` from the `/v1/metrics/real` cache key, and preserve SWR snapshots in `forgetRealMetrics()` via `markStale()` (AGENT-5170, Sentry THUMBGATE-1).
