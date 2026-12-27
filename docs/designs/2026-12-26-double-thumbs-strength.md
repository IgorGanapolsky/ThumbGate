# Double Thumbs: Emphasis Strength (`1 | 2`) Across Capture, Ranking, and Opt-In Gating

*   **Author:** Antigravity
*   **Status:** Proposed
*   **Date:** 2026-12-26
*   **Linear Issue:** AGENT-4391

--------------------------------------------------------------------------------

## Overview

ThumbGate already parses emphasized thumbs ("double thumbs down", "two thumbs up", `👎👎`, `👍👍`, `huge thumbs down: ...`) as `strength: 2` in `scripts/feedback-quality.js` (`detectFeedbackSignal`, added in PR #6901). However, `strength` is discarded immediately after detection: it is not validated in `scripts/feedback-schema.js`, not persisted on feedback or memory rows, not accepted by the capture CLI, MCP `capture_feedback` tool, or API/prompt-hook paths, not used to rank lessons or learned rules, and not wired to the existing opt-in blocking setting.

This design wires `strength: 1 | 2` end-to-end while keeping blocking strictly opt-in (warn by default for both strength 1 and strength 2).

## Problem

1. **Emphasis is lost at capture time.** `detectFeedbackSignal` returns `{ signal, confidence, match, strength }` where `strength` is `1` or `2`, yet:
   - `scripts/feedback-schema.js` does not define, validate, or attach `strength` to resolved memory payloads.
   - `scripts/feedback-loop.js` (`captureFeedback`) does not validate or save `strength` on `feedbackEvent` or `memoryRecord`.
   - `bin/cli.js` (`capture` and `hookAutoCapture`), `scripts/cli-feedback.js` (`processInlineFeedback`), `scripts/claude-feedback-sync.js`, `scripts/cloud-setup.js`, and `scripts/remote-feedback-capture.js` ignore `strength`, and `bin/cli.js capture` only inspects 1–2 positional words (missing 3-word phrases like `double thumbs down`).
   - `scripts/tool-registry.js` and `adapters/mcp/server-stdio.js` do not expose `strength` in the `capture_feedback` tool schema or forward it explicitly.
   - `src/api/server.js` `detectFeedbackSignalFromPrompt` returns only `'negative' | 'positive' | null` (dropping `strength` and failing to detect emoji or double-thumb phrasing), and `/v1/feedback/capture` + `/feedback/quick` do not forward `strength`.
2. **Retrieval and rule ranking ignore emphasis.** A double thumbs-down lesson gets the same score as a single thumbs-down lesson across `scripts/lesson-retrieval.js`, `scripts/lesson-reranker.js`, `scripts/pragmatic-hybrid-search.js`, `scripts/prompt-lessons.js`, `scripts/lesson-search.js`, and `scripts/lesson-db.js`. Under the free-tier learned-gate cap (`FREE_TIER_MAX_GATES`), strength-2 rules have no ordering advantage over strength-1 rules.
3. **Warn vs block for strength 2 is undefined.** PR #6901 explicitly deferred enforcement semantics to a design-reviewed change. Blocking by default on a double thumbs-down would violate the 4 Dec 2026 field decision (`docs/decisions/2026-12-01-one-thumb-blocks.md`, Section 6: thumbs-down gates warn by default unless the user opts in via `THUMBGATE_THUMBS_DOWN_BLOCKS`).

## Goals and Non-Goals

### Goals

*   Store validated `strength` (`1 | 2`, default `1`) on every captured feedback event, promoted memory record, merged lesson (preserving max strength), SQLite lesson row, and auto-promoted gate derived from strength-2 feedback.
*   Accept `strength` across CLI (`--strength=1|2` and positional phrases such as `double thumbs down` / `👎👎`), MCP `capture_feedback`, prompt hook (`hookAutoCapture`), `src/api/server.js` (`detectFeedbackSignalFromPrompt`, `/v1/feedback/capture`, `/feedback/quick`), and history/cloud sync paths.
*   Weight strength-2 lessons higher in retrieval and ranking without allowing zero-overlap / unrelated lessons to match.
*   Prioritize strength-2 learned rules ahead of strength-1 rules within their tier during gate loading (`scripts/gates-engine.js`) and check ordering (`scripts/lesson-to-check.js`).
*   Keep warn-by-default for both strength 1 and strength 2; govern blocking strictly via the existing opt-in setting `THUMBGATE_THUMBS_DOWN_BLOCKS` (`1` = block all human `hardDeny` thumbs-down gates; `strong` or `2` = block only strength-2 `hardDeny` gates; unset/`0` = warn only for all thumbs-down gates).

### Non-Goals

*   Making strength-2 thumbs-down block by default (explicitly forbidden).
*   Adding a third strength level (`3+`), custom weights, or new environment variables.
*   Status line / liveness / feel-alive UI changes.
*   Changing `DEFAULT_HARD_BLOCK_GATE_IDS` (catastrophic commands, secrets, self-protection) or `lesson-to-check` `REPEAT_BLOCK_MIN` (which produces default-on `proven` blocks).
*   Adding new GitHub Actions workflows or modifying branch protection / ship policy.

## Plan

### 1. Schema & Persistence (`strength: 1 | 2`)

```text
User Input (CLI / Prompt Hook / MCP / HTTP API)
       │
       ▼
detectFeedbackSignal / explicit strength (1 | 2)
       │
       ▼
scripts/feedback-schema.js: normalizeFeedbackStrength + validateFeedbackMemory
       │
       ▼
scripts/feedback-loop.js: captureFeedback
  ├── feedback-log.jsonl   { ..., strength: 1 | 2 }
  ├── memory-log.jsonl     { ..., strength: 1 | 2 }  (mergeIntoExisting keeps max strength)
  ├── lessons.sqlite       strength INTEGER NOT NULL DEFAULT 1
  └── auto-promoted-gates.json  { ..., strength: 2 } (when group maxStrength === 2)
```

*   **`scripts/feedback-schema.js`:**
    *   Add `VALID_STRENGTHS = new Set([1, 2])` and `normalizeFeedbackStrength(value, { strict = false } = {})`.
    *   `value == null || value === ''` → `1` (or `null` only if invalid explicit value under `strict: true`).
    *   Accepts `1`, `'1'` → `1`; `2`, `'2'` → `2`. Any other explicit value (e.g. `0`, `3`, `1.5`, `'high'`, `NaN`, boolean) returns `null` in strict mode and `1` in non-strict mode.
    *   In `validateFeedbackMemory(memory)`: if `memory.strength != null` and `!VALID_STRENGTHS.has(memory.strength)`, push `'strength: must be 1 or 2 when provided'`.
    *   In `resolveFeedbackAction(params)`: normalize `strength = normalizeFeedbackStrength(params.strength)` and attach `strength` to the returned `memory` object for both `store-mistake` and `store-learning`.
*   **`scripts/feedback-loop.js` (`captureFeedback`):**
    *   If `params.strength != null && params.strength !== ''`, validate with `normalizeFeedbackStrength(params.strength, { strict: true })`. Reject invalid explicit values with `{ accepted: false, reason: 'Invalid strength "...". Use 1 or 2.' }`.
    *   Otherwise, if `params.context` yields a `detectFeedbackSignal(params.context)` match with the same normalized polarity and `strength === 2`, inherit `strength = 2`; else `1`.
    *   Persist `strength` on `rawFeedbackEvent` and pass `strength` into `resolveFeedbackAction(...)` so `memoryRecord.strength` is `1` or `2`.
    *   In `repeatEnforcementFor`: when a `hardDeny` auto-gate is warn-only (`!refuses`), include `THUMBGATE_THUMBS_DOWN_BLOCKS=strong` as an opt-in option when `feedbackEvent.strength === 2 || auto.strength === 2`.
*   **`scripts/lesson-synthesis.js` (`mergeIntoExisting`):**
    *   Set `strength: Math.max(Number(existingLesson.strength) || 1, Number(newRecord.strength) || Number(newFeedbackEvent && newFeedbackEvent.strength) || 1)` so merging a double thumb into an existing single-thumb lesson upgrades it to strength 2, and a later single thumb never downgrades a strength-2 lesson.
*   **`scripts/lesson-db.js`:**
    *   Add idempotent schema migration `ALTER TABLE lessons ADD COLUMN strength INTEGER NOT NULL DEFAULT 1` in `upgradeProjectColumns`.
    *   Write `strength` (`1 | 2`) in `upsertLesson`.
    *   Return `strength` in `searchLessons` and apply a `1.25x` ranking multiplier to SQLite FTS5 `bm25()` (which is negative; multiplying by `1.25` ranks strength-2 matches higher).

### 2. Capture Entry Points (CLI, MCP, Prompt Hook, API)

*   **Capture CLI (`bin/cli.js`):**
    *   Support `--strength=1|2` / `--strength 1|2` (strictly validated; exit 1 on invalid value).
    *   Extend positional signal parsing to check `threeWords = positionalArgs.slice(0, 3).join(' ')` before `twoWords` and `oneWord` so `thumbgate capture double thumbs down "skipped tests"` and `thumbgate capture 👎👎 "skipped tests"` parse `{ signal: 'down', strength: 2 }` and consume the right number of positional tokens.
    *   Forward `strength` to `captureFeedback` and include `strength` in `--json` output and terminal summary when `strength === 2`.
*   **Prompt hook (`bin/cli.js` `hookAutoCapture`, `scripts/cli-feedback.js`, `scripts/cloud-setup.js`, `scripts/remote-feedback-capture.js`, `scripts/claude-feedback-sync.js`):**
    *   Pass `detected.strength || 1` from `detectFeedbackSignal(prompt)` into `processInlineFeedback`, `applyThumbHold`, `forwardCloudFeedback`, and `claude-feedback-sync`.
    *   `scripts/cli-feedback.js` accepts `strength`, forwards it to `captureFeedback`, and renders `👎👎 Double thumbs down recorded` / `👍👍 Double thumbs up recorded` when `strength === 2`.
    *   `scripts/cloud-setup.js` and `scripts/remote-feedback-capture.js` forward `--strength=2` / `body.strength` when `strength === 2`.
*   **MCP `capture_feedback` (`scripts/tool-registry.js`, `adapters/mcp/server-stdio.js`):**
    *   Add optional `strength: { type: 'integer', enum: [1, 2], description: ... }` to `capture_feedback` `inputSchema.properties` in `scripts/tool-registry.js`.
    *   Preserve `strength` explicitly in `adapters/mcp/server-stdio.js` `case 'capture_feedback'` so receipt pairing cannot drop it.
*   **Server prompt-hook & API (`src/api/server.js`):**
    *   Update `detectFeedbackSignalFromPrompt(prompt)` to return `{ signal: 'negative' | 'positive', strength: 1 | 2 } | null`:
        1. Delegate first to `detectFeedbackSignal(prompt)` from `scripts/feedback-quality.js` (maps `'down' -> 'negative'`, `'up' -> 'positive'`, preserves `strength: 1 | 2`).
        2. Fall back to the existing topic regex (`wantsNeg` / `wantsPos`) for dashboard/enterprise chat prompts (e.g. `"show recent mistakes"`, `"show double thumbs down"`), setting `strength: 2` when the prompt explicitly asks for emphasized/double thumbs (`/\b(?:double|triple|two|three|2x|3x|strong|emphatic)\b|👎\s*👎|👍\s*👍/u`), else `1`.
    *   Export `detectFeedbackSignalFromPrompt` in `src/api/server.js` `_internals` for direct testing.
    *   Update `readRecentFeedbackEntries` to include `strength: Number(r.strength) === 2 ? 2 : 1`, and update `buildFeedbackSection` / `buildFeedbackEntries` / `formatFeedbackEntry` to handle `{ signal, strength }`: when the prompt asks specifically for double-strength feedback (`strength === 2`), filter to strength-2 rows; otherwise keep all matching rows with strength-2 annotated (`[negative x2]` or `[positive x2]`).
    *   Forward `strength: body.strength` on `POST /v1/feedback/capture` and optional query/body `strength` on `POST /feedback/quick`.

### 3. Weighted Retrieval & Ranking

Every ranking surface applies a bounded emphasis boost **only after positive match evidence**, preserving the invariant that an unrelated strength-2 lesson never matches a query with zero lexical/semantic overlap:

| Module | Mechanism | Guard against unrelated matches |
| --- | --- | --- |
| `scripts/lesson-retrieval.js` (`scoreRelevance`) | Multiply `score *= 1.25` when `strength === 2` | Applied only when `score > 0` (after token/path/tool overlap) |
| `scripts/lesson-retrieval.js` (`shapeLesson`) | Expose `strength: 1 \| 2` on shaped lesson | Metadata passthrough |
| `scripts/lesson-reranker.js` (`rerankLessons`) | Multiply `finalScore *= 1.25` when `strength === 2` | Applied only when `finalScore > 0` |
| `scripts/pragmatic-hybrid-search.js` (`attributeBoost`) | Add `strengthWeight = 0.25` when `strength === 2` | Existing `(base > 0.1 \|\| inDense)` gate in `pragmaticHybridSearch` |
| `scripts/prompt-lessons.js` (`scorePromptLesson`, `selectPromptLessons`, `formatPromptReminder`) | Multiply passing score by `1.25`; tie-break by `strength` before `seen`; label `double thumb` in scope | Applied only after existing minimum-match thresholds pass |
| `scripts/lesson-search.js` (`scoreLesson`, `buildLessonResult`) | Add `+0.15` to `priorScore` when `strength === 2`; expose `strength` | `evidenceScore` unchanged; `entry.evidenceScore > 0` filter untouched |
| `scripts/lesson-db.js` (`searchLessons`) | Scale FTS5 `bm25()` by `1.25` for `strength >= 2` | FTS5 `MATCH` already requires lexical match |

### 4. Gate Ranking & Opt-In Blocking (Never Default Block)

*   **`scripts/auto-promote-gates.js`:**
    *   In `groupNegativeFeedback`, track `maxStrength` (`1 | 2`) per executable-action group.
    *   In `buildGateRule` and the existing-gate update branch of `promote`, record `strength: 2` on the gate whenever `group.maxStrength === 2`. Never lower `BLOCK_THRESHOLD` (still `3` for automated entries) or alter `HUMAN_BLOCK_THRESHOLD` (still `1`, which marks `hardDeny: true` on human-typed command thumbs-downs).
*   **`scripts/gates-engine.js`:**
    *   Maintain `STRONG_HARD_DENY_GATE_KEYS` (tenant-scoped via `hardDenyKey(id)`, same lifecycle as `HARD_DENY_GATE_KEYS`, rebuilt for the active tenant prefix on each `loadGatesConfig` call so removed/expired/downgraded gates never linger in memory).
    *   When loading `autoGates`, sort by priority before applying `FREE_TIER_MAX_GATES`:
        1. `hardDeny === true && Number(g.strength) === 2`
        2. `hardDeny === true`
        3. `Number(g.strength) === 2`
        4. All other auto-promoted gates
    *   Add `thumbsDownBlockMode(env = process.env)`:
        *   `THUMBGATE_THUMBS_DOWN_BLOCKS=1` → `'all'` (refuses all `hardDeny` thumbs-down gates, strength 1 and strength 2 — unchanged from today).
        *   `THUMBGATE_THUMBS_DOWN_BLOCKS=strong` or `2` or `double` → `'strong'` (refuses **only** `strength: 2` `hardDeny` gates; strength-1 gates remain warn-only).
        *   Unset, `0`, or any other value → `'off'` (**default**: both strength-1 and strength-2 thumbs-down gates warn only and NEVER block).
    *   Keep `thumbsDownBlocks(env = process.env)` returning `thumbsDownBlockMode(env) === 'all'` for full backwards compatibility, and add `thumbsDownBlocksGate(id, env = process.env)` used by `earnedHardBlock(id, env)`.
    *   Pass `env` through `gateBlocks(gateId, env)` → `earnedHardBlock(id, env)` and update `gateForIntentMatch` so `THUMBGATE_THUMBS_DOWN_BLOCKS=strong` also enforces intent variants for strength-2 `hardDeny` gates while leaving strength-1 intent variants as warnings.
    *   Export `thumbsDownBlockMode` and `thumbsDownBlocksGate` on `gates-engine.js` for direct unit tests.
*   **`scripts/read-only-fast-path.js`:**
    *   Disable the read-only fast path whenever `THUMBGATE_THUMBS_DOWN_BLOCKS` is `'1'`, `'2'`, `'strong'`, or `'double'` so opted-in strong-only blocks are never skipped.
*   **`scripts/send-gate.js`:**
    *   Accept optional `strength` (`1 | 2`) in `placeHold` and store `strength: 2` on the hold record when emphasized. Hold enforcement continues to obey `gateBlocks('thumbs-down-hold')` (warn by default; blocks only if opted in via `THUMBGATE_HARD_BLOCK_GATES=thumbs-down-hold` or strict mode).
*   **`scripts/lesson-to-check.js`:**
    *   Record `maxStrength` on drafted checks and order strength-2 checks ahead of strength-1 checks within proven and warn lists in `gatesFromChecks`. Do NOT lower `REPEAT_BLOCK_MIN` for strength 2, because `lesson-to-check` enabled checks set `proven: true` (which blocks by default).

## Alternatives

*   **Alternative 1: Make double thumbs-down (`strength: 2`) block by default without opt-in.**
    *   *Rejected:* Directly violates AGENT-4391 ("decide warn vs block for strength 2 from the existing opt-in setting (do not make blocking default)") and the 4 Dec 2026 field evidence (`docs/decisions/2026-12-01-one-thumb-blocks.md`, Section 6), where unexpected refusals blocked follow-up fixes the user asked for.
*   **Alternative 2: Introduce a brand-new env var (`THUMBGATE_DOUBLE_THUMBS_BLOCKS=1`).**
    *   *Rejected:* AGENT-4391 specifically asks to use the **existing** opt-in setting (`THUMBGATE_THUMBS_DOWN_BLOCKS`). Extending `THUMBGATE_THUMBS_DOWN_BLOCKS` with `strong` / `2` alongside existing `1` avoids env-var sprawl while letting operators opt into blocking only double thumbs or all thumbs.
*   **Alternative 3: Encode strength as a separate signal value (`negative_strong` / `positive_strong`).**
    *   *Rejected:* Breaks dozens of existing consumers, dashboards, summaries, and schemas that check `signal === 'negative' | 'positive'` or `enum: ['up', 'down']`. A separate integer field `strength: 1 | 2` with default `1` is strictly additive and backwards-compatible.
*   **Alternative 4: Count a strength-2 thumb as 2 occurrences in `auto-promote-gates.js` and `lesson-to-check.js`.**
    *   *Rejected:* Inflating occurrence counts falsifies audit logs ("thumbed down 2 times" after 1 thumb) and would interact unpredictably with `REPEAT_BLOCK_MIN` in `lesson-to-check.js`, risking unintended default-on `proven` blocks. Keeping `occurrences` honest and storing `strength: 2` separately preserves truth and control.

## Files

`scripts/feedback-schema.js`, `scripts/feedback-loop.js`, `scripts/lesson-synthesis.js`, `scripts/lesson-db.js`, `scripts/cli-feedback.js`, `scripts/claude-feedback-sync.js`, `scripts/cloud-setup.js`, `scripts/remote-feedback-capture.js`, `scripts/tool-registry.js`, `adapters/mcp/server-stdio.js`, `bin/cli.js`, `src/api/server.js`, `scripts/lesson-retrieval.js`, `scripts/lesson-reranker.js`, `scripts/pragmatic-hybrid-search.js`, `scripts/prompt-lessons.js`, `scripts/lesson-search.js`, `scripts/auto-promote-gates.js`, `scripts/lesson-to-check.js`, `scripts/gates-engine.js`, `scripts/read-only-fast-path.js`, `scripts/send-gate.js`, `tests/double-thumbs-strength.test.js`, `.changeset/double-thumbs-strength.md`.

## Detailed Implementation Plan

1. **Schema & Core Persistence** (`scripts/feedback-schema.js`, `scripts/feedback-loop.js`, `scripts/lesson-synthesis.js`, `scripts/lesson-db.js`):
   - Add `VALID_STRENGTHS` and `normalizeFeedbackStrength(value, { strict })` in `scripts/feedback-schema.js`; validate `memory.strength` in `validateFeedbackMemory`; include `strength` on `memory` in `resolveFeedbackAction`.
   - Validate/infer `strength` in `captureFeedback` (`scripts/feedback-loop.js`), save on `feedbackEvent` and `memoryRecord`, update `repeatEnforcementFor` note for strength-2 warn-only gates.
   - Preserve `Math.max` strength in `mergeIntoExisting` (`scripts/lesson-synthesis.js`).
   - Add `strength` column migration, upsert, and FTS5 boost in `scripts/lesson-db.js`.
2. **Capture Surfaces** (`bin/cli.js`, `scripts/cli-feedback.js`, `scripts/tool-registry.js`, `adapters/mcp/server-stdio.js`, `src/api/server.js`, `scripts/claude-feedback-sync.js`, `scripts/cloud-setup.js`, `scripts/remote-feedback-capture.js`):
   - CLI: parse `--strength=1|2` and 3-word positional phrases (`double thumbs down`), pass `strength` to `captureFeedback`, emit in JSON/text output.
   - Prompt hook: pass `detected.strength || 1` through `hookAutoCapture` → `processInlineFeedback` / `applyThumbHold` / `forwardCloudFeedback`.
   - MCP: add `strength` (`integer`, `enum: [1, 2]`) to `capture_feedback` in `scripts/tool-registry.js`; pass through in `adapters/mcp/server-stdio.js`.
   - Server: upgrade `detectFeedbackSignalFromPrompt` to return `{ signal, strength } | null`, update `buildFeedbackSection` / `readRecentFeedbackEntries` / `buildFeedbackEntries` / `formatFeedbackEntry`, export `detectFeedbackSignalFromPrompt` in `_internals`, and pass `strength` on `/v1/feedback/capture` and `/feedback/quick`.
   - Sync/remote: pass `strength` in `scripts/claude-feedback-sync.js`, `scripts/cloud-setup.js`, `scripts/remote-feedback-capture.js`.
3. **Retrieval & Ranking** (`scripts/lesson-retrieval.js`, `scripts/lesson-reranker.js`, `scripts/pragmatic-hybrid-search.js`, `scripts/prompt-lessons.js`, `scripts/lesson-search.js`):
   - Add bounded `1.25x` strength-2 boost on positive scores in `scoreRelevance`, `rerankLessons`, and `scorePromptLesson` (plus `strength` tie-breaker and `double thumb` label in `prompt-lessons.js`).
   - Add `+0.25` strength-2 `attributeBoost` in `pragmatic-hybrid-search.js` and `+0.15` `priorScore` in `lesson-search.js`.
   - Expose `strength` on shaped retrieval and search results.
4. **Gate Ranking & Opt-In Blocking** (`scripts/auto-promote-gates.js`, `scripts/gates-engine.js`, `scripts/read-only-fast-path.js`, `scripts/send-gate.js`, `scripts/lesson-to-check.js`):
   - Propagate `maxStrength` → `gate.strength = 2` in `scripts/auto-promote-gates.js` without changing default thresholds.
   - In `scripts/gates-engine.js`: clear current tenant's entries in `HARD_DENY_GATE_KEYS` and `STRONG_HARD_DENY_GATE_KEYS` before repopulating during `loadGatesConfig`; sort strength-2 `hardDeny` gates first before applying `FREE_TIER_MAX_GATES`; add `thumbsDownBlockMode` and `thumbsDownBlocksGate` (`off` default, `1` → `'all'`, `strong`/`2`/`double` → `'strong'`); thread `env` in `gateBlocks` → `earnedHardBlock` and update `gateForIntentMatch`.
   - In `scripts/read-only-fast-path.js`: bypass fast path when `THUMBGATE_THUMBS_DOWN_BLOCKS` is `'1'`, `'2'`, `'strong'`, or `'double'`.
   - In `scripts/send-gate.js`: store `strength: 2` on hold record when provided (still warn-by-default).
   - In `scripts/lesson-to-check.js`: track `maxStrength` and sort strength-2 checks higher within tier in `gatesFromChecks`.
5. **Verification & Packaging** (`tests/double-thumbs-strength.test.js`, `.changeset/double-thumbs-strength.md`):
   - Write comprehensive tests covering schema validation, CLI (`--strength`, `double thumbs down`, `👎👎`), MCP `capture_feedback`, prompt hook (`hookAutoCapture`), `server.js` `detectFeedbackSignalFromPrompt` and `/v1/feedback/capture`, retrieval/rerank/prompt-lessons/lesson-search ranking (including zero-overlap non-promotion), gate cap ordering, and warn-by-default vs `THUMBGATE_THUMBS_DOWN_BLOCKS=strong` vs `THUMBGATE_THUMBS_DOWN_BLOCKS=1` enforcement.
   - Run targeted tests, full `npm test`, `node scripts/design-review-gate.js check`, and `npm run changeset:check`.

## Non-Functional Requirements

*   **Backwards Compatibility:** Existing JSONL logs, SQLite databases, auto-promoted gates, CLI scripts, and MCP clients that omit `strength` default cleanly to `strength: 1` with zero behavior change.
*   **Tenant Isolation:** `STRONG_HARD_DENY_GATE_KEYS` uses `hardDenyKey(id)` (keyed by `tenantId:feedbackDir`), matching `HARD_DENY_GATE_KEYS`, so one hosted tenant's double thumbs-down never blocks another tenant.
*   **Performance:** All strength checks are O(1) integer comparisons; zero extra disk I/O or network calls on the hot PreToolUse path.
*   **Rollback:** Revert the PR branch/commit. Stored `strength` fields on JSONL/SQLite/gates are additive and safely ignored by older builds.

## Accepted Trade-Offs

*   **Only two levels (`1` and `2`):** Triple thumbs (`👎👎👎`, `triple thumbs down`) collapse to `strength: 2`, matching `scripts/feedback-quality.js` `detectFeedbackSignal`. Finer granularity has no demonstrated signal value and complicates opt-in UX.
*   **No automatic blocking on double thumbs by default:** A user who wants double thumbs-down to block commands must still set `THUMBGATE_THUMBS_DOWN_BLOCKS=strong` (or `=1` for all thumbs-down, or `THUMBGATE_STRICT_ENFORCEMENT=1`). This intentionally prioritizes zero surprise refusals over aggressive first-run blocking.
*   **`lesson-to-check` repeat threshold unchanged:** A single strength-2 thumbs-down does not bypass `REPEAT_BLOCK_MIN = 3` in `lesson-to-check.js`, because enabled `lesson-to-check` checks bypass `thumbsDownBlocks()` via `PROVEN_LESSON_GATE_IDS`. Strength-2 still ranks higher in `gatesFromChecks` and still benefits from `THUMBGATE_THUMBS_DOWN_BLOCKS=strong` via `auto-promoted-gates.json`.
