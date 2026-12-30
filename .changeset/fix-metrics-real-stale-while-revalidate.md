---
"thumbgate": patch
---

Serve stale-while-revalidate snapshots on hosted `GET /v1/metrics/real` and its Stripe paid-order reader while refreshing asynchronously in the background child process, eliminating 4–10s cold-miss stalls on periodic polling.
