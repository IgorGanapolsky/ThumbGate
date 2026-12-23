---
"thumbgate": patch
---

`GET /v1/metrics/real` now has a `people` block for the last 7 and 30 days: visitors whose browser ran the page script, shown apart from unknown and automated visitors. Script clients such as python-requests, and a truncated browser string used by a credential scanner, are flagged as automated on web page events.
