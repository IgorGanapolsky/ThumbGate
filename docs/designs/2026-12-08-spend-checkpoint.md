# Spend checkpoint (phase 1: advisory library and CLI)

## Problem

An agent task can keep spending (API tokens, paid tools) with no human ever asked. ThumbGate's financial control plane (`scripts/financial-control-plane.js`, the module that gates each purchase with a requisition and a human approval) works per purchase. Nothing watches the cumulative spend of one task, so a task can cross a sensible budget one small, harmless-looking call at a time.

## Goals and non-goals

Goals: (1) a tested, reusable state machine that says when a task has spent enough that a human should be asked, and asks only once per budget step; (2) a stable API and exit-code contract that a later hook can adopt.

Non-goals, stated plainly: phase 1 is **advisory**. It is not a security control. Spend figures are self-reported by whoever calls `record`, the task id and threshold are chosen by the caller, and the same user account can run `resolve` or edit the state file. So phase 1 must not be wired into any hook or gate. Phase 2 (a separate design) must first bind `resolve` to the existing human-escalation approval (`requestEscalation`, verified approvals in `scripts/human-escalation.js`) and take the threshold and task id from trusted host config rather than tool input. Nothing in this change calls the module, and the file header and CLI `--help` say "advisory, not enforcement".

Success metric: the unit tests below pass, and the phase 2 design can adopt the API without changing it.

## Plan

Add `scripts/spend-checkpoint.js`. Money is integer cents; every cents and threshold value must pass `Number.isSafeInteger`, cents `>= 0`, threshold `> 0`, and `spentCents + cents` must stay a safe integer. Invalid input makes the function **throw** a `SpendCheckpointError` with a `code` (never return an allow). The CLI turns any throw into exit 4 (invalid input or unreadable state) and prints the reason. There is no silent fallback.

State per task: `{ taskId, status, spentCents, budgetCents, ceilingCents, updatedAt }`, with `status` one of `running`, `paused`, `continued`, `stopped`. `updatedAt` is informational only (ISO string from the caller's clock, never used in a decision).

- `newState(taskId, { budgetCents, ceilingCents })`: `budgetCents` is the first pause point (default 1000, USD 10). `ceilingCents` is a hard absolute limit (default 10 times the budget) that a Continue can never lift.
- `recordSpend(state, cents, now)`: returns a new state, never mutates. On `stopped` it throws code `TASK_STOPPED` (terminal, no reopen). Otherwise it adds the cents (also while `paused`, because the money was already spent, and the task stays `paused`). Then: if `spentCents >= ceilingCents` it sets `stopped`; else if `status` is `running` or `continued` and `spentCents >= budgetCents` it sets `paused`.
- `wouldExceed(state, estimateCents)`: returns `'ok'`, `'pause'` or `'stop'` for a spend not yet made, so phase 2 can ask before the money is gone. Overshoot in phase 1 is bounded by one call because `recordSpend` runs after the spend; the pre-check closes that gap once a caller uses it.
- `evaluate(state)`: validates the state shape (throws on a wrong type or missing field) and returns `allow` for `running` or `continued`, `pause` for `paused`, `deny` for `stopped`.
- `resolve(state, action, extraBudgetCents)`: action is exactly `continue` or `stop`, anything else throws `BAD_ACTION`. It works only on `paused` (else throws `NOT_PAUSED`). `stop` gives `stopped`. `continue` gives `continued` and sets `budgetCents = spentCents + extraBudgetCents` (`extraBudgetCents` required, capped so the result never exceeds `ceilingCents`), so a Continue buys a bounded extension and the next pause point is one step further. A `continued` task that reaches its new `budgetCents` becomes `paused` again. Once `spentCents` reaches `ceilingCents` the task is `stopped` and nothing lifts that. "Asked once" therefore means once per budget step, never an unbounded blank cheque.

Storage: one JSON file `spend-checkpoint.json` inside the directory returned by `getRuntimeDir()` from `scripts/feedback-paths.js` (the repo's single resolver, so every process agrees on the path; `.thumbgate/*` is already uncommittable per CLAUDE.md). It holds `{ schemaVersion: 1, tasks: { ... } }` and is loaded into a null-prototype object. Task ids must match `^[A-Za-z0-9._:-]{1,64}$` and must not be `__proto__`, `constructor` or `prototype`. Every read-modify-write runs inside `withFileLedgerLock` (`scripts/file-ledger-lock.js`, the cross-process lock the control plane uses), and writes go to a unique temp file `<pid>.<random>.tmp`, are fsynced, then renamed. A missing file means a first run with no tasks. An unreadable or schema-invalid file throws (exit 4). Phase 1 cannot tell deletion from a first run; the non-goals section records that as a known gap for phase 2 (an anchored head record like the control plane's).

CLI: `node scripts/spend-checkpoint.js <record|status|resolve|--help>`.
- `record --task <id> --cents <n> [--budget-cents <n>] [--ceiling-cents <n>]` creates the task if unknown (budget and ceiling flags apply only at creation; env `THUMBGATE_SPEND_CHECKPOINT_CENTS` supplies the default budget and must also be a positive safe integer).
- `status --task <id>` prints the state; exit 0, or 4 if unknown.
- `resolve --task <id> --action continue --extra-cents <n>` or `--action stop`.
- Exit codes (every non-allow code is non-zero and distinct, and a later hook adapter must translate them to its own convention, since Claude Code hooks treat only exit 2 as blocking): 0 allow, 2 pause (human needed), 3 deny (stopped), 4 invalid input or bad state, 5 resolve refused (`NOT_PAUSED`, `BAD_ACTION`).

## Alternatives

1. Extend the financial control plane. Rejected for phase 1: a 2,300-line protected gate path whose model is per purchase, not per task. Phase 2 reuses its approval and anchoring pieces instead.
2. A hard cap only, no Continue. Rejected: stopping every long legitimate task is the failure users hate. The ceiling above keeps a hard cap while a Continue stays possible below it.
3. An unbounded Continue (ask once, never again). Rejected after review: one click would permit unlimited spend.
4. Ask on every call above the threshold. Rejected: it trains people to click through.
5. Build the pause on `human-escalation` and an append-only anchored ledger now. Deferred to phase 2: it is the right trust model but turns a small library into a gate change.
6. Wire straight into PreToolUse. Deferred: gate logic, needs its own review.

## Risks and mitigations

- Self-reported spend, caller-chosen task id, caller-chosen threshold, agent-runnable `resolve`: accepted because phase 1 is advisory and unwired (see Goals and non-goals). Mitigation in phase 2: trusted host config plus verified human approval.
- Concurrent writers: mitigated with the existing lock plus atomic rename. A held lock that cannot be acquired makes the CLI exit 4, never allow.
- State deletion resets a task: known gap, recorded above.
- Prototype pollution through task ids: charset check, reserved-name check, null-prototype store, covered by a test.

## Files

- `scripts/spend-checkpoint.js` (new)
- `tests/spend-checkpoint.test.js` (new)
- `docs/designs/2026-12-08-spend-checkpoint.md` (this doc)

## Detailed Implementation Plan

1. Write `scripts/spend-checkpoint.js` exporting `SpendCheckpointError`, `newState`, `recordSpend`, `wouldExceed`, `evaluate`, `resolve`, `loadStore`, `saveStore`, `withStore` and `main(argv)`; `main` runs only when the file is executed directly. The header comment says "advisory, not enforcement; single machine".
2. `withStore(fn)` takes the lock, loads, calls `fn`, saves, releases; the CLI uses it for `record` and `resolve`.
3. Tests with `node:test` in `tests/spend-checkpoint.test.js`, using a temp runtime dir (`THUMBGATE_FEEDBACK_DIR` or the resolver's override; the test checks `scripts/feedback-paths.js` for the exact override name): below budget stays `running` and `evaluate` is allow; exactly at budget becomes `paused`; spend on a paused task still accumulates and stays paused; `continue` with an extra budget returns to `continued`, spends within the new budget allow, reaching the new budget pauses again; reaching the ceiling stops and `continue` cannot lift it; `stop` then `recordSpend` throws `TASK_STOPPED` and the CLI exits 3 on a stopped task's next record; `wouldExceed` returns ok, pause and stop at the right edges; invalid cents (negative, NaN, float, string, `1e300`, unsafe sum) and invalid or zero threshold or ceiling throw; unknown action and `resolve` on a non-paused task throw; `recordSpend` does not mutate its input; `__proto__` and `constructor` task ids are rejected; save and load round-trip; a corrupt file makes the CLI exit 4; two child processes recording concurrently lose no update; CLI exit codes 0, 2, 3, 4, 5.
4. Run `node --test tests/spend-checkpoint.test.js` and the repo's lint script from package.json.

## Accepted trade-offs

Phase 1 can be bypassed by its own caller and cannot detect state-file deletion. That is accepted because it is documented as advisory, nothing calls it, and wiring it as a gate is blocked on the phase 2 trust model. Cents are self-reported: ThumbGate cannot measure a provider's bill.
