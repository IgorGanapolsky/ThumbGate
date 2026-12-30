---
"thumbgate": minor
---

Add zero-dependency Sentry observability to the hosted ThumbGate server: error capture with stack frames and secret redaction, sampled HTTP/MCP transaction traces, batched Sentry Logs v4.0.0 structured logs, CSP-compliant Browser SDK Loader with Session Replay on error (`replaysOnErrorSampleRate: 1.0`), and informational `checks.sentry` on `GET /health`.
