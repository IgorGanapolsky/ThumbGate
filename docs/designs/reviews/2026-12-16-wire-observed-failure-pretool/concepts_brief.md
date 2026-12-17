# Concepts Brief: Wire Zero-Thumb Observed-Failure Learner into PreToolUse

- **Date:** 2026-12-16
- **Author:** Antigravity (autonomous execution under Igor's December 16 learning-system authorization)
- **Slug:** `2026-12-16-wire-observed-failure-pretool`

## Core Goal
Close the half-wired loop in `scripts/observed-failure-learner.js`: today `PostToolUse` / `PostToolUseFailure` records repeated Bash command failures (`noteForFailure()` in `bin/cli.js`), promotes patterns after 3 failures across 2 sessions, and heals/retires them after 3 consecutive successes (`healed`) or 5 clean reminders (`taught`), **but** `evaluate()` is never called from `scripts/hook-pre-tool-use.js` before a tool executes.

## Key Assumptions & Constraints
1. **Default posture remains advice-only (Law 12):** PreToolUse emits a reminder in `hookSpecificOutput.additionalContext` on first match and on same-session retries. Blocking (`permissionDecision: "deny"`) occurs **only** on a same-session retry when the user explicitly opts in via `THUMBGATE_OBSERVED_FAILURE_BLOCK=1`.
2. **Preserve financial reservation invariants:** `observed-failure-learner.evaluate()` must run **before** `finalizeFinancialAuthorization()` in `scripts/hook-pre-tool-use.js` so an opt-in observed-failure deny can never consume a single-use purchase reservation.
3. **Fail-open on hook errors:** Any store I/O or JSON error inside `evaluate()` or the hook wrapper must fail open via `failOpen(err)` and never deadlock an agent session.
4. **Visible self-healing evidence:** Track cumulative `healedCount` and `taughtCount` in `retire()` and surface them via `summarize()` and `thumbgate improve` (`scripts/self-improve.js`) so users can verify their gate is self-healing over time.
5. **No breaking changes to existing hook outputs or overrides:** `# thumbgate:proceed` continues to bypass reminders and count toward demotion; `THUMBGATE_OBSERVED_FAILURES=off` disables the learner completely; `lessons` and `autogate` reminders are preserved alongside observed-failure reminders rather than overwritten.
