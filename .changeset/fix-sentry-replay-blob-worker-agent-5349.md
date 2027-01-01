---
"thumbgate": patch
---

Disable Sentry Session Replay's inline `blob:` compression worker (`replayIntegration({ useCompression: false })`, reusing the singleton instance across consent re-grant) so strict `script-src` CSP policies without `blob:` do not break `WorkerGlobalScope.importScripts('blob:...')` on public pages (`THUMBGATE-2`, `AGENT-5349`).
