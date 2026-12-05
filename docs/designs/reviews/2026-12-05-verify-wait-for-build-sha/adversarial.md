---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-05-verify-wait-for-build-sha.md
doc_sha256: 2c31b265f69307457eecb48196457c3f60457f3d81cab8cb523ae4317cbc0d44
reviewer_run: a4b2d5c644c6f01d1
verdict: GO
blockers: 0
---

# Adversarial design review (fresh reviewer, read doc, workflows, scripts and tests)

No Blocker. The reviewer found no false pass and no way for the check to silently never run (trigger name, `branches: [main]`, `needs` skip, `actions: read` with `github.token`, artifact fallback all checked).

Earlier rounds (recorded in the doc's Status line): round 1 found a false-pass Blocker (a superseded run skipping the proof), replaced by the ancestry test; round 2 found the push trigger itself was wrong because production deploys hourly, and a Blocker for ignoring skipped or no-op deploy runs, resolved by the `scope` job that reads the `deploy-scope` artifact.

## Major (all resolved in the doc and code afterwards)

1. The doc said the version goes through `env:` but the proof step still interpolated it. Fixed: proof step uses `EXPECTED_VERSION` env; test updated.
2. The failure comment was empty when the authenticated proof fails. Fixed: generic bullet when no specific failure is recorded.
3. The "3 to 5 minute deploy" evidence is survivorship-biased, and the doc missed that this check proves `thumbgate.ai`, which can lag the Railway host. Fixed: doc states both.
4. Redundancy with the deploy run's own proof was not discussed. Fixed: Alternatives now says what this check adds (customer host, dashboard, learn routes) and rejects folding it into the deploy workflow.

## Nit
Stale 40 to 60 minute text in the workflow header and a test comment (fixed); concurrency could cancel a running verify (now `cancel-in-progress: false`); learn `curl` had no `--max-time` (added); `GH_PAT` fallback is broader than needed (same pattern as `verify-deploy-comment.yml`, left); a skipped `verify` is indistinguishable without the scope log line (named in acceptance); other consumers of the check name unchecked (hook scripts only reference the workflow by name; accepted).

Verdict: GO.
