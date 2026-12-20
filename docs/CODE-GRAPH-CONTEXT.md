# Find the relevant code and tests before editing

Google Cloud's [Spanner code graph article](https://cloud.google.com/blog/products/databases/cut-ai-coding-agent-token-costs-with-code-graphs-on-spanner) shows how querying definitions and their relationships can reduce repeated file reads. This local helper indexes only the source strings supplied by the caller. It makes no network requests and needs no database.

## Try a lookup from the repository root

```sh
node <<'JS'
const fs = require('node:fs');
const { buildGraph, contextForSymbol, blastRadius } = require('./scripts/code-graph-context');
const source = 'scripts/code-graph-context.js';
const files = [source, 'tests/code-graph-context.test.js'];
const graph = buildGraph(Object.fromEntries(files.map(file => [file, fs.readFileSync(file, 'utf8')])));
const answer = contextForSymbol(graph, 'excerpt', { tokenBudget: 500 });
console.log(answer.slice);
console.log({ truncated: answer.truncated, boundaryUnknown: answer.boundaryUnknown });
console.log(blastRadius(graph, source).tests);
JS
```

Build once for the selected revision, reuse the graph across questions and rebuild after edits. Check the definition, callers and affected tests against the source before changing behavior.

- If `found` is false, check whether the defining file was supplied. An empty result cannot establish that a symbol is unused.
- If `truncated` is true, the excerpt exceeded the budget. If `boundaryUnknown` is true, the helper fell back to a window of at most 12 lines. Read the indicated source range in either case.
- Multiple definitions require disambiguation. File-level references include literal imports, simple direct calls and named map callbacks. A dependency in `callees` may belong to another function in the same file.
- The index uses text patterns. Comments, strings, formatting, aliases, dynamic calls and nested scopes can introduce mistakes. Even an unflagged block can be incomplete. Test discovery is a starting point, never a reason to skip required checks.

## Measure a real task

First confirm the answer contains the needed decision and identifies the correct tests. Compare the same task and revision with and without retrieval. Record all tool calls, retries, elapsed time and model-reported usage, including indexing overhead when applicable.

`tokens` estimates the excerpt size as its JavaScript string length divided by four, rounded up. `tokenSavingPct` compares that estimate with the distinct definition and caller files. It excludes response metadata and follow-up reads. Neither field measures billed tokens or cost.
