---
"thumbgate": patch
---

Disable Sentry Session Replay blob-worker compression (`replayIntegration({ useCompression: false })`) and filter `WorkerGlobalScope` `importScripts` `blob:` NetworkErrors on `thumbgate.ai` while keeping `script-src` strict without `blob:` (`THUMBGATE-2` / `AGENT-5349`).
