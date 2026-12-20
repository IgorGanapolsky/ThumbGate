# Code Knowledge Graph Guardrails

Code knowledge graphs are useful context. ThumbGate is the enforcement layer that turns that context into pre-action checks before an AI coding agent edits, runs, deploys, or publishes.

This guide is for teams adopting code-graph tools such as [Google Cloud Spanner Code Graph (SpannerCG)](https://cloud.google.com/blog/products/databases/cut-ai-coding-agent-token-costs-with-code-graphs-on-spanner), Understand Anything, Graphify, code-graph MCP servers, or internal dependency graphs. Those systems cut exploratory token spend and show what the codebase looks like. They do not, by themselves, stop an agent from making a high-blast-radius edit without running affected tests.

## The Wedge

Use the graph to answer:

- Which files, functions, and services are connected?
- Which modules are high-centrality or high-risk?
- Which layers will a proposed change cross?
- Which tests, owners, or docs should be checked before editing?

Use ThumbGate to enforce:

- Block edits to high-centrality files until impact has been reviewed.
- Warn before a refactor touches multiple architectural layers.
- Block manual edits to generated graph artifacts (`spannercg.json`, `index.scip`, `.codegraph/index.json`).
- Promote known-good graph-guided workflows into reusable lessons.
- Convert thumbs-down feedback into durable prevention rules.

## High-ROI Gate Templates

The first rollout should stay narrow. Do not try to govern every node in the graph. Start with the three cases where context has direct execution value:

1. **Require diff impact before central edits**
   If a graph marks a file as central or critical, a write or patch should require an impact check first.

2. **Checkpoint cross-layer refactors**
   If one agent run crosses API, service, data, and UI layers, require a checkpoint and proof plan before continuing.

3. **Protect generated graph artifacts**
   Knowledge-graph output (`spannercg.json`, `index.scip`, `.codegraph/index.json`) should be regenerated from source, not hand-edited by the agent.

These templates are shipped in `config/gate-templates.json` under the `Knowledge Graph Safety` category.

## Zero-Spend Local Blast-Radius Mode

Compute multi-hop downstream callers, affected test files, crossed layers, and estimated token savings versus full-repo scanning directly from your local repository:

```bash
npx thumbgate code-graph-guardrails --scan-root=. --target-files=scripts/gates-engine.js --json
```

Or pass explicit signals after any external graph refresh (`SpannerCG`, `Graphify`, or internal MCP):

```bash
npx thumbgate code-graph-guardrails --central-files=src/api/server.js --layers=api,data --generated-artifacts=.codegraph/index.json --json
```

## Pairing with Google Cloud SpannerCG

Google Cloud's SpannerCG replaces multi-turn `grep` / full-file exploration with targeted graph traversals (reported up to 50% fewer tokens and 65% fewer tool calls) while keeping source code inside your perimeter and storing only graph metadata in your Spanner instance.

Pair SpannerCG with ThumbGate across Claude Code, OpenAI Codex, and Google Antigravity:

1. Index with SpannerCG (optionally with `--scip` compiler-verified bindings) and keep `spannercg.json` / `index.scip` protected via ThumbGate's `protect-graph-generated-artifacts` gate.
2. Query SpannerCG or `npx thumbgate code-graph-guardrails --scan-root=. --target-files=... --json` before editing high-centrality hubs so the agent loads only impacted slices instead of scanning the entire repo.
3. Require the affected test suites identified by the blast-radius graph to pass before committing or pushing.

## How To Position This Publicly

Do not pitch ThumbGate as a substitute for graph-based code understanding. That is false and weak.

Use this:

> Code graphs tell the agent what the system is. ThumbGate decides what the agent is allowed to do next.

That makes graph tools partners and demand signals, not enemies.

## Workflow

1. Generate or refresh the code graph (or run local `--scan-root` blast-radius analysis).
2. Label high-centrality files, architecture layers, and generated graph outputs.
3. Enable the three graph-informed ThumbGate templates.
4. Run one real AI coding task and execute only the affected test suites identified by the graph.
5. Turn any thumbs-down correction into a narrower pre-action rule.
6. Keep proof: command, blocked action, reason, and resulting rule.

The output is not a prettier dashboard. The output is a safer, lower-token agent run.
