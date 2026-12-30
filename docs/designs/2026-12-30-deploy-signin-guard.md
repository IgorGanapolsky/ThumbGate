# Deploy sign-in guard

## Problem

On 2026-12-24 a site update left the connector's saved sign-ins empty. People were signed out for about 20 hours and nothing alerted, because the deploy only checks that the site answers with the right build. Saved sign-ins live in `scripts/mcp-oauth.js` and are written to a file on the Railway volume. A deploy stops the old container before the new one starts (the site drops for about 30 seconds), so a deploy that cannot read that file starts with an empty store. `/health` reports whether the file is durable and writable (`checks.oauthStore`), but not whether any sign-in exists. The root cause of the 24 December wipe is not proven (volume not mounted, a rotated key or an unreadable file are all possible), so the guard checks the outcome, not one cause.

Goals: make a deploy that loses all saved sign-ins fail loudly the same day, and fail on a store that is not durable. Non-goals: rollback, alerting from server logs on refused renewals, changing token lifetimes.

## Plan

1. `storeStatus` in `scripts/mcp-oauth.js` adds one field, `hasSignIns` (true when at least one unexpired refresh token exists, reusing the count logic in `sessionCounts`). It is a yes/no, not a count.
2. A new script `scripts/check-signins-survived.js <before.json> <after.json>` exits 1 in three cases and prints one plain sentence for every case: (a) before says `hasSignIns` true and after says it is not true; (b) before says true and the after file is missing or not valid JSON (fail closed); (c) the after file has `checks.oauthStore.persistent` not true or a `lastSaveError` set (no baseline needed). It exits 0 otherwise, including when the before file is missing, unreadable or lacks the field (an older build), and in that case prints a `::warning::` line so the skipped comparison is visible.
3. `.github/workflows/deploy-railway.yml`: a step before the Railway deploy runs `curl -fsS "$RAILWAY_HEALTHCHECK_URL" -o before-health.json || echo '{}' > before-health.json`. The existing "Verify deployment health" step already loops with retries into a response file; it also copies that file to `after-health.json` when the build SHA matches. A new step after it runs the script with `continue-on-error: true`, so the later authenticated-behavior and npm ownership checks still run. Both new steps carry `if: steps.railway-config.outputs.enabled == 'true'`. When the guard fails, a Slack step copies the existing "Announce urgent deploy" pattern (webhook prefix check, `continue-on-error`, `curl ... || true`) and posts "Deploy finished but saved connector sign-ins are gone or not durable". A last step fails the run when the guard step failed, whether or not Slack answered or the webhook is unset.
4. Tests: `tests/check-signins-survived.test.js` covers yes to yes, yes to no, no to no, no to yes, before missing, before unreadable, after missing, after malformed, and the persistent false case. `tests/mcp-oauth-flow.test.js` (its existing `storeStatus` deepEqual at line 160 changes) gets cases with and without a refresh token. A `workflow_dispatch` dry run uses fixture files with `hasSignIns` true before and false after to prove the Slack post and the failing step.
5. Housekeeping: add the test to the `npm test` chain and the script to `package.json` `files`, and add 1 to the file-count ceilings in `tests/package-boundary.test.js`, `tests/public-bundle-ratchet.test.js` and `tests/public-core-boundary.test.js` for the one new shipped file.

## Alternatives

- Roll back automatically when sign-ins drop to zero: rejected, a second deploy repeats the 30-second outage and a person should choose.
- Expose a count on `/health`: rejected, a count of customers' sign-ins does not belong on a public page. A yes/no still tells anyone whether the service has any users; accepted.
- Operator-only endpoint or `railway run` to read a real count: more precise (it would catch partial loss) but needs a secret and a new route; left for a follow-up.
- Compare against a stored count in the workflow: rejected, it needs state outside the run.
- Alert from server logs on "unknown refresh token": useful but separate and noisier; follow-up.

## Files

- `scripts/mcp-oauth.js`
- `scripts/check-signins-survived.js` (new)
- `.github/workflows/deploy-railway.yml`
- `tests/check-signins-survived.test.js` (new)
- `tests/mcp-oauth-flow.test.js`
- `tests/package-boundary.test.js`
- `tests/public-bundle-ratchet.test.js`
- `tests/public-core-boundary.test.js`
- `package.json`

## Detailed Implementation Plan

1. In `storeStatus`, count unexpired entries of `store.refreshTokens` (as `sessionCounts` does) and return `hasSignIns: count > 0` beside the existing fields. Keep `checks.oauthStore` informational: no ok or degraded flag.
2. Write the script with `JSON.parse` on both files inside try blocks; return the three failing outcomes above and pass in every other case.
3. Edit the workflow as in Plan 3, keeping the new steps next to "Verify deployment health" and the final failing step last in the job.
4. Write the tests named in Plan 4; the dry run is a one-off manual `workflow_dispatch` check recorded in the PR.
5. Bump the ceilings and the `files` list; run `tests/test-suite-parity.test.js` and `tests/packed-cli-require-closure.test.js`.
6. After the next daily deploy, read `/health` and confirm `hasSignIns` is present, and read the guard step's output.

## Accepted trade-offs

- The guard cannot stop a wipe, only make it loud within the run; a person decides on a rollback.
- Partial loss (many sessions gone, a few left) passes, because only zero is detected.
- The first deploy that ships this has no baseline (the old build has no field), so that run only checks durability.
- If the last refresh token happens to expire between the two reads the guard fires without a wipe; the Slack message says which case fired, so a person can tell.
- The baseline is whatever the live site reports when the step runs, which can be earlier than the new build going live if the deploy was queued.
- One yes/no bit on public `/health` is accepted.
