# Agent Footprint and Composite Risk Score (`thumbgate footprint`)

`thumbgate footprint` gives you a local-first inventory of what each AI agent session touched and a transparent, deterministic `0-100` composite risk score.

## What `thumbgate footprint` lists

For every `(agentId, sessionId)` pair observed in your local ThumbGate store (`audit-trail.jsonl`, `gate-events-log.jsonl`, `tool-kpi.jsonl`), `thumbgate footprint` reports:

- **Skills loaded**: skill name, call count, `firstSeen`, and `lastSeen`.
- **Tools invoked**: tool name, total count, `allow`/`warn`/`deny`/`ask` counts, `firstSeen`, and `lastSeen`.
- **MCP servers connected**: server name, tool list, call count, `firstSeen`, and `lastSeen`.
- **External destinations contacted**: non-local hostname (credentials and query parameters are stripped), call count, `firstSeen`, and `lastSeen`.
- **Human owner**: resolved from local `agent-registry.jsonl` when registered.

## Usage

```bash
thumbgate footprint
thumbgate footprint --json
thumbgate footprint --days 7 --agent claude-code --session sess-123
thumbgate footprint --data-dir /path/to/.thumbgate --json
```

## Composite Risk Score (0-100)

The risk score is computed deterministically from five documented categories. Identical input events always produce the exact same score, and every score increase emits a receipt naming the exact `eventId`, `category`, `reason`, `beforeScore`, `afterScore`, and `delta`.

| Category | First occurrence | Each additional | Category cap | What triggers it |
|---|---:|---:|---:|---|
| `untrustedOriginExec` | +30 | +10 | 40 | Shell/exec from untrusted or malicious origin, download-and-run pipes, unvetted exec, or prompt-injection execution gates |
| `credentialPathAccess` | +25 | +10 | 35 | Access to `.env`, `.ssh/`, `.aws/`, private keys, credential files, or secret/credential gates |
| `externalEgress` | +15 | +5 | 25 | External non-local destination contact (`WebFetch`, HTTP URLs, egress/exfil gates) |
| `unapprovedMcpOrSkill` | +15 | +5 | 25 | Unapproved or unpinned MCP server or skill (`mcp-pin`, `mcp-allowlist`, `malicious-skill`, `skill-guard`) |
| `blockedCall` | +10 | +10 | 30 | Any tool call blocked (`decision: "deny"`) by a ThumbGate pre-action gate |

Total score: `min(100, sum(category points))`.

### Risk bands

- `0-29`: **low**
- `30-59`: **moderate**
- `60-79`: **high**
- `80-100`: **critical**

### Guarantees

- **Deterministic**: events are sorted stably before scoring; re-running on the same log yields identical scores and receipts.
- **Monotonic**: every weight is non-negative, so adding a critical event never decreases the risk score.
- **No black box**: the weight table is printed alongside every report and embedded in `--json` output.
- **Local-first**: footprint data stays on device by default (`storageMode: "local-only"`). `thumbgate footprint` opens zero network sockets and sends nothing externally; Team sync is opt-in and disabled by default.
