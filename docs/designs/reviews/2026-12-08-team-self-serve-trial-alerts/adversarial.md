---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-08-team-self-serve-trial-alerts.md
doc_sha256: 09a6604dbad68689c51ee84e2a8f482b96027d05bd4034aea0773f76433c16cb
reviewer_run: a912408032b583da9
verdict: GO
blockers: 0
---

# Adversarial design review (fourth round, verified against code)

Four fresh reviewers examined this design in sequence. Earlier rounds returned NO-GO with these Blockers and Majors, each fixed in code and doc before the next round: audit-chain hash stripping (now: contiguous legacy prefix, `chained` flag, contiguous `seq`); owner-held head had no tooling (now `--expect-head`); webhook SSRF (trailing dot, wildcard DNS, rebinding: now a send-time pinned lookup against a `net.BlockList`); price fallback wrong-amount and transient-error handling (now validated on both paths, transient errors refuse); session metadata recorded the old price id (now the resolved id); flooding of the capped log by secret blocks, overrides and rule pushes (now separate signal ring, per-member per-minute and per-day limits, 300 rule changes per member per day); alert text injection (escaped and truncated); no end-behaviour or disclosure for the trial (trial_settings and submit text added); override reports had no limit (added).

This round, against the working tree, the reviewer found no Blocker. Verified true: constants and 2-100 seat clamp, 14-day trial with kill switch, fallback only for Team and only for a definite mismatch, hash chain behaviour and tamper tests, URL validation and pinned lookup, escaping, destination-change alerting, entitlement-gated alerts, signal ring and client report path, routes.

Remaining findings:
- Major: purchased seats were never enforced (the invite limit read a key-store field nothing writes). Resolved: the checkout ledger record stores `seatCount` and `subscriptionId`, and `teamSeatsFor` reads them; tests in tests/team-seats-entitlement.test.js.
- Major: flooding estimate understated (12.5 member-days, not 17). Resolved in Risks.
- Nits: lost-race branch mostly dead with `transfer_lookup_key` and concurrent first checkouts can create a stray $24 price (doc softened); fallback also fires for a missing id (doc updated); socket timeout versus DNS time and a minor range gap (accepted, fire and forget); benchmark and per-seat pricing alternative sourcing (accepted as the owner's decision, linked to the coordinator note); ledger entries without a subscription id (now written).

Verdict: GO
