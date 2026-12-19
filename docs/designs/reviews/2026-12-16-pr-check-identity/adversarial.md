---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-16-pr-check-identity.md
doc_sha256: f55eda0e022afe87919accc60fe8310cfe67e28f9c26842955f0f5eef52adf9f
reviewer_run: /root/egm_critic_6429
verdict: GO
blockers: 0
---

The reviewer found no blocker for distinguishing CI from ship-gate. The review identified two major issues and one test gap.

- Major. The reader marked an inconsistent head incomplete but still reported results from its predecessor. The revised design withholds that rollup. A new test reproduces the fault with both a failed check and a successful Entire result.
- Major. Missing app metadata can hide a failure or preserve a stale one. The accepted trade-offs now explain both directions and when the underlying runs need inspection. The plan documents the 100-record limit and incomplete response handling.
- Nit. The status fixture also varied the workflow. Additional cases isolate the app slug and record kind, with both workflow names absent.
