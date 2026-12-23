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

Claude Code's `hooks/hooks.json` registers two `PreToolUse` commands that run sequentially on a single tool call: Hook 1 (`scripts/hook-pre-tool-use.js`) and Hook 2 (`bin/cli.js gate-check --defer-financial`, which delegates to `scripts/gate-check-core.js` -> `scripts/gates-engine.js`). Both default `THUMBGATE_HOOK_LESSONS` to off (lessons normally inject once per user prompt via `UserPromptSubmit`). When per-call lessons are enabled (`THUMBGATE_HOOK_LESSONS=1`, or via direct engine calls), both hooks coordinate on three shared primitives so **a single tool call emits at most 1 lesson and <= 300 characters across both hooks combined**:

1. **Unified session key (`scripts/session-key.js` -> `resolveSessionKey(input)`):** Both Hook 1 and Hook 2 derive `sessionId` through `resolveSessionKey` (reading `session_id`, `sessionId`, `conversation_id`, host env vars, or a stable anonymous key) so cross-hook dedupe works even on hosts that omit `session_id`.
2. **Shared atomic per-session seen & call-slot store (`seenStorePath` -> `<tmpdir>/thumbgate-lesson-inject/<sessionId>.json`, written via temp-file + `renameSync` with `0o700`/`0o600`):** Stores both emitted lesson IDs and `_calls[tool_use_id]` (capped to the latest 200 IDs). When Hook 1 emits a lesson for a tool call, it records `toolUseId` in `_calls`. When Hook 2 runs immediately afterward for the same `tool_use_id`, `hasCallInjectedLesson({ sessionId, toolUseId })` returns `true` and Hook 2 skips `lessonContext`, `recentContext`, and `behavioralContext` for that call—preventing two-hook double injection (2 lessons / 600 chars).
3. **Shared cross-hook line budget (`scripts/context-budget.js` -> `~/.thumbgate/cache/context-budget.json`):** Invoked by both Hook 1 (`budgetText`) and Hook 2 (`applyContextBudget` in `gate-check-core.js`) so no lesson line shown by any hook (including `UserPromptSubmit`) repeats in the same session.

```text
PreToolUse Hook 1: scripts/hook-pre-tool-use.js
  hookSessionId = session-key.resolveSessionKey(input)
  hookToolUseId = input.tool_use_id || input.toolUseId || ''
  retrieveLessons()
    -> rankInjectableLessons(..., { sessionId: hookSessionId, record: false })
       returns { selected (<= 1), remaining (unseen) }
    -> maybeBlockOnRisk([...selected, ...remaining])   [enforcement sees ALL matches]
    -> downstream gates (token-shunt, model-distress, siren, schema, vulnerability, financial)
    -> formatInjectableReminder(selected, { remainingCount, maxChars: 300 })
    -> context-budget.budgetText(..., { sessionId: hookSessionId })
    -> if non-empty text:
         markLessonsSeen(selected, { sessionId: hookSessionId, toolUseId: hookToolUseId })

PreToolUse Hook 2: bin/cli.js gate-check -> scripts/gate-check-core.js -> scripts/gates-engine.js
  alreadyInjectedForCall = hasCallInjectedLesson({ sessionId: resolvedSid, toolUseId })
  1. lessonContext     = alreadyInjectedForCall ? null : formatNegativeLessonContext()
                         [sorted by precomputed lessonMatchScore, record: false,
                          takeUnseenLessonsWithRemaining(max: 1), reserves room for (+N more)]
  2. recentContext     = alreadyInjectedForCall ? null : buildRecentCorrectiveActionsContext()
                         [last 24h mistakes]
  3. behavioralContext = alreadyInjectedForCall ? null : buildBehavioralContext()
                         [recurring failure rules]
  4. designContext     = buildDesignSelfCorrectionContext()  [optional UI/CSS self-correction]
  5. combineWithSessionDedupe(input, lessonContext, recentContext, behavioralContext, designContext)
       -> action-lesson-filter.capLessonBlocks([lessonContext, recentContext, behavioralContext], max = 1)
          (precedence: lessonContext > recentContext > behavioralContext; at most 1 bullet survives)
       -> staticContext  = mergeContextStrings(recentContext, behavioralContext)
       -> injectedStatic = session-context-dedupe.dedupeSessionContext(sessionId, staticContext)
       -> rawAfter       = mergeContextStrings(lessonContext, injectedStatic, designContext)
       -> after          = session-context-dedupe.enforceInjectionBudget(rawAfter, maxBytes = 300)
  6. gate-check-core.js runs withBaseline, strictWarningsAsk, withPersonOverrides,
     warn-budget, context-budget.applyContextBudget, and Promise.race timeout check.
  7. commitEmittedLessons(): ONLY when not timed out, not a refusal (block/deny/ask),
     and additionalContext is non-empty -> markLessonsSeen(pendingSeen, { sessionId, toolUseId }).
```

### 1. At Most One Command-Ranked Lesson Per Tool Call (<= 300 Characters)

- **Hard cap constants:**
  - `scripts/lesson-hook-relevance.js`: `MAX_INJECTED_LESSONS = 1`, `MAX_INJECTED_CHARS = 300`, `MAX_INJECTED_TOKENS = 75` (`Math.floor(300 / 4)`).
  - `scripts/action-lesson-filter.js`: `MAX_LESSONS_PER_CALL = 1`.
  - `scripts/session-context-dedupe.js`: `DEFAULT_MAX_INJECTION_BYTES = 300` (overridable via `THUMBGATE_MAX_INJECTION_BYTES`). Because UTF-8 byte length is always `>=` UTF-16 `.length`, `<= 300` UTF-8 bytes strictly guarantees `<= 300` characters.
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
  - Filters candidate lessons to `signal === 'negative'`, presentable (PII/markup-safe), passing `lessonSharesAction`, and meeting `MIN_LESSON_INJECTION_RELEVANCE`.
  - Precomputes `lessonMatchScore` once per surviving candidate and sorts descending by `(cmdScore, retrievalScore)` before selecting at most 1 unseen lesson via `takeUnseenLessonsWithRemaining(..., { record: false })`.
- **Remaining lessons on demand & consistent `(+N more: thumbgate lessons)` handling:**
  - `rankInjectableLessons(lessons, options)` returns `{ selected, remaining }` using only unseen candidates. `selectInjectableLessons` returns `.selected`.
  - `takeUnseenLessonsWithRemaining(lessons, { sessionId, seenDir, toolUseId, max, record })` partitions unseen candidates into `{ selected, remainingCount }`, so `remainingCount` counts only remaining *unseen* lessons (decrementing accurately on subsequent calls) and skips disk writes when `record === false`.
  - `formatInjectableReminder` reserves exact character room for wrapper, header, `1. ` prefix, and `(+N more: thumbgate lessons)` (omitting the hint if `maxChars` leaves `< 16` chars for lesson text) and truncates with code-point-safe `truncateChars` so `output.length <= maxChars` without splitting UTF-16 surrogate pairs.
  - `formatNegativeLessonContext` similarly reserves UTF-8 byte room for `    (+N more: thumbgate lessons)` within `DEFAULT_MAX_INJECTION_BYTES` (300) so `enforceInjectionBudget` does not clip the hint on long advice lines.
  - `scripts/action-lesson-filter.js` (`capLessonBlocks`) treats `MORE_HINT = /^\s*\(\+\d+ more: thumbgate lessons\)\s*$/` as a sub-line riding with the kept bullet.
  - `scripts/context-budget.js` treats both `✗` example lines (`^\s{2,}[→↳✗]/u`) and `MORE_HINT` as sub-lines attached to the parent lesson bullet (`isSub`), marking `MORE_HINT` as `'pass'` (uncounted/non-deduped) so it never collides in `session.seen` across calls and always drops cleanly whenever its parent lesson is dropped.
- **Safe UTF-8 truncation & no orphan headers (`scripts/session-context-dedupe.js`):**
  - `truncateUtf8(line, budget)` returns `''` when `budget < 3` and iterates Unicode code points (`Array.from(line)`) so 4-byte emoji/CJK characters are never bisected.
  - In `enforceInjectionBudget`, when a line overflows `limit`: if `kept.length === 0` or `>= 24` bytes remain (minimum useful snippet length), the line is truncated with `…`. If `kept.length === 1` and that single line is a header ending in `:` with `< 24` bytes left, the header is replaced by the truncated body line; otherwise any trailing header line (`kept[kept.length - 1]` ending in `:`) is popped so no empty header is ever emitted.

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
- `bin/cli.js` (`sessionStart()`): parses `stdin` (`hookInput`, `sessionSource`) before the self-review block, skips daily self-review and foresight on `source === 'compact'`, and calls `resetSeenSession(sid)` alongside `resetSession(sid)` and `resetSessionContext(sid)` on `compact`/`clear`.

## Detailed Implementation Plan

1. `scripts/lesson-hook-relevance.js`: set `MAX_INJECTED_LESSONS = 1`, `MAX_INJECTED_CHARS = 300`, `MAX_INJECTED_TOKENS = 75`; include `lesson.title` in `lessonBlob`; guard `currentUsername()` in `lessonSharesAction`, `commandOverlapBonus`, and `lessonMatchScore`; check `stripLessonMarkup` in `lessonEligibleForToolCall`; make `writeSeen` atomic (`0o700`/`0o600` + `renameSync`); add `hasCallInjectedLesson`, `markLessonsSeen` (with `_calls[toolUseId]` capped at 200), `resetSeenSession`, `rankInjectableLessons`, `takeUnseenLessonsWithRemaining` (with `record` flag), and code-point-safe `truncateChars` in `formatInjectableReminder`.
2. `scripts/action-lesson-filter.js`: set `MAX_LESSONS_PER_CALL = 1` and preserve `MORE_HINT` under kept bullets in `capLessonBlocks`.
3. `scripts/context-budget.js`: bind `✗` example lines and `MORE_HINT` as sub-lines (`isSub`) and mark `MORE_HINT` as `'pass'` (non-deduped).
4. `scripts/session-context-dedupe.js`: lower `DEFAULT_MAX_INJECTION_BYTES = 300`, make `writeState` atomic (`0o700`/`0o600` + `renameSync`), add `truncateUtf8`, and strip trailing orphan headers.
5. `scripts/gates-engine.js`: precompute `lessonMatchScore` once before sorting in `formatNegativeLessonContext`, reserve room for `(+N more)` within 300 bytes, support `record: false` / `onSelect` / `pendingSeen`, suppress lesson/recent/behavioral injection when `hasCallInjectedLesson` is true for `tool_use_id`, and resolve session IDs through `session-key.resolveSessionKey`.
6. `scripts/gate-check-core.js`: pass `pendingSeen` into `gatesEngine.runAsync` and call `commitEmittedLessons` only after baseline, strict-ask, overrides, context-budget, and timeout checks confirm non-empty lesson emission.
7. `scripts/hook-pre-tool-use.js`: use `session-key.resolveSessionKey(input)`, pass `record: false` to `rankInjectableLessons`, pass `[...lessons, ...remainingLessons]` to `maybeBlockOnRisk`, and call `markLessonsSeen(lessons, { sessionId, toolUseId })` only when `budgetText` returns non-empty output.
8. `scripts/passive-learn.js`, `scripts/self-improve.js`, `bin/cli.js`: suppress foresight and daily self-review on `source === 'compact'`, and call `resetSeenSession` on `compact`/`clear`.
9. Tests & verification:
   - Update existing unit tests pinned to the prior 2-lesson cap (`tests/lesson-action-type.test.js`, `tests/lessons-fit-the-action.test.js`, `tests/lesson-hook-relevance.test.js`).
   - Add synthetic fixture-only tests in `tests/injection-budget.test.js` (zero real user logs read) and register the file in `package.json` so `tests/test-suite-parity.test.js` (which verifies every `tests/**/*.test.js` file is reachable from `npm test`) passes.
   - Add `.changeset/antigravity-injection-budget.md` and run `node scripts/changeset-check.js --base=origin/main --head=HEAD`.
   - Run `tests/package-boundary.test.js` (which validates the `npm pack --dry-run --json` tarball manifest and unpacked runtime size) with `npm@10.9.2` on `PATH` (e.g., via `npx -y npm@10.9.2 ci` / prepending the cached npm 10.9.2 `.bin` dir to `PATH`), because `npm@12` changed `npm pack --json` output shape.
   - Run `PR_BODY="Design-Doc: docs/designs/2026-12-23-injection-budget.md" node scripts/design-review-gate.js check --base origin/main --head HEAD` (and include `Design-Doc: docs/designs/2026-12-23-injection-budget.md` in the PR body).

## Risks & Mitigations

| Risk / Failure Mode | Impact | Mitigation |
| --- | --- | --- |
| **Two-hook double injection:** `hook-pre-tool-use.js` and `gate-check` both firing on one tool call | Up to 2 lessons / 600 chars emitted on a single tool call | Both hooks share `_calls[tool_use_id]` in `seenStorePath` via unified `session-key`; when Hook 1 emits, Hook 2 skips lesson/recent/behavioral injection for that `tool_use_id`. |
| **Risk-blocking starvation:** 1-lesson display cap evicting a high-risk tagged lesson (`deploy-prod`) | Enforcement silently skipped when `THUMBGATE_HOOKS_ENFORCE=1` (opt-in risk blocking) | `hook-pre-tool-use.js` passes all matched lessons (`[...lessons, ...remainingLessons]`) to `maybeBlockOnRisk`, decoupling security blocking from display budgeting. |
| **Premature seen-store mutation:** marking a lesson seen before a downstream gate blocks, drops, or times out | Agent never saw the lesson, yet it is suppressed for the rest of the session | Both Hook 1 (`rankInjectableLessons(..., { record: false })`) and Hook 2 (`gate-check-core.js` `commitEmittedLessons`) persist seen IDs only after all refusal/baseline/budget/timeout stages confirm non-empty emission. |
| **Parallel tool-call races & temp-dir permissions:** concurrent hooks writing JSON files in `<tmpdir>` | Torn JSON reads or cross-user temp-dir exposure | Both `writeSeen` and `session-context-dedupe.writeState` use atomic write-to-tmp + `fs.renameSync` with `0o700` dir / `0o600` file permissions, and `_calls` is bounded to 200 entries. |
| **Advice or hint truncation at 300 bytes / UTF-8 splitting** | Long entries truncated or multi-byte emoji corrupted | Both `formatInjectableReminder` and `formatNegativeLessonContext` reserve room for `(+N more)` up front; `truncateChars` and `truncateUtf8` iterate Unicode code points; orphan headers are replaced by truncated body text or stripped; operators can raise `THUMBGATE_MAX_INJECTION_BYTES` at runtime. |
| **Rollback:** if 1-lesson / 300-char cap degrades task effectiveness | Higher repeat-mistake rate | Raise `THUMBGATE_MAX_INJECTION_BYTES=600` immediately as an escape hatch, or revert this single PR cleanly. |

## Accepted Trade-Offs

- **Background scans skipped on `compact`:** Returning early on `source === 'compact'` skips spawning `startCycleInBackground` (self-improve) and `startScanInBackground` (passive-learn) mid-session. Both still run on `startup`, `resume`, and `clear`.
- **Other `SessionStart` notices on `compact`:** Unrelated notices (`kiro-thumbs-loop`, `risk-register` pause lines, `mcp-wiring-doctor`, `Top high-risk tags`, `updateNotice`) are left untouched to stay strictly within this PR's scope.
- **Per-session temp-file TTL in `<tmpdir>`:** Operating-system `/tmp` cleanup reclaims old session files; adding a custom background GC sweep in `lesson-hook-relevance.js` and `session-context-dedupe.js` is deferred as a small follow-up.
- **Hook 1 byte telemetry:** `injection-bytes.jsonl` (written by `scripts/session-context-dedupe.js` inside `<tmpdir>/thumbgate-context-dedupe/` for Hook 2) is not duplicated from Hook 1 in this PR; Hook 1's 300-char ceiling is guaranteed structurally by `formatInjectableReminder`.

## Success Metrics

- **Hard fixture bar (CI-enforced):** Every `PreToolUse` injected lesson string in `tests/injection-budget.test.js` and `tests/lesson-hook-relevance.test.js` is `<= 300` characters (`<= 300` UTF-8 bytes in `enforceInjectionBudget`) with `<= 1` lesson bullet per call, and cross-hook `tool_use_id` coordination prevents double injection.
- **Compaction bar (CI-enforced):** `SessionStart` with `source: 'compact'` emits neither `ThumbGate foresight` nor `ThumbGate daily self-review:`, while `source: 'startup'` continues to emit both.
- **Post-rollout guardrail:** p95 `bytesAfter` in `<tmpdir>/thumbgate-context-dedupe/injection-bytes.jsonl` (written by `combineWithSessionDedupe`) stays `<= 300` bytes on `PreToolUse` calls with no regression in `repeatMissesPer100` in `<feedbackDir>/self-improvement-history.jsonl` (written by `scripts/self-improve.js`).

## Alternatives Considered

1. **Single-owner `PreToolUse` lesson injection (disable lessons in Hook 1 completely when paired with Hook 2) vs. `tool_use_id` call-slot coordination:**
   - Single-owner removal was rejected because `hook-pre-tool-use.js` and `gate-check` can also be installed or tested independently across plugin vs. CLI setups; coordinating via `_calls[tool_use_id]` in the shared `seenStorePath` guarantees `<= 1` lesson / `<= 300` chars both when paired in `hooks/hooks.json` and when either hook runs standalone.
2. **Enforce the 300-character cap only in `scripts/context-budget.js` (`CALL_CAP = 300`):**
   - Rejected because `context-budget.js` also budgets `UserPromptSubmit` (`scripts/prompt-lessons.js`), which intentionally formats up to 3 prompt-level lessons once per user turn and is pinned by the 673-block replay test in `tests/context-budget.test.js`.
3. **Silence `SessionStart` completely on `source === 'compact'`:**
   - Rejected because `tests/compaction-carryover.test.js` (`TG-16`) requires compaction to reset session dedupe/budget stores, re-inject session carryover lessons, and emit active hard-block rules.
4. **Mark all matched lessons seen instead of only the 1 injected lesson:**
   - Rejected because marking unselected lessons seen would hide remaining matched lessons from follow-up calls.

## Files

Runtime and configuration:
- `scripts/lesson-hook-relevance.js`
- `scripts/action-lesson-filter.js`
- `scripts/context-budget.js`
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

Design-review artifacts (non-runtime):
- `docs/designs/2026-12-23-injection-budget.md`
- `docs/designs/reviews/2026-12-23-injection-budget/concepts_brief.md`
- `docs/designs/reviews/2026-12-23-injection-budget/comprehension.md`
- `docs/designs/reviews/2026-12-23-injection-budget/adversarial.md`
- `docs/designs/reviews/2026-12-23-injection-budget/readiness.md`
