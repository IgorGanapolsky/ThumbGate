---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-22-task-scope-allowed-systems.md
doc_sha256: 670591dac9c1c4c192e0cfa99358065b69abfea1b8efb086a6a0099c5ae9fe81
reviewer_run: a8106307a2c649ac8
verdict: GO
blockers: 0
---

Reviewer summary: a task scope gains an optional `allowedSystems` list of MCP server names; a structural gate denies calls to other servers while it is active; built-in and ThumbGate tools are never blocked.

Blocker: none.

Major
1. Terms such as "gates engine", "local-only mode", "local-only remote-side-effect gate", "self-protect gates", "lease" and `recordStructuralGateBlock` are not defined or linked. Resolved: Terms now defines the gates engine, the local-only gate and remote-devices.
2. Self-widening undercuts the Problem; say it is a guard against mistakes, not a security boundary, and whether self-protect gates cover it. Resolved: Problem says guardrail; Accepted trade-offs says the design does not claim to stop self-widening and relies on no other gate.
3. Expired-lease behavior is surprising; say how paths and systems differ. Resolved: Proposed design says path checks treat an expired lease the same way.

Nit (addressed or noted): non-sequitur wording in the Problem (reworded); "exactly three systems" had no source (now in Status); the remote-devices prefix was unexplained (now in Terms); changeset convention assumed; test count five vs six behaviours (now eight, itemised); case and `__` matching rules (now in Accepted trade-offs); rollback for scopes that carry the field (now stated).

Verdict: GO
