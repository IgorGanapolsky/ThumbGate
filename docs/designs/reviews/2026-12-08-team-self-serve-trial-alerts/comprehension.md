---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-08-team-self-serve-trial-alerts.md
doc_sha256: a9b84f259ce7dc2c24991bb3a9950487395dd2d2d4e9953e8fa03cc1753f0aa9
reviewer_run: ad87623724a4c6275
verdict: GO
blockers: 0
---

# Comprehension review

Reviewer read the doc only (first revision) and could paraphrase every section. No Blocker. Verdict: GO.

Findings (all Major or Nit) and how each was resolved in later revisions:

- Major: project terms undefined (break-glass, secret gate, pilot, Enterprise, bootstrap workflow, why the repo Stripe key is invalid). Resolved: a Terms section was added.
- Major: what price "validation" checks and why the old $49 id fails. Resolved: Terms defines price validation; Plan item 3 says the configured id is the old price.
- Major: seat quantity versus per-seat price, and where the two-seat minimum is enforced. Resolved: Plan item 3 says seats become the Stripe quantity and are clamped server-side to 2-100.
- Major: annual price stated but unused. Resolved: Goals and non-goals say annual Team billing is out of scope.
- Major: hash-chain mechanics (canonical form, first entry, anchor, legacy boundary, how a break is reported, how the owner uses `head`). Resolved: Plan item 4 specifies them and adds `--expect-head`.
- Major: alert and client report path detail (linked machine, spam and forging, failure handling). Resolved: rate limits, unverified labelling and best-effort delivery are stated.
- Major: dependency on the other thread making the CLI free. Resolved: Goals and non-goals state hosted-only paywall.
- Nits (benchmark source, author label, generated surfaces, plan mapping, interstitial, Stripe duplicate-key test, duplicate trade-off text): addressed in Plan, Files and Risks.
