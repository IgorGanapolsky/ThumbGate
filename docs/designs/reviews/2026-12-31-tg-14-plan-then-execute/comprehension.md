---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-31-tg-14-plan-then-execute.md
doc_sha256: 638c24d1cd6f5b5aca5ded8c9e43cb6f3cf0f94f0c25d62e2e0269e740d9f452
reviewer_run: 7f08aaf0-cc91-4dfe-859d-653fb38dfadc
verdict: GO
blockers: 0
---

### Paraphrase

**What this proposes**
This document proposes adding `evaluatePlanThenExecute()` to `scripts/plan-gate.js` and invoking it from `scripts/hook-pre-tool-use.js` after downstream blocking and ask checks pass. It tracks distinct modified file paths per `(session_id, cwd, turnAnchor)` task across `Edit`, `Write`, `MultiEdit`, and `NotebookEdit` (plus harness aliases normalized by `canonicalizeToolCall()`), resetting whenever a new human prompt appears in `transcript_path`. When a task reaches `minFiles` (default `3`, configurable via `THUMBGATE_PLAN_MIN_FILES >= 2`) without a stated plan—detected from a non-`COMPLETE` `PLAN.md`/`plan.md`, an edited plan/design artifact, a planning tool call in the transcript tail, or an explicit plan heading/lead-in in assistant text—it emits a non-blocking warning (`[THUMBGATE:plan-then-execute]`) via `hookSpecificOutput.additionalContext` and re-warns every `3` additional unplanned files. Session state is persisted under `~/.thumbgate/plan-then-execute.json` inside a single `withJsonStore` locked read-modify-write transaction to prevent parallel tool-call races.

**How the existing system works, per this document**
Per this document, ThumbGate is a `PreToolUse` enforcement firewall for AI coding agents whose existing `scripts/plan-gate.js` module provides static `PLAN.md` validation (`validatePlan()`) and whose `scripts/gates-engine.js` contains an opt-in (`THUMBGATE_PLAN_GATE=1`, disabled by default) `evaluatePlanGate()` check that warns whenever `PLAN.md` is missing, even on single-file edits. Tool calls enter `scripts/hook-pre-tool-use.js` via stdin, are normalized via `canonicalizeToolCall()` in `scripts/harness-tool-names.js` (e.g., turning `apply_patch` into `toolInput.file_paths`), and pass through `hardFloor`, `settingsOnlyFloor`, `financialAuthorization`, `pendingAsk`, and `observedEval` checks before emitting `contextParts` into `hookSpecificOutput.additionalContext`. Persistent JSON ledgers use `withJsonStore` in `scripts/file-ledger-lock.js` for locked atomic `0o600` file updates, while `observed-failure-learner.js` uses a two-phase `dryRun` pre-financial evaluation and post-financial `commit()` pattern.

### Findings & Resolutions

1. **Major (Resolved):** Clarified state transitions among `planArtifactWritten`, `planConfirmed`, `stated`, `files` cap (`100` unique paths, extra paths ignored after cap), and mixed `MultiEdit`/`apply_patch` calls touching both a plan artifact and source files (both `planArtifactWritten = true` and `files` updated).
2. **Major (Resolved):** Replaced `absLineOffset` with `rawOffset + lineByteOffset` (byte offset from file start) and specified the exact fallback when no human prompt boundary is present in the 256 KiB tail (`turnAnchor = ''`, preserving prior session state instead of resetting).
3. **Major (Resolved):** Added inline definitions of `scripts/hook-pre-tool-use.js` stages (`runHardFloor`, `settingsOnlyFloor`, `finalizeFinancialAuthorization`, `pendingAsk`, `observedEval`, `standaloneContact`, `failOpen`), moved execution after `standaloneContact` (right before `contextParts` emission), and documented why `effectiveInput` differs from raw `tool_input`.
4. **Major (Resolved):** Clarified the separation between `scripts/gates-engine.js` (`evaluatePlanGate()`) and `scripts/hook-pre-tool-use.js` (`evaluatePlanThenExecute()`), plus why `evaluatePlanThenExecute()` still calls `canonicalizeToolCall()` for direct callers while `scripts/hook-pre-tool-use.js` passes `{ cwd: input.cwd || process.cwd() }`.
5. **Major (Resolved):** Defined `PreToolUse`, `hookSpecificOutput.additionalContext`, `<system-reminder>`, `isMeta`, `isSidechain`, `tool_result`, `assistant_text`/`last_assistant_message`, `formatPlanWarningMessage(projectedFiles)`, and the exact return object of `evaluatePlanThenExecute()`.
6. **Major (Resolved):** Documented `getStatus(content)` (`scripts/plan-gate.js`), `withJsonStore(file, edit)` (`scripts/file-ledger-lock.js`), and sessionless (`key === ''`) in-memory evaluation (a single `MultiEdit`/`apply_patch` touching `>= minFiles` still warns).
7. **Nit (Resolved):** Added brief definitions/links for Task Board `TG-14`, closed `PR #6755`, `package-budget` receipts, `.changeset/`, and verification scripts.
