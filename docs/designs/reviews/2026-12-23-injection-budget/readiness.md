---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-23-injection-budget.md
doc_sha256: 5cd3ab9dbf5eabe231bb316a68cb7bdb8e67f2d4f343e2e7832d2804db397171
reviewer_run: 9d7edc3bbdd21738421f9367528a6ebf
verdict: GO
blockers: 0
---

# Implementation Readiness Review (`egm-implementation-readiness`): Per-Call Lesson Injection Budget & Compaction Quiet Mode

- **Verdict:** `GO`
- **Blockers:** `0`
- **Majors:** `0`
- **Nits:** `3`
- **Target Document:** `docs/designs/2026-12-23-injection-budget.md`
- **Evaluated Commit:** `bea5223` (`git status` clean, 23 files changed vs `origin/main`)

## 1. Standard Compliance (`implementation-readiness-standard.md`)

- **Core Principle & Zero-Decision Rule — PASS:** The design document pre-determines every constant (`MAX_INJECTED_LESSONS = 1`, `MAX_INJECTED_CHARS = 300`, `MAX_INJECTED_TOKENS = 75`, `MAX_LESSONS_PER_CALL = 1`, `DEFAULT_MAX_INJECTION_BYTES = 300`, `MAX_RECORDED_CALL_IDS = 200`), scoring formula (`lessonMatchScore`, `commandOverlapBonus`, `significantWords`, `lessonBlob`, `lessonSharesAction`, `lessonEligibleForToolCall`), storage format & permissions (`0o700`/`0o600`, temp-file + `renameSync`), cross-hook coordination contract (`pairedWithGateCheck`, `allMatched` -> `maybeBlockOnRisk`, `seenDropped` cross-store sync, deferred `commitEmittedLessons`), and `SessionStart` source matrix (`startup`/`resume`/`clear`/`compact`). Zero architectural or edge-case decisions are left to the implementer.
- **Phasing & Checkpoints — PASS:** `Detailed Implementation Plan` Steps 1–11 partition work cleanly in bottom-up dependency order: leaf utilities (`session-key`, `lesson-hook-relevance`, `action-lesson-filter`, `context-budget`, `prompt-lessons`, `session-context-dedupe`) -> engine & hook orchestration (`gates-engine`, `gate-check-core`, `hook-pre-tool-use`) -> compaction quiet mode (`passive-learn`, `self-improve`, `bin/cli.js`) -> tests, changeset, package-boundary ratchet, and design-review gates.
- **Target Scope & File-Level Traceability — PASS:** `git diff --name-only origin/main..HEAD` lists 23 files (14 runtime/config, 5 tests, 4 design-review artifacts), matching `## Files` (`docs/designs/2026-12-23-injection-budget.md:187-218`) 1-for-1, with only `docs/designs/reviews/2026-12-23-injection-budget/readiness.md` remaining to be written from this review. Zero unapproved adjacent refactors or dependency additions.

## 2. File-by-File Code Traceability Cross-Check

- `scripts/session-key.js:45`: `conversation_id` and `conversationId` added to `resolveSessionKey`; wired across Hook 1 (`scripts/hook-pre-tool-use.js:692`), Hook 2 (`scripts/gates-engine.js:7811, 7819`; `scripts/gate-check-core.js:166, 247`), `UserPromptSubmit` (`bin/cli.js:4400-4403`; `scripts/prompt-lessons.js:289`), and `SessionStart` (`bin/cli.js:4697`).
- `scripts/lesson-hook-relevance.js`: `MAX_INJECTED_LESSONS = 1`, `MAX_INJECTED_CHARS = 300`, `MAX_INJECTED_TOKENS = 75` (`lines 7-9`); `lesson.title` in `lessonBlob` (`107`); `currentUsername()` try/catch guard (`76-78`) used in `lessonSharesAction` (`88`), `commandOverlapBonus` (`165`), `lessonMatchScore` (`183`); `stripLessonMarkup` checked in `lessonEligibleForToolCall` (`202-203`); atomic `0o700`/`0o600` + `renameSync` in `writeSeen` (`233-238`); `hasCallInjectedLesson`, `markLessonsSeen` (`_calls` capped at `200`), `resetSeenSession` (`240-284`); `rankInjectableLessons` returning `{ selected, remaining, allMatched }` and honoring `THUMBGATE_MAX_INJECTION_BYTES` (`286-319`); `takeUnseenLessonsWithRemaining` with `record` flag (`326-341`); code-point-safe UTF-8 `truncateChars` and `formatInjectableReminder` reserving `(+N more)` room (`349-394`).
- `scripts/action-lesson-filter.js`: `MAX_LESSONS_PER_CALL = 1` (`10`); `MORE_HINT` preserved under kept bullets in `capLessonBlocks` (`92, 115-116`).
- `scripts/context-budget.js`: `MORE_HINT` and `✗` bound via `isSub` (`24, 135`); `MORE_HINT` marked `'pass'` (`138`); `seenDropped` tracked and returned from `budgetText` (`154, 172, 176, 207`) and `applyContextBudget` (`212-222`).
- `scripts/prompt-lessons.js`: `readPromptInput` derives `sessionId` via `session-key.resolveSessionKey({ ...parsed, cwd }, { env })` (`289`); `run()` syncs `shown` into `seenStorePath` via `markLessonsSeen` (`315-317`).
- `scripts/session-context-dedupe.js`: `DEFAULT_MAX_INJECTION_BYTES = 300` (`13`); atomic `0o700`/`0o600` `writeState` (`41-55`) and `0o700`/`0o600` `logInjection` (`155-163`); code-point-safe `truncateUtf8` (`94-103`); unindented-only `isHeaderLine` (`115`), orphan header replacement, and trailing blank/header strip (`118-138`).
- `scripts/gates-engine.js`: `formatNegativeLessonContext` precomputes `lessonMatchScore` before sorting (`7488-7491`), reserves UTF-8 byte room for `(+N more)` (`7505-7515`), supports `record: false` and `onSelect` (`7419, 7460, 7493-7495`); both `runAsyncCore` (`7678-7724`) and `runCore` (`7770-7804`) hoist `posturedResult`, standardize `THUMBGATE_HOOK_LESSONS` (`1`/`true`/`yes`/`on`), pass `runEnv`, and defer seen-marking (`pendingSeen` in async path).
- `scripts/gate-check-core.js`: standardized `hookLessonsOn` (`31`); passes `pendingSeen` and `env` to `gatesEngine.runAsync` (`155`); aggregates `seenDropped` in `_budgetMetaOut` (`95, 169-173`); `commitEmittedLessons` (`233-257`) aborts on `block`/`deny`/`ask`, marks seen with `toolUseId` when lesson text survives, or syncs seen without `toolUseId` on `seenDropped > 0`; `evaluateGateCheckBudgeted` (`260-279`) calls `commitEmittedLessons` only when `!first.timedOut` (with `ownPending = null` inside `evaluateGateCheck` preventing late background writes after timeout).
- `scripts/hook-pre-tool-use.js`: `pairedWithGateCheck` (`533-540`), `resolveSessionKey(input)` (`692`), skips retrieval when paired unless `THUMBGATE_HOOKS_ENFORCE` (`695-700`), passes `record: false` (`706`) and `allMatched` to `maybeBlockOnRisk` (`780`), delegates display when paired (`825`), and marks seen / syncs `seenDropped` in standalone mode only when `!pendingAsk` (`828-837`).
- `scripts/passive-learn.js` (`374, 541`), `scripts/self-improve.js` (`164`), `bin/cli.js` (`4650-4720`): `stdin` parsed before self-review; `source === 'compact'` suppresses foresight and daily self-review; `compact`/`clear` resolve `sid` via `resolveSessionKey(hookInput)` and invoke `resetSeenSession(sid)` alongside `resetSession` and `resetSessionContext`.
- `.changeset/antigravity-injection-budget.md`: valid `"thumbgate": patch` changeset matching shipped behavior.

## 3. Confirmation of Adversarial Majors (`adversarial.md`)

All 3 Majors recorded in `docs/designs/reviews/2026-12-23-injection-budget/adversarial.md` are verified resolved in `bea5223`:
1. **Major #1 (`pairedWithGateCheck()` explicit opt-out & test isolation) — RESOLVED:** `scripts/hook-pre-tool-use.js:536` explicitly returns `false` for `THUMBGATE_HOOK_PAIRED === '0' || 'false'` before checking `CLAUDE_PLUGIN_ROOT`, and `tests/injection-budget.test.js:392` deletes `baseEnv.CLAUDE_PLUGIN_ROOT`.
2. **Major #2 (`UserPromptSubmit` session-key parity) — RESOLVED:** `bin/cli.js:4400-4403` and `scripts/prompt-lessons.js:289` both derive `sessionId` through `scripts/session-key.js -> resolveSessionKey`.
3. **Major #3 (`evaluateGateCheckBudgeted` timeout & `ask` abort tests) — RESOLVED:** `tests/injection-budget.test.js:550-576` verifies `permissionDecision: 'ask'` does not create `seenFile`, and `tests/injection-budget.test.js:578-596` verifies `evaluateGateCheckBudgeted` timeout (`timedOut === true`) aborts seen-store commit (`seenFile` absent).

## 4. Test Plan, CI Bars & Rollback Readiness

- **Test Plan & CI Bars — PASS:** `tests/injection-budget.test.js` (637 lines, synthetic fixtures only, zero real user logs) covers every happy-path and edge-case assertion listed in Step 11 and Success Metrics, and is registered in `package.json:1448` (`test:pretooluse-injection`) for `test-suite-parity`. Prior 2-lesson unit tests (`tests/lesson-action-type.test.js`, `tests/lesson-hook-relevance.test.js`, `tests/lessons-fit-the-action.test.js`) and `tests/package-boundary.test.js:1196-1198` (`14.47 -> 14.49 MB`, measured `14,474,798`) are updated in lockstep. Required CI gates (`changeset-check.js`, `package-boundary`, `public-core-boundary`, `public-bundle-ratchet` with `npm@10.9.2`, and `design-review-gate.js check`) are explicitly specified.
- **Rollback & Escape-Hatch Readiness — PASS:** Operators can immediately restore the 600-byte budget at runtime via `THUMBGATE_MAX_INJECTION_BYTES=600` (honored in UTF-8 bytes across both Hook 1 and Hook 2), or revert this single PR cleanly without breaking serialized state (new `_calls` key in `seenStorePath` is optional and ignored by older readers).

## 5. Non-Blocking Nits

1. **[Nit] Implementation plan doc sync (`docs/designs/2026-12-23-injection-budget.md:135, 140`):** Steps 5 and 10 do not explicitly mention the `UserPromptSubmit` `resolveSessionKey` wiring added in `scripts/prompt-lessons.js:289` and `bin/cli.js:4400` when resolving adversarial Major #2.
2. **[Nit] `UserPromptSubmit` `conversationId` casing (`bin/cli.js:4401`, `scripts/feedback-sanitizer.js:164`):** `extractPromptEnvelope` reads `session_id`, `sessionId`, and `conversation_id` (omitting camelCase `conversationId` / `session.id`), which is outside this PR's modified files and safely falls back to env vars / `anon-<hash>-<n>`.
3. **[Nit] Carried-over adversarial Nits 1–2 (`scripts/gates-engine.js:7510, 7825`; `scripts/context-budget.js:123, 125`):** `THUMBGATE_MAX_INJECTION_BYTES` reads `process.env` rather than `runEnv` in `gates-engine.js`, and early returns in `budgetText` omit `seenDropped: 0` (safe because callers coerce with `|| 0` / `> 0`).
