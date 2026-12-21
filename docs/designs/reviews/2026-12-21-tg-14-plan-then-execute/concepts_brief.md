# Concepts Brief: TG-14 Plan-Then-Execute Check (Warn on 3+ File Task Without Stated Plan)

* **Author:** Antigravity (Elephant session `ea0f981a-628d-452e-bef8-ae7f61895bb9`)
* **Date:** 2026-12-21
* **Task Board:** TG-14 (Superpowers idea 4, `obra/superpowers` v7.1.0 MIT concept borrow)

## 1. Core Concept

Warn AI coding agents in `PreToolUse` when a task touches 3 or more distinct files (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`) without a stated plan, asking for a short 2–5 step plan before continuing multi-file edits.

## 2. Goals & Non-Goals

- **Goals:**
  - Detect 3+ distinct file modifications in the current session/repo task via `evaluatePlanThenExecute()` in `scripts/plan-gate.js`.
  - Detect existing stated plans across four low-friction signals: (a) a repo `PLAN.md`/`plan.md`, (b) a plan/design artifact edited in the session, (c) a planning tool call (`TodoWrite`, `TaskCreate`, `update_plan`, `update_steps`, `EnterPlanMode`, `ExitPlanMode`) in `transcript_path` since the last human prompt, or (d) an explicit short plan or multi-step list in assistant text since the last human prompt.
  - Emit a non-blocking `additionalContext` warning via `scripts/hook-pre-tool-use.js` when `>= 3` files are touched with no stated plan, re-warning only every +3 additional files if still unplanned.
  - Keep npm bundle file count unchanged (`scripts/plan-gate.js`, `scripts/hook-pre-tool-use.js`, and `scripts/file-ledger-lock.js` already ship in `package.json`).
- **Non-Goals:**
  - Hard-blocking edits by default (TG-14 is explicitly warn-only per Task Board and Law 12).
  - Changing the behavior of existing `validatePlan()` or `evaluatePlanGate()` (`THUMBGATE_PLAN_GATE=1`).
  - Adding a separate `PreToolUse` process entry to `hooks/hooks.json` or `.claude/settings.json`.

## 3. Brainstormed Guardrails (UX, Economics, Rollout)

- **UX / Ergonomics:** Never warn on 1–2 file fixes, plan artifact writes, or tasks where the agent already stated a short plan or used a planning tool. Strip `<system-reminder>` tags before scanning assistant text so our own warning never masquerades as a stated plan.
- **Cost & Latency:** Read-only fast-path already short-circuits read tools before Phase 1. On write/edit calls, read a bounded transcript tail (last 256 KiB) and lock-guarded per-session ledger (`maxSessions: 100`, `maxFilesPerSession: 100`, `ttlDays: 7`) using `withFileLedgerLock` + atomic temp-file rename (`< 5ms` local SSD, zero LLM calls, `$0` token spend).
- **Rollout & Backward Compatibility:** Enabled by default as warn-only (`THUMBGATE_PLAN_THEN_EXECUTE=off` disables; `THUMBGATE_PLAN_MIN_FILES` configures threshold >= 2). Uses two-phase `dryRun: true` + `commit()` in `hook-pre-tool-use.js` so `finalizeFinancialAuthorization()` and `pendingAsk` denials never mutate the session file ledger. Sessionless (`!session_id || session_id === 'unknown'`) calls skip persistent multi-call accumulation (preventing cross-session bleed), while still warning on a single `MultiEdit` payload spanning >= 3 files.
