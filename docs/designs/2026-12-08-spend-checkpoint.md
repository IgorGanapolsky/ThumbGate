# Spend checkpoint (phase 1: library and CLI)

## Problem

An agent task can keep spending (API tokens, paid tools) with no human ever asked. ThumbGate's financial control plane gates individual purchases with requisitions, but nothing watches the cumulative spend of one task. A long task can cross a sensible budget one small call at a time, and each call alone looks harmless.

## Plan

Add a small pure module, `scripts/spend-checkpoint.js`, that tracks cumulative spend per task and pauses once.

- Money is integer cents. Inputs that are not finite non-negative integers are rejected (fail closed: the decision is `deny` with a reason).
- `recordSpend(state, cents, now)` returns a new state with `spentCents` increased. It never mutates its input.
- `evaluate(state, thresholdCents)` returns one of:
  - `allow` when `spentCents < thresholdCents`, or when the task was already `continued`.
  - `pause` when `spentCents >= thresholdCents` and the task is still `running`. The caller must ask a human.
  - `deny` when the task is `stopped`, or the input is invalid.
- `resolve(state, 'continue' | 'stop')` moves a `paused` task to `continued` or `stopped`. After `continued`, `evaluate` returns `allow` for that task forever (asked once, never again). Any other transition throws.
- A CLI (`node scripts/spend-checkpoint.js record|status|resolve --task <id> ...`) persists state to `.thumbgate/spend-checkpoint.json` (already gitignored) using write-to-temp-then-rename so a crash cannot corrupt the file. A missing file means no tasks; an unreadable or invalid file makes every command exit non-zero rather than silently allow.
- Default threshold is 1000 cents (USD 10), overridable with `--threshold-cents` or the env var `THUMBGATE_SPEND_CHECKPOINT_CENTS`.

Phase 1 changes no gate and no hook. Nothing calls it yet.

## Alternatives

1. Extend the financial control plane. Rejected for phase 1: it is a 2,300-line protected gate path and its requisition model is per purchase, not per task.
2. A hard cap with no Continue option. Rejected: stopping every long legitimate task is the failure users hate; one human confirmation is the point.
3. Ask on every call above the threshold. Rejected: it trains people to click through.
4. Wire straight into the PreToolUse hook now. Deferred to a phase 2 design, because it changes gate logic and needs its own review.

## Files

- `scripts/spend-checkpoint.js` (new)
- `tests/spend-checkpoint.test.js` (new)
- `docs/designs/2026-12-08-spend-checkpoint.md` (this doc)

## Detailed Implementation Plan

1. Write `scripts/spend-checkpoint.js` exporting `newState(taskId)`, `recordSpend`, `evaluate`, `resolve`, `loadStore`, `saveStore`, and a `main(argv)` used only when run directly.
2. State shape: `{ taskId, status: 'running'|'paused'|'continued'|'stopped', spentCents, updatedAt }`. `recordSpend` on a `running` task that reaches the threshold sets `status: 'paused'` only through `evaluate`'s caller via `resolve`-style helpers; to keep functions pure, `recordSpend` itself does not change status except that `evaluate` reports `pause` and the CLI then stores `paused`.
3. CLI `record` exits 0 and prints JSON `{decision, spentCents, status}` on allow, exits 2 on pause (human needed), exits 3 on deny. `resolve` exits 1 if the task is not paused.
4. Tests (node:test, `tests/spend-checkpoint.test.js`): below threshold allows; exactly at threshold pauses; continue then spending far above threshold still allows; stop then any spend denies; negative, NaN, float and string cents are denied; resolve on a non-paused task throws; recordSpend does not mutate input; save and load round-trip in a temp dir; a corrupt state file makes the CLI exit non-zero; CLI exit codes 0, 2 and 3.
5. Run `node --test tests/spend-checkpoint.test.js` and the repo's lint.

## Accepted trade-offs

State is per machine in one JSON file with no locking; two agents recording at once could lose an update. Phase 1 is single-writer by design and the file says so in its header comment. Locking belongs to phase 2.
