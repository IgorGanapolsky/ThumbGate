# ThumbGate documentation index

Start with the root [README](../README.md): install, what a 👍 and a 👎 do, what blocks and what warns, and pricing. The same material is on [thumbgate.ai/guide](https://thumbgate.ai/guide). This page lists the deeper docs. User docs come first; business, sales and dated audit notes are at the bottom and are not product documentation.

## Use ThumbGate

| Doc | When to open it |
|-----|-----------------|
| [../README.md](../README.md) | Install, the 👍/👎 table, enforcement defaults, `thumbgate unblock` |
| [GUIDE.md](GUIDE.md) | Phased setup with a verify step at each stage |
| [../README.md#unblock-a-gate](../README.md#unblock-a-gate) | A gate or hold stopped your agent: see what refused it and clear it |
| [host-compatibility.md](host-compatibility.md) | Which agents get a real block and which are advisory only |
| [MCP_AUTONOMOUS_SETUP.md](MCP_AUTONOMOUS_SETUP.md) | MCP stdio and autonomous setup |
| [../SECURITY.md](../SECURITY.md) | Reporting a vulnerability |
| [THREAT_MODEL.md](THREAT_MODEL.md) | What ThumbGate does and does not protect against |
| [SECURITY-AUDIT-2026-12-15.md](SECURITY-AUDIT-2026-12-15.md) | Every case we red-teamed ThumbGate with, first-run result next to the result on main |
| [../CHANGELOG.md](../CHANGELOG.md) | What changed in each release |

What blocks by default (1.59.0 and later): catastrophic commands (`rm -rf` on home or root, force-push, `git reset --hard`, `git clean -fdx`, `DROP TABLE`, `find / -delete`, cloud and cluster wipes), secret leaks, and attempts to kill or switch off ThumbGate. Everything else, thumbs-down holds and learned rules included, warns and counts its fires. `THUMBGATE_HARD_BLOCK_GATES` or `THUMBGATE_STRICT_ENFORCEMENT=1` turns warnings back into blocks.

## Install by agent

| Doc | Agent |
|-----|-------|
| [CLAUDE_DESKTOP_EXTENSION.md](CLAUDE_DESKTOP_EXTENSION.md) | Claude Desktop |
| [CURSOR_PLUGIN_OPERATIONS.md](CURSOR_PLUGIN_OPERATIONS.md) | Cursor |
| [CODEX_PLUGIN_OPERATIONS.md](CODEX_PLUGIN_OPERATIONS.md) | Codex |
| [guides/opencode-integration.md](guides/opencode-integration.md) | OpenCode |
| [guides/mcp-use-integration.md](guides/mcp-use-integration.md) | mcp-use |
| [../adapters/cline/INSTALL.md](../adapters/cline/INSTALL.md) | Cline |
| [../adapters/chatgpt/INSTALL.md](../adapters/chatgpt/INSTALL.md) | ChatGPT Actions |
| [learn/claude-code-guardrails.md](learn/claude-code-guardrails.md) | Claude Code and Gemini guardrails |
| [../plugins/claude-codex-bridge/README.md](../plugins/claude-codex-bridge/README.md) | Claude and Codex bridge |
| [../plugins/codex-profile/README.md](../plugins/codex-profile/README.md) | Codex profile |

## Guides

| Doc | Topic |
|-----|-------|
| [guides/cloud-agent-rules.md](guides/cloud-agent-rules.md) | Learned rules for cloud agents (`thumbgate export-rules`) |
| [guides/claim-gate-stop-hook.md](guides/claim-gate-stop-hook.md) | The "it's live needs proof" Stop hook |
| [guides/feedback-everywhere.md](guides/feedback-everywhere.md) | Giving 👍/👎 from any agent |
| [guides/developer-machine-supply-chain-guardrails.md](guides/developer-machine-supply-chain-guardrails.md) | Supply-chain guardrails on a developer machine |
| [guides/code-knowledge-graph-guardrails.md](guides/code-knowledge-graph-guardrails.md) | Code knowledge graph guardrails |
| [guides/](guides/) | All guides |

## How it works

| Doc | Topic |
|-----|-------|
| [HOW-WE-KNOW-IT-WORKS.md](HOW-WE-KNOW-IT-WORKS.md) | How each claim is tested |
| [VERIFICATION_EVIDENCE.md](VERIFICATION_EVIDENCE.md) | Proof artifacts behind public claims (append-only record) |
| [ARCHITECTURE-SCORECARD.md](ARCHITECTURE-SCORECARD.md) | Architecture scorecard |
| [RAG_PRODUCTION_ARCHITECTURE.md](RAG_PRODUCTION_ARCHITECTURE.md) | Lesson retrieval architecture |
| [diagrams/thumbgate_architecture.png](diagrams/thumbgate_architecture.png) | Stack diagram |
| [explanation/self-harness-governance.md](explanation/self-harness-governance.md) | Self-harness governance |
| [adr/](adr/) | Architecture decision records |
| [WORKFLOW.md](WORKFLOW.md) | Agent workflow contract |

## Contributing and releases

| Doc | Topic |
|-----|-------|
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | How to contribute |
| [SEMVER_POLICY.md](SEMVER_POLICY.md) | Versioning |
| [CHANGESET_STRATEGY.md](CHANGESET_STRATEGY.md) | Changesets |
| [RELEASE-ROLLBACK.md](RELEASE-ROLLBACK.md) | Rolling back a release |
| [ops/ship-pipeline.md](ops/ship-pipeline.md) | How PRs are reviewed and merged |
| [../AGENTS.md](../AGENTS.md) | Rules for coding agents working in this repo |

Docs and site copy are checked against the gate code on every PR and daily against thumbgate.ai (`npm run docs:drift`, `npm run docs:drift:live`).

## Business, sales and dated notes (not product docs)

| Folder or doc | Contents |
|-----|--------|
| [business/](business/) | Pitch, investor one-pager, pricing research, revenue and outreach plans, payment rails, partner strategy |
| [COMMERCIAL_TRUTH.md](COMMERCIAL_TRUTH.md) | What is GA and what is aspirational, for public claims |
| [FEDERAL.md](FEDERAL.md) | Federal agencies |
| [enterprise/](enterprise/) | Enterprise pilot material |
| [audit/](audit/) | Dated audits and incident write-ups |
| [evidence/](evidence/) | Dated claim audits |

## Media used by the root README

| Asset | Role |
|-------|------|
| [media/thumbgate-hero-banner.svg](media/thumbgate-hero-banner.svg) | Hero banner |
| [media/thumbgate-demo.gif](media/thumbgate-demo.gif) | Demo GIF |
| [diagrams/thumbgate_architecture.png](diagrams/thumbgate_architecture.png) | Architecture image |

## Writing rule (keep the root README small)

1. **Root README**: value prop, install, agent matrix, enforcement defaults, pricing, short how-it-works, links.
2. **This index and the specialist docs**: architecture depth, export APIs, regulated playbooks.
3. Don't re-expand the root README with full CLI manuals or sales funnels. Link here instead.
