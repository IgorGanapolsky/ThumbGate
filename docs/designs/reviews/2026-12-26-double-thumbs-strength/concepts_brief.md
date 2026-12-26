# Concepts Brief: Double Thumbs (Emphasis Strength `1 | 2`)

- **Linear issue:** AGENT-4391
- **Date:** 2026-12-26
- **Author:** Antigravity (Elephant)
- **Prior work:** PR #6901 (`scripts/feedback-quality.js` `detectFeedbackSignal` already returns `strength: 2` for double thumbs such as `👎👎`, `👍👍`, `double thumbs down`, `two thumbs up`, `huge thumbs down: ...`, and `strength: 1` for ordinary thumbs).

## Core Problem

People express emphasis ("double thumbs down", `👎👎`, "two thumbs up", `👍👍`). `detectFeedbackSignal` parses that into `strength: 2`, but every downstream layer drops it:

1. `scripts/feedback-schema.js` has no `strength` field and no validator/normalizer for `1 | 2`.
2. `scripts/feedback-loop.js` does not persist `strength` on `feedbackEvent` or `memoryRecord`.
3. The capture CLI (`bin/cli.js`), MCP `capture_feedback` (`scripts/tool-registry.js`, `adapters/mcp/server-stdio.js`), and the prompt-hook / server paths (`bin/cli.js`, `scripts/cli-feedback.js`, `src/api/server.js` `detectFeedbackSignalFromPrompt` and `/v1/feedback/capture`) do not accept or forward `strength`.
4. Retrieval and ranking (`scripts/lesson-retrieval.js`, `scripts/lesson-reranker.js`, `scripts/pragmatic-hybrid-search.js`, `scripts/prompt-lessons.js`, `scripts/lesson-search.js`, `scripts/lesson-db.js`) treat strength-2 and strength-1 lessons identically.
5. Auto-promoted gates and gate evaluation (`scripts/auto-promote-gates.js`, `scripts/gates-engine.js`, `scripts/lesson-to-check.js`, `scripts/send-gate.js`) do not preserve `strength`, do not prioritize strength-2 rules under caps, and have no strength-aware opt-in blocking semantics.

## Decisions & Assumptions

1. **Two levels only (`1 | 2`), numeric integer.** Default is `1` when omitted (full backward compatibility with all existing JSONL rows, SQLite rows, CLI flags, MCP calls, and API requests). Explicit invalid values (e.g., `0`, `3`, `'bad'`) are rejected cleanly rather than silently coerced.
2. **Never make blocking the default for strength 2.** Per `docs/decisions/2026-12-01-one-thumb-blocks.md` (Section 6) and AGENT-4391: warn vs block for strength 2 MUST come from the existing opt-in setting (`THUMBGATE_THUMBS_DOWN_BLOCKS`, plus existing `THUMBGATE_STRICT_ENFORCEMENT=1` / `THUMBGATE_HARD_BLOCK_GATES`).
   - Unset / `0` (default): both strength-1 and strength-2 thumbs-down gates **warn only**.
   - `THUMBGATE_THUMBS_DOWN_BLOCKS=1` (existing): blocks both strength-1 and strength-2 `hardDeny` thumbs-down gates (backwards-compatible).
   - `THUMBGATE_THUMBS_DOWN_BLOCKS=strong` (or `2` / `double`): opt-in mode that blocks **only** strength-2 `hardDeny` gates while strength-1 gates remain warn-only.
3. **Rule ranking:** In `scripts/gates-engine.js` and `scripts/lesson-to-check.js`, strength-2 gates are ordered ahead of strength-1 gates within their priority tier so free-tier caps (`FREE_TIER_MAX_GATES`) retain emphasized rules first.
4. **Retrieval boost only on matched candidates:** Strength-2 lessons get a bounded ranking boost (`1.25x` multiplicative on positive relevance/rerank scores; `+0.25` attribute boost in `pragmatic-hybrid-search.js` gated on existing match evidence; `+0.15` prior in `lesson-search.js` keeping `evidenceScore` untouched). An unrelated strength-2 lesson NEVER matches or enters top-K without lexical/semantic evidence.
5. **Non-goals:** Status bar / liveness / feel-alive UI threads; contacting Krivokon; new GitHub Actions workflows; changing default hard-block gates.
