# ThumbGate for enterprise security teams

What a security lead can check, what ships today, and what does not. ThumbGate is a local PreToolUse gate for AI coding agents. It is not a sandbox, a vulnerability scanner or a SIEM. Pair it with OS-level isolation, your scanners and your monitoring. See [SECURITY.md](../SECURITY.md) and [host-compatibility.md](host-compatibility.md) for limits.

## Needs, mapped to what ships

| Security-team need | What ThumbGate does today | Honest limit |
|---|---|---|
| Stop leaked secrets before they leave the machine | `secret-egress` denies a shell command that reads credential material (`.env`, SSH keys, cloud credential files, API-key variables) and sends it to a network sink. A staged-secret scan and a secret scanner cover files before commit. | Narrow by design: commands that send credentials off the machine. A plain `.env` edit warns, it does not deny. |
| Block known-bad actions before they run | Catastrophic classes are denied by default: force-push, `git reset --hard`, `rm -rf` on home or root, `terraform destroy`, bulk cloud and cluster deletes, `DROP TABLE` on non-test tables. Other gates warn, and deny in strict mode. | Hard enforcement is tested end to end on Claude Code and Cursor shell commands. Other hosts are wired but untested, or advisory. |
| Watch for risky dependencies | `supply-chain-dep-add` warns on `package.json` edits. Opt-in `THUMBGATE_RISKY_INSTALLS=1` warns on installs from URLs, custom registries, unsafe scripts and system-wide installs. A lookalike-package-name guard flags likely typosquats. Opt-in `THUMBGATE_ADVISORY_INSTALLS=1` warns when an agent installs a package version on your local advisory list; `thumbgate advisories sync` fills it from `package-lock.json` using OSV. | Warn-only. The gate itself never calls out (sync is the one network step) and matches exact pinned versions only. It is not a scanner: keep yours in CI. |
| Least-privilege, time-boxed elevation | `thumbgate unblock <gate> --reason "..." --ttl 1h` turns one warn-class gate into a warning for at most 24 hours, is written to the audit trail and can be revoked early. Catastrophic, secret and self-protect gates refuse it. Protected-file edits need a scoped, expiring approval (the `thumbgate-protect` skill). | This governs the agent's tool calls. It does not issue or revoke production credentials; use your identity provider for that. |
| Tamper-evident audit | Every allow, warn and deny is appended to a hash-chained audit trail. `thumbgate audit-verify` exits 1 if a line was edited, deleted or reordered. | A local file. An attacker with root on the machine can delete it; ship it off the machine (below). |
| Feed a monitoring and response center | `thumbgate audit-export` writes JSON lines, `--format cef` (Splunk, Sentinel, ArcSight), `--format otlp` (OpenTelemetry logs, POST to a collector's `/v1/logs`) or `--format otlp-traces` (one OpenTelemetry trace per agent session, one span per decision, POST to `/v1/traces`). `thumbgate blocks --notify` pushes new blocks to Slack, Teams, Discord, any https webhook or PagerDuty. | CEF, OTLP logs and OTLP traces carry rule id, verdict and tool name only; the command, file paths and the rule's free-text message are left out because they can hold a secret. Export and paging run on demand or on your scheduler, never inside the gate. |
| Show what was decided, by which rule | Each block names the rule (`[GATE:<id>]`) and reason. `thumbgate why-blocked` re-derives a block from its rule. Rules can carry compliance tags (for example NIST, SOC 2, CWE) that appear in the gate catalog. | A tag is a mapping aid, not a certification. ThumbGate holds no SOC 2 report. |
| No model on the decision path | The allow or deny decision is a deterministic rule match with no model call and no network call. | Optional learning features are separate from the gate decision. |

## Wire it to your tools

```bash
# SIEM: one CEF line per decision since yesterday, denies only
thumbgate audit-export --since 2026-12-10 --verdict deny --format cef >> /var/log/thumbgate.cef

# OpenTelemetry: one OTLP/JSON document for a collector
thumbgate audit-export --format otlp | curl -sS -H 'Content-Type: application/json' -d @- "$OTEL_COLLECTOR/v1/logs"

# Paging: new blocks to PagerDuty (Events API v2); the key stays in the environment
export THUMBGATE_BLOCK_WEBHOOK=https://events.pagerduty.com/v2/enqueue
export THUMBGATE_PAGERDUTY_ROUTING_KEY=<integration key>
thumbgate blocks --notify
```

Webhook payloads carry rule ids, tool names, counts and open or closed state, never the command.

## Rollout notes for a security review

- Keep gate config outside the agent's writable workspace and run hooks as a different OS user where you can (see SECURITY.md).
- Start in warn mode, review `thumbgate blocks`, then turn on strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1`) for the rules you trust.
- Telemetry is anonymous and can be turned off with `THUMBGATE_NO_TELEMETRY=1`. Hosted dashboard sync is opt-in.

## Not shipped

A built-in vulnerability scanner (the advisory list is a warn-only lookup, not a scan), a managed alerting service, SSO or SCIM, a signed compliance attestation, and production-credential brokering are not part of ThumbGate. Do not rely on it for them.
