# Concepts Brief: TG-14 Plan-Then-Execute Check

* **Author:** Antigravity (`03617440-b7c7-4e81-b693-951dd5be8743`)
* **Date:** 2026-12-31
* **Task Board Item:** TG-14 (Superpowers idea 4 — adapted from `obra/superpowers` v7.1.0 MIT concepts without copying text)

## Working Hypothesis

ThumbGate already ships `scripts/plan-gate.js`, which provides `validatePlan()` for `PLAN.md` loop closure and an opt-in `THUMBGATE_PLAN_GATE=1` check (`evaluatePlanGate()`) inside `scripts/gates-engine.js` that warns whenever `PLAN.md` is missing—even for a 1-file edit. Because requiring `PLAN.md` on every 1-file fix is noisy, runtime plan gating stays off by default.

TG-14 introduces a low-friction `PreToolUse` check (`evaluatePlanThenExecute()`) in `scripts/plan-gate.js`, wired into `scripts/hook-pre-tool-use.js`:
1. Track distinct files touched (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, plus harness-canonicalized equivalents like `edit_file`, `write_file`, `apply_patch`) per `(session_id, cwd, turnAnchor)` task inside an atomic `withJsonStore` lock (`scripts/file-ledger-lock.js`).
2. Keep 1–2 file fixes silent. Once a task reaches 3+ distinct files (`THUMBGATE_PLAN_MIN_FILES`, default `3`, minimum `2`) with no stated plan, emit a `hookSpecificOutput.additionalContext` warning asking for a short 2–5 step plan before continuing, re-warning every `+3` unplanned files.
3. Accept four low-friction signals as a stated plan: an active non-`COMPLETE` `PLAN.md`/`plan.md`, an edited plan/design markdown artifact in the task, a planning tool call (`TodoWrite`, `TaskCreate`, `update_plan`, `update_steps`, `EnterPlanMode`, `ExitPlanMode`) in the transcript since the latest human prompt, or an explicit plan heading/lead-in in assistant text since the latest human prompt (after linear `indexOf` stripping of `<system-reminder>` blocks and fenced code blocks).

## Stress-Test Assumptions & Boundaries

- **Warn-only, fail-open:** Never blocks tool execution and never mutates the ledger when downstream `pendingAsk` or hard-floor denies fire. Opt out via `THUMBGATE_PLAN_THEN_EXECUTE=off`.
- **No extra process spawn or extra shipped runtime files:** Reuses `scripts/plan-gate.js` and `scripts/hook-pre-tool-use.js` (plus one package-budget receipt under `tests/package-budget/receipts/`).
- **Zero CodeQL regex traps:** Uses linear `indexOf` scanners for `<system-reminder>` and fenced code stripping.
- **No cross-turn or sessionless bleed:** `turnAnchor` resets task state on the next human prompt; sessionless calls never persist to disk.
