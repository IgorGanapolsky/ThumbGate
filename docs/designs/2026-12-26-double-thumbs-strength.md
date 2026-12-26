# Double Thumbs: Emphasis Strength (`1 | 2`) Across Capture, Ranking, and Opt-In Gating

*   **Author:** Antigravity
*   **Status:** Proposed
*   **Date:** 2026-12-26
*   **Linear Issue:** AGENT-4391 (building on merged PR #6901)

--------------------------------------------------------------------------------

## Overview

ThumbGate intercepts AI coding agent tool calls before execution (the `PreToolUse` hook path), captures human thumbs-up/thumbs-down feedback, promotes actionable lessons into local memory, and compiles repeated or human-flagged command failures into pre-action rules.

PR #6901 already extended `scripts/feedback-quality.js` (`detectFeedbackSignal`) to recognize emphasized thumbs—such as `👎👎`, `👍👍`, `"double thumbs down"`, `"two thumbs up"`, and `"huge thumbs down: ..."`—and return `{ signal: 'up' | 'down', confidence, match, strength: 1 | 2 }`. However, every downstream surface currently discards `strength`.

This design wires `strength: 1 | 2` end-to-end across validation, persistence, capture surfaces, lesson retrieval/ranking, and gate prioritization, while keeping blocking **strictly opt-in** (warn-by-default for both strength 1 and strength 2) via the existing `THUMBGATE_THUMBS_DOWN_BLOCKS` setting.

## Problem

1. **Emphasis is dropped immediately after detection.**
   - `scripts/feedback-schema.js` has no `strength` field, normalizer, or validator.
   - `scripts/feedback-loop.js` (`captureFeedback`) does not validate or save `strength` on `feedbackEvent` (written to `feedback-log.jsonl`) or `memoryRecord` (written to `memory-log.jsonl`), and `scripts/feedback-actor.js` (`findNearDuplicate`) omits `strength` when an agent enriches a bare human double thumb.
   - `scripts/feedback-history-distiller.js` (`isTypedThumbsDown`) rejects phrases prefixed with emphasis words (such as `"double thumbs down: skipped tests"`) on `auto-capture`-tagged captures because its leading regex requires bare `👎` or `thumbs down`.
   - `bin/cli.js` (`capture` and `hookAutoCapture`), `scripts/cli-feedback.js` (`processInlineFeedback`), `scripts/claude-feedback-sync.js` (Claude history recovery), `scripts/cloud-setup.js` (`forwardCloudFeedback` for cloud containers), and `scripts/remote-feedback-capture.js` (HTTP client for hosted capture) do not accept or forward `strength`. Furthermore, `bin/cli.js capture` only probes 1–2 positional words for a signal, missing 3-word phrases like `double thumbs down`.
   - `scripts/tool-registry.js` and `adapters/mcp/server-stdio.js` do not expose `strength` on the MCP `capture_feedback` tool schema or preserve it explicitly across receipt pairing (enrichment that attaches the matching recent action receipt to a feedback payload before calling `captureFeedback`).
   - `src/api/server.js` `detectFeedbackSignalFromPrompt` (the Enterprise Chat / dashboard query helper used by `buildFeedbackSection` to filter and display recent feedback rows) returns only `'negative' | 'positive' | null` and ignores emoji/double-thumb emphasis. Its HTTP capture endpoints (`POST /v1/feedback/capture` and `GET`/`POST /feedback/quick`) do not validate or forward `strength`.
2. **Retrieval and rule ranking treat strength-2 and strength-1 identically.** Emphasized lessons get no ranking boost in lesson retrieval, reranking, prompt reminders, or lesson search, and strength-2 rules get no priority ordering under the free-tier learned-gate cap (`FREE_TIER_MAX_GATES`).
3. **Warn vs block for strength 2 is not yet wired.** Per [the 1 Dec / 4 Dec 2026 decision record](../decisions/2026-12-01-one-thumb-blocks.md) (Section 6), rules learned from human thumbs-downs warn by default so unexpected refusals do not block a user's follow-up fix; blocking is opt-in via `THUMBGATE_THUMBS_DOWN_BLOCKS`. Strength-2 enforcement must follow that same opt-in contract and must never block by default.

## Goals and Non-Goals

### Goals

*   Validate and store integer `strength` (`1 | 2`, default `1`) on every feedback event, promoted memory record, merged lesson (monotonic max), SQLite lesson row (monotonic max), auto-promoted gate (tracking attributed `humanStrength` separately from total `strength`), and thumbs-down hold record.
*   Accept and forward `strength` across the capture CLI (`--strength=1|2` and positional phrases such as `double thumbs down` / `👎👎`), prompt hook (`hookAutoCapture`), MCP `capture_feedback`, `src/api/server.js` (`detectFeedbackSignalFromPrompt`, `POST /v1/feedback/capture`, `GET`/`POST /feedback/quick`), history sync (`scripts/claude-feedback-sync.js`), and cloud forwarding (`scripts/cloud-setup.js`, `scripts/remote-feedback-capture.js`).
*   Weight strength-2 lessons higher across retrieval and ranking surfaces while preserving the strict invariant that an unrelated strength-2 lesson with zero lexical/semantic overlap never matches a query.
*   Prioritize strength-2 rules ahead of strength-1 rules within their tier during gate loading (`scripts/gates-engine.js`) and check ordering (`scripts/lesson-to-check.js`).
*   Preserve warn-by-default for both strength 1 and strength 2; govern opt-in blocking strictly via the existing `THUMBGATE_THUMBS_DOWN_BLOCKS` environment variable:
    *   Unset, empty, `'0'`, or any unrecognized value → `'off'` (default: both strength-1 and strength-2 thumbs-down gates warn only).
    *   `'1'` → `'all'` (existing opt-in: blocks both strength-1 and strength-2 human `hardDeny` thumbs-down gates).
    *   `'strong'`, `'2'`, or `'double'` (trimmed, case-insensitive) → `'strong'` (opt-in: blocks **only** strength-2 human `hardDeny` gates; strength-1 gates remain warn-only).

### Non-Goals

*   Making strength-2 thumbs-down block by default (explicitly forbidden).
*   Adding a third strength level (`3+`), custom score weights, or new environment variables.
*   Status line, liveness, or feel-alive UI changes.
*   Kiro-specific prompt regex expansion (`scripts/kiro-thumbs-loop.js` / `scripts/kiro-hook-gate.js` implicit-signal loop; explicit CLI/MCP/Claude hook captures remain covered).
*   Modifying `DEFAULT_HARD_BLOCK_GATE_IDS` (catastrophic commands, secrets, self-protection) or `lesson-to-check` `REPEAT_BLOCK_MIN = 3` (whose enabled checks set `proven: true`, which blocks by default).
*   Adding new GitHub Actions workflows or modifying branch protection / ship policy.

## Background: How the Modified Subsystems Work Today

To make this design self-contained, here is how the touched enforcement and retrieval subsystems operate on `main`:

*   **PreToolUse gate evaluation (`scripts/gates-engine.js`):** Before an agent executes a tool call, the hook invokes the gates engine. Core destructive/secret/self-protect rules (`DEFAULT_HARD_BLOCK_GATE_IDS`) always refuse. All other rules—including learned auto-promoted gates (`auto-promoted-gates.json`) and temporary holds (`thumbs-down-hold`)—warn by default unless opted into blocking.
*   **Human `hardDeny` vs non-`hardDeny` auto-promoted gates (`scripts/auto-promote-gates.js`, `scripts/gates-engine.js`):** `groupNegativeFeedback` groups negative feedback by executable action. Entries with `reviewOrigin === 'human'` and `isCountedHumanFeedback(entry) === true` increment `humanCount`; at `HUMAN_BLOCK_THRESHOLD = 1`, the resulting gate gets `action: 'block', hardDeny: true, humanCount`. Non-human (automated/agent/relayed) entries increment only `count`; at `WARN_THRESHOLD = 1` they create a `warn` gate and at `BLOCK_THRESHOLD = 3` they upgrade to `action: 'block'` **without** `hardDeny: true`. Only `hardDeny: true` gates enter `HARD_DENY_GATE_KEYS` (scoped per tenant by `hardDenyKey(id)`) and become eligible for `THUMBGATE_THUMBS_DOWN_BLOCKS` refusal; non-`hardDeny` gates warn unless `THUMBGATE_STRICT_ENFORCEMENT=1` or `THUMBGATE_HARD_BLOCK_GATES` explicitly opts them in.
*   **Intent variants (`gateForIntentMatch` in `scripts/gates-engine.js`):** Learned gates may also store a structured `intent` (e.g., `command-family` or `delete-path`) that matches reworded spellings of the same action (different flag order, quoting, or path syntax). When a call matches only via `intent` (`matchDetails.intentOnly === true`), `gateForIntentMatch` downgrades the match to `warn` unless intent enforcement is enabled (`THUMBGATE_INTENT_GATES=enforce`), strict mode is on, or `gate.hardDeny === true` and `THUMBGATE_THUMBS_DOWN_BLOCKS` opts that gate into blocking.
*   **Read-only fast path (`scripts/read-only-fast-path.js`):** To keep `PreToolUse` latency low, clearly read-only calls (`Read`, `Glob`, `Grep`, safe read-only shell commands) skip loading the full gate engine and run only secret/canary/baseline checks—**unless** strict mode, `THUMBGATE_HARD_BLOCK_GATES`, or `THUMBGATE_THUMBS_DOWN_BLOCKS` is enabled, in which case `fastPathAllowed` returns `false` so every call runs the full engine.
*   **Post-capture enforcement status (`repeatEnforcementFor` in `scripts/feedback-loop.js`):** Immediately after a thumbs-down is saved, `repeatEnforcementFor` inspects `auto-promoted-gates.json` and `lesson-checks.json` and calls `gatesEngine.gateBlocks(auto.id)` so the user gets an honest message stating whether the action now warns or refuses.
*   **Thumbs-down holds (`scripts/send-gate.js` + `applyThumbHold` in `bin/cli.js`):** Distinct from durable rules in `auto-promoted-gates.json`, a hold (`thumbs-down-hold`) is a temporary session pause placed immediately after a thumbs-down on the action that drew it, cleared when the person says `"go ahead"` or gives a thumbs-up. Like learned gates, `thumbs-down-hold` warns by default unless opted into `THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold` or strict mode.
*   **Retrieval pipeline relationships:** ThumbGate has three distinct lesson-reading entry points:
    1. *PreToolUse / MCP `retrieve_lessons`* (`scripts/lesson-retrieval.js`): runs either the default **pragmatic path** (`scripts/pragmatic-hybrid-search.js` calling `scoreRelevance` + `attributeBoost` + RRF + `rerankLessons` from `scripts/lesson-reranker.js`) or the **classic path** (`scoreRelevance` → `rerankLessons`). Scores are un-clamped positive floats.
    2. *UserPromptSubmit prompt reminder* (`scripts/prompt-lessons.js`): independent lexical/tag matcher (`scorePromptLesson` → `selectPromptLessons` → `formatPromptReminder`) that injects up to 3 matching lessons into `<system-reminder>` before the agent's first tool call.
    3. *Interactive / MCP `search_lessons`* (`scripts/lesson-search.js` + optional SQLite FTS5 backend `scripts/lesson-db.js`): tries SQLite FTS5 first (when `projectKey` is not explicitly filtered), otherwise scores JSONL rows with `evidenceScore` (lexical overlap, required `> 0`) + `priorScore` (recency/error priors) and optionally reranks top-50 via `lesson-reranker.js`.

## Plan

### 1. Schema & Persistence (`strength: 1 | 2`)

```text
User Input (CLI / Prompt Hook / MCP / HTTP API / History Sync)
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
  ├── lessons.sqlite            strength INTEGER NOT NULL DEFAULT 1 (upsert/compact: MAX)
  └── auto-promoted-gates.json  { ..., strength: 2 } and { humanStrength: 2 } when human-given
```

*   **`scripts/feedback-schema.js`:**
    *   Export `VALID_STRENGTHS = new Set([1, 2])` and `normalizeFeedbackStrength(value, { strict = false } = {})`:
        *   If `value == null`: returns `1`.
        *   If `typeof value === 'string'`: trim whitespace first; if empty (`''`), returns `1`. Otherwise accept `'1'` → `1` and `'2'` → `2`.
        *   If `typeof value === 'number'`: accept `1` → `1` and `2` → `2`.
        *   Any other explicit value (e.g., `0`, `3`, `1.5`, `NaN`, `'high'`, `true`, objects): returns `null` when `strict: true`, and `1` when `strict: false`.
    *   In `validateFeedbackMemory(memory)`: if `memory.strength != null` and `!VALID_STRENGTHS.has(memory.strength)`, push `'strength: must be 1 or 2 when provided'`.
    *   In `resolveFeedbackAction(params)`: compute `const strength = normalizeFeedbackStrength(params.strength);` and attach `strength` to the returned `memory` object for both `store-mistake` and `store-learning`.
*   **`scripts/feedback-loop.js` (`captureFeedback`, `repeatEnforcementFor`) & `scripts/feedback-actor.js` (`findNearDuplicate`):**
    *   If `params.strength != null && !(typeof params.strength === 'string' && params.strength.trim() === '')`, validate with `normalizeFeedbackStrength(params.strength, { strict: true })`. On `null`, return `{ accepted: false, reason: 'Invalid strength "...". Use 1 or 2.' }` before any file writes.
    *   Otherwise (omitted/blank), check `detectFeedbackSignal(params.context || params.whatWentWrong || params.whatWorked || '')`; if detected with the same normalized polarity and `detected.strength === 2`, inherit `2`, else `1`.
    *   In `scripts/feedback-actor.js` (`findNearDuplicate`), return `strength: Number(row.strength) === 2 ? 2 : 1` alongside `{ id, at, minutesAgo, hasLesson }`. When `captureFeedback` enriches a bare human thumb (`enrichedDuplicateOf`), use `strength = Math.max(strength, dupe.strength || 1)` so an agent enriching a bare `👎👎` preserves `strength: 2` on the promoted `memoryRecord`.
    *   Store `strength` on `feedbackEvent` (constructed via `rawFeedbackEvent`) and pass `strength` into `resolveFeedbackAction(...)` so `memoryRecord.strength` is `1` or `2`.
    *   In `repeatEnforcementFor(feedbackEvent, feedbackDir)`: pass `{ feedbackDir }` into `loadGatesConfig(undefined, undefined, { feedbackDir })` so tenant/store `HARD_DENY_GATE_KEYS` and `STRONG_HARD_DENY_GATE_KEYS` are loaded for the store just written to, and rely on `gateBlocks(auto.id)` (which calls `earnedHardBlock(auto.id)` and therefore accurately reflects both `=1` and `=strong`). When `!refuses` and `(feedbackEvent.strength === 2 || auto.strength === 2)`, include `THUMBGATE_THUMBS_DOWN_BLOCKS=strong` alongside `THUMBGATE_THUMBS_DOWN_BLOCKS=1` in the warn-only note.
*   **`scripts/feedback-history-distiller.js` (`isTypedThumbsDown`):**
    *   Update line 37 so optional leading emphasis words (`double`, `triple`, `two`, `three`, `2x`, `3x`, `big`, `huge`, `massive`) before `thumbs down` / `👎` are recognized as typed thumbs-downs (e.g., `"double thumbs down: skipped tests"` returns `true` instead of `NOT_RECORDED`).
*   **`scripts/lesson-synthesis.js` (`mergeIntoExisting`):**
    *   Set `strength: Math.max(Number(existingLesson.strength) || 1, Number(newRecord.strength) || Number(newFeedbackEvent && newFeedbackEvent.strength) || 1)` (monotonic upgrade; a later strength-1 capture never downgrades a strength-2 lesson).
*   **`scripts/lesson-db.js`:**
    *   Add idempotent column migration `ALTER TABLE lessons ADD COLUMN strength INTEGER NOT NULL DEFAULT 1` in `upgradeProjectColumns`.
    *   In `upsertLessonInTransaction`: include `strength` in `prior` and `findDuplicate` queries; on duplicate hit update `strength = MAX(strength, ?)`; on `INSERT OR REPLACE` write `Math.max(priorStrength, incomingStrength)` so SQLite never drops or downgrades a `strength = 2` lesson.
    *   In `compactLessons`: select `strength`, preserve the maximum `strength` across duplicate rows on the surviving row, and prefer higher `strength` before falling back to timestamp when choosing a survivor.
    *   In `searchLessons`: select `strength` and scale SQLite FTS5 `bm25()` (negative score; lower is better) by `(CASE WHEN l.strength = 2 THEN 1.25 ELSE 1.0 END)`.

### 2. Capture Entry Points (CLI, Prompt Hook, MCP, Server & Sync)

*   **Capture CLI (`bin/cli.js`):**
    *   Accept `--strength=1|2` / `--strength 1|2`. If explicitly passed and invalid (`normalizeFeedbackStrength(args.strength, { strict: true }) == null`), print an error to stderr and exit with code 1.
    *   For positional signal detection when `--feedback` is omitted: probe **shortest pure signal first** so trailing context words are never swallowed:
        1. Check `oneWord = positionalArgs[0]`. If `detectFeedbackSignal(oneWord)` matches AND either `oneWord` is a pure signal (`isGenericFeedbackText(oneWord, normSig)` or emoji-only `/^[👍👎][\u{1F3FB}-\u{1F3FF}]?(?:\s*[👍👎][\u{1F3FB}-\u{1F3FF}]?)*$/u`) or `positionalArgs.length === 1`, consume 1 arg and capture `detected.strength || 1`. (Note: a single quoted argument like `"double thumbs down"` or `"👎👎"` is handled here cleanly.)
        2. Else check `twoWords = positionalArgs.slice(0, 2).join(' ')` (`thumbs down`, `thumbs up`, `👎 👎`, `👍 👍`). Consume 2 args only when `detectFeedbackSignal(twoWords)` matches and `twoWords` is a pure signal phrase (no non-signal trailing word).
        3. Else check `threeWords = positionalArgs.slice(0, 3).join(' ')` (`double thumbs down`, `two thumbs up`, `huge thumbs down`). Consume 3 args only when `detectFeedbackSignal(threeWords)` matches with `detected.strength === 2` and `threeWords` is a pure signal phrase.
        4. Fallback to existing keyword check on `positionalArgs[0]`.
    *   Precedence: explicit `--strength` flag overrides detected positional strength; otherwise use `detectedStrength || 1`.
    *   Always include `strength: ev.strength || strength` in `--json` output (both `1` and `2`), and print `Strength    : 2 (double)` in human-readable terminal output when `strength === 2`.
*   **Prompt hook (`bin/cli.js` `hookAutoCapture`, `scripts/cli-feedback.js`, `scripts/cloud-setup.js`, `scripts/remote-feedback-capture.js`, `scripts/claude-feedback-sync.js`):**
    *   In `hookAutoCapture`: read `const strength = detected.strength === 2 ? 2 : 1;` from `detectFeedbackSignal(prompt)`. Pass `strength` into `processInlineFeedback`, `applyThumbHold`, and `forwardCloudFeedback`.
    *   In `scripts/cli-feedback.js`: accept `strength` in `processInlineFeedback`, forward it to `captureFeedback`, and print `👎👎 Double thumbs down recorded` / `👍👍 Double thumbs up recorded` in `formatCliOutput` when `strength === 2`.
    *   In `scripts/cloud-setup.js` (`forwardCloudFeedback`): pass `--strength=2` to `remote-feedback-capture.js` when `payload.strength === 2`.
    *   In `scripts/remote-feedback-capture.js`: parse `--strength` / `params.strength` and include `strength: 2` in the JSON POST body when `2` (or `1` when explicitly provided).
    *   In `scripts/claude-feedback-sync.js` (recovers missed thumbs from Claude history JSONL): preserve `strength: detected.strength === 2 ? 2 : 1` on `toHistoryCandidate` and forward `strength` into `captureFeedback`.
*   **MCP `capture_feedback` (`scripts/tool-registry.js`, `adapters/mcp/server-stdio.js`):**
    *   Add optional `strength: { type: 'integer', enum: [1, 2], description: 'Optional emphasis level: 1 = normal thumb (default), 2 = double thumb (stronger emphasis; ranks higher in retrieval and rule priority; warn vs block still follows THUMBGATE_THUMBS_DOWN_BLOCKS).' }` to `capture_feedback` `inputSchema.properties`.
    *   In `adapters/mcp/server-stdio.js` `case 'capture_feedback'`, explicitly forward `...(args.strength !== undefined ? { strength: args.strength } : {})` after `...pairedFeedback` so receipt pairing never drops `strength`.
*   **Server prompt-query helper & HTTP API (`src/api/server.js`):**
    *   `detectFeedbackSignalFromPrompt(prompt)` is the Enterprise Chat / dashboard helper called by `buildFeedbackSection` to determine whether a user prompt is asking for negative or positive feedback (and whether they asked specifically for emphasized/double thumbs). Update it to return `{ signal: 'negative' | 'positive', strength: 1 | 2 } | null`:
        1. Check topic intent first (`wantsNeg` / `wantsPos`); if **both** match (e.g., `"thumbs down and thumbs up"`), return `null` so mixed queries still display both polarities.
        2. Otherwise, check `detectFeedbackSignal(prompt)` from `scripts/feedback-quality.js`: if it matches, return `{ signal: detected.signal === 'down' ? 'negative' : 'positive', strength: detected.strength === 2 ? 2 : 1 }`.
        3. Otherwise, if `wantsNeg` or `wantsPos` matched, detect emphasis only when a modifier directly qualifies a thumb/feedback noun or uses doubled thumb emoji:
           `/\b(?:double|triple|two|three|2x|3x|big|huge|massive|strong|emphatic)\s+(?:thumbs?[\s-]*(?:up|down)|feedback|mistakes?|wins?|signals?)\b|(?:👎[\u{1F3FB}-\u{1F3FF}]?\s*){2,}|(?:👍[\u{1F3FB}-\u{1F3FF}]?\s*){2,}/iu`.
           Thus `"show mistakes from the last two days"` returns `{ signal: 'negative', strength: 1 }`, while `"show double thumbs down"` returns `{ signal: 'negative', strength: 2 }`.
    *   Export `detectFeedbackSignalFromPrompt` in `src/api/server.js` `_internals`.
    *   In `readRecentFeedbackEntries`: include `strength: Number(r.strength) === 2 ? 2 : 1` on each entry.
    *   In `buildFeedbackSection` / `buildFeedbackEntries` / `formatFeedbackEntry`: destructure `signal` and `strength` from `detectFeedbackSignalFromPrompt(ctx.prompt)`. When `strength === 2`, filter entries to `r.strength === 2` (and if none match, return `No double-strength ${signal || 'feedback'} entries found ${intent.windowLabel}.`). In `formatFeedbackEntry`, annotate strength-2 entries as `[negative x2]` / `[positive x2]`.
    *   In `POST /v1/feedback/capture`: forward `strength: body.strength` to `captureFeedback`; invalid explicit `strength` returns `{ accepted: false }` and HTTP `422` (existing behavior for rejected captures).
    *   In `GET`/`POST /feedback/quick`: read optional `strength` from query (`GET` and `POST`) and JSON/form body (`POST`, where body overrides query if both are present). Validate explicitly with `normalizeFeedbackStrength(..., { strict: true })`; on invalid explicit value return HTTP `400` JSON `{ error: 'Invalid strength. Use 1 or 2.' }`. Preserve validated `strength=2` in the `GET` confirmation `<form action="/feedback/quick?signal=...&strength=2">`, and pass `strength` to `captureFeedback` on `POST`.

### 3. Weighted Retrieval & Ranking

To keep boosts predictable across chained stages (`scoreRelevance` → `attributeBoost` → `rerankLessons` on the pragmatic path) and guarantee zero-overlap documents never match:

| Module & Role | Strength-2 Boost | Guard Against Unrelated Matches |
| --- | --- | --- |
| `scripts/lesson-retrieval.js` (`scoreRelevance`, stage 1) | Multiply `score *= 1.25` when `strength === 2` | Compute `const hasOverlap = score > 0` **before** the `+0.1` negative tag prior and `+0.15` structured-rule prior; apply `1.25x` **only** when `hasOverlap === true`. |
| `scripts/lesson-retrieval.js` (`shapeLesson`) | Include `strength: 1 \| 2` on shaped lesson | Passthrough field only |
| `scripts/lesson-reranker.js` (`rerankLessons`, stage 2) | Multiply `finalScore *= 1.2` when `strength === 2` | Applied only when `finalScore > 0` (combined stage 1 + stage 2 multiplier on classic/pragmatic is bounded at `1.25 * 1.2 = 1.5x`) |
| `scripts/pragmatic-hybrid-search.js` (`attributeBoost`, stage 1 attr) | Add `strengthWeight = 0.15` (configurable via `options.strengthWeight`) when `strength === 2` | Existing `(base > 0.1 \|\| inDense)` gate ensures zero-overlap docs stay `0` |
| `scripts/prompt-lessons.js` (`scorePromptLesson`, `selectPromptLessons`, `formatPromptReminder`) | Multiply passing score by `1.25`; sort by `score`, then `strength`, then `seen`, then `index`; show `double thumb` in `[scope: ...]` | Applied only after existing minimum-match thresholds (`score >= 3` or qualifying tag hit) pass |
| `scripts/lesson-search.js` (`scoreLesson`, `buildLessonResult`) | Add `+0.15` to `priorScore` when `memory.strength === 2` or `sourceFeedback.strength === 2`; expose `strength` on result and `sourceFeedback` | `evidenceScore` is untouched; `entry.evidenceScore > 0` filter still rejects zero-overlap rows |
| `scripts/lesson-db.js` (`searchLessons`, FTS5 backend) | Scale FTS5 `bm25()` by `1.25` when `l.strength = 2` | FTS5 `MATCH` clause already requires lexical hit |

### 4. Gate Ranking & Opt-In Blocking (Never Default Block)

*   **`scripts/auto-promote-gates.js`:**
    *   In `groupNegativeFeedback`: track two strength fields per executable-action group:
        *   `maxStrength` (`1 | 2`): max strength across all entries in the group (used only for general rule priority ranking).
        *   `humanMaxStrength` (`1 | 2`): max strength across **counted human entries only** (`reviewOrigin === 'human' && isCountedHumanFeedback(entry)`). Automated/agent/relayed entries NEVER increment `humanMaxStrength`.
    *   In `buildGateRule`, `buildConditionRule`, and the existing-gate update branch of `promote`:
        *   Record `strength: 2` whenever `group.maxStrength === 2` (monotonic upgrade on existing gates: once upgraded to `strength: 2`, a later strength-1 entry does not downgrade it until the gate expires or is deleted).
        *   Record `humanStrength: 2` on `hardDeny` gates **only** when `group.humanMaxStrength === 2` (monotonic upgrade on existing `hardDeny` gates).
    *   Thresholds (`WARN_THRESHOLD = 1`, `BLOCK_THRESHOLD = 3`, `HUMAN_BLOCK_THRESHOLD = 1`) are unchanged.
*   **`scripts/gates-engine.js`:**
    *   Maintain `STRONG_HARD_DENY_GATE_KEYS = new Set()` alongside `HARD_DENY_GATE_KEYS = new Set()`, both keyed by `hardDenyKey(id)` (which prefixes `tenantId:feedbackDir` when scoped).
    *   In `loadGatesConfig`: whenever `!configPath`, clear all entries in `HARD_DENY_GATE_KEYS` and `STRONG_HARD_DENY_GATE_KEYS` matching the active tenant prefix **before** checking `fs.existsSync(autoConfigPath)` (matching `EXTRA_HARD_DENY_GATE_IDS.clear()`), so deleting or expiring a gates file never leaves stale keys in memory.
    *   Sort `autoGates` by priority before applying `FREE_TIER_MAX_GATES` (preserving relative order within each tier):
        1. `hardDeny === true && Number(g.humanStrength) === 2`
        2. `hardDeny === true`
        3. `Number(g.strength) === 2`
        4. All other auto-promoted gates
    *   Populate `HARD_DENY_GATE_KEYS` for every loaded `hardDeny === true && action === 'block'` gate, and populate `STRONG_HARD_DENY_GATE_KEYS` **only** when `gate.hardDeny === true && gate.action === 'block' && Number(gate.humanStrength) === 2`.
    *   Add `thumbsDownBlockMode(env = process.env)`:
        *   Normalize `const raw = String(env.THUMBGATE_THUMBS_DOWN_BLOCKS || '').trim().toLowerCase();`
        *   `'1'` → `'all'` (refuses all `hardDeny` thumbs-down gates, strength 1 and strength 2).
        *   `'strong'`, `'2'`, or `'double'` → `'strong'` (refuses **only** `humanStrength === 2` `hardDeny` gates; strength-1 gates remain warn-only).
        *   Everything else (unset, `''`, `'0'`, unknown) → `'off'` (**default**: warn-only for both strength 1 and strength 2).
    *   Keep `thumbsDownBlocks(env = process.env)` returning `thumbsDownBlockMode(env) === 'all'` for full backwards compatibility.
    *   Add `thumbsDownBlocksGate(id, env = process.env)`:
        *   `'all'` → `HARD_DENY_GATE_KEYS.has(hardDenyKey(id))`
        *   `'strong'` → `STRONG_HARD_DENY_GATE_KEYS.has(hardDenyKey(id))`
        *   `'off'` → `false`
    *   Update `earnedHardBlock(id, env = process.env)` to call `thumbsDownBlocksGate(id, env)`, and pass `env` through `gateBlocks(gateId, env = process.env)` → `earnedHardBlock(id, env)`.
    *   Update `gateForIntentMatch(gate, matchDetails)`: in `'strong'` mode, enforce `command-family` / `delete-path` intent variants when `gate.hardDeny === true && (Number(gate.humanStrength) === 2 || thumbsDownBlocksGate(gate.id))` (so direct callers and custom configs behave identically to loaded auto-gates); strength-1 intent variants stay warnings in `'strong'` mode and both stay warnings in `'off'` mode.
    *   Export `thumbsDownBlockMode` and `thumbsDownBlocksGate` on `gates-engine.js`.
*   **`scripts/read-only-fast-path.js`:**
    *   In `fastPathAllowed(env)`: return `false` whenever `['1', '2', 'strong', 'double'].includes(String(env.THUMBGATE_THUMBS_DOWN_BLOCKS || '').trim().toLowerCase())` (identical normalization to `gates-engine.js`), ensuring strong-only opt-in blocks are never bypassed on read-only commands.
*   **`scripts/send-gate.js`:**
    *   Accept optional `strength` in `placeHold(...)` and persist `strength: 2` on the hold record when `Number(strength) === 2`. Hold enforcement remains unchanged (warn by default unless `THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold` or strict mode).
*   **`scripts/lesson-to-check.js`:**
    *   Add `maxStrengthForKey(key, downs)` (parallel to `repeatCount(key, downs)`) so `coveredBy` deduplication never hides a later strength-2 thumb on the same command key.
    *   Store `maxStrength` (`1 | 2`) on each check and sort `maxStrength === 2` checks ahead of `1` within the proven list and within the warn list in `gatesFromChecks`. Do NOT lower `REPEAT_BLOCK_MIN` for strength 2.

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
| **Untrusted strength-2 escalation:** An automated/agent/relayed capture sets `strength: 2` on a command a human previously gave a `strength: 1` thumb, turning it into a block under `THUMBGATE_THUMBS_DOWN_BLOCKS=strong`. | Unauthorized blocking without human double-thumb consent. | Track `humanMaxStrength` separately in `groupNegativeFeedback` (counted human rows only), stamp `humanStrength: 2` only from human double thumbs, and gate `STRONG_HARD_DENY_GATE_KEYS` strictly on `hardDeny === true && humanStrength === 2`. |
| **Unrelated strength-2 lessons flooding retrieval:** Applying a `1.25x` boost after non-overlap priors (`+0.1` negative tag) would push zero-overlap lessons above the `> 0.1` threshold. | Irrelevant lessons injected into prompts and tool context. | Capture `const hasOverlap = score > 0` before tag/rule priors in `scoreRelevance`, gate `attributeBoost` behind `(base > 0.1 \|\| inDense)`, keep `lesson-search` `evidenceScore` untouched, and add regression tests asserting unrelated strength-2 lessons return zero results. |
| **Multi-stage score compounding:** Pragmatic retrieval applies `scoreRelevance` + `attributeBoost` + `rerankLessons`. | Over-weighting strength-2 over a much better lexical strength-1 match. | Keep individual multipliers conservative (`1.25x` stage 1, `+0.15` attribute, `1.2x` rerank; max multiplicative `1.5x`) so a clearly better lexical match still wins, verified in unit tests. |
| **Stale in-memory strong-block state across tenant reloads or deleted files:** If `auto-promoted-gates.json` is deleted or updated, old IDs in `STRONG_HARD_DENY_GATE_KEYS` could continue blocking. | Ghost refusals after rule removal or cross-tenant leakage. | Key both sets by `hardDenyKey(id)` (tenant + feedbackDir prefix) and purge all keys matching the current tenant prefix on every `loadGatesConfig` call before checking file existence. |
| **Positional CLI / dashboard query false positives:** Greedy multi-word matching or bare `\btwo\b` regexes could eat user context or hide strength-1 dashboard rows. | Corrupted feedback context or empty dashboard answers. | Probe CLI positional args shortest-first with pure-signal checks; require emphasis modifiers in `detectFeedbackSignalFromPrompt` to qualify thumb/feedback nouns; preserve `wantsNeg && wantsPos → null`. |
| **SQLite / JSONL drift on upgrades or compaction:** Merging a strength-2 capture into an existing strength-1 lesson upgrades JSONL but could be dropped by SQLite dedup/compaction. | Inconsistent ranking between JSONL and FTS5 paths. | Update `strength = MAX(strength, ?)` on duplicate hits in `lesson-db.js`, preserve max strength during `INSERT OR REPLACE` and `compactLessons`. |

## Files

`scripts/feedback-schema.js`, `scripts/feedback-loop.js`, `scripts/feedback-actor.js`, `scripts/feedback-history-distiller.js`, `scripts/lesson-synthesis.js`, `scripts/lesson-db.js`, `scripts/cli-feedback.js`, `scripts/claude-feedback-sync.js`, `scripts/cloud-setup.js`, `scripts/remote-feedback-capture.js`, `scripts/tool-registry.js`, `adapters/mcp/server-stdio.js`, `bin/cli.js`, `src/api/server.js`, `scripts/lesson-retrieval.js`, `scripts/lesson-reranker.js`, `scripts/pragmatic-hybrid-search.js`, `scripts/prompt-lessons.js`, `scripts/lesson-search.js`, `scripts/auto-promote-gates.js`, `scripts/lesson-to-check.js`, `scripts/gates-engine.js`, `scripts/read-only-fast-path.js`, `scripts/send-gate.js`, `tests/double-thumbs-strength.test.js`, `.changeset/double-thumbs-strength.md`.

## Detailed Implementation Plan

1. **Schema & Persistence** (`scripts/feedback-schema.js`, `scripts/feedback-loop.js`, `scripts/feedback-actor.js`, `scripts/feedback-history-distiller.js`, `scripts/lesson-synthesis.js`, `scripts/lesson-db.js`):
   - Export `VALID_STRENGTHS` and `normalizeFeedbackStrength(value, { strict })`; validate `memory.strength` in `validateFeedbackMemory`; attach `strength` in `resolveFeedbackAction`.
   - Validate explicit `params.strength` in `captureFeedback` (reject invalid with `accepted: false`); infer `2` from context/whatWentWrong/whatWorked if omitted; inherit `Math.max` from `findNearDuplicate` on bare-thumb enrichment (`scripts/feedback-actor.js`); persist `strength` on `feedbackEvent` and `memoryRecord`; pass `{ feedbackDir }` to `loadGatesConfig` in `repeatEnforcementFor` and mention `THUMBGATE_THUMBS_DOWN_BLOCKS=strong` on warn-only strength-2 notes.
   - Allow `LOUD_WORDS` prefix in `isTypedThumbsDown` (`scripts/feedback-history-distiller.js`).
   - Preserve `Math.max` strength in `mergeIntoExisting` (`scripts/lesson-synthesis.js`).
   - Add `strength INTEGER NOT NULL DEFAULT 1` migration, max-preserving upsert/dedup/compaction, and `1.25x` FTS5 `bm25()` weighting in `scripts/lesson-db.js`.
2. **Capture Surfaces** (`bin/cli.js`, `scripts/cli-feedback.js`, `scripts/tool-registry.js`, `adapters/mcp/server-stdio.js`, `src/api/server.js`, `scripts/claude-feedback-sync.js`, `scripts/cloud-setup.js`, `scripts/remote-feedback-capture.js`):
   - CLI: validate `--strength=1|2`; probe positional args shortest-first with pure-signal guards (1, 2, 3 words); forward `strength`; always output `strength` in `--json` and print `Strength : 2 (double)` in text mode when 2.
   - Prompt hook: pass `detected.strength || 1` through `hookAutoCapture` → `processInlineFeedback`, `applyThumbHold`, `forwardCloudFeedback`.
   - MCP: add `strength` (`integer`, `enum: [1, 2]`) to `capture_feedback` schema in `scripts/tool-registry.js`; explicitly preserve `strength` in `adapters/mcp/server-stdio.js`.
   - Server: update `detectFeedbackSignalFromPrompt` to return `{ signal, strength } | null` with mixed-polarity preservation and noun-qualified emphasis regex; export in `_internals`; update `readRecentFeedbackEntries`, `buildFeedbackSection`, `buildFeedbackEntries`, `formatFeedbackEntry`; forward `strength` on `POST /v1/feedback/capture`; validate/preserve `strength` across `GET`/`POST /feedback/quick` (body overrides query, HTTP 400 on invalid explicit value).
   - Sync/remote: forward `strength` in `scripts/claude-feedback-sync.js`, `scripts/cloud-setup.js`, and `scripts/remote-feedback-capture.js`.
3. **Retrieval & Ranking** (`scripts/lesson-retrieval.js`, `scripts/lesson-reranker.js`, `scripts/pragmatic-hybrid-search.js`, `scripts/prompt-lessons.js`, `scripts/lesson-search.js`):
   - `lesson-retrieval.js`: gate `1.25x` strength boost on `hasOverlap` computed before tag/rule priors; include `strength` in `shapeLesson`.
   - `lesson-reranker.js`: apply `1.2x` strength boost on positive `finalScore`.
   - `pragmatic-hybrid-search.js`: add `strengthWeight = 0.15` to `attributeBoost` (already gated on `(base > 0.1 || inDense)`).
   - `prompt-lessons.js`: `1.25x` on passing `scorePromptLesson`, tie-break by `strength` before `seen`, show `double thumb` in scope.
   - `lesson-search.js`: `+0.15` to `priorScore` (keeping `evidenceScore` pure), expose `strength` on result and `sourceFeedback`.
4. **Gate Ranking & Opt-In Blocking** (`scripts/auto-promote-gates.js`, `scripts/gates-engine.js`, `scripts/read-only-fast-path.js`, `scripts/send-gate.js`, `scripts/lesson-to-check.js`):
   - `auto-promote-gates.js`: track `maxStrength` and `humanMaxStrength` separately; record `strength: 2` on gates/condition rules and `humanStrength: 2` only on counted-human `hardDeny` gates (monotonic upgrade).
   - `gates-engine.js`: clear current tenant prefix in `HARD_DENY_GATE_KEYS` and `STRONG_HARD_DENY_GATE_KEYS` before checking `autoConfigPath`; sort `hardDeny+humanStrength=2` > `hardDeny` > `strength=2` > rest before `FREE_TIER_MAX_GATES`; add/export `thumbsDownBlockMode` (`'off'` default, `'1'` → `'all'`, `'strong'|'2'|'double'` → `'strong'`) and `thumbsDownBlocksGate`; pass `env` through `gateBlocks` → `earnedHardBlock`; update `gateForIntentMatch`.
   - `read-only-fast-path.js`: return `false` when `THUMBGATE_THUMBS_DOWN_BLOCKS` normalizes to `'1'`, `'2'`, `'strong'`, or `'double'`.
   - `send-gate.js`: store `strength: 2` on hold record when passed (still warn-by-default).
   - `lesson-to-check.js`: compute `maxStrengthForKey(key, downs)` across all matching downs, store `maxStrength` on check, sort strength-2 checks higher within proven and warn tiers in `gatesFromChecks`.
5. **Tests & Changeset** (`tests/double-thumbs-strength.test.js`, `.changeset/double-thumbs-strength.md`):
   - Unit and integration tests covering every surface, edge case, trust boundary (automated `strength: 2` cannot upgrade human strength-1 gate to strong block), zero-overlap non-matching, CLI positional parsing, `/feedback/quick` + `/v1/feedback/capture`, `detectFeedbackSignalFromPrompt`, retrieval/ranking boosts, gate cap ordering, and warn-by-default vs `=strong` vs `=1`.
   - Run targeted tests, full `npm test`, `node scripts/design-review-gate.js check`, and `npm run changeset:check`.

## Non-Functional Requirements

*   **Backwards Compatibility:** Existing JSONL logs, SQLite databases, auto-promoted gates, CLI invocations, MCP callers, and HTTP clients omitting `strength` default cleanly to `strength: 1` with zero behavior change.
*   **Tenant Isolation:** Both `HARD_DENY_GATE_KEYS` and `STRONG_HARD_DENY_GATE_KEYS` are keyed by `hardDenyKey(id)` (`tenantId:feedbackDir`) and purged per tenant prefix on reload.
*   **Performance:** All strength checks are O(1) integer comparisons with zero extra disk I/O or network calls on the `PreToolUse` hot path.
*   **Rollback:** Revert the commit/PR. Additive `strength` / `humanStrength` fields on JSONL, SQLite, and gate JSON are safely ignored by older versions.

## Accepted Trade-Offs

*   **Two levels only (`1` and `2`):** Triple thumbs (`👎👎👎`, `triple thumbs down`) collapse to `strength: 2`, matching `scripts/feedback-quality.js` `detectFeedbackSignal`.
*   **No default blocking on double thumbs:** Users wanting double thumbs-down to block commands must opt in via `THUMBGATE_THUMBS_DOWN_BLOCKS=strong` (or `=1`, or `THUMBGATE_STRICT_ENFORCEMENT=1`). This prioritizes zero surprise refusals.
*   **Monotonic strength on merged lessons and existing gates:** Upgrading an existing lesson or gate to `strength: 2` is monotonic until the gate expires (90-day TTL) or is removed, avoiding flip-flopping when a later strength-1 capture arrives.
*   **`lesson-to-check` repeat threshold unchanged:** Strength-2 ranks higher in `gatesFromChecks` but does not bypass `REPEAT_BLOCK_MIN = 3`, because enabled `lesson-to-check` rules bypass `thumbsDownBlocks()` via `PROVEN_LESSON_GATE_IDS` and would violate warn-by-default.
