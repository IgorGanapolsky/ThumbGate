# Per-Call Lesson Injection Budget & Compaction Quiet Mode

## Problem

ThumbGate injects prior lessons before tool calls (`PreToolUse`) and session summaries on `SessionStart`. Two context-budget leaks degrade agent signal-to-noise:

1. **Per-call lesson bloat and weak command ranking:**
   - `scripts/lesson-hook-relevance.js` allows `MAX_INJECTED_LESSONS = 2` and `MAX_INJECTED_TOKENS = 150` (~600 chars), and `scripts/action-lesson-filter.js` allows `MAX_LESSONS_PER_CALL = 2`.
   - `scripts/session-context-dedupe.js` sets `DEFAULT_MAX_INJECTION_BYTES = 600`. In addition, when a multi-line lesson block exceeds the byte limit on line 2 (the first bullet), `enforceInjectionBudget` previously broke out after line 1, emitting an orphan header with no lesson body.
   - When multiple lessons share significant words with a command (without hitting the small hardcoded `COMMAND_TERMS` set), `lessonMatchScore` previously returned a flat `1` for every matching lesson instead of ranking by word/command overlap, and `formatNegativeLessonContext` in `scripts/gates-engine.js` did not sort filtered negative lessons by command match score.
2. **Repeated banners after compaction:**
   - When Claude Code compacts a long conversation, it invokes `SessionStart` with `{"source": "compact"}` on stdin.
   - `bin/cli.js` (`sessionStart()`) read `stdin` *after* computing `selfReviewLine` from `scripts/self-improve.js`, and passed `source: 'compact'` into `scripts/passive-learn.js`, which still printed foresight lines (without even incrementing `shown.json`, so they never retired across compactions).

### Non-Goals and Scope Boundaries

- Do **not** alter `TRIVIAL_PROBE_COMMANDS`, `buildForesight`, or `visibleEntries` in `scripts/passive-learn.js` (owned by open PR #6842).
- Do **not** alter admin override, hold matching/release, read-only command denies, lesson-vs-gate conflict resolution, or thumbs-up pre-approval.
- Do **not** change `UserPromptSubmit` prompt-level lesson caps (`scripts/prompt-lessons.js`) or `scripts/context-budget.js` session totals.
- Do **not** change post-compaction carryover of session lessons (`scripts/compaction-carryover.js`) or hard-block digest lines.

## Proposed Design

### 1. At Most One Command-Ranked Lesson Per Tool Call (<= 300 Characters)

- **Hard cap constants:**
  - `scripts/lesson-hook-relevance.js`: set `MAX_INJECTED_LESSONS = 1`, add `MAX_INJECTED_CHARS = 300`, and set `MAX_INJECTED_TOKENS = 75` (`300 / 4`).
  - `scripts/action-lesson-filter.js`: set `MAX_LESSONS_PER_CALL = 1` so `capLessonBlocks` keeps at most one lesson across `[lessonContext, recentContext, behavioralContext]`.
  - `scripts/session-context-dedupe.js`: lower `DEFAULT_MAX_INJECTION_BYTES` from `600` to `300`. Since UTF-8 byte length is always `>=` UTF-16 code-unit length, `Buffer.byteLength(text, 'utf8') <= 300` guarantees `text.length <= 300`.
- **Command-match ranking:**
  - In `scripts/lesson-hook-relevance.js`, export `lessonMatchScore(lesson, { toolName, actionContext })` and add `commandOverlapBonus(lesson, actionContext)`:
    - Preserve the zero-false-positive floor: if `hitTerms.length === 0` and fewer than 2 significant words overlap between `actionContext` (excluding `toolName` and current OS username) and `${lesson.title} ${lessonBlob}`, return `0`.
    - Otherwise score by `hitTerms.length * 3 + sharedWords + cmdBonus + (toolHit ? 1 : 0)` plus existing branch-protection / `/health` bonuses, where `cmdBonus = overlap * 2` when `lesson.lastAction.command` / `metadata.command` / `command` shares `>= 2` significant words with the actual command.
  - In `scripts/gates-engine.js` (`formatNegativeLessonContext`), sort `relevant` by `lessonMatchScore(b, options) - lessonMatchScore(a, options)` with retrieval score (`rerankedScore ?? relevanceScore`) as tie-breaker before calling `takeUnseenLessons(..., { max: MAX_LESSONS_PER_CALL })`.
- **Remaining lessons available on demand:**
  - Add and export `rankInjectableLessons(lessons, options)` in `scripts/lesson-hook-relevance.js` returning `{ selected, remaining }`. Only `selected` (length 0 or 1) is persisted to the per-session seen store; `remaining` lessons stay unseen and retrievable on subsequent calls or via `thumbgate lessons`.
  - Keep `selectInjectableLessons(lessons, options)` returning `rankInjectableLessons(lessons, options).selected` for full backward compatibility.
  - Update `formatInjectableReminder(lessons, { maxChars = MAX_INJECTED_CHARS, remainingCount = 0 })` to compute exact remaining character room after the `<system-reminder>` header, footer, `1. ` prefix, and optional `(+N more: thumbgate lessons)` line, truncating the lesson body with `…` so the full string is strictly `<= 300` characters.
  - In `scripts/hook-pre-tool-use.js`, call `rankInjectableLessons` and pass `{ remainingCount: remainingLessons.length }` to `formatInjectableReminder`.
  - In `scripts/gates-engine.js`, append `  (+N more: thumbgate lessons)` when `relevant.length > negative.length` (subject to the 300-byte `enforceInjectionBudget` cap in `combineWithSessionDedupe`).
- **No orphan headers on truncation:**
  - In `scripts/session-context-dedupe.js` (`enforceInjectionBudget`), when adding the next line would exceed `limit`, if `kept.length === 0` or at least 24 bytes remain after the newline, truncate that line cleanly with `…` so it fits within `limit` instead of dropping the entire lesson body and leaving a bare header.

### 2. Suppress Foresight and Daily Self-Review After Compaction

- `scripts/passive-learn.js`: return `[]` immediately when `source === 'compact'` in both `foresightLines` (line 374, 9 lines below PR #6842's `visibleEntries` hunk so there is no merge conflict) and `sessionStartLines` (line 541).
- `scripts/self-improve.js`: accept optional `options = {}` in `sessionReminder(snapshot, options = {})` and return `null` when `options.source === 'compact'`.
- `bin/cli.js`: in `sessionStart()`, read and parse `stdin` (`hookInput`, `sessionSource`) *before* evaluating the daily self-review block. Skip both the daily self-review block and the foresight block when `sessionSource === 'compact'`, while preserving carryover reminders, hard-block rules, and budget/dedupe resets.

## Detailed Implementation Plan

1. Update `scripts/lesson-hook-relevance.js`:
   - Change `MAX_INJECTED_LESSONS` to `1`, `MAX_INJECTED_TOKENS` to `75`, and add `MAX_INJECTED_CHARS = 300`.
   - Implement `commandOverlapBonus` and refine `lessonMatchScore`.
   - Implement `rankInjectableLessons` and delegate `selectInjectableLessons` to it.
   - Update `formatInjectableReminder` to enforce exact character budgeting (`<= maxChars`) and optional `(+N more: thumbgate lessons)` footer.
2. Update `scripts/action-lesson-filter.js`: set `MAX_LESSONS_PER_CALL = 1`.
3. Update `scripts/session-context-dedupe.js`: set `DEFAULT_MAX_INJECTION_BYTES = 300` and harden `enforceInjectionBudget` line truncation.
4. Update `scripts/gates-engine.js` (`formatNegativeLessonContext`): sort filtered negative lessons by `lessonMatchScore`, take at most 1 via `takeUnseenLessons`, and append `(+N more: thumbgate lessons)` when additional relevant lessons exist.
5. Update `scripts/hook-pre-tool-use.js`: switch from `selectInjectableLessons` to `rankInjectableLessons` and pass `{ remainingCount: remainingLessons.length }` to `formatInjectableReminder`.
6. Update `scripts/passive-learn.js`, `scripts/self-improve.js`, and `bin/cli.js` (`sessionStart()`) so `source === 'compact'` suppresses both foresight and daily self-review.
7. Update existing unit tests asserting the old 2-lesson cap (`tests/lesson-action-type.test.js`, `tests/lessons-fit-the-action.test.js`, `tests/lesson-hook-relevance.test.js`), add fixture-only verification in `tests/injection-budget.test.js`, register it in `package.json`, and add `.changeset/antigravity-injection-budget.md`.
8. Verify with focused tests, `tests/test-suite-parity.test.js`, `tests/package-boundary.test.js` under `npm@10.9.2`, `scripts/changeset-check.js`, and `scripts/design-review-gate.js`.

## Alternatives Considered

1. **Enforce the 300-character cap only in `scripts/context-budget.js` (`CALL_CAP = 300`):**
   - Rejected because `context-budget.js` also budgets `UserPromptSubmit` (`scripts/prompt-lessons.js`), which intentionally formats up to 3 prompt-level lessons once per user turn and is pinned by `tests/context-budget.test.js` (673-block replay expecting all lessons shown). Tightening the PreToolUse formatters (`lesson-hook-relevance.js`, `action-lesson-filter.js`, `session-context-dedupe.js`) enforces the 300-char bar on every tool call without regressing prompt-level lesson injection.
2. **Silence `SessionStart` completely on `source === 'compact'`:**
   - Rejected because `tests/compaction-carryover.test.js` (TG-16) explicitly requires compaction to reset `context-budget` / `session-context-dedupe`, re-inject session carryover lessons, and emit active hard-block rules. Suppressing only foresight and daily self-review removes repetitive noise while keeping safety-critical carryover intact.
3. **Drop remaining lessons permanently by marking all matches seen:**
   - Rejected because marking cut lessons seen would hide them when a follow-up call hits the same command family. Marking only the 1 selected lesson seen keeps remaining matches available on demand.

## Files

- `scripts/lesson-hook-relevance.js`
- `scripts/action-lesson-filter.js`
- `scripts/session-context-dedupe.js`
- `scripts/gates-engine.js`
- `scripts/hook-pre-tool-use.js`
- `scripts/passive-learn.js`
- `scripts/self-improve.js`
- `bin/cli.js`
- `package.json`
- `.changeset/antigravity-injection-budget.md`
- `tests/injection-budget.test.js`
- `tests/lesson-action-type.test.js`
- `tests/lesson-hook-relevance.test.js`
- `tests/lessons-fit-the-action.test.js`
- `docs/designs/2026-12-23-injection-budget.md`
- `docs/designs/reviews/2026-12-23-injection-budget/concepts_brief.md`
- `docs/designs/reviews/2026-12-23-injection-budget/comprehension.md`
- `docs/designs/reviews/2026-12-23-injection-budget/adversarial.md`
- `docs/designs/reviews/2026-12-23-injection-budget/readiness.md`
