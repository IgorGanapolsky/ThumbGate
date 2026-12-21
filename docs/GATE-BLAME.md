# Gate Blame v0
Version: v0.1.0 — 2026-12-21

Pattern adapted from Delta's public "Agent Blame" framing (delta.dev,
read 2026-12-21): go beyond what changed to why. Delta answers that for
code and conversations; ThumbGate answers it for gate decisions.

For one blocked/warned tool call, `scripts/gate-blame.js` renders:

- which gate decided, on which tool, when, attributed to which agent
  (null when unattributed — identity is never invented);
- the feedback history behind that gate: linked thumbs-down/up from
  `feedback-log.jsonl`, marked `explicit` (same gateId) or `tagged`
  (shared behavior tag). A shared tag alone cannot establish causation.
  The time window applies only when both timestamps are valid.
- whether an override was recorded and its actor when available.
- a suggested follow-up. Rendering the explanation leaves rules unchanged.

No new storage: it reads the existing audit/gate-events and feedback
logs. Excerpts are length-capped and secret-shaped values redacted.

Gate Blame v0 is a source library with tests. CLI and MCP integration remain
planned. The dashboard’s Decision trace uses audit events and current rules
directly. It keeps feedback text out of the redacted summary.
