---
"thumbgate": patch
---

Hosted API: `GET /v1/metrics/real` is computed in one child process at a time, shared between the callers that overlap and reused for a minute, so a call can no longer hold every other page for a few seconds. The numbers and fields are unchanged. When it is busy the route answers 503 with `Retry-After`. The hosted server also logs each time its thread stops for a second or more, with the processor time and disk reads of that stop.
