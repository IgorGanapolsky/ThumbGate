# Deploy sign-in guard

## Problem

On 2026-12-24 a site update left the connector's saved sign-ins empty. People were signed out for about 20 hours and nothing alerted, because the deploy only checks that the site answers with the right build. Saved sign-ins live in `scripts/mcp-oauth.js` and are written to a file on the Railway volume. `/health` reports whether that file is durable and writable (`checks.oauthStore`), but not whether any sign-in exists.

## Plan

1. `storeStatus` in `scripts/mcp-oauth.js` adds one field, `hasSignIns` (true when at least one unexpired refresh token exists). It is a yes/no, not a count, so public `/health` leaks nothing useful.
2. A new script `scripts/check-signins-survived.js` takes the before and after `/health` JSON files and exits 1 when `before.checks.oauthStore.hasSignIns === true` and `after...hasSignIns !== true`. It exits 0 in every other case, including when the before value is missing (an older build), and prints one plain sentence saying which case applied.
3. `.github/workflows/deploy-railway.yml` saves `/health` to a file just before the deploy step, and after "Verify deployment health" runs the script against a fresh `/health`. On exit 1 the step posts to the existing Slack webhook (same pattern as the failure step) and fails the run.
4. Tests: the script's four cases (yes to yes, yes to no, no to no, before missing) and `storeStatus` with and without a refresh token.

## Alternatives

- Roll back automatically when sign-ins drop to zero: rejected, the volume-stopping deploy drops the site for about 30 seconds and a second deploy would repeat that; a loud failure lets a person decide.
- Expose a count on `/health`: rejected, a count of customers' sign-ins does not belong on a public page.
- Compare against a stored count in the workflow: rejected, it needs state outside the run for no extra safety.
- Alert from server logs on "unknown refresh token": useful but separate and noisier; left for a follow-up.

## Files

- `scripts/mcp-oauth.js`
- `scripts/check-signins-survived.js` (new)
- `.github/workflows/deploy-railway.yml`
- `tests/check-signins-survived.test.js` (new)
- `tests/mcp-oauth.test.js`
- `package.json` (test chain, `files` list)

## Detailed Implementation Plan

1. In `storeStatus`, count unexpired entries of `store.refreshTokens` and return `hasSignIns: count > 0` next to the existing fields; keep `checks.oauthStore` informational (no degraded flag).
2. Write `scripts/check-signins-survived.js <before.json> <after.json>`; read both with `JSON.parse`; treat unreadable or missing `before` as "no baseline" and pass; print the verdict; exit 1 only on yes to no.
3. In the workflow, add a step before the Railway deploy: `curl -fsS "$RAILWAY_HEALTHCHECK_URL" -o before-health.json || echo '{}' > before-health.json`. Add a step after "Verify deployment health": fetch `after-health.json` and run the script; on failure send the Slack message "Deploy finished but saved connector sign-ins dropped to zero" and exit 1.
4. Add both test files to the `npm test` chain and the new script to `package.json` `files`; bump the three file-count ceilings by 1.
5. Verify by running the script against two fixture pairs and checking live `/health` shows `hasSignIns` after the next daily deploy.

## Accepted trade-offs

- The guard cannot stop the wipe, only make it loud within the run; a person decides on a rollback.
- Baseline is missing for the first deploy that ships this (the old build has no field), so that run cannot fail on it.
