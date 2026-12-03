# Concepts brief: one-key approval prompt

Idea (tinyNature, 2026-12-03): show a held call as a one-key approval instead of a log line.

- Who: a person running Claude Code with ThumbGate in strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1`). Default mode is warn-by-default, so approval gates only warn there and nothing changes.
- Today: an approval gate (`action: "approve"` in config/gates/default.json, for example `sandbox-privileged-container`) returns a deny with "APPROVAL REQUIRED ... Ask the human". A "yes" in chat does not release it.
- Want: Claude Code's own permission prompt (`permissionDecision: "ask"`), so the person approves with one key.
- Hard line: approving one approval gate must never let any other blocking check through (Codex P1 on #5676).
- Assumptions (no person present to ask; taken from the repo): reuse the existing self-protect "ask" condition (Claude Code transcript, not a plugin-hook duplicate, not autonomous, prompting permission mode); opt-out with `THUMBGATE_APPROVAL_PROMPT=0`.
