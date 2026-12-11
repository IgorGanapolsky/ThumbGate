---
"thumbgate": patch
---

`thumbgate init` now ends with one line on how to turn on anonymous usage counts (`npx thumbgate telemetry on`), shown only to people who never chose; an explicit "off", `DO_NOT_TRACK=1` or `THUMBGATE_NO_TELEMETRY=1` keeps it silent. `/v1/metrics/real` now says in its activation funnel that counts are a floor: since 1.85.0 installs report only after opting in, so a low "returned later" number is missing data, not churn.
