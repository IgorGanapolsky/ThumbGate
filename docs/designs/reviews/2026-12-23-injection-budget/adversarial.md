---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-23-injection-budget.md
doc_sha256: 5cd3ab9dbf5eabe231bb316a68cb7bdb8e67f2d4f343e2e7832d2804db397171
reviewer_run: 8b7e1bfc54c7390f1e1560787d6ab33d
verdict: GO
blockers: 0
---

# Adversarial Design Review (`egm-design`): Per-Call Lesson Injection Budget & Compaction Quiet Mode

- **Verdict:** `GO`
- **Blockers:** `0`
- **Majors:** `3`
- **Nits:** `4`

## Standard Compliance (`feature-spec-standard.md`)
`docs/designs/2026-12-23-injection-budget.md` satisfies all required sections: Problem Statement, Non-Goals/Scope Boundaries, Proposed Architecture with end-to-end call flow and `SessionStart` matrix, Alternatives Considered (4 concrete rejected designs with technical rationales), Risks & Mitigations (7 failure modes plus rollback path), Accepted Trade-Offs (7 documented limits), and CI/post-rollout Success Metrics.

## Invariant Verification Matrix

| Invariant | Status | Code Evidence |
| --- | --- | --- |
| Parallel-hook single-owner display via `pairedWithGateCheck()` | **PASS (with Major #1)** | `hooks/hooks.json:3-23`; `scripts/hook-pre-tool-use.js:533-539, 694-706, 824-840`. Paired Hook 1 delegates display to `gate-check` and skips retrieval unless `THUMBGATE_HOOKS_ENFORCE` is on. |
| `allMatched` passed to `maybeBlockOnRisk` | **PASS** | `scripts/lesson-hook-relevance.js:296, 318`; `scripts/hook-pre-tool-use.js:700, 779`. Enforcement evaluates seen + unseen matches and is decoupled from 1-lesson display budgeting. |
| `<= 1` lesson & `<= 300` UTF-8 bytes (`<= 300` chars) cap | **PASS** | `scripts/lesson-hook-relevance.js:7-9, 349-394`; `scripts/action-lesson-filter.js:10, 92, 103-127`; `scripts/session-context-dedupe.js:13, 94-140`; `scripts/gates-engine.js:7493, 7504-7515`. Code-point-safe UTF-8 truncation guarantees `byteLength <= 300` and `.length <= 300` without split surrogates. |
| Cross-store `seenDropped` + `prompt-lessons.js` sync | **PARTIAL (Major #2)** | `scripts/prompt-lessons.js:312-314`; `scripts/context-budget.js:154, 172, 176, 207, 212-222`; `scripts/gate-check-core.js:95, 169-174, 251-255`; `scripts/hook-pre-tool-use.js:827-836`. Works on Claude Code (`session_id`), but `UserPromptSubmit` did not yet use `resolveSessionKey` for other hosts. |
| Unified `resolveSessionKey` | **PASS (for PreToolUse & SessionStart)** | `scripts/session-key.js:45` (`conversation_id`/`conversationId` added); wired in `scripts/hook-pre-tool-use.js:691`, `scripts/gates-engine.js:7811, 7819`, `scripts/gate-check-core.js:166, 247`, `bin/cli.js:4694`. |
| Unindented-only header detection | **PASS (with Nit #2)** | `scripts/session-context-dedupe.js:115` (`!/^\s/.test(l) && /:\s*$/.test(l)`); tested in `tests/injection-budget.test.js:332-340`. |
| `SessionStart` `source === 'compact'` suppression & seen-store deletion | **PASS** | `bin/cli.js:4646-4716` (stdin parsed before self-review; compact suppresses daily self-review & foresight and resets `context-budget`, `session-context-dedupe`, and `seenStorePath`); `scripts/passive-learn.js:374, 541`; `scripts/self-improve.js:164`. |
| Deferred seen-store commit (block/ask/timeout abort) | **PASS in code / GAP in tests (Major #3)** | `scripts/gate-check-core.js:92-103, 233-279` (`ownPending = null` under `evaluateGateCheckBudgeted`; `commitEmittedLessons` runs only when `!first.timedOut` and aborts on `block`/`deny`/`ask`). |
| Rollback path & Accepted trade-offs | **PASS** | `THUMBGATE_MAX_INJECTION_BYTES` honored in UTF-8 bytes by `scripts/lesson-hook-relevance.js:303, 365`, `scripts/session-context-dedupe.js:108`, and `scripts/gates-engine.js:7510`; all 7 trade-offs match implementation (`maxResults: 3`, atomic `0o700`/`0o600` + `renameSync` without lock, `_calls` cap 200). |

## Detailed Findings

### Blockers
None.

### Majors (Resolved after review prior to readiness)
1. **`pairedWithGateCheck()` explicit opt-out (`scripts/hook-pre-tool-use.js:533-539`, `tests/injection-budget.test.js:381-391`):** Short-circuit `THUMBGATE_HOOK_PAIRED === '0' || 'false'` before falling through to `CLAUDE_PLUGIN_ROOT`, and strip `CLAUDE_PLUGIN_ROOT` from `baseEnv` in `tests/injection-budget.test.js`.
2. **`UserPromptSubmit` session-key parity (`bin/cli.js:4400`, `scripts/prompt-lessons.js:275-288`):** Derive `sessionId` through `scripts/session-key.js -> resolveSessionKey` so cross-store sync works uniformly across all hosts.
3. **`evaluateGateCheckBudgeted` timeout & `ask` abort tests (`tests/injection-budget.test.js:472-584`):** Add fixture tests verifying `evaluateGateCheckBudgeted` timeout abort (`timedOut === true`, `seenFile` absent) and `permissionDecision: 'ask'` abort (`seenFile` absent).

### Nits
1. `THUMBGATE_MAX_INJECTION_BYTES` reads `process.env` directly in `scripts/gates-engine.js:7510, 7825` instead of `runEnv`.
2. `scripts/context-budget.js:139` checks `HEADER.test(line)` without `!/^\s/.test(line)` and omits `seenDropped: 0` on early returns at lines 123/125.
3. `enforceInjectionBudget` emits a truncated header when `maxBytes` is manually set below the 76-byte header length.
4. Paired `maybeBlockOnRisk(allMatched)` is verified via unit-level module call with stubbed `risk-scorer` rather than a subprocess.
