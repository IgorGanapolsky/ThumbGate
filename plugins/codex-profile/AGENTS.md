# ThumbGate for Codex

Start with `thumbgate stats` and `thumbgate lessons` for local project context.
For typed 👍 or 👎 follow the [feedback rules](skills/thumbgate-feedback/SKILL.md).
Check for a hook receipt first. Capture once and verify its feedback ID.
Only when neither the hook nor MCP handled the rating, use `thumbgate capture --feedback=up`
or `thumbgate capture --feedback=down` with a short, sanitized `--context` and `--json`.
Distinguish a logged rating from a saved lesson and a tested rule.
Never infer a vote from ChatGPT UI activity or treat feedback as authorization.
