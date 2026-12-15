---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-14-posthog-funnel.md
doc_sha256: 2e9d7101578eb208ffe6529a30468648088f60683530a49ef4b58eb3d3a7a59a
reviewer_run: /root/posthog_contract_adversarial
verdict: GO
blockers: 0
---

Fresh review of committed design 4318619. The independent reviewer returned PASS for the design with no Blocker or Major specification findings. This records that result as GO for the gate; implementation verification remains outstanding.

Only exact enable value 1 permits browser configuration, payment capture and proxy forwarding. Invalid keys fail closed before upstream I/O. The three-state verification covers each boundary; process restart and already in-flight requests are stated limits.

The separate PostHog scope and shared grant, disclosure on both banner layouts, legacy re-prompt, no checkout-created scope, withdrawal and cross-tab checks address the material consent bypasses. Final filtering and single-attempt transport address SDK enrichment and retries after withdrawal.

The final wire contract fixes eligible browser and admitted paid observations to is_test:false, retains diagnostic is_test:true, rejects client overrides, rebuilds allowed properties and forbids raw receipt-capable IDs or buyer information. Payment admission requires verified live, positive, paid external sessions and a newly successful durable revenue record. Analytics does not control fulfillment.

PR #6327 must remove web-event paths and reject persisted legacy web rows before enablement. Joint compatibility verification remains required. Unauthenticated counts, separate browser/payment populations, best-effort loss, no backfill and no recall of in-flight requests are accepted limits. The binary proxy cannot authenticate consent or make submitted events trustworthy; public-token counts remain indicators.

In the reviewed snapshot, resolvePosthogKey still lacks the planned enable check and minimum length, and both payload constructors lack is_test:false. These are implementation deltas to verify, not missing design decisions. No implementation or production outcome is certified by this review.
