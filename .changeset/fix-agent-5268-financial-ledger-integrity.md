---
"thumbgate": patch
---

Provision a self-protected local runtime monotonic financial ledger anchor and integrity key (`~/.thumbgate/runtime/financial-ledger-anchors.json` and `financial-ledger.key`) for local MCP purchase-requisition workflows when no remote anchor URL is configured, resolve MCP financial options dynamically per call, preserve cross-key head continuity without discarding history, and surface underlying anchor errors in ledger verification failures (`AGENT-5268`).
