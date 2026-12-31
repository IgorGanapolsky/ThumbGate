# TG-14: Plan-Then-Execute Check (Warn on 3+ File Task Without Stated Plan)

* **Author:** Antigravity (`03617440-b7c7-4e81-b693-951dd5be8743`)
* **Status:** Proposed
* **Date:** 2026-12-31
* **Task Board:** TG-14 (concept borrowed from `obra/superpowers` v7.1.0, MIT license, adapted without copying text; replaces closed PR #6755 rebased cleanly on `main`)

--------------------------------------------------------------------------------

## Overview

ThumbGate is a `PreToolUse` enforcement firewall for AI coding agents (a lifecycle hook invoked before a coding agent executes a tool call, returning JSON on stdout with optional `hookSpecificOutput.additionalContext` reminders or `deny`/`ask` decisions). Currently:
- `scripts/plan-gate.js` provides static `PLAN.md` validation (`validatePlan()`) and an opt-in (`THUMBGATE_PLAN_GATE=1`, disabled by default) `evaluatePlanGate()` check that warns whenever `PLAN.md` is missing, even on a 1-file edit. `scripts/gates-engine.js` calls `evaluatePlanGate()` during declarative policy evaluation.
- `scripts/gate-check-core.js` (`evaluateGateCheck()` / `evaluateGateCheckBudgeted()`, invoked by `thumbgate gate-check` in `bin/cli.js` and `hooks/hooks.json`) is the shared `PreToolUse` evaluation pipeline across Claude Code, Codex, Antigravity, Gemini CLI, and Cursor. It runs `evaluateGateCheckInner()` (including `tdd-gate`, `token-shunt-honesty`, `third-author-governance`, and `gatesEngine.runAsync()`), `withBaseline()`, `strictWarningsAsk()`, `forCodex()`, `withPersonOverrides()`, and `applyBaselineActivationAndUpsell()`, returning JSON with `hookSpecificOutput`. (Note: `scripts/hook-pre-tool-use.js` is self-protected against agent edits by `self-protect-hooks-disable`, so built-in `PreToolUse` gate extensions wire into `scripts/gate-check-core.js` alongside `tdd-gate`.)

TG-14 adds a low-friction "plan-then-execute" check (`evaluatePlanThenExecute()`) in `scripts/plan-gate.js` and wires it into `scripts/gate-check-core.js`: it tracks distinct files modified in the current task and emits a non-blocking `<system-reminder>` warning (`[THUMBGATE:plan-then-execute]`) when a task reaches 3 or more distinct files with no stated plan, asking for a short 2–5 step plan before continuing.

## Problem

Field reports show rework spikes when coding agents jump directly into multi-file edits without stating a short plan first:
1. Requiring a heavyweight `PLAN.md` file on every 1-file edit (`evaluatePlanGate()`) adds friction to routine fixes, so runtime plan gating stays off by default.
2. `scripts/gate-check-core.js` has no lightweight check that warns when a task crosses the 3-file boundary without a stated plan in `PLAN.md`, edited plan artifacts, planning tool calls, or assistant text.
3. Parallel `Edit`/`Write` tool calls issued in the same turn can race on naive read-modify-write JSON files if evaluation and persistence are split across unlocked phases, and separate tasks within one long session can bleed together unless anchored to the latest human prompt without wiping state when long `tool_result` outputs push the prompt outside the transcript tail window.

## Goals

* Track distinct modified file paths per `(session_id, agent_id, cwd, turnAnchor)` task across `Edit`, `Write`, `MultiEdit`, and `NotebookEdit`, including harness-canonicalized equivalents (`edit_file`, `write_file`, `replace_in_file`, `apply_patch`, etc.) normalized via `canonicalizeToolCall()` in `scripts/harness-tool-names.js`.
* Warn (never hard-block) via `hookSpecificOutput.additionalContext` (`[THUMBGATE:plan-then-execute]`) when a task reaches `minFiles` (default `3`, configurable via `THUMBGATE_PLAN_MIN_FILES >= 2`) with no stated plan, and re-warn only every `+3` additional unplanned files (`rewarnStep = 3`).
* Detect stated plans from four low-friction signals:
  1. Non-empty, active (`Status` not `COMPLETE`/`DONE`/`CLOSED`) `PLAN.md` or `plan.md` in `cwd`.
  2. A plan or design artifact path edited in the current task (`PLAN.md`, `plan.md`, `prd.md`, `implementation-plan.md`, `implementation_plan.md`, `docs/plans/*.md`, `docs/designs/*.md`, or `.thumbgate/plans/*.md`).
  3. A planning tool call (`TodoWrite`, `TaskCreate`, `update_plan`, `update_steps`, `EnterPlanMode`, `ExitPlanMode`) in `transcript_path` since the latest human prompt.
  4. An explicit line-anchored plan heading/prefix (`Plan:`, `## Implementation Plan`, `Approach:`, `Steps:`, excluding negations like `No plan:`) or an explicit planning-intent lead-in followed by 2+ consecutive step lines in assistant text since the latest human prompt (with matched `<system-reminder>...</system-reminder>` blocks and fenced code blocks stripped via linear `indexOf` scanning).
* Execute read, transition, and write atomically inside `withJsonStore` (`scripts/file-ledger-lock.js`) after all blocking, `ask`, person-override, and upsell stages finish in `evaluateGateCheck()` (`!budgetState.timedOut && verdictRank(out) <= 1`), preventing parallel tool-call races and preventing timed-out, denied, or ask-deferred calls from mutating the ledger.
* Keep package budget balanced via a single receipt file under `tests/package-budget/receipts/` (checked by `tests/package-boundary.test.js` and `tests/public-bundle-ratchet.test.js`).

## Non-Goals

* Hard-blocking edits by default (TG-14 is strictly warn-only; opt out via `THUMBGATE_PLAN_THEN_EXECUTE=off|0|false|no`).
* Replacing or altering `validatePlan()` or `evaluatePlanGate()` when `THUMBGATE_PLAN_GATE=1` in `scripts/gates-engine.js`.
* Modifying `hooks/hooks.json`, `.claude/settings.json`, or `scripts/hook-pre-tool-use.js` (which is guarded by `self-protect-hooks-disable`; `hooks/hooks.json` already invokes `bin/cli.js gate-check` -> `scripts/gate-check-core.js`).
* Gating MCP-only tools, shell `apply_patch <<` heredocs that enter as `Bash` (`scanShellApplyPatch` in `scripts/harness-tool-names.js`), or non-mapped lowercase variants outside `scripts/harness-tool-names.js`.

## Critical User Journeys (CUJs)

### CUJ 1: Small 1–2 file fix stays silent

* **Given**: A session with no active `PLAN.md` and no stated plan in the transcript.
* **When**: The agent edits 1 or 2 distinct files (`Edit` on `a.js`, `Write` on `b.js`).
* **Then**: `evaluatePlanThenExecute()` records both files under `(session_id, cwd, turnAnchor)` and returns `{ warn: false, deny: false, message: '', distinctFiles }`.

### CUJ 2: Unplanned 3rd distinct file triggers a single warning, re-warns every +3 files

* **Given**: A session with 2 previously edited files (`a.js`, `b.js`) and no stated plan.
* **When**: The agent edits a 3rd distinct file `c.js` (or sends a single `MultiEdit` or `apply_patch` touching 3+ files).
* **Then**: `evaluatePlanThenExecute()` sets `warn: true`, updates `lastWarnedCount = 3` (or current count), and returns `<system-reminder>` text for `scripts/gate-check-core.js` to merge via `withWarnings(out, [planEval.message])` into `hookSpecificOutput.additionalContext` while still allowing the edit. Editing `a.js` again or adding a 4th/5th file stays silent until the 6th distinct unplanned file.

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
PreToolUse (stdin -> bin/cli.js gate-check -> scripts/gate-check-core.js)
  -> evaluateGateCheck(input, options)
     1. evaluateGateCheckInner -> withBaseline -> strictWarningsAsk -> forCodex -> withPersonOverrides -> applyBaselineActivationAndUpsell
     2. if (!options.budgetState?.timedOut && verdictRank(out) <= 1):
          require('./plan-gate').evaluatePlanThenExecute(input, { env })
            |-- canonicalizeToolCall(rawName, rawInput, { cwd }) -> Edit | Write | MultiEdit | NotebookEdit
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
     3. if (planEval?.warn && planEval.message) out = forCodex(withWarnings(out, [planEval.message]), input)
```

### Existing Hook Stages & Symbols Referenced

* `canonicalizeToolCall(toolName, toolInput, { cwd })` (`scripts/harness-tool-names.js`): maps harness-specific names (`edit_file`, `write_file`, `apply_patch`, etc.) to `Edit`/`Write` and normalizes `path`/`filePath`/`target_file` to `file_path` (and `apply_patch` multi-file headers to `file_paths`, resolved against `cwd`).
* `verdictRank(output)` & `withWarnings(output, warnings)` & `forCodex(output, input)` (`scripts/gate-check-core.js`): `verdictRank` returns `3` for `deny`/`block`, `2` for `ask`, `1` for `additionalContext` warn, and `0` for plain allow. Running `evaluatePlanThenExecute()` only when `verdictRank(out) <= 1` and `!options.budgetState?.timedOut` guarantees timed-out, denied, or `ask`-deferred calls never mutate the ledger. Note: if a call returns `ask` (`verdictRank === 2`) and the user approves it in the host UI, `PreToolUse` does not re-fire post-approval, so that deferred call is intentionally not counted.
* `getStatus(content)` (`scripts/plan-gate.js`): existing helper returning the token on the line after `## Status`.
* `withJsonStore(file, edit)` (`scripts/file-ledger-lock.js`): acquires `${file}.lock` (`mkdir` lock with `waitForWriter: true`, 5 attempts / up to ~150ms backoff) and passes `write(data)` which writes `0o600` temp JSON (`flag: 'wx'`) and `renameSync`s it into place.

### Key Helpers & Contracts (`scripts/plan-gate.js`)

* **Constants:**
  * `WRITE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])`
  * `PLAN_TOOL_NAMES = new Set(['TodoWrite', 'TaskCreate', 'update_plan', 'update_steps', 'EnterPlanMode', 'ExitPlanMode'])`
  * `PLAN_THEN_EXECUTE_DEFAULTS = Object.freeze({ minFiles: 3, maxFilesPerSession: 100, maxSessions: 100, ttlDays: 7, transcriptMaxBytes: 262144, rewarnStep: 3 })`
  * `TERMINAL_PLAN_STATUSES = new Set(['COMPLETE', 'DONE', 'CLOSED'])`
* **Configuration & Path Helpers:**
  * `isPlanThenExecuteEnabled(env)`: returns `false` only when `THUMBGATE_PLAN_THEN_EXECUTE` trimmed lowercase is in `['off', '0', 'false', 'no']`.
  * `resolveMinFiles(options, env)`: reads `options.minFiles ?? env.THUMBGATE_PLAN_MIN_FILES`; returns integer if `Number.isInteger(n) && n >= 2`, else `3`.
  * `planThenExecuteLedgerPath(options, env)`: returns `options.ledgerFile` if non-empty string, else `env.THUMBGATE_PLAN_LEDGER_FILE` if set, else `path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'plan-then-execute.json')`.
  * `isPlanArtifactPath(filePath, cwd)`: normalizes Windows `\` separators to `/`; returns `true` if basename matches `/^(?:plan|prd|implementation[-_]?plan)\.md$/i` or relative/input path matches `/(?:^|\/)(?:docs\/(?:plans|designs)|\.thumbgate\/plans)\/[^/]+\.md$/i`.
  * `extractEditedFiles(toolName, toolInput, cwd)`: collects unique `path.resolve(cwd, raw)` paths from single-path keys (`file_path`, `notebook_path`, `target_file`, `filePath`, `path`), array `toolInput.file_paths` (emitted by `canonicalizeToolCall('apply_patch', ...)`), and `toolInput.edits[*].{file_path,path,target_file,filePath}`.
  * `sessionKeyOf(payload, cwd)`: inspects `[payload.session_id, payload.sessionId, payload.conversation_id, payload.conversationId]` in order, skipping empty values and `'unknown'`; if none is valid returns `''`. Also inspects `payload.agent_id || payload.agentId || ''` (trimmed, ignoring `'unknown'`); returns `${sid}::${agentId}::${path.resolve(cwd)}` when `agentId` is non-empty, else `${sid}::${path.resolve(cwd)}`.
* **Linear Stripping & Plan Detection Helpers:**
  * `stripSystemReminders(text)`: linear case-insensitive `indexOf` loop removing matched `<system-reminder>...</system-reminder>` pairs. If an opening `<system-reminder>` has no closing `</system-reminder>`, leaves the remainder intact so an unclosed literal mention never wipes a later plan.
  * `stripFencedCode(text)`: linear `indexOf` loop removing matched `` ```...``` `` blocks. If an opening fence has no closing fence, leaves the remainder intact.
  * `hasRepoPlanFile(cwd, options)`: if `options.checkRepoPlan === false`, returns `false`. Checks `PLAN.md` and `plan.md` in `cwd`; returns `true` only if non-empty and normalized status (stripping `*`/`_`/`#`/`\`` and uppercasing `getStatus(content)`) is not in `TERMINAL_PLAN_STATUSES` and content does not match `/^\s*(?:#{1,4}\s*)?\*{0,2}status\*{0,2}\s*:\s*\*{0,2}(?:complete|done|closed)\b/im`.
  * `hasStatedPlanInText(text)`: applies `stripSystemReminders` then `stripFencedCode`, then checks for:
    1. Line-anchored plan heading (`/^\s*#{1,4}\s*(?:short\s+|implementation\s+)?(?:plan|approach|steps)\b[^\n]*\n+\s*\S.{7,}/im`), OR line-anchored prefix (`/^\s*(?:[-*]\s+)?\*{0,2}(?:my\s+|short\s+|implementation\s+)?(?:plan|approach|steps)\*{0,2}\s*:\s*(?:\S.{7,}|[^\n]*\n+\s*\S.{7,})/im`).
    2. Explicit planning-intent lead-in followed by 2+ consecutive numbered or bulleted step lines (`>= 6` chars after bullet/number prefix): `/(?:^|\n)\s*(?:here(?:'s| is)\s+(?:the|a|my)\s+(?:short\s+)?plan|i(?:'ll| will)\s+(?:proceed|implement|update|make\s+these\s+changes)\s*(?:in\s+(?:this\s+order|steps)|as\s+follows)?|steps\s+to\s+fix)[^\n]*\n(?:\s*(?:\d+[.)]|[-*])\s+\S.{5,}\n?){2,}/im`.
  * `readTranscriptTail(transcriptPath, maxBytes)`: reads up to the last `maxBytes` (`262144`) as a raw `Buffer` via `fs.openSync`/`fs.fstatSync`/`fs.readSync` starting at `rawOffset = Math.max(0, size - maxBytes)`. Scans `slice.indexOf(0x0a)` on the raw `Buffer` before UTF-8 decoding; when `rawOffset > 0`, returns `{ text: '', startOffset: size }` if `nlIdx === -1` (single line exceeds `maxBytes`), otherwise slices `slice.subarray(nlIdx + 1)` with `startOffset = rawOffset + nlIdx + 1` so no partial leading UTF-8 codepoint or JSONL line is decoded and splitting on `'\n'` preserves exact byte offsets (`offsets[i] = startOffset + sum(prevLineByteLengths)`).
  * `extractHumanPromptText(entry)`: unwraps `const msg = entry.message && typeof entry.message === 'object' ? entry.message : entry`, skips `entry.isMeta === true` and `entry.isSidechain === true`, and treats `entry.type === 'user' || msg.role === 'user'` as a human prompt boundary only when `msg.content` is a non-empty string after `stripSystemReminders()` or an array containing at least one non-`tool_result` block with non-empty text (or non-text media block -> `'[non-text-prompt]'`).
  * `inspectTranscriptSinceHumanPrompt(transcriptPath, maxBytes)`: splits tail text on `'\n'`, scans lines in reverse (skipping malformed JSONL lines and `entry.isSidechain === true`), stops at the first human prompt boundary, checks assistant `tool_use` blocks and plain-string/array `msg.content` via `hasStatedPlanInText()`, and sets `turnAnchor` to the 16-char SHA-256 hex digest of `${entry.uuid || entry.timestamp || offsets[i]}::${promptText}`. When no human prompt boundary is found in the tail, `turnAnchor` is `''`.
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
    Accepts `payload.assistant_text || payload.last_assistant_message || ''`. When `options.dryRun === true`, evaluates against a read-only copy of `readPlanLedger(ledgerFile)` without acquiring the lock or writing to disk.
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
  1. Resolve `cwd = path.resolve(payload.cwd || inputCwd || options.cwd || process.cwd())`, canonicalize `(rawName, rawInput)` via `canonicalizeToolCall(rawName, rawInput, { cwd })`, extract `files = extractEditedFiles(toolName, toolInput, cwd)`, and return early (`warn: false`) if disabled, `!WRITE_EDIT_TOOLS.has(toolName)`, or `files.length === 0`.
  2. Inspect transcript tail and inline assistant text once.
  3. Inside `evaluateAgainstStore(store)` (run inside `withJsonStore(ledgerFile, ...)` with defensive `readPlanLedger` that returns `{ version: 1, sessions: {} }` on `ENOENT`, `SyntaxError`, or non-plain-object JSON / `sessions`, or against a read-only copy when `options.dryRun === true` or `key === ''`):
     - Prune sessions with missing/invalid `updatedAt` or `now - Date.parse(updatedAt) > ttlDays * 86400000`, and keep at most `maxSessions = 100`.
     - Reset `base` only when `prior && prior.turnAnchor && transcript.turnAnchor && prior.turnAnchor !== transcript.turnAnchor`. Retain `base.turnAnchor = transcript.turnAnchor || base.turnAnchor || ''`.
     - Partition `files` into plan artifacts (`isPlanArtifactPath(f, cwd)`) and `nonPlanFiles`. Latch `base.planArtifactWritten = true` if any plan artifact is touched, and merge `nonPlanFiles` up to `maxFilesPerSession = 100` (extra distinct paths beyond `100` are ignored).
     - Compute `stated = Boolean(base.planArtifactWritten || base.planConfirmed || hasRepoPlanFile(cwd, options) || transcript.stated || inlineStated)`.
     - If `stated`: latch `base.planConfirmed = true`, `warn = false`.
     - Else if `projectedFiles.length >= cfg.minFiles` and `(base.lastWarnedCount === 0 || projectedFiles.length >= base.lastWarnedCount + cfg.rewarnStep)`: set `warn = true`, `base.lastWarnedCount = projectedFiles.length`, `message = formatPlanWarningMessage(projectedFiles)`.
     - Sessionless calls (`key === ''`) never touch disk; a single `MultiEdit`/`apply_patch` touching `>= minFiles` non-plan files still warns.
  4. Wrap evaluation and `withJsonStore` in `try/catch` to fail open.

### Gate Integration (`scripts/gate-check-core.js`)

In `evaluateGateCheck(input = {}, options = {})`, after `out` is finalized (post `forCodex` / `applyBaselineActivationAndUpsell`) and inside `if (!options.budgetState || !options.budgetState.timedOut)`, when `verdictRank(out) <= 1`:
```js
    if (verdictRank(out) <= 1) {
      try {
        const planEval = require('./plan-gate').evaluatePlanThenExecute(input, { env });
        if (planEval && planEval.warn && planEval.message) {
          out = forCodex(withWarnings(out, [planEval.message]), input);
        }
      } catch { /* fail open */ }
    }
```

## Alternatives Considered

### Alternative A: Standalone `PreToolUse` hook script in `hooks/hooks.json`

* **Pros:** Keeps `scripts/plan-gate.js` untouched.
* **Cons:** Adds an extra Node.js cold-start (~35–60ms) on every tool call, adds a new runtime file to the npm package, and requires modifying `hooks/hooks.json` and `.claude/settings.json`.
* **Reason for Rejection:** Rejected by author — extending `scripts/plan-gate.js` inside `scripts/gate-check-core.js` avoids process spawn overhead and adds zero shipped runtime files.

### Alternative B: Hard-block the 3rd file edit until `PLAN.md` exists on disk

* **Pros:** Forces a persistent `PLAN.md` before multi-file edits.
* **Cons:** Violates the TG-14 spec ("warn on 3+ file task with no stated plan") and clutters working trees with temporary `PLAN.md` files.
* **Reason for Rejection:** Rejected by author — warn-only `additionalContext` + transcript/planning-tool detection delivers low-friction guidance.

### Alternative C: Two-phase `dryRun` pre-financial check + post-financial `commit()` in `scripts/hook-pre-tool-use.js`

* **Pros:** Mirrors `observed-failure-learner.js`.
* **Cons:** `scripts/hook-pre-tool-use.js` is locked by `self-protect-hooks-disable` against agent edits, and a warn-only check split across two unlocked reads introduces a TOCTOU race for parallel `Edit`/`Write` calls.
* **Reason for Rejection:** Rejected by author — running single-phase atomic persistence inside `scripts/gate-check-core.js` after `verdictRank(out) <= 1` obeys `self-protect-hooks-disable` and eliminates the TOCTOU race.

## Risks, Performance Limits & Mitigations

1. **Parallel `Edit`/`Write` race conditions & 5-waiter lock contention ceiling:** Two parallel edits in one turn could lose a file count under naive read/write. *Mitigation:* Read-modify-write runs inside `withJsonStore` (`scripts/file-ledger-lock.js`, `waitForWriter: true`, `0o600` temp file + `renameSync`). `withJsonStore` uses 5 deterministic, unjittered acquisition attempts (`10 + 20 + 40 + 80 = 150ms` max backoff) before throwing `THUMBGATE_LEDGER_BUSY`; `evaluatePlanThenExecute` catches and fails open if 6+ concurrent same-session edit processes contend past 150ms, and `readPlanLedger` self-heals corrupt/invalid JSON files to `{ version: 1, sessions: {} }`.
2. **CodeQL polynomial-ReDoS / HTML tag filter alerts:** Regexes matching `<system-reminder>[\s\S]*?</system-reminder>` or `` ```[\s\S]*?``` `` can trigger CodeQL alerts. *Mitigation:* Implement `stripSystemReminders` and `stripFencedCode` with linear `indexOf` loops and verify via `node scripts/codeql-preflight.js`.
3. **False positives from `tool_result` reminders, subagent entries, or casual "no plan:" prose:** *Mitigation:* `inspectTranscriptSinceHumanPrompt()` ignores `isMeta`/`isSidechain` entries and `tool_result`-only user messages; `hasStatedPlanInText()` strips matched reminders/code blocks and requires a line-anchored plan heading/prefix or planning-intent lead-in.
4. **Stale `PLAN.md` & non-Claude harness `transcript_path` gaps:** An uncompleted `PLAN.md` left in `cwd` from an earlier task suppresses TG-14 until marked `COMPLETE`/`DONE`/`CLOSED` or removed; harnesses that omit `transcript_path` and `assistant_text` cannot supply `turnAnchor` resets or transcript plan signals and rely on `PLAN.md`, edited plan artifacts, or `THUMBGATE_PLAN_MIN_FILES`.
5. **Cross-session contamination & unbounded growth:** *Mitigation:* Sessionless calls (`sessionKeyOf() === ''`) never touch disk; ledger prunes sessions older than 7 days and caps at 100 sessions / 100 files per session.

## Accepted Trade-offs

* **Tail-bounded (`262144` bytes) transcript scan:** Reading at most the last 256 KiB bounds `PreToolUse` transcript parsing to `O(transcriptMaxBytes)` plus one `withJsonStore` lock cycle. When >256 KiB of `tool_result` entries push the human prompt out of the tail, `turnAnchor` resolves to `''` and existing `prior.turnAnchor` / `prior.planConfirmed` / `prior.files` state is preserved instead of resetting mid-task.
* **Calls deferred on `ask` (`verdictRank === 2`) are not counted:** Because `PreToolUse` does not re-fire if a user approves an `ask` prompt in the host UI, deferred edits are skipped rather than speculatively recorded.
* **Fail-open on lock contention or I/O error:** Consistent with `gate-check-core.js` so a busy (>5 concurrent writers / >150ms) or read-only filesystem never blocks an engineer's edit.

## Detailed Implementation Plan

### Phase 1: Core `evaluatePlanThenExecute` in `scripts/plan-gate.js`
1. Import `node:crypto`, `node:os`, `withJsonStore` from `./file-ledger-lock`, and `canonicalizeToolCall` from `./harness-tool-names`.
2. Add `WRITE_EDIT_TOOLS`, `PLAN_TOOL_NAMES`, `PLAN_THEN_EXECUTE_DEFAULTS`, `TERMINAL_PLAN_STATUSES`, linear `stripDelimitedBlocks`/`stripSystemReminders`/`stripFencedCode`, `extractEditedFiles` (including `toolInput.file_paths`), `sessionKeyOf` (with `agent_id` isolation and `'unknown'` skipping), `hasRepoPlanFile` (handling `COMPLETE`/`DONE`/`CLOSED`), `hasStatedPlanInText`, `readTranscriptTail` (raw `Buffer` `0x0a` scan), `extractHumanPromptText` (`entry.message ?? entry`, ignoring `isMeta`/`isSidechain`/`tool_result`), `inspectTranscriptSinceHumanPrompt`, `readPlanLedger`, `prunePlanSessions`, `formatPlanWarningMessage`, and `evaluatePlanThenExecute`.
3. Export all new functions/constants from `scripts/plan-gate.js` while keeping `validatePlan`, `evaluatePlanGate`, and the CLI `run()` unchanged.

### Phase 2: Gate Integration, Docs & Packaging
1. In `scripts/gate-check-core.js`, invoke `evaluatePlanThenExecute(input, { env })` inside `evaluateGateCheck()` when `(!options.budgetState || !options.budgetState.timedOut) && verdictRank(out) <= 1`, merging any warning with `forCodex(withWarnings(out, [planEval.message]), input)`.
2. Document the `Plan before 3+ file edits` row in `docs/guides/anti-babysitting-gates.md` (explicitly noting warn-only default-on behavior).
3. Add `.changeset/tg-14-plan-then-execute.md` (patch changeset for `thumbgate`) and generate one package-budget receipt via `node tests/helpers/package-budget.js receipt --reason "..."` under `tests/package-budget/receipts/`.

### Phase 3: Tests & Verification
1. Add unit and `evaluateGateCheck` integration tests in `tests/plan-gate.test.js` covering:
   - 1–2 file edits silent; 3rd file warns once; 4th–5th silent; 6th re-warns.
   - `MultiEdit` and `apply_patch` (`file_paths` with explicit `cwd`) touching 3+ files in one call.
   - Suppression via active `PLAN.md` (and non-suppression when `## Status: COMPLETE`/`DONE`/`CLOSED`), edited plan/design artifact (plus mixed `MultiEdit`), transcript planning tools (`TodoWrite`, `TaskCreate`, `update_plan`, `update_steps`) inside nested `entry.message` and ignoring `isSidechain`, inline/transcript stated plan text (and non-suppression from `No plan:`, `<system-reminder>`, or fenced code, plus unclosed tag/fence resilience).
   - `turnAnchor` reset across new human prompts; preserving state when >256 KiB tail lacks a human prompt; `agent_id` session isolation; ignoring `tool_result`-only user entries.
   - Corrupt ledger JSON self-healing, `options.dryRun` read-only mode, opt-out (`THUMBGATE_PLAN_THEN_EXECUTE=off`), custom threshold (`THUMBGATE_PLAN_MIN_FILES=4`), sessionless isolation, and end-to-end `evaluateGateCheck()` test (including `ask`/`deny` non-mutation and Codex formatting).
2. Run `node --test tests/plan-gate.test.js tests/coderabbit-patterns.test.js tests/design-review-gate.test.js tests/package-boundary.test.js tests/public-bundle-ratchet.test.js tests/public-core-boundary.test.js`, `node scripts/docs-reference-check.js`, `node scripts/codeql-preflight.js --base origin/main --head HEAD`, `node scripts/changeset-check.js --base origin/main`, and `node scripts/design-review-gate.js check --base origin/main`.

## Files

* `scripts/plan-gate.js` (Modify) — implement and export `evaluatePlanThenExecute()` and supporting helpers.
* `scripts/gate-check-core.js` (Modify) — invoke `evaluatePlanThenExecute()` inside `evaluateGateCheck()` when `!timedOut && verdictRank(out) <= 1`.
* `docs/guides/anti-babysitting-gates.md` (Modify) — document the `Plan before 3+ file edits` check.
* `tests/plan-gate.test.js` (Modify) — add TG-14 unit and `evaluateGateCheck` integration tests.
* `tests/package-budget/receipts/*.json` (Create) — package-budget receipt covering the byte delta in `scripts/plan-gate.js` and `scripts/gate-check-core.js`.
* `.changeset/tg-14-plan-then-execute.md` (Create) — patch changeset for `thumbgate`.
* `docs/designs/2026-12-31-tg-14-plan-then-execute.md` (Create) — this design doc.
* `docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/concepts_brief.md` (Create) — Elephant brainstorm brief.
* `docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/comprehension.md` (Create) — Comprehension Goldfish review report.
* `docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/adversarial.md` (Create) — Design Critic Goldfish review report.
* `docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/readiness.md` (Create) — Implementation Readiness Goldfish review report.

<!-- design-review
verdict: GO
doc_sha256: 1cfcb9fe1047eb8dbc7bbdcfccc8d4de177ce09b497814337f659a45a4d21fe8
author_run: 03617440-b7c7-4e81-b693-951dd5be8743
stamped_at: 2026-12-31T12:17:16Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/comprehension.md
report_sha256 comprehension: e61396386dd2ab266a3b4eaba8b9ec09d1c40d520c76fb014096b4e2e3a1b33f
review adversarial: docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/adversarial.md
report_sha256 adversarial: 7ed34f30e646b4ce039e9994ce8788e4f58c24794ace96072ec3177f189202c3
review readiness: docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/readiness.md
report_sha256 readiness: 5644422a605dea129d76cbd17de5370285abe11cb5c6cde0cb74ad67e0b87950
-->
