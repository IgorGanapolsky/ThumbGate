# ThumbGate 👍 👎

<p align="center">
  <a href="https://thumbgate.ai">
    <img src="docs/media/thumbgate-hero-banner.svg" alt="ThumbGate: your coding agent shouldn't need the same correction twice" width="100%" />
  </a>
</p>

<p align="center">
  <b>Your coding agent shouldn't need the same correction twice.</b><br>
  ThumbGate is a pre-execution gate for AI coding agents that checks AI coding actions before they run: allow, warn or deny. It is the guardrail <b>and</b> learning layer for Claude Code. One thumbs-down with a reason becomes a local lesson and a check. Repeated patterns auto-promote. Measurement shows whether it stuck. You (or a restricted auto-tighten) decide what changes. The next matching action is flagged before it runs, in any session.
</p>

<!-- product-facts:listing-coverage:start -->
Claude Code and Cursor shell gates tested. Codex and Gemini CLI hooks wired, untested end to end. MCP-only clients are advisory. See the [host matrix](https://thumbgate.ai/host-matrix).
<!-- product-facts:listing-coverage:end -->

<p align="center">
  <a href="https://github.com/IgorGanapolsky/ThumbGate/actions/workflows/ci.yml"><img src="https://github.com/IgorGanapolsky/ThumbGate/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/IgorGanapolsky/ThumbGate/releases/latest"><img src="https://img.shields.io/github/v/release/IgorGanapolsky/ThumbGate" alt="Latest release" /></a>
  <a href="https://www.npmjs.com/package/thumbgate"><img src="https://img.shields.io/npm/dw/thumbgate" alt="npm weekly downloads" /></a>
  <a href="https://github.com/marketplace/actions/thumbgate-agent-governance"><img src="https://img.shields.io/badge/GitHub_Marketplace-ThumbGate_Agent_Governance-0969da" alt="GitHub Marketplace: ThumbGate Agent Governance" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License: MIT" /></a>
  <a href="https://www.valtersit.com/it-projects/"><img src="https://www.valtersit.com/it-projects/badge.svg" alt="Listed on ValtersIT IT Projects" /></a>
</p>

## Watch it in 30 seconds

<p align="center"><a href="https://thumbgate.ai/how-it-works#watch"><img src="https://thumbgate.ai/media/explainers/hero-30s-wide-poster.jpg" alt="Video with voice and captions: install ThumbGate, ask Claude Code for a force push, and watch it blocked" width="80%" /></a></p>

Plain-language videos with real terminal output: [install and first block (30 s)](https://thumbgate.ai/how-it-works#watch), [it remembers your thumbs-down (45 s)](https://thumbgate.ai/how-it-works#watch) and the [Grok Build quick start](https://thumbgate.ai/install#grok).

## Install for Claude Code

<p align="center"><img src="docs/media/claude-code-flow.png" alt="Claude Code proposes a command, the ThumbGate PreToolUse hook checks it first, and you stay the judge" width="100%" /></p>

You need [Node.js](https://nodejs.org) 18.18 or newer (check with `node -v`). Inside Claude Code, add the plugin:

```
/plugin marketplace add IgorGanapolsky/ThumbGate
/plugin install thumbgate@thumbgate-marketplace
```

The plugin needs no npm. Or from a terminal, in the project where Claude Code works:

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh && thumbgate init --agent claude-code
thumbgate doctor   # prints "Overall: READY" when the hooks are wired
```

The script installs the newest GitHub release and checks its SHA-256 first (macOS, Linux and WSL). On native Windows, use `npx thumbgate init --agent claude-code`; npm is frozen at 1.93.0 while it reviews our publishing account, so npm gives you an older release.

Other agents (Cursor, Codex, Gemini CLI, Amp, Cline, OpenCode and other MCP clients) and their support levels: [install for your agent](docs/README-DETAILS.md#install-for-your-agent).

## What it does

**ThumbGate checks an AI coding agent's actions before they run.** It is the local-first **Pre-Action Checks** engine for AI coding agents: it runs in the PreToolUse hook to evaluate the proposed tool call before execution, so costly mistakes can be caught before they happen.

- **Blocks the worst commands out of the box:** secret leaks, force-push, `git reset --hard`, `rm -rf` on home or root, `DROP TABLE`.
- **Warns after your 👎:** the agent is warned before it repeats the command you marked wrong, until you say go ahead. It is a warning by default; set `THUMBGATE_THUMBS_DOWN_BLOCKS=1` to refuse the repeat instead.
- **Learns from your thumbs-downs:** a 👎 with a reason becomes a lesson the agent sees before a matching action, and repeated ones become checks.
- **Improves under your control:** measurement (`effect`, `stats`) shows whether corrections stuck; `improve` proposes loosen/tighten changes you approve with `--apply` (or restricted auto-tighten via `THUMBGATE_SELF_TUNE=apply`).
- **Checks some claims:** in Claude Code, a reply that says "deployed" with no proof is sent back to the agent.
- **Runs on your machine:** no account and no cloud needed for the checks.

**Shipped today:** the default denies, thumbs-down holds and learned checks, and `thumbgate stats`, `effect` and `improve` to show whether corrections stuck. Foresight at session start lists mistakes that repeated across your recent Claude Code sessions; it is advisory and blocks nothing. **Not shipped yet (coming):** predicting risky actions before they run, self-healing checks, and the Claude Desktop extension.

[**▶ Teach it a rule in your browser**](https://thumbgate.ai/?utm_source=github&utm_medium=readme&utm_campaign=teach_demo#demo) · [GIF walkthrough](docs/media/thumbgate-demo.gif) · [Gate Rule Builder](https://claude.ai/artifact/K1ejmq3g3mVHV1L9jeXEqs)

## How it learns (and improves)

```mermaid
flowchart LR
  A["👎 Your thumbs-down, with a reason"] --> B["Lesson saved in .thumbgate/"]
  B --> C["Check before the next matching action"]
  C --> D["stats and effect: did it stick?"]
  D --> E["improve proposes changes, you approve"]
  E --> C
  F["Recent sessions: failures, reverts, declined calls"] --> G["Advisory briefing at session start"]
```

**How the system improves:** ThumbGate improves the local rule corpus on your machine. A thumbs-down becomes a lesson. Repeated matching failures auto-promote into active checks. `thumbgate effect` and `stats` measure whether the same mistake came back. `thumbgate improve` proposes loosening checks you keep overriding and tightening ones that keep firing; nothing changes until you run it with `--apply`. Optional `THUMBGATE_SELF_TUNE=apply` tightens only. The underlying model is never retrained. Free keeps 3 active learned rules; Pro keeps all. Rules expire after 90 days by default.

1. **Session 1:** your agent runs `migrate --env prod --force`. You reply 👎 *Wrong database. Do not migrate production without my approval.* A lesson and a matching check are saved locally.
2. **Session 2, a brand-new chat:** the same command is flagged before it runs (the warning names the command; it does not quote your words yet). It warns by default and the command can still run; strict mode denies it. Some rewordings slip through.
3. **Session 3, no thumb needed:** mistakes that recur across your recent Claude Code sessions (failures, reverts, declined calls, corrections) come back at session start. Real output of the formatter in `scripts/passive-learn.js` on sample history:

   ```
   ThumbGate foresight (predictions from past sessions in this project, not rules; THUMBGATE_FORESIGHT=0 turns off):
     1. edits under src/auth were reverted in 3 of 5 recent sessions. Suggested first step: state your plan for the folder before editing; edits there were reverted before.
   ```

   Up to three lines, weighted toward recent sessions. Advisory: it blocks nothing.

**Measured, with the misses** (10 scenarios we wrote, replay of the real hooks, two identical runs; not measured: whether the agent proposes the mistake less often):

| After 10 thumbs-downs | Noticed |
|---|---|
| Exact repeats | 10 of 10 |
| Rewordings written blind (fresh set, 14 Dec) | 10 of 20 by the lesson, 13 of 20 by any check |
| Rewordings we wrote | 14 of 20 |
| Near-miss commands falsely flagged | 3 of 19 (1 from the lesson, 2 from other checks; 5 of 20 before the Dec 12 fix) |
| Repeats that ran unwarned over 8 sessions | 4 of 30 (30 of 30 without ThumbGate; 23 of 30 with the free limits) |
| With the free limits left on | 3 of 10 lessons kept |

Every miss: [benchmark](https://thumbgate.ai/learn/how-we-test-whether-learned-rules-help) · [interactive replay](https://thumbgate.ai/learn/learning-replay) · [how rules improve](https://thumbgate.ai/learn/how-thumbgate-improves-its-rules) · `node scripts/three-arm-benchmark.js` · `node scripts/repeat-curve-benchmark.js` (a recorded agent, so it does not show whether a live agent proposes mistakes less often).

Does it stick? `thumbgate effect` counts repeat mistakes per 100 and blocks you overrode, `thumbgate stats` shows your approval trend, and `thumbgate improve` proposes loosening or tightening checks (nothing changes until `--apply`). Set `THUMBGATE_SELF_TUNE=apply` for unattended tuning that only tightens; loosening always waits for you. Rules learned automatically carry a 90-day expiry. ThumbGate learns from your feedback and session outcomes; it does not retrain the model.

| What | Runs on its own? | Can it stop a command? |
|---|---|---|
| Built-in denies (force-push, `rm -rf` on home or root, `DROP TABLE`, secret leaks) | Yes | Yes, denied |
| Checks learned from your thumbs-downs, including some rewordings | Yes | Warns by default; denies with `THUMBGATE_THUMBS_DOWN_BLOCKS=1` |
| Lesson reminders and the session-start briefing | Yes | No, advisory |
| `improve` (proposes loosening or tightening) | When you run it; changes only with `--apply` | — |
| `THUMBGATE_SELF_TUNE=apply` | Yes, once set; only tightens | Tightens checks; loosening waits for you |
| `stats`, `effect`, strict mode | When you run them | Strict mode denies |
| Predicting brand-new risky actions, self-healing checks, model training | Not shipped | — |

## See a block without risking anything

This hands ThumbGate the same input your agent's hook would, without running the command:

```bash
echo '{"tool_name":"Bash","tool_input":{"command":"git push --force"}}' | npx thumbgate gate-check
```

You get `"permissionDecision":"deny"` and `[GATE:force-push] Force push blocked.` In a real session the agent gets that answer and the push never runs. A full first-gate walkthrough, from a thumbs-down to a held command, is in [your first gate, start to finish](docs/README-DETAILS.md#your-first-gate-start-to-finish-claude-code).

## Thumbs, holds and unblocking

- **👎 in Claude Code:** type `thumbs down: <what went wrong>`. The agent is warned before it repeats that command until you say "go ahead", and the lesson is saved as a check that warns. After three matching thumbs-downs it is marked to block, which applies when `THUMBGATE_THUMBS_DOWN_BLOCKS=1` is set.
- **👍:** type `thumbs up` to record what worked and release a hold.
- **Release a hold:** `npx thumbgate holds release`.
- **Lift a gate for an hour:** `npx thumbgate unblock <gate-id> --reason "why"`. Catastrophic, secret and self-protect gates cannot be lifted; change the command instead.
- **See what fired:** `npx thumbgate dashboard --open` (empty on day one is normal).

Details: [what a 👍 and a 👎 do](docs/README-DETAILS.md#what-a--and-a--do), [holds](docs/README-DETAILS.md#holds-and-how-to-release-or-remove-a-gate), [unblock a gate](docs/README-DETAILS.md#unblock-a-gate), and the [Progressive Setup Guide](GUIDE.md).

## Free and Pro

Free keeps the default checks and up to 3 active learned rules, on your machine. Pro ($19/mo or $149/yr) keeps every learned rule active and adds recall and lesson search across everything you have taught it, plus DPO exports of your 👍 and 👎. See [pricing](https://thumbgate.ai/pricing?utm_source=github&utm_medium=readme) or [start Pro](https://thumbgate.ai/checkout/pro?utm_source=github&utm_medium=readme&utm_campaign=pro_page).

## More

- [Full README](docs/README-DETAILS.md): how enforcement works, gate coverage by host, integrations, product facts, pricing detail and project background.
- [Docs index](docs/INDEX.md) · [Architecture](docs/ARCHITECTURE-SCORECARD.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)
- Agent runs: [WORKFLOW.md](WORKFLOW.md); file agent work with the [ready-for-agent](https://github.com/IgorGanapolsky/ThumbGate/issues/new?template=ready-for-agent.yml) template.
- Questions and bugs: [GitHub issues](https://github.com/IgorGanapolsky/ThumbGate/issues).

## License

MIT. See [LICENSE](LICENSE).
