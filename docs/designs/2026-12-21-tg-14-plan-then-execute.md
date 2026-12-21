# TG-14: Plan-Then-Execute Check (Warn on 3+ File Task Without Stated Plan)

*   **Author:** Antigravity (`ea0f981a-628d-452e-bef8-ae7f61895bb9`)
*   **Status:** Proposed
*   **Date:** 2026-12-21
*   **Task Board:** TG-14 (concept borrowed from `obra/superpowers` v7.1.0, MIT license, adapted without copying text)

--------------------------------------------------------------------------------

## Overview

ThumbGate is a `PreToolUse` enforcement firewall for AI coding agents. Its existing planning module, `scripts/plan-gate.js`, provides static `PLAN.md` validation (`validatePlan()`) and an opt-in `THUMBGATE_PLAN_GATE=1` check (`evaluatePlanGate()`) inside the declarative policy engine (`scripts/gates-engine.js`) that warns whenever `PLAN.md` is missing—even on a single-file edit. Because warning on every 1–2 file edit is noisy, `THUMBGATE_PLAN_GATE` remains disabled by default.

TG-14 implements a low-friction "plan-then-execute" check (derived from the planning discipline in `obra/superpowers` v7.1.0, MIT): track distinct files modified in the current task and warn via `PreToolUse` `hookSpecificOutput.additionalContext` when a task reaches 3 or more distinct files with no stated plan, asking the agent for one short 2–5 step plan before continuing.

## Problem

Field reports show rework spikes when coding agents jump directly into multi-file edits without stating a short plan first:
1. Requiring a heavyweight `PLAN.md` file on every 1-file edit (`evaluatePlanGate()`) adds friction to routine fixes, so runtime plan enforcement stays off by default.
2. Meanwhile, `scripts/hook-pre-tool-use.js` (the Claude Code plugin `PreToolUse` hook invoked before every tool call) has no lightweight check that warns when a task crosses the 3-file boundary without a stated plan in the transcript, planning tool calls, or repo `PLAN.md`.
3. Parallel `Edit`/`Write` tool calls issued in the same turn can race on naive read-modify-write JSON files if evaluation and persistence are split across unlocked phases, and separate tasks within one long session can bleed together unless anchored to the latest human prompt.

## Goals

*   Track distinct modified file paths per `(session_id, cwd, turnAnchor)` task across `Edit`, `Write`, `MultiEdit`, and `NotebookEdit` (canonicalized via `canonicalizeToolCall()` in `scripts/harness-tool-names.js`, which maps harness-specific names such as `edit_file`, `write_file`, and `replace_in_file` to `Edit`/`Write` and normalizes `path`/`filePath`/`target_file` to `file_path`).
*   Warn (never hard-block) via `hookSpecificOutput.additionalContext` when a task reaches `minFiles` (default `3`, configurable via `THUMBGATE_PLAN_MIN_FILES >= 2`) with no stated plan, and re-warn only every `+3` additional unplanned files (`rewarnStep = 3`).
*   Detect stated plans from four low-friction signals:
    1. Non-empty, non-`COMPLETE` `PLAN.md` or `plan.md` in `cwd`.
    2. A plan/design artifact path edited in the current task (`PLAN.md`, `plan.md`, `prd.md`, `implementation-plan.md`, `docs/plans/*.md`, `docs/designs/*.md`, or `.thumbgate/plans/*`).
    3. A planning tool call (`TodoWrite`, `TaskCreate`, `update_plan`, `update_steps`, `EnterPlanMode`, `ExitPlanMode`) in `transcript_path` since the latest human prompt.
    4. An explicit plan heading/prefix (`Plan:`, `## Implementation Plan`, `Approach:`, `Steps:`) or an explicit planning-intent lead-in followed by 2+ structured step lines in assistant text since the latest human prompt (with `<system-reminder>` blocks and fenced code blocks stripped).
*   Run atomically inside `withJsonStore` (`scripts/file-ledger-lock.js`) after downstream blocking/approval gates pass, eliminating parallel tool-call races and preventing denied or ask-deferred calls from mutating the ledger.
*   Keep the npm bundle file count at or below the 870-file ceiling enforced by `tests/public-bundle-ratchet.test.js` (`scripts/plan-gate.js`, `scripts/hook-pre-tool-use.js`, and `scripts/file-ledger-lock.js` already ship in `package.json`).

## Non-Goals

*   Hard-blocking edits by default (TG-14 is strictly warn-only per the TG-14 Task Board spec and ThumbGate's warn-first convention for new productivity guards; opt out via `THUMBGATE_PLAN_THEN_EXECUTE=off|0|false|no`).
*   Replacing or altering `validatePlan()` or `evaluatePlanGate()` when `THUMBGATE_PLAN_GATE=1`.
*   Adding a new `PreToolUse` process entry to `hooks/hooks.json` or `.claude/settings.json` (running inside `scripts/hook-pre-tool-use.js` avoids an extra Node.js cold-start per tool call).
*   Gating MCP-only harnesses or tools that bypass `scripts/hook-pre-tool-use.js` entirely.

## Critical User Journeys (CUJs)

### CUJ 1: Small 1–2 file fix stays silent

*   **Given**: A session with no active `PLAN.md` and no stated plan in the transcript.
*   **When**: The agent edits `src/a.js` and `src/b.js` (`2` distinct files).
*   **Then**: `evaluatePlanThenExecute()` records both files under the current task entry and returns `{ warn: false, deny: false, message: '' }`. No warning is emitted.

### CUJ 2: 3rd distinct file with no plan triggers concise warning (including parallel edits)

*   **Given**: The same task has already touched `src/a.js` and `src/b.js` (sequentially or via parallel `Edit` calls in the same turn) with no stated plan.
*   **When**: `Edit` on `src/c.js` reaches `3` distinct files inside the locked `withJsonStore` transaction.
*   **Then**: `scripts/hook-pre-tool-use.js` appends the `[THUMBGATE:plan-then-execute]` reminder to `contextParts` and emits it via `allowWithContext()`, naming the file count (`3`), sample basenames, and asking for a short 2–5 step plan before continuing. The tool call is allowed (`permissionDecision` is not `'deny'`).

### CUJ 3: Agent states a short plan in text or uses a planning tool

*   **Given**: A task touching 3+ files where, since the latest human prompt, the assistant message includes `Plan:\n1. Update A\n2. Update B\n3. Test C` OR invokes `TodoWrite`/`update_steps`/`update_plan` (even across intermediate `tool_result` turns that carry `<system-reminder>` blocks).
*   **When**: The agent calls `Edit` on the 3rd file.
*   **Then**: `inspectTranscriptSinceHumanPrompt()` returns `{ stated: true, source }`, `evaluatePlanThenExecute()` marks `planConfirmed = true` for that task, returns `{ warn: false }`, and emits no warning.

### CUJ 4: Downstream blocking or approval gate halts the 3rd edit

*   **Given**: The 3rd edit targets a protected or approval-gated path so an earlier `PreToolUse` check calls `block()` (terminating with `permissionDecision: 'deny'`), sets `pendingAsk` (deferring to an interactive `ask` prompt rather than `allowWithContext()`), or `finalizeFinancialAuthorization()` (the fail-closed economic spend-control check in `scripts/hook-pre-tool-use.js`) denies the call.
*   **When**: `hook-pre-tool-use.js` exits early via `block()` or skips post-authorization side effects because `pendingAsk` is truthy.
*   **Then**: `evaluatePlanThenExecute()` is never invoked, so the blocked or unapproved file is never recorded in the session ledger.

### CUJ 5: New human prompt in the same session starts a fresh task

*   **Given**: Task 1 in session `s1` stated a plan (`planConfirmed: true`) and edited 4 files.
*   **When**: The human sends a new prompt in `s1` (advancing `turnAnchor` in `transcript_path`) and the agent edits 3 new files with no new stated plan.
*   **Then**: `evaluatePlanThenExecute()` detects the changed `turnAnchor`, resets `files`, `planArtifactWritten`, `planConfirmed`, and `lastWarnedCount`, and warns on the 3rd file of Task 2.

## Technical Plan

### 1. Plan-Then-Execute Evaluator (`scripts/plan-gate.js`)

Add the following constants and functions to `scripts/plan-gate.js` while leaving `validatePlan()`, `evaluatePlanGate()`, and the CLI `run()` entrypoint unchanged:

*   **Constants:**
    *   `WRITE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])`
    *   `PLAN_TOOL_NAMES = new Set(['TodoWrite', 'TaskCreate', 'update_plan', 'update_steps', 'EnterPlanMode', 'ExitPlanMode'])`
    *   `PLAN_THEN_EXECUTE_DEFAULTS = Object.freeze({ minFiles: 3, maxFilesPerSession: 100, maxSessions: 100, ttlDays: 7, transcriptMaxBytes: 262144, rewarnStep: 3 })`
*   **Config & Path Helpers:**
    *   `isPlanThenExecuteEnabled(env = process.env)`: returns `false` when `String(env.THUMBGATE_PLAN_THEN_EXECUTE || '').trim().toLowerCase()` is in `['off', '0', 'false', 'no']`; otherwise `true`.
    *   `resolveMinFiles(options = {}, env = process.env)`: reads `options.minFiles ?? env.THUMBGATE_PLAN_MIN_FILES`; parses integer `>= 2`, else defaults to `3`.
    *   `planThenExecuteLedgerPath(options = {}, env = options.env || process.env)`: returns `env.THUMBGATE_PLAN_LEDGER_FILE || path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'plan-then-execute.json')`.
    *   `isPlanArtifactPath(filePath, cwd = process.cwd())`: computes `rel = path.relative(path.resolve(cwd), path.resolve(cwd, filePath)).replaceAll('\\', '/')` (when inside `cwd`) and `base = path.basename(filePath)`. Returns `true` if `base` matches `/^(?:plan|prd|implementation[-_]?plan)\.md$/i` OR `rel` matches `/^(?:docs\/(?:plans|designs)|\.thumbgate\/plans)\/[^/]+\.md$/i`.
    *   `extractEditedFiles(toolName, toolInput = {}, cwd = process.cwd())`: when `WRITE_EDIT_TOOLS.has(toolName)`, collects non-empty trimmed string paths (skipping non-string or whitespace-only values so `path.resolve(cwd, '')` can never record `cwd`) from `toolInput.file_path`, `toolInput.notebook_path`, `toolInput.target_file`, `toolInput.filePath`, `toolInput.path`, and `toolInput.edits[].file_path|path`, resolving each via `path.resolve(cwd, p)` and deduplicating.
    *   `sessionKeyOf(payload = {}, cwd = process.cwd())`: reads `payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId`; returns `''` if empty or `'unknown'`, else `${sid}::${path.resolve(cwd)}`.
*   **Plan Detection Helpers:**
    *   `hasRepoPlanFile(cwd, options = {})`: if `options.checkRepoPlan === false`, returns `false`. Checks `PLAN.md` and `plan.md` in `cwd`; returns `true` only if at least one exists, has non-whitespace content, `getStatus(content) !== 'COMPLETE'`, and does not match inline `/^\s*\*{0,2}status\*{0,2}\s*:\s*complete\b/im`.
    *   `stripSystemReminders(text)` and `stripFencedCode(text)`: remove `/<system-reminder>[\s\S]*?<\/system-reminder>/gi` and `` /```[\s\S]*?```/g `` before plan matching so prior reminders and code examples never self-satisfy.
    *   `hasStatedPlanInText(text)`: applies `stripSystemReminders()` and `stripFencedCode()`, then returns `true` only if the text contains:
        1. An explicit plan heading/prefix followed by at least 8 non-whitespace body characters on the same line after `:` or on the next non-empty line (`/^\s*(?:#{1,4}\s*(?:short\s+|implementation\s+)?(?:plan|approach|steps)\b[^\n]*\n+\s*\S.{7,}|(?:my\s+|short\s+|implementation\s+)?(?:plan|approach|steps)\s*:\s*(?:\S.{7,}|[^\n]*\n+\s*\S.{7,}))/im`), OR
        2. An explicit planning-intent lead-in followed immediately by 2+ structured step lines (`/(?:^|\n)\s*(?:here(?:'s| is)\s+(?:the|a|my)\s+(?:short\s+)?plan|i(?:'ll| will)\s+(?:proceed|implement|update|make\s+these\s+changes)\s*(?:in\s+(?:this\s+order|steps)|as\s+follows)?|steps\s+to\s+fix)[^\n]*\n(?:\s*(?:\d+[.)]|[-*])\s+\S.{5,}\n?){2,}/im`).
        Arbitrary bulleted lists (e.g., search hits or compiler errors) and bare headings with no body text return `false`.
    *   `readTranscriptTail(transcriptPath, maxBytes)`: uses `fs.openSync` / `fs.fstatSync` / `fs.readSync` to read up to the last `maxBytes` (256 KiB) of `transcriptPath` starting at `tailStartOffset = Math.max(0, size - maxBytes)`. When truncated (`size > maxBytes`), slices past the first `\n` (advancing `tailStartOffset` accordingly) so no partial leading line is parsed. Returns `{ text: '', startOffset: 0 }` on missing/unreadable files.
    *   **Expected Transcript JSONL Schema & Human Prompt Boundary:** Each JSONL line is parsed with `JSON.parse` (malformed lines skipped). Claude Code / agent transcripts emit `{ type: 'user' | 'assistant', uuid?: string, timestamp?: string, isMeta?: boolean, message?: { role?: string, content: string | Array<Block> } }`. A `user` entry is treated as a **human prompt boundary** only when `entry.isMeta !== true` and either:
        - `typeof content === 'string'` with `stripSystemReminders(content).trim().length > 0`, or
        - `Array.isArray(content)` containing at least one block `b` where `b && b.type !== 'tool_result'` and (`b.type !== 'text'` || `stripSystemReminders(b.text || '').trim().length > 0`).
        This ensures `tool_result` turns carrying injected `<system-reminder>` text blocks do not terminate the scan prematurely.
    *   `inspectTranscriptSinceHumanPrompt(transcriptPath, maxBytes)`: scans lines in reverse from the tail until the first human prompt boundary, collecting assistant `tool_use` blocks matching `PLAN_TOOL_NAMES` and assistant `text` blocks matching `hasStatedPlanInText()`. Extracts `promptText` from the human prompt (`stripSystemReminders(content).trim()` for strings, or joined non-`tool_result` `text` blocks after `stripSystemReminders()`, falling back to `'[non-text-prompt]'` for image-only prompts) and computes `turnAnchor` as the 16-char SHA-256 hex digest of `${entry.uuid || entry.timestamp || absLineOffset}::${promptText}` (where `absLineOffset` is the line's byte offset from file start, invariant as lines are appended; empty `''` if no human prompt was found in the tail). Returns `{ stated: boolean, source: 'planning-tool' | 'assistant-plan' | null, turnAnchor: string }`.
*   **Ledger JSON Schema (`~/.thumbgate/plan-then-execute.json`):**
    ```json
    {
      "version": 1,
      "sessions": {
        "<sessionId>::<resolvedCwd>": {
          "files": ["/abs/path/a.js"],
          "turnAnchor": "a1b2c3d4e5f67890",
          "planArtifactWritten": false,
          "planConfirmed": false,
          "lastWarnedCount": 0,
          "updatedAt": "2026-12-21T12:00:00.000Z"
        }
      }
    }
    ```
    *   `lastWarnedCount` is initialized to `0` and updated to `projectedFiles.length` **only** when `warn === true` (unchanged on silent file additions or when a plan is already stated).
*   **Atomic Locked Evaluation `evaluatePlanThenExecute(payload = {}, options = {})`:**
    1. Canonicalize `(toolName, toolInput)` via `canonicalizeToolCall(rawToolName, rawToolInput)` from `scripts/harness-tool-names.js`.
    2. Return `{ warn: false, deny: false, message: '', distinctFiles: [], commit: noop }` immediately if disabled, `!WRITE_EDIT_TOOLS.has(toolName)`, or `files.length === 0`.
    3. Compute `cwd = path.resolve(payload.cwd || options.cwd || process.cwd())`, `key = sessionKeyOf(payload, cwd)`, `minFiles = resolveMinFiles(options, env)`, and `now = options.now || Date.now()`.
    4. Inspect transcript once (`inspectTranscriptSinceHumanPrompt(payload.transcript_path, cfg.transcriptMaxBytes)`) and inline text (`hasStatedPlanInText(payload.assistant_text || payload.last_assistant_message || '')`).
    5. Define `evaluateAgainstStore(store)` (pure transition logic over `store.sessions[key]`):
       - Prune entries where `now - Date.parse(entry.updatedAt) > ttlDays * 86400000` and cap `Object.keys(store.sessions)` at `maxSessions = 100` (oldest `updatedAt` evicted first).
       - If `key` is non-empty and `transcript.turnAnchor` is non-empty and `existing.turnAnchor && existing.turnAnchor !== transcript.turnAnchor`, reset `existing` (`files: []`, `planArtifactWritten: false`, `planConfirmed: false`, `lastWarnedCount: 0`). Always update `entry.turnAnchor = transcript.turnAnchor || existing.turnAnchor || ''`.
       - If any edited file satisfies `isPlanArtifactPath(f, cwd)`, set `planArtifactWritten = true`, `warn = false`, `dirty = Boolean(key)`.
       - Otherwise merge `existing.files` + `files` (unique, capped at `maxFilesPerSession = 100`) into `projectedFiles`.
       - Check stated plan: `existing.planArtifactWritten || existing.planConfirmed || hasRepoPlanFile(cwd, options) || transcript.stated || inlineStated`. If stated, set `planConfirmed = true`, `warn = false`.
       - Else if `projectedFiles.length >= minFiles`:
         - If `lastWarnedCount === 0 || projectedFiles.length >= lastWarnedCount + cfg.rewarnStep`: set `warn = true`, `lastWarnedCount = projectedFiles.length`, and format `message` with `<system-reminder>` + `[THUMBGATE:plan-then-execute]` + file count + up to 4 basenames + prompt for a short 2–5 step plan (using prose without numbered lists or `Plan:` prefixes).
       - Update `entry.updatedAt = new Date(now).toISOString()`.
    6. **Execution modes:**
       - When `options.dryRun === true` (testing/inspection mode): read ledger without locking, run `evaluateAgainstStore(copy)` in memory, and return `{ warn, deny: false, message, distinctFiles, commit }`, where `commit()` runs the full locked `withJsonStore(ledgerFile, ...)` update once.
       - Default (`options.dryRun !== true`, used by `hook-pre-tool-use.js`): when `key` is non-empty, run `withJsonStore(ledgerFile, (write) => { ... })` from `scripts/file-ledger-lock.js`. Because `withJsonStore` passes only the `write(data)` callback, the callback reads and parses `ledgerFile` itself (treating `ENOENT` or corrupt JSON as `{ version: 1, sessions: {} }`), runs `evaluateAgainstStore(store)`, and invokes `write(store)` when dirty — all under `${ledgerFile}.lock` with atomic `mode: 0o600` `flag: 'wx'` temp write + `renameSync` + `finally` cleanup (`waitForWriter: true`). When `key` is empty (sessionless call), evaluate in memory without touching disk (so only a single `MultiEdit` spanning `>= minFiles` paths warns).
    7. Fail open: wrap evaluation and `withJsonStore` in `try/catch`; on any error, return `{ warn: false, deny: false, message: '', distinctFiles: [], commit: noop }`.

### 2. Hook Integration (`scripts/hook-pre-tool-use.js`)

Relevant existing helpers in `scripts/hook-pre-tool-use.js`:
*   `effectiveInput`: tool input normalized by `canonicalizeToolCall()`.
*   `failOpen(err)`: non-terminating catch handler (logs to `stderr` only when `THUMBGATE_HOOKS_DEBUG` is set) so optional checks never crash or block a tool call.
*   `block(reason)` vs `pendingAsk`: `block()` emits `permissionDecision: 'deny'` and exits `0`; `pendingAsk` defers an interactive `ask` prompt until downstream checks finish and returns `askOutput()` instead of `allowWithContext()`.
*   `finalizeFinancialAuthorization(...)`: fail-closed economic spend-control reservation check in `scripts/gates-engine.js`.
*   `observedEval`: `scripts/observed-failure-learner.js` check that appends Bash failure reminders to `contextParts`.
*   `contextParts` & `context-budget`: `contextParts` holds all `PreToolUse` reminder strings emitted via `allowWithContext(contextParts.join('\n\n'))`. Only passive `lessons` pass through `scripts/context-budget.js` (`budgetText()`); active per-call warnings (`observedEval.message`, `autogate`, and now `planEval.message`) are pushed directly onto `contextParts` so passive-lesson budgets never suppress them.

**Exact wiring in `main()`:**
After `finalizeFinancialAuthorization(...)` succeeds (no `deny`) and strictly inside `if (!pendingAsk && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName))` (right alongside `maybeRegisterPrCommitGate` and `observedEval.commit()`):
```js
if (!pendingAsk && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName)) {
  try {
    const planEval = require('./plan-gate').evaluatePlanThenExecute({
      tool_name: toolName,
      tool_input: effectiveInput,
      session_id: input.session_id || input.sessionId || '',
      conversation_id: input.conversation_id || input.conversationId || '',
      transcript_path: input.transcript_path || '',
      assistant_text: input.assistant_text || '',
      last_assistant_message: input.last_assistant_message || '',
      cwd: hookCwd,
    });
    if (planEval && planEval.warn && planEval.message) {
      contextParts.push(planEval.message);
    }
  } catch (err) {
    failOpen(err);
  }
}
```
Guarding on `['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName)` avoids loading `plan-gate.js` and `file-ledger-lock.js` on `Bash` and MCP calls, and running `evaluatePlanThenExecute()` once post-authorization inside `withJsonStore` eliminates any Phase 1/Phase 2 TOCTOU race across parallel `Edit`/`Write` calls while ensuring blocked or `pendingAsk`-deferred calls never touch the ledger.

### 3. Documentation (`docs/guides/anti-babysitting-gates.md`)

In `docs/guides/anti-babysitting-gates.md` (ThumbGate's guide to hook-enforced agent discipline rules that prevent rework and manual babysitting), add a row for `Plan before 3+ file edits` pointing to `scripts/plan-gate.js` and `scripts/hook-pre-tool-use.js`, documenting warn-only `additionalContext` behavior, the four stated-plan signals, and `THUMBGATE_PLAN_THEN_EXECUTE=off` / `THUMBGATE_PLAN_MIN_FILES`.

## Alternatives Considered

### Alternative A: Add a standalone `PreToolUse` hook script and register it in `hooks/hooks.json`

*   **Pros:** Isolates plan-then-execute state from `hook-pre-tool-use.js`.
*   **Cons:** Spawns an extra Node.js process (~35–60ms cold-start) on every tool call, raises the npm bundle count past the 870 ceiling (`tests/public-bundle-ratchet.test.js`), and requires modifying `hooks/hooks.json` and `.claude/settings.json`.
*   **Reason for Rejection:** Rejected by author — extending `scripts/plan-gate.js` and invoking it inside `scripts/hook-pre-tool-use.js` adds zero extra process spawns and zero new shipped files.

### Alternative B: Hard-block the 3rd file edit until `PLAN.md` is created

*   **Pros:** Forces a persistent file on disk before any 3-file change.
*   **Cons:** Contradicts the TG-14 requirement ("Warn when a task touches 3+ files with no plan stated and ask for one short plan") and ThumbGate's warn-first posture for new productivity guards, while cluttering working trees with temporary `PLAN.md` files.
*   **Reason for Rejection:** Rejected by author — warn-only `additionalContext` plus transcript/planning-tool detection delivers low-friction compliance.

### Alternative C: Two-phase `dryRun: true` pre-financial check + post-financial `commit()`

*   **Pros:** Mirrors `observed-failure-learner.js` structure.
*   **Cons:** `observed-failure-learner.js` needs Phase 1 only because it supports `deny: true` before financial authorization. TG-14 is strictly warn-only, so splitting read-evaluate from locked write creates a TOCTOU race under parallel `Edit`/`Write` calls and reads the ledger and transcript twice.
*   **Reason for Rejection:** Rejected after Design Critic review — single-phase atomic execution via `withJsonStore` after `finalizeFinancialAuthorization()` and `!pendingAsk` is simpler and race-free.

### Alternative D: Track touched files via `git status` instead of a session ledger

*   **Pros:** Zero ledger file needed.
*   **Cons:** Fails outside git repos, falsely counts pre-existing dirty files from other sessions/worktrees, and spawns `git` subprocesses on every edit.
*   **Reason for Rejection:** Rejected by author — a lock-guarded session ledger keyed by `(session_id, cwd)` with `turnAnchor` reset is deterministic and repo-dirty-state immune.

## Risks, Performance Limits & Mitigations

1.  **Parallel `Edit`/`Write` race conditions:** Two parallel tool calls in one turn could drop a file count on naive read/write. *Mitigation:* Execute read, state transition, and atomic write (`mode: 0o600`, `flag: 'wx'`, `Crypto.randomUUID()` temp file, `finally` cleanup) inside `withJsonStore` (`scripts/file-ledger-lock.js`, `waitForWriter: true`).
2.  **False positives from `tool_result` `<system-reminder>` blocks or bulleted error output:** *Mitigation:* `inspectTranscriptSinceHumanPrompt()` ignores `isMeta` and `tool_result` entries whose non-tool-result text is empty after `stripSystemReminders()`, and `hasStatedPlanInText()` strips `<system-reminder>` and fenced code blocks and requires an explicit plan heading/intent cue before multi-step lists.
3.  **Stale `PLAN.md` or stale cross-task state in one session:** *Mitigation:* `hasRepoPlanFile()` ignores empty or `Status: COMPLETE` `PLAN.md` files; `turnAnchor` resets `files`, `planConfirmed`, `planArtifactWritten`, and `lastWarnedCount` when a new human prompt starts in the same session.
4.  **Uncontended latency & lock contention:** On the uncontended fast path (measured in a unit benchmark), non-edit calls return in `< 0.1ms` (after `read-only-fast-path` or `WRITE_EDIT_TOOLS` check); edit calls incur one tail read (`<= 256 KiB`) and one `withJsonStore` cycle (target `< 5ms` uncontended; under concurrent parallel writers, `file-ledger-lock.js` bounds backoff retries to ~150ms and fails open if still busy).
5.  **Cross-session / unit-test contamination when `session_id` is omitted & unbounded ledger growth:** *Mitigation:* Sessionless calls (`sessionKeyOf() === ''`) never touch disk; ledger prunes entries older than `ttlDays = 7` and caps at `maxSessions = 100` / `maxFilesPerSession = 100`.

## Accepted Trade-offs

*   **Tail-bounded (`256 KiB`) transcript scan & single-line `> 256 KiB` edge case:** Reading at most the last 256 KiB bounds `PreToolUse` latency. If a single JSONL line (e.g., a massive `tool_result`) exceeds 256 KiB, slicing past the first `\n` yields no earlier lines and `inspectTranscriptSinceHumanPrompt()` degrades gracefully to `{ stated: false, turnAnchor: '' }`. Once `planConfirmed` is recorded on a task, subsequent edits stay silent regardless of transcript growth.
*   **Sessionless calls do not accumulate across calls:** Calls omitting `session_id`/`conversation_id` cannot be grouped without cross-session bleed; single-call `MultiEdit` spanning `>= minFiles` paths still warns.
*   **Fail-open on lock contention or I/O error:** Consistent with `hook-pre-tool-use.js` contract so a busy or read-only filesystem never blocks an engineer's edit.

## Detailed Implementation Plan

1.  **`scripts/plan-gate.js`:**
    *   Require `node:os`, `node:crypto`, `withJsonStore` (`./file-ledger-lock`), and `canonicalizeToolCall` (`./harness-tool-names`).
    *   Implement `isPlanThenExecuteEnabled`, `resolveMinFiles`, `planThenExecuteLedgerPath`, `isPlanArtifactPath`, `extractEditedFiles`, `sessionKeyOf`, `hasRepoPlanFile`, `stripSystemReminders`, `stripFencedCode`, `hasStatedPlanInText`, `readTranscriptTail`, `inspectTranscriptSinceHumanPrompt`, and `evaluatePlanThenExecute(payload, options)` using `withJsonStore` for atomic locked updates and `turnAnchor` reset across human prompts.
    *   Preserve all existing exports (`validatePlan`, `formatReport`, `countTableRows`, `countContracts`, `countValidationScenarios`, `getStatus`, `evaluatePlanGate`, `extractAssumptions`) and export the new functions.
2.  **`scripts/hook-pre-tool-use.js`:**
    *   Update header comment to list the TG-14 plan-then-execute check.
    *   Inside `main()`, after `finalizeFinancialAuthorization(...)` succeeds and inside `if (!pendingAsk && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName))` (alongside `maybeRegisterPrCommitGate`), call `require('./plan-gate').evaluatePlanThenExecute(...)` (forwarding `session_id`, `conversation_id`, `transcript_path`, `assistant_text`, `last_assistant_message`, and `cwd`) inside `try/catch { failOpen(err); }`, pushing `planEval.message` onto `contextParts` when `planEval.warn && planEval.message`.
3.  **`docs/guides/anti-babysitting-gates.md`:**
    *   Add the `Plan before 3+ file edits` table row documenting `scripts/plan-gate.js`, `scripts/hook-pre-tool-use.js`, warn-only behavior, and env controls.
4.  **`tests/plan-gate.test.js`:**
    *   Add unit + integration tests covering: 1–2 file edits silent; 3rd file without plan warns; `TodoWrite`/`TaskCreate`/assistant `Plan:`/intent+steps suppress warning; `tool_result` `<system-reminder>` blocks do not break transcript scan; fenced code bullets do not false-satisfy; `Status: COMPLETE` `PLAN.md` is ignored while active `PLAN.md` or plan-artifact edit suppresses warning; `turnAnchor` resets task state on new human prompt; re-warn step (`+3` files); `THUMBGATE_PLAN_THEN_EXECUTE=off` and `THUMBGATE_PLAN_MIN_FILES=4`; sessionless safety; `withJsonStore` lock/0600 permissions; and end-to-end `hook-pre-tool-use.js` `PreToolUse` integration (including `pendingAsk` skipping ledger write).
5.  **`.changeset/tg-14-plan-then-execute.md`:**
    *   Add a patch changeset summarizing the TG-14 plan-then-execute check.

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

<!-- design-review
verdict: GO
doc_sha256: beb53ba5658162bb5187f5529f51790fe033a0fbcbe2282ff6e220f42f5cf0bf
author_run: ea0f981a-628d-452e-bef8-ae7f61895bb9
stamped_at: 2026-12-21T12:09:08Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-21-tg-14-plan-then-execute/comprehension.md
report_sha256 comprehension: c0ab288de7595820c4b66ca871f4ae8770f7958303ef34d54bf92330277e221b
review adversarial: docs/designs/reviews/2026-12-21-tg-14-plan-then-execute/adversarial.md
report_sha256 adversarial: 303081646c082eb65e421ae2ab22c2606499cbf3db00448c6bfcce5d83a21bcc
review readiness: docs/designs/reviews/2026-12-21-tg-14-plan-then-execute/readiness.md
report_sha256 readiness: 1adc2665ed0627358b1351d3a1b91b87328c903f116cb1d9a42a1e479971b4fc
-->
