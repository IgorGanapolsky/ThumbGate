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
- **Safety-critical compaction carryover:** Post-compaction carryover of lessons already shown in the session (`scripts/compaction-carryover.js`, tested under ticket `TG-16` in `tests/compaction-carryover.test.js`), active hard-block rules from `gate-program.md`, and session resets for `context-budget` and `session-context-dedupe` remain active on `compact`.

## Proposed Design

### End-to-End `PreToolUse` Call Flow & Module Wiring

Claude Code's `hooks/hooks.json` registers two `PreToolUse` commands that run sequentially on a tool call. Both default `THUMBGATE_HOOK_LESSONS` to off (so lessons normally inject once per user prompt via `UserPromptSubmit`); when per-call lessons are enabled (`THUMBGATE_HOOK_LESSONS=1`, or via direct unit/engine calls), each hook formats and budgets its own output while sharing two cross-hook stores:

1. **Shared per-session seen store (`seenStorePath` -> `<tmpdir>/thumbgate-lesson-inject/<sessionId>.json`):** owned by `scripts/lesson-hook-relevance.js` and used by *both* `rankInjectableLessons` (`hook-pre-tool-use.js`) and `takeUnseenLessonsWithRemaining` (`gates-engine.js`). Once a lesson ID is marked seen by the first hook, the second hook skips it on the same session.
2. **Shared cross-hook character/line dedupe (`scripts/context-budget.js` -> `~/.thumbgate/cache/context-budget.json`):** invoked by both `hook-pre-tool-use.js` (`budgetText`) and `gate-check-core.js` (`applyContextBudget`) so a lesson line emitted by one hook cannot be repeated by another hook in the same session.

```text
PreToolUse Hook 1: scripts/hook-pre-tool-use.js
  retrieveLessons()
    -> rankInjectableLessons(..., { record: false })   [lesson-hook-relevance.js]
       returns { selected (<= 1), remaining (unseen) }
    -> maybeBlockOnRisk([...selected, ...remaining])   [enforcement sees ALL matches]
    -> downstream gates (token-shunt, distress, schema, vulnerability, financial)
    -> formatInjectableReminder(selected, { remainingCount, maxChars: 300 })
    -> context-budget.budgetText(...)                  [drops repeats / stale paths]
    -> if non-empty text: markLessonsSeen(selected)    [persists seen ONLY on emit]

PreToolUse Hook 2: bin/cli.js gate-check -> gate-check-core.js -> scripts/gates-engine.js
  1. lessonContext     = formatNegativeLessonContext()  [sorted by lessonMatchScore,
                         calls takeUnseenLessonsWithRemaining(max: 1), appends (+N more)]
  2. recentContext     = buildRecentCorrectiveActionsContext()  [last 24h mistakes]
  3. behavioralContext = buildBehavioralContext()               [recurring failure rules]
  4. combineWithSessionDedupe(input, lessonContext, recentContext, behavioralContext, designContext)
       -> action-lesson-filter.capLessonBlocks([lesson, recent, behavioral], max = 1)
          (precedence: call-matched lessonContext > recentContext > behavioralContext;
           at most 1 lesson bullet survives across all three blocks)
       -> session-context-dedupe.dedupeSessionContext(sessionId, staticContext)
       -> session-context-dedupe.enforceInjectionBudget(rawAfter, maxBytes = 300)
  5. gate-check-core.js -> context-budget.applyContextBudget(output, { sessionId })
```

Because both hooks share the same `seenStorePath` and `context-budget.json`, a lesson shown by Hook 1 is skipped by Hook 2 (and any single hook call emits at most 1 lesson and <= 300 characters).

### 1. At Most One Command-Ranked Lesson Per Tool Call (<= 300 Characters)

- **Hard cap constants:**
  - `scripts/lesson-hook-relevance.js`: `MAX_INJECTED_LESSONS = 1`, `MAX_INJECTED_CHARS = 300`, `MAX_INJECTED_TOKENS = 75` (`Math.floor(300 / 4)`).
  - `scripts/action-lesson-filter.js`: `MAX_LESSONS_PER_CALL = 1` so `capLessonBlocks` keeps at most 1 lesson bullet across `[lessonContext, recentContext, behavioralContext]`.
  - `scripts/session-context-dedupe.js`: `DEFAULT_MAX_INJECTION_BYTES = 300` (overridable via `THUMBGATE_MAX_INJECTION_BYTES`). Because UTF-8 byte length is always `>=` UTF-16 `.length`, enforcing `<= 300` UTF-8 bytes strictly guarantees `<= 300` characters.
- **Command-match ranking (`scripts/lesson-hook-relevance.js` & `scripts/gates-engine.js`):**
  - **Definitions:**
    - `significantWords(text)`: lowercase alphanumeric tokens of length `>= 4`, excluding pure digits and the `COMMON_WORDS` stop-word set (`about`, `after`, `agent`, `bash`, `check`, `command`, etc.). The current OS username (guarded via `try { os.userInfo().username } catch { '' }`) is also stripped so `/home/<user>` paths never create spurious matches.
    - `lessonBlob(lesson)`: lowercase concatenation of `lesson.title`, `lessonDisplayText(lesson)` (`whatToChange || howToAvoid || content || title`), `lesson.tags`, and declared tool names. Including `lesson.title` aligns `lessonMatchScore` with `lessonSharesAction`.
    - `hitTerms`: terms extracted from `actionContext` by `actionMatchTerms(toolName, actionContext)`—file paths, basenames, stems, and tokens in the 17-word `COMMAND_TERMS` set—that appear in `lessonBlob`.
    - `toolHit`: whether `toolName` appears in the lesson's declared tool list (`metadata.toolsUsed`, `structuredRule.metadata.toolsUsed`, `tool`, `metadata.tool`).
    - `commandOverlapBonus(lesson, actionContext)`: reads the first non-empty recorded command via the precedence chain `lesson.lastAction.command || lesson.metadata.command || lesson.command`, removes the OS username, counts overlapping `significantWords` with `actionContext` (with `toolName` stripped), and returns `overlap * 2` when `overlap >= 2`, else `0`.
  - **Scoring formula (`lessonMatchScore`):**
    - Zero-false-positive floor: if `hitTerms.length === 0` and `sharedWords < 2`, return `0`.
    - If `hitTerms.length === 0` and `sharedWords >= 2`: return `sharedWords + cmdBonus + (toolHit ? 1 : 0)`.
    - If `hitTerms.length > 0`: return `hitTerms.length * 3 + sharedWords + cmdBonus + (toolHit ? 1 : 0)`, plus the existing domain bonuses (`+5` for git-mutation terms with `branch protection`; `+5` for `health` with `/health` or `health curl`).
  - **Engine sorting:** In `scripts/gates-engine.js` (`formatNegativeLessonContext`), filtered negative (mistake) lessons are sorted by `lessonMatchScore(b, options) - lessonMatchScore(a, options)` with retrieval score (`rerankedScore ?? relevanceScore`) as secondary tie-breaker before selecting at most 1 unseen lesson.
- **Remaining lessons available on demand & consistent `(+N more: thumbgate lessons)` handling:**
  - `rankInjectableLessons(lessons, options)` evaluates eligibility once per lesson (`lessonEligibleForToolCall`), ranks unseen matches, selects up to `options.maxLessons ?? MAX_INJECTED_LESSONS` lessons fitting `MAX_INJECTED_CHARS`, and returns `{ selected, remaining }`. `selectInjectableLessons` returns `rankInjectableLessons(...).selected`.
  - `markLessonsSeen(lessons, options)` persists seen IDs explicitly. In `scripts/hook-pre-tool-use.js`, `rankInjectableLessons` runs with `{ record: false }`, `maybeBlockOnRisk` receives **all** matched lessons (`[...lessons, ...remainingLessons]`) so the 1-lesson display cap never starves risk blocking, and `markLessonsSeen(lessons, { sessionId })` runs **only** after all downstream gates allow and `context-budget.budgetText` returns non-empty text.
  - `takeUnseenLessonsWithRemaining(lessons, options)` partitions candidates into `{ selected, remainingCount }` using only **unseen** lessons, so `remainingCount` decrements accurately across calls (never counting already-seen lessons).
  - `formatInjectableReminder(lessons, { maxChars = MAX_INJECTED_CHARS, maxLessons = MAX_INJECTED_LESSONS, remainingCount = 0 })` reserves exact character room for `<system-reminder>` wrapper, header, `1. ` prefix, and `(+N more: thumbgate lessons)` (falling back to omitting the hint line if `maxChars` is too tight to leave at least 16 chars for lesson text), guaranteeing `output.length <= maxChars`.
  - `scripts/action-lesson-filter.js` (`capLessonBlocks`) recognizes `MORE_HINT = /^\s*\(\+\d+ more: thumbgate lessons\)\s*$/` as a sub-line riding with the kept bullet rather than a header.
  - `scripts/context-budget.js` recognizes `MORE_HINT` as a non-deduped sub-line (`isSub` + `'pass'`) attached to its preceding lesson line: it is never hashed into `session.seen` (so later calls with the same count keep it) and is automatically dropped whenever its parent lesson is dropped (preventing orphan `(+N more)` reminders).
- **Safe UTF-8 truncation & no orphan headers (`scripts/session-context-dedupe.js`):**
  - `enforceInjectionBudget` uses code-point iteration (`Array.from(line)` in `truncateUtf8`) so 4-byte Unicode characters (e.g., emoji) are never split into invalid lone surrogates.
  - When adding a line exceeds `limit`: if `kept.length === 0` or at least 24 bytes remain after the newline (minimum useful snippet length), the line is truncated with `…` to fit within `limit`. If `kept.length === 1` and that single kept line is a header ending in `:` with fewer than 24 bytes remaining, the orphan header is replaced by the truncated body line so an empty header is never emitted.

### 2. Suppress Foresight and Daily Self-Review After Compaction

`SessionStart` behavior matrix across Claude Code `source` values:

| `SessionStart` source | Foresight (`passive-learn.js`) | Daily self-review (`self-improve.js`) | Carryover lessons (`compaction-carryover.js`) | Hard-block rules & budget/dedupe reset |
| --- | --- | --- | --- | --- |
| `startup` | Shown (increments `shown.json`, scans if due) | Shown (spawns daily cycle if due) | Not shown | Hard-block rules shown |
| `resume` | Shown (does not increment `shown.json`) | Shown | Not shown | Hard-block rules shown |
| `clear` | Shown | Shown | Not shown | Hard-block rules shown; resets `context-budget` & `session-context-dedupe` |
| `compact` | **Suppressed** (`[]`) | **Suppressed** (`null`) | Shown (re-injects session lessons) | Hard-block rules shown; resets `context-budget` & `session-context-dedupe` |

- `scripts/passive-learn.js`: both `foresightLines` (pure cache formatter) and `sessionStartLines` (which only calls `foresightLines` and schedules a background scan—it emits no non-foresight content) return `[]` when `source === 'compact'`.
- `scripts/self-improve.js`: `sessionReminder(snapshot, options = {})` returns `null` when `options.source === 'compact'`.
- `bin/cli.js` (`sessionStart()`): reads and parses `stdin` (`hookInput`, `sessionSource`) *before* the self-review section, skipping both the daily self-review and foresight blocks when `sessionSource === 'compact'`.

## Detailed Implementation Plan

1. `scripts/lesson-hook-relevance.js`: set `MAX_INJECTED_LESSONS = 1`, `MAX_INJECTED_CHARS = 300`, `MAX_INJECTED_TOKENS = 75`; include `lesson.title` in `lessonBlob`; strip OS username safely in `lessonSharesAction`, `commandOverlapBonus`, and `lessonMatchScore`; evaluate eligibility once via `lessonEligibleForToolCall`; add and export `markLessonsSeen`, `rankInjectableLessons`, `takeUnseenLessonsWithRemaining`, and `lessonMatchScore`; update `formatInjectableReminder` to enforce exact `maxChars`, honor `options.maxLessons`, and gracefully omit `moreLine` under tight `maxChars`.
2. `scripts/action-lesson-filter.js`: set `MAX_LESSONS_PER_CALL = 1` and recognize `MORE_HINT` in `capLessonBlocks`.
3. `scripts/context-budget.js`: recognize `MORE_HINT` as a non-deduped sub-line tied to its parent lesson.
4. `scripts/session-context-dedupe.js`: lower `DEFAULT_MAX_INJECTION_BYTES = 300`, add code-point-safe `truncateUtf8`, and replace lone orphan headers when no body fits.
5. `scripts/gates-engine.js`: sort filtered negative lessons in `formatNegativeLessonContext` by `lessonMatchScore`, take at most 1 via `takeUnseenLessonsWithRemaining`, and append `    (+N more: thumbgate lessons)` when `remainingCount > 0`.
6. `scripts/hook-pre-tool-use.js`: call `rankInjectableLessons(..., { record: false })`, pass `[...lessons, ...remainingLessons]` into `maybeBlockOnRisk`, pass `{ remainingCount: remainingLessons.length }` to `formatInjectableReminder`, and call `markLessonsSeen` only when `budgetText` produces non-empty output.
7. `scripts/passive-learn.js`, `scripts/self-improve.js`, `bin/cli.js`: suppress foresight and daily self-review on `source === 'compact'`.
8. Tests & repo checks:
   - Update existing tests pinned to the prior 2-lesson cap (`tests/lesson-action-type.test.js`, `tests/lessons-fit-the-action.test.js`, `tests/lesson-hook-relevance.test.js`).
   - Add synthetic fixture-only tests in `tests/injection-budget.test.js` (no real user logs read) and register the file in `package.json` so `tests/test-suite-parity.test.js` (which verifies every `tests/**/*.test.js` is reachable from `npm test`) passes.
   - Add `.changeset/antigravity-injection-budget.md` so `scripts/changeset-check.js` passes.
   - Run `tests/package-boundary.test.js` under `npm@10.9.2` (whose `npm pack --dry-run --json` array output matches the parser in `package-boundary.test.js`) and `node scripts/design-review-gate.js check` with `Design-Doc: docs/designs/2026-12-23-injection-budget.md`.

## Risks & Mitigations

| Risk / Failure Mode | Impact | Mitigation |
| --- | --- | --- |
| **Risk-blocking starvation:** 1-lesson display cap evicting a high-risk tagged lesson (`deploy-prod`) | Enforcement silently skipped when `THUMBGATE_HOOKS_ENFORCE=1` | `hook-pre-tool-use.js` passes all matched lessons (`[...lessons, ...remainingLessons]`) to `maybeBlockOnRisk`, decoupling security blocking from display budgeting. |
| **Premature seen-store mutation:** marking a lesson seen before a downstream gate blocks the call | Agent never saw the lesson, yet it is suppressed for the rest of the session | `hook-pre-tool-use.js` passes `record: false` to `rankInjectableLessons` and calls `markLessonsSeen` only after all gates allow and `budgetText` emits text. |
| **Advice or hint truncation at 300 bytes** | Long `formatNegativeLessonContext` entries may have trailing `→ advice` or `(+N more)` clipped by `enforceInjectionBudget` | Header + primary lesson line always survive cleanly via `truncateUtf8` (never an orphan header); operators can raise `THUMBGATE_MAX_INJECTION_BYTES` at runtime without code changes; `formatInjectableReminder` reserves room for `(+N more)` up front. |
| **UTF-8 multi-byte character splitting** | Corrupted strings when truncating emoji or CJK characters | `truncateUtf8` iterates Unicode code points via `Array.from(line)` and checks `Buffer.byteLength(..., 'utf8')`. |
| **Rollback:** if 1-lesson / 300-char cap degrades task effectiveness | Higher repeat-mistake rate | Operators can immediately raise `THUMBGATE_MAX_INJECTION_BYTES=600` as an escape hatch, or revert this single PR cleanly. |

## Accepted Trade-Offs

- **Background scans skipped on `compact`:** Returning early on `source === 'compact'` in `bin/cli.js` / `passive-learn.js` also skips spawning `startCycleInBackground` (self-improve) and `startScanInBackground` (passive-learn) during a compaction hook. This is intentional: compaction hooks run mid-session and must stay minimal; both background jobs still run on `startup`.
- **Other `SessionStart` notices on `compact`:** `kiro-thumbs-loop`, `risk-register` pause lines, `mcp-wiring-doctor`, `Top high-risk tags`, and `updateNotice` are left untouched in this PR to stay strictly within the requested scope (stop re-printing foresight and daily self-review after compaction) and avoid breaking unrelated `SessionStart` tests.
- **`PreToolUse` seen-store reset on `compact`:** Resetting `thumbgate-lesson-inject/<sid>.json` on `compact` is deferred to a separate follow-up so this PR stays focused on per-call budgeting and suppressing compaction banners.
- **`designContext` sharing `enforceInjectionBudget`:** `combineWithSessionDedupe` already applies `enforceInjectionBudget` to the combined `PreToolUse` string; refactoring `designContext` out of `combineWithSessionDedupe` is out of scope for this small PR and remains governed by `THUMBGATE_MAX_INJECTION_BYTES`.

## Success Metrics

- **Hard fixture bar (CI-enforced):** Every `PreToolUse` injected lesson string in `tests/injection-budget.test.js` and `tests/lesson-hook-relevance.test.js` is `<= 300` characters (`<= 300` UTF-8 bytes in `enforceInjectionBudget`) with `<= 1` lesson bullet per call.
- **Compaction bar (CI-enforced):** `SessionStart` with `source: 'compact'` emits neither `ThumbGate foresight` nor `ThumbGate daily self-review:`, while `source: 'startup'` continues to emit both.
- **Post-rollout guardrail:** p95 `bytesAfter` in `injection-bytes.jsonl` drops below `300` bytes on `PreToolUse` calls with no regression in `repeatMissesPer100` in `self-improvement-history.jsonl`.

## Alternatives Considered

1. **Enforce the 300-character cap only in `scripts/context-budget.js` (`CALL_CAP = 300`):**
   - Rejected because `context-budget.js` also budgets `UserPromptSubmit` (`scripts/prompt-lessons.js`), which intentionally formats up to 3 prompt-level lessons once per user turn and is pinned by the 673-block replay test in `tests/context-budget.test.js`. Tightening the `PreToolUse` path enforces `<= 300` chars per tool call without breaking prompt-level lesson injection.
2. **Silence `SessionStart` completely on `source === 'compact'`:**
   - Rejected because `tests/compaction-carryover.test.js` (`TG-16`) requires compaction to reset `context-budget` / `session-context-dedupe`, re-inject session carryover lessons, and emit active hard-block rules.
3. **Mark all matched lessons seen instead of only the 1 injected lesson:**
   - Rejected because marking unselected lessons seen would prevent remaining matched lessons from being surfaced on demand on follow-up calls.

## Files

Runtime and configuration:
- `scripts/lesson-hook-relevance.js`
- `scripts/action-lesson-filter.js`
- `scripts/context-budget.js`
- `scripts/session-context-dedupe.js`
- `scripts/gates-engine.js`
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
