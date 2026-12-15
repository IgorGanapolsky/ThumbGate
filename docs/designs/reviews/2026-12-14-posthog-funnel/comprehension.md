---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-14-posthog-funnel.md
doc_sha256: 2e9d7101578eb208ffe6529a30468648088f60683530a49ef4b58eb3d3a7a59a
reviewer_run: /root/posthog_contract_comprehension
verdict: GO
blockers: 0
---

Fresh document-only review of committed 4318619. Reviewer returned PASS WITH CLARIFICATIONS and no concrete design-level blocker. No source files inspected or implementation tests run.

The proposal enables PostHog only for valid process configuration and explicitly consented public pages, with controlled intent events and independent best-effort paid notifications after a newly claimed successfully appended qualifying payment. Existing helpers and shared consent are retained. Completed Checkout may still mean trial or pending payment.

Major clarification: name the shared preference, scope marker and public consent tag, and the acceptance path allowed to grant scope. Major clarification: distinguish the allowed legacy event names from the exact PostHog-only install-click mapping and boolean dispatch option. Nit: specify re-grant after withdrawal before SDK load, including pageview and dropped-event behavior.

Author resolution: added Explicit consent and dispatch definitions to the design after this review, stating the actual localStorage keys and granted values, data-tg-posthog marker, public-banner grant ownership, the three mapped install triggers, boolean true third argument, and no replay or additional pageview after re-grant. The final readiness reviewer must verify the revised document hash. This report preserves the hash actually reviewed rather than claiming a fresh review of the clarification.
