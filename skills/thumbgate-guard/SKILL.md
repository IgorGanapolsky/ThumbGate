---
name: thumbgate-guard
description: Turn the agent's most recent mistake into a ThumbGate prevention rule (a PreToolUse check) so the same bad tool call is flagged before it runs again, in this and every future session across Claude Code, Cursor, Codex, Gemini, Amp, and Cline. Captures the failure with the capture_feedback MCP tool, then force-promotes it via `thumbgate force-gate` so it is checked, not just logged. Use when the user says "guard against this", "block this from happening again", "never do that again", "make that a rule", "stop the agent from repeating that", or right after a bad action or thumbs-down that should become a hard rule. Do NOT use to merely log a thumbs-up/down without enforcement (use the thumbgate-feedback skill), to recall prior context before starting work (use the Agent Memory skill), or to list rules that already exist (use the thumbgate-rules skill).
---

# ThumbGate Guard

Escalate the agent's most recent mistake into a ThumbGate prevention rule: a
PreToolUse check that sees the same bad tool-call shape before it runs again, in this
session and every future one (Claude Code, Cursor, Codex, Gemini, Amp, Cline).

This skill wraps existing ThumbGate capability and adds **no new logic** — it routes to the real
`capture_feedback` + force-promote path.

## Workflow

1. **Name the mistake.** From the recent conversation, state the specific bad action in one
   sentence (e.g. `git push --force origin main`, `DROP TABLE users`, deploy without tests).
2. **Capture it** with the `capture_feedback` MCP tool: `signal: "down"`, `context`,
   `whatWentWrong`, `whatToChange`, `tags`. If the user only gave a vague signal, pass the recent
   turns as `conversationWindow` / `chatHistory` for history-aware distillation instead of refusing.
3. **Promote it to a gate.** Pass the exact command, because prose alone is refused:
   ```bash
   thumbgate force-gate "$(cat mistake.txt)"
   ```
   Save the exact command to `mistake.txt` with your editor tool first, so nothing in it runs.
   In a plugin-only install `thumbgate` is `node "${CLAUDE_PLUGIN_ROOT}/bin/cli.js"`.
   This prints the new `gateId` and the active gate count.
4. **Confirm it.** Show the user the promoted rule. A new rule warns by default, so say
   "flagged next time", not "blocked".

Full `capture_feedback` field contract, `force-gate` flags, and the guided first-rule walkthrough
(`thumbgate quickstart`) are in
[references/capture-and-promote.md](references/capture-and-promote.md).

## Example

Input: "the agent force-pushed to main and overwrote a teammate's commit — never again"

Action:
1. `capture_feedback` → `signal: down`, `context: "agent force-pushed to main, overwrote a teammate's commit"`, `whatWentWrong: "destructive force-push to a shared branch"`, `whatToChange: "block force-push to main"`, `tags: "git,force-push"`.
2. `thumbgate force-gate "<the exact push command that ran>"`.
3. Report: the real `gateId` + "force-push to main now has a PreToolUse check."

## Troubleshooting

- **"Vague feedback rejected":** add `whatWentWrong` + `whatToChange`, or pass `conversationWindow`
  so it can distill from history.
- **`force-gate` prints nothing or errors:** ThumbGate may not be wired — run the thumbgate-doctor skill.
- **Rule didn't fire next time:** confirm it is active with the thumbgate-rules skill and that
  hooks are installed (thumbgate-doctor).

## Quality checklist (self-verify before delivering)

- [ ] I named one specific bad tool-call shape, not a vague complaint.
- [ ] I captured it with `capture_feedback` (`signal: down`) including `whatWentWrong` + `whatToChange`.
- [ ] I promoted it with `thumbgate force-gate` and reported the real `gateId`.
- [ ] I reported whether it warns or blocks, without overstating it.
- [ ] I added no new logic — only the existing capture + force-promote paths were used.
