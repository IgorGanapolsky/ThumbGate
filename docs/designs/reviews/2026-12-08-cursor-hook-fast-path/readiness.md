---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-08-cursor-hook-fast-path.md
doc_sha256: d1a34b590155e9794422847cd4c600f6882f093ebba4b26288af2de1add01d6b
reviewer_run: a40010c7d39a5ffd1
verdict: GO
blockers: 0
---

Reviewer verdict: GO. No Blocker and no Major. The reviewer read the final doc and the code and confirmed each earlier adversarial finding was resolved: the fall-through tests feed Cursor-shaped input to decideReadOnly and assert null for git push, cat .env, cat ~/.ssh/id_rsa, a redirect, rm -rf and strict mode and fast-path-off; the success wording is "fails open less often"; rollback switches are listed; the MCP name-based fast path is confirmed dropped (runCursorMcpGate has no fast-path call, readOnlyFastAllowed is used only in runCursorShellGateBudgeted). Doc against code: hookRunOptions matches the doc table and is exported and used; both Cursor gates pass hookRunOptions(env) to runAsync; DEFAULT_MCP_BUDGET_MS is 5000 with the cap and override unchanged; the shell fast path runs before the child spawn, is wrapped in try/catch and returns a non-fallback allow so self-heal still runs.

Nits and resolution: the code comment said 1,310 timeouts while the doc says 1,348 (comment aligned); the no-regression sentence is an argument from the character set, not a check of every engine gate (it is worded as an argument, backed by the new tests); the ls test read the real extra-gates file because the test env had no HOME (test env now sets HOME and THUMBGATE_EXTRA_GATES to a temp path); the push test is slower than needed but passes whatever the floor answers (accepted).

Verdict: GO (no Blocker).
