# Gate logic

> **Implementation status:** Implemented. Evidence checked 2026-12-15: all 1 repo paths it names exist.

This note records the current MCP tool-schema precheck behavior; it does not change gate policy.

- `scripts/tool-contract-validator.js` resolves ThumbGate-owned MCP schemas from the local registry. Other MCP tools may resolve from `THUMBGATE_MCP_SCHEMA_CACHE`, whose JSON shape is `{ "<server>": { "<tool>": <inputSchema> } }`.
- The cache is read locally. An unset path, unreadable/invalid cache, or missing/non-object schema resolves to no schema; the precheck returns `checked: false` and skips validation. It does not fetch schemas over the network.
- When a schema is available, the validator checks the call input. For other servers' schemas, required-parameter errors are presence-only; ThumbGate-owned contracts retain their stricter checks.
- The focused precheck tests cover cached-schema validation and skipped/missing-cache cases. The hook test confirms warn-by-default behavior and denial in strict mode.

**Open test gap:** the focused tests do not verify definition pinning. This note does not prescribe pinning semantics; clarify the intended definition and add coverage before changing validator behavior.

Sources: [validator](https://github.com/IgorGanapolsky/ThumbGate/blob/main/scripts/tool-contract-validator.js), [precheck tests](https://github.com/IgorGanapolsky/ThumbGate/blob/main/tests/mcp-schema-precheck.test.js).