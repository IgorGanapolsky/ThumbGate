---
"thumbgate": minor
---

Audit rows now carry the ThumbGate version and the agent model when the host declares one (`THUMBGATE_AGENT_MODEL`, `ANTHROPIC_MODEL` or an adapter field; otherwise null). New `thumbgate audit-export` prints the audit log as JSON lines (rule, reason, verdict, override, model, version, hash-chain fields) for a SIEM or an auditor.
