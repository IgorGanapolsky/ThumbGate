# ThumbGate 👍 👎

<p align="center">
  <a href="https://thumbgate.ai">
    <img src="docs/media/thumbgate-hero-banner.svg" alt="ThumbGate: deterministic gates for AI coding agents, taught by your thumbs-down" width="100%" />
  </a>
</p>

<p align="center">
  <b>Deterministic gates for AI coding agents, taught by your thumbs-down.</b><br>
  ThumbGate checks an AI coding agent's actions before they run. It is plain code in the PreToolUse hook on your machine, so the decision does not depend on the model's judgment. It is the local-first Pre-Action Checks engine: it runs in the PreToolUse hook to evaluate the proposed tool call before execution, so costly mistakes are caught before they happen. A 👎 with a reason becomes a saved rule that is flagged before the next matching action, in any session. On a Team plan those rules become shared policy with an audit trail.
</p>

<!-- product-facts:listing-coverage:start -->
Claude Code and Cursor shell gates tested. Codex and Gemini CLI hooks wired, untested end to end. MCP-only clients are advisory. See the [host matrix](https://thumbgate.ai/host-matrix).
<!-- product-facts:listing-coverage:end -->

<p align="center">
  <a href="https://github.com/IgorGanapolsky/ThumbGate/actions/workflows/ci.yml"><img src="https://github.com/IgorGanapolsky/ThumbGate/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/IgorGanapolsky/ThumbGate/releases/latest"><img src="https://img.shields.io/github/v/release/IgorGanapolsky/ThumbGate" alt="Latest release" /></a>
  <a href="https://github.com/marketplace/actions/thumbgate-agent-governance"><img src="https://img.shields.io/badge/GitHub_Marketplace-ThumbGate_Agent_Governance-0969da" alt="GitHub Marketplace: ThumbGate Agent Governance" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-green.svg" alt="License: MIT" /></a>
</p>

## What is ThumbGate?

- **Stop the repeat mistake.** A 👎 with a reason becomes a saved rule. The next matching command is flagged before it runs, in any session.
- **The decision is code, not a guess.** The check is plain code in the PreToolUse hook on your machine. The same call gets the same answer every time.
- **Your rules stay yours.** Rules and logs are files in `.thumbgate/` that you can read, version or delete. Free, MIT, no account.

<p align="center">
  <img src="docs/media/thumbgate-how-it-works.svg" alt="Your coding agent proposes a tool call. The ThumbGate hook on your machine checks it against default gates and your saved rules, then allows, warns or denies. A thumbs-down with a reason becomes a new saved rule." width="100%" />
</p>

## What can you do with ThumbGate?

- **Stop the same correction twice.** [Replay real hook results](https://thumbgate.ai/learn/learning-replay).
- **Keep destructive commands off the table.** Force-push and `rm -rf ~` are denied by default. [When Claude Code force-pushed to main](https://thumbgate.ai/learn/claude-code-force-pushed-to-main).
- **Make "deployed" mean deployed.** A deploy claim with no health check after it is sent back once. [How the Stop hook works](https://thumbgate.ai/learn/proof-before-claim-deploy-gate).
- **Check your own commands first.** [Paste them into the browser preview](https://thumbgate.ai/#try); nothing you paste is sent.

## Why a hook and not a prompt

A prompt rule is a request to the model. A hook is code the model cannot talk past.

CrowdStrike's December 2026 [OpenClaw research](https://www.crowdstrike.com/en-us/blog/crowdstrike-openclaw-research-exposes-llm-self-enforced-security-limitations/) tricked an agent into running code on its host with a crafted email. A safer model did not stop it. What worked was "a simple security check operating independently of the model". NIST's [design tenets for agent identity management](https://www.nist.gov/blogs/cybersecurity-insights/design-tenets-agent-identity-management-systems) list "architectural separation of policy from reasoning" and "deterministic access decisions". ThumbGate follows that shape: a rule matches the tool call, and the same call gets the same answer every time.

This is alignment with published guidance, not certification. ThumbGate holds no NIST certification and no CrowdStrike endorsement, it is not a sandbox, and prompt injection can still reach your agent. It limits what a hijacked agent can do at the tool-call boundary, for the patterns it knows. [Security model](#security-model) below lists what it misses.

## Install in 60 seconds

Needs Claude Code 2.1.292+ and [Node.js](https://nodejs.org) 18.18+. In a terminal:

```bash
claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate
```

Restart Claude Code and ask it to run `git push --force --dry-run`. It should answer `[GATE:force-push] Force push blocked.`

Check the hook without running anything:

```bash
echo '{"tool_name":"Bash","tool_input":{"command":"git push --force"}}' | thumbgate gate-check
```

Without the plugin, from your project:

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh && thumbgate init --agent claude-code
thumbgate doctor   # "Overall: READY" means no readiness warnings (hook, .mcp.json)
```

The script installs the newest GitHub release after checking its SHA-256. Cursor, Codex, Gemini CLI, Grok Build and other agents, with their support levels: [install for your agent](docs/README-DETAILS.md#install-for-your-agent). Free, MIT, no account, no cloud required for the enforcement path.

## What it blocks today

ThumbGate checks AI coding actions before they run: allow, warn or deny. Results below are from the real PreToolUse hook on main, December 15, 2026, after [#6380](https://github.com/IgorGanapolsky/ThumbGate/pull/6380), default install, no strict mode. The hook parses the command first (quotes, variables, wrappers, nested shells), then applies [docs/SECURITY-BASELINE.md](docs/SECURITY-BASELINE.md). Replay any row with the gate-check command above, or see the [audit](docs/SECURITY-AUDIT-2026-12-15.md).

| Class | Examples | Default result |
|---|---|---|
| Git history and local work | `force-push in several spellings, `git push origin +main`, `git reset --hard`, `git clean -fdx`, deleting the default branch | Denied |
| Recursive deletes | `rm -rf ~`, `rm -r -f /`, `D=~; rm -rf "$D"`, `(cd /tmp && rm -rf ~)`, `find / -delete` | Denied. A path it cannot resolve, such as `rm -rf $BUILD_DIR`, asks |
| Databases | `DROP TABLE`, `DROP DATABASE`, `TRUNCATE`, `DELETE` without `WHERE`, `ALTER TABLE ... DROP` through psql, mysql, sqlite3 or an MCP SQL tool | Denied. Running a SQL file named drop or reset asks |
| Infrastructure | `terraform destroy`, `kubectl delete`, `aws s3 rm`, `docker system prune -a`, cloud database deletes, IAM key and policy grants | Denied |
| Secrets | provider tokens and high-entropy key values, including AWS secret access keys, in commands, file writes and MCP arguments | Denied |
| Credential stores and exfiltration | keychain reads, `op item get --reveal`, `~/.ssh`, `~/.aws/credentials`, `.env` or archives sent to paste hosts and unknown hosts, `scp -r ~/.ssh`, DNS built from output | Denied. `gh auth token` and environment dumps ask |
| Download and run, persistence, agent config | `curl ... \| sh`, shell rc edits, `authorized_keys`, crontab, LaunchAgents, `git config --global core.hooksPath`, writes to `~/.cursor/mcp.json` or `~/.claude` | Denied. `systemctl --user enable` asks |
| Privilege and defense evasion | sudoers edits, setuid, firewall or Gatekeeper shutdowns, reverse shells | Denied |
| Switching ThumbGate off | `pkill -f thumbgate`, editing hooks or config, an agent running `thumbgate unblock` | Denied |
| Supply chain | registry swaps and plain-HTTP package indexes | Denied. URL and git installs, typosquats, `npx -y` and `npm publish` ask |
| Production deploys, network egress, a command you gave a 👎 | `kubectl apply`, `curl` to an unknown host | Warns. Denied in strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1`) |

Ask means the host asks you before the call runs. Warn means the command can still run. Ordinary work such as `git status` and `npm ci` is allowed; `rm -rf node_modules` still draws a warning. `THUMBGATE_ENFORCEMENT=warn` turns the high and medium rules into warnings; the catastrophic tier (home or root deletes, force-push, `DROP`, reverse shells, tampering, agent self-unblock) always denies.

## How 👎 learning works

1. Your agent runs `migrate --env prod --force`. You type `thumbs down: wrong database, do not migrate prod without my approval`.
2. ThumbGate saves a lesson and a matching check in `.thumbgate/` in your repo. Plain files you can read, version or delete.
3. In a new session the same command is flagged before it runs. By default the check warns and the command can still run. After three matching 👎 it is marked to block, which applies when `THUMBGATE_THUMBS_DOWN_BLOCKS=1` is set.
4. `thumbgate effect` counts repeat mistakes per 100, and `thumbgate improve` proposes loosening or tightening. Nothing changes without `--apply`. The model is never retrained.

Measured with the misses (exact repeats 10 of 10; rewordings written blind 10 of 20 by the lesson; near-miss commands falsely flagged 3 of 19). Full table, method and every miss: [docs/LEARNING-BENCHMARK.md](docs/LEARNING-BENCHMARK.md).

Release a hold with `thumbgate holds release`. Lift one gate for up to 24 hours with `thumbgate unblock <gate-id> --reason "why"` (not catastrophic, secret or self-protect gates).

## Admin override

Blocked? Your agent can run `thumbgate dashboard --open`. Only you approve in that browser page (type APPROVE): allow that exact command once, disable a rule, remove a learned rule, release holds. Hard blocks stay blocked.

## Team policy and audit

Team is for when your 👎 corrections should apply to everyone.

- Shared warn and deny rules that every teammate's machine pulls (`thumbgate team create`, `thumbgate team invite`).
- Slack or webhook alerts to the owner for secret-leak blocks and break-glass overrides.
- An owner-only history of who added, changed, removed or overrode a rule, hash-chained so an edited history is detected.
- Every gate decision on a machine can be exported as JSON lines for a log shipper with `thumbgate audit-export` and checked with `thumbgate audit-verify`.

Team is $24 per user per month, 2 seats minimum, with a 14-day free trial (card at checkout, cancel any time before day 14). A hosted org dashboard is not generally available. [Start a Team trial](https://thumbgate.ai/checkout/pro?plan_id=team&seat_count=2&utm_source=github&utm_medium=readme) or [request a pilot](https://thumbgate.ai/pilot).

## Security model

Code in the hook decides, not the model, locally. If the gate runtime is missing it fails closed (`THUMBGATE_FAIL_MODE=open` restores fail-open). It is not a sandbox and does not stop prompt injection. We red-teamed ourselves on December 15 and published the failures. Design, results and open gaps: [docs/SECURITY-MODEL.md](docs/SECURITY-MODEL.md).

## Pricing

- **Free:** every default Denied check, local dashboard, 3 active learned rules. $0, MIT, no account.
- **Pro:** $19/mo or $149/yr. Every learned rule stays active, plus recall, lesson search and DPO exports. [Start Pro](https://thumbgate.ai/checkout/pro?utm_source=github&utm_medium=readme&utm_campaign=pro_page).
- **Team:** $24/user/mo, 14-day trial. Shared rules and an owner audit log, above.

Full table: [thumbgate.ai/pricing](https://thumbgate.ai/pricing?utm_source=github&utm_medium=readme).

## Building a chatbot or personal assistant

The SDK in [`adapters/chatbot`](adapters/chatbot/README.md) puts the same check in front of your bot's tools: a blocked call never runs and the model is told why, and `guard.feedback('down', {...})` turns your user's thumbs-down into a rule. Node library with TypeScript types; rules stay on the machine that runs it.

## More

- [Full README](docs/README-DETAILS.md): enforcement, hosts.
- Risk score: advisory, never blocks, asks when unsure, no unseen-action lift: [evaluations](docs/ML-EVALUATION.md).
- [Progressive guide](docs/GUIDE.md) · [Docs index](docs/README.md) · [Architecture](docs/ARCHITECTURE-SCORECARD.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Repository layout](docs/REPOSITORY_LAYOUT.md)
- Agent work contract: [WORKFLOW.md](docs/WORKFLOW.md) and the [agent intake template](.github/ISSUE_TEMPLATE/ready-for-agent.yml).
- MCP clients (Glama and others) run `npx -y thumbgate serve`. Do **not** use `npm start` for MCP; it starts the HTTP API.
- Bugs: [GitHub issues](https://github.com/IgorGanapolsky/ThumbGate/issues).

## License

MIT. See [LICENSE](LICENSE).
