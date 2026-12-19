# Wiring & readiness checklist — reference

Detailed reference for the thumbgate-doctor skill. Load only when you need to interpret a
specific failing check.

## `npx thumbgate doctor`
Audits the local wiring and prints a readiness verdict (exits non-zero unless `ready`). Checks
typically include:

| Check | Failure means | Fix |
|-------|---------------|-----|
| PreToolUse hook | gates can't intercept tool calls | `npx thumbgate init` |
| SessionStart hook | recall/primer doesn't run at session start | `npx thumbgate init` |
| MCP server registered | the `mcp__thumbgate__*` tools aren't available | `claude mcp add thumbgate -- npx -y thumbgate serve` |
| Lesson store present | no place to read/write lessons | `npx thumbgate init` |
| Statusline | no inline status; cosmetic, not blocking | optional statusline setup |

Add `--json` for a machine-readable report when scripting.

## `check_operational_integrity` MCP tool
Checks whether the MCP server can evaluate the requested operation. A response confirms that MCP path answered, not that a particular host invoked its PreToolUse hook.

## After an update: check the files and the behavior independently

- In a source checkout, `npm run enforcement:provenance` compares the bytes of recognized, configured hook scripts inside that checkout with one pinned commit resolved from `origin/main`. Exit 0 means the script references it inspected match. An unresolved ref, no recognized references, unreadable files, or a mismatch is not a pass.
- This file audit does not certify installed packages outside the checkout, infer which copy an existing session loaded, or prove any hook ran. Use a clean session in the actual host and check that a harmless, explicitly scoped test rule produces an attributable ThumbGate decision receipt. Without a receipt, live enforcement remains unverified. Record which host and version produced it; do not extrapolate to other machines.
- If local wiring or the MCP check fails, inspect the specific failing check before repairing or reinstalling anything.

## Scope boundary
This skill diagnoses **setup only**. It does not list rules, show enforcement stats, or create
rules — route those to the thumbgate-rules, thumbgate-blocked, and thumbgate-guard skills
respectively.
