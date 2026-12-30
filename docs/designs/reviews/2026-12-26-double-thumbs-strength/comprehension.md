---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-26-double-thumbs-strength.md
doc_sha256: 3fffc01d21ac3ecd97524963ecb5933cc9c8f12426b6b83d135443e9538c9702
reviewer_run: 40f4047d3765ca4769a8400bff4bd3d8
verdict: GO
blockers: 0
---

## What this proposes

This document proposes propagating an integer feedback emphasis level (`strength: 1 | 2`, default `1`) end-to-end across ThumbGate's validation, storage, capture/sync/API surfaces, lesson retrieval/ranking, and gate prioritization, building on earlier signal detection that already recognizes double-thumb emphasis (`👎👎`, `"double thumbs down"`, etc.). Strength-2 feedback is persisted monotonically (`Math.max`) across JSONL logs, promoted memory records, SQLite lessons, auto-promoted gates, lesson checks, and temporary holds, while `humanStrength: 2` is stamped strictly on counted human `hardDeny` gates so non-human captures cannot escalate a gate into opt-in blocking. Strength-2 lessons receive bounded ranking boosts across retrieval, reranking, prompt reminders, and search—strictly gated on existing lexical or semantic overlap so unrelated lessons cannot cross cutoffs—and strength-2 rules are prioritized ahead of strength-1 rules under gate caps and proven-check ordering. Blocking remains strictly opt-in (warn-by-default for both strength 1 and strength 2) via the existing `THUMBGATE_THUMBS_DOWN_BLOCKS` environment variable, extending it with `'strong'` / `'2'` / `'double'` modes that block only `humanStrength === 2` `hardDeny` gates while keeping strength-1 gates warn-only.

## How the existing system works, per this document

ThumbGate intercepts AI coding agent tool calls via a `PreToolUse` hook (`gates-engine.js`) that evaluates core always-block rules (`DEFAULT_HARD_BLOCK_GATE_IDS`) alongside learned auto-promoted gates (`auto-promoted-gates.json`), backtested command checks (`lesson-checks.json`), optional owner-authored rules (`extra-gates.json`), and temporary session holds (`thumbs-down-hold`), while clearly read-only calls bypass the full engine via a fast path unless strict or blocking modes are active. Human thumbs-up/down feedback is detected by `detectFeedbackSignal` (which already returns `strength: 1 | 2`, though all downstream consumers currently discard it), captured via CLI, prompt-hook, MCP, HTTP API, history-sync, and cloud-sync surfaces, and stored in `feedback-log.jsonl`, `memory-log.jsonl`, and SQLite (`lessons.sqlite`), with near-duplicate detection allowing agents to enrich bare human thumbs without duplicating feedback rows. Negative feedback is grouped by executable action in `auto-promote-gates.js` (where counted human feedback creates `hardDeny: true` gates eligible for opt-in `THUMBGATE_THUMBS_DOWN_BLOCKS` refusal, while non-human entries and behavioral condition rules are never `hardDeny`) and drafted into `lesson-checks.json` (which becomes enabled/blocking once backtest-proven or repeated 3+ times). Lessons are surfaced through three entry points—`lesson-retrieval.js` (pragmatic hybrid RRF or classic scoring plus `lesson-reranker.js`), `prompt-lessons.js` (`UserPromptSubmit` reminders), and `lesson-search.js` (SQLite FTS5 or JSONL scoring plus reranking)—with multi-tenant gate isolation scoped via `tenantDataScope()` and `hardDenyKey(id)`.

## Findings and Resolutions

1. **Major — "`hardDeny` quarantine check" undefined:** Resolved in the subsequent revision by documenting new-gate/upgrade regression quarantine and `self-improve` loosening in Background and specifying explicit removal of `hardDeny` and `humanStrength` on quarantine/loosen.
2. **Major — Callers passing `1` instead of `undefined` suppress `captureFeedback` text inference:** Resolved by specifying that CLI (`bin/cli.js`) and `POST /feedback/quick` pass `strength: undefined` when strength was neither explicitly provided nor detected as `2`, preserving text-inference fallback.
3. **Major — CLI positional `If / Else if / Else`, helper definitions, and 4-word `LOUD_WORDS` phrases:** Resolved by switching to sequential fallthrough probing `4 → 3 → 2 → 1` words, defining where `isGenericFeedbackText`, `normalizeFeedbackSignal`, and `normalizeSignal` live, and covering 4-word `LOUD_WORDS` prefixes such as `"a huge thumbs down"`.
4. **Major — Truthy `||` short-circuit in `lesson-synthesis.js` and `lesson-db.js`:** Resolved by replacing `||` chains with `Math.max(Number(a) || 1, Number(b) || 1, Number(c) || 1)` and explaining `mergeIntoExisting`, `prior`, `lookup`, and `importance` in Background.
5. **Nit — Retrieval `1.25x` scope, `sourceFeedback` relation, and JSONL search compounding:** Resolved by specifying that `1.25x` multiplies the final `scoreRelevance` when `hasOverlap === true`, defining `sourceFeedback`, and noting JSONL search reranking behavior.
6. **Nit — `EXTRA_HARD_DENY_GATE_IDS`, `THUMBGATE_STRICT_ENFORCEMENT=1`, `room`, and `thumbsDownBlocks()` compatibility:** Resolved inline in Background and Plan §4.
7. **Nit — `.some(...)` scan order, `cloud-setup.js` vs `remote-feedback-capture.js`, unrecognized content-type on `/feedback/quick`, and CLI label spacing:** Resolved inline in Plan §1 and §2.

Blockers: 0
Final verdict: GO
