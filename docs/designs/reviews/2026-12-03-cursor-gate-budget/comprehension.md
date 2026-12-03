---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-03-cursor-gate-budget.md
doc_sha256: f0fbc611fb9d46febe59de18c269a830edcdc952da3f6f1d4785d9155785418e
reviewer_run: subagent:af355b13a73c2ceb4
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish), draft 1

The reviewer read only the persona file and the doc. It could paraphrase every section, so no Blocker.

## Major

- **M1. How the outage ended is not explained.** The doc says the native modules loaded by 11:45 but not what changed.
  *Resolved:* the Problem section now says it is unknown (no rebuild was run by hand) and which parts of the design
  hold if the hypothesis is wrong (the budget and fail-open hold regardless; the cursor self-test catches any slow or
  failing runtime, not only an unbuilt module).
- **M2. The runtime auto-update is used but never described** (runtime, staging, swap, shim). *Resolved:* a
  "Background: the runtime auto-update" paragraph was added.
- **M3. The catastrophic floor's contents are only partly listed.** *Resolved:* the gate ids are listed, and the doc
  says which kinds of gate become warn-only on fallback (secrets, self-protect, learned rules, send rules).
- **M4. The scope of the test-only variables is unclear** (THROW could read as production). *Resolved:* both are
  read only by the `--evaluate` child and only when `NODE_ENV=test`.
- **M5. "Self-heal" is never defined.** *Resolved:* defined, with why only the parent runs it.

## Nit

- N1 undefined ThumbGate terms: short clauses added for lesson database, harness and approve-once.
- N2 owner policy has no source: linked to `scripts/unblock.js` header and CLAUDE.md "When ThumbGate Blocks You".
- N3 why `ECONNREFUSED`/`ETIMEDOUT`: explained (a local socket or database the engine may open).
- N4 `Cannot find module` is broad: stated as intended (a missing file in a broken install is missing infrastructure).
- N5 `nodePath` unexplained: explained (tests and a pinned Node).
- N6 second delay test has no budget: now 1.5 s.
- N7 cost measured on Linux: labelled as a Linux estimate.
- N8 goal vs skip of unresolvable modules: goal reworded to "installed native modules".
- N9 "this report": changed to "this design".

VERDICT: GO
