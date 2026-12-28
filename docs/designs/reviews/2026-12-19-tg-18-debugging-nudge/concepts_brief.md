# TG-18 Concepts Brief: Debugging Nudge in Three-Strikes Gate

- **Task**: `TG-18` (Superpowers idea 8: systematic-debugging nudge, merged with `scripts/three-strikes-gate.js`)
- **Date**: 2026-12-19
- **Author**: Antigravity (Elephant)

## Agreed Decisions

1. **Merge into `scripts/three-strikes-gate.js`**: Share the same per-session ledger (`three-strikes.json`), same `strikeWindowMinutes` (`30`), same opt-in (`THUMBGATE_PR_DISCIPLINE=1` or `config/pr-discipline.json`), and same fail-open contract.
2. **Trigger condition**: Track `PostToolUse` on edit tools (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`) via `pendingEdit`. When a non-probe `Bash` command fails (`PostToolUse` / `PostToolUseFailure`) after a `pendingEdit`, increment `fixAttempts` for that normalized command key. After `maxFixAttempts` (default `2`) failed fixes within `strikeWindowMinutes`, set `fixHold` on the session.
3. **TDD red-phase exception**: If `fixAttempts === 0`, `strikes === 0`, and `pendingEdit` touched only test files, treat the first failing test run as an expected red baseline rather than a failed fix attempt.
4. **Probe preservation**: Read-only probe commands (`grep`, `ls`, `cat`, etc.) do not consume `pendingEdit` and do not affect `fixAttempts`.
5. **Hold and release**: On `PreToolUse` for any `EDIT_TOOLS`, while `fixHold` is active and unexpired, deny with `rule: 'debugging-nudge'` until the agent states an explicit root-cause explanation (`Root cause: ...` / `Why it failed: ...` with >= 15 chars and >= 3 words) in assistant text written after the hold started (`transcript_path` lines after `transcriptLines`, or `last_assistant_message` fallback). Clearing the hold resets `fixAttempts` to `0` so the next cycle starts fresh. A passing run of the held command also clears `fixHold`.
