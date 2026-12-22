---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-22-task-scope-allowed-systems.md
doc_sha256: 670591dac9c1c4c192e0cfa99358065b69abfea1b8efb086a6a0099c5ae9fe81
reviewer_run: a9ebdc53a79d6c57e
verdict: GO
blockers: 0
---

Checked against feature-spec-standard.md and the code at gates-engine.js, server-stdio.js and tool-registry.js.

Blocker: none. The doc is candid that the control is advisory and the code matches its description.

Major
1. The boundary can be removed in one call (`set_task_scope`), and the denial message says how; the doc cites no gate that prevents it. Resolution: Problem and Goals reworded to "guardrail, not a security boundary"; Accepted trade-offs states the design does not stop self-widening and relies on no other gate.
2. Any `set_task_scope` call silently dropped the limit when `allowedSystems` was omitted. Resolution: code and doc changed. Omit keeps the list, `[]` removes it; a regression test was added.
3. Matching is fail-open and the "as written" trade-off was understated (display names vs tool-name server names; `__` in names). Resolution: Accepted trade-offs documents the exact normalisation and the display-name difference. A warning for a name matching no server is recorded as a follow-up.
4. A server named `thumbgate` is exempt, which a third party could spoof. Resolution: recorded under Accepted trade-offs with the reason.
5. No success criteria, observability or rollout. Resolution: the doc states denials are logged through `recordStructuralGateBlock`; no new metric is added; rollback is a revert.
6. Risks are not a section. Resolution: they are kept under Accepted trade-offs.

Nit: retrospective framing (Status now says so); "exactly three systems" source (added); test for the thumbgate exemption and remote-devices (added); `severity: 'critical'` matches the local-only gate.

Verdict: GO
