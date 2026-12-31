# TG-14: Plan-Then-Execute Check (Warn on 3+ File Task Without Stated Plan)

* **Author:** Antigravity (`03617440-b7c7-4e81-b693-951dd5be8743`)
* **Status:** Proposed
* **Date:** 2026-12-31
* **Task Board:** TG-14 (concept borrowed from `obra/superpowers` v7.1.0, MIT license, adapted without copying text; replaces closed PR #6755 rebased cleanly on `main`)

--------------------------------------------------------------------------------

## Overview

ThumbGate is a `PreToolUse` enforcement firewall for AI coding agents. Its existing planning module, `scripts/plan-gate.js`, provides static `PLAN.md` validation (`validatePlan()`) and an opt-in `THUMBGATE_PLAN_GATE=1` check (`evaluatePlanGate()`) inside `scripts/gates-engine.js` that warns whenever `PLAN.md` is missing—even on a single-file edit. Because warning on every 1–2 file edit is noisy, `THUMBGATE_PLAN_GATE` stays off by default.

TG-14 adds a low-friction "plan-then-execute" check (`evaluatePlanThenExecute()`) in `scripts/plan-gate.js` and invokes it from `scripts/hook-pre-tool-use.js`: it tracks distinct files modified in the current task and warns via `PreToolUse` `hookSpecificOutput.additionalContext` when a task reaches 3 or more distinct files with no stated plan, asking the agent for a short 2–5 step plan before continuing.

## Problem

Field reports show rework spikes when coding agents jump directly into multi-file edits without stating a short plan first:
1. Requiring a heavyweight `PLAN.md` file on every 1-file edit (`evaluatePlanGate()`) adds friction to routine fixes, so runtime plan enforcement remains disabled by default.
2. `scripts/hook-pre-tool-use.js` (the plugin `PreToolUse` hook invoked before every tool call) has no lightweight check that warns when a task crosses the 3-file boundary without a stated plan in `PLAN.md`, edited plan artifacts, planning tool calls, or assistant text.
3. Parallel `Edit`/`Write` tool calls issued in the same turn can race on naive read-modify-write JSON files if evaluation and persistence are split across unlocked phases, and separate tasks within one long session can bleed together unless anchored to the latest human prompt.

## Goals

* Track distinct modified file paths per `(session_id, cwd, turnAnchor)` task across `Edit`, `Write`, `MultiEdit`, and `NotebookEdit`, including harness-canonicalized equivalents (`edit_file`, `write_file`, `replace_in_file`, `apply_patch`, etc.) normalized via `canonicalizeToolCall()` in `scripts/harness-tool-names.js`.
* Warn (never hard-block) via `hookSpecificOutput.additionalContext` (`[THUMBGATE:plan-then-execute]`) when a task reaches `minFiles` (default `3`, configurable via `THUMBGATE_PLAN_MIN_FILES >= 2`) with no stated plan, and re-warn only every `+3` additional unplanned files (`rewarnStep = 3`).
* Detect stated plans from four low-friction signals:
  1. Non-empty, non-`COMPLETE` `PLAN.md` or `plan.md` in `cwd`.
  2. A plan or design artifact path edited in the current task (`PLAN.md`, `plan.md`, `prd.md`, `implementation-plan.md`, `implementation_plan.md`, `docs/plans/*.md`, `docs/designs/*.md`, or `.thumbgate/plans/*.md`).
  3. A planning tool call (`TodoWrite`, `TaskCreate`, `update_plan`, `update_steps`, `EnterPlanMode`, `ExitPlanMode`) in `transcript_path` since the latest human prompt.
  4. An explicit plan heading/prefix (`Plan:`, `## Implementation Plan`, `Approach:`, `Steps:`) or an explicit planning-intent lead-in followed by 2+ structured step lines in assistant text since the latest human prompt (with `<system-reminder>` blocks and fenced code blocks stripped via linear `indexOf` scanning).
* Execute read, transition, and write atomically inside `withJsonStore` (`scripts/file-ledger-lock.js`) after downstream blocking/approval checks pass, eliminating parallel tool-call races and preventing denied or ask-deferred calls from mutating the ledger.
* Keep package budget balanced via a single receipt file under `tests/package-budget/receipts/`.

## Non-Goals

* Hard-blocking edits by default (TG-14 is strictly warn-only; opt out via `THUMBGATE_PLAN_THEN_EXECUTE=off|0|false|no`).
* Replacing or altering `validatePlan()` or `evaluatePlanGate()` when `THUMBGATE_PLAN_GATE=1`.
* Adding a new `PreToolUse` process entry to `hooks/hooks.json` or `.claude/settings.json` (running inside `scripts/hook-pre-tool-use.js` avoids an extra Node.js cold-start per tool call).
* Gating MCP-only harnesses or tools that never enter `scripts/hook-pre-tool-use.js`.

## Critical User Journeys (CUJs)

### CUJ 1: Small 1–2 file fix stays silent

* **Given**: A session with no active `PLAN.md` and no stated plan in the transcript.
* **When**: The agent edits 1 or 2 distinct files (`Edit` on `a.js`, `Write` on `b.js`).
* **Then**: `evaluatePlanThenExecute()` records both files under `(session_id, cwd, turnAnchor)` and emits no warning (`warn: false`).

### CUJ 2: Unplanned 3rd distinct file triggers a single warning, re-warns every +3 files

* **Given**: A session with 2 previously edited files (`a.js`, `b.js`) and no stated plan.
* **When**: The agent edits a 3rd distinct file `c.js` (or sends a `MultiEdit` / `apply_patch` touching 3+ files in one call).
* **Then**: `evaluatePlanThenExecute()` sets `warn: true`, updates `lastWarnedCount = 3` (or current count), and `scripts/hook-pre-tool-use.js` appends the `<system-reminder>` warning to `hookSpecificOutput.additionalContext` while still allowing the edit. Editing `a.js` again or adding a 4th/5th file stays silent until the 6th distinct unplanned file.

### CUJ 3: Stated plan via planning tool, transcript text, `PLAN.md`, or edited design doc suppresses warnings

* **Given**: A session editing 3+ files where the agent either called `TodoWrite`/`TaskCreate`/`update_plan`/`update_steps`/`EnterPlanMode`/`ExitPlanMode`, wrote an explicit plan heading/lead-in in assistant text since the latest human prompt, has an active non-`COMPLETE` `PLAN.md`, or edits a plan/design doc in `docs/plans/` or `docs/designs/`.
* **When**: The 3rd+ file is edited.
* **Then**: `planConfirmed` is latched to `true` for the current `turnAnchor` and `warn: false` is returned.

### CUJ 4: New human prompt resets task counter

* **Given**: A session where the prior human prompt's task already touched 3+ files or confirmed a plan.
* **When**: A new human prompt appears in `transcript_path` (producing a new `turnAnchor`), followed by 1 edit.
* **Then**: `evaluatePlanThenExecute()` resets `files`, `planArtifactWritten`, `planConfirmed`, and `lastWarnedCount`, starting the new task cleanly at count `1` (`warn: false`).

## Technical Plan (Architecture)

```text
PreToolUse (stdin)
  -> scripts/hook-pre-tool-use.js
     1. canonicalizeToolCall() -> Edit | Write | MultiEdit | NotebookEdit
     2. hardFloor / settingsOnlyFloor / financialAuthorization / !pendingAsk
     3. require('./plan-gate').evaluatePlanThenExecute(payload)
        |-- disabled or non-edit or 0 files -> return { warn: false }
        |-- inspectTranscriptSinceHumanPrompt(transcript_path, 256 KiB tail)
        |-- hasStatedPlanInText(assistant_text || last_assistant_message)
        +-- withJsonStore(ledgerFile) [lock + atomic 0o600 write]
              |-- prune sessions > 7d, cap 100 sessions
              |-- reset on changed turnAnchor
              |-- detect plan artifact / repo PLAN.md / transcript / inline plan
              +-- if !stated && count >= minFiles && (lastWarnedCount === 0 || count >= lastWarnedCount + 3)
                    -> warn: true, additionalContext += [THUMBGATE:plan-then-execute]
```

### Key Helpers & Contracts (`scripts/plan-gate.js`)

* **Constants:**
  * `WRITE_EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])`
  * `PLAN_TOOL_NAMES = new Set(['TodoWrite', 'TaskCreate', 'update_plan', 'update_steps', 'EnterPlanMode', 'ExitPlanMode'])`
  * `PLAN_THEN_EXECUTE_DEFAULTS = Object.freeze({ minFiles: 3, maxFilesPerSession: 100, maxSessions: 100, ttlDays: 7, transcriptMaxBytes: 262144, rewarnStep: 3 })`
* **Configuration & Path Helpers:**
  * `isPlanThenExecuteEnabled(env)`: returns `false` only when `THUMBGATE_PLAN_THEN_EXECUTE` trimmed lowercase is in `['off', '0', 'false', 'no']`.
  * `resolveMinFiles(options, env)`: reads `options.minFiles ?? env.THUMBGATE_PLAN_MIN_FILES`; returns integer if `Number.isInteger(n) && n >= 2`, else `3`.
  * `planThenExecuteLedgerPath(options, env)`: returns `env.THUMBGATE_PLAN_LEDGER_FILE` if set, else `path.join(env.HOME || env.USERPROFILE || os.homedir(), '.thumbgate', 'plan-then-execute.json')`.
  * `isPlanArtifactPath(filePath, cwd)`: returns `true` if basename matches `/^(?:plan|prd|implementation[-_]?plan)\.md$/i` or relative/input path matches `/(?:^|\/)(?:docs\/(?:plans|designs)|\.thumbgate\/plans)\/[^/]+\.md$/i`.
  * `extractEditedFiles(toolName, toolInput, cwd)`: collects unique `path.resolve(cwd, raw)` paths from single-path keys (`file_path`, `notebook_path`, `target_file`, `filePath`, `path`), array `toolInput.file_paths` (emitted by `canonicalizeToolCall('apply_patch', ...)`), and `toolInput.edits[*].{file_path,path,target_file,filePath}`.
  * `sessionKeyOf(payload, cwd)`: reads `payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId`; returns `''` if empty or `'unknown'`, else `${sid}::${path.resolve(cwd)}`.
* **Linear Stripping & Plan Detection Helpers:**
  * `stripSystemReminders(text)`: linear case-insensitive `indexOf` loop removing `<system-reminder>...</system-reminder>` blocks (if an opening tag has no closing tag, strips to end of string), avoiding regex tag-filter or polynomial-ReDoS alerts.
  * `stripFencedCode(text)`: linear `indexOf` loop removing `` ```...``` `` blocks (if an opening fence has no closing fence, strips to end of string).
  * `hasRepoPlanFile(cwd, options)`: if `options.checkRepoPlan === false`, returns `false`. Checks `PLAN.md` and `plan.md` in `cwd`; returns `true` only if non-empty, `getStatus(content) !== 'COMPLETE'`, and not matching `/^\s*\*{0,2}status\*{0,2}\s*:\s*complete\b/im`.
  * `hasStatedPlanInText(text)`: applies `stripSystemReminders` then `stripFencedCode`, then checks for:
    1. Explicit plan heading (`^\s*#{1,4}\s*(?:short\s+|implementation\s+)?(?:plan|approach|steps)\b`) with `>= 8` non-whitespace chars on the next non-empty line, OR prefix (`(?:my\s+|short\s+|implementation\s+)?(?:plan|approach|steps)\s*:`) with `>= 8` non-whitespace chars after `:` or on the next non-empty line.
    2. Explicit planning-intent lead-in (`here's / here is a/the/my (short) plan`, `I'll / I will proceed/implement/update/make these changes ...`, `steps to fix`) followed by 2+ numbered or bulleted step lines (`>= 6` chars each).
  * `readTranscriptTail(transcriptPath, maxBytes)`: reads up to the last `maxBytes` (`262144`) via `fs.openSync`/`fs.fstatSync`/`fs.readSync`; if `rawOffset > 0`, advances past the first `\n` so no partial leading JSONL line is parsed.
  * `extractHumanPromptText(entry)`: treats `entry` with `isMeta !== true` and role `'user'` as a human prompt boundary only when `content` is a non-empty string after `stripSystemReminders()` or an array containing at least one non-`tool_result` block with non-empty text (or non-text media block -> `'[non-text-prompt]'`).
  * `inspectTranscriptSinceHumanPrompt(transcriptPath, maxBytes)`: scans tail lines in reverse until the first human prompt boundary, checks assistant `tool_use` blocks against `PLAN_TOOL_NAMES` and assistant `text` blocks via `hasStatedPlanInText()`, and sets `turnAnchor` to the 16-char SHA-256 hex digest of `${entry.uuid || entry.timestamp || absLineOffset}::${promptText}`.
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
* **Atomic Locked Evaluation `evaluatePlanThenExecute(payload = {}, options = {})`:**
  1. Return early (`warn: false`) if disabled, `!WRITE_EDIT_TOOLS.has(toolName)`, or `files.length === 0`.
  2. Inspect transcript tail and inline assistant text once.
  3. Under `withJsonStore(ledgerFile, ...)` (or in-memory preview when `options.dryRun === true` or `key === ''`): prune stale/excess sessions, reset on `turnAnchor` change, record `planArtifactWritten` or merge unique `files` (cap `100`), check `stated`, and warn + update `lastWarnedCount` if `!stated && projectedFiles.length >= cfg.minFiles && (lastWarnedCount === 0 || projectedFiles.length >= lastWarnedCount + cfg.rewarnStep)`.
  4. Wrap evaluation and `withJsonStore` in `try/catch` to fail open.

### Hook Integration (`scripts/hook-pre-tool-use.js`)

Invoke `require('./plan-gate').evaluatePlanThenExecute(...)` inside `main()` only when `!pendingAsk && ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(toolName)`, right after `observedEval` and before `contextParts` emission:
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
Update the top header comment in `scripts/hook-pre-tool-use.js` with item `6.` describing this behavior.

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
* **Reason for Rejection:** Rejected by author — single-phase atomic execution inside `withJsonStore` after `!pendingAsk` and `finalizeFinancialAuthorization()` is race-free.

## Risks, Performance Limits & Mitigations

1. **Parallel `Edit`/`Write` race conditions:** Two parallel edits in one turn could lose a file count under naive read/write. *Mitigation:* All read-modify-write transitions run inside `withJsonStore` (`scripts/file-ledger-lock.js`, `waitForWriter: true`, `0o600` temp file + `renameSync`).
2. **CodeQL polynomial-ReDoS / HTML tag filter alerts:** Regexes matching `<system-reminder>[\s\S]*?</system-reminder>` or `` ```[\s\S]*?``` `` can trigger CodeQL alerts. *Mitigation:* Implement `stripSystemReminders` and `stripFencedCode` with linear `indexOf` loops and verify via `node scripts/codeql-preflight.js`.
3. **False positives from `tool_result` reminders or bulleted error logs:** *Mitigation:* `inspectTranscriptSinceHumanPrompt()` ignores `isMeta` entries and `tool_result`-only user messages; `hasStatedPlanInText()` strips reminders/code blocks and requires an explicit plan heading or planning-intent lead-in.
4. **Cross-session contamination & unbounded growth:** *Mitigation:* Sessionless calls (`sessionKeyOf() === ''`) never touch disk; ledger prunes sessions older than 7 days and caps at 100 sessions / 100 files per session.
5. **Latency & lock contention:** Non-edit calls exit after `WRITE_EDIT_TOOLS` check (`< 0.1ms`); edit calls read at most 256 KiB from transcript tail and fail open on lock contention or I/O error.

## Detailed Implementation Plan

### Phase 1: Core `evaluatePlanThenExecute` in `scripts/plan-gate.js`
1. Import `node:crypto`, `node:os`, `withJsonStore` from `./file-ledger-lock`, and `canonicalizeToolCall` from `./harness-tool-names`.
2. Add `WRITE_EDIT_TOOLS`, `PLAN_TOOL_NAMES`, `PLAN_THEN_EXECUTE_DEFAULTS`, linear `stripSystemReminders`/`stripFencedCode`, `extractEditedFiles` (including `toolInput.file_paths`), `hasRepoPlanFile`, `hasStatedPlanInText`, `readTranscriptTail`, `extractHumanPromptText`, `inspectTranscriptSinceHumanPrompt`, `prunePlanSessions`, `formatPlanWarningMessage`, and `evaluatePlanThenExecute`.
3. Export all new functions/constants from `scripts/plan-gate.js` while keeping `validatePlan`, `evaluatePlanGate`, and the CLI `run()` unchanged.

### Phase 2: Hook Wiring & Documentation
1. Wire `evaluatePlanThenExecute` into `scripts/hook-pre-tool-use.js` after `observedEval` when `!pendingAsk` and `WRITE_EDIT_TOOLS.has(toolName)`, pushing `planEval.message` into `contextParts`.
2. Document the `Plan before 3+ file edits` row in `docs/guides/anti-babysitting-gates.md`.
3. Add `.changeset/tg-14-plan-then-execute.md` and generate one package-budget receipt via `node tests/helpers/package-budget.js receipt` for the size increase in `scripts/plan-gate.js` and `scripts/hook-pre-tool-use.js`.

### Phase 3: Tests & Verification
1. Add comprehensive unit and hook integration tests in `tests/plan-gate.test.js` covering:
   - 1–2 file edits silent; 3rd file warns once; 4th–5th silent; 6th re-warns.
   - `MultiEdit` and `apply_patch` (`file_paths`) touching 3+ files in one call.
   - Suppression via `PLAN.md` (and non-suppression when `Status: COMPLETE`), edited plan/design artifact, transcript planning tools (`TodoWrite`, `TaskCreate`, `update_plan`, `update_steps`), inline/transcript stated plan text (and non-suppression from `<system-reminder>` or fenced code).
   - `turnAnchor` reset across new human prompts; ignoring `tool_result`-only user entries.
   - Opt-out (`THUMBGATE_PLAN_THEN_EXECUTE=off`), custom threshold (`THUMBGATE_PLAN_MIN_FILES=4`), sessionless isolation, and end-to-end `scripts/hook-pre-tool-use.js` stdin/stdout `additionalContext` test (including `pendingAsk` non-mutation).
2. Run `node --test tests/plan-gate.test.js tests/coderabbit-patterns.test.js tests/design-review-gate.test.js tests/hook-settings-only-floor.test.js tests/package-boundary.test.js tests/public-bundle-ratchet.test.js tests/public-core-boundary.test.js`, `node scripts/docs-reference-check.js`, `node scripts/codeql-preflight.js --base origin/main --head HEAD`, `node scripts/changeset-check.js --base origin/main`, and `node scripts/design-review-gate.js check --base origin/main`.

## Files

* `scripts/plan-gate.js` (Modify) — implement and export `evaluatePlanThenExecute()` and supporting helpers.
* `scripts/hook-pre-tool-use.js` (Modify) — invoke `evaluatePlanThenExecute()` on `Edit`/`Write`/`MultiEdit`/`NotebookEdit` when `!pendingAsk` and append warning to `contextParts`.
* `docs/guides/anti-babysitting-gates.md` (Modify) — document the `Plan before 3+ file edits` check.
* `tests/plan-gate.test.js` (Modify) — add TG-14 unit and hook integration tests.
* `tests/package-budget/receipts/*.json` (Create) — package-budget receipt covering the byte delta in `scripts/plan-gate.js` and `scripts/hook-pre-tool-use.js`.
* `.changeset/tg-14-plan-then-execute.md` (Create) — patch changeset for `thumbgate`.
* `docs/designs/2026-12-31-tg-14-plan-then-execute.md` (Create) — this design doc.
* `docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/concepts_brief.md` (Create) — Elephant brainstorm brief.
* `docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/comprehension.md` (Create) — Comprehension Goldfish review report.
* `docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/adversarial.md` (Create) — Design Critic Goldfish review report.
* `docs/designs/reviews/2026-12-31-tg-14-plan-then-execute/readiness.md` (Create) — Implementation Readiness Goldfish review report.
