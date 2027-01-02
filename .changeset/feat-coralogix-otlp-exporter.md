---
"thumbgate": minor
---

Add zero-dependency OTLP/HTTP JSON exporter (`scripts/otel-exporter.js`) streaming ThumbGate `PreToolUse` allow/warn/deny audit events and GenAI/MCP spans into Coralogix AI Center / Streama (`CORALOGIX_API_KEY` + `CORALOGIX_REGION`, `CX-Application-Name`, `CX-Subsystem-Name`, `cx.application.name`, `cx.subsystem.name`) or any standard OTLP collector, hard-disabled when `THUMBGATE_OFFLINE=1` or unconfigured.
