# Double Thumbs: Emphasis Strength (`1 | 2`) Across Capture, Ranking, and Opt-In Gating

*   **Author:** Antigravity
*   **Status:** Proposed
*   **Date:** 2026-12-26
*   **Linear Issue:** AGENT-4391 (building on merged PR #6901)

--------------------------------------------------------------------------------

## Overview

ThumbGate intercepts AI coding agent tool calls before execution (the `PreToolUse` hook path), captures human thumbs-up/thumbs-down feedback, promotes actionable lessons into local memory, and compiles repeated or human-flagged command failures into pre-action rules.

PR #6901 already extended `scripts/feedback-quality.js` (`detectFeedbackSignal`) to recognize emphasized thumbs—such as `👎👎`, `👍👍`, `"double thumbs down"`, `"two thumbs up"`, `"a huge thumbs down: ..."`, and `"2 thumbs down: ..."`—and return `{ signal: 'up' | 'down', confidence, match, strength: 1 | 2 }`. However, every downstream surface currently discards `strength`.

This design wires `strength: 1 | 2` end-to-end across validation, persistence, capture surfaces, sync/export, lesson retrieval/ranking, and gate prioritization, while keeping blocking **strictly opt-in** (warn-by-default for both strength 1 and strength 2) via the existing `THUMBGATE_THUMBS_DOWN_BLOCKS` environment variable.

## Problem

1. **Emphasis is dropped immediately after detection.**
   - `scripts/feedback-schema.js` has no `strength` field, normalizer, or validator.
   - `scripts/feedback-loop.js` (`captureFeedback`) does not validate or save `strength` on `feedbackEvent` (`feedback-log.jsonl`) or `memoryRecord` (`memory-log.jsonl`), and `scripts/feedback-actor.js` (`findNearDuplicate`) omits `strength` when an agent enriches an earlier bare human double thumb.
   - `scripts/feedback-history-distiller.js` (`isTypedThumbsDown` — the guard on `auto-capture`-tagged prompt-hook captures that rejects non-thumb prose) does not recognize the leading emphasis words defined in `scripts/feedback-quality.js` (`LOUD_WORDS`), causing `"double thumbs down: skipped tests"`, `"a huge thumbs down: ..."`, and `"2 thumbs down: ..."` to fail validation and be rejected.
   - `bin/cli.js` (`capture` and `hookAutoCapture`), `scripts/cli-schema.js` (CLI flag registry), `scripts/cli-feedback.js` (`processInlineFeedback`), `scripts/claude-feedback-sync.js` (recovers missed thumbs from Claude Code history JSONL), `scripts/cloud-setup.js` (`forwardCloudFeedback` for cloud containers), `scripts/remote-feedback-capture.js` (HTTP client posting to `/v1/feedback/capture`), `scripts/lesson-export.js` (`buildLessonExport` for hosted sync), and `scripts/hosted-feedback-sync.js` (both push/ingest via `sanitizeSyncRow` and pull via `syncHostedFeedback`) do not accept, export, or forward `strength`. Furthermore, `bin/cli.js capture` only probes 1–2 positional words for a signal, missing 3- and 4-word phrases like `double thumbs down` or `a huge thumbs down`.
   - `scripts/tool-registry.js` (`capture_feedback` and its alias `capture_memory_feedback`) and `adapters/mcp/server-stdio.js` do not expose `strength` in the MCP tool schema or preserve it explicitly across receipt pairing (enrichment that attaches the matching recent action receipt to a feedback payload before calling `captureFeedback`).
   - `src/api/server.js` `detectFeedbackSignalFromPrompt` (the Enterprise Chat / dashboard query helper called by `buildFeedbackSection` to filter and display recent feedback rows) returns only `'negative' | 'positive' | null` and ignores emoji/double-thumb emphasis; `classifyEnterpriseChatTopic` also misses emoji-only queries (`👎👎`/`👍👍`). Its HTTP capture endpoints (`POST /v1/feedback/capture` and `HEAD`/`GET`/`POST /feedback/quick`) do not validate or forward `strength`.
2. **Retrieval and rule ranking treat strength-2 and strength-1 identically.** Emphasized lessons get no ranking boost in lesson retrieval, reranking, prompt reminders, or lesson search (both JSONL and SQLite FTS5), and strength-2 rules get no priority ordering under the free-tier learned-gate cap (`FREE_TIER_MAX_GATES`) or proven-check ordering.
3. **Warn vs block for strength 2 is not yet wired.** Per [the 1 Dec / 4 Dec 2026 decision record](../decisions/2026-12-01-one-thumb-blocks.md) (Section 6), rules learned from human thumbs-downs warn by default so unexpected refusals do not block a user's follow-up fix; blocking is opt-in via `THUMBGATE_THUMBS_DOWN_BLOCKS`. Strength-2 enforcement must follow that same opt-in contract and must never block by default.

## Goals and Non-Goals

### Goals

*   Validate and store integer `strength` (`1 | 2`, default `1`) on every feedback event (`feedback-log.jsonl`), promoted memory record (`memory-log.jsonl`, monotonic max on merge), and SQLite lesson row (`lessons.sqlite`, monotonic max on upsert/dedup/compaction).
*   Record `strength: 2` (omitted when `1`, keeping legacy JSON minimal) on auto-promoted gates, condition rules, and thumbs-down hold records backed by strength-2 feedback, and record `humanStrength: 2` (omitted when `1`) strictly on non-quarantined `action: 'block'` `hardDeny` gates backed by counted human strength-2 feedback.
*   Accept, export, push, and pull `strength` across the capture CLI (`--strength=1|2` and positional phrases such as `a huge thumbs down` / `double thumbs down` / `👎 👎` / `👎👎`), prompt hook (`hookAutoCapture`), MCP `capture_feedback` / `capture_memory_feedback`, `src/api/server.js` (`classifyEnterpriseChatTopic`, `detectFeedbackSignalFromPrompt`, `POST /v1/feedback/capture`, `HEAD`/`GET`/`POST /feedback/quick`), history sync (`scripts/claude-feedback-sync.js`), and cloud-to-laptop sync (`scripts/cloud-setup.js`, `scripts/remote-feedback-capture.js`, `scripts/lesson-export.js`, `scripts/hosted-feedback-sync.js`), preserving `reviewOrigin`/`actor` trust boundaries across sync.
*   Weight strength-2 lessons higher across retrieval and ranking surfaces without allowing an unrelated strength-2 lesson with zero lexical/semantic overlap to cross retrieval cutoffs because of strength.
*   Prioritize strength-2 rules ahead of strength-1 rules within their tier during gate loading (`scripts/gates-engine.js`) and check ordering (`scripts/lesson-to-check.js`).
*   Preserve warn-by-default for both strength 1 and strength 2; govern opt-in blocking strictly via the existing `THUMBGATE_THUMBS_DOWN_BLOCKS` environment variable (trimmed, case-insensitive):
    *   Unset, `''`, `'0'`, or any unrecognized value → `'off'` (default: both strength-1 and strength-2 thumbs-down gates warn only).
    *   `'1'` → `'all'` (existing opt-in: blocks both strength-1 and strength-2 human `hardDeny` thumbs-down gates).
    *   `'strong'`, `'2'`, or `'double'` → `'strong'` (opt-in: blocks **only** strength-2 human `hardDeny` gates with `humanStrength === 2`; strength-1 gates remain warn-only).

### Non-Goals

*   Making strength-2 thumbs-down block by default (explicitly forbidden).
*   Adding a third strength level (`3+`), custom score weights, or new environment variables.
*   Status line, liveness, or feel-alive UI changes.
*   Kiro IDE/agent implicit-signal regex expansion (`scripts/kiro-thumbs-loop.js` / `scripts/kiro-hook-gate.js`; explicit CLI/MCP/Claude hook captures remain covered).
*   Modifying `DEFAULT_HARD_BLOCK_GATE_IDS` (catastrophic commands, secrets, self-protection) or `lesson-to-check` `REPEAT_BLOCK_MIN = 3` (whose enabled checks set `proven: true`, which blocks by default).
*   Adding new GitHub Actions workflows or modifying branch protection / ship policy.

## Background: How the Modified Subsystems Work Today

To make this design self-contained, here is how each touched subsystem operates on `main`:

*   **PreToolUse gate evaluation (`scripts/gates-engine.js`):** Before an agent executes a tool call, the `PreToolUse` hook invokes `gates-engine.js`. `loadGatesConfig(configPath, harnessPath, options)` loads the primary gate config (`configPath`, or the default config when `configPath` is omitted), then—when `!configPath`—loads project-scoped auto-promoted gates from `autoConfigPath` (`<feedbackDir>/auto-promoted-gates.json`), lesson checks from `<feedbackDir>/lesson-checks.json`, and optional owner-authored rules from `extra-gates.json` (whose `hardDeny` IDs live in `EXTRA_HARD_DENY_GATE_IDS`, which always block locally independent of `THUMBGATE_THUMBS_DOWN_BLOCKS`). Core destructive/secret/self-protect rules (`DEFAULT_HARD_BLOCK_GATE_IDS`) always refuse; all other learned rules and holds warn by default unless opted into blocking via `THUMBGATE_THUMBS_DOWN_BLOCKS`, strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1` or `THUMBGATE_GOVERNANCE_MODE=live`), or `THUMBGATE_HARD_BLOCK_GATES`.
*   **Tenant/store scoping via `hardDenyKey(id)`:** `gates-engine.js` uses `tenantDataScope()` (an `AsyncLocalStorage` context active only inside hosted multi-tenant API requests; `null` in local CLI/hook mode). `hardDenyKey(id)` returns `${tenantId}:${feedbackDir}\0${id}` when scoped, or `\0${id}` in local mode. Both `loadGatesConfig` and `gateBlocks` / `earnedHardBlock` run inside the same `tenantDataScope()` context (or both local with empty prefix `\0`), so `hardDenyKey(id)` produces the same key on insert and lookup. Passing `{ feedbackDir }` to `loadGatesConfig` tells `getAutoGatesPath(options)` which store's `auto-promoted-gates.json` to load while using the active prefix.
*   **Auto-promoted gates, quarantine, and loosening (`scripts/auto-promote-gates.js`, `scripts/self-improve.js`):** `groupNegativeFeedback` groups negative feedback by executable action. Entries with `reviewOrigin === 'human'` and `isCountedHumanFeedback(entry) === true` (which excludes automated/agent/guessed/audit rows) increment `humanCount`; at `HUMAN_BLOCK_THRESHOLD = 1`, `buildGateRule` creates a gate with `action: 'block', hardDeny: true, humanCount`. Non-human entries increment only `count`, creating a `warn` gate at `WARN_THRESHOLD = 1` and upgrading to `action: 'block'` **without** `hardDeny: true` at `BLOCK_THRESHOLD = 3`. `buildConditionRule` handles behavioral condition gates (such as `repeat-after-deny`); condition rules are never `hardDeny`. Before persisting a new or upgraded `block` gate, `promote` runs a regression check (and optional replay audit) against past allowed audit calls; if it would cause false blocks, it **quarantines** the gate by downgrading `action` to `'warn'` (setting `quarantined: true`) or skipping the upgrade. Separately, `scripts/self-improve.js` (`thumbgate improve --apply`) can loosen a noisy `block` gate back to `'warn'` by setting `action: 'warn'` and deleting `hardDeny`.
*   **Intent variants (`gateForIntentMatch` in `scripts/gates-engine.js`):** Learned gates may store a structured `intent` (`command-family` or `delete-path`) matching reworded spellings of the same action (flag order, quoting, path aliases). When a call matches only via `intent` (`matchDetails.intentOnly === true`), `gateForIntentMatch` downgrades the match to `warn` unless `THUMBGATE_INTENT_GATES=enforce`, strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1` / `THUMBGATE_GOVERNANCE_MODE=live`) is on, or `gate.hardDeny === true` and `THUMBGATE_THUMBS_DOWN_BLOCKS` opts that gate into blocking.
*   **Read-only fast path (`scripts/read-only-fast-path.js`):** Clearly read-only calls (`Read`, `Glob`, `Grep`, safe read-only shell commands) skip loading the full gate engine and run only secret, canary-file (decoy credential touch detection), and security-baseline checks—unless `fastPathAllowed(env)` returns `false` (strict mode, `THUMBGATE_HARD_BLOCK_GATES`, or `THUMBGATE_THUMBS_DOWN_BLOCKS` active).
*   **Lesson checks (`scripts/lesson-to-check.js`):** Alongside `auto-promoted-gates.json`, `lesson-to-check.js` drafts command/tool checks into `<feedbackDir>/lesson-checks.json` from all counted human thumbs-downs (`downs`), backtests them against 30 days of Bash transcripts, and counts distinct human downs per key (`repeatCount(key, downs)`). Checks that pass backtesting (<2% false blocks over 50+ calls) or hit `REPEAT_BLOCK_MIN = 3` become `status: 'enabled'` (`proven: true`, loaded into `PROVEN_LESSON_GATE_IDS`, which blocks by default). When multiple thumbs-downs share the same pattern, subsequent checks are marked `coveredBy` the first enabled check and skipped by `gatesFromChecks`. On `main`, `gatesFromChecks` currently emits `proven` and `warn` checks interleaved, followed by `wide` companion warnings; `gates-engine.js` slices to the remaining free-tier cap (`room` slots left under `FREE_TIER_MAX_GATES`) and prepends `proven` gates ahead of built-in warn gates.
*   **Lesson synthesis, SQLite mirror, and bare-thumb enrichment (`scripts/lesson-synthesis.js`, `scripts/lesson-db.js`, `scripts/feedback-loop.js`, `scripts/feedback-actor.js`):** When a newly captured lesson is similar to an existing lesson in `memory-log.jsonl`, `mergeIntoExisting` increments `occurrences` in place. Captures also dual-write to `lessons.sqlite` via `upsertLessonInTransaction`, which looks up existing rows by `(projectKey, sourceRecordId)` (`prior`), checks legacy ID collisions (`lookup`), and deduplicates by content (`findDuplicate`, which uses a 2-layer exact/Jaccard lookup) while `compactLessons` merges duplicate rows prioritizing `importance` then `timestamp`. Right after a thumbs-down, `repeatEnforcementFor` calls `gatesEngine.gateBlocks(auto.id)` to report truthfully whether the action now warns or blocks. When a person types a bare thumb (`👎` / `👎👎`, logged as unpromoted) and an agent calls MCP `capture_feedback` minutes later with `whatWentWrong`/`whatToChange`, `findNearDuplicate` detects the recent bare human thumb (`enrichedDuplicateOf`) so `captureFeedback` creates the promoted `memoryRecord` without appending a duplicate `feedback-log.jsonl` row.
*   **Thumbs-down holds (`scripts/send-gate.js`, `applyThumbHold` in `bin/cli.js`):** Distinct from durable rules, a hold (`thumbs-down-hold`) is a temporary session pause placed right after a thumbs-down on the action that drew it, cleared by `"go ahead"` or a thumbs-up. It warns by default unless opted into `THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold` or strict mode.
*   **Retrieval pipelines:** ThumbGate reads lessons through three entry points:
    1. *PreToolUse / MCP `retrieve_lessons`* (`scripts/lesson-retrieval.js`): runs either the default **pragmatic path** (`scripts/pragmatic-hybrid-search.js` computing `scoreRelevance` + `attributeBoost`, fusing lexical/dense ranks via scale-free Reciprocal Rank Fusion (RRF), then calling `rerankLessons` from `scripts/lesson-reranker.js`) or the **classic path** (`scoreRelevance` → `rerankLessons`). Scores are un-clamped positive floats.
    2. *UserPromptSubmit prompt reminder* (`scripts/prompt-lessons.js`): independent lexical/tag matcher (`scorePromptLesson` → `selectPromptLessons` → `formatPromptReminder`) that injects up to 3 matching lessons into `<system-reminder>` before the agent's first tool call, sorted by match score, then occurrence count (`seen`), then recency order (`index`), formatted with `[scope: ...]`.
    3. *Interactive / MCP `search_lessons`* (`scripts/lesson-search.js` + optional SQLite FTS5 `scripts/lesson-db.js`): tries SQLite FTS5 first (`tryFts5Search`, when `projectKey` is not filtered), else scores JSONL rows with `evidenceScore` (lexical overlap, required `> 0`) + `priorScore` (recency/error priors, using `memory` and its linked `sourceFeedback` row from `feedback-log.jsonl`) and reranks top-50 via `lesson-reranker.js`.

## Plan

### 1. Schema, Validation & Persistence (`strength: 1 | 2`)

```text
User Input (CLI / Prompt Hook / MCP / HTTP API / History Sync / Hosted Sync)
       │
       ▼
detectFeedbackSignal() or explicit strength (1 | 2)
       │
       ▼
scripts/feedback-schema.js: normalizeFeedbackStrength + validateFeedbackMemory
       │
       ▼
scripts/feedback-loop.js: captureFeedback
  ├── feedback-log.jsonl        { ..., strength: 1 | 2 }
  ├── memory-log.jsonl          { ..., strength: 1 | 2 }  (mergeIntoExisting: Math.max)
  ├── lessons.sqlite            strength INTEGER NOT NULL DEFAULT 1 (upsert/dedup/compact: MAX)
  └── auto-promoted-gates.json  { ..., strength?: 2, humanStrength?: 2 } (omitted when 1)
```

*   **`scripts/feedback-quality.js`:**
    *   Export the existing `LOUD_WORDS` regex constant (`/^\s*(?:a\s+)?(?:double|triple|two|three|2x?|3x?|big|huge|massive)\s+(?=th?u)/i`) so `scripts/feedback-history-distiller.js` reuses the exact same emphasis prefix without regex drift.
*   **`scripts/feedback-schema.js`:**
    *   Export `VALID_STRENGTHS = new Set([1, 2])` and `normalizeFeedbackStrength(value, { strict = false } = {})`:
        *   `value == null` → `1`.
        *   `typeof value === 'string'`: trim whitespace; if `''` → `null` when `strict: true` and `1` when `strict: false`; if `'1'` → `1`; if `'2'` → `2`.
        *   `typeof value === 'number'`: `1` → `1`, `2` → `2`.
        *   Any other explicit value (`0`, `3`, `1.5`, `NaN`, `'high'`, `true`, objects): returns `null` when `strict: true`, and `1` when `strict: false`.
    *   In `validateFeedbackMemory(memory)`: if `memory.strength != null` and `!VALID_STRENGTHS.has(memory.strength)`, push `'strength: must be 1 or 2 when provided'`.
    *   In `resolveFeedbackAction(params)`: compute `const strength = normalizeFeedbackStrength(params.strength);` and attach `strength` onto `action.memory` for both negative (`store-mistake`) and positive (`store-learning`) actions.
*   **`scripts/feedback-loop.js` (`captureFeedback`, `repeatEnforcementFor`) & `scripts/feedback-actor.js` (`findNearDuplicate`):**
    *   In `captureFeedback(params, options)`:
        *   If `params.strength != null && !(typeof params.strength === 'string' && params.strength.trim() === '')`, validate via `normalizeFeedbackStrength(params.strength, { strict: true })`. If `null`, return `{ accepted: false, reason: 'Invalid strength "...". Use 1 or 2.' }` before any disk writes.
        *   Otherwise (omitted/blank), use `.some(...)` over `[params.context, params.whatWentWrong, params.whatWorked]`: if **any** field yields a `detectFeedbackSignal(field)` match whose normalized polarity (`normalizeSignal(detected.signal)`, `feedback-loop.js`'s polarity normalizer mapping `'up'/'down'` to `'positive'/'negative'`) equals `signal` AND `detected.strength === 2`, inherit `strength = 2`; else `1`.
        *   In `scripts/feedback-actor.js` (`findNearDuplicate`), return `strength: Number(row.strength) === 2 ? 2 : 1` on the duplicate descriptor. When `captureFeedback` enriches a bare human thumb (`enrichedDuplicateOf`), set `strength = Math.max(strength, dupe.strength || 1)` before constructing both `feedbackEvent` (returned in the response) and `memoryRecord` (written to `memory-log.jsonl`).
        *   Persist `strength` (`1 | 2`) on `feedbackEvent` and pass `strength` into `resolveFeedbackAction(...)` so `memoryRecord.strength` is `1` or `2`.
    *   In `repeatEnforcementFor(feedbackEvent, feedbackDir)`:
        *   Pass `{ feedbackDir }` into `loadGatesConfig(undefined, undefined, { feedbackDir })` so `HARD_DENY_GATE_KEYS` and `STRONG_HARD_DENY_GATE_KEYS` reflect the store just written to.
        *   Call `gateBlocks(auto.id)` (which delegates to `earnedHardBlock(auto.id)` and honors both `=1` and `=strong`).
        *   When `!refuses`: include `THUMBGATE_THUMBS_DOWN_BLOCKS=strong` in the opt-in hint **only** when `auto.action === 'block' && auto.hardDeny === true && Number(auto.humanStrength) === 2` (exact match with `STRONG_HARD_DENY_GATE_KEYS` eligibility).
*   **`scripts/feedback-history-distiller.js` (`isTypedThumbsDown`):**
    *   Import `LOUD_WORDS` from `./feedback-quality` and strip a leading `LOUD_WORDS` match before testing the leading `👎` / `thumbs down` pattern so `"double thumbs down: skipped tests"`, `"a huge thumbs down: ..."`, and `"2 thumbs down: ..."` all return `true` (and are no longer rejected with `NOT_RECORDED` by `feedback-loop.js`).
*   **`scripts/lesson-synthesis.js` (`mergeIntoExisting`):**
    *   Set `strength: Math.max(Number(existingLesson.strength) || 1, Number(newRecord.strength) || 1, Number(newFeedbackEvent && newFeedbackEvent.strength) || 1)` (monotonic max with no `||` short-circuit).
*   **`scripts/lesson-db.js`:**
    *   Add idempotent migration `ALTER TABLE lessons ADD COLUMN strength INTEGER NOT NULL DEFAULT 1` in `upgradeProjectColumns`.
    *   In `parseRow`: normalize `strength: Number(row.strength) === 2 ? 2 : 1`.
    *   In `findDuplicate`: select and return `strength` in **both** Layer 1 (exact normalized text) and Layer 2 (Jaccard candidate query).
    *   In `upsertLessonInTransaction`: select `strength` in `prior` and `lookup` (collision check). Compute `const incomingStrength = Math.max(Number(memoryRecord?.strength) || 1, Number(feedbackEvent?.strength) || 1)`. On `findDuplicate` hit, only execute `UPDATE lessons SET strength = MAX(COALESCE(strength, 1), ?) WHERE id = ?` when `incomingStrength > (Number(duplicate.strength) || 1)` (avoiding unnecessary FTS5 `lessons_au` trigger churn on strength-1 duplicates). On `INSERT OR REPLACE`, write `Math.max(Number(prior?.strength) || 1, Number(collision?.strength) || 1, incomingStrength)`.
    *   In `compactLessons`: select `strength`; keep survivor priority order as `importance` → `strength` → `timestamp`; compute `maxStrength` across each duplicate cluster and run `UPDATE lessons SET strength = 2 WHERE id = ?` inside the compaction transaction whenever the surviving row has `strength < 2` and any merged/deleted duplicate in the cluster had `strength === 2`.
    *   In `searchLessons`: select `strength` and order FTS5 matches using `bm25(lessons_fts) * (CASE WHEN l.strength = 2 THEN 1.25 ELSE 1.0 END)`.

### 2. Capture, Sync & API Entry Points

*   **Capture CLI (`bin/cli.js`, `scripts/cli-schema.js`):**
    *   Document `--strength` (`1 | 2`) on the `capture` command in `scripts/cli-schema.js`.
    *   In `bin/cli.js` `capture`: if `--strength` was explicitly supplied (`Object.prototype.hasOwnProperty.call(args, 'strength')`), reject blank (`''`) or invalid values (`normalizeFeedbackStrength(args.strength, { strict: true }) == null`) with an error to stderr and exit code 1.
    *   For positional signal detection when `--feedback` is omitted, define `isPureSignalPhrase(phrase, detected)` using `isGenericFeedbackText` and `normalizeFeedbackSignal` from `scripts/feedback-quality.js`: returns `true` iff `detected` is non-null AND either:
        *   `phrase` is same-polarity thumb emoji only: `/^(?:(?:👎[\u{1F3FB}-\u{1F3FF}]?\s*)+|(?:👍[\u{1F3FB}-\u{1F3FF}]?\s*)+)$/u`, OR
        *   `isGenericFeedbackText(phrase, normalizeFeedbackSignal(detected.signal))` is `true` (which strips `LOUD_WORDS` and checks exact generic/fuzzy/shorthand phrases with no trailing words).
    *   Probe **longest pure signal first** using **sequential fallthrough** (`if (!signal && ...)`):
        1. If `!signal && positionalArgs.length >= 4`: test `fourWords = positionalArgs.slice(0, 4).join(' ')`; accept (consuming 4 args) only if `detectFeedbackSignal(fourWords)` matches with `detected.strength === 2` AND `isPureSignalPhrase(fourWords, detected)` (handles unquoted `a huge thumbs down`).
        2. If `!signal && positionalArgs.length >= 3`: test `threeWords = positionalArgs.slice(0, 3).join(' ')`; accept (consuming 3 args) only if `detectFeedbackSignal(threeWords)` matches with `detected.strength === 2` AND `isPureSignalPhrase(threeWords, detected)` (handles unquoted `double thumbs down`).
        3. If `!signal && positionalArgs.length >= 2`: test `twoWords = positionalArgs.slice(0, 2).join(' ')`; accept (consuming 2 args) only if `detectFeedbackSignal(twoWords)` matches AND `isPureSignalPhrase(twoWords, detected)` (handles `thumbs down`, `👎 👎`, `👍 👍` without swallowing trailing context).
        4. If `!signal`: test `oneWord = positionalArgs[0]`; accept (consuming 1 arg) whenever `detectFeedbackSignal(oneWord)` matches (preserving backwards compatibility for `thumbgate capture "👎👎 skipped tests" "run npm test"` and `thumbgate capture "double thumbs down: skipped tests" "run npm test"` while capturing `detected.strength`, as well as pure `👎`, `👎👎`, `"double thumbs down"`).
        5. If `!signal`: fall back to the existing keyword check on `positionalArgs[0]` (1 arg, `detectedStrength = undefined`).
    *   Precedence & text-inference preservation: if `--strength` was explicitly supplied, pass that validated integer (`1 | 2`); else if positional detection observed `detected.strength === 2`, pass `2`; else pass `undefined` so `captureFeedback` can still infer `strength = 2` from `--context` / `--what-went-wrong` / `--what-worked` (and default to `1` otherwise).
    *   Always include `strength: ev.strength || 1` in `--json` output, and print `  Strength    : 2 (double)` in text output when `ev.strength === 2`.
*   **Prompt hook & sync (`bin/cli.js` `hookAutoCapture`, `scripts/cli-feedback.js`, `scripts/claude-feedback-sync.js`, `scripts/cloud-setup.js`, `scripts/remote-feedback-capture.js`, `scripts/lesson-export.js`, `scripts/hosted-feedback-sync.js`):**
    *   `bin/cli.js` `hookAutoCapture`: pass `strength = detected.strength === 2 ? 2 : 1` into `processInlineFeedback`, `applyThumbHold`, and `forwardCloudFeedback`.
    *   `scripts/cli-feedback.js`: accept `strength` in `processInlineFeedback`, forward to `captureFeedback`, and print `👎👎 Double thumbs down recorded` / `👍👍 Double thumbs up recorded` in `formatCliOutput` when `Number(feedbackResult?.strength ?? feedbackResult?.feedbackEvent?.strength) === 2`.
    *   `scripts/claude-feedback-sync.js`: preserve `strength: detected.strength === 2 ? 2 : 1` on `toHistoryCandidate` and pass it into `captureFeedback`.
    *   `scripts/cloud-setup.js` (`forwardCloudFeedback`): pass `--strength=2` CLI argument to `remote-feedback-capture.js` when `Number(payload.strength) === 2`.
    *   `scripts/remote-feedback-capture.js`: normalize `params.strength` (and CLI `--strength`) with `normalizeFeedbackStrength(..., { strict: true })` (failing fast on blank or invalid explicit CLI `--strength`), and write integer `2` (or explicit `1`) into `body.strength` on the JSON POST body to `/v1/feedback/capture`.
    *   `scripts/lesson-export.js` (`buildLessonExport`): export `strength: normalizeFeedbackStrength(lesson.strength)` alongside `reviewOrigin` and `actor` (when present) so hosted sync preserves both emphasis and provenance.
    *   `scripts/hosted-feedback-sync.js`:
        *   **Push/ingest (`sanitizeSyncRow`):** include `strength: normalizeFeedbackStrength(row.strength)` in the explicit allowlists of **both** `kind === 'feedback'` and `kind === 'lesson'` so `maybeSpawnHostedPush()` / `pushToHosted()` / `ingestRows()` never strip `strength: 2`.
        *   **Pull (`syncHostedFeedback`):** pass `strength: normalizeFeedbackStrength(lesson.strength)` into `capture(...)`, and preserve `lesson.reviewOrigin` / `lesson.actor` when present (only defaulting missing `lesson.reviewOrigin` to `'human'` for legacy rows where `lesson.actor !== 'agent' && lesson.actor !== 'relayed'`, so an `agent_relayed` or agent-authored API call with `strength: 2` cannot escalate into a counted local `'human'` `humanStrength: 2` gate on pull).
*   **MCP `capture_feedback` (`scripts/tool-registry.js`, `adapters/mcp/server-stdio.js`):**
    *   Add optional `strength: { type: 'integer', enum: [1, 2], description: 'Optional emphasis level: 1 = normal thumb (default), 2 = double thumb (ranks higher in retrieval and rule priority; warn vs block still follows THUMBGATE_THUMBS_DOWN_BLOCKS).' }` to both `capture_feedback` and its alias `capture_memory_feedback` in `scripts/tool-registry.js`.
    *   In `adapters/mcp/server-stdio.js` `case 'capture_feedback'`, explicitly forward `...(args.strength !== undefined ? { strength: args.strength } : {})` after `...pairedFeedback` so receipt pairing cannot drop it.
*   **Server Enterprise Chat & HTTP API (`src/api/server.js`):**
    *   In `classifyEnterpriseChatTopic(prompt)`: add `👎|👍` to the feedback topic regex so emoji-only queries such as `"show me 👎👎 from this week"` route to `'feedback'` (`buildFeedbackSection`) rather than `'overview'`.
    *   `detectFeedbackSignalFromPrompt(prompt)` returns `{ signal: 'negative' | 'positive', strength: 1 | 2 } | null`:
        1. Compute `wantsNeg = /mistake|wrong|fail|negative|thumbs?[\s-]*down|block|👎/iu.test(prompt)` and `wantsPos = /positive|thumbs?[\s-]*up|worked|success|wins?\b|good|👍/iu.test(prompt)`. If `wantsNeg && wantsPos` (mixed query such as `"thumbs down and thumbs up"` or `"👎 and 👍"`), return `null`.
        2. Resolve base polarity & strength: check `detectFeedbackSignal(prompt)` from `scripts/feedback-quality.js` (maps `'down' -> 'negative'`, `'up' -> 'positive'`); if null, fall back to `wantsNeg ? 'negative' : (wantsPos ? 'positive' : null)` with base strength `1`. If still null, return `null`.
        3. Check polarity-aligned emphasis even when Step 2 matched with strength `1` (so `"thumbs down: show me double thumbs down"` also yields `strength: 2`), splitting thumb nouns from non-thumb nouns so ordinary count queries like `"show me 2 mistakes today"` or `"list two mistakes"` stay `strength: 1`:
           *   Thumb-noun emphasis (allows cardinals + multipliers + emphasis): `/\b(?:double|triple|two|three|2x?|3x?|big|huge|massive|strong|emphatic)\s+thumbs?[\s-]*(?:up|down)\b/iu`
           *   OR non-thumb emphasis (explicit multipliers `2x`/`3x` and emphasis adjectives only—never bare `two`/`three`/`2`/`3`—optionally allowing an intervening polarity word): `/\b(?:double|triple|2x|3x|big|huge|massive|strong|emphatic)\s+(?:(?:negative|positive)\s+)?(?:feedback|mistakes?|wins?|signals?)\b/iu`
           *   OR polarity-matched repeated emoji: `/(?:👎[\u{1F3FB}-\u{1F3FF}]?\s*){2,}/u` when `signal === 'negative'`, `/(?:👍[\u{1F3FB}-\u{1F3FF}]?\s*){2,}/u` when `signal === 'positive'`.
           *   Return `{ signal, strength: (baseStrength === 2 || emphasized) ? 2 : 1 }`.
    *   Export `detectFeedbackSignalFromPrompt` in `src/api/server.js` `_internals`.
    *   In `readRecentFeedbackEntries`: include `strength: Number(r.strength) === 2 ? 2 : 1`.
    *   In `buildFeedbackSection`, `buildFeedbackEntries`, `appendFeedbackListLines`, and `formatFeedbackEntry`: guard against `null` return (`const signal = detectedPrompt ? detectedPrompt.signal : null; const minStrength = detectedPrompt && detectedPrompt.strength === 2 ? 2 : 1;`). When `minStrength === 2`, filter entries to `r.strength === 2` and render `No double-strength ${signal} entries found ${intent.windowLabel}.` in `appendFeedbackListLines` when empty (`intent.windowLabel` is the existing time-window string such as `"today"`). In `formatFeedbackEntry`, label strength-2 rows `[negative x2]` / `[positive x2]`.
    *   In `POST /v1/feedback/capture`: forward `strength: body.strength` to `captureFeedback`; invalid explicit `strength` produces `{ accepted: false }` and HTTP `422` (matching existing capture validation status on `/v1/feedback/capture`).
    *   In `HEAD`/`GET`/`POST /feedback/quick`:
        *   Validate `parsed.searchParams.get('strength')` on `HEAD` and `GET` when the `strength` query param is present (`parsed.searchParams.has('strength')`) using `normalizeFeedbackStrength(..., { strict: true })`; if invalid (including blank `?strength=`), return `sendJson(res, 400, { error: 'Invalid strength. Use 1 or 2.' }, {}, { headOnly: isHeadRequest })` (avoiding a response body on `HEAD` per RFC 9110). Preserve validated `strength=2` in `<form method="post" action="/feedback/quick?signal=${signal}&strength=2">`.
        *   On `POST`: check `isAuthorized(req, expectedApiKey)` **first** (preserving `401` before reading body). Parse body safely by `content-type` (`application/json` via `parseJsonBody`, `application/x-www-form-urlencoded` via `parseFormBody`, empty/absent/other content-types → `{}` without throwing). Pick `rawStrength` from `body.strength` only when `body && typeof body === 'object' && body.strength != null && String(body.strength).trim() !== ''`, else fall back to `parsed.searchParams.get('strength')` when `parsed.searchParams.has('strength')`. Validate the winning value strictly when present (returning HTTP `400` on blank or invalid explicit value), and pass `strength` (`1 | 2`, or `undefined` when omitted) to `captureFeedback`.

### 3. Weighted Retrieval & Ranking

Each retrieval pipeline applies a bounded strength-2 boost **only when match evidence exists**:

| Module & Pipeline Stage | Strength-2 Boost | Zero-Overlap & Bounds Contract |
| --- | --- | --- |
| `scripts/lesson-retrieval.js` (`scoreRelevance`, stage 1) | Multiply final `score *= 1.25` when `strength === 2` | Compute `const hasOverlap = score > 0` **before** adding the existing `+0.1` negative-tag prior and `+0.15` structured-rule prior; apply `1.25x` **only** when `hasOverlap === true`. (Unrelated lessons without overlap receive zero strength boost, so strength alone never pushes a `0.1` row past the `> 0.1` cutoff.) |
| `scripts/lesson-retrieval.js` (`shapeLesson`) | Include `strength: 1 \| 2` on shaped lesson | Passthrough field only |
| `scripts/lesson-reranker.js` (`rerankLessons`, stage 2) | Multiply `finalScore *= 1.2` when `strength === 2` | Applied only when `finalScore > 0`. On the classic path (`scoreRelevance` → `rerankLessons`), multiplicative gain is bounded by `1.25 * 1.2 = 1.5x`. |
| `scripts/pragmatic-hybrid-search.js` (`attributeBoost`, stage 1 attr) | Add `strengthWeight = 0.15` (configurable via `options.strengthWeight`) when `strength === 2` | `pragmaticHybridSearch` already gates `attributeBoost` behind `(base > 0.1 \|\| inDense)` where `base` is `scoreRelevance` and `inDense` means dense/sparse-semantic recall matched; zero-overlap docs stay `0`. `pragmaticHybridSearch` passes `relevanceScore` (`base + attr`) into `rerankLessons` as `origScore` and adds `0.05 * attr` post-rerank; keeping `strengthWeight = 0.15` and `1.2x` rerank keeps the total compound gain modest and bounded. |
| `scripts/prompt-lessons.js` (`scorePromptLesson`, `selectPromptLessons`, `formatPromptReminder`) | Multiply passing score by `1.25`; sort by `score`, then `strength`, then `seen`, then `index`; append `; double thumb` inside `[scope: ...]` | Applied only after existing minimum-match gates (`score >= 3` or qualifying tag hit) pass |
| `scripts/lesson-search.js` (`scoreLesson`, `buildLessonResult`, `tryFts5Search`) | When `queryText` is non-empty, add `+0.15` to `priorScore` when `memory.strength === 2` or linked `sourceFeedback.strength === 2`; set result `strength = Math.max(memory.strength, sourceFeedback.strength)` (which also feeds `rerankLessons` on top-50 JSONL results, giving `+0.15` prior + `1.2x` rerank on matched queries); expose `strength` on `tryFts5Search` rows | `evidenceScore` is untouched; `entry.evidenceScore > 0` filter still rejects zero-overlap rows; empty-query pure-recency return is preserved |
| `scripts/lesson-db.js` (`searchLessons`, FTS5 backend) | Scale FTS5 `bm25()` by `1.25` when `l.strength = 2` | FTS5 `MATCH` clause already requires lexical hit |

### 4. Gate Ranking & Opt-In Blocking (Never Default Block)

*   **`scripts/auto-promote-gates.js` & `scripts/self-improve.js`:**
    *   In `groupNegativeFeedback`: track `maxStrength` (`1 | 2`, across all entries in the group) and `humanMaxStrength` (`1 | 2`, updated **only** on entries where `reviewOrigin === 'human' && isCountedHumanFeedback(entry)`).
    *   In `buildGateRule` and `buildConditionRule`: omit `strength` when `1`; write `strength: 2` when `group.maxStrength === 2`. On `hardDeny` gates in `buildGateRule`, omit `humanStrength` when `1`; write `humanStrength: 2` **only** when `group.humanMaxStrength === 2`.
    *   On new-gate quarantine (`regression.falseBlocks > REGRESSION_FALSE_BLOCK_LIMIT`) and replay-audit hold (`!replay.allowBlock`): when downgrading `gate.action = 'warn'`, also `delete gate.hardDeny; delete gate.humanStrength;` so quarantined warn gates never carry `hardDeny` or `humanStrength: 2`.
    *   In the existing-gate update loop of `promote`: monotonically upgrade `data.gates[existingIdx].strength = 2` when `group.maxStrength === 2`. For `humanStrength`, compute `effectiveHumanMaxStrength`: when `existing.tunedBy === 'self-improve' && existing.tunedAt` (after a loosen), consider only counted human entries in `group.entries` with `Date.parse(e.timestamp) > Date.parse(existing.tunedAt)` (falling back to `1` if none are strength-2) so pre-loosen double thumbs inside the 30-day window cannot resurrect `humanStrength: 2` when a later strength-1 thumb re-earns `hardDeny`; otherwise use `group.humanMaxStrength`. Then—**after** the `hardDeny` quarantine check—upgrade `data.gates[existingIdx].humanStrength = 2` **only** when `data.gates[existingIdx].action === 'block' && data.gates[existingIdx].hardDeny === true && effectiveHumanMaxStrength === 2`.
    *   In `scripts/self-improve.js`: whenever loosening a gate to `'warn'` deletes `next.hardDeny`, also `delete next.humanStrength`.
    *   Thresholds (`WARN_THRESHOLD = 1`, `BLOCK_THRESHOLD = 3`, `HUMAN_BLOCK_THRESHOLD = 1`) are unchanged.
*   **`scripts/gates-engine.js`:**
    *   Maintain `STRONG_HARD_DENY_GATE_KEYS = new Set()` alongside `HARD_DENY_GATE_KEYS = new Set()`, both keyed by `hardDenyKey(id)`.
    *   In `loadGatesConfig`: whenever `!configPath`, delete all keys in `HARD_DENY_GATE_KEYS` and `STRONG_HARD_DENY_GATE_KEYS` starting with `hardDenyKey('')` (the active tenant prefix) **before** checking `fs.existsSync(autoConfigPath)`, so deleting or expiring a store's gates file never leaves stale keys in memory.
    *   Sort `autoGates` by priority before applying `FREE_TIER_MAX_GATES` (preserving relative order within each tier):
        1. `g.action === 'block' && g.hardDeny === true && Number(g.humanStrength) === 2`
        2. `g.action === 'block' && g.hardDeny === true`
        3. `Number(g.strength) === 2`
        4. All other auto-promoted gates
    *   Populate `HARD_DENY_GATE_KEYS` for every loaded `gate.hardDeny === true && gate.action === 'block'` gate, and populate `STRONG_HARD_DENY_GATE_KEYS` **only** when `gate.hardDeny === true && gate.action === 'block' && Number(gate.humanStrength) === 2`.
    *   For `lesson-to-check.js` proven checks in `loadGatesConfig`: collect proven checks from `lessonGates.slice(0, room)` (where `room` is the remaining capacity under `FREE_TIER_MAX_GATES`) and prepend them in a single `mergedConfig.gates.unshift(...provenGates)` call so strength-2 proven checks remain first at evaluation time.
    *   Add and export `thumbsDownBlockMode(env = process.env)`:
        *   `const raw = String(env.THUMBGATE_THUMBS_DOWN_BLOCKS || '').trim().toLowerCase();`
        *   `'1'` → `'all'` (refuses all `hardDeny` thumbs-down gates, strength 1 and strength 2).
        *   `'strong'`, `'2'`, or `'double'` → `'strong'` (refuses **only** `humanStrength === 2` `hardDeny` gates; strength-1 gates remain warn-only).
        *   Everything else (unset, `''`, `'0'`, unknown) → `'off'` (**default**: warn-only for both strength 1 and strength 2).
    *   Keep `thumbsDownBlocks(env = process.env)` returning `thumbsDownBlockMode(env) === 'all'` so existing callers that check whether *all* thumbs-down gates block continue to get `false` in `'strong'` mode.
    *   Add and export `thumbsDownBlocksGate(id, env = process.env)`:
        *   `'all'` → `HARD_DENY_GATE_KEYS.has(hardDenyKey(id))`
        *   `'strong'` → `STRONG_HARD_DENY_GATE_KEYS.has(hardDenyKey(id))`
        *   `'off'` → `false`
    *   Update `earnedHardBlock(id, env = process.env)` to call `thumbsDownBlocksGate(id, env)`, and pass `env` through `gateBlocks(gateId, env = process.env)` → `earnedHardBlock(id, env)`.
    *   Update `gateForIntentMatch(gate, matchDetails)` (reads `process.env`, matching existing signature):
        *   `'all'` mode: unchanged (`gate.hardDeny === true` enforces `command-family` and `delete-path` intent variants).
        *   `'strong'` mode: enforces `command-family` and `delete-path` intent variants when `gate.hardDeny === true && (Number(gate.humanStrength) === 2 || (gate.humanStrength === undefined && thumbsDownBlocksGate(gate.id)))` (unless `THUMBGATE_INTENT_GATES=enforce` or strict mode is already active); strength-1 intent variants stay warnings.
        *   `'off'` mode (default): both strength-1 and strength-2 intent variants stay warnings (unless `THUMBGATE_INTENT_GATES=enforce` or strict mode is on).
*   **`scripts/read-only-fast-path.js`:**
    *   In `fastPathAllowed(env)`: return `false` whenever `['1', '2', 'strong', 'double'].includes(String(env.THUMBGATE_THUMBS_DOWN_BLOCKS || '').trim().toLowerCase())`, matching `thumbsDownBlockMode` normalization exactly.
*   **`scripts/send-gate.js`:**
    *   Accept optional `strength` in `placeHold(...)`: store `strength: 2` on new hold records when `Number(strength) === 2` (omitted when `1`), and when a duplicate active hold is found (`if (same)`), monotonically upgrade `same.strength = 2` and save to disk if `Number(strength) === 2 && Number(same.strength) !== 2`. Hold enforcement remains unchanged (warn by default unless `THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold` or strict mode).
*   **`scripts/lesson-to-check.js`:**
    *   Add `maxStrengthForKey(key, downs)` (parallel to `repeatCount(key, downs)`) aggregating `Math.max` strength across all matching `downs` for `key`, and update `check.maxStrength = Math.max(Number(check.maxStrength) || 1, maxStrengthForKey(key, downs))` monotonically on every pass so a fast capture run cannot downgrade an existing check back to `1`. When marking `check.coveredBy = covering.id`, also monotonically update `covering.maxStrength = Math.max(Number(covering.maxStrength) || 1, check.maxStrength)`.
    *   In `gatesFromChecks`: separate `proven` checks ahead of `warn` checks, sort `maxStrength === 2` ahead of `1` within each tier (including within the trailing `wide` companion-warning tail), and keep `wide` last. Do NOT lower `REPEAT_BLOCK_MIN` for strength 2.

## Alternatives

*   **Alternative 1: Make double thumbs-down (`strength: 2`) block by default without opt-in.**
    *   *Rejected:* Directly violates AGENT-4391 and [docs/decisions/2026-12-01-one-thumb-blocks.md](../decisions/2026-12-01-one-thumb-blocks.md) (Section 6); surprise refusals break legitimate follow-up fixes.
*   **Alternative 2: Add a separate environment variable (`THUMBGATE_DOUBLE_THUMBS_BLOCKS=1`).**
    *   *Rejected:* AGENT-4391 specifies using the **existing** opt-in setting (`THUMBGATE_THUMBS_DOWN_BLOCKS`). Extending its accepted values with `strong` / `2` / `double` alongside existing `1` avoids configuration sprawl.
*   **Alternative 3: Encode emphasis in `signal` (`negative_strong` / `positive_strong`).**
    *   *Rejected:* Breaks existing consumers, schemas, and tests expecting binary `signal` (`positive`/`negative` or `up`/`down`). An additive integer field `strength: 1 | 2` preserves 100% compatibility.
*   **Alternative 4: Count a strength-2 thumb as 2 occurrences in `auto-promote-gates.js` and `lesson-to-check.js`.**
    *   *Rejected:* Falsifies occurrence counts in audit messages ("thumbed down 2 times" after 1 thumb) and risks unintended default-on `proven` blocks via `lesson-to-check`'s `REPEAT_BLOCK_MIN`.

## Risks & Mitigations

| Risk | Impact | Mitigation |
| --- | --- | --- |
| **Untrusted strength-2 escalation (local or via `sync-hosted`):** An automated/agent/relayed capture sets `strength: 2` on a command a human previously gave a `strength: 1` thumb, or a relayed hosted capture pulls down as `'human'`. | Unauthorized blocking under `THUMBGATE_THUMBS_DOWN_BLOCKS=strong` without human double-thumb consent. | Track `humanMaxStrength` separately in `groupNegativeFeedback` (counted human rows only); delete `hardDeny` and `humanStrength` on quarantine and `self-improve` loosen; require `action === 'block' && hardDeny === true && humanStrength === 2` for Tier 1, `STRONG_HARD_DENY_GATE_KEYS`, and the `=strong` hint; export/preserve `reviewOrigin`/`actor` across `lesson-export.js` and `hosted-feedback-sync.js`. |
| **Unrelated strength-2 lessons crossing retrieval cutoffs:** Applying `1.25x` after non-overlap priors (`+0.1` negative tag) would push zero-overlap lessons above `> 0.1`. | Irrelevant lessons injected into prompts and tool context. | Capture `const hasOverlap = score > 0` before tag/rule priors in `scoreRelevance`, rely on `(base > 0.1 \|\| inDense)` in `pragmaticHybridSearch`, keep `lesson-search` `evidenceScore` untouched, and test zero-overlap non-matching explicitly. |
| **Multi-stage score compounding:** Pragmatic retrieval and JSONL search combine stage-1 scores with `rerankLessons`. | Over-weighting a weak strength-2 lesson over a much better lexical strength-1 match. | Keep individual boosts conservative (`1.25x` stage 1, `+0.15` attribute/prior, `1.2x` rerank) and verify strong-lexical strength-1 beats weak-lexical strength-2 in tests. |
| **Stale in-memory strong-block state across tenant reloads or deleted files:** Deleting `auto-promoted-gates.json` could leave old IDs in `STRONG_HARD_DENY_GATE_KEYS`. | Ghost refusals or cross-tenant leakage. | Key both sets by `hardDenyKey(id)` and delete all keys matching `hardDenyKey('')` whenever `!configPath` before checking `fs.existsSync(autoConfigPath)`. |
| **Positional CLI / Enterprise Chat regressions:** Greedy multi-word matching, blank `--strength=`, missing emoji routing, or bare `\btwo\b` regexes could eat user context, reject valid commands, or hide strength-1 rows. | Corrupted feedback context or broken dashboard answers. | Probe CLI positional args sequentially `4 → 3 → 2 → 1` with pure-signal checks on multi-word prefixes and full backwards-compat on 1-word matches; reject blank `--strength=`; route `👎|👍` in `classifyEnterpriseChatTopic`; require polarity-aligned noun/emoji emphasis in `detectFeedbackSignalFromPrompt`. |
| **SQLite / JSONL / cloud sync drift:** Dedup, compaction, or push/pull sync could drop or downgrade `strength: 2`. | Inconsistent strength across stores or machines. | Preserve `MAX(COALESCE(strength, 1))` across `prior`, `lookup`, `findDuplicate` (Layers 1 & 2), and `compactLessons` in `lesson-db.js`; allowlist `strength` in `hosted-feedback-sync.js` `sanitizeSyncRow` (both push and pull) and `lesson-export.js`. |
| **Auth oracle or crash on `/feedback/quick`:** Reading POST body before auth, or `JSON.parse('null')` / `{"strength": null}` coercion. | Auth status leak, 500 crash, or silent strength downgrade. | Validate `HEAD`/`GET` query params; check `isAuthorized` first on `POST`; guard `body && typeof body === 'object' && body.strength != null && String(body.strength).trim() !== ''`; parse form/JSON/empty/unknown content-types safely. |

## Files

`scripts/feedback-quality.js`, `scripts/feedback-schema.js`, `scripts/feedback-loop.js`, `scripts/feedback-actor.js`, `scripts/feedback-history-distiller.js`, `scripts/lesson-synthesis.js`, `scripts/lesson-db.js`, `scripts/cli-feedback.js`, `scripts/cli-schema.js`, `scripts/claude-feedback-sync.js`, `scripts/cloud-setup.js`, `scripts/remote-feedback-capture.js`, `scripts/lesson-export.js`, `scripts/hosted-feedback-sync.js`, `scripts/tool-registry.js`, `adapters/mcp/server-stdio.js`, `bin/cli.js`, `src/api/server.js`, `scripts/lesson-retrieval.js`, `scripts/lesson-reranker.js`, `scripts/pragmatic-hybrid-search.js`, `scripts/prompt-lessons.js`, `scripts/lesson-search.js`, `scripts/auto-promote-gates.js`, `scripts/self-improve.js`, `scripts/lesson-to-check.js`, `scripts/gates-engine.js`, `scripts/read-only-fast-path.js`, `scripts/send-gate.js`, `tests/double-thumbs-strength.test.js`, `.changeset/double-thumbs-strength.md`.

## Detailed Implementation Plan

1. **Schema & Persistence** (`scripts/feedback-quality.js`, `scripts/feedback-schema.js`, `scripts/feedback-loop.js`, `scripts/feedback-actor.js`, `scripts/feedback-history-distiller.js`, `scripts/lesson-synthesis.js`, `scripts/lesson-db.js`):
   - Export `LOUD_WORDS` from `scripts/feedback-quality.js`; reuse in `isTypedThumbsDown` (`scripts/feedback-history-distiller.js`).
   - Export `VALID_STRENGTHS` and `normalizeFeedbackStrength(value, { strict })` in `scripts/feedback-schema.js`; validate `memory.strength` in `validateFeedbackMemory`; attach `strength` in `resolveFeedbackAction`.
   - Validate explicit `params.strength` in `captureFeedback`; infer `2` via `.some(...)` over `[params.context, params.whatWentWrong, params.whatWorked]` if omitted; return `strength` from `findNearDuplicate` (`scripts/feedback-actor.js`) and inherit `Math.max` on bare-thumb enrichment; persist `strength` on `feedbackEvent` and `memoryRecord`; pass `{ feedbackDir }` to `loadGatesConfig` in `repeatEnforcementFor` and gate the `=strong` hint strictly on `auto.action === 'block' && auto.hardDeny === true && Number(auto.humanStrength) === 2`.
   - Preserve `Math.max(existing, newRecord, newFeedbackEvent)` strength in `mergeIntoExisting` (`scripts/lesson-synthesis.js`).
   - Add `strength INTEGER NOT NULL DEFAULT 1` migration, `parseRow` normalization, Layer 1 & Layer 2 `findDuplicate` selection with gated `COALESCE(strength, 1)` update, `Math.max(prior, collision, incoming)` on `INSERT OR REPLACE`, `importance → strength → timestamp` compaction with in-transaction `UPDATE`, and `1.25x` FTS5 `bm25()` weighting in `scripts/lesson-db.js`.
2. **Capture, Sync & API Surfaces** (`bin/cli.js`, `scripts/cli-schema.js`, `scripts/cli-feedback.js`, `scripts/tool-registry.js`, `adapters/mcp/server-stdio.js`, `src/api/server.js`, `scripts/claude-feedback-sync.js`, `scripts/cloud-setup.js`, `scripts/remote-feedback-capture.js`, `scripts/lesson-export.js`, `scripts/hosted-feedback-sync.js`):
   - CLI: document `--strength` in `scripts/cli-schema.js`; reject blank/invalid `--strength=`; probe positional args sequentially `4 → 3 → 2 → 1` with pure-signal checks on multi-word prefixes and full backwards-compat on 1-word matches; pass `undefined` when unspecified so text inference stays active; always output `strength` in `--json` and print `  Strength    : 2 (double)` when `2`.
   - Prompt hook & sync: pass `detected.strength || 1` through `hookAutoCapture` → `processInlineFeedback`, `applyThumbHold`, `forwardCloudFeedback`; normalize `params.strength` in `remote-feedback-capture.js`; propagate `strength` in `claude-feedback-sync.js`; export `strength` + `reviewOrigin` + `actor` in `lesson-export.js`; allowlist `strength` in both branches of `hosted-feedback-sync.js` `sanitizeSyncRow` and preserve `strength` + `reviewOrigin`/`actor` in `syncHostedFeedback`.
   - MCP: add `strength` (`integer`, `enum: [1, 2]`) to `capture_feedback` and `capture_memory_feedback` in `scripts/tool-registry.js`; explicitly preserve `strength` in `adapters/mcp/server-stdio.js`.
   - Server: add `👎|👍` to `classifyEnterpriseChatTopic`; update `detectFeedbackSignalFromPrompt` (`thumbs?[\s-]*down|👎` / `thumbs?[\s-]*up|👍` mixed-polarity guard, `detectFeedbackSignal`, split thumb-noun vs non-thumb emphasis regex so count queries like `"2 mistakes"` stay `strength: 1`); export in `_internals`; update `readRecentFeedbackEntries`, `buildFeedbackSection`, `buildFeedbackEntries`, `appendFeedbackListLines`, `formatFeedbackEntry`; forward `strength` on `POST /v1/feedback/capture`; validate/preserve `strength` on `HEAD`/`GET`/`POST /feedback/quick` (`headOnly: isHeadRequest` on `HEAD` errors, auth first on `POST`, safe body parsing, null-guarded body override, HTTP `400` on blank/invalid explicit value).
3. **Retrieval & Ranking** (`scripts/lesson-retrieval.js`, `scripts/lesson-reranker.js`, `scripts/pragmatic-hybrid-search.js`, `scripts/prompt-lessons.js`, `scripts/lesson-search.js`):
   - `lesson-retrieval.js`: gate `1.25x` strength boost on `hasOverlap` computed before tag/rule priors; include `strength` in `shapeLesson`.
   - `lesson-reranker.js`: apply `1.2x` strength boost on positive `finalScore`.
   - `pragmatic-hybrid-search.js`: add `strengthWeight = 0.15` to `attributeBoost`.
   - `prompt-lessons.js`: `1.25x` on passing `scorePromptLesson`, tie-break by `strength` before `seen`, append `; double thumb` in `[scope: ...]`.
   - `lesson-search.js`: `+0.15` to `priorScore` for non-empty queries (keeping `evidenceScore` pure), compute `strength = Math.max(memory.strength, sourceFeedback.strength)` on `buildLessonResult`, expose `strength` on `sourceFeedback` and `tryFts5Search`.
4. **Gate Ranking & Opt-In Blocking** (`scripts/auto-promote-gates.js`, `scripts/self-improve.js`, `scripts/gates-engine.js`, `scripts/read-only-fast-path.js`, `scripts/send-gate.js`, `scripts/lesson-to-check.js`):
   - `auto-promote-gates.js`: track `maxStrength` and `humanMaxStrength` separately; record `strength: 2` on gates/condition rules and `humanStrength: 2` strictly on non-quarantined `action === 'block'` `hardDeny` gates (filtering post-`tunedAt` human entries when `existing.tunedBy === 'self-improve'`); delete `hardDeny` and `humanStrength` on new-gate quarantine / replay-audit hold.
   - `self-improve.js`: `delete next.humanStrength` whenever `delete next.hardDeny` runs.
   - `gates-engine.js`: clear current tenant prefix (`hardDenyKey('')`) in `HARD_DENY_GATE_KEYS` and `STRONG_HARD_DENY_GATE_KEYS` whenever `!configPath` before checking `autoConfigPath`; sort `block+hardDeny+humanStrength=2` > `block+hardDeny` > `strength=2` > rest before `FREE_TIER_MAX_GATES`; prepend `lesson-to-check` proven gates in one `unshift(...provenGates)` call; add/export `thumbsDownBlockMode` and `thumbsDownBlocksGate`; pass `env` through `gateBlocks` → `earnedHardBlock`; update `gateForIntentMatch`.
   - `read-only-fast-path.js`: return `false` when `THUMBGATE_THUMBS_DOWN_BLOCKS` normalizes to `'1'`, `'2'`, `'strong'`, or `'double'`.
   - `send-gate.js`: store `strength: 2` on new holds and monotonically upgrade duplicate active holds on disk (still warn-by-default).
   - `lesson-to-check.js`: compute `maxStrengthForKey(key, downs)` and update `check.maxStrength` monotonically, propagate to `covering.maxStrength` on `coveredBy`, separate `proven` ahead of `warn` (sorting `maxStrength === 2` first within each and within `wide`) and keep `wide` last in `gatesFromChecks`.
5. **Tests & Changeset** (`tests/double-thumbs-strength.test.js`, `.changeset/double-thumbs-strength.md`):
   - Comprehensive unit and integration tests covering every surface, edge case, trust boundary (automated `strength: 2`, quarantine, `self-improve` loosen followed by strength-1 capture within 30 days, `sync-hosted` push/pull), zero-overlap non-matching, CLI positional parsing (`a huge thumbs down`, `double thumbs down`, `👎 👎`, `"👎👎 skipped tests"`, `--strength=`), `/feedback/quick` (`HEAD`/`GET`/`POST`) + `/v1/feedback/capture`, `classifyEnterpriseChatTopic` + `detectFeedbackSignalFromPrompt` (including `"show me 2 mistakes today"` staying `strength: 1`), SQLite dedup/compaction/FTS5, retrieval/ranking boosts, gate cap & proven-check ordering, and warn-by-default vs `=strong` vs `=1`.
   - Run targeted tests, full `npm test`, `node scripts/design-review-gate.js check`, and `npm run changeset:check`.

## Non-Functional Requirements

*   **Backwards Compatibility:** Existing JSONL logs, SQLite databases, auto-promoted gates, CLI invocations, MCP callers, and HTTP clients omitting `strength` default cleanly to `strength: 1` with zero behavior change.
*   **Tenant Isolation:** Both `HARD_DENY_GATE_KEYS` and `STRONG_HARD_DENY_GATE_KEYS` are keyed by `hardDenyKey(id)` (`tenantId:feedbackDir` when scoped) and purged per active tenant prefix on reload.
*   **Performance:** All strength checks are O(1) integer comparisons with zero extra disk I/O or network calls on the `PreToolUse` hot path.
*   **Rollback:** Revert the commit/PR. Additive `strength` / `humanStrength` fields on JSONL, SQLite, and gate JSON are safely ignored by older versions.

## Accepted Trade-Offs

*   **Two levels only (`1` and `2`):** Triple thumbs (`👎👎👎`, `triple thumbs down`) collapse to `strength: 2`, matching `scripts/feedback-quality.js` `detectFeedbackSignal`.
*   **`LOUD_WORDS` lookahead (`(?=th?u)`):** Phrases like `"double 👎: ..."` without the word `thumbs` are outside `detectFeedbackSignal` today and remain outside `LOUD_WORDS` (already handled under 400 chars by `/👎/` in `isTypedThumbsDown`).
*   **No default blocking on double thumbs:** Users wanting double thumbs-down to block commands must opt in via `THUMBGATE_THUMBS_DOWN_BLOCKS=strong` (or `=1`, or `THUMBGATE_STRICT_ENFORCEMENT=1`). This prioritizes zero surprise refusals.
*   **Monotonic strength on merged lessons, existing non-quarantined gates, and duplicate holds:** Upgrading an existing lesson, active blocking gate, or active hold to `strength: 2` is monotonic until expiry/quarantine/loosen/removal.
*   **`lesson-to-check` repeat threshold unchanged:** Strength-2 ranks higher in `gatesFromChecks` and stays first at evaluation time, but does not bypass `REPEAT_BLOCK_MIN = 3`, because enabled `lesson-to-check` rules bypass `thumbsDownBlocks()` via `PROVEN_LESSON_GATE_IDS` and would violate warn-by-default.
