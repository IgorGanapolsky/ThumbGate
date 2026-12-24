---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-23-kiro-hook-hardening.md
doc_sha256: a0bd1d48d9e2bf6587ff07c360fb10abd9905577cda32a84ba96290119abe5e0
reviewer_run: a82ce009ffc6138f7
verdict: GO
blockers: 0
---

This round reviewed the revision that made stepping aside depend on the first time a session is seen. Reviewer read only the document and its persona file. No Blockers. Findings, summarised from its report, with how each was resolved in the next revision:

**Major**

1. M1. It is unclear whether a global hook creates a Kiro store before it steps aside, and whether a folder with a project copy can end up with one. Resolved: the doc now says the decision comes before the store is chosen, so a hook that steps aside makes no store, and names the error paths as the exception.
2. M2. The stepping-aside mechanism cannot be reconstructed: "both answers" and `kind` are ambiguous, and the source of the session id is not said. Resolved: the paragraph is rewritten with `job` (gate or capture), what the record holds, and that the id comes from the hook payload and that Kiro sending it is assumed.
3. M3. The dependency on PR 6909 is mandatory but unexplained. Resolved: Status says what goes wrong without it, and the live-run item says which rules refuse the agent.
4. M4. What `init --agent=kiro --global` writes is not stated. Resolved: the Plan lists the global hook file plus the project files any Kiro `init` writes.

**Nit**

N1 one-time approval undefined: replaced by "verified admin approval". N2 hard sentence about `list`: rewritten. N4 "a shared store": now "the same store". N6 "the two newest tests" unnamed: now named. N8 why the project variables are removed and what a data scope is: added. N3 (the exact condition for leaving out "save the answer" is in Accepted trade-offs), N5 (now stated: Kiro CLI is assumed to run both) and N7 (undefined internal terms): N5 resolved, N3 and N7 left as they are.
