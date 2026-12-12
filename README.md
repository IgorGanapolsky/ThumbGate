# ThumbGate 👍 👎

<p align="center">
  <a href="https://thumbgate.ai">
    <img src="docs/media/thumbgate-hero-banner.svg" alt="ThumbGate: guardrails for Claude Code that learn from your thumbs-up and thumbs-down" width="100%" />
  </a>
</p>

<p align="center">
  <b>Your coding agent shouldn't need the same correction twice.</b><br>
  Auto mode guesses. ThumbGate remembers. ThumbGate checks AI coding actions before they run: allow, warn or deny. Thumbs-down a Claude Code command once and the agent is warned before it runs that command again, even in a new session. The worst commands are denied out of the box.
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

## Watch it learn

Real output from a clean folder on a default install (lines shortened):

```text
# Session 1: the agent runs a prod migration. No rule yet, so it is allowed.
$ node scripts/migrate.js --env prod
allowed

# You correct it in the chat
you: thumbs down, wrong database, that was prod
👎 Thumbs down recorded · 1 lessons

# Session 2: a brand-new conversation, the same command with an extra flag
$ node scripts/migrate.js --env prod --force
[GATE:auto-node-scripts-migrate-js-env-prod-…] WARNING: Auto-promoted repeated
executable action (warn-by-default mode: logged, not blocked)
```

The warning reaches the agent before the command runs. It can still run: learned checks warn by default, and `THUMBGATE_THUMBS_DOWN_BLOCKS=1` makes them deny. Some rewordings get through. `tests/claude-first-claims.test.js` replays this on every change.

### How it gets better over time

1. **Teach:** type `thumbs down: <what went wrong>`. The lesson is saved in `.thumbgate/` in your repo.
2. **Remember:** before the agent starts on a request, up to 3 matching past lessons are put in front of it.
3. **Check:** the thumbs-down becomes a learned check. The next matching command, and some rewordings, is flagged before it runs, in any later session.
4. **Notice:** foresight watches for failed commands, declined tool calls and reverts that repeat across 2 or more of your recent Claude Code sessions, and reminds the agent at session start (up to 3 reminders, most recent first). No thumb needed. `THUMBGATE_FORESIGHT=0` turns it off.
5. **Tidy up:** rules learned automatically carry a 90-day expiry, and a foresight reminder retires after it has been shown 5 times.
6. **Measure:** `thumbgate effect` shows whether each lesson stopped the mistake coming back. `thumbgate improve` proposes tightening or loosening each rule from its own record; nothing changes until you run `thumbgate improve --apply`.

| What | Runs on its own? | Can it stop a command? |
|---|---|---|
| Built-in denies (force-push, `rm -rf` on home or root, `DROP TABLE`, secret leaks) | Yes | Yes, denied |
| Checks learned from your thumbs-downs, including some rewordings | Yes | Warns by default; denies with `THUMBGATE_THUMBS_DOWN_BLOCKS=1` |
| Lesson reminders and session-start foresight | Yes | No, advisory |
| `stats`, `effect`, `improve --apply`, strict mode | When you run them | — |
| Predicting brand-new risky actions, self-healing checks, model training | Not shipped | — |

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
- **Checks some claims:** in Claude Code, a reply that says "deployed" with no proof is sent back to the agent.
- **Runs on your machine:** no account and no cloud needed for the checks.

**Shipped today:** the default denies, thumbs-down holds and learned checks, and `thumbgate stats`, `effect` and `improve` to show whether corrections stuck. Foresight at session start lists mistakes that repeated across your recent Claude Code sessions; it is advisory and blocks nothing. **Not shipped yet:** predicting risky actions before they run, self-healing checks, and the Claude Desktop extension.

[**▶ 2-minute demo**](https://thumbgate.ai/demo?utm_source=github&utm_medium=readme&utm_campaign=demo_video) · [GIF walkthrough](docs/media/thumbgate-demo.gif) · [Gate Rule Builder](https://claude.ai/artifact/K1ejmq3g3mVHV1L9jeXEqs) (write and test a rule in your browser)

## See a block without risking anything

This hands ThumbGate the same input your agent's hook would, without running the command:

```bash
echo '{"tool_name":"Bash","tool_input":{"command":"git push --force"}}' | npx thumbgate gate-check
```

You get `"permissionDecision":"deny"` and `[GATE:force-push] Force push blocked.` In a real session the agent gets that answer and the push never runs. A full first-gate walkthrough, from a thumbs-down to a held command, is in [your first gate, start to finish](docs/README-DETAILS.md#your-first-gate-start-to-finish-claude-code).

## Thumbs, holds and unblocking

- **👎 in Claude Code:** type `thumbs down: <what went wrong>`. The agent is warned before it repeats that command until you say "go ahead" (set `THUMBGATE_THUMBS_DOWN_BLOCKS=1` to refuse it), and the lesson is saved and becomes a check that warns. After three matching thumbs-downs it is marked to block, which applies when `THUMBGATE_THUMBS_DOWN_BLOCKS=1` is set.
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
- Questions and bugs: [GitHub issues](https://github.com/IgorGanapolsky/ThumbGate/issues).

## License

MIT. See [LICENSE](LICENSE).
