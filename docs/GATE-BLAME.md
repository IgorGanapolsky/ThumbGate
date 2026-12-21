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
  (shared behavior tag), causes only — signals after the event excluded;
- whether a human overrode the decision (possible false positive);
- the next step: a thumbs-down on the explanation tunes the gate.
  Positives never relax safety gates.

No new storage: it reads the existing audit/gate-events and feedback
logs. Excerpts are length-capped and secret-shaped values redacted.

The gate explanation is available as a library with tests. CLI and MCP
support are planned. Keep it out of installation guides until those ship.
