# Concepts brief: Team self-serve checkout, trial, alerts, hash-chained audit log

Assumptions (no human available; answered from the repository and the coordinator note of 2026-12-08):

- Team rule sync shipped in 1.92.0 but cannot be bought. The owner decided: $24 per seat per month, two-seat minimum, a 14-day trial that takes a card at checkout, Slack and webhook alerts for secret-leak blocks and break-glass overrides, and a tamper-evident audit log. The local CLI stays free; only hosted features are paid.
- The repo `STRIPE_SECRET_KEY` secret is not a valid Stripe key (bootstrap dry run failed 2026-12-08), so the Team price is found or created by lookup key from the production server.
- Constraints: Stripe collects the card; webhook URLs are customer supplied and must not become an SSRF path; the audit claim must be stated honestly.
- Non-goals: annual Team billing, SAML, trial-abuse tooling, hosted append-only ledger.
