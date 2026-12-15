---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-14-posthog-funnel.md
doc_sha256: 0628d3f8c2e174b68539f7306cd3c3bcaba6b84f2a2121c6e5c8b3775e905b1e
reviewer_run: /root/ph_critic
verdict: GO
blockers: 0
---

First review (/root/ph_design) returned NO-GO. Both blockers were addressed before independent re-review. The session ID can disclose customer details and keys, so derive the two identifiers separately and assert absence of the raw ID. Require public PostHog-specific consent on desktop and mobile in addition to shared consent. GA-only and historic choices cannot grant it. The earlier majors required a bounded proxy and classification against the buyer email plus the live session metadata. Both are in the revised design.

Re-review (/root/ph_critic) returned GO with zero blockers.

Major — SDK-added properties evade capture-time filtering. Apply before_send, avoid batching and retries, discard queued events on withdrawal, inspect real SDK requests offline.

Major — Anybody with the public token can submit stripe_paid. Treat event totals as untrusted and reconcile against the ledger. No authenticated dashboard claim.

Major — Limit concurrent uploads and connections, add upload deadline and overload response, test alongside webhooks.

Nit — Name both hero CTAs and nav explicitly. The final design covers all three.

GO
