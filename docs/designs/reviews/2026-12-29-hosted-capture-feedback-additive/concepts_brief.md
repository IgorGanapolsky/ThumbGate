# Concepts brief: add-only `capture_feedback` on the hosted connector

Elephant brainstorm, no code. Nobody was available to answer questions, so the assumptions are written here.

## Idea
Let the hosted `/mcp` tool `capture_feedback` be served with `readOnlyHint:false, destructiveHint:false`, so a connector app that keeps "Always allow" for non-destructive tools can offer it. Do it only if the tool really does add and never rewrites.

## Why
Igor (voice, 2026-12-28) wants "Allow always" so ThumbGate stops prompting. Anthropic's connector docs say destructive tools always prompt. PR 7131 already made hosted `prevention_rules` read-only. `capture_feedback` is the one hosted tool still labelled destructive, and it is destructive for a real reason: a repeat lesson is merged into the earlier row in place.

## Assumptions (answered from the repo and memory)
1. Hosted means the MCP server runs with a tenant data scope (`tenantDataScope()`), reached through `callOptions.hosted` in `adapters/mcp/server-stdio.js`.
2. Local CLI, hook and stdio users keep today's merge. Only hosted changes.
3. "Additive" is judged by what a person could lose: nothing they or an agent wrote may be changed or removed. Counters that can be rebuilt from the log are derived data.
4. The evidence that the label helps is weak (user reports: claude.ai web yes, Claude Desktop chat no; nothing from Anthropic). So the design must be cheap and reversible.
5. A label that can drift from the behaviour is worse than no label. They must switch together.

## Smallest version
On hosted, a repeat leaves the earlier lesson exactly as is. The repeat is written as a new line in a new file, `memory-repeats.jsonl`. The lesson's count is derived (original count plus repeat lines) at the one place that needs it, auto-promotion. No reader of `memory-log.jsonl` changes.

## Open questions the doc must answer
- Is a derived count honestly additive under the MCP spec wording?
- What else does a hosted capture overwrite (summary file, marker, SQLite bumps)?
- What do readers show for a lesson that was repeated (stale count)?
- Rollback, and a cheap test of the label before building.
