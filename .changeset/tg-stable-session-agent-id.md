---
"thumbgate": minor
---

Add durable per-session Agent ID (`scripts/session-identity.js`) persisted locally across hook invocations, pause/resume, and restarts (with 12h idle TTL and explicit reset on `SessionStart` `source: "clear"`), and propagate it to PreToolUse audit trails (`scripts/audit-trail.js`), AER-1 receipts (`scripts/aer1-receipts.js`), `first_block` activation telemetry (`scripts/activation-tracker.js`), CLI telemetry (`scripts/cli-telemetry.js`), and privacy-safe SHA-256 `session_id` joins in PostHog (`scripts/posthog-telemetry.js`) to repair the `cli_init` <-> `first_block` funnel join.
