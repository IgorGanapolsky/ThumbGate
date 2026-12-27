---
"thumbgate": patch
---
MCP Registry server.json lists the hosted remote https://thumbgate.ai/mcp instead of the npm package, so the registry can publish current releases without npm. export-dpo-pairs.js accepts --input <path>, --output <path> and a bare input path, and reports a clear error when a path is missing.
