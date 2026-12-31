---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-31-mcp-mutation-approval-gate.md
doc_sha256: 8dd24698ed77674e978c12e1253feaf0936d8151e1fde71546294a80e337b158
reviewer_run: db941e6a-165f-45c5-b868-242245593e0e
verdict: GO
blockers: 0
---

**What this proposes**
`mcp-pin.js` caches/hashes boolean MCP annotations so drift denies via `checkMcpPins`. `classifyMcpTool` fails closed (overrides > annotations > heuristics > unknown=`write`). `mcp-mutation-approval.js` adds a person-only `mcp-approve` CLI and session store, wired into `security-baseline.js` with self-protection.

**How the existing system works, per this document**
`evaluateToolCall` runs `checkMcpPins` on third-party `mcp__<server>__<tool>` calls (hashing name, description, schema only). `classifyMcpTool` defaults unknown tools to `read`, with no session approval gate for mutations.

**Findings**
- **Major** (Plan §3–§4, L29/33/38): `[--scope-key]` is optional on `mcp-approve` (no `toolInput`), yet the gate matches `scopeKey`; omitted-flag behavior is undefined.
  - **Resolution (R2):** Made `--scope-key <64-hex>` mandatory on `thumbgate mcp-approve` (exit code 2 if omitted or malformed) so session-wide wildcards cannot be minted; `checkMcpMutationGate` prints the exact copy-pasteable `thumbgate mcp-approve ... --session <id> --scope-key <hex>` command.
- **Major** (Plan §2–§4, L23/31/36–39): `PreToolUse`, `strict: 'deny'`, and `BYPASS_IMMUNE`/hotfix bypass are undefined; `input.session_id` (`ctx` vs `toolInput`) and `customPolicies` vs `options.overrides` priority are ambiguous.
  - **Resolution (R2):** Added a Terminology section defining `PreToolUse`, `strict: 'deny'`, `BYPASS_IMMUNE` / `THUMBGATE_HOTFIX_BYPASS=1`, and `package-budget` receipts; specified `ctx.sessionId` is populated from the hook payload (`input.session_id || input.sessionId || options.sessionId || env.CLAUDE_SESSION_ID || env.THUMBGATE_SESSION_ID`), never from untrusted `toolInput`; specified exact override precedence (`options.overrides` > `customPolicies`).
- **Nit** (Plan §3, Files, L29/61): `scope` normalization and `package-budget` receipts are undefined.
  - **Resolution (R2):** Replaced field-subset `scope` extraction with full canonicalized `toolInput` hashing (`scopeKey = sha256(stableStringify({ server, tool, sessionId, input: canonicalize(toolInput) }))`) and defined `package-budget` receipts in Terminology.

Blockers: 0
Verdict: GO
