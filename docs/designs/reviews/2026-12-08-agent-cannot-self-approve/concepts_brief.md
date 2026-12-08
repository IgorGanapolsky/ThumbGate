# Concepts brief: agent cannot self-approve

Idea: the MCP tool `approve_protected_action` and `POST /v1/gates/protected-approval` let an agent grant itself an edit to ThumbGate's own protection files, which defeats the self-protect gate. Assumptions (answered from the repo, no one to ask): the person path (`person-approval.js`, prompt hook) must keep working; non-floor protected-file approvals by agents are a real workflow and stay; direct shell writes to governance state are covered by the existing floor.

Decision (revised after adversarial review; the first draft refused floor-reaching globs and was superseded): every grant records a `source`. An agent-safe wrapper `approveProtectedActionFromAgent` always records `agent`, used by the two agent-reachable callers, and the floor honours only `person` and `break-glass` grants. The wrapper stores the grant rather than refusing it. No new human route (PR 5839 added agent-reachable ones and was closed).
