---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-14-posthog-funnel.md
doc_sha256: 9ade8bf2d12d727a1df6f4d47525b4d137fa3e7d0d7036f11ae7f437d786d41b
reviewer_run: /root/ph_comprehension
verdict: GO
blockers: 0
---

Public helpers currently lack initialization. Explicit pageviews, installs and checkout actions remain separate from ledger-backed server notifications.

Major — Pending completion may reserve the claim and suppress asynchronous success. Resolved by documenting the return before the claim and requiring the pending then success test.

Major — Specify one owner, event and trigger per action and when the Team submission counts. Resolved with an action map and explicit intent semantics.

Nit — Clarify private and unfamiliar paths. Resolved by naming the private and funnel route filters and requiring eligible public HTML with a consent tag.

GO
