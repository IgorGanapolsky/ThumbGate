# Wire Zero-Thumb Observed-Failure Learner into PreToolUse and Surface Self-Heal Counts

## Problem

ThumbGate's autonomous ("zero-thumb" — learning without requiring a manual thumbs-down) failure learner in `scripts/observed-failure-learner.js` tracks repeated Bash failures across sessions:
- On `PostToolUse` / `PostToolUseFailure`, `bin/cli.js observe-tool-result` invokes `observed-failure-learner.noteForFailure()`, which calls `record()`, normalizes commands via `scripts/failure-signature.js` (ignoring generic/diagnostic commands such as `ls`, `grep`, `pytest`, or `tsc`), promotes a pattern from `watching` to `gate` after 3 failures across 2 distinct sessions, retires it back to `watching` as `healed` (after 3 consecutive successes) or `taught` (after 5 prior reminded executions completed with zero `recurredAfterGate` failures) — entering `terminal` after 3 retirements — demotes it after 3 post-gate failures or 3 inline `# thumbgate:proceed` Bash-comment overrides, and expires idle patterns after 60 days.
- However, `scripts/hook-pre-tool-use.js` (the Claude Code `PreToolUse` hook) never called `observed-failure-learner.evaluate()`. As a result, agents only saw a reminder *after* a command failed again, never *before* running it, and neither `# thumbgate:proceed` nor opt-in same-session deny (`THUMBGATE_OBSERVED_FAILURE_BLOCK`) ever executed in `PreToolUse`.
- In addition, `summarize()` only returned live `byStatus` counts (`watching`, `gate`, `demoted`, `terminal`). Because `retire()` resets a healed or taught pattern back to `watching` and `sweep()` evicts patterns after 60 idle days, cumulative self-healing progress (`healed` and `taught` retirements) was invisible in `thumbgate improve` (implemented by `scripts/self-improve.js`).

## Goals & Non-Goals

### Goals
- Surface promoted observed-failure reminders **before** a repeated failing Bash command runs via `scripts/hook-pre-tool-use.js` (`hookSpecificOutput.additionalContext`), while preserving `lessons` and `autogate` reminders.
- Support `# thumbgate:proceed` inline Bash-comment overrides and opt-in same-session retry blocking (`THUMBGATE_OBSERVED_FAILURE_BLOCK=1|true|yes|on`) without letting denied retries self-defeat via `taught` retirement, without blocking a working command after an in-session success, and without double-counting with `PostToolUseFailure`.
- Preserve all security and financial-control invariants (`runHardFloor()`, `finalizeFinancialAuthorization()`, `pendingAsk`, and non-terminating `failOpen(err)`).
- Persist monotonic lifetime `healed` and `taught` totals immune to 60-day TTL eviction, LRU eviction, and legacy migration loss, and surface them in `thumbgate improve`.

### Non-Goals
- Turning observed-failure gates into default hard blocks (default remains advice-only per ThumbGate Law 12: new auto-promoted guards ship warn/advice-only or opt-in first).
- Replacing `scripts/gates-engine.js` (`gate-check`, ThumbGate's separate PreToolUse declarative policy engine), `runHardFloor()`, or `scripts/self-protection.js` security boundaries.
- Adding cross-process OS file locking to every JSON store in `~/.thumbgate/` or scoping `~/.thumbgate/observed-failures.json` per repository (documented under Risks & Accepted Trade-offs).

## Proposed Design

### 1. Pure-Read / Deferred-Commit `evaluate()` and State-Machine Fixes (`scripts/observed-failure-learner.js`)

- **Contract of `evaluate(payload, options = {})`:**
  - **Input:** `payload` (`{ tool_name | toolName, tool_input | toolInput, session_id | sessionId | conversation_id | conversationId }`) where `tool_input` accepts `command` or `cmd`, and `options` (`{ env = process.env, config, now, dryRun = false }`). Filters `BASH_TOOLS = new Set(['Bash', 'Shell', 'bash'])` and ignores empty, generic, or diagnostic signatures from `scripts/failure-signature.js`.
  - **Output:** `{ action: 'none' | 'remind' | 'repeat' | 'proceed', message: string, deny: boolean, commit: () => void }`.
  - **Idempotent `dryRun` / `commit()`:** When `options.dryRun === true`, `evaluate()` performs zero disk writes until the caller invokes `commit()`. `commit()` is guarded by an internal `committed` once-flag and re-reads the store from disk using exact key lookup `cur.patterns[p.key]` (never fuzzy `similarKeys()` on write) before mutating. When `options.dryRun` is falsy (default), `evaluate()` invokes `commit()` once internally and returns a `noop` `commit` function so accidental double-invocation is impossible.
  - **Evaluation precedence:**
    1. **TTL check on read:** `isExpired(p, now, cfg)` (`now - Number(p.lastSeenAt || 0) > cfg.ttlDays * DAY_MS`) runs before matching a `gate` in `evaluate()` and before counting patterns in `summarize()`, preventing expired (>60d) patterns from resurrecting as zombie gates.
    2. **Post-execution `taught` retirement:** If `p.reminders >= cfg.taughtReminders && p.recurredAfterGate === 0`, all `cfg.taughtReminders` (5) prior reminded executions have already finished with zero post-gate failures. `evaluate()` returns `action: 'none'` and retires `p` via `retire(live, 'taught', cur)` inside `commitTaught()`. Crucially, `taught` is **never** triggered during `PreToolUse` of attempt #5 before attempt #5 executes; if attempt #5 fails, `record()` still sees `status === 'gate'`, increments `recurredAfterGate`, and prevents false `taught` retirement.
    3. **`# thumbgate:proceed` override:** Checked before `repeat && blockOn` so an explicit inline `# thumbgate:proceed` Bash comment always overrides opt-in blocking, returns `{ action: 'proceed', message: '', deny: false, commit }`, and (on commit) increments `live.overrides`, clears `live.pendingPreReminderSession = null`, and demotes to `'demoted'` at `cfg.demoteOverrides` (3).
    4. **Repeat detection & opt-in deny:** `sessionOf(payload)` resolves `payload.session_id || payload.sessionId || payload.conversation_id || payload.conversationId || 'unknown'` identically across `PreToolUse` (`evaluate`) and `PostToolUse`/`PostToolUseFailure` (`record` / `noteForFailure`). When `sid === 'unknown'`, `repeat` is strictly `false` (and `'unknown'` is neither added to `remindedSessions` nor written to `pendingPreReminderSession`). `isBlockEnabled(env)` checks `THUMBGATE_OBSERVED_FAILURE_BLOCK` with trimmed case-insensitive truthy values (`1`, `true`, `yes`, `on`). `deny = repeat && blockOn` is computed before mutating counters: when `deny === true`, `evaluate()` returns `{ action: 'repeat', message, deny: true, commit: noop }` — a denied call never ran, so it **never** increments `reminders` and **never** triggers `taught` retirement.
    5. **Non-denied reminder commit:** For both `'remind'` and non-denied `'repeat'`, `commit()` updates `live.lastSeenAt = now`, appends `sid` to `live.remindedSessions` (if `sid !== 'unknown'` and not already present), increments `live.reminders += 1`, and sets `live.pendingPreReminderSession = sid !== 'unknown' ? sid : null`.
  - **Success clears same-session repeat state (`record()`):** In `record()`'s success branch (`!outcome`), clear `existing.pendingPreReminderSession = null` AND remove `sid` from `existing.remindedSessions` (`filter((s) => s !== sid)`). This ensures that once a command is fixed and succeeds, subsequent runs in the same session are not treated as `SAME FAILURE AGAIN` or blocked under `THUMBGATE_OBSERVED_FAILURE_BLOCK=1`, allowing `successStreak` to reach `healSuccesses` (3) in-session. On interrupted calls (`outcome === null`), clear any stale `pendingPreReminderSession = null` without counting a failure or success. On post-gate failure demotion (`recurredAfterGate >= 3`), also clear `p.pendingPreReminderSession = null`.
  - **PreToolUse / PostToolUseFailure deduplication (`noteForFailure()`):** `noteForFailure()` still executes `record()` first (so `failures`, `recurredAfterGate`, `lastError`, and demotion remain accurate), then inspects `live.pendingPreReminderSession`. If `live.pendingPreReminderSession && live.pendingPreReminderSession === sid`, `PreToolUse` already delivered the reminder for this attempt, so `noteForFailure()` clears `live.pendingPreReminderSession = null`, writes the store, and returns `''` without incrementing `live.reminders` a second time or emitting a false `SAME FAILURE AGAIN`. Standalone `PostToolUseFailure` callers without a prior `evaluate()` behave unchanged.
  - **Untrusted text sanitization:** `sanitizeErrorText(text)` strips ASCII control characters (`[\x00-\x1f\x7f]`) and angle brackets (`[<>]`), collapses whitespace, and slices to 160 chars. `lastErrorLine()` already applies `redactSecrets()` and now passes through `sanitizeErrorText()`; `reminderText()` applies `sanitizeErrorText(p.key).slice(0, 100)` and `sanitizeErrorText(redactSecrets(p.lastError))` (protecting legacy stored entries too) and labels the snippet `Last error (untrusted output): "..."`.
  - **Write resilience:** `commit()` wraps `writeStore()` in `try/catch` so a read-only filesystem or `ENOSPC` degrades gracefully while still delivering the computed reminder.

### 2. Two-Phase Wiring in `scripts/hook-pre-tool-use.js`

- **Hook internals referenced:**
  - `effectiveInput`: normalized tool input resolved by `resolveEffectiveInput()`.
  - `failOpen(err)`: existing **non-terminating** helper (`hook-pre-tool-use.js`) that logs to `stderr` only when `THUMBGATE_HOOKS_DEBUG` is set and returns immediately without exiting, so subsequent mandatory checks always execute.
  - `block(reason)`: existing terminating helper that logs to `block-log` (extracting gate ID from `[GATE:<id>]`), emits `{ decision: 'block', reason, hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } }`, and exits `0`.
  - `settingsOnlyFloor()`: standalone declarative block/ask evaluator invoked when `hook-pre-tool-use.js` is not paired with `gate-check` (`--with-gate-check`), setting `pendingAsk` when human approval is required.
  - `maybeBlockOnRisk(lessons)`, `token-shunt`, and `vulnerability-diode`: existing pre-financial blocking checks in `main()`.
  - `finalizeFinancialAuthorization(...)`: final economic-action authorization boundary that consumes a single-use purchase reservation once prior checks allow the tool call.
  - `autogate`: optional PR commit claim-gate reminder (`THUMBGATE_AUTOGATE_PR_COMMITS=1`).
- **Phase 1 (read-only evaluation before financial reservation):** Immediately after `maybeBlockOnRisk(lessons)` and strictly before `finalizeFinancialAuthorization(...)`, invoke `observed-failure-learner.evaluate({ tool_name: toolName, tool_input: effectiveInput, session_id: input.session_id || input.sessionId || input.conversation_id || input.conversationId || '' }, { dryRun: true })` inside `try { ... } catch (err) { failOpen(err); }`.
  - If `observedEval && observedEval.deny`, immediately call `return block(observedEval.message ? \`[GATE:observed-failure] \${observedEval.message}\` : '[GATE:observed-failure] Repeated failing command blocked.')`. Prefixing `[GATE:observed-failure] ` guarantees accurate `block-log` attribution (`gate: 'observed-failure'`), zero state mutation, and zero consumption of any financial reservation.
- **Phase 2 (commit + context merge after authorization):** After `finalizeFinancialAuthorization(...)` succeeds and only when `!pendingAsk` (if `pendingAsk` is truthy, `hook-pre-tool-use.js` returns an `ask` prompt rather than `allowWithContext`, and skipping both `commit()` and `observedEval.message` ensures neither user-declined nor ask-gated calls consume reminders or `# thumbgate:proceed` overrides), invoke `observedEval.commit()` inside `try/catch { failOpen(err); }` and append `observedEval.message` (if non-empty) to `contextParts`.
- **Context composition & `context-budget` safety:** Collect budgeted `lessons` text (wrapping `require('./context-budget').budgetText(...)` in a local `try/catch { failOpen(err); }` so a budget-helper fault cannot drop other reminders), `observedEval.message`, and `autogate` reminder into `contextParts`, returning `allowWithContext(contextParts.join('\n\n'))` when non-empty and `allow()` (`{}`) otherwise. `observedEval.message` is intentionally exempt from the lesson-injection `context-budget` cap because it only fires for an active promoted failure pattern matching the exact command about to run.
- **Fast-path interaction:** `scripts/read-only-fast-path.js` returns early at the top of `main()` for read-only calls before reaching `evaluate()`. Non-read-only non-Bash calls reach `evaluate()` and return `none` immediately via `BASH_TOOLS.has(...)`.

### 3. Monotonic Lifetime Self-Heal Counters & `thumbgate improve` Output (`scripts/observed-failure-learner.js`, `scripts/self-improve.js`)

- **Monotonic legacy seeding & persistence:**
  - Inside `readStore(file)`, if the persisted JSON lacks a `totals` object, seed `totals.healed` and `totals.taught` once by summing across **all** `Object.values(data.patterns)` **before** any `isExpired()` or `sweep()` filtering (using `typeof p.healedCount === 'number' ? p.healedCount : (p.lastRetiredReason === 'healed' ? 1 : 0)` and the matching `'taught'` expression). If `data.totals` exists, read `Number(data.totals.healed) || 0` and `Number(data.totals.taught) || 0`.
  - Inside `retire(p, reason, store)`, before overwriting `p.lastRetiredReason`, seed legacy per-pattern counters (`if (typeof p.healedCount !== 'number') p.healedCount = p.lastRetiredReason === 'healed' ? 1 : 0`, same for `taughtCount`), then increment both the per-pattern counter and `store.totals[reason]` by `+1`, and clear `p.pendingPreReminderSession = null`.
  - Inside `summarize(options)`, skip expired patterns (`isExpired(p, now, cfg)`), sum active pattern counts using the same explicit `typeof === 'number'` fallback expression, and return `healed = Math.max(store.totals.healed, patternHealed)` and `taught = Math.max(store.totals.taught, patternTaught)`. Lifetime totals remain strictly monotonic across 60-day TTL and 300-pattern LRU evictions and across legacy upgrades.
- **`scripts/self-improve.js` (`thumbgate improve`):**
  - Inside `runSelfImprovement(options)` (where `env = options.env || process.env`, using existing best-effort `safe(fn, fallback)` wrapper), compute `observedFailures = safe(() => require('./observed-failure-learner').summarize({ env, ...(options.nowMs ? { now: options.nowMs } : {}) }), null)` and attach it to the daily improvement `snapshot`.
  - In `formatReport(report)`, when `obs && (obs.patterns > 0 || obs.healed > 0 || obs.taught > 0)`, append:
    `  observed failures: ${obs.patterns} tracked (${by.gate || 0} gate, ${by.watching || 0} watching, ${by.demoted || 0} demoted, ${by.terminal || 0} terminal; lifetime: ${obs.healed || 0} healed, ${obs.taught || 0} taught)`
  - Leave `sessionReminder(snapshot)` (the one-line session-start digest) unchanged so sessions without lesson injections or gate proposals remain silent.

## Alternatives

1. **Wire `evaluate()` inside `scripts/gates-engine.js` (`gate-check`) instead of `scripts/hook-pre-tool-use.js`:**
   - In Claude Code, installations can run `hook-pre-tool-use.js` alone (standalone settings) or as a separate PreToolUse hook alongside `thumbgate gate-check` (paired plugin setup, signaled via `--with-gate-check`). Putting `evaluate()` in `gates-engine.js` would skip standalone `hook-pre-tool-use.js` installs and risk double evaluation if also called from the plugin hook. Keeping `evaluate()` solely in `hook-pre-tool-use.js` guarantees single evaluation per PreToolUse call across both setups.
2. **Hard-block all promoted observed failures by default:**
   - Rejected per Law 12: new auto-promoted guards ship advice-only or opt-in first (`THUMBGATE_OBSERVED_FAILURE_BLOCK=1`) so transient build/dev failures never deadlock an engineer.
3. **Keep `status: 'healed'` as a terminal state instead of resetting to `watching`:**
   - Rejected because resetting healed gates to `watching` lets regressing patterns re-promote (up to 3 retirements before `terminal`), and existing unit tests assert `status === 'watching'` and `failures === 0` after healing. Top-level `store.totals` plus per-pattern counters preserve all existing state transitions.

## Risks, Performance Limits & Mitigations

1. **Indirect prompt injection via `p.lastError` or `p.key` in `additionalContext`:** Untrusted `stderr` or command tokens are echoed on future reminders. *Mitigation:* `redactSecrets()` + `sanitizeErrorText()` strip control characters and `<`/`>` tags on both `p.key` and `p.lastError` and label output `Last error (untrusted output): "..."`.
2. **Blocking-mode self-defeat & premature `taught` retirement:** Looping retries under `THUMBGATE_OBSERVED_FAILURE_BLOCK=1` or failing on attempt #5 could falsely retire a gate as `taught`. *Mitigation:* `deny === true` never mutates counters (`commit: noop`), and `taught` retirement occurs only on a subsequent call after all 5 prior reminded executions completed with `recurredAfterGate === 0`.
3. **In-session lockout after fixing a command:** Previously `record()` left `sid` in `remindedSessions` on success, blocking working commands on attempt #2. *Mitigation:* `record()` removes `sid` from `remindedSessions` on success so fixed commands run freely and can reach `healSuccesses` (3) in-session.
4. **Premature mutation before `finalizeFinancialAuthorization` or `pendingAsk`:** *Mitigation:* `dryRun: true` evaluation before financial authorization; idempotent `commit()` executes strictly after authorization succeeds and `!pendingAsk`.
5. **Performance & scalability limits on PreToolUse hot path:** Store size is capped at `maxPatterns = 300` (~60–120 KB JSON). On non-read-only Bash calls, Phase 1 performs one synchronous `readStore()` (~1–3 ms local SSD) and an `O(N)` `similarKeys()` scan on exact misses (`N <= 300`, <1 ms). Only active promoted `gate` hits incur Phase 2 `commit()` (one re-read + atomic temp-file write + `renameSync`, ~2–5 ms, well under a 25 ms p95 hot-path ceiling). Non-Bash calls and read-only fast-path calls do zero file I/O.
6. **Zombie gates & legacy total loss on TTL eviction:** *Mitigation:* `isExpired()` checked on read in `evaluate()` and `summarize()`; `readStore()` seeds `store.totals` from all legacy patterns prior to any `sweep()` eviction.

## Accepted Trade-offs

- **Global `~/.thumbgate/observed-failures.json` store (not repo-scoped):** Intentional so Claude Code, Cursor, Codex, and Gemini CLI share one learned failure store across harnesses; `lastError` and `key` are sanitized and framed as untrusted output.
- **Lock-free atomic temp-file + `renameSync` persistence & scalar pending marker:** Consistent with other local JSON stores in ThumbGate (`auto-promoted-gates.json`, `gate-stats.json`). Prevents torn JSON while avoiding cross-platform advisory-lock fragility; rare simultaneous parallel Bash calls may drop one counter increment or overwrite `pendingPreReminderSession`, acceptable for a non-security learner.
- **`sid === 'unknown'` skips `pendingPreReminderSession` deduplication:** Because `'unknown'` is never stored in `pendingPreReminderSession` (to prevent cross-session collisions on sessionless harnesses), a harness omitting both `session_id` and `conversation_id` may receive both a PreToolUse reminder and a PostToolUseFailure reminder on failure; accepted in favor of zero cross-session interference.
- **External peer-hook (`gate-check`) or native host Bash permission-prompt rejections after Phase 2 `commit()`:** Claude Code executes independent `PreToolUse` hooks and native permission dialogs outside `hook-pre-tool-use.js`'s visibility. If a peer hook or user rejects the command after `hook-pre-tool-use.js` returns `allowWithContext`, `PostToolUse` does not fire; accepted as an inherent constraint of independent PreToolUse hooks (mitigated by `# thumbgate:proceed` and default advice-only posture).
- **Legacy multi-retirement seeding lower bound:** For pre-existing patterns with `retired >= 2` and no historical `healedCount`/`taughtCount`, seeding from `lastRetiredReason` recovers a guaranteed lower bound of `1` for the most recent retirement reason.
- **`retire()` resets `p.overrides = 0` and `noteForFailure()` respects `# thumbgate:proceed`:** Re-promoted gates start a clean override cycle (`p.overrides = 0`), and explicitly overridden failing calls still record failures via `record()` without double-counting `reminders` or emitting a post-failure reminder.
- **`read-only-fast-path` skips `evaluate()`:** Preserves minimal latency on read-only tool calls even though `PostToolUseFailure` may still observe failing read-only commands.
- **`# thumbgate:proceed` intentionally omitted from the deny message:** Kept as an operator-documented inline override without advertising the bypass directly to the model inside the block reason, preventing reflexive agent self-bypass while remaining available to humans/operators. Observed-failure blocking is an opt-in productivity guard, not a hard security floor (`runHardFloor()` and `self-protection.js` remain un-overridable).
- **`pendingAsk` skips observed-failure commit & context:** When a standalone `settingsOnlyFloor()` ask prompt fires, deferring both `commit()` and `observedEval.message` avoids mutating counters if the human rejects the prompt (at the minor cost of not emitting an observed-failure reminder or counting `# thumbgate:proceed` on that ask-prompted call).
- **`summarize()` reads stored patterns even when `THUMBGATE_OBSERVED_FAILURES=off`:** Intentional so `thumbgate improve` accurately reports historical tracked patterns and lifetime healed/taught counts even if live recording is temporarily toggled off.

## Detailed Implementation Plan

1. **`scripts/observed-failure-learner.js`:**
   - Update `readStore()` to normalize and legacy-seed `store.totals = { healed, taught }` from all patterns before sweep.
   - Update `commandOf()` (`command` or `cmd`), `sessionOf()` (include `conversation_id`/`conversationId`), and add `sanitizeErrorText()`, `isExpired()`, `isBlockEnabled()`.
   - Update `retire(p, reason, store)` to seed legacy `healedCount`/`taughtCount`, increment pattern and `store.totals`, and clear `pendingPreReminderSession`.
   - Update `record()` to clear `pendingPreReminderSession` on interrupted calls, success, and demotion, and remove `sid` from `remindedSessions` on success.
   - Update `reminderText()` to sanitize `p.key` and `redactSecrets(p.lastError)` and mark output untrusted.
   - Update `evaluate(payload, options)` with `isExpired()`, post-execution `taught` retirement, `# thumbgate:proceed` precedence, `sid !== 'unknown'` guard, `deny === true` no-mutation short-circuit, and idempotent `dryRun`/`commit()` using exact `cur.patterns[p.key]` lookup.
   - Update `noteForFailure()` to deduplicate via `pendingPreReminderSession === sid`, and `summarize()` to skip expired patterns and return monotonic `{ patterns, byStatus, healed, taught }`.
2. **`scripts/hook-pre-tool-use.js`:**
   - Update header comment to document observed-failure evaluation.
   - Phase 1: run `evaluate(..., { dryRun: true })` after `maybeBlockOnRisk(lessons)` and before `finalizeFinancialAuthorization()`; on `observedEval.deny`, return `block('[GATE:observed-failure] ...')`.
   - Phase 2: after `finalizeFinancialAuthorization()` passes and `!pendingAsk`, call `observedEval.commit()` and append `observedEval.message` to `contextParts` alongside budgeted `lessons` (wrapped in local `try/catch`) and `autogate`.
3. **`scripts/self-improve.js`:**
   - Pass `{ env, ...(options.nowMs ? { now: options.nowMs } : {}) }` to `observed-failure-learner.summarize(...)` inside `runSelfImprovement()` and attach to `snapshot`.
   - Render `observed failures:` line (including `terminal` and `lifetime: H healed, U taught`) in `formatReport()` when `patterns > 0 || healed > 0 || taught > 0`.
4. **Tests & Changeset:**
   - Expand `tests/observed-failure-learner.test.js` covering: `hook-pre-tool-use.js` reminder, same-session retry warn vs `[GATE:observed-failure]` opt-in deny, 6+ denied retries never retiring as `taught`, `# thumbgate:proceed`, in-session success clearing repeat state, 5th failing attempt never retiring as `taught`, `conversation_id` Pre+Post deduplication, `lastError` sanitization, legacy counter migration + monotonic totals across TTL expiry, and `'unknown'` session safety.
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

<!-- design-review
verdict: GO
doc_sha256: 0acf38ff97e801eae6f7e353b450321c3b1db0aa12f047b737c786889868e3d6
author_run: c154f71b-93cc-4ea8-8f98-770eb2e428f8
stamped_at: 2026-12-16T23:10:06Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-16-wire-observed-failure-pretool/comprehension.md
report_sha256 comprehension: 1dc3a97e8838760989a54b8c4aea4cbfe159cda0fbb61aa53db154ddc05ba66b
review adversarial: docs/designs/reviews/2026-12-16-wire-observed-failure-pretool/adversarial.md
report_sha256 adversarial: a4f50f551a1791a22a7b5d1cbfc21f8a78b21248d8db3fecfdffc1109ceb60bf
review readiness: docs/designs/reviews/2026-12-16-wire-observed-failure-pretool/readiness.md
report_sha256 readiness: 396e4a2a8c46d6a461e7e9976583ce5c328570080ca089b9c5410a35867b5162
-->
