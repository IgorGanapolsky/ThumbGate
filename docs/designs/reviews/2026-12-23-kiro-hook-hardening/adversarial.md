---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-23-kiro-hook-hardening.md
doc_sha256: 170beed388a1f0bdbabb5dc48cf2fed12e00082b91a7133e103fbd756ab7dbc9
reviewer_run: a0d1ff90c8f0d0d7b
verdict: GO
blockers: 0
---

Reviewer read the doc and the working-tree code, read-only. Findings, copied from its report, with how each was resolved in the doc (commit after this review):

**Blocker:** none.

**Major**
1. Data-scope guarantee has a hole: in a scope whose feedback directory does not exist yet, `resolveFeedbackDir` does not throw and `applySharedStore` can create the shared store outside the scope. Resolution: doc now states the gap in Plan step 3 and lists the fix as a follow-up (Accepted trade-offs).
2. The per-folder-hash alternative was rejected on a wrong reason (it is a small change inside `applySharedStore`). Resolution: Alternatives rewritten; it is the recommended follow-up.
3. The cross-project leak is worse than stated: any agent running as the user can read `~/.thumbgate/kiro/*.jsonl`. Resolution: Risks says so; README says the store mixes projects.
4. Concurrency claim too narrow (`writeFileSync` of the summary file). Resolution: Risks extended, other writers marked unverified.

**Doc/code mismatches (5-8):** init removal regex and `--wire-hooks --global` do not remove the project copy; capture uses the process cwd, not the payload cwd; listed tests that do not exist. Resolution: all corrected in the doc and README.

**Further code risks (9-13)** (nested repos borrow the parent's store, transient cwd uses the last active project, legacy store matches on folder name, permission details, sticky `process.env`): recorded as "Edge cases of the store lookup" in Risks; not fixed in this change.

**Nits:** "seven files" unverified; project key claim unverified; `init` still writes project settings files; missing alternatives (drop the thumb, XDG path); undo text accurate.

Could not verify: shell behaviour, test results, whether a data scope is ever set inside a Kiro hook process.

Verdict: GO
