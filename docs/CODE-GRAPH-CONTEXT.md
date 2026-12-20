# Code-Graph Context Retrieval
Version: v1.0.0 — 2026-12-20

Source: Google Cloud, "Cut AI coding agent token costs with code graphs on
Spanner" (Dec 19, 2026). Reported benchmark: up to 50% fewer tokens, 65%
fewer tool calls vs multi-turn file scanning; agents spend 40–60% of turns
searching; loaded files re-bill every turn (cached); context dilution hurts
accuracy and hides blast radius.

## Adoption ($0, no Spanner)
`scripts/code-graph-context.js` — local deterministic graph, same pattern:
- Index: symbols (function/class/export), imports, call edges per file.
- Query: `contextForSymbol(graph, name, {tokenBudget})` → definition slice
  first, callers, callees, capped at budget. Unknown symbol → explicit
  not-found (never guess a file to read).
- Impact: `blastRadius(graph, file, depth)` → impacted files + test suites
  before editing (safer changes, per article).
- Rule for agents: graph query BEFORE grep/full-file reads; read slices,
  not files; re-query instead of carrying 50k tokens across turns.

## Token saving estimate method
`estimateTokens = ceil(chars/4)`. Saving % = 1 − sliceTokens /
(definition+caller full-file tokens), computed per query and returned in
the result — measured on our files, not Google's benchmark. Test fixture:
≥80% saving on symbol lookup vs reading definition+caller files whole.
Real-repo saving Expected lower; measure per task, log slice vs full.

## Not adopted
Spanner/SpannerOmni (paid/hosted, $0 law), SCIP compiler bindings
(future if regex graph false-positives bite), cross-repo zero-checkout
(single repo), MCP server wrapper (add only if agents actually query it —
subtract before you add).
