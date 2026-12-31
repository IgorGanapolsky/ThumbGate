# TG-14: Plan-Then-Execute Check (Warn on 3+ File Task Without Stated Plan)

* **Author:** Antigravity (`03617440-b7c7-4e81-b693-951dd5be8743`)
* **Status:** Proposed
* **Date:** 2026-12-31
* **Task Board:** TG-14 (concept borrowed from `obra/superpowers` v7.1.0, MIT license, adapted without copying text; replaces closed PR #6755 rebased cleanly on `main`)

--------------------------------------------------------------------------------

## Overview

ThumbGate is a `PreToolUse` enforcement firewall for AI coding agents (a lifecycle hook invoked before a coding agent executes a tool call, returning JSON on stdout with optional `hookSpecificOutput.additionalContext` reminders or `deny`/`ask` decisions). Currently:
- `scripts/plan-gate.js` provides static `PLAN.md` validation (`validatePlan()`) and an opt-in (`THUMBGATE_PLAN_GATE=1`, disabled by default) `evaluatePlanGate()` check that warns whenever `PLAN.md` is missing, even on a 1-file edit. `scripts/gates-engine.js` calls `evaluatePlanGate()` during declarative policy evaluation.
- `scripts/hook-pre-tool-use.js` is the plugin `PreToolUse` hook entrypoint (separate from `scripts/gates-engine.js` when running standalone/settings hooks). It reads stdin JSON, normalizes tool names/arguments via `canonicalizeToolCall()` (`scripts/harness-tool-names.js`), runs hard-floor security and financial checks, runs advisory/contact checks, and emits `contextParts` wrapped in `hookSpecificOutput.additionalContext`.

TG-14 adds a low-friction "plan-then-execute" check (`evaluatePlanThenExecute()`) in `scripts/plan-gate.js` and wires it into `scripts/hook-pre-tool-use.js`: it tracks distinct files modified in the current task and emits a non-blocking `<system-reminder>` warning (`[THUMBGATE:plan-then-execute]`) when a task reaches 3 or more distinct files with no stated plan, asking for a short 2–5 step plan before continuing.

## Problem

Field reports show rework spikes when coding agents jump directly into multi-file edits without stating a short plan first:
1. Requiring a heavyweight `PLAN.md` file on every 1-file edit (`evaluatePlanGate()`) adds friction to routine fixes, so runtime plan gating stays off by default.
2. `scripts/hook-pre-tool-use.js` has no lightweight check that warns when a task crosses the 3-file boundary without a stated plan in `PLAN.md`, edited plan artifacts, planning tool calls, or assistant text.
3. Parallel `Edit`/`Write` tool calls issued in the same turn can race on naive read-modify-write JSON files if evaluation and persistence are split across unlocked phases, and separate tasks within one long session can bleed together unless anchored to the latest human prompt without wiping state when long `tool_result` outputs push the prompt outside the transcript tail window.

## Goals

* Track distinct modified file paths per `(session_id, cwd, turnAnchor)` task across `Edit`, `Write`, `MultiEdit`, and `NotebookEdit`, including harness-canonicalized equivalents (`edit_file`, `write_file`, `replace_in_file`, `apply_patch`, etc.) normalized via `canonicalizeToolCall()` in `scripts/harness-tool-names.js`.
* Warn (never hard-block) via `hookSpecificOutput.additionalContext` (`[THUMBGATE:plan-then-execute]`) when a task reaches `minFiles` (default `3`, configurable via `THUMBGATE_PLAN_MIN_FILES >= 2`) with no stated plan, and re-warn only every `+3` additional unplanned files (`rewarnStep = 3`).
* Detect stated plans from four low-friction signals:
  1. Non-empty, active (`Status` not `COMPLETE`/`DONE`/`CLOSED`) `PLAN.md` or `plan.md` in `cwd`.
  2. A plan or design artifact path edited in the current task (`PLAN.md`, `plan.md`, `prd.md`, `implementation-plan.md`, `implementation_plan.md`, `docs/plans/*.md`, `docs/designs/*.md`, or `.thumbgate/plans/*.md`).
  3. A planning tool call (`TodoWrite`, `TaskCreate`, `update_plan`, `update_steps`, `EnterPlanMode`, `ExitPlanMode`) in `transcript_path` since the latest human prompt.
  4. An explicit line-anchored plan heading/prefix (`Plan:`, `## Implementation Plan`, `Approach:`, `Steps:`, excluding negations like `No plan:`) or an explicit planning-intent lead-in followed by 2+ structured step lines in assistant text since the latest human prompt (with matched `<system-reminder>...</system-reminder>` blocks and fenced code blocks stripped via linear `indexOf` scanning).
* Execute read, transition, and write atomically inside `withJsonStore` (`scripts/file-ledger-lock.js`) after all downstream blocking and approval checks (`hardFloor`, `settingsOnlyFloor`, `finalizeFinancialAuthorization`, `standaloneContact` `alwaysBlock`, and `!pendingAsk`) pass, preventing parallel tool-call races and preventing denied or ask-deferred calls from mutating the ledger.
* Keep package budget balanced via a single receipt file under `tests/package-budget/receipts/` (checked by `tests/package-boundary.test.js` and `tests/public-bundle-ratchet.test.js`).

## Non-Goals

* Hard-blocking edits by default (TG-14 is strictly warn-only; opt out via `THUMBGATE_PLAN_THEN_EXECUTE=off|0|false|no`).
* Replacing or altering `validatePlan()` or `evaluatePlanGate()` when `THUMBGATE_PLAN_GATE=1` in `scripts/gates-engine.js`.
* Adding a new `PreToolUse` process entry to `hooks/hooks.json` or `.claude/settings.json` (running inside `scripts/hook-pre-tool-use.js` avoids an extra Node.js cold-start per tool call).
* Gating MCP-only tools, shell `apply_patch <<` heredocs that enter as `Bash` (`scanShellApplyPatch` in `scripts/harness-tool-names.js`), or non-mapped lowercase variants outside `scripts/harness-tool-names.js`.

## Critical User Journeys (CUJs)

### CUJ 1: Small 1–2 file fix stays silent

* **Given**: A session with no active `PLAN.md` and no stated plan in the transcript.
* **When**: The agent edits 1 or 2 distinct files (`Edit` on `a.js`, `Write` on `b.js`).
* **Then**: `evaluatePlanThenExecute()` records both files under `(session_id, cwd, turnAnchor)` and returns `{ warn: false, deny: false, message: '', distinctFiles }`.

### CUJ 2: Unplanned 3rd distinct file triggers a single warning, re-warns every +3 files

* **Given**: A session with 2 previously edited files (`a.js`, `b.js`) and no stated plan.
* **When**: The agent edits a 3rd distinct file `c.js` (or sends a single `MultiEdit` or `apply_patch` touching 3+ files).
* **Then**: `evaluatePlanThenExecute()` sets `warn: true`, updates `lastWarnedCount = 3` (or current count), and returns `<system-reminder>` text for `scripts/hook-pre-tool-use.js` to push into `contextParts` -> `hookSpecificOutput.additionalContext` while still allowing the edit. Editing `a.js` again or adding a 4th/5th file stays silent until the 6th distinct unplanned file.

### CUJ 3: Stated plan via planning tool, transcript text, `PLAN.md`, or edited design doc suppresses warnings

* **Given**: A session editing 3+ files where the agent either called `TodoWrite`/`TaskCreate`/`update_plan`/`update_steps`/`EnterPlanMode`/`ExitPlanMode`, wrote an explicit plan heading/lead-in in assistant text since the latest human prompt, has an active `PLAN.md`, or edits a plan/design doc in `docs/plans/` or `docs/designs/`.
* **When**: The 3rd+ file is edited.
* **Then**: `planConfirmed` (or `planArtifactWritten`) is latched to `true` for the current `turnAnchor` and `warn: false` is returned.

### CUJ 4: New human prompt resets task counter; long tails preserve existing state

* **Given**: A session where the prior human prompt's task already touched 3+ files or confirmed a plan.
* **When**: A new human prompt appears in `transcript_path` (producing a new non-empty `turnAnchor` that differs from `prior.turnAnchor`), followed by 1 edit.
* **Then**: `evaluatePlanThenExecute()` resets `files`, `planArtifactWritten`, `planConfirmed`, and `lastWarnedCount`, starting the new task at count `1` (`warn: false`). Conversely, if a massive `tool_result` pushes the human prompt out of the 256 KiB tail (`transcript.turnAnchor === ''`), `prior.turnAnchor` and `prior.planConfirmed` / `prior.files` are preserved rather than wiped mid-task.

## Technical Plan (Architecture)

```text
PreToolUse (stdin)
  -> scripts/hook-pre-tool-use.js
     1. canonicalizeToolCall(rawName, resolvedInput, { cwd: input.cwd || process.cwd() })
        -> toolName: Edit | Write | MultiEdit | NotebookEdit; effectiveInput: normalized args + file_paths
     2. runHardFloor -> settingsOnlyFloor -> finalizeFinancialAuthorization -> observedEval -> standaloneContact
     3. if (!pendingAsk && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName)):
          require('./plan-gate').evaluatePlanThenExecute(...)
            |-- disabled or non-edit or 0 files -> return { warn: false, deny: false, message: '', distinctFiles: [] }
            |-- inspectTranscriptSinceHumanPrompt(transcript_path, 256 KiB tail)
            |-- hasStatedPlanInText(assistant_text || last_assistant_message)
            +-- withJsonStore(ledgerFile) [lock + atomic 0o600 write] (or in-memory if dryRun or key === '')
                  |-- prune sessions > 7d, cap 100 sessions
                  |-- reset ONLY when prior.turnAnchor && transcript.turnAnchor && prior.turnAnchor !== transcript.turnAnchor
                  |-- latch planArtifactWritten if any edited file is a plan artifact; merge non-plan files up to 100
                  |-- stated = planArtifactWritten || planConfirmed || hasRepoPlanFile || transcript.stated || inlineStated
                  +-- if stated -> planConfirmed = true; warn = false
                      else if projectedFiles.length >= minFiles && (lastWarnedCount === 0 || projectedFiles.length >= lastWarnedCount + 3)
                        -> warn = true, lastWarnedCount = projectedFiles.length, message = formatPlanWarningMessage(projectedFiles)
     4. contextParts.push(planEval.message) -> allowWithContext() -> hookSpecificOutput.additionalContext
```

### Existing Hook Stages & Symbols Referenced

* `canonicalizeToolCall(toolName, toolInput, { cwd })` (`scripts/harness-tool-names.js`): maps harness-specific names (`edit_file`, `write_file`, `apply_patch`, etc.) to `Edit`/`Write` and normalizes `path`/`filePath`/`target_file` to `file_path` (and `apply_patch` multi-file headers to `file_paths`, resolved against `cwd`). `evaluatePlanThenExecute()` also calls `canonicalizeToolCall()` directly so unit/library callers passing raw tool names work identically.
* `effectiveInput` & `hookCwd` (`scripts/hook-pre-tool-use.js`): `effectiveInput` is the canonicalized `toolInput` produced by `canonicalizeToolCall()`; `hookCwd` is `input.cwd || process.cwd()`.
* `runHardFloor`, `settingsOnlyFloor`, `finalizeFinancialAuthorization`, `observedEval` (`scripts/observed-failure-learner.js`), `standaloneContact` (`scripts/contact-guard.js`), `pendingAsk`, and `failOpen(err)`: sequential `PreToolUse` gates in `scripts/hook-pre-tool-use.js`. `pendingAsk` holds a user-confirmation prompt reason (emitting `permissionDecision: 'ask'`) when a check requires interactive approval; `standaloneContact` can return `alwaysBlock` (`decision: 'block'`). Running `evaluatePlanThenExecute()` **after** `standaloneContact` and only when `!pendingAsk` guarantees denied or ask-deferred tool calls never mutate the file ledger. Note: if a tool call is deferred with `pendingAsk` and the user approves it in the host UI, `PreToolUse` does not re-fire post-approval, so that deferred call is intentionally not counted.
* `getStatus(content)` (`scripts/plan-gate.js`): existing helper returning the token on the line after `## Status`.
* `withJsonStore(file, edit)` (`scripts/file-ledger-lock.js`): acquires `${file}.lock` (`mkdir` lock with `waitForWriter: true`, 5 attempts / up to ~150ms backoff) and passes `write(data)` which writes `0o600` temp JSON (`flag: 'wx'`) and `renameSync`s it into place.

### Key Helpers & Contracts (`scripts/plan-gate.js`)

* **Constants:**
  * `WRITE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])`
  * `PLAN_TOOL_NAMES = new Set(['TodoWrite', 'TaskCreate', 'update_plan', 'update_steps', 'EnterPlanMode', 'ExitPlanMode'])`
  * `PLAN_THEN_EXECUTE_DEFAULTS = Object.freeze({ minFiles: 3, maxFilesPerSession: 100, maxSessions: 100, ttlDays: 7, transcriptMaxBytes: 262144, rewarnStep: 3 })`
  * `NOOP = () => {}`
* **Configuration & Path Helpers:**
  * `isPlanThenExecuteEnabled(env)`: returns `false` only when `THUMBGATE_PLAN_THEN_EXECUTE` trimmed lowercase is in `['off', '0', 'false', 'no']`.
  * `resolveMinFiles(options, env)`: reads `options.minFiles ?? env.THUMBGATE_PLAN_MIN_FILES`; returns integer if `Number.isInteger(n) && n >= 2`, else `3`.
  * `planThenExecuteLedgerPath(options, env)`: returns `env.THUMBGATE_PLAN_LEDGER_FILE` if set, else `path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'plan-then-execute.json')`.
  * `isPlanArtifactPath(filePath, cwd)`: normalizes Windows `\` separators to `/`; returns `true` if basename matches `/^(?:plan|prd|implementation[-_]?plan)\.md$/i` or relative/input path matches `/(?:^|\/)(?:docs\/(?:plans|designs)|\.thumbgate\/plans)\/[^/]+\.md$/i`.
  * `extractEditedFiles(toolName, toolInput, cwd)`: collects unique `path.resolve(cwd, raw)` paths from single-path keys (`file_path`, `notebook_path`, `target_file`, `filePath`, `path`), array `toolInput.file_paths` (emitted by `canonicalizeToolCall('apply_patch', ...)`), and `toolInput.edits[*].{file_path,path,target_file,filePath}`.
  * `sessionKeyOf(payload, cwd)`: inspects `[payload.session_id, payload.sessionId, payload.conversation_id, payload.conversationId]` in order, skipping empty values and `'unknown'`; if none is valid returns `''`. Also inspects `payload.agent_id || payload.agentId || ''` (trimmed, ignoring `'unknown'`); returns `${sid}::${agentId}::${path.resolve(cwd)}` when `agentId` is non-empty, else `${sid}::${path.resolve(cwd)}`.
* **Linear Stripping & Plan Detection Helpers:**
  * `stripSystemReminders(text)`: linear case-insensitive `indexOf` loop removing matched `<system-reminder>...</system-reminder>` pairs. If an opening `<system-reminder>` has no closing `</system-reminder>`, leaves the remainder intact so an unclosed literal mention never wipes a later plan.
  * `stripFencedCode(text)`: linear `indexOf` loop removing matched `` ```...``` `` blocks. If an opening fence has no closing fence, leaves the remainder intact.
  * `hasRepoPlanFile(cwd, options)`: if `options.checkRepoPlan === false`, returns `false`. Checks `PLAN.md` and `plan.md` in `cwd`; returns `true` only if non-empty and normalized status (stripping `*`/`_`/`#` and uppercasing `getStatus(content)`) is not `COMPLETE`, `DONE`, or `CLOSED` and content does not match `/^\s*(?:#{1,4}\s*)?\*{0,2}status\*{0,2}\s*:\s*\*{0,2}(?:complete|done|closed)\b/im`.
  * `hasStatedPlanInText(text)`: applies `stripSystemReminders` then `stripFencedCode`, then checks for:
    1. Line-anchored plan heading (`^\s*#{1,4}\s*(?:short\s+|implementation\s+)?(?:plan|approach|steps)\b`) with `>= 8` non-whitespace chars on the next non-empty line, OR line-anchored prefix (`^\s*(?:[-*]\s+)?\*{0,2}(?:my\s+|short\s+|implementation\s+)?(?:plan|approach|steps)\*{0,2}\s*:`, excluding `^\s*(?:[-*]\s+)?no\s+(?:plan|approach|steps)\s*:`) with `>= 8` non-whitespace chars after `:` or on the next non-empty line.
    2. Explicit planning-intent lead-in (`here's / here is a/the/my (short) plan`, `I'll / I will proceed/implement/update/make these changes ...`, `steps to fix`) followed by 2+ numbered or bulleted step lines (`>= 6` chars each).
  * `readTranscriptTail(transcriptPath, maxBytes)`: reads up to the last `maxBytes` (`262144`) as a raw `Buffer` via `fs.openSync`/`fs.fstatSync`/`fs.readSync` starting at `rawOffset = Math.max(0, size - maxBytes)`. Scans `slice.indexOf(0x0a)` on the raw `Buffer` before UTF-8 decoding; when `rawOffset > 0`, returns `{ text: '', startOffset: size }` if `nlIdx === -1` (single line exceeds `maxBytes`), otherwise slices `slice.subarray(nlIdx + 1)` with `startOffset = rawOffset + nlIdx + 1` so no partial leading UTF-8 codepoint or JSONL line is decoded and every line's exact byte offset (`offsets[i] = startOffset + sum(prevLineByteLengths)`) is accurate.
  * `extractHumanPromptText(entry)`: unwraps `const msg = entry.message && typeof entry.message === 'object' ? entry.message : entry`, skips `entry.isMeta === true` and `entry.isSidechain === true`, and treats `entry.type === 'user' || msg.role === 'user'` as a human prompt boundary only when `msg.content` is a non-empty string after `stripSystemReminders()` or an array containing at least one non-`tool_result` block with non-empty text (or non-text media block -> `'[non-text-prompt]'`). (`isMeta` marks harness-injected metadata records; `isSidechain` marks subagent transcript entries; `tool_result` marks tool outputs carried inside user-role JSONL turns).
  * `inspectTranscriptSinceHumanPrompt(transcriptPath, maxBytes)`: scans tail lines in reverse, skips `entry.isSidechain === true`, stops at the first human prompt boundary, checks assistant `tool_use` blocks (`entry.type === 'assistant' || msg.role === 'assistant'`) against `PLAN_TOOL_NAMES` and assistant `text` blocks via `hasStatedPlanInText()`, and sets `turnAnchor` to the 16-char SHA-256 hex digest of `${entry.uuid || entry.timestamp || offsets[i]}::${promptText}`. When no human prompt boundary is found in the tail (e.g., missing transcript or >256 KiB of tool results), `turnAnchor` is `''`.
* **Message & Return Contract:**
  * `formatPlanWarningMessage(projectedFiles)`: returns:
    ```text
    <system-reminder>
    [THUMBGATE:plan-then-execute] This task is about to touch <N> files (<up to 4 basenames>[, (+M more)]) with no stated plan.
    Pause and state a short 2 to 5 step plan naming the target files and verification check before continuing multi-file edits to avoid rework.
    </system-reminder>
    ```
  * Return object of `evaluatePlanThenExecute(payload = {}, options = {})`:
    `{ warn: boolean, deny: false, message: string, distinctFiles: string[] }`
    Note: `payload.assistant_text || payload.last_assistant_message || ''` accepts either inline assistant-message field provided by Claude Code or non-Claude hook callers. When `options.dryRun === true`, evaluates against a read-only copy of `readPlanLedger(ledgerFile)` without acquiring the lock or writing to disk.
* **Ledger JSON Schema (`~/.thumbgate/plan-then-execute.json`):**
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
        "updatedAt": "2026-12-31T12:00:00.000Z"
      }
    }
  }
  ```
* **State Transition & Atomic Locked Evaluation `evaluatePlanThenExecute(payload = {}, options = {})`:**
  1. Canonicalize `(rawName, rawInput)` via `canonicalizeToolCall(rawName, rawInput, { cwd })`, extract `files = extractEditedFiles(toolName, toolInput, cwd)`, and return early (`warn: false`) if disabled, `!WRITE_EDIT_TOOLS.has(toolName)`, or `files.length === 0`.
  2. Inspect transcript tail and inline assistant text once.
  3. Inside `evaluateAgainstStore(store)` (run inside `withJsonStore(ledgerFile, ...)` with defensive `readPlanLedger` that returns `{ version: 1, sessions: {} }` on `ENOENT`, `SyntaxError`, or non-plain-object JSON / `sessions`, or against a read-only `readPlanLedger(ledgerFile)` copy when `options.dryRun === true` or empty `{ version: 1, sessions: {} }` when `key === ''`):
     - Prune sessions with missing/invalid `updatedAt` or `now - Date.parse(updatedAt) > ttlDays * 86400000`, and keep at most `maxSessions = 100` (most recently updated).
     - Reset `base` only when `prior && prior.turnAnchor && transcript.turnAnchor && prior.turnAnchor !== transcript.turnAnchor`. Always retain `base.turnAnchor = transcript.turnAnchor || base.turnAnchor || ''`.
     - Partition `files` into plan artifacts (`isPlanArtifactPath(f, cwd)`) and regular `nonPlanFiles`. If any file is a plan artifact, set `base.planArtifactWritten = true`. Always merge `nonPlanFiles` into `base.files` up to `maxFilesPerSession = 100` (once `fileSet.size >= 100`, additional distinct paths are ignored rather than evicting earlier ones, so `projectedFiles = base.files` stays bounded at `100`).
     - Compute `stated = Boolean(base.planArtifactWritten || base.planConfirmed || hasRepoPlanFile(cwd, options) || transcript.stated || inlineStated)`.
     - If `stated`: latch `base.planConfirmed = true`, `warn = false`.
     - Else if `projectedFiles.length >= cfg.minFiles` and `(base.lastWarnedCount === 0 || projectedFiles.length >= base.lastWarnedCount + cfg.rewarnStep)`: set `warn = true`, `base.lastWarnedCount = projectedFiles.length`, `message = formatPlanWarningMessage(projectedFiles)`.
     - Note for sessionless calls (`key === ''`): nothing is written to disk, so a single `MultiEdit`/`apply_patch` touching `>= minFiles` non-plan files still warns (`warn: true`), while cross-call accumulation stays disabled to avoid cross-session bleed.
  4. Wrap evaluation and `withJsonStore` in `try/catch` to fail open on lock contention or I/O errors.

### Hook Integration (`scripts/hook-pre-tool-use.js`)

1. Pass `{ cwd: input.cwd || process.cwd() }` to `canonicalizeToolCall(...)` at the top of `main()` so `apply_patch` `file_paths` resolve against `input.cwd`.
2. Invoke `require('./plan-gate').evaluatePlanThenExecute(...)` after `standaloneContact` (immediately before `if (contextParts.length > 0)`) only when `!pendingAsk && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName)`:
```js
  if (!pendingAsk && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName)) {
    try {
      const planEval = require('./plan-gate').evaluatePlanThenExecute({
        tool_name: toolName,
        tool_input: effectiveInput,
        session_id: input.session_id || input.sessionId || '',
        conversation_id: input.conversation_id || input.conversationId || '',
        agent_id: input.agent_id || input.agentId || '',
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
Update the header comment in `scripts/hook-pre-tool-use.js` with item `6.` describing this behavior.

## Alternatives Considered

### Alternative A: Standalone `PreToolUse` hook script in `hooks/hooks.json`

* **Pros:** Keeps `scripts/plan-gate.js` untouched.
* **Cons:** Adds an extra Node.js cold-start (~35–60ms) on every tool call, adds a new runtime file to the npm package, and requires modifying `hooks/hooks.json` and `.claude/settings.json`.
* **Reason for Rejection:** Rejected by author — extending `scripts/plan-gate.js` inside `scripts/hook-pre-tool-use.js` avoids process spawn overhead and adds zero shipped runtime files.

### Alternative B: Hard-block the 3rd file edit until `PLAN.md` exists on disk

* **Pros:** Forces a persistent `PLAN.md` before multi-file edits.
* **Cons:** Violates the TG-14 spec ("warn on 3+ file task with no stated plan") and clutters working trees with temporary `PLAN.md` files.
* **Reason for Rejection:** Rejected by author — warn-only `additionalContext` + transcript/planning-tool detection delivers low-friction guidance.

### Alternative C: Two-phase `dryRun` pre-financial check + post-financial `commit()`

* **Pros:** Mirrors `observed-failure-learner.js`.
* **Cons:** `observed-failure-learner.js` needs pre-financial evaluation only because it can return `deny: true`. A warn-only check split across two unlocked reads introduces a TOCTOU race for parallel `Edit`/`Write` calls.
* **Reason for Rejection:** Rejected by author — single-phase atomic execution inside `withJsonStore` after `!pendingAsk` and all blocking checks is race-free.

## Risks, Performance Limits & Mitigations

1. **Parallel `Edit`/`Write` race conditions & 5-waiter lock contention ceiling:** Two parallel edits in one turn could lose a file count under naive read/write. *Mitigation:* Read-modify-write runs inside `withJsonStore` (`scripts/file-ledger-lock.js`, `waitForWriter: true`, `0o600` temp file + `renameSync`). `withJsonStore` uses 5 deterministic, unjittered acquisition attempts (`10 + 20 + 40 + 80 = 150ms` max backoff) before throwing `THUMBGATE_LEDGER_BUSY`; `evaluatePlanThenExecute` catches and fails open if 6+ concurrent same-session edit processes contend past 150ms, and `readPlanLedger` self-heals corrupt/invalid JSON files to `{ version: 1, sessions: {} }`.
2. **CodeQL polynomial-ReDoS / HTML tag filter alerts:** Regexes matching `<system-reminder>[\s\S]*?</system-reminder>` or `` ```[\s\S]*?``` `` can trigger CodeQL alerts. *Mitigation:* Implement `stripSystemReminders` and `stripFencedCode` with linear `indexOf` loops and verify via `node scripts/codeql-preflight.js`.
3. **False positives from `tool_result` reminders, subagent entries, or casual "no plan:" prose:** *Mitigation:* `inspectTranscriptSinceHumanPrompt()` ignores `isMeta`/`isSidechain` entries and `tool_result`-only user messages; `hasStatedPlanInText()` strips matched reminders/code blocks and requires a line-anchored plan heading/prefix (excluding negations) or planning-intent lead-in.
4. **Stale `PLAN.md` & non-Claude harness `transcript_path` gaps:** An uncompleted `PLAN.md` left in `cwd` from an earlier task suppresses TG-14 until marked `COMPLETE`/`DONE`/`CLOSED` or removed; harnesses that omit `transcript_path` and `assistant_text` cannot supply `turnAnchor` resets or transcript plan signals and rely on `PLAN.md`, edited plan artifacts, or `THUMBGATE_PLAN_MIN_FILES`.
5. **Cross-session contamination & unbounded growth:** *Mitigation:* Sessionless calls (`sessionKeyOf() === ''`) never touch disk; ledger prunes sessions older than 7 days and caps at 100 sessions / 100 files per session.

## Accepted Trade-offs

* **Tail-bounded (`262144` bytes) transcript scan:** Reading at most the last 256 KiB bounds `PreToolUse` transcript parsing to `O(transcriptMaxBytes)` plus one `withJsonStore` lock cycle. When >256 KiB of `tool_result` entries push the human prompt out of the tail, `turnAnchor` resolves to `''` and existing `prior.turnAnchor` / `prior.planConfirmed` / `prior.files` state is preserved instead of resetting mid-task.
* **Calls deferred on `pendingAsk` are not counted:** Because `PreToolUse` does not re-fire if a user approves a `pendingAsk` prompt in the host UI, deferred edits are skipped rather than speculatively recorded.
* **Fail-open on lock contention or I/O error:** Consistent with `hook-pre-tool-use.js` so a busy (>5 concurrent writers / >150ms) or read-only filesystem never blocks an engineer's edit.

## Detailed Implementation Plan

### Phase 1: Core `evaluatePlanThenExecute` in `scripts/plan-gate.js`
1. Import `node:crypto`, `node:os`, `withJsonStore` from `./file-ledger-lock`, and `canonicalizeToolCall` from `./harness-tool-names`.
2. Add `WRITE_EDIT_TOOLS`, `PLAN_TOOL_NAMES`, `PLAN_THEN_EXECUTE_DEFAULTS`, `NOOP`, linear `stripSystemReminders`/`stripFencedCode`, `extractEditedFiles` (including `toolInput.file_paths`), `hasRepoPlanFile` (handling `COMPLETE`/`DONE`/`CLOSED`), `hasStatedPlanInText` (line-anchored, negation-guarded), `readTranscriptTail` (tracking exact byte offsets), `extractHumanPromptText` (`entry.message ?? entry`, ignoring `isMeta`/`isSidechain`/`tool_result`), `inspectTranscriptSinceHumanPrompt`, `prunePlanSessions`, `formatPlanWarningMessage`, and `evaluatePlanThenExecute`.
3. Export all new functions/constants from `scripts/plan-gate.js` while keeping `validatePlan`, `evaluatePlanGate`, and the CLI `run()` unchanged.

### Phase 2: Hook Wiring, Docs & Packaging
1. In `scripts/hook-pre-tool-use.js`, pass `{ cwd: input.cwd || process.cwd() }` to `canonicalizeToolCall()`, wire `evaluatePlanThenExecute()` after `standaloneContact` (before `if (contextParts.length > 0)`) when `!pendingAsk && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName)`, and update the top header comment.
2. Document the `Plan before 3+ file edits` row in `docs/guides/anti-babysitting-gates.md`.
3. Add `.changeset/tg-14-plan-then-execute.md` (patch changeset for `thumbgate`) and generate one package-budget receipt via `node tests/helpers/package-budget.js receipt --reason "..."` under `tests/package-budget/receipts/`.

### Phase 3: Tests & Verification
1. Add unit and hook integration tests in `tests/plan-gate.test.js` covering:
   - 1–2 file edits silent; 3rd file warns once; 4th–5th silent; 6th re-warns.
   - `MultiEdit` and `apply_patch` (`file_paths` with non-`process.cwd()` `input.cwd`) touching 3+ files in one call.
   - Suppression via active `PLAN.md` (and non-suppression when `## Status: COMPLETE`/`DONE`/`CLOSED`), edited plan/design artifact (plus mixed `MultiEdit`), transcript planning tools (`TodoWrite`, `TaskCreate`, `update_plan`, `update_steps`) inside nested `entry.message` and ignoring `isSidechain`, inline/transcript stated plan text (and non-suppression from `No plan:`, `<system-reminder>`, or fenced code, plus unclosed tag/fence resilience).
   - `turnAnchor` reset across new human prompts; preserving state when >256 KiB tail lacks a human prompt; ignoring `tool_result`-only user entries.
   - Corrupt ledger JSON self-healing, `options.dryRun` behavior, opt-out (`THUMBGATE_PLAN_THEN_EXECUTE=off`), custom threshold (`THUMBGATE_PLAN_MIN_FILES=4`), sessionless isolation, and end-to-end `scripts/hook-pre-tool-use.js` stdin/stdout `additionalContext` test (including `pendingAsk` non-mutation).
2. Run `node --test tests/plan-gate.test.js tests/coderabbit-patterns.test.js tests/design-review-gate.test.js tests/hook-settings-only-floor.test.js tests/package-boundary.test.js tests/public-bundle-ratchet.test.js tests/public-core-boundary.test.js`, `node scripts/docs-reference-check.js`, `node scripts/codeql-preflight.js --base origin/main --head HEAD`, `node scripts/changeset-check.js --base origin/main`, and `node scripts/design-review-gate.js check --base origin/main`.

## Files

* `scripts/plan-gate.js` (Modify) — implement and export `evaluatePlanThenExecute()` and supporting helpers.
* `scripts/hook-pre-tool-use.js` (Modify) — pass `{ cwd }` to `canonicalizeToolCall` and invoke `evaluatePlanThenExecute()` after `standaloneContact` when `!pendingAsk`.
* `docs/guides/anti-babysitting-gates.md` (Modify) — document the `Plan before 3+ file edits` check.
* `tests/plan-gate.test.js` (Modify) — add TG-14 unit and hook integration tests.
* `tests/package-budget/receipts/*.json` (Create) — package-budget receipt covering the byte delta in `scripts/plan-gate.js` and `scripts/hook-pre-tool-use.js`.
* `.changeset/tg-14-plan-then-execute.md` (Create) — patch changeset for `thumbgate`.
* `docs/designs/2026-12-31-tg-14-plan-then-execute.md` (Create) — this design doc.
* `docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/concepts_brief.md` (Create) — Elephant brainstorm brief.
* `docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/comprehension.md` (Create) — Comprehension Goldfish review report.
* `docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/adversarial.md` (Create) — Design Critic Goldfish review report.
* `docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/readiness.md` (Create) — Implementation Readiness Goldfish review report.
