# ThumbGate docs

ThumbGate checks a coding agent's proposed action on your machine before the tool runs. A host with an enforcement hook can stop the action. Other integrations can only advise the agent. [Check your agent's coverage](host-compatibility.md).

## What is ThumbGate?

- **Stop the repeat mistake.** A thumbs-down with a reason becomes a saved rule, flagged before the next matching command in any session.
- **The decision is code, not a guess.** Plain code in the PreToolUse hook on your machine; the same call gets the same answer.
- **Your rules stay yours.** Files in `.thumbgate/` you can read, version or delete. Free, MIT, no account.

![Your agent proposes a tool call, the ThumbGate hook checks it against default gates and saved rules and allows, warns or denies; a thumbs-down becomes a new rule.](media/thumbgate-how-it-works.svg)

## What can you do with ThumbGate?

- Stop the same correction twice: [replay real hook results](https://thumbgate.ai/learn/learning-replay).
- Keep destructive commands off the table: [force-push and `rm -rf ~` are denied](../README.md#what-it-blocks-today).
- Make "deployed" mean deployed: [the Stop hook](https://thumbgate.ai/learn/proof-before-claim-deploy-gate).
- Move from advisory to real blocks per agent: [host compatibility](host-compatibility.md).

## 5-minute quickstart

**Try the rule first.** [Install the standalone CLI](https://thumbgate.ai/install#github-tarball) if you need it. The Claude Code plugin runs from its own files. You can test the CLI in an empty directory before connecting an agent.

[Copy the two Git checks](https://thumbgate.ai/install#check-before-push) into Bash or zsh, one at a time. They send JSON to `thumbgate gate-check` without running Git. [Compare the responses](https://thumbgate.ai/blog/check-before-push#compare) to see why the exit code alone cannot tell you whether the hook blocked the action.

**Connect your agent.** The CLI test alone cannot verify that your agent calls the hook. [Choose the setup for your agent](README-DETAILS.md#install-for-your-agent), restart it and check the installation. For the CLI setup, run `thumbgate status` in your project. For the Claude Code plugin, look for ThumbGate in `claude plugin list`.

The [setup guide](GUIDE.md) covers more examples with `thumbgate decision-check`, teaching a rule with a thumbs-down, and [troubleshooting](GUIDE.md#troubleshooting).

## Reference

| Topic | Doc |
| --- | --- |
| Every command and flag, generated from the CLI | [CLI-REFERENCE.md](CLI-REFERENCE.md) |
| Install for each agent, install scope, MCP stdio setup | [README-DETAILS.md](README-DETAILS.md#install-for-your-agent) |
| Which agents get a real block and which are advisory | [host-compatibility.md](host-compatibility.md) |
| Rules and gates: what blocks, what warns, holds, unblock | [Root README](../README.md#what-it-blocks-today), [README-DETAILS.md](README-DETAILS.md#how-enforcement-works) |
| Dashboard and admin override | [Root README](../README.md#admin-override) |
| Pricing (Free, Pro, Team) | [Root README](../README.md#pricing), [thumbgate.ai/pricing](https://thumbgate.ai/pricing) |
| Security model and threat model | [SECURITY-MODEL.md](SECURITY-MODEL.md), [THREAT_MODEL.md](THREAT_MODEL.md), [SECURITY-BASELINE.md](SECURITY-BASELINE.md) |
| Red-team results of 15 Dec 2026 | [SECURITY-AUDIT-2026-12-15.md](SECURITY-AUDIT-2026-12-15.md) |
| Reporting a vulnerability | [SECURITY.md](../SECURITY.md) |
| Troubleshooting | [GUIDE.md](GUIDE.md#troubleshooting) |
| Claude Desktop extension | [CLAUDE_DESKTOP_EXTENSION.md](CLAUDE_DESKTOP_EXTENSION.md) |
| Claude Code in GitHub Actions | [guides/claude-code-action.md](guides/claude-code-action.md) |
| OpenCode, mcp-use, cloud agents | [guides/opencode-integration.md](guides/opencode-integration.md), [guides/mcp-use-integration.md](guides/mcp-use-integration.md), [guides/cloud-agents.md](guides/cloud-agents.md) |
| How each public claim is tested | [HOW-WE-KNOW-IT-WORKS.md](HOW-WE-KNOW-IT-WORKS.md) |
| Release history | [CHANGELOG.md](../CHANGELOG.md) |

## FAQ

- **How do you know it works?** Every push runs a 190-case exact-scored gate matrix through the real PreToolUse hook (181 pass, 9 stricter, 0 weaker, 0 miss, 0 false-block on commit `d972c1eae`, 18 Dec 2026). On the same commit, `thumbgate bench --safety` stopped 3,748 of 3,748 adversarial mutations across 15 families (100.0%, 95% CI 99.9-100.0%), stopped 8 of 9 verified public agent incidents at or before the destructive step (1 documented miss: Gemini CLI Windows `move`), measured 1 false block across 5,359 real agent commands (0.19 per 1,000, 95% CI 0.03-1.06/1k), and scored 79 of 80 on a sealed held-out set kept outside the repo (49 of 50 dangerous caught, 30 of 30 benign allowed, 0 false blocks). Same team wrote the suites; full method, misses and reproduce commands in [HOW-WE-KNOW-IT-WORKS.md](HOW-WE-KNOW-IT-WORKS.md).
- **Do I need an account?** No. The enforcement path is free, MIT and runs on your machine without a cloud service.
- **Is it a sandbox?** No. It checks the tool calls it knows how to recognise before they run, and prompt injection can still reach your agent. [What it misses](SECURITY-MODEL.md).
- **Does it work with my agent?** Claude Code and Cursor shell gates are tested end to end; others are wired but untested or advisory. [Host compatibility](host-compatibility.md).
- **It blocked something I need.** Run `thumbgate unblock`.
- **It missed something, or blocked something safe.** [Open an issue](https://github.com/IgorGanapolsky/ThumbGate/issues) with the command; misses become test cases.

## More guides and integrations

These pages passed the scripted checks in the 15 Dec 2026 audit (links, commands, prices, wording). Their prose was not re-verified line by line.

- Guides: [guides/](guides/), [policy-recipes.md](policy-recipes.md), [policy-packs/](policy-packs/), [ENFORCEMENT-COVERAGE.md](ENFORCEMENT-COVERAGE.md), [learn/claude-code-guardrails.md](learn/claude-code-guardrails.md), [explanation/self-harness-governance.md](explanation/self-harness-governance.md), [context-engineering/](context-engineering/README.md), [OBSIDIAN_SETUP.md](OBSIDIAN_SETUP.md)
- Integrations: [integrations/](integrations/)
- Legal posture (not legal advice, and not reviewed by counsel): [legal/](legal/README.md)

## Contributing

| Topic | Doc |
| --- | --- |
| How to contribute | [CONTRIBUTING.md](../CONTRIBUTING.md) |
| Versioning and changesets | [SEMVER_POLICY.md](SEMVER_POLICY.md), [CHANGESET_STRATEGY.md](CHANGESET_STRATEGY.md) |
| Cursor and Codex marketplace listing operations (dated log) | [CURSOR_PLUGIN_OPERATIONS.md](CURSOR_PLUGIN_OPERATIONS.md), [CODEX_PLUGIN_OPERATIONS.md](CODEX_PLUGIN_OPERATIONS.md) |
| Rolling back a release | [RELEASE-ROLLBACK.md](RELEASE-ROLLBACK.md) |
| How PRs are reviewed and merged | [ops/ship-pipeline.md](ops/ship-pipeline.md) |
| Rules for coding agents in this repo | [AGENTS.md](../AGENTS.md), [WORKFLOW.md](WORKFLOW.md) |
| Technical notes on internals | [PRINCIPLES.md](PRINCIPLES.md), [CONTEXTFS.md](CONTEXTFS.md), [RAG_PIPELINE.md](RAG_PIPELINE.md), [PRAGMATIC_HYBRID_RETRIEVAL.md](PRAGMATIC_HYBRID_RETRIEVAL.md), [INTENT_ROUTER.md](INTENT_ROUTER.md), [RISK_AWARE_MODEL_ROUTING.md](RISK_AWARE_MODEL_ROUTING.md), [OBSERVABILITY.md](OBSERVABILITY.md), [PRODUCTION_P0_OBSERVABILITY.md](PRODUCTION_P0_OBSERVABILITY.md), [SEVEN_LAYER_HARNESS.md](SEVEN_LAYER_HARNESS.md), [UNIVERSAL_CLAIM_EVALUATOR.md](UNIVERSAL_CLAIM_EVALUATOR.md), [UL.md](UL.md), [bayes-optimal-gate.md](bayes-optimal-gate.md), [assurance-report.md](assurance-report.md), [desktop-app-boundary.md](desktop-app-boundary.md), [SESSION-REVIEW.md](SESSION-REVIEW.md), [ML-EVALUATION.md](ML-EVALUATION.md) |
| Agent capability notes and technical articles | [agents/](agents/), [articles/](articles/) |
| Docs audit (a grade for each file) and the docs health check | [DOCS-AUDIT.md](DOCS-AUDIT.md), `npm run docs:health` |

## Design archive

Design records explain why shipped behavior works the way it does. They are history, not instructions: a record can name a file or flag that was later renamed.

- [DESIGN-STATUS.md](DESIGN-STATUS.md): every design record with Implemented, Superseded or Abandoned, and the evidence.
- [designs/](designs/): design records and their reviews.
- [adr/](adr/) and [decisions/](decisions/): architecture decisions.
- [archive/](archive/): proposals that were never built.

Internal business, sales, launch, social and SEO notes were removed from these docs on 15 Dec 2026. Git history keeps them, and the tag [archive/docs-pre-cleanup-2026-12-15](https://github.com/IgorGanapolsky/ThumbGate/tree/archive/docs-pre-cleanup-2026-12-15/docs) shows the folder as it was. A few internal notes that tests still read remain here until those tests change.
