---
"thumbgate": minor
---

Audit export for security teams: `thumbgate audit-export --format cef` writes one CEF line per gate decision (Splunk, Sentinel, ArcSight) and `--format otlp` writes an OpenTelemetry OTLP/JSON logs document. Neither format carries the command or file path. `thumbgate blocks --notify` can now page through PagerDuty: point `THUMBGATE_BLOCK_WEBHOOK` at `https://events.pagerduty.com/v2/enqueue` and set `THUMBGATE_PAGERDUTY_ROUTING_KEY`. Both run on demand over the audit trail, never inside the gate hook.
