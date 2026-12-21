---
"thumbgate": patch
---

Hosted API: `GET /v1/billing/summary` is computed in one child process at a time and shared between callers for up to two minutes, so slow or repeated callers of that route can no longer freeze the site. When it is busy the route answers 503 with `Retry-After`. The numbers and the local server's behaviour are unchanged. `revenue-status` no longer reads an error answer as zero revenue.
