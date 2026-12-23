---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-22-task-scope-allowed-systems.md
doc_sha256: 01f3b4cdcd01e358181678401b675c9e40af96ebd8f3518670986af225a565ff
reviewer_run: a9471afb61bf5bb55
verdict: GO
blockers: 0
---
Adversarial review checked the doc against projectScopeKey, currentScopeSessionId, loadGovernanceState, the hook and the process test. Verified: subfolder, symlink and worktree give one key; the server reads what it saved; different repositories are separate. No Blocker.

Major findings and resolution:
- M1 legacy fallback: documented under Accepted trade-offs ("The legacy file is read once, then copied": pre-upgrade scope stays global until each project saves; a save never changes the old file or another project).
- M2 worktrees share one scope: documented; per-worktree keying rejected because the server and hook must agree across a worktree and the main checkout, which was the instruction. THUMBGATE_SESSION_ID separates sessions.
- M3 working directory of the hook versus the server: documented as an accepted trade-off.
- M4 key cache: fixed in code. Only git-rooted keys are cached; a non-git directory is re-read each time. Documented.
- M5 CLAUDE_SESSION_ID may reach only one process: documented; the self-check follow-up is the mitigation.

Nits: GENERATED=1 is inherited by children (accepted), submodules get their own key (documented), non-atomic write (existing behavior of saveJSON, unchanged). Verdict: GO.
