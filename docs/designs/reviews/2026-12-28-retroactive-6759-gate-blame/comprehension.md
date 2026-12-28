---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-28-retroactive-6759-gate-blame.md
doc_sha256: 275658033ad844fade06bdb3ae541cda77352fb2c93524af1b03d275d46e8af6
reviewer_run: 96111e6d-2d94-4ccd-8662-1b18d560933b
verdict: GO
blockers: 0
---

### What this proposes
Retroactive design review and hardening spec for `scripts/gate-blame.js` (PR #6759, tracked under Issue #6634). Specifies pure-function, bounded-time contracts for `latestGateBlame`, `gateBlame`, `renderGateBlame`, `redact`, epoch/ISO-8601 timestamp parsing, behavior-tag extraction with negation handling, and linear command scanners across stacked PR 3a (`scripts/gate-blame.js` + `tests/gate-blame-hardening.test.js`) and PR 3b (`tests/gate-blame.test.js`, `Closes #6634`).

### Ranked Findings & Resolution
1. **Major** (`allGateTags` / `chain.behaviorTags` / `addBoundedTag`, lines 56, 64, 81): Clarify `allGateTags = resolveGateBehaviorTags(event)`, that `chain.behaviorTags` emits `allGateTags`, and `addBoundedTag`'s exact contract. **Resolved** in final revision before Readiness.
2. **Major** (`renderGateBlame` fallback counts, line 89): Clarify `counts` and `strengthCounts` fall back independently per object and `counts` fallback uses `signalOf(item)`. **Resolved** in final revision before Readiness.
3. **Major** (PR 3b Files stray `pr-size-check.js`, line 123): Editing slip — `scripts/pr-size-check.js` is only a checkpoint command, not tested inside `tests/gate-blame.test.js`. **Resolved** in final revision before Readiness.
4. **Nit** (`redact` no-whitespace fallback inside `[8192-256, 8192)`, line 44): Clarify `cut` stays at `8192` when no whitespace exists in `[8192-256, 8192)`. **Resolved** in final revision before Readiness.
5. **Nit** (`matchesGateKey` underscore symmetry, line 81): Clarify `matchesGateKey` normalizes `_` to `-` on both sides before matching and negation checks (`non_`/`pre_` handled symmetrically). **Resolved** in final revision before Readiness.
6. **Nit** (`sessionId` precedence/case-sensitivity, `firstRaw`, `splitCommandSegments`, lines 69/74/81/84): Documented explicitly in final revision before Readiness.
7. **Nit** (PR 3a changeset prerequisite & full `design-review-gate.js` checkpoint commands, lines 120-121): Documented explicitly in final revision before Readiness.

Verdict: GO
Blockers: 0
Majors: 3
Nits: 4
