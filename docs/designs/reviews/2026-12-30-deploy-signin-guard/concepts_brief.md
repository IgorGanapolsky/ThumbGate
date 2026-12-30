# Concepts brief: stop a deploy from silently wiping connector sign-ins

Assumptions (answered from the repository, nobody was available to ask):
- On 2026-12-24 a site update left the hosted connector's saved sign-ins empty; people were signed out for about 20 hours and nothing alerted.
- The store is `scripts/mcp-oauth.js`, persisted on the Railway volume; `/health` already reports `checks.oauthStore` (durable path, last save error).
- The daily deploy is `.github/workflows/deploy-railway.yml`; it already verifies health and build SHA after the deploy.
- A deploy cannot be undone from the workflow, so "refuse" means: fail the run loudly and alert, not roll back.
- Public `/health` must not expose counts of sign-ins; a yes/no is acceptable.

Core idea: record whether any sign-in existed before the deploy, check again after, and fail the run with an alert if it went from yes to no.
Non-goals: rollback, alerting on refused renewals from logs, changing token lifetimes.
