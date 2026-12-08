---
"thumbgate": patch
---

Every MCP tool ThumbGate advertises now follows the MCP tools spec: closed inputSchema (additionalProperties:false), a description on every property, explicit readOnly/destructive/idempotent/openWorld hints, and an object outputSchema backed by structuredContent. A test fails if a tool regresses.
