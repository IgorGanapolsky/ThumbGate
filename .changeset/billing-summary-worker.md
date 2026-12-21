---
"thumbgate": patch
---

Hosted API: `GET /v1/billing/summary` is computed in one child process at a time and shared between callers for up to two minutes, so slow or repeated callers can no longer freeze or crash the site. When it is busy the route answers 503 with `Retry-After`. The numbers and the local server's behaviour are unchanged.
