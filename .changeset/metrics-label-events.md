---
"thumbgate": patch
---

`GET /v1/metrics/real` no longer calls telemetry events "real users". `real_users` is now `unflaggedEvents`, `byVisitorType.real_user` is now `unflagged`, and a `definitions` block says these are not counts of people. The downloads blog post now says installs, not people.
