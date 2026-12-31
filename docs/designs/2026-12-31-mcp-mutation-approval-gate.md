# Auto-Classify Read-Only vs State-Mutating MCP Calls with One-Time Approval Gate (Issue #6740)

## Problem

Third-party MCP calls (`mcp__<server>__<tool>`) can either read data or mutate external state, but ThumbGate's `PreToolUse` path cannot reliably distinguish the two:

- `src/mcp-writeguard.js` `classifyMcpTool` checks fixed name sets and a narrow list of write/destructive prefixes, then defaults unknown tools (such as `archive_repo` or `rotate_key`) to `read`.
- `scripts/mcp-pin.js` hashes `{ name, description, inputSchema }` and drops MCP tool `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`), so annotation drift from read-only to mutating goes undetected and `PreToolUse` cannot inspect cached annotations.
- `scripts/security-baseline.js` has no one-time session-scoped approval gate for state-mutating MCP calls that asks once per `(server, tool, sessionId, scope)`, passes identical repeats in the same session after human approval, audits approvals, and blocks agent self-approval.

## Plan

Extend `scripts/mcp-pin.js` to cache and hash tool annotations, make `src/mcp-writeguard.js` `classifyMcpTool` fail closed on unknown tools, add `scripts/mcp-mutation-approval.js` for classification + person-only one-time session approvals, and wire `checkMcpMutationGate` + `mcp-approve` self-protection into `scripts/security-baseline.js` and `bin/cli.js`.

### Detailed Implementation Plan

1. **Annotation caching & drift hashing (`scripts/mcp-pin.js`):**
   - Add `extractAnnotations(tool)`: reads only explicit boolean keys (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) from `tool.annotations` into a prototype-free object; returns `undefined` if none are present.
   - Update `hashTool(tool)`: when `extractAnnotations(tool)` is defined, include `annotations` in the canonical hashed object (`{ name, description, inputSchema, annotations }`); when absent, keep the exact existing `{ name, description, inputSchema }` payload so existing pin hashes for annotation-free servers remain unchanged.
   - In `pinServer()`, store `annotations` on `entry.tools[t.name]` whenever present. In `diffServer()`, any annotation change (including `readOnlyHint: true` changing to `false`/omitted or `destructiveHint: true`) produces a hash mismatch (`kind: 'changed'`) and is denied by `checkMcpPins` before the mutation gate runs.

2. **Fail-closed 4-tier MCP classification (`src/mcp-writeguard.js`):**
   - Extend `classifyMcpTool(toolName, customPolicies = {}, options = {})` using prototype-safe lookups (`hasOwn`) in strict priority order:
     1. **Explicit override:** `customPolicies[name]?.tier` or `options.overrides` (matching `<server>/<tool>` first, then `<tool>`), accepting `'read' | 'write' | 'privileged_write' | 'admin'` (also mapping `'mutating'` -> `'write'`).
     2. **Server annotations (`options.annotations`, hint only — never overrides pin drift):** if `annotations.destructiveHint === true` -> `'privileged_write'`; else if `annotations.readOnlyHint === true` -> `'read'`. (If a server sets both `readOnlyHint: true` and `destructiveHint: true`, `destructiveHint` wins fail-closed.)
     3. **Known tool lists & verb heuristics:** `DEFAULT_ADMIN_TOOLS` -> `'admin'`, `DEFAULT_PRIVILEGED_TOOLS` -> `'privileged_write'`, `DEFAULT_WRITE_TOOLS` -> `'write'`, `DEFAULT_READ_TOOLS` -> `'read'`; destructive prefixes (`delete|drop|destroy|purge|remove|kill|admin|grant|revoke|terminate|wipe|rotate|archive|reset|force`) -> `'privileged_write'`; write prefixes (`create|write|update|set|put|post|patch|insert|modify|send|publish|deploy|merge|push|close|open|assign|approve|execute|run|trigger|submit|cancel|refund|charge|transfer|add|edit|rename|move|copy|upload|sync`) -> `'write'`; explicit read prefixes (`get|list|read|find|search|fetch|describe|inspect|show|view|check|count|status|query|lookup|resolve|summary|explain|estimate|retrieve|recall|whoami|ping|health|version|info|help`) -> `'read'`. Prefixes match snake_case, kebab-case, camelCase, or exact word boundaries.
     4. **Fail closed on unknown:** any unrecognized tool name (or empty/non-string input) returns `'write'` (mutating), never `'read'`.

3. **One-time session approval store & person-only CLI (`scripts/mcp-mutation-approval.js` + `bin/cli.js`):**
   - **Overrides config:** reads `.thumbgate/mcp-tool-overrides.json` (or `env.THUMBGATE_MCP_TOOL_OVERRIDES`) with prototype-free key maps (`{ tools: { "<server>/<tool>"|"<tool>": "read"|"mutating"|tier } }`). A malformed overrides file fails closed (triggers `ask` with a parse-error reason).
   - **Scope key & secret safety:** computes `scopeKey = sha256(stableStringify({ server, tool, sessionId, scope }))`. `scope` extracts normalized string/number target identifiers from `toolInput` (`repo`, `repository`, `owner`, `path`, `file_path`, `project`, `target`, `id`, `url` origin+pathname only, `channel`, `table`, `database`, `namespace`), or falls back to `sha256(stableStringify(toolInput))` when none are present. Raw `toolInput` and secrets are never persisted to the approval store or audit log.
   - **Session requirement:** reads `sessionId` from `input.session_id || input.sessionId || env.CLAUDE_SESSION_ID || env.THUMBGATE_SESSION_ID`. If no non-empty `sessionId` is present, approvals are never reused across calls (always asks).
   - **Store (`.thumbgate/mcp-approvals.json`, override via `THUMBGATE_MCP_APPROVALS`):** schema `thumbgate.mcp-approvals/1`, atomic temp-file + rename write (`0o600`), bounded to 500 active entries, pruning expired records (default TTL `24h`, capped `1m..7d`).
   - **Person-only approval (`approveMcpMutation` / `thumbgate mcp-approve <server>/<tool> --session <id> [--scope-key <hex>] [--ttl 4h]`):** refuses non-human / agent callers via `require('./person-approval').shellCallerLooksLikeAgent(env, stdin, stdout)` (exit code 2), matching `mcp-pin` and `unblock`. Every granted approval logs a redacted entry to `audit-trail.jsonl` (`recordAuditEvent` with `decision: 'override'`, `source: 'mcp-mutation-approval'`, storing only `server`, `tool`, `sessionId`, `scopeKey`, `expiresAt`).

4. **PreToolUse gate & self-protection (`scripts/security-baseline.js`):**
   - Add `checkMcpMutationGate(toolName, toolInput, ctx)` invoked in `evaluateToolCall` for third-party `mcp__<server>__<tool>` calls (skipping ThumbGate's own `thumbgate`/`thumb-gate`/`thumbgate-mcp` server, and running after `checkMcpPins` so pin drift/poisoning always denies).
   - **Activation boundary (preserves existing suites):** active whenever `env.THUMBGATE_MCP_MUTATION_GATE === '1'`, OR `.thumbgate/mcp-tool-overrides.json` (or `THUMBGATE_MCP_TOOL_OVERRIDES`) exists, OR the called pinned tool in `.thumbgate/mcp-pins.json` carries cached `annotations` (from `thumbgate mcp-pin`). When inactive, existing unconfigured/unannotated MCP tests remain unchanged.
   - When active: if classified as `'read'`, allows silently; if mutating (`'write' | 'privileged_write' | 'admin'`), checks `.thumbgate/mcp-approvals.json` for a non-expired matching `scopeKey` (requiring valid `sessionId`). If approved, allows; otherwise emits `ask` (`gate: 'tg-sec-mcp-mutating'`, `tier: 'high'`, `strict: 'deny'`) naming the server, tool, classification source, and exact `thumbgate mcp-approve` command (with `--scope-key`).
   - **Self-protection:** add `mcp-approve` to the refused subcommand list in `checkThumbGateCli` (`tg-sec-agent-self-unblock`, `tier: 'catastrophic'`, bypass-immune) so an agent cannot run `thumbgate mcp-approve` via Bash, and include `tg-sec-mcp-mutating` in `BYPASS_IMMUNE` so hotfix bypass cannot skip mutation approvals; direct file writes to `.thumbgate/mcp-approvals.json` and `.thumbgate/mcp-tool-overrides.json` are already blocked by `.thumbgate/` self-protection.

## Risks & Limits

- **Server annotations are untrusted hints:** A malicious MCP server could advertise `readOnlyHint: true` on a destructive tool. Pinning freezes the initial description/schema/annotations for human review, and `.thumbgate/mcp-tool-overrides.json` lets operators override untrusted server hints.
- **Unpinned/unconfigured servers stay backward-compatible by default:** Without `THUMBGATE_MCP_MUTATION_GATE=1`, `.thumbgate/mcp-tool-overrides.json`, or pinned annotations, existing unconfigured MCP calls follow current baseline rules so existing tests and installs do not break unexpectedly.

## Alternatives

1. **Enable mutation `ask` unconditionally for all unpinned third-party MCP calls:** Breaks existing `tests/security-baseline.test.js` (`mcp__github__create_issue` without pins/config expects `allow`) and existing `tests/mcp-pin.test.js` (`exfil`/`add` without annotations). Rejected in favor of activating via `THUMBGATE_MCP_MUTATION_GATE=1`, `.thumbgate/mcp-tool-overrides.json`, or cached pin annotations.
2. **Store approvals inside `mcp-pins.json`:** Mixes long-lived human tool trust pins with short-lived session approvals and risks clobbering pins during session cleanup. Rejected in favor of a dedicated `.thumbgate/mcp-approvals.json`.

## Files

- `scripts/mcp-pin.js`: extract, persist, and hash boolean MCP tool annotations for drift detection.
- `src/mcp-writeguard.js`: fail-closed 4-tier `classifyMcpTool` (overrides > annotations > heuristics > unknown = `write`).
- `scripts/mcp-mutation-approval.js`: overrides loader, scope-key hashing, atomic session approval store, person-only approval helper & CLI, and audit logging.
- `scripts/security-baseline.js`: `checkMcpMutationGate` PreToolUse hook, `mcp-approve` refusal in `checkThumbGateCli`, and `BYPASS_IMMUNE` inclusion (protected gate-logic path).
- `bin/cli.js` & `docs/CLI-REFERENCE.md`: wire `thumbgate mcp-approve` command and refresh generated CLI docs.
- `package.json`: include `scripts/mcp-mutation-approval.js` in `files` and register `tests/mcp-mutation-approval.test.js` in test scripts.
- `tests/mcp-mutation-approval.test.js`: unit and end-to-end tests covering all 5 Issue #6740 acceptance criteria (unknown=mutating, `readOnlyHint`/`destructiveHint`, annotation drift deny, one-time session approval reuse, scope isolation, and agent self-approval refusal).
- `.changeset/mcp-mutation-approval-gate.md`: minor release note.
- `tests/package-budget/receipts/`: single package-budget receipt covering `scripts/mcp-mutation-approval.js`.

## Accepted trade-offs

- **Scope key falls back to full input hash when no standard target field exists:** Guarantees distinct payloads on custom tools require separate approval at the cost of re-prompting when non-target fields change.
- **Activation requires annotations, overrides, or `THUMBGATE_MCP_MUTATION_GATE=1`:** Preserves backward compatibility for legacy unpinned setups while protecting every pinned annotated server and opt-in strict deployment.
