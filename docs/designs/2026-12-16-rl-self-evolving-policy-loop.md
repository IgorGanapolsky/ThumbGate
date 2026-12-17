# Review changes to learned rules with `thumbgate evolve`

## Problem

A developer needs to see which learned rules would change, the evidence for each change and how to undo a change without discarding a later team update.

## Plan

The default run proposes adjustments. The existing improvement classifier uses gate activity, overrides and audit evidence. It keeps hand-made rules, and the cycle protects explicit hard denies. The health score summarizes repeat misses, override share, earned approvals and healing. It does not authorize policy changes.

With `--apply` or `THUMBGATE_EVOLVE_MODE=safe-auto`, each applied cycle saves a gate snapshot and checks the starting revision under the same write lock as promotion and team sync. A competing write either completes first or receives a busy error. The next operation must read fresh state.

Use `--rollback` to undo the latest matching change, or pass a cycle ID. Both paths recheck the exact applied revision under lock. Any intervening change to the store prevents restoring that snapshot. This preserves newer team and personal rules.

## Alternatives

The existing evolution state snapshots cover tuning settings. Restoring those settings would modify unrelated data. Gate snapshots therefore have their own schema and revision chain. Cycle history records the score and observed changes. A failed history append leaves committed state intact and reports a warning.

## Verification

The tests exercise successive rollbacks, lock contention, history errors and legacy store resolution. The four demo observations use synthetic inputs. They illustrate the scoring rules and provide no estimate of production improvement.
