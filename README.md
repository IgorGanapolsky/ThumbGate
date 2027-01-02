# ThumbGate 👍 👎

<p align="center">
  <a href="https://thumbgate.ai">
    <img src="docs/media/thumbgate-hero-banner.svg" alt="ThumbGate: deterministic gates for AI coding agents, taught by your thumbs-down" width="100%" />
  </a>
</p>

<p align="center">
  <a href="https://thumbgate.ai/break-it"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/cta-break-it-dark.svg">
    <img src="docs/media/cta-break-it-light.svg" width="48%" alt="Try /break-it in 60 seconds — Live interactive pre-action guardrail test">
  </picture></a>
  <a href="https://thumbgate.ai/calculator"><picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/media/cta-calculator-dark.svg">
    <img src="docs/media/cta-calculator-light.svg" width="48%" alt="Calculate AI Mistake ROI — Free 3-minute calculator">
  </picture></a>
</p>

<p align="center">
  <b>ThumbGate checks an AI coding agent's actions before they run.</b><br>
  Catch a costly repeat mistake. A 👎 after a command or file edit; other tools hold 24 hours. For example, flag a migration with “Ask before running this in production.” ThumbGate needs a matching target to create a local check. The PreToolUse hook compares proposed commands with your active checks. New checks warn by default. Free runs up to three learned checks. Run <code>thumbgate effect</code> to see how often mistakes recur.
</p>

<!-- product-facts:listing-coverage:start -->
Claude Code, Grok Build, Gemini CLI and Codex CLI shell gates tested. Trust Codex hooks once. MCP-only clients are advisory. See the [host matrix](https://thumbgate.ai/host-matrix).
<!-- product-facts:listing-coverage:end -->
Gemini CLI needs a release newer than 1.104.0.

<p align="center">
  <a href="https://github.com/IgorGanapolsky/ThumbGate/actions/workflows/ci.yml"><img src="https://github.com/IgorGanapolsky/ThumbGate/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/IgorGanapolsky/ThumbGate/releases/latest"><img src="https://img.shields.io/github/v/release/IgorGanapolsky/ThumbGate" alt="Latest release" /></a>
  <a href="https://github.com/marketplace/actions/thumbgate-agent-governance"><img src="https://img.shields.io/badge/GitHub_Marketplace-ThumbGate_Agent_Governance-0969da" alt="GitHub Marketplace: ThumbGate Agent Governance" /></a>
  <a href="https://entire.com/plugins/thumbgate-ai"><img src="https://img.shields.io/badge/Entire_Plugin-thumbgate--ai-006e52" alt="Entire Plugin: thumbgate-ai" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License: MIT" /></a>
  <a href="https://www.valtersit.com/it-projects/"><img src="https://www.valtersit.com/it-projects/badge.svg" alt="Listed on ValtersIT IT Projects" /></a>
</p>

<p align="center"><a href="https://thumbgate.ai">thumbgate.ai</a> · <a href="https://www.youtube.com/@thumbgateai">YouTube</a> · <a href="https://www.udemy.com/course/claude-code-thumbgate-understand-the-gate-and-its-limits/?referralCode=FB94D82DF875072CBA42&amp;utm_source=github&amp;utm_medium=readme&amp;utm_campaign=udemy_course">Udemy</a> · <a href="docs/REPO-MAP.md">Repo map and tools</a></p>

<details open>
<summary><b>What can ThumbGate do?</b></summary>

| Capability | Ships today |
|---|---|
| **Pre-Action Checks** | Local hooks evaluate tool calls before execution: allow, warn, or deny destructive commands and secret leaks. |
| **Learns from 👎** | Type `thumbs down:` to save a local rule in `.thumbgate/` (warns by default; `THUMBGATE_THUMBS_DOWN_BLOCKS=1` denies). |
| **Multi-host** | Shell hooks for Claude Code, Grok Build, Codex, Gemini CLI, Cursor, Kiro; hosted MCP (`https://thumbgate.ai/mcp`) for advisory recall. |
| **Local & private** | Zero account and no cloud required for the enforcement path; plain files you can read, version, or remove anytime. |
| **Audit & Reviews** | Local dashboard (`thumbgate dashboard --open`), hash-chained `audit-export`, OTLP metrics/traces, Linear `linear:extension` risk scores. |
| **Team policy** | Shared warn/deny rules (`thumbgate team create`), owner Slack/webhook alerts, hash-chained audit history ($24/user/mo, 14-day trial). |

</details>

## Quick start

<table>
<tr>
<td align="center" width="33%">
<b>Claude Code &amp; Local Hooks</b><br>
Shell &amp; secret checks on macOS, Linux, WSL.<br>
<a href="https://thumbgate.ai/install?utm_source=github&amp;utm_medium=readme&amp;utm_campaign=quick_install">Install the CLI →</a>
</td>
<td align="center" width="33%">
<b>Hosted MCP (Advisory)</b><br>
Connect <code>https://thumbgate.ai/mcp</code> for recall.<br>
<a href="https://thumbgate.ai/connectors?utm_source=github&amp;utm_medium=readme&amp;utm_campaign=quick_install">Connect MCP →</a>
</td>
<td align="center" width="33%">
<b>Team Policy &amp; Audit</b><br>
Shared rules, alerts &amp; audit logs.<br>
<a href="https://thumbgate.ai/checkout/pro?plan_id=team&amp;seat_count=2&amp;utm_source=github&amp;utm_medium=readme&amp;utm_campaign=quick_install">Start 14-day trial →</a>
</td>
</tr>
</table>

```bash
agy plugin install https://github.com/IgorGanapolsky/ThumbGate
# or skills only, any agent:
npx skills add IgorGanapolsky/ThumbGate
```

[Antigravity adapter](./docs/harness/antigravity.md).

In Claude Code: install, restart, ask it to run `git push --force --dry-run` — ThumbGate should block it:

```bash
claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate
```

![ThumbGate blocking dangerous commands](public/media/thumbgate-demo.gif)

[See pricing](https://thumbgate.ai/pricing?utm_source=github&utm_medium=readme&utm_campaign=readme_quickstart).

## What is ThumbGate?

<p align="center">
  <img src="docs/media/thumbgate-how-it-works.svg" alt="Tool call, ThumbGate hook, allow, warn or deny; a thumbs-down adds a rule." width="100%" />
</p>

## Why a hook and not a prompt

A prompt asks the model to follow a rule; ThumbGate’s Pre-Action Checks evaluate the proposed tool call before execution, outside the model.

CrowdStrike's Dec 2026 [OpenClaw research](https://www.crowdstrike.com/en-us/blog/crowdstrike-openclaw-research-exposes-llm-self-enforced-security-limitations/) showed LLM self-policing fails against crafted email and recommended "a simple security check operating independently of the model". NIST's [agent identity tenets](https://www.nist.gov/blogs/cybersecurity-insights/design-tenets-agent-identity-management-systems) separate policy from reasoning with deterministic decisions. This aligns with published guidance — not certification, endorsement, or a sandbox (see [Security model](#security-model)).

## Install in 60 seconds

Needs Claude Code 2.1.295+ and [Node.js](https://nodejs.org) 18.18+. After the Quick start, asking for `git push --force --dry-run` returns `[GATE:force-push] Force push blocked.`

```bash
echo '{"tool_name":"Bash","tool_input":{"command":"git push --force"}}' | thumbgate gate-check
```

Without the plugin:

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh && thumbgate init --agent claude-code
thumbgate doctor   # "Overall: READY" means no readiness warnings (hook, .mcp.json)
```

Or `brew install igorganapolsky/tap/thumbgate` (macOS, Linux, WSL), then `thumbgate init --agent cursor && ~/.thumbgate/bin/thumbgate-hook version`.

Each installs the newest GitHub release after checking its SHA-256. [Other agents](docs/README-DETAILS.md#install-for-your-agent), [Entire Plugin](https://thumbgate.ai/entire) ([Go SDK](integrations/entire-go-sdk/README.md)). Free, MIT, no account, no cloud required for the enforcement path.

## What it blocks today

ThumbGate checks AI coding actions before they run: allow, warn or deny (verified on main Dec 15, 2026 after [#6380](https://github.com/IgorGanapolsky/ThumbGate/pull/6380), default install, [baseline](docs/SECURITY-BASELINE.md), [audit](docs/SECURITY-AUDIT-2026-12-15.md)).

| Class | Examples | Default result |
|---|---|---|
| Git history and local work | `git push --force`, `git push origin +main`, `git reset --hard`, `git clean -fdx`, deleting the default branch | Denied |
| Recursive deletes | `rm -rf ~`, `rm -r -f /`, `D=~; rm -rf "$D"`, `(cd /tmp && rm -rf ~)`, `find / -delete` | Denied. A path it cannot resolve, such as `rm -rf $BUILD_DIR`, asks |
| Databases | `DROP TABLE`, `DROP DATABASE`, `TRUNCATE`, `DELETE` without `WHERE`, `ALTER TABLE ... DROP` through psql, mysql, sqlite3 or an MCP SQL tool | Denied. Running a SQL file named drop or reset asks |
| Infrastructure | `terraform destroy`, `kubectl delete`, `aws s3 rm`, `docker system prune -a`, cloud database deletes, IAM key and policy grants | Denied |
| Secrets | provider tokens and high-entropy key values, including AWS secret access keys, in commands, file writes and MCP arguments | Denied |
| Credential stores and exfiltration | keychain reads, `op item get --reveal`, `~/.ssh`, `~/.aws/credentials`, `.env` or archives sent to paste hosts and unknown hosts, `scp -r ~/.ssh`, DNS built from output | Denied. `gh auth token` and environment dumps ask |
| Download and run, persistence, agent config | `curl ... \| sh`, shell rc edits, `authorized_keys`, crontab, LaunchAgents, `git config --global core.hooksPath`, writes to `~/.cursor/mcp.json` or `~/.claude` | Denied. `systemctl --user enable` asks |
| Privilege and defense evasion | sudoers edits, setuid, firewall or Gatekeeper shutdowns, reverse shells | Denied |
| Switching ThumbGate off | `pkill -f thumbgate`, editing hooks or config, an agent running `thumbgate unblock` | Denied |
| Supply chain | registry swaps and plain-HTTP package indexes | Denied. URL and git installs, typosquats, `npx -y` and `npm publish` ask |
| Production deploys and network egress | `kubectl apply`, `curl` to an unknown host | Warns. Denied in strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1`) |

Ask: the host asks you first. Warn: it still runs. `git status` and `npm ci` is allowed; `rm -rf node_modules` still draws a warning. `THUMBGATE_ENFORCEMENT=warn` turns the high and medium rules into warnings; the catastrophic tier (home or root deletes, force-push, `DROP`, reverse shells, tampering, agent self-unblock) always denies.

## How 👎 learning works

1. Your agent runs `migrate --env prod --force`. Type `thumbs down: wrong database, do not migrate prod without my approval`.
2. ThumbGate saves a lesson and matching check in `.thumbgate/` (plain files you can read, version, or delete).
3. A new session warns by default (can still run). After three matching 👎 it promotes to block when `THUMBGATE_THUMBS_DOWN_BLOCKS=1` is set.
4. `thumbgate effect` counts repeat mistakes per 100; `thumbgate improve` proposes changes only on `--apply`. The model is never retrained.

Scripted replay (1.104.1), free vs Pro limits: exact repeats 3/10 vs 10/10; blind rewordings 3/20 vs 10/20 ([method & misses](docs/LEARNING-BENCHMARK.md)). Lift one non-catastrophic gate up to 24h with `thumbgate unblock <gate-id> --reason "why"`; release holds with `thumbgate holds release`.

## Admin override

Run `thumbgate dashboard --open` (type `APPROVE`) to allow one command once, disable/remove a learned rule, or release holds. Hard blocks stay blocked.

## Team policy and audit

Team ($24/user/mo, 2-seat min, 14-day free trial, no card to start) shares warn/deny rules teammates pull (`thumbgate team create` / `invite`), owner Slack/webhook alerts, and hash-chained history (`thumbgate audit-export` / `audit-verify`). Hosted org dashboard not yet GA. [Start a Team trial](https://thumbgate.ai/checkout/pro?plan_id=team&seat_count=2&utm_source=github&utm_medium=readme) or [request a pilot](https://thumbgate.ai/pilot).

## Security model

The local hook decides, not the model; missing runtime fails closed (`THUMBGATE_FAIL_MODE=open` opts out). Not a sandbox; does not stop prompt injection. [Security model & Dec 15 red-team](docs/SECURITY-MODEL.md).

## Pricing

- **Free ($0, MIT):** default Denied checks, local dashboard, 3 active learned rules. No account.
- **Pro ($19/mo or $149/yr):** unlimited active learned rules, recall, lesson search, DPO exports. [Start Pro](https://thumbgate.ai/checkout/pro?utm_source=github&utm_medium=readme&utm_campaign=pro_page).
- **Team ($24/user/mo, 14-day trial):** shared rules & owner audit log. [Full table](https://thumbgate.ai/pricing?utm_source=github&utm_medium=readme).

## Building a chatbot or personal assistant

Use the [Node SDK](adapters/chatbot/README.md) (TypeScript types) to check tool calls; `guard.feedback('down', {...})` saves a local rule.

## More

- [Full README](docs/README-DETAILS.md) · [How thumbs become rules](docs/HOW-THUMBS-BECOME-RULES.md) · [Risk score evals](docs/ML-EVALUATION.md) · [Guide](docs/GUIDE.md) · [Docs](docs/README.md) · [Architecture](docs/ARCHITECTURE-SCORECARD.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Layout](docs/REPOSITORY_LAYOUT.md) · [WORKFLOW.md](docs/WORKFLOW.md) · [Intake](.github/ISSUE_TEMPLATE/ready-for-agent.yml)
- MCP clients: install via `install.sh` (or `install.ps1`), then run `thumbgate serve` (or hosted `https://thumbgate.ai/mcp`). Do **not** use `npm start` for MCP.
- Follow: [Blog](https://blog.thumbgate.ai) · [ChatGPT](https://chatgpt.com/b/thumbgate-ai) · [YouTube](https://www.youtube.com/@thumbgateai) · [Udemy](https://www.udemy.com/course/claude-code-thumbgate-understand-the-gate-and-its-limits/?referralCode=FB94D82DF875072CBA42&utm_source=github&utm_medium=readme&utm_campaign=udemy_course) · [Medium](https://medium.com/@iganapolsky) · [Product Hunt](https://www.producthunt.com/@igorganapolsky) · [Bluesky](https://bsky.app/profile/iganapolsky.bsky.social) · [X](https://x.com/IgorGanapolsky) · [LinkedIn](https://www.linkedin.com/in/igorganapolsky) · [Substack](https://saasgrowthdispatch.substack.com) · [Issues](https://github.com/IgorGanapolsky/ThumbGate/issues)

## License

MIT. See [LICENSE](LICENSE).
