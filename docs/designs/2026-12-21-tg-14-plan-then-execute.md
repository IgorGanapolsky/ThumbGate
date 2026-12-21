# TG-14: Plan-Then-Execute Check (Warn on 3+ File Task Without Stated Plan)

*   **Author:** Antigravity (`ea0f981a-628d-452e-bef8-ae7f61895bb9`)
*   **Status:** Proposed
*   **Date:** 2026-12-21
*   **Task Board:** TG-14 (`obra/superpowers` v7.1.0 MIT concept borrow)

--------------------------------------------------------------------------------

## Overview

ThumbGate currently has `scripts/plan-gate.js`, which provides static `PLAN.md` validation (`validatePlan()`) and an opt-in `THUMBGATE_PLAN_GATE=1` check (`evaluatePlanGate()`) inside `scripts/gates-engine.js` that warns whenever `PLAN.md` is missing even on a single-file edit. Because warning on every 1–2 file edit is noisy, `THUMBGATE_PLAN_GATE` remains off by default.

TG-14 implements the "plan-then-execute" check from `obra/superpowers` (MIT, concept borrowed only): track distinct files modified in the current session task and warn via `PreToolUse` `additionalContext` when the task reaches 3 or more distinct files without a stated plan, asking the agent for a short 2–5 step plan before continuing.

## Problem

Field reports show rework spikes when coding agents dive straight into multi-file refactors without stating a short plan first:
1. Requiring a heavyweight `PLAN.md` file on every 1-file fix (`evaluatePlanGate()`) creates unacceptable friction, so runtime plan checks remain disabled by default.
2. Meanwhile, `scripts/hook-pre-tool-use.js` has no lightweight check that notices when a task crosses the 3-file boundary without any stated plan in the session transcript, planning tool calls, or repo `PLAN.md`.
3. Parallel `Edit`/`Write` tool calls in the same turn can race on naive read-modify-write JSON files, and downstream `pendingAsk` or `finalizeFinancialAuthorization` gates must not have state mutated for blocked/unapproved tool calls.

## Goals

*   Track distinct modified file paths per `(session_id, cwd)` task across `Edit`, `Write`, `MultiEdit`, and `NotebookEdit` (canonicalized via `scripts/harness-tool-names.js`).
*   Warn (never deny) via `hookSpecificOutput.additionalContext` when a task reaches `minFiles` (default `3`, configurable via `THUMBGATE_PLAN_MIN_FILES >= 2`) with no stated plan, and re-warn only every `+3` additional unplanned files (`rewarnStep = 3`).
*   Recognize existing stated plans from four low-friction signals:
    1. Repo `PLAN.md` or `plan.md` in `cwd`.
    2. A plan/design artifact path edited in the session (`PLAN.md`, `docs/plans/...`, `docs/designs/...`).
    3. A planning tool call (`TodoWrite`, `TaskCreate`, `update_plan`, `update_steps`, `EnterPlanMode`, `ExitPlanMode`) in `transcript_path` since the last human prompt.
    4. An explicit plan heading/prefix (`Plan:`, `## Implementation Plan`, `Approach:`, `Steps:`) or a 2+ item structured step list in assistant text since the last human prompt (with `<system-reminder>` blocks stripped so ThumbGate's own reminders never self-satisfy).
*   Use two-phase `dryRun: true` evaluation + `commit()` in `scripts/hook-pre-tool-use.js` with `withFileLedgerLock` from `scripts/file-ledger-lock.js` and atomic temp-file writes, failing open on any internal error.
*   Keep the npm bundle file count at or below the 870 baseline (`scripts/plan-gate.js`, `scripts/hook-pre-tool-use.js`, and `scripts/file-ledger-lock.js` are already shipped in `package.json`).

## Non-Goals

*   Hard-blocking edits by default (TG-14 is strictly warn-only; opt-out via `THUMBGATE_PLAN_THEN_EXECUTE=off|0|false|no`).
*   Replacing or altering the behavior of `validatePlan()` or `evaluatePlanGate()` when `THUMBGATE_PLAN_GATE=1`.
*   Adding a new `PreToolUse` hook process to `hooks/hooks.json` or `.claude/settings.json` (piggybacking on `scripts/hook-pre-tool-use.js` avoids spawning another Node.js process per tool call).

## Critical User Journeys (CUJs)

### CUJ 1: Small 1–2 file fix stays silent

*   **Given**: A session with no `PLAN.md` and no stated plan in the transcript.
*   **When**: The agent edits `src/a.js` and `src/b.js` (`2` distinct files).
*   **Then**: `evaluatePlanThenExecute()` records both files and returns `{ warn: false, deny: false, message: '' }`. No warning is emitted.

### CUJ 2: 3rd distinct file with no plan triggers concise warning

*   **Given**: The same session has already touched `src/a.js` and `src/b.js` with no stated plan.
*   **When**: The agent calls `Edit` on `src/c.js` (reaching `3` distinct files).
*   **Then**: `hook-pre-tool-use.js` emits `hookSpecificOutput.additionalContext` containing `[THUMBGATE:plan-then-execute]` naming the file count (`3`), sample paths, and asking for a short 2–5 step plan before continuing. The tool call is allowed (`permissionDecision` is not `'deny'`).

### CUJ 3: Agent states a short plan in text or uses a planning tool

*   **Given**: A session touching 3+ files where the assistant message since the last human prompt includes `Plan:\n1. Update A\n2. Update B\n3. Test C` OR invokes `TodoWrite`/`update_steps`/`update_plan`.
*   **When**: The agent calls `Edit` on the 3rd file.
*   **Then**: `hasStatedPlanInTranscript()` returns `{ stated: true }`, `evaluatePlanThenExecute()` returns `{ warn: false }`, and no warning is emitted.

### CUJ 4: Downstream gate blocks or asks on the 3rd edit

*   **Given**: The 3rd edit targets a protected or ask-gated path (setting `pendingAsk` or denied by `finalizeFinancialAuthorization`).
*   **When**: `hook-pre-tool-use.js` runs Phase 1 (`dryRun: true`) and then exits early via `block()` or `pendingAsk`.
*   **Then**: Phase 2 `commit()` is skipped, so the blocked/unapproved file is not recorded in the session ledger.

## Technical Plan

### 1. Plan-Then-Execute Evaluator (`scripts/plan-gate.js`)

Add the following constants and functions to `scripts/plan-gate.js` while leaving `validatePlan()`, `evaluatePlanGate()`, and the CLI `run()` entrypoint unchanged for backward compatibility:

*   **Constants:**
    *   `WRITE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])`
    *   `PLAN_TOOL_NAMES = new Set(['TodoWrite', 'TaskCreate', 'update_plan', 'update_steps', 'EnterPlanMode', 'ExitPlanMode'])`
    *   `PLAN_THEN_EXECUTE_DEFAULTS = Object.freeze({ minFiles: 3, maxFilesPerSession: 100, maxSessions: 100, ttlDays: 7, transcriptMaxBytes: 262144, rewarnStep: 3 })`
*   **Config & Path Helpers:**
    *   `isPlanThenExecuteEnabled(env = process.env)`: returns `false` when `String(env.THUMBGATE_PLAN_THEN_EXECUTE || '').trim().toLowerCase()` is in `['off', '0', 'false', 'no']`; otherwise `true`.
    *   `resolveMinFiles(options = {}, env = process.env)`: reads `options.minFiles ?? env.THUMBGATE_PLAN_MIN_FILES`; if finite integer >= `2`, returns it, else `3`.
    *   `planThenExecuteLedgerPath(options = {})`: returns `env.THUMBGATE_PLAN_LEDGER_FILE || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'plan-then-execute.json')`.
    *   `isPlanArtifactPath(filePath)`: normalizes slashes and returns `true` for `PLAN.md`, `plan.md`, `docs/plans/*.md`, `docs/designs/*.md`, or `.thumbgate/plans/*`.
    *   `extractEditedFiles(toolName, toolInput = {}, cwd = process.cwd())`: when `WRITE_EDIT_TOOLS.has(toolName)`, collects unique resolved paths from `toolInput.file_path`, `toolInput.notebook_path`, `toolInput.target_file`, `toolInput.filePath`, `toolInput.path`, and `toolInput.edits[].file_path|path`.
    *   `sessionKeyOf(payload = {}, cwd = process.cwd())`: reads `payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId`; returns `''` if empty or `'unknown'`, else `${sid}::${path.resolve(cwd)}`.
*   **Plan Detection Helpers:**
    *   `hasRepoPlanFile(cwd, options = {})`: checks `options.checkRepoPlan !== false` and `fs.existsSync(PLAN.md | plan.md)` in `cwd`.
    *   `stripSystemReminders(text)`: removes `/<system-reminder>[\s\S]*?<\/system-reminder>/gi` before scanning.
    *   `hasStatedPlanInText(text)`: strips `<system-reminder>` blocks, then returns `true` if text matches an explicit plan heading/prefix (`/^\s*(?:#{1,4}\s*(?:short\s+)?(?:implementation\s+)?(?:plan|approach|steps)\b|(?:my\s+|short\s+|implementation\s+)?(?:plan|approach|steps)\s*:)/im`) OR contains at least 2 distinct numbered/bulleted steps (`/^\s*(?:\d+[.)]|[-*])\s+\S.{7,}/gm`).
    *   `readTranscriptTail(transcriptPath, maxBytes)`: uses `fs.openSync` / `fs.fstatSync` / `fs.readSync` to read at most the last `maxBytes` (256 KiB) of `transcriptPath`, slicing past the first partial newline when truncated.
    *   `hasStatedPlanInTranscript(transcriptPath, maxBytes)`: iterates lines in reverse from the tail, stopping at the first human `user` message (where `message.content` is a string or array containing any non-`tool_result` block). Checks assistant `tool_use` blocks against `PLAN_TOOL_NAMES` and assistant `text` blocks against `hasStatedPlanInText()`.
*   **Two-Phase `evaluatePlanThenExecute(payload = {}, options = {})`:**
    1. Canonicalize `(toolName, toolInput)` via `require('./harness-tool-names').canonicalizeToolCall(rawToolName, rawToolInput)`.
    2. Return `{ warn: false, deny: false, message: '', distinctFiles: [], commit: noop }` if disabled, not a `WRITE_EDIT_TOOLS` call, or `files.length === 0`.
    3. Compute `key = sessionKeyOf(payload, cwd)`. Read current ledger (`readPlanLedger(ledgerFile)`).
    4. If any file in `files` satisfies `isPlanArtifactPath(f)`: `warn = false`, `commit` sets `planArtifactWritten = true` (when `key` is non-empty).
    5. Otherwise compute `projectedFiles` by merging `existing.files` (if `key`) with `files` (deduplicated, capped at `maxFilesPerSession = 100`).
    6. If `projectedFiles.length >= minFiles`, check stated plan in order: `existing.planArtifactWritten || existing.planConfirmed`, `hasRepoPlanFile(cwd, options)`, `hasStatedPlanInTranscript(payload.transcript_path, cfg.transcriptMaxBytes)`, `hasStatedPlanInText(payload.assistant_text || payload.last_assistant_message || '')`.
    7. If no plan is stated and (`lastWarnedCount === 0` or `projectedFiles.length >= lastWarnedCount + cfg.rewarnStep`), build `message` with `[THUMBGATE:plan-then-execute]`, file count, up to 4 basenames, and prompt for a short 2–5 step plan; set `warn = true`.
    8. `commit()` is guarded by a `committed` once-flag and runs under `withFileLedgerLock(`${ledgerFile}.lock`, ..., { waitForWriter: true })`: re-reads ledger, prunes entries older than `ttlDays = 7` and caps at `maxSessions = 100` (oldest `updatedAt` evicted first), updates `files`, `planArtifactWritten`/`planConfirmed`, `lastWarnedCount`, and `updatedAt`, and writes atomically via `${ledgerFile}.${process.pid}.tmp` + `fs.renameSync`.
    9. When `options.dryRun !== true`, `evaluatePlanThenExecute()` runs `commit()` immediately before returning; when `options.dryRun === true`, caller controls when `commit()` executes. Entire function and `commit()` fail open (never throw).

### 2. Hook Integration (`scripts/hook-pre-tool-use.js`)

*   **Phase 1 (before `finalizeFinancialAuthorization`):** Immediately alongside `observedEval` (read-only), evaluate:
    ```js
    let planEval = null;
    try {
      planEval = require('./plan-gate').evaluatePlanThenExecute({
        tool_name: toolName,
        tool_input: effectiveInput,
        session_id: input.session_id || input.sessionId || '',
        conversation_id: input.conversation_id || input.conversationId || '',
        transcript_path: input.transcript_path || '',
        cwd: hookCwd,
      }, { dryRun: true });
    } catch (err) {
      failOpen(err);
    }
    ```
*   **Phase 2 (after `finalizeFinancialAuthorization` succeeds and `!pendingAsk`):** Commit `planEval.commit()` inside `try/catch { failOpen(err); }` and, when `planEval.warn && planEval.message`, push `planEval.message` onto `contextParts`. Exempt from `context-budget` so active multi-file warnings are not silently dropped by passive-lesson caps.

### 3. Documentation (`docs/guides/anti-babysitting-gates.md`)

Add a concise row in `docs/guides/anti-babysitting-gates.md` documenting `Plan before 3+ file edits`, `scripts/plan-gate.js`, `scripts/hook-pre-tool-use.js`, and `THUMBGATE_PLAN_THEN_EXECUTE=off` / `THUMBGATE_PLAN_MIN_FILES`.

## Alternatives Considered

### Alternative A: Add a standalone `PreToolUse` hook script and register it in `hooks/hooks.json`

*   **Pros:** Isolates plan-then-execute state from `hook-pre-tool-use.js`.
*   **Cons:** Spawns an extra Node.js process (~35–60ms cold-start) on every single tool call, increases the npm bundle file count beyond the 870 ratchet ceiling (`tests/public-bundle-ratchet.test.js`), and requires modifying `hooks/hooks.json` and `.claude/settings.json`.
*   **Reason for Rejection:** Rejected by author — extending `scripts/plan-gate.js` and invoking it inside `scripts/hook-pre-tool-use.js` achieves zero extra process spawn and zero bundle-count increase.

### Alternative B: Hard-block the 3rd file edit until `PLAN.md` is created

*   **Pros:** Forces a persistent file on disk before any 3-file change.
*   **Cons:** Directly contradicts TG-14 specification ("Warn when a task touches 3+ files with no plan stated and ask for one short plan") and ThumbGate Law 12 (new productivity gates ship warn/advice-only first). Creating `PLAN.md` files also pollutes git working trees on routine 3-file edits.
*   **Reason for Rejection:** Rejected by author — warn-only `additionalContext` combined with transcript/planning-tool detection gives zero-friction compliance.

### Alternative C: Track touched files via `git status` instead of a session ledger

*   **Pros:** Zero ledger file needed.
*   **Cons:** Fails outside git repos, falsely counts pre-existing dirty files from other sessions/worktrees, and adds `git` subprocess overhead on every `Edit`/`Write`.
*   **Reason for Rejection:** Rejected by author — a lock-guarded session ledger keyed by `(session_id, cwd)` is deterministic, repo-dirty-state immune, and takes `< 2ms`.

## Risks, Performance Limits & Mitigations

1.  **Parallel `Edit`/`Write` race conditions:** Two parallel tool calls in one turn could drop a file count on naive `readFile`/`writeFile`. *Mitigation:* Wrap `commit()` in `withFileLedgerLock` (`scripts/file-ledger-lock.js`, `waitForWriter: true`) plus atomic temp-file + `renameSync`.
2.  **Self-satisfying `<system-reminder>` echo:** If our warning text itself contains numbered steps or "Plan:", future transcript scans might mistake it for an assistant plan. *Mitigation:* Strip `<system-reminder>...</system-reminder>` tags before matching and word the warning without numbered lists or `Plan:` headings.
3.  **Large transcript latency:** Long sessions can accumulate multi-megabyte JSONL transcripts. *Mitigation:* Read only the tail `256 KiB` (`transcriptMaxBytes = 262144`) via `fs.readSync` from offset `max(0, size - maxBytes)` and stop scanning as soon as the latest human `user` message is reached.
4.  **Cross-session / unit-test contamination when `session_id` is omitted:** Tests or harnesses omitting `session_id` would collide under `'unknown'`. *Mitigation:* Skip persistent ledger reads/writes when `sessionKeyOf()` returns `''`; single-call `MultiEdit` spanning `>= minFiles` distinct paths still warns cleanly.
5.  **Ledger unbounded growth:** *Mitigation:* Prune sessions older than `ttlDays = 7` and cap total sessions at `maxSessions = 100` and `maxFilesPerSession = 100`.

## Accepted Trade-offs

*   **Tail-bounded (`256 KiB`) transcript scan:** If a human sends a prompt, the assistant states a plan, and then generates > 256 KiB of tool output before the 3rd file edit, the plan falls outside the tail window and a single warn-only reminder may re-fire. Accepted to keep `PreToolUse` latency under `5ms`; stating a 1-line plan or `TodoWrite` immediately silences further warnings.
*   **Sessionless calls do not accumulate across calls:** Calls missing `session_id`/`conversation_id` cannot reliably be grouped into one task without cross-session bleed; accepted as a deliberate safety boundary.
*   **Fail-open on ledger lock contention or I/O error:** Consistent with `hook-pre-tool-use.js` contract so a busy/read-only filesystem never blocks an engineer's edit.

## Detailed Implementation Plan

1.  **`scripts/plan-gate.js`:**
    *   Require `node:os`, `withFileLedgerLock` (`./file-ledger-lock`), and `canonicalizeToolCall` (`./harness-tool-names`).
    *   Implement `isPlanThenExecuteEnabled`, `resolveMinFiles`, `planThenExecuteLedgerPath`, `isPlanArtifactPath`, `extractEditedFiles`, `sessionKeyOf`, `hasRepoPlanFile`, `stripSystemReminders`, `hasStatedPlanInText`, `readTranscriptTail`, `hasStatedPlanInTranscript`, and `evaluatePlanThenExecute(payload, options)`.
    *   Preserve all existing exports (`validatePlan`, `formatReport`, `countTableRows`, `countContracts`, `countValidationScenarios`, `getStatus`, `evaluatePlanGate`, `extractAssumptions`) and export the new functions.
2.  **`scripts/hook-pre-tool-use.js`:**
    *   In `main()`, run `plan-gate.evaluatePlanThenExecute(..., { dryRun: true })` alongside `observedEval` before `finalizeFinancialAuthorization()` (fail-open).
    *   After `finalizeFinancialAuthorization()` passes and `!pendingAsk`, call `planEval.commit()` and append `planEval.message` to `contextParts` when `planEval.warn && planEval.message`.
3.  **`docs/guides/anti-babysitting-gates.md`:**
    *   Add the `Plan before 3+ file edits` row documenting `scripts/plan-gate.js`, `scripts/hook-pre-tool-use.js`, and env controls.
4.  **`tests/plan-gate.test.js`:**
    *   Add tests for: 1–2 file edits silent; 3rd file without plan emits warning; `TodoWrite`/`TaskCreate`/assistant `Plan:`/numbered steps suppress warning; `PLAN.md` or plan-artifact edit suppresses warning; `<system-reminder>` text does not self-satisfy; re-warn step (`+3` files); `THUMBGATE_PLAN_THEN_EXECUTE=off` and `THUMBGATE_PLAN_MIN_FILES=4`; session isolation and sessionless safety; `dryRun: true` + `commit()` and `hook-pre-tool-use.js` end-to-end `PreToolUse` integration (including `pendingAsk` skipping `commit()`).
5.  **`.changeset/tg-14-plan-then-execute.md`:**
    *   Add patch changeset summarizing the TG-14 plan-then-execute check.

## Files

*   `scripts/plan-gate.js`
*   `scripts/hook-pre-tool-use.js`
*   `docs/guides/anti-babysitting-gates.md`
*   `tests/plan-gate.test.js`
*   `.changeset/tg-14-plan-then-execute.md`
*   `docs/designs/2026-12-21-tg-14-plan-then-execute.md`
*   `docs/designs/reviews/2026-12-21-tg-14-plan-then-execute/concepts_brief.md`
*   `docs/designs/reviews/2026-12-21-tg-14-plan-then-execute/comprehension.md`
*   `docs/designs/reviews/2026-12-21-tg-14-plan-then-execute/adversarial.md`
*   `docs/designs/reviews/2026-12-21-tg-14-plan-then-execute/readiness.md`
