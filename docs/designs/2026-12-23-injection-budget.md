# Per-Call Lesson Injection Budget & Compaction Quiet Mode

## Problem

ThumbGate injects prior lessons (records created from prior user thumbs-down mistakes or thumbs-up successes) before tool calls (`PreToolUse`) and session summaries on `SessionStart`. Two context-budget leaks degrade agent signal-to-noise:

1. **Per-call lesson bloat and weak command ranking on `PreToolUse`:**
   - `scripts/lesson-hook-relevance.js` allows `MAX_INJECTED_LESSONS = 2` and `MAX_INJECTED_TOKENS = 150` (~600 characters), `scripts/action-lesson-filter.js` allows `MAX_LESSONS_PER_CALL = 2`, and `scripts/session-context-dedupe.js` sets `DEFAULT_MAX_INJECTION_BYTES = 600`.
   - When multiple lessons match a command by general word overlap (without hitting the 17-word `COMMAND_TERMS` allowlist such as `push`, `merge`, `deploy`, `curl`, `health`), `lessonMatchScore` previously returned a flat `1` for every matching lesson instead of ranking by actual command/word overlap. In addition, `formatNegativeLessonContext` in `scripts/gates-engine.js` did not re-rank filtered mistake ("negative") lessons by command match score, and `lessonBlob` omitted `lesson.title` whenever `whatToChange` or `content` was present.
   - In `scripts/session-context-dedupe.js`, `enforceInjectionBudget` broke out on the first overflowing line without truncating it when a header line was already kept—emitting a bare orphan header with zero lesson text—and sliced strings by UTF-16 code units while counting UTF-8 bytes, risking split surrogate pairs on 4-byte Unicode characters.
2. **Repeated banners after conversation compaction on `SessionStart`:**
   - When Claude Code compacts a long conversation into a summary, it runs `SessionStart` with `{"source": "compact", "session_id": "..."}` on `stdin`.
   - `bin/cli.js` (`sessionStart()`) previously computed the daily self-review line (`scripts/self-improve.js`, summarizing a daily `snapshot` of repeat-miss rate and proposed gate changes) *before* reading `stdin`, so `ThumbGate daily self-review:` was re-printed on every compaction.
   - `scripts/passive-learn.js` generates "foresight" lines—up to 3 historical predictions of recurring tool failures, human overrides, or thumbs-downs across past sessions in the same project, retired after 5 `startup` displays tracked in `shown.json`. On `source === 'compact'`, `foresightLines` still emitted those lines without incrementing `shown.json`, so foresight re-printed on every compaction indefinitely.

### Non-Goals and Scope Boundaries

- **PR #6842 coordination:** Open PR #6842 filters read-only probe commands (`TRIVIAL_PROBE_COMMANDS`) out of foresight generation (`buildForesight` and `visibleEntries`) in `scripts/passive-learn.js`. This design does not touch those functions or duplicate probe filtering.
- **Other active workstreams (explicitly untouched):** admin overrides, thumbs-down hold matching/release, read-only command denies, lesson-vs-gate conflict resolution, and thumbs-up auto-approval.
- **Prompt-level lesson injection:** `UserPromptSubmit` (`scripts/prompt-lessons.js`) runs once per user prompt (not per tool call) and stays governed by `scripts/context-budget.js` (`SESSION_CAP = 24000`, `CALL_CAP = 1200`), keeping existing prompt-level tests intact.
- **Safety-critical compaction carryover:** Post-compaction carryover of lessons already shown in the session (`scripts/compaction-carryover.js`, tested under ticket `TG-16` in `tests/compaction-carryover.test.js`), active hard-block rules loaded from repo-root `gate-program.md`, and session resets for `context-budget`, `session-context-dedupe`, and `lesson-hook-relevance` remain active on `compact`.

## Proposed Design

### End-to-End `PreToolUse` Call Flow & Cross-Hook Coordination

Claude Code's `hooks/hooks.json` registers two `PreToolUse` commands that Claude Code executes **in parallel** on a single tool call: Hook 1 (`scripts/hook-pre-tool-use.js`) and Hook 2 (`bin/cli.js gate-check --defer-financial`, which delegates to `scripts/gate-check-core.js` -> `scripts/gates-engine.js`). Both default `THUMBGATE_HOOK_LESSONS` to off (lessons normally inject once per user prompt via `UserPromptSubmit`), and all three entrypoints (`hook-pre-tool-use.js`, `gate-check-core.js`, `gates-engine.js`) parse `THUMBGATE_HOOK_LESSONS` identically (`1`, `true`, `yes`, `on`, case-insensitive). When per-call lessons are enabled (or via direct engine calls), both hooks coordinate on three shared mechanisms so **a single tool call emits at most 1 lesson and <= 300 UTF-8 bytes (strictly <= 300 characters) for its injected lesson/context block across both hooks combined, with zero parallel race** (co-occurring non-blocking gate warnings such as `token-shunt` or `[GATE:...] WARNING` remain outside the lesson block budget):

1. **Single-owner lesson display when paired (`pairedWithGateCheck()`):** When `hook-pre-tool-use.js` runs paired with `gate-check` (via `hooks/hooks.json` where `CLAUDE_PLUGIN_ROOT` matches the plugin root, `--with-gate-check`, or `THUMBGATE_HOOK_PAIRED=1`), Hook 1 delegates lesson display exclusively to `gate-check` (Hook 2) and skips lesson retrieval altogether unless `THUMBGATE_HOOKS_ENFORCE` is enabled (in which case Hook 1 retrieves lessons solely to evaluate `maybeBlockOnRisk(allMatched)`). Because only one hook emits lessons under parallel execution, there is no read-modify-write TOCTOU race between parallel hooks for double injection. When Hook 1 runs standalone (not paired with `gate-check`), Hook 1 itself enforces the `<= 1` lesson / `<= 300` UTF-8 bytes cap.
2. **Unified session key (`scripts/session-key.js` -> `resolveSessionKey(input, { env })`):** Hook 1 (`hook-pre-tool-use.js`), Hook 2 (`lessonSessionId`, `combineWithSessionDedupe`, `gate-check-core.js`), and `session-start` (`bin/cli.js`) all derive `sessionId` through `resolveSessionKey` (reading `session_id`, `sessionId`, `conversation_id`, `conversationId`, `session.id`, all 6 host env vars `CLAUDE_SESSION_ID` / `CLAUDE_CODE_SESSION_ID` / `CODEX_SESSION_ID` / `CURSOR_SESSION_ID` / `CURSOR_TRACE_ID` / `THUMBGATE_SESSION_ID`, or the stable `anon-<hash>-<n>` key) so cross-hook dedupe and compaction resets agree on every host.
3. **Cross-store sync between `UserPromptSubmit` (`context-budget.json`) and `PreToolUse` (`seenStorePath`):** `scripts/prompt-lessons.js` marks prompt-shown lessons in `seenStorePath` (`<tmpdir>/thumbgate-lesson-inject/<sessionId>.json`, written via temp-file + `renameSync` with `0o700`/`0o600`), and `scripts/context-budget.js` returns `seenDropped` whenever `budgetText`/`applyContextBudget` drops a lesson because it was already recorded in `context-budget.json`. On non-refusal calls, both `gate-check-core.js` and standalone `hook-pre-tool-use.js` sync `seenDropped > 0` into `seenStorePath` (without setting `_calls[toolUseId]`), preventing head-of-line starvation where an already-shown top lesson would otherwise keep hiding remaining unseen lessons on follow-up calls.

```text
PreToolUse Hook 1: scripts/hook-pre-tool-use.js
  hookSessionId = session-key.resolveSessionKey(input)
  hookToolUseId = input.tool_use_id || input.toolUseId || ''
  paired = pairedWithGateCheck()
  needHookLessons = isTrueEnv(THUMBGATE_HOOK_LESSONS) && (!paired || isTrueEnv(THUMBGATE_HOOKS_ENFORCE))
  retrieveLessons() [only when needHookLessons]
    -> rankInjectableLessons(..., { sessionId: hookSessionId, record: false })
       returns { selected (<= 1 unseen), remaining (other unseen), allMatched (seen + unseen) }
    -> maybeBlockOnRisk(allMatched)   [enforcement sees ALL matched lessons, including seen ones]
    -> downstream gates (token-shunt, model-distress, siren, schema, vulnerability, financial)
    -> if lessons.length > 0 && !paired:
         formatInjectableReminder(selected, { remainingCount })  [<= 300 UTF-8 bytes, honors THUMBGATE_MAX_INJECTION_BYTES]
         -> { text, seenDropped } = context-budget.budgetText(..., { sessionId: hookSessionId })
         -> if text && !pendingAsk:
              markLessonsSeen(selected, { sessionId: hookSessionId, toolUseId: hookToolUseId })
            else if seenDropped > 0 && !pendingAsk:
              markLessonsSeen(selected, { sessionId: hookSessionId })

PreToolUse Hook 2: bin/cli.js gate-check -> scripts/gate-check-core.js -> scripts/gates-engine.js
  alreadyInjectedForCall = hooksLessonsOn && hasCallInjectedLesson({ sessionId: resolvedSid, toolUseId })
  1. lessonContext     = alreadyInjectedForCall ? null : formatNegativeLessonContext()
                         [sorted by precomputed lessonMatchScore, record: false,
                          takeUnseenLessonsWithRemaining(max: 1), reserves room for (+N more)]
  2. recentContext     = alreadyInjectedForCall ? null : buildRecentCorrectiveActionsContext()
                         [last 24h mistakes]
  3. behavioralContext = alreadyInjectedForCall ? null : buildBehavioralContext()
                         [recurring failure rules]
  4. designContext     = buildDesignSelfCorrectionContext()  [optional UI/CSS self-correction]
  5. combineWithSessionDedupe(input, lessonContext, recentContext, behavioralContext, designContext, { env })
       -> sessionId = session-key.resolveSessionKey(input, { env })
       -> action-lesson-filter.capLessonBlocks([lessonContext, recentContext, behavioralContext], max = 1)
          (precedence: lessonContext > recentContext > behavioralContext; at most 1 bullet survives)
       -> staticContext  = mergeContextStrings(recentContext, behavioralContext)
       -> injectedStatic = session-context-dedupe.dedupeSessionContext(sessionId, staticContext)
       -> rawAfter       = mergeContextStrings(lessonContext, injectedStatic, designContext)
       -> after          = session-context-dedupe.enforceInjectionBudget(rawAfter, maxBytes = 300)
  6. gate-check-core.js runs withBaseline, strictWarningsAsk, withPersonOverrides,
     warn-budget, context-budget.applyContextBudget (tracking seenDropped), and Promise.race timeout check.
  7. commitEmittedLessons(): ONLY when not timed out and not a refusal (block/deny/ask):
     - if lesson survived (header '[ThumbGate] Past mistakes' or lesson snippet present in additionalContext)
       -> markLessonsSeen(pendingSeen, { sessionId, toolUseId })
     - else if budgetMeta.seenDropped > 0
       -> markLessonsSeen(pendingSeen, { sessionId })  [prevents head-of-line starvation]
```

### 1. At Most One Command-Ranked Lesson Per Tool Call (<= 300 Characters)

- **Hard cap constants (aligned on UTF-8 bytes across both hooks):**
  - `scripts/lesson-hook-relevance.js`: `MAX_INJECTED_LESSONS = 1`, `MAX_INJECTED_CHARS = 300`, `MAX_INJECTED_TOKENS = 75` (`Math.floor(300 / 4)`). Both `formatInjectableReminder` and `rankInjectableLessons` enforce the cap in UTF-8 bytes (honoring `THUMBGATE_MAX_INJECTION_BYTES` as the default override when `options.maxChars` is not passed), matching Hook 2's exact unit and env escape hatch.
  - `scripts/action-lesson-filter.js`: `MAX_LESSONS_PER_CALL = 1`.
  - `scripts/session-context-dedupe.js`: `DEFAULT_MAX_INJECTION_BYTES = 300` (overridable via `THUMBGATE_MAX_INJECTION_BYTES`). Because UTF-8 byte length is always `>=` UTF-16 `.length`, `<= 300` UTF-8 bytes strictly guarantees `<= 300` characters on both hooks.
- **Definitions for eligibility and command-match ranking (`scripts/lesson-hook-relevance.js`):**
  - `significantWords(text)`: lowercase alphanumeric tokens of length `>= 4`, excluding pure digits and the `COMMON_WORDS` stop-word set (`about`, `after`, `agent`, `bash`, `check`, `command`, etc.). The current OS username (`currentUsername()`, guarded against headless `os.userInfo()` throws) is stripped so `/home/<user>` paths never create false matches.
  - `lessonBlob(lesson)`: lowercase concatenation of `lesson.title`, `lessonDisplayText(lesson)` (`whatToChange || howToAvoid || content || title`), `lesson.tags`, and declared tool names.
  - `hitTerms`: terms extracted from `actionContext` by `actionMatchTerms(toolName, actionContext)`—file paths, basenames, stems, and tokens in the 17-word `COMMAND_TERMS` set—that appear in `lessonBlob(lesson)`.
  - `sharedWords`: count of tokens in `significantWords(action)` (where `action` is `actionContext` with `toolName` and `currentUsername()` removed) that also appear in `significantWords(lessonBlob(lesson))`.
  - `toolHit`: whether `toolName` appears in the lesson's declared tool list (`metadata.toolsUsed`, `structuredRule.metadata.toolsUsed`, `tool`, `metadata.tool`).
  - `cmdBonus = commandOverlapBonus(lesson, action)`: extracts the first non-empty recorded command via the fallback precedence chain `lesson.lastAction.command || lesson.metadata.command || lesson.command`, strips `currentUsername()`, counts overlapping `significantWords` with `action`, and returns `overlap * 2` when `overlap >= 2`, else `0`.
  - `lessonSharesAction(lesson, { toolName, actionContext, termsOnly })`: returns `true` if any `actionMatchTerms` hits the lesson, or (when `!termsOnly`) if `commandOverlapBonus(lesson, action) > 0` or `sharedWords >= 2`. Used as the relevance filter in `formatNegativeLessonContext` (`gates-engine.js`) and `fitsAction` (`action-lesson-filter.js`).
  - `lessonEligibleForToolCall(lesson, options)`: returns `true` only when `lessonDisplayText` and its `stripLessonMarkup` text are non-empty, not raw transcript fragments, not transcript-shaped, and match the active repository/project scope. Checking `stripLessonMarkup` here ensures markup-only lessons never consume the 1-lesson display slot.
- **Scoring formula (`lessonMatchScore`):**
  - Zero-false-positive floor: if `hitTerms.length === 0` and `sharedWords < 2` and `cmdBonus === 0`, return `0`.
  - If `hitTerms.length === 0` and (`sharedWords >= 2` or `cmdBonus > 0`): return `sharedWords + cmdBonus + (toolHit ? 1 : 0)`.
  - If `hitTerms.length > 0`: return `hitTerms.length * 3 + sharedWords + cmdBonus + (toolHit ? 1 : 0)`, plus the existing domain bonuses (`+5` for git-mutation terms with `branch protection`; `+5` for `health` with `/health` or `health curl`).
- **Engine sorting (`scripts/gates-engine.js` -> `formatNegativeLessonContext`):**
  - Filters candidate lessons (retrieved with the existing `maxResults: 3` retrieval window) to `signal === 'negative'`, presentable (PII/markup-safe), passing `lessonSharesAction`, and meeting `MIN_LESSON_INJECTION_RELEVANCE`.
  - Precomputes `lessonMatchScore` once per surviving candidate and sorts descending by `(cmdScore, retrievalScore)` before selecting at most 1 unseen lesson via `takeUnseenLessonsWithRemaining(..., { record: false })`.
- **Remaining lessons on demand & consistent `(+N more: thumbgate lessons)` handling:**
  - `rankInjectableLessons(lessons, options)` returns `{ selected, remaining, allMatched }` where `selected` (`<= 1`) and `remaining` contain only unseen candidates, while `allMatched` contains all eligible scored matches (both seen and unseen) so enforcement (`maybeBlockOnRisk`) is never starved by prior display. `selectInjectableLessons` returns `.selected`.
  - `takeUnseenLessonsWithRemaining(lessons, { sessionId, seenDir, toolUseId, max, record })` partitions unseen candidates into `{ selected, remainingCount }`, so `remainingCount` counts only remaining *unseen* lessons (decrementing accurately on subsequent calls) and skips disk writes when `record === false`.
  - `formatInjectableReminder` reserves exact UTF-8 byte room for wrapper, header, `1. ` prefix, and `(+N more: thumbgate lessons)` (omitting the hint if `maxBytes` leaves `< 16` bytes for lesson text) and truncates with code-point-safe UTF-8 `truncateChars` so `Buffer.byteLength(output, 'utf8') <= maxBytes` (and `output.length <= maxBytes`) without splitting UTF-16 surrogate pairs.
  - `formatNegativeLessonContext` similarly reserves UTF-8 byte room for `    (+N more: thumbgate lessons)` within `DEFAULT_MAX_INJECTION_BYTES` (300) so `enforceInjectionBudget` does not clip the hint on long advice lines.
  - `scripts/action-lesson-filter.js` (`capLessonBlocks`) treats `MORE_HINT = /^\s*\(\+\d+ more: thumbgate lessons\)\s*$/` as a sub-line riding with the kept bullet.
  - `scripts/context-budget.js` treats both `✗` example lines (`^\s{2,}[→↳✗]/u`) and `MORE_HINT` as sub-lines attached to the parent lesson bullet (`isSub`), marking `MORE_HINT` as `'pass'` (uncounted/non-deduped) so it never collides in `session.seen` across calls and always drops cleanly whenever its parent lesson is dropped, while returning `seenDropped` so `PreToolUse` syncs already-shown lessons into `seenStorePath`.
- **Safe UTF-8 truncation & unindented-only header detection (`scripts/session-context-dedupe.js`):**
  - `truncateUtf8(line, budget)` returns `''` when `budget < 3` and iterates Unicode code points (`Array.from(line)`) so 4-byte emoji/CJK characters are never bisected.
  - Header detection is restricted to unindented lines: `isHeaderLine(l) = !/^\s/.test(l) && /:\s*$/.test(l)`. Indented lesson bullets whose text ends with a colon (e.g., `  • Check before deploy:`) are treated as body lines and never wiped or misclassified as headers.
  - In `enforceInjectionBudget`, when a line overflows `limit`: if `kept.length === 0` or (`>= 24` bytes remain and `!isHeaderLine(line)`), the line is truncated with `…`. If `kept.length === 1` and `isHeaderLine(kept[0])` while `!isHeaderLine(line)`, the header is replaced by the truncated body line; otherwise any trailing blank lines and trailing unindented headers are popped so no empty header or trailing blank line is ever emitted.
  - `logInjection` also sets `0o700` dir and `0o600` file permissions on `injection-bytes.jsonl`.

### 2. Suppress Foresight and Daily Self-Review After Compaction

`SessionStart` behavior matrix across Claude Code `source` values:

| `SessionStart` source | Foresight (`passive-learn.js`) | Daily self-review (`self-improve.js`) | Carryover lessons (`compaction-carryover.js`) | Hard-block rules & session store resets |
| --- | --- | --- | --- | --- |
| `startup` | Shown (increments `shown.json`; scans if due) | Shown (spawns daily cycle if due) | Not shown | Hard-block rules shown |
| `resume` | Shown (does not increment `shown.json`; scans if due) | Shown (spawns daily cycle if due) | Not shown | Hard-block rules shown |
| `clear` | Shown (does not increment `shown.json`; scans if due) | Shown (spawns daily cycle if due) | Not shown | Hard-block rules shown; resets `context-budget`, `session-context-dedupe`, & `lesson-hook-relevance` seen store |
| `compact` | **Suppressed** (`[]`, no scan spawned) | **Suppressed** (`null`, no cycle spawned) | Shown (re-injects session lessons) | Hard-block rules shown; resets `context-budget`, `session-context-dedupe`, & `lesson-hook-relevance` seen store |

- `scripts/passive-learn.js`: both `foresightLines` and `sessionStartLines` (which emits only foresight lines and triggers a background scan) return `[]` when `source === 'compact'`.
- `scripts/self-improve.js`: `sessionReminder(snapshot, options = {})` returns `null` when `options.source === 'compact'`.
- `bin/cli.js` (`sessionStart()`): parses `stdin` (`hookInput`, `sessionSource`) before the self-review block, skips daily self-review and foresight on `source === 'compact'`, resolves `sid` via `scripts/session-key.js -> resolveSessionKey(hookInput)`, and calls `resetSeenSession(sid)` alongside `resetSession(sid)` and `resetSessionContext(sid)` on `compact`/`clear`.

## Detailed Implementation Plan

1. `scripts/session-key.js`: recognize `input.conversation_id` and `input.conversationId` in `resolveSessionKey` so Hook 1, Hook 2, and `session-start` derive identical session keys on all hosts.
2. `scripts/lesson-hook-relevance.js`: set `MAX_INJECTED_LESSONS = 1`, `MAX_INJECTED_CHARS = 300`, `MAX_INJECTED_TOKENS = 75`; include `lesson.title` in `lessonBlob`; guard `currentUsername()` in `lessonSharesAction`, `commandOverlapBonus`, and `lessonMatchScore`; check `stripLessonMarkup` in `lessonEligibleForToolCall`; make `writeSeen` atomic (`0o700`/`0o600` + `renameSync`); add `hasCallInjectedLesson`, `markLessonsSeen` (with `_calls[toolUseId]` capped at 200), `resetSeenSession`, `rankInjectableLessons` (returning `{ selected, remaining, allMatched }` and honoring `maxChars`/`THUMBGATE_MAX_INJECTION_BYTES`), `takeUnseenLessonsWithRemaining` (with `record` flag), and code-point-safe UTF-8 byte truncation in `formatInjectableReminder`.
3. `scripts/action-lesson-filter.js`: set `MAX_LESSONS_PER_CALL = 1` and preserve `MORE_HINT` under kept bullets in `capLessonBlocks`.
4. `scripts/context-budget.js`: bind `✗` example lines and `MORE_HINT` as sub-lines (`isSub`), mark `MORE_HINT` as `'pass'` (non-deduped), and return `seenDropped` from `budgetText` and `applyContextBudget`.
5. `scripts/prompt-lessons.js`: sync prompt-injected lessons into `seenStorePath` via `markLessonsSeen` when `sessionId` is present so `PreToolUse` skips them immediately.
6. `scripts/session-context-dedupe.js`: lower `DEFAULT_MAX_INJECTION_BYTES = 300`, make `writeState` atomic (`0o700`/`0o600` + `renameSync`), apply `0o700`/`0o600` in `logInjection`, add `truncateUtf8`, restrict header detection to unindented lines (`!/^\s/.test(l) && /:\s*$/.test(l)`), skip overflowing headers when body content exists, and strip trailing blank lines + orphan unindented headers.
7. `scripts/gates-engine.js`: precompute `lessonMatchScore` once before sorting in `formatNegativeLessonContext`, reserve room for `(+N more)` within 300 bytes, support `record: false` / `onSelect` / `pendingSeen`, hoist `posturedResult` once, standardize `THUMBGATE_HOOK_LESSONS` (`1`/`true`/`yes`/`on`) and `runEnv` in both `runAsyncCore` and `runCore`, and resolve session IDs through `session-key.resolveSessionKey` in `lessonSessionId` and `combineWithSessionDedupe`.
8. `scripts/gate-check-core.js`: standardize `THUMBGATE_HOOK_LESSONS` truthiness (`1`/`true`/`yes`/`on`), pass `pendingSeen` and `env` into `gatesEngine.runAsync`, propagate `seenDropped` via `_budgetMetaOut`, and in `commitEmittedLessons` mark seen with `toolUseId` when lesson text survives (header or snippet) or sync seen without `toolUseId` when `seenDropped > 0` on non-refusal calls.
9. `scripts/hook-pre-tool-use.js`: use `session-key.resolveSessionKey(input)`, skip retrieval in paired mode unless `THUMBGATE_HOOKS_ENFORCE` is enabled, pass `record: false` to `rankInjectableLessons`, pass `allMatched` (seen + unseen) to `maybeBlockOnRisk`, delegate lesson display to `gate-check` when paired, and (when standalone) mark seen on emitted text (or sync on `seenDropped > 0`) only when `!pendingAsk`.
10. `scripts/passive-learn.js`, `scripts/self-improve.js`, `bin/cli.js`: suppress foresight and daily self-review on `source === 'compact'`, resolve `sid` via `session-key.resolveSessionKey(hookInput)`, and call `resetSeenSession` on `compact`/`clear`.
11. Tests & verification:
    - Update existing unit tests pinned to the prior 2-lesson cap (`tests/lesson-action-type.test.js`, `tests/lessons-fit-the-action.test.js`, `tests/lesson-hook-relevance.test.js`) and bump the npm unpacked size ceiling in `tests/package-boundary.test.js` (`14.47 -> 14.49 MB`).
    - Add synthetic fixture-only tests in `tests/injection-budget.test.js` (zero real user logs read) covering: 1-lesson / <= 300-char ranking & remaining on demand; `gates-engine` formatting; `session-start` compact suppression + `seenStorePath` deletion; paired `hook-pre-tool-use.js` display suppression + `maybeBlockOnRisk(allMatched)` repeat-call blocking; `evaluateGateCheck` / `evaluateGateCheckBudgeted` deferred seen-store commit (block/ask/timeout abort vs. allow commit vs. `UserPromptSubmit` `context-budget.json` cross-store anti-starvation); and unindented-only header detection on `:`-terminated bullets. Register in `package.json` so `tests/test-suite-parity.test.js` passes.
    - Add `.changeset/antigravity-injection-budget.md` and run `node scripts/changeset-check.js --base=origin/main --head=HEAD`.
    - Run `tests/package-boundary.test.js`, `tests/public-core-boundary.test.js`, and `tests/public-bundle-ratchet.test.js` with `npm@10.9.2` on `PATH`.
    - Run `PR_BODY="Design-Doc: docs/designs/2026-12-23-injection-budget.md" node scripts/design-review-gate.js check --base origin/main --head HEAD` (and include `Design-Doc: docs/designs/2026-12-23-injection-budget.md` in the PR body).

## Risks & Mitigations

| Risk / Failure Mode | Impact | Mitigation |
| --- | --- | --- |
| **Parallel two-hook double injection:** Claude Code executes `hook-pre-tool-use.js` and `gate-check` in parallel on one tool call | Up to 2 lessons / 600 chars emitted on a single tool call, and file-based call-slot checks would race | When `pairedWithGateCheck()` is true (`hooks/hooks.json` with `CLAUDE_PLUGIN_ROOT`, `--with-gate-check`, or `THUMBGATE_HOOK_PAIRED=1`), Hook 1 delegates lesson display exclusively to `gate-check` (and skips retrieval unless `THUMBGATE_HOOKS_ENFORCE` is set). `_calls[tool_use_id]` in `seenStorePath` provides defense-in-depth for sequential custom setups. |
| **Cross-store head-of-line starvation:** `UserPromptSubmit` marks Lesson A in `context-budget.json`, while `PreToolUse` selects Lesson A from `seenStorePath` and drops it | Lesson B is permanently starved behind Lesson A | `prompt-lessons.js` syncs prompt-shown lessons into `seenStorePath`, and `context-budget.js` returns `seenDropped` so `gate-check-core.js` and standalone `hook-pre-tool-use.js` sync already-shown lessons into `seenStorePath` on non-refusal calls. |
| **Risk-blocking starvation:** 1-lesson display cap or session seen-store evicting a high-risk tagged lesson (`deploy-prod`) | Enforcement silently skipped on first or subsequent calls when `THUMBGATE_HOOKS_ENFORCE=1` (opt-in risk blocking) | `rankInjectableLessons` returns `allMatched` (all eligible scored matches, both seen and unseen) and `hook-pre-tool-use.js` passes `allMatched` to `maybeBlockOnRisk`, decoupling security blocking from display budgeting and seen-store filtering. |
| **Premature seen-store mutation:** marking a lesson seen before a downstream gate blocks, asks, drops, or times out | Agent never saw the lesson, yet it is suppressed for the rest of the session | Hook 1 passes `record: false` and marks seen only when `budgetText` returns non-empty output (or `seenDropped > 0`) and `!pendingAsk`; Hook 2 (`gate-check-core.js` `commitEmittedLessons`) marks seen only after refusal/baseline/ask/budget/timeout checks confirm lesson survival (or `seenDropped > 0`). |
| **Concurrent writes & temp-file permissions:** concurrent hooks writing JSON files in `<tmpdir>` | Torn JSON reads or cross-user temp-dir exposure | `writeSeen`, `session-context-dedupe.writeState`, and `logInjection` use `0o700` dir / `0o600` file permissions; state files use atomic write-to-tmp + `fs.renameSync`; `_calls` is bounded to 200 entries. |
| **Advice or hint truncation at 300 bytes / colon-terminated bullets / UTF-8 splitting** | Long entries truncated, indented `:` bullets misclassified as headers, or multi-byte emoji corrupted | Both `formatInjectableReminder` and `formatNegativeLessonContext` reserve UTF-8 byte room for `(+N more)` up front; `truncateChars` and `truncateUtf8` iterate Unicode code points by UTF-8 bytes; header detection requires unindented lines (`!/^\s/.test(l) && /:\s*$/.test(l)`); operators can raise `THUMBGATE_MAX_INJECTION_BYTES` at runtime across both hooks. |
| **Rollback:** if 1-lesson / 300-byte cap degrades task effectiveness | Higher repeat-mistake rate | Raise `THUMBGATE_MAX_INJECTION_BYTES=600` immediately as a byte-budget escape hatch (both hooks honor it in UTF-8 bytes), or revert this single PR cleanly to restore the prior 2-lesson / 600-byte default. |

## Accepted Trade-Offs

- **Retrieval window stays `maxResults: 3` in `gates-engine.js`:** `retrieveRelevantLessons` / `retrieveRelevantLessonsAsync` continues fetching the top 3 lessons per tool call (unchanged from `main`), then `formatNegativeLessonContext` re-ranks those candidates by `lessonMatchScore` and injects at most 1 unseen lesson. Raising `maxResults` would expand retrieval cost on every call; if >3 negative lessons match the same command, the remaining ones surface once earlier ones are marked seen or on demand via `thumbgate lessons`.
- **Non-locked read-modify-write on `seenStorePath`:** Atomic temp-file + `renameSync` eliminates torn JSON files. Under rare simultaneous parallel tool calls in the same session, a lost update at worst allows one lesson to re-inject once (and `context-budget.js` still deduplicates the line); adding a cross-platform file lock in the hot `PreToolUse` path is deferred to avoid latency regressions.
- **Per-session temp directories in `<tmpdir>` (`thumbgate-lesson-inject`, `thumbgate-context-dedupe`):** Preserving the existing `<tmpdir>` store layout avoids breaking existing test/env overrides (`THUMBGATE_CONTEXT_DEDUPE_DIR`, `seenDir`). Files are written `0o600` inside `0o700` dirs, and OS `/tmp` cleanup reclaims old session files; migrating to `~/.thumbgate/cache/` with an explicit TTL GC sweep is deferred as a separate hygiene PR.
- **Background scans skipped on `compact`:** Returning early on `source === 'compact'` skips spawning `startCycleInBackground` (self-improve) and `startScanInBackground` (passive-learn) mid-session. Both still run on `startup`, `resume`, and `clear`.
- **Other `SessionStart` notices on `compact`:** Unrelated notices (`kiro-thumbs-loop`, `risk-register` pause lines, `mcp-wiring-doctor`, `Top high-risk tags`, `updateNotice`) are left untouched to stay strictly within this PR's scope.
- **Co-occurring gate warnings outside the 300-byte lesson block cap:** Non-blocking gate warnings (`token-shunt`, `third-author-license`, `[GATE:...] WARNING`) appended to `additionalContext` remain governed by `warn-budget.js`, while the injected lesson/context block itself is capped at `<= 300` UTF-8 bytes (`<= 300` chars).
- **Hook 1 byte telemetry:** `injection-bytes.jsonl` (written by `scripts/session-context-dedupe.js` inside `<tmpdir>/thumbgate-context-dedupe/` for Hook 2) is not duplicated from Hook 1 in this PR; Hook 1 is skipped for display when paired with Hook 2 and otherwise enforces the 300-byte ceiling structurally in `formatInjectableReminder`.

## Success Metrics

- **Hard fixture bar (CI-enforced in `tests/injection-budget.test.js` and `tests/lesson-hook-relevance.test.js`):** Every `PreToolUse` injected lesson/context block is `<= 300` UTF-8 bytes (`<= 300` chars) with `<= 1` lesson bullet per call; paired `hook-pre-tool-use.js` suppresses display while still blocking via `maybeBlockOnRisk(allMatched)` on a repeat seen call; `evaluateGateCheck` / `evaluateGateCheckBudgeted` aborts seen-marking on block/timeout and avoids `UserPromptSubmit` cross-store starvation; and colon-terminated indented bullets are preserved.
- **Compaction bar (CI-enforced in `tests/injection-budget.test.js`):** `SessionStart` with `source: 'compact'` emits neither `ThumbGate foresight` nor `ThumbGate daily self-review:` and deletes the session's `seenStorePath` file on disk, while `source: 'startup'` continues to emit both.
- **Post-rollout guardrail:** p95 `bytesAfter` in `<tmpdir>/thumbgate-context-dedupe/injection-bytes.jsonl` (written by `combineWithSessionDedupe`) stays `<= 300` bytes on `PreToolUse` calls with no regression in `repeatMissesPer100` in `<feedbackDir>/self-improvement-history.jsonl` (written by `scripts/self-improve.js`).

## Alternatives Considered

1. **Rely solely on `_calls[tool_use_id]` in `seenStorePath` without `pairedWithGateCheck()` single-owner display:**
   - Rejected because Claude Code runs the two `PreToolUse` hooks in `hooks/hooks.json` **in parallel**, so both processes could read `_calls[tool_use_id] === undefined` simultaneously and double-inject. Delegating paired display to `gate-check` via `pairedWithGateCheck()` eliminates the parallel race completely, while keeping standalone Hook 1 capped at `<= 1` lesson / `<= 300` bytes and `_calls[tool_use_id]` as sequential defense-in-depth.
2. **Enforce the 300-character cap only in `scripts/context-budget.js` (`CALL_CAP = 300`):**
   - Rejected because `context-budget.js` also budgets `UserPromptSubmit` (`scripts/prompt-lessons.js`), which intentionally formats up to 3 prompt-level lessons once per user turn and is pinned by the 673-block replay test in `tests/context-budget.test.js`.
3. **Silence `SessionStart` completely on `source === 'compact'`:**
   - Rejected because `tests/compaction-carryover.test.js` (`TG-16`) requires compaction to reset session dedupe/budget stores, re-inject session carryover lessons, and emit active hard-block rules.
4. **Mark all matched lessons seen instead of only the 1 injected lesson:**
   - Rejected because marking unselected lessons seen would hide remaining matched lessons from follow-up calls.

## Files

Runtime and configuration:
- `scripts/session-key.js`
- `scripts/lesson-hook-relevance.js`
- `scripts/action-lesson-filter.js`
- `scripts/context-budget.js`
- `scripts/prompt-lessons.js`
- `scripts/session-context-dedupe.js`
- `scripts/gates-engine.js`
- `scripts/gate-check-core.js`
- `scripts/hook-pre-tool-use.js`
- `scripts/passive-learn.js`
- `scripts/self-improve.js`
- `bin/cli.js`
- `package.json`
- `.changeset/antigravity-injection-budget.md`

Tests:
- `tests/injection-budget.test.js`
- `tests/lesson-action-type.test.js`
- `tests/lesson-hook-relevance.test.js`
- `tests/lessons-fit-the-action.test.js`
- `tests/package-boundary.test.js`

Design-review artifacts (non-runtime):
- `docs/designs/2026-12-23-injection-budget.md`
- `docs/designs/reviews/2026-12-23-injection-budget/concepts_brief.md`
- `docs/designs/reviews/2026-12-23-injection-budget/comprehension.md`
- `docs/designs/reviews/2026-12-23-injection-budget/adversarial.md`
- `docs/designs/reviews/2026-12-23-injection-budget/readiness.md`

<!-- design-review
verdict: GO
doc_sha256: 5cd3ab9dbf5eabe231bb316a68cb7bdb8e67f2d4f343e2e7832d2804db397171
author_run: v1/default/jetski_remote_agents_3p_devbox/2c90c6ff-5225-4328-9b7b-850a7048482d
stamped_at: 2026-12-23T18:00:23Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-23-injection-budget/comprehension.md
report_sha256 comprehension: da90fd9938c9a1339ef59ae50ce472c57fe73f7114e68e1583b9c6ec50a903e4
review adversarial: docs/designs/reviews/2026-12-23-injection-budget/adversarial.md
report_sha256 adversarial: bbbcfa96454723b41fd6e24fb9b9316c6bc04c4b774b7589df1699725a9dad83
review readiness: docs/designs/reviews/2026-12-23-injection-budget/readiness.md
report_sha256 readiness: f6b6c85dd2f12c424e779eec601f5a5c96cb805e7945fe98a36d4d5053692f96
-->
