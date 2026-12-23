---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-22-task-scope-allowed-systems.md
doc_sha256: 0dea90209981084a9b59fcf3a48c186ce9f6e7fd47ac328fa4f81af8e0ef469b
reviewer_run: a7c2f119d5aecac13
verdict: GO
blockers: 0
---

Round 2. Round 1 (run a968ac3f54f3e70e2) was NO-GO: one Blocker, `getScopeState` read THUMBGATE_SESSION_AGENT itself, so the server read a different scope file than it wrote. Fixed in code (`getScopeState` leaves the id to `currentScopeSessionId`), covered by a test that reads `get_scope_state` in the same server (it fails with the old line), and recorded in the doc.

Round 2 verified every reader and writer of scope state goes through currentScopeSessionId, governanceStatePath, loadGovernanceState and saveGovernanceState. Blocker: none.

Major:
1. The shared file reverses the per-session isolation of #3522 for sessions with no id. Resolution: moved into Goals and Accepted trade-offs with consequences, workaround (set THUMBGATE_SESSION_ID in both processes), the pointer-file alternative in Alternatives, and a changeset note.
2. A person-supplied id can still differ between the server and the hook. Resolution: stated as a requirement in Accepted trade-offs; a startup self-check is a recorded follow-up.
3. Only the Claude Code tool-name shape is limited. Resolution: stated in Accepted trade-offs and the tool description.

Nits taken: helper-bypass key and scope-hint marker noted; THUMBGATE_AGENT_ID not a scope key; corrupt state file reads as no scope; rollback line extended.

Verdict: GO.
