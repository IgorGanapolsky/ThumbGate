# Concepts Brief: Per-Call Lesson Injection Budget & Compaction Noise Reduction

## Problem Statement
1. PreToolUse lesson injection currently allows up to 2 lessons and up to 600 bytes / 150 tokens (~600 characters) per tool call across `scripts/lesson-hook-relevance.js`, `scripts/action-lesson-filter.js`, `scripts/session-context-dedupe.js`, `scripts/gates-engine.js`, and `scripts/hook-pre-tool-use.js`.
2. When multiple lessons match a command, `scripts/lesson-hook-relevance.js` collapses all non-term word overlaps to the same score (`1`) and `scripts/gates-engine.js` does not re-rank filtered negative lessons by command match.
3. On Claude Code compaction (`SessionStart` with `"source": "compact"`), `bin/cli.js`, `scripts/passive-learn.js`, and `scripts/self-improve.js` re-print the foresight block and the daily self-review line on every compaction, even though both were already shown at session start and compaction should only carry over session lessons and hard-block rules.

## Goals & Hard Bar
- Inject at most **1** relevant lesson per tool call, ranked by match to the actual command.
- Keep remaining matching lessons unseen (available on demand on subsequent calls or via `thumbgate lessons`) and include a compact on-demand count hint when space allows.
- Keep total injected text per tool call strictly **<= 300 characters** (verified by fixture tests).
- Stop re-printing foresight (`scripts/passive-learn.js`) and the daily self-review (`scripts/self-improve.js`) when `SessionStart` runs with `source === 'compact'`.
- Do not conflict with or duplicate open PR #6842 (`fix/roast-dedupe-enrich-and-hold-precision`, which filters trivial probe commands out of foresight).
- Stay strictly out of scope of admin overrides, hold release/matching, read-only command denies, lesson-vs-gate conflict logic, and thumbs-up pre-approval.

## Assumptions
- All verification uses synthetic fixtures only (no real user logs read).
- Prompt-level lesson injection (`scripts/prompt-lessons.js` on `UserPromptSubmit`) and `scripts/context-budget.js` session caps remain unchanged so prompt-level tests keep passing.
- `Design-Doc: docs/designs/2026-12-23-injection-budget.md` covers the 21 changed lines across `scripts/gates-engine.js` and `scripts/hook-pre-tool-use.js`.
