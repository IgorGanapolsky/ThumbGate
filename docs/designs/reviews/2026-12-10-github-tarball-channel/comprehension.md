---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-10-github-tarball-channel.md
doc_sha256: 9a1fdc4bc462fe2f622a5565692de42d5a0bb5d2383b04ca2d1dbf83c8c23bb6
reviewer_run: a1d369aa28fe2652c
verdict: GO
blockers: 0
---

# Comprehension review (fresh Goldfish, doc only)

The reviewer could paraphrase every section: npm suspended the publisher, npm serves 1.93.0 while production is 1.94.3, and the doc adds a GitHub release tarball channel with an install script, checksum verification and honest page wording.

## Blocker
None.

## Major (all addressed in later revisions of the doc)
1. Trigger scope: source changes with no version bump never refresh the channel. Resolved: Detailed Plan item 1 and 2 state that freshness follows the bump cadence, plus a daily schedule.
2. Rollback "reviewed maintainer" was unclear. Resolved: rollback steps name who runs them (the agent, with the owner's `gh` credentials) and in what order.
3. "Ship policy" and "environment gate" were undefined. Resolved: defined and linked to `docs/ops/ship-pipeline.md`.
4. The exact npm error that triggers the script-less retry was not given. Resolved: the doc records `EALLOWSCRIPTS|allow-scripts` and says it is unverified.

## Nit (accepted or fixed)
Undefined project terms and unlinked PR numbers (accepted); changelog title versus release date (clarified); `prepare` rationale (now points at `bin/install-hooks.sh`); pruning enforcement (stated as manual); changeset not defined (defined).

Verdict: GO
