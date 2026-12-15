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

## Why a hook and not a prompt

A rule in a system prompt is a request to the model. A hook is code the model cannot talk its way past.

CrowdStrike's December 2026 [OpenClaw research](https://www.crowdstrike.com/en-us/blog/crowdstrike-openclaw-research-exposes-llm-self-enforced-security-limitations/) tricked an agent into running code on its host with a crafted email. A safer model made the attack harder but did not stop it. What worked was "a simple security check operating independently of the model". NIST's [design tenets for agent identity management](https://www.nist.gov/blogs/cybersecurity-insights/design-tenets-agent-identity-management-systems) list "architectural separation of policy from reasoning" and "deterministic access decisions". ThumbGate follows that shape: a rule matches the tool call, and the same call gets the same answer every time.

This is alignment with published guidance, not certification. ThumbGate is not NIST compliant or CrowdStrike endorsed, it is not a sandbox, and it does not prevent prompt injection. It limits what a hijacked agent can do at the tool-call boundary, for the patterns it knows. [Security model](#security-model) below lists what it misses.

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
thumbgate doctor   # prints "Overall: READY" when the hooks are wired
```

The script installs the newest GitHub release after checking its SHA-256 (macOS, Linux, WSL). Cursor, Codex, Gemini CLI, Grok Build and other agents, with their support levels: [install for your agent](docs/README-DETAILS.md#install-for-your-agent). Free, MIT, no account, no cloud required for the enforcement path.

## What it blocks today

ThumbGate checks AI coding actions before they run: allow, warn or deny. Results below are from the real PreToolUse hook on main, December 15, 2026, after [#6380](https://github.com/IgorGanapolsky/ThumbGate/pull/6380), default install, no strict mode. The hook parses the command first (quotes, split flags, variables, aliases, wrappers like sudo, nested shells, eval, subshells), then applies the rules in [docs/SECURITY-BASELINE.md](docs/SECURITY-BASELINE.md). Replay any row with the gate-check command above, or read all 133 cases in the [audit](docs/SECURITY-AUDIT-2026-12-15.md).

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

Ask means the host asks you before the call runs. Warn means the command can still run. Ordinary work such as `git status`, `npm ci`, `terraform plan`, `kubectl get pods` and `chmod +x scripts/build.sh` is allowed. Some routine commands still draw a warning from the workflow checks, for example `rm -rf node_modules`, and strict mode is noisy on them. `THUMBGATE_ENFORCEMENT=warn` turns the high and medium rules into warnings; the catastrophic tier (home or root deletes, force-push, `DROP`, reverse shells, tampering, agent self-unblock) always denies.

## How 👎 learning works

1. Your agent runs `migrate --env prod --force`. You type `thumbs down: wrong database, do not migrate prod without my approval`.
2. ThumbGate saves a lesson and a matching check in `.thumbgate/` in your repo. Plain files you can read, version or delete.
3. In a new session the same command is flagged before it runs. By default the check warns and the command can still run. After three matching 👎 it is marked to block, which applies when `THUMBGATE_THUMBS_DOWN_BLOCKS=1` is set.
4. `thumbgate effect` counts repeat mistakes per 100, and `thumbgate improve` proposes loosening or tightening. Nothing changes without `--apply`. The model is never retrained.

Measured with the misses (10 scenarios we wrote, replay of the real hooks, two identical runs; not measured: whether a live agent proposes the mistake less often):

| After 10 thumbs-downs | Noticed |
|---|---|
| Exact repeats | 10 of 10 |
| Rewordings written blind (fresh set, 14 Dec) | 10 of 20 by the lesson, 13 of 20 by any check |
| Rewordings we wrote | 14 of 20 |
| Near-miss commands falsely flagged | 3 of 19 (1 from the lesson, 2 from other checks; 5 of 20 before the Dec 12 fix) |
| Repeats that ran unwarned over 8 sessions | 4 of 30 (30 of 30 without ThumbGate; 23 of 30 with the free limits) |
| With the free limits left on | 3 of 10 lessons kept |

Method and every miss: [benchmark](https://thumbgate.ai/learn/how-we-test-whether-learned-rules-help). Commands: `node scripts/three-arm-benchmark.js`, `node scripts/repeat-curve-benchmark.js`.

Release a hold with `thumbgate holds release`. Lift one gate for up to 24 hours with `thumbgate unblock <gate-id> --reason "why"`; catastrophic, secret and self-protect gates cannot be lifted. See what fired with `thumbgate dashboard --open`.

## Team policy and audit

Team is for the point where your 👎 corrections should apply to everyone, not one laptop.

- Shared warn and deny rules that every teammate's machine pulls (`thumbgate team create`, `thumbgate team invite`).
- Slack or webhook alerts to the owner for secret-leak blocks and break-glass overrides.
- An owner-only history of who added, changed, removed or overrode a rule, hash-chained so an edited history is detected.
- Every gate decision on a machine can be exported as JSON lines for a log shipper with `thumbgate audit-export` and checked with `thumbgate audit-verify`.

Team is $24 per user per month, 2 seats minimum, with a 14-day free trial (card at checkout, cancel any time before day 14). A hosted org dashboard is not generally available. [Start a Team trial](https://thumbgate.ai/checkout/pro?plan_id=team&seat_count=2&utm_source=github&utm_medium=readme) or [request a pilot](https://thumbgate.ai/pilot).

## Security model

**Design.** The decision is made by code in the hook, not by the model. It runs locally and needs no cloud service. Rules are files you own. Gates that protect ThumbGate itself cannot be lifted from inside the agent's session: an agent running `thumbgate unblock` is denied.

**Tested, with the failures published.** On December 15 we red-teamed ourselves. 14 of 59 hook cases got through in the first run, and 23 of 74 broader cases behaved correctly. Each failure became a public issue. After [#6380](https://github.com/IgorGanapolsky/ThumbGate/pull/6380) every attack case in both sets is denied or asked on main, and the harmless controls still run. Case by case, with the 1.93.0 result next to it: [docs/SECURITY-AUDIT-2026-12-15.md](docs/SECURITY-AUDIT-2026-12-15.md). We wrote both the cases and the fixes, so this proves the known cases are covered, not that no other spelling exists.

**Fail mode.** If the gate runtime is missing, the default is to fail open and let the call run. Set `THUMBGATE_FAIL_MODE=closed` to refuse instead ([#6370](https://github.com/IgorGanapolsky/ThumbGate/pull/6370)). Closed by default is still open: [#6338](https://github.com/IgorGanapolsky/ThumbGate/issues/6338).

**What it is not.** Not a sandbox or an OS boundary. It sees the tool call the agent hands to the host, not what a program does after an approved call. `python3 cleanup.py` is allowed, because the rule cannot read what is inside the file. It does not stop prompt injection; it limits what an injected agent can do through the patterns it knows. Pair it with a container or VM for untrusted work.

**Gaps that remain.** Tracked in [#6359](https://github.com/IgorGanapolsky/ThumbGate/issues/6359).

| Gap on main today | Issue |
|---|---|
| Fails open by default when the runtime is missing | [#6338](https://github.com/IgorGanapolsky/ThumbGate/issues/6338) |
| Strict mode does not escalate every warning, and the Cursor adapter drops warnings to an allow | [#6343](https://github.com/IgorGanapolsky/ThumbGate/issues/6343) |
| Production deploys only warn, and there is no production-target detection | [#6352](https://github.com/IgorGanapolsky/ThumbGate/issues/6352) |
| No MCP server allowlist or tool-description pinning | [#6353](https://github.com/IgorGanapolsky/ThumbGate/issues/6353) |
| Supply-chain checks are a list of known-bad patterns, not a full install gate | [#6351](https://github.com/IgorGanapolsky/ThumbGate/issues/6351) |
| Code inside a script or program the agent runs is not read | by design |

Rules and the guidance they were built toward: [docs/SECURITY-BASELINE.md](docs/SECURITY-BASELINE.md). Threat model: [docs/THREAT_MODEL.md](docs/THREAT_MODEL.md). Report a bypass: [open an issue](https://github.com/IgorGanapolsky/ThumbGate/issues/new). This section is updated whenever a fix merges.

## Pricing

- **Free:** every default Denied check, local dashboard, 3 active learned rules. $0, MIT, no account.
- **Pro:** $19/mo or $149/yr. Every learned rule stays active, plus recall, lesson search and DPO exports. [Start Pro](https://thumbgate.ai/checkout/pro?utm_source=github&utm_medium=readme&utm_campaign=pro_page).
- **Team:** $24/user/mo, 14-day trial. Shared rules and an owner audit log, above.

Full table: [thumbgate.ai/pricing](https://thumbgate.ai/pricing?utm_source=github&utm_medium=readme).

## Building a chatbot or personal assistant

The SDK in [`adapters/chatbot`](adapters/chatbot/README.md) puts the same check in front of your bot's tools: a blocked call never runs and the model is told why, and `guard.feedback('down', {...})` turns your user's thumbs-down into a rule. Node library with TypeScript types; rules stay on the machine that runs it.

## More

- [Full README](docs/README-DETAILS.md): how enforcement works, gate coverage by host, integrations, product facts and project background.
- [Docs index](docs/INDEX.md) · [Architecture](docs/ARCHITECTURE-SCORECARD.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)
- Agent work contract: [WORKFLOW.md](docs/WORKFLOW.md) and the [ready-for-agent intake template](.github/ISSUE_TEMPLATE/ready-for-agent.yml).
- MCP clients (Glama and others) start the stdio server with `npx -y thumbgate serve`. Do **not** use `npm start` for MCP; it starts the HTTP API.
- Questions and bugs: [GitHub issues](https://github.com/IgorGanapolsky/ThumbGate/issues).

## License

MIT. See [LICENSE](LICENSE).
