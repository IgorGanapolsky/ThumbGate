# Lesson search: say why a search is empty

## Problem
`search_lessons` and `thumbgate lessons` return a bare empty list. A developer or agent cannot tell "ThumbGate has nothing stored" from "lessons exist but none match" from "my filter removed them". Mitosis Labs' retrieval separates "not retrieved" from "not present"; ThumbGate has no such signal. Separately, `searchLessons` runs `lookupLessonByError` on the whole memory log before scope is applied, so a scoped search can return another scope's lesson (reproduced in a test).

## Plan
Add `gap` to the `searchLessons` payload, `{ reason, visibleLessons, afterFilters }`. `reason` is `null` when results exist, else `empty_corpus` (the caller sees 0 lessons), `filtered_out` (category or tag filters removed all) or `no_match` (visible lessons, none relevant). On the JSONL backend, counts come only from lessons left after scope, project and retrievability filtering. The existing `excludedLessons` count now starts from the caller's own scope and project, so no count in the payload reveals another scope's or project's lessons. `empty_corpus` means "no lessons are visible to this search": it also covers demoted lessons and lessons outside the project, and the text says so. The SQLite FTS5 backend cannot count what a caller may see, so a search limited by `scope`, `requireScope`, `projectKey`, `project` or `cwd` never uses it, and an unrestricted FTS5 search reports `reason: no_match` with `visibleLessons` and `afterFilters` null (its text says only that no lesson matched). The text formatter prints a one-line factual explanation. Both backends (JSONL and SQLite FTS5) set `gap`. A search limited by `scope`, `projectKey`, `project` or `cwd` skips the exact-error lookup, which is not scope-aware.

## Goals and non-goals
Goal: an honest, leak-free reason for an empty result. Non-goals: an upgrade message, changing `retrieve_lessons`, making the exact-error lookup scope-aware.

## Risks and limits
`gap` is additive; `search_lessons` declares no output schema, and no consumer in the repo destructures the payload strictly. Behavior change: scoped `excludedLessons` is lower than before (it no longer counts other scopes). FTS5 gives a coarser gap, and searches with `project` or `cwd` no longer use it. Known residual, unchanged and out of scope: result enrichment (`linkedPreventionRules`, `linkedAutoGates`, gate counts in `adviceNote`) reads the project-wide rules and gates files, which are not scope-filtered; it is a separate follow-up. Prior art: Mitosis Labs separates "not retrieved" from "not present" (https://mitosislabs.ai/developers).

No upgrade wording: the gap text carries none. The free-tier gate on lesson search (CLI `checkLimit`, API 429) is upstream and unchanged, so a gated free user never reaches the empty-result text.

## Alternatives
- Report counts of out-of-scope lessons: rejected, it leaks.
- Make the exact-error lookup scope-aware: larger change in verified-lessons; skipping it for scoped searches is fail-closed and can be revisited.
- Change retrieve_lessons (hook path) too: rejected, it is on the hot PreToolUse path and returns arrays, so a payload change would need a wider interface change.
- A single boolean `anyStored`: rejected, it cannot tell a filter from a miss.

## Files
- scripts/lesson-search.js
- tests/lesson-search.test.js
- .changeset/lesson-search-gap-reason.md

## Detailed Implementation Plan
1. `describeSearchGap` helper in lesson-search.js.
2. JSONL path: record count after category/tag filters, before the query-evidence filter; pass `memories.length` (post-scope) as visible.
3. FTS5 path: counts null, reason `no_match`; FTS5 is skipped for any scope, `projectKey`, `project` or `cwd` search.
4. Formatter: map reason to one sentence.
5. Tests: empty corpus, no match, filtered out, hit, and another scope's lesson is neither returned nor counted.
