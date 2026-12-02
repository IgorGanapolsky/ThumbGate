---
"thumbgate": patch
---

The PreToolUse hook is about 3x faster. Each tool call starts a fresh Node process, and dense lesson retrieval loaded the local embedding model (onnxruntime) on every call just to embed the query: about 340 ms of gate-check time on a real Mac, hook p95 1,157 ms. `thumbgate gate-check` now ranks lessons lexically (the same path used when no embedder is installed), so relevant past mistakes are still shown. Set `THUMBGATE_HOOK_DENSE_LESSONS=1` to bring dense recall back in the hook. The MCP server and other warm callers keep dense retrieval.
