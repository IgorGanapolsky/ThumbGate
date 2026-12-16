# Wire Zero-Thumb Observed-Failure Learner into PreToolUse and Surface Self-Heal Counts

## Problem

ThumbGate's autonomous ("zero-thumb" — learning without requiring a manual thumbs-down) failure learner in `scripts/observed-failure-learner.js` already tracks repeated Bash failures across sessions:
- On `PostToolUse` / `PostToolUseFailure`, `bin/cli.js observe-tool-result` invokes `observed-failure-learner.noteForFailure()`, which calls `record()`, normalizes commands via `scripts/failure-signature.js` (ignoring generic/diagnostic commands such as `ls`, `grep`, `pytest`, or `tsc`), promotes a pattern from `watching` to `gate` after 3 failures across 2 distinct sessions, retires it back to `watching` after 3 consecutive successes (`healed`) or 5 clean reminders (`taught`) — entering `terminal` after 3 retirements — demotes it after 3 post-gate failures or 3 inline `# thumbgate:proceed` Bash-comment overrides, and expires idle patterns after 60 days.
- However, `scripts/hook-pre-tool-use.js` (the Claude Code `PreToolUse` hook) never called `observed-failure-learner.evaluate()`. As a result, agents only saw a reminder *after* a command failed again, never *before* running it, and neither `# thumbgate:proceed` nor opt-in same-session deny (`THUMBGATE_OBSERVED_FAILURE_BLOCK`) ever executed in `PreToolUse`.
- In addition, `summarize()` only returned live `byStatus` counts (`watching`, `gate`, `demoted`, `terminal`). Because `retire()` resets a healed or taught pattern back to `watching` and `sweep()` evicts patterns after 60 idle days, cumulative self-healing progress (`healed` and `taught` retirements) was invisible in `thumbgate improve` (implemented by `scripts/self-improve.js`).

## Goals & Non-Goals

### Goals
- Surface promoted observed-failure reminders **before** a repeated failing Bash command runs via `scripts/hook-pre-tool-use.js` (`hookSpecificOutput.additionalContext`), while preserving `lessons` and `autogate` reminders.
- Support `# thumbgate:proceed` inline Bash-comment overrides and opt-in same-session retry blocking (`THUMBGATE_OBSERVED_FAILURE_BLOCK=1|true|yes|on`) without letting denied retries self-defeat via `taught` retirement or double-count with `PostToolUseFailure`.
- Preserve all security and financial-control invariants (`runHardFloor()`, `finalizeFinancialAuthorization()`, `pendingAsk`, and non-terminating `failOpen(err)`).
- Persist lifetime `healed` and `taught` totals immune to 60-day TTL eviction and legacy migration loss, and surface them in `thumbgate improve`.

### Non-Goals
- Turning observed-failure gates into default hard blocks (default remains advice-only per ThumbGate Law 12: new auto-promoted guards ship warn/advice-only or opt-in first).
- Replacing `scripts/gates-engine.js` (`gate-check`), `runHardFloor()`, or `scripts/self-protection.js` security boundaries.
- Adding cross-process file locking to every JSON store in `~/.thumbgate/` or scoping `~/.thumbgate/observed-failures.json` per repository (documented under Risks & Accepted Trade-offs below).

## Proposed Design

### 1. Pure-Read / Deferred-Commit `evaluate()` and State-Machine Fixes (`scripts/observed-failure-learner.js`)

- **Contract of `evaluate(payload, options = {})`:**
  - **Input:** `payload` (`{ tool_name | toolName, tool_input | toolInput, session_id | sessionId }`) where `tool_input` accepts `command` or `cmd`, and `options` (`{ env = process.env, config, now, dryRun = false }`). Filters `BASH_TOOLS = new Set(['Bash', 'Shell', 'bash'])` and ignores empty, generic, or diagnostic signatures from `scripts/failure-signature.js`.
  - **Output:** `{ action: 'none' | 'remind' | 'repeat' | 'proceed', message: string, deny: boolean, commit: () => void }`. When `options.dryRun === true`, `evaluate()` performs zero disk writes until the caller invokes `commit()`. When `options.dryRun` is falsy (default), `evaluate()` invokes `commit()` before returning, preserving backwards compatibility with all existing callers and unit tests.
  - **TTL check on read:** `isExpired(p, now, cfg)` (`now - Number(p.lastSeenAt || 0) > cfg.ttlDays * DAY_MS`) runs before matching a `gate` in `evaluate()` and before counting patterns in `summarize()`, preventing expired (>60d) patterns from resurrecting as zombie gates.
  - **Session handling:** `sessionOf()` falls back to `'unknown'` when no session ID is present. When `sid === 'unknown'`, `repeat` is strictly `false` (and `'unknown'` is not added to `remindedSessions`), preventing cross-session false denies when a harness omits `session_id`.
  - **Opt-in blocking & `taught` safety:** `isBlockEnabled(env)` parses `THUMBGATE_OBSERVED_FAILURE_BLOCK` with trimmed case-insensitive truthy values (`1`, `true`, `yes`, `on`). `deny = repeat && blockOn` is computed **before** any counter mutation. When `deny === true`, `evaluate()` returns `{ action: 'repeat', message, deny: true, commit: noop }` — a denied call never ran, so it **never** increments `p.reminders` and **never** triggers `retire(p, 'taught')`.
  - **Eliminating PreToolUse / PostToolUseFailure double-counting:** When `commit()` records a non-denied PreToolUse reminder, it sets `live.pendingPreReminderSession = sid`. When `noteForFailure()` later runs in `PostToolUseFailure` for the same failing command and sees `live.pendingPreReminderSession === sid`, it clears `live.pendingPreReminderSession = null`, writes once, and returns `''` (no duplicate reminder, no double-increment of `reminders`, no false `SAME FAILURE AGAIN` on a session's first failure). Standalone `PostToolUseFailure` callers without a prior `evaluate()` continue working unchanged. `record()` also clears `pendingPreReminderSession = null` on success.
  - **Untrusted output sanitization:** `sanitizeErrorText(text)` strips ASCII control characters (`[\x00-\x1f\x7f]`) and angle brackets (`[<>]`), collapses whitespace, and slices to 160 chars. Applied in both `lastErrorLine()` and `reminderText()`, and labeled `Last error (untrusted output): "..."` so untrusted `stderr` cannot inject raw XML tags (such as `</system-reminder>`) into `additionalContext`.
  - **Write resilience:** `commit()` wraps `writeStore()` in `try/catch` so a read-only filesystem or `ENOSPC` degrades gracefully while still delivering the computed reminder.

### 2. Two-Phase Wiring in `scripts/hook-pre-tool-use.js`

- **Definitions of hook internals used here:**
  - `effectiveInput`: normalized tool input resolved by `resolveEffectiveInput()` in `hook-pre-tool-use.js`.
  - `failOpen(err)`: existing **non-terminating** helper (`hook-pre-tool-use.js:51`) that writes to `stderr` only when `THUMBGATE_HOOKS_DEBUG` is set and returns immediately without exiting, so subsequent mandatory checks always execute.
  - `block(reason)`: existing terminating helper (`hook-pre-tool-use.js:95`) that logs a line to `block-log` (parsing gate ID from `[GATE:<id>]`), writes `{ decision: 'block', reason, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }`, and calls `process.exit(0)`.
  - `maybeBlockOnRisk(lessons)`: learned-lesson high-risk blocker (`THUMBGATE_HOOKS_ENFORCE=1`).
  - `finalizeFinancialAuthorization(...)`: final economic-action authorization boundary that consumes a single-use purchase reservation once all prior checks allow the tool call.
  - `pendingAsk`: non-null string set when standalone `settingsOnlyFloor()` returns `decision: 'ask'`, deferring execution to a human prompt.
  - `autogate`: optional PR commit claim-gate reminder (`THUMBGATE_AUTOGATE_PR_COMMITS=1`).
- **Phase 1 (read-only evaluation before financial reservation):** Immediately after `maybeBlockOnRisk(lessons)` and strictly before `finalizeFinancialAuthorization(...)`, call `observed-failure-learner.evaluate({ tool_name: toolName, tool_input: effectiveInput, session_id: input.session_id || input.sessionId || input.conversation_id || input.conversationId || '' }, { dryRun: true })` inside `try { ... } catch (err) { failOpen(err); }`.
  - If `observedEval && observedEval.deny`, immediately invoke `return block(observedEval.message ? \`[GATE:observed-failure] \${observedEval.message}\` : '[GATE:observed-failure] Repeated failing command blocked.')`. Prefixing `[GATE:observed-failure] ` guarantees accurate `block-log` attribution (`gate: 'observed-failure'`), zero state mutation, and zero consumption of any financial reservation (matching `maybeBlockOnRisk`, `vulnerability-diode`, and `token-shunt`, which all return `block(...)` before `finalizeFinancialAuthorization()`).
- **Phase 2 (commit + context merge after authorization):** After `finalizeFinancialAuthorization(...)` succeeds (line 807) and only when `!pendingAsk` (so a user-declined ask never consumes reminders or `# thumbgate:proceed` overrides), invoke `observedEval.commit()` inside `try/catch { failOpen(err); }` and append `observedEval.message` (if non-empty) to `contextParts`.
- **Context composition & `context-budget` safety:** Collect budgeted `lessons` text (wrapping `require('./context-budget').budgetText(...)` in a local `try/catch { failOpen(err); }` so a budget-helper error cannot drop other reminders), `observedEval.message`, and `autogate` reminder into `contextParts`, returning `allowWithContext(contextParts.join('\n\n'))` when non-empty and `allow()` (`{}`) otherwise. `observedEval.message` is intentionally exempt from the lesson-injection `context-budget` cap because it only fires for an active promoted failure pattern matching the exact command about to run.
- **Fast-path interaction:** `scripts/read-only-fast-path.js` returns early at the top of `main()` for read-only calls before reaching `evaluate()`. Non-read-only non-Bash calls reach `evaluate()` and return `none` immediately via `BASH_TOOLS.has(...)`.

### 3. Lifetime Self-Heal Counters & `thumbgate improve` Output (`scripts/observed-failure-learner.js`, `scripts/self-improve.js`)

- **Lifetime totals & legacy migration:**
  - `readStore()` initializes `store.totals = { healed: Number(totals.healed) || 0, taught: Number(totals.taught) || 0 }`.
  - Inside `retire(p, reason, store)`, before overwriting `p.lastRetiredReason`, seed legacy entries:
    - `if (typeof p.healedCount !== 'number') p.healedCount = p.lastRetiredReason === 'healed' ? 1 : 0;`
    - `if (typeof p.taughtCount !== 'number') p.taughtCount = p.lastRetiredReason === 'taught' ? 1 : 0;`
  - Increment both `p.healedCount` / `p.taughtCount` and `store.totals.healed` / `store.totals.taught`.
  - In `summarize(options)`, filter out expired patterns via `isExpired()`, sum per-pattern counts using explicit `typeof === 'number'` checks, and return `healed = Math.max(store.totals.healed, patternHealed)` and `taught = Math.max(store.totals.taught, patternTaught)`. Lifetime totals thus survive 60-day `sweep()` eviction and never under-count legacy entries.
- **`scripts/self-improve.js` (`thumbgate improve`):**
  - Inside `runSelfImprovement(options)` (where `env = options.env || process.env`), compute `observedFailures = safe(() => require('./observed-failure-learner').summarize({ env }), null)` and attach it to `snapshot`.
  - In `formatReport(report)`, when `obs && (obs.patterns > 0 || obs.healed > 0 || obs.taught > 0)`, append:
    `  observed failures: ${obs.patterns} tracked (${by.gate || 0} gate, ${by.watching || 0} watching, ${by.demoted || 0} demoted, ${by.terminal || 0} terminal; lifetime: ${obs.healed || 0} healed, ${obs.taught || 0} taught)`
  - Leave `sessionReminder(snapshot)` unchanged so sessions with no lesson injections or gate changes stay silent.

## Alternatives

1. **Wire `evaluate()` inside `scripts/gates-engine.js` (`gate-check`) instead of `scripts/hook-pre-tool-use.js`:**
   - Rejected because standalone plugin-hook setups (`hook-pre-tool-use.js` without `gate-check`) would miss reminders, while paired setups (`--with-gate-check`) would risk double evaluation. Keeping `evaluate()` solely in `hook-pre-tool-use.js` ensures single evaluation per PreToolUse call.
2. **Hard-block all promoted observed failures by default:**
   - Rejected per Law 12: new auto-promoted guards ship advice-only or opt-in first (`THUMBGATE_OBSERVED_FAILURE_BLOCK=1`) so transient build/dev failures never deadlock an engineer.
3. **Keep `status: 'healed'` as a terminal state instead of resetting to `watching`:**
   - Rejected because resetting healed gates to `watching` lets regressing patterns re-promote (up to 3 retirements before `terminal`), and existing unit tests assert `status === 'watching'` and `failures === 0` after healing. Top-level `store.totals` plus per-pattern counters preserve all existing state transitions.

## Risks & Mitigations

1. **Indirect prompt injection via `p.lastError` in `additionalContext`:** Untrusted `stderr` from a failing command is echoed on future reminders. *Mitigation:* `redactSecrets()` + `sanitizeErrorText()` strip control characters and `<`/`>` tags, slice to 160 chars, and explicitly label the string `Last error (untrusted output): "..."`.
2. **Blocking-mode self-defeat via `taught` retirement:** Looping retries under `THUMBGATE_OBSERVED_FAILURE_BLOCK=1` previously incremented `p.reminders` and retired the gate on retry #5. *Mitigation:* `deny === true` short-circuits with `commit: noop`, never incrementing `reminders` or triggering `taught`.
3. **Premature mutation before `finalizeFinancialAuthorization` or declined `pendingAsk`:** Mutating disk state before downstream allow/ask decisions could create phantom repeats or consume `# thumbgate:proceed` overrides on commands that never ran. *Mitigation:* `dryRun: true` evaluation before financial authorization; `commit()` runs strictly after `finalizeFinancialAuthorization` succeeds and `!pendingAsk`.
4. **Zombie gates after 60-day TTL & lost lifetime counts on `sweep()`:** *Mitigation:* `isExpired()` checked in `evaluate()` and `summarize()`; lifetime counts stored in top-level `store.totals` immune to `sweep()`.
5. **Cross-session false denies when `session_id` is absent:** *Mitigation:* Fall back to `conversation_id` in `hook-pre-tool-use.js`, and never set `repeat = true` when `sid === 'unknown'`.

## Accepted Trade-offs

- **Global `~/.thumbgate/observed-failures.json` store (not repo-scoped):** Intentional per `observed-failure-learner.js` design so Claude Code, Cursor, Codex, and Gemini CLI share one learned failure store across harnesses. `lastError` is sanitized and framed as untrusted output to mitigate cross-repo prompt injection.
- **Lock-free atomic temp-file + `renameSync` persistence:** Consistent with all other local JSON stores in ThumbGate (`auto-promoted-gates.json`, `gate-stats.json`). Prevents torn JSON while avoiding cross-platform advisory-lock fragility; rare simultaneous parallel Bash calls could lose a single counter increment, which is acceptable for a non-security heuristic learner.
- **`read-only-fast-path` skips `evaluate()`:** Keeps read-only tool latency minimal. Read-only failing commands (e.g., `curl`) may still be observed on `PostToolUseFailure`, but `hook-pre-tool-use.js` prioritizes fast-path latency on read-only calls.
- **`# thumbgate:proceed` inline comment override:** Retained as an explicit agent/operator escape hatch because observed-failure gates are a productivity/learning loop (advice-only by default, opt-in ergonomic deny), not a hard security floor (hard security boundaries live in `runHardFloor()` and `self-protection.js`).
- **`runSelfImprovement({ feedbackDir })` reads observed-failure store via `env`:** Matches `THUMBGATE_OBSERVED_FAILURES_FILE` / `HOME` isolation used by `observed-failure-learner.js`; callers isolating tests override `env` (or `HOME`), which `tests/self-improve.test.js` already sets.

## Detailed Implementation Plan

1. **`scripts/observed-failure-learner.js`:**
   - Update `readStore()` to normalize `store.totals = { healed, taught }`.
   - Update `commandOf()` to accept `command` or `cmd`; add `sanitizeErrorText()`, `isExpired()`, and `isBlockEnabled()`.
   - Update `retire(p, reason, store)` to seed legacy `healedCount`/`taughtCount` from `lastRetiredReason` before overwriting, increment per-pattern and `store.totals` counters, and clear `pendingPreReminderSession`.
   - Update `evaluate(payload, options)` to check `isExpired()`, guard `sid !== 'unknown'`, short-circuit `deny === true` without mutating counters or retiring `taught`, support `options.dryRun` returning `{ action, message, deny, commit }`, and wrap persistence in `try/catch`.
   - Update `noteForFailure()` to deduplicate against `live.pendingPreReminderSession === sid`, and update `summarize()` to skip expired patterns and return `{ patterns, byStatus, healed, taught }`.
2. **`scripts/hook-pre-tool-use.js`:**
   - Update header comment to document observed-failure evaluation.
   - Run `evaluate(..., { dryRun: true })` after `maybeBlockOnRisk(lessons)` and before `finalizeFinancialAuthorization()`; on `obs.deny`, return `block('[GATE:observed-failure] ...')`.
   - After `finalizeFinancialAuthorization()` passes and `!pendingAsk`, call `observedEval.commit()` and append `observedEval.message` to `contextParts` alongside budgeted `lessons` (wrapped in local `try/catch`) and `autogate`.
3. **`scripts/self-improve.js`:**
   - Attach `observedFailures` from `observed-failure-learner.summarize({ env })` to `snapshot` in `runSelfImprovement()`.
   - Render `observed failures:` line (including `terminal` and `lifetime: H healed, U taught`) in `formatReport()` when `patterns > 0 || healed > 0 || taught > 0`.
4. **Tests & Changeset:**
   - Expand `tests/observed-failure-learner.test.js` covering: `hook-pre-tool-use.js` reminder, same-session retry warn vs `[GATE:observed-failure]` opt-in deny, 6+ denied retries never retiring as `taught`, `# thumbgate:proceed`, Pre+Post deduplication, `lastError` sanitization, legacy counter migration, TTL expiry + lifetime persistence, and `'unknown'` session safety.
   - Update `tests/self-improve.test.js` to assert the updated `formatReport()` summary line.
   - Include `.changeset/wire-observed-failure-self-heal-pretool.md`.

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
