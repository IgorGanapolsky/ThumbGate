# Wire Zero-Thumb Observed-Failure Learner into PreToolUse and Surface Self-Heal Counts

## Problem

ThumbGate already implements a zero-thumb autonomous failure learner in `scripts/observed-failure-learner.js`:
- `record()` and `noteForFailure()` (called via `bin/cli.js observe-tool-result` on `PostToolUse` / `PostToolUseFailure`) normalize Bash commands with `scripts/failure-signature.js`, promote patterns after 3 failures across 2 distinct sessions, self-heal patterns after 3 consecutive successes (`healed`), retire them after 5 clean reminders (`taught`), demote them after 3 recurrences or 3 `# thumbgate:proceed` overrides, and expire idle entries after 60 days.
- However, `scripts/observed-failure-learner.js` explicitly documents a wiring gap: **`evaluate()`, `# thumbgate:proceed`, and opt-in same-session deny are built and tested, but never called from `scripts/hook-pre-tool-use.js`**. As a result, agents only receive a post-mortem reminder *after* a repeated failing command fails again — never *before* running it.
- In addition, `summarize()` only reports current `byStatus` counts (`watching`, `gate`, `demoted`, `terminal`). Because `retire()` resets a healed or taught pattern's `status` back to `watching`, cumulative self-healing progress (`healed` and `taught` retirements) is invisible in `thumbgate improve`.

## Proposed Design

1. **Wire `observed-failure-learner.evaluate()` into `scripts/hook-pre-tool-use.js`:**
   - Execute `require('./observed-failure-learner').evaluate({ tool_name: toolName, tool_input: effectiveInput, session_id: input.session_id || input.sessionId || '' })` inside a `try { ... } catch (err) { failOpen(err); }` block in `main()`.
   - **Ordering invariant:** Place this evaluation immediately after `maybeBlockOnRisk(lessons)` and **strictly before** `finalizeFinancialAuthorization(...)`. If `obs.deny === true` (which requires both a same-session retry and `THUMBGATE_OBSERVED_FAILURE_BLOCK=1`), return `block(obs.message || '[GATE:observed-failure] Repeated failing command blocked.')` without consuming any financial reservation.
   - **Context composition:** Instead of returning early on the first non-empty reminder, collect `lessons` budgeted reminder text, `observedFailureNote`, and `autogate` claim-gate text into `contextParts` and call `allowWithContext(contextParts.join('\n\n'))` when non-empty. When no context applies, continue returning `allow()` (`{}`).
   - **Read-only / non-Bash fast path:** Non-Bash tools and read-only fast-path calls bypass `evaluate()` cleanly (`evaluate()` itself checks `BASH_TOOLS` and ignores generic/diagnostic signatures).

2. **Track cumulative self-healing counts in `scripts/observed-failure-learner.js`:**
   - Inside `retire(p, reason)`, increment `p.healedCount` when `reason === 'healed'` and `p.taughtCount` when `reason === 'taught'`.
   - In `summarize(options)`, return `{ patterns, byStatus, healed, taught }`, summing `p.healedCount` / `p.taughtCount` (with backward-compatible fallback to `p.lastRetiredReason === 'healed' ? 1 : 0` / `'taught' ? 1 : 0` for patterns stored before this change).
   - Update the module header comment to state that `evaluate()`, `# thumbgate:proceed`, and opt-in deny are wired in `scripts/hook-pre-tool-use.js`.

3. **Surface observed-failure self-healing in `scripts/self-improve.js`:**
   - In `runSelfImprovement(options)`, compute `observedFailures = safe(() => require('./observed-failure-learner').summarize({ env }), null)` and attach it to `snapshot`.
   - In `formatReport(report)`, when `snapshot.observedFailures && snapshot.observedFailures.patterns > 0`, append a single summary line reporting tracked patterns, active gates, watching count, healed count, taught count, and demoted count.
   - Leave `sessionReminder(snapshot)` unchanged so empty sessions stay silent.

## Alternatives

1. **Wire `evaluate()` inside `scripts/gates-engine.js` (`gate-check`) instead of `scripts/hook-pre-tool-use.js`:**
   - Rejected because standalone plugin-hook installations (`hook-pre-tool-use.js` running without `gate-check` or with `--with-gate-check`) would miss reminders or double-increment `p.reminders` / `p.overrides` if both hooks invoked `evaluate()` on the same tool call. Keeping `evaluate()` in `hook-pre-tool-use.js` guarantees single evaluation per PreToolUse call and matches the module's own design note.
2. **Hard-block all promoted observed failures by default:**
   - Rejected because Law 12 requires new learned/auto-promoted guards to ship advice-only or opt-in first so transient build/command errors never deadlock a developer. Preserving `THUMBGATE_OBSERVED_FAILURE_BLOCK=1` as opt-in deny on same-session retry protects ergonomics while giving strict operators hard enforcement.
3. **Keep `status: 'healed'` as a terminal state instead of resetting to `watching`:**
   - Rejected because `observed-failure-learner.js` intentionally resets healed gates to `watching` so a pattern that regresses later can be re-promoted (up to 3 retirements before `terminal`), and existing unit tests assert `status === 'watching'` and `failures === 0` after healing. Adding additive `healedCount` / `taughtCount` counters preserves all existing state transitions.

## Detailed Implementation Plan

1. **`scripts/observed-failure-learner.js`:**
   - Update header `WIRING:` comment to document `scripts/hook-pre-tool-use.js`.
   - Increment `p.healedCount` / `p.taughtCount` inside `retire(p, reason)`.
   - Compute and return `healed` and `taught` totals inside `summarize(options)`.
2. **`scripts/hook-pre-tool-use.js`:**
   - Call `require('./observed-failure-learner').evaluate(...)` after `maybeBlockOnRisk(lessons)` and before `finalizeFinancialAuthorization(...)` inside `try/catch` with `failOpen(err)`.
   - On `obs && obs.deny`, call `block(...)` and exit 0.
   - Store non-empty `obs.message` in `observedFailureNote` and merge with `lessons` and `autogate` via `contextParts` before `allowWithContext(...)`.
3. **`scripts/self-improve.js`:**
   - Attach `observedFailures` from `observed-failure-learner.summarize({ env })` to `snapshot` inside `runSelfImprovement()`.
   - Render the `observed failures:` line inside `formatReport()` only when `patterns > 0`.
4. **Tests & Changeset:**
   - Add `summarize` healed/taught tests and end-to-end `hook-pre-tool-use.js` subprocess tests (first reminder, same-session retry warn vs `THUMBGATE_OBSERVED_FAILURE_BLOCK=1` deny, `# thumbgate:proceed` allow) to `tests/observed-failure-learner.test.js`.
   - Add a `formatReport` observed-failure summary test to `tests/self-improve.test.js`.
   - Add patch changeset `.changeset/wire-observed-failure-self-heal-pretool.md`.
5. **Verification:**
   - Run `tests/observed-failure-learner.test.js`, `tests/self-improve.test.js`, `tests/hook-settings-only-floor.test.js`, `tests/hook-self-protection.test.js`, `tests/hook-no-budget-lockout.test.js`, `tests/plugin-hooks-enforce-gates.test.js`, `tests/financial-control-plane.test.js`, `tests/solver-no-auto-apply.test.js`, `tests/enforcement-teeth.test.js`, `tests/public-bundle-ratchet.test.js`, and `tests/pack-runtime-integrity.test.js`.

## Files

- `scripts/hook-pre-tool-use.js`
- `scripts/observed-failure-learner.js`
- `scripts/self-improve.js`
- `tests/observed-failure-learner.test.js`
- `tests/self-improve.test.js`
- `.changeset/wire-observed-failure-self-heal-pretool.md`
- `docs/designs/2026-12-16-wire-observed-failure-pretool.md`
- `docs/designs/reviews/2026-12-16-wire-observed-failure-pretool/concepts_brief.md`
- `docs/designs/reviews/2026-12-16-wire-observed-failure-pretool/comprehension.md`
- `docs/designs/reviews/2026-12-16-wire-observed-failure-pretool/adversarial.md`
- `docs/designs/reviews/2026-12-16-wire-observed-failure-pretool/readiness.md`
