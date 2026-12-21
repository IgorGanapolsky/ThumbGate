---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-21-tg-14-plan-then-execute.md
doc_sha256: cde72975a30bdcf37fd56a2d5ff8b08c174ebf029cab7d2c359da40746bcaee4
reviewer_run: a5fb74b4-3085-48f1-bbb8-af7143eaebb2
verdict: GO
blockers: 0
---

# Comprehension Goldfish Review

## Paraphrase

### What this proposes
This document proposes adding an automated, warn-only "plan-then-execute" check (`evaluatePlanThenExecute`) to `scripts/plan-gate.js` and wiring it into `scripts/hook-pre-tool-use.js` using a two-phase (`dryRun: true`, then locked `commit()`) flow. When an agent invokes `Edit`, `Write`, `MultiEdit`, or `NotebookEdit` and reaches 3 or more distinct modified files in a `(session_id, cwd)` task without a stated plan, the hook emits a warning via `hookSpecificOutput.additionalContext` requesting a short 2–5 step plan and re-warns every 3 additional unplanned files. Stated plans are detected from four signals: `PLAN.md`/`plan.md` in `cwd`, an edited plan/design artifact path, a planning tool call in the last 256 KiB of `transcript_path` since the last human prompt, or an explicit plan heading or 2+ step list in assistant text (with `<system-reminder>` blocks stripped). If downstream gates deny or pause the tool call, Phase 2 `commit()` is skipped so blocked or unapproved edits are not recorded in the `~/.thumbgate/plan-then-execute.json` ledger.

### How the existing system works, per this document
Per this document, `scripts/plan-gate.js` currently implements static `PLAN.md` validation (`validatePlan()`) and an opt-in `THUMBGATE_PLAN_GATE=1` check (`evaluatePlanGate()`) inside `scripts/gates-engine.js` that warns whenever `PLAN.md` is missing—even on single-file edits—so it remains disabled by default. Meanwhile, `scripts/hook-pre-tool-use.js` executes `PreToolUse` checks (including `observedEval`, `finalizeFinancialAuthorization`, `pendingAsk`, `block()`, `contextParts`, and `context-budget`), relies on `scripts/harness-tool-names.js` for tool canonicalization and `scripts/file-ledger-lock.js` (`withFileLedgerLock`) for concurrency-safe ledger updates, and operates under an 870-file npm bundle ceiling enforced by `tests/public-bundle-ratchet.test.js`.

## Findings & Resolution

1. **[Major] `planConfirmed` undefined & conflict with 256 KiB tail trade-off**
   - *Finding:* `planConfirmed` was checked and mentioned in `commit()` without defining when it becomes `true` or how it interacts with the 256 KiB tail trade-off.
   - *Resolution:* Defined `planConfirmed` explicitly as set to `true` when any stated plan signal matches for the current `turnAnchor` task, and reset alongside `files`, `planArtifactWritten`, and `lastWarnedCount` whenever a new human prompt advances `turnAnchor`.

2. **[Major] Undefined `hook-pre-tool-use.js` helpers (`observedEval`, `finalizeFinancialAuthorization`, `pendingAsk`, `block()`, `failOpen`, `effectiveInput`, `context-budget`)**
   - *Finding:* Internal helpers from `scripts/hook-pre-tool-use.js` were referenced without inline definitions.
   - *Resolution:* Added explicit inline definitions for each helper in Technical Plan §2 (`Hook Integration`) and CUJ 4, including how `contextParts` bypasses `context-budget` passive-lesson caps.

3. **[Major] Ledger JSON schema & `lastWarnedCount` update rule omitted**
   - *Finding:* Fields on `existing` were referenced without showing the JSON schema or specifying when `lastWarnedCount` is updated.
   - *Resolution:* Added the complete `~/.thumbgate/plan-then-execute.json` schema and specified that `lastWarnedCount` is initialized to `0` and updated to `projectedFiles.length` only when `warn === true`.

4. **[Major] Transcript JSONL schema & malformed line handling omitted**
   - *Finding:* `hasStatedPlanInTranscript` inspected `message.content` without documenting the JSONL schema or malformed line handling.
   - *Resolution:* Documented the expected `{ type, isMeta, message: { role, content } }` JSONL schema, malformed-line `try/catch` skipping, and human prompt boundary rules.

5. **[Major] Unexplained external/project references (`obra/superpowers`, `TG-14`, `ThumbGate Law 12`, `canonicalizeToolCall`, `withFileLedgerLock`)**
   - *Finding:* Project-specific terms and helper contracts were referenced without brief definitions.
   - *Resolution:* Added concise inline explanations for `obra/superpowers` v7.1.0 (MIT), `canonicalizeToolCall()` mappings, `withJsonStore`/`withFileLedgerLock` behavior, and ThumbGate's warn-first posture.

6. **[Nit] `planThenExecuteLedgerPath` signature & `anti-babysitting-gates.md` / review report references**
   - *Resolution:* Updated `planThenExecuteLedgerPath(options = {}, env = options.env || process.env)` signature and defined `docs/guides/anti-babysitting-gates.md` in Technical Plan §3.
