# MCP Tool-Chain Guardrails

Version: v1.0.0 — 2026-12-20

Source: CrowdStrike blog — agentic tool chain attacks (tool poisoning,
tool shadowing, rugpulls) and Prompt Injection Taxonomy (222 techniques,
incl. goal-decomposition exploitation, session-state spoofing).

## Threat -> control
| Threat | Control |
|---|---|
| Tool poisoning: hidden instructions in tool description/schema | `scanTool` pattern screen (override, secret exfil, sensitive-file read, do-not-tell, always-call-first, HTML-comment hiding, invisible Unicode) |
| Tool shadowing: one tool's metadata steers another tool | `scanShadowing` cross-tool mention + steering language |
| Rugpull: metadata changes after integration | `pinTool` SHA-256 pin at integration; `checkRugpull` denies drift pending re-review |
| Session-state spoofing / goal decomposition | Existing evidence-tier + Unknown-tier rules; approvals never accepted from pasted summaries (fleet law) |

## Policy
- Scan every MCP server's tool list at connect and on `tools/list` change.
- Pin hashes at first approval; drift = deny until human re-review.
- Deny-by-default allowlist stays in `scripts/mcp-policy.js`; this guard
  is the metadata-integrity layer above it (defense in depth).
