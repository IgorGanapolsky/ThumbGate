---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-01-additive-checks-secret-precision.md
doc_sha256: a5a844d042877bdc97bc9e634fbc7f49916a88c4b0c29db4ee5202da414c49d4
reviewer_run: subagent:aca84a12fa57cfc37
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish)

Fresh `egm-comprehension` subagent; it read only the persona and the doc.

## Findings

### Blocker
None.

### Major
1. The doc only defines what happens when a first match is a `warn`. It does not say what happens when an appended `block` or `approve` matches first. Under warn-by-default, a demoted block or an `approve` can still end the scan in front of a later `hardDeny` gate, so the claim "no appended gate can weaken the decision" can't be checked. The reason for the hard-blocks-first reorder is also missing. Asks for a first-match × later-match outcome table.
   - **Resolved:** additive edits now accept only `warn` gates (code: `ADDABLE_GATE_ACTIONS = new Set(['warn'])`; tests deny appended `block` and `approve`). The doc now has the outcome table and states why the reorder stays: it protects against existing earlier non-warn gates.
2. Posture terms are undefined: strict mode, warn-by-default, `hardDeny`, `isDefaultHardBlock`, overridable block, owner override.
   - **Resolved:** added a "Terms" section.
3. What `approve` means is not stated.
   - **Resolved:** defined in Terms (asks a human; fails closed in autonomous runs).

### Nit
4. Source critique has no link. **Resolved:** summarized in Overview.
5. "Protected approval" is undefined. **Resolved:** defined in Terms.
6. The `settingsEditKeepsGuard` exact-match rule is not spelled out. **Resolved:** stated inline.
7. Gate sources and load order are not listed. **Resolved:** merge order listed in Terms.
8. `ship-it-now` is not explained. **Resolved:** called a Bash command.
9. Self-protect ids and "hard floor" are unexplained. **Resolved:** defined in Terms.
10. connect-panel "verbatim copy" is unexplained. **Resolved:** explained.
11. The new-file prefix rule is implicit. **Resolved:** the empty prefix is stated.
12. Stat/audit sinks are not named. **Resolved:** named (`recordStat`, `audit-trail.jsonl`).

verdict: GO
blockers: 0
