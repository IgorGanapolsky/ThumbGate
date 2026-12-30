# Deploy sign-in guard

## Problem

On 2026-12-24 a site update left the connector's saved sign-ins empty. People were signed out for about 20 hours and nothing alerted, because the deploy only checks that the site answers with the right build. Saved sign-ins live in `scripts/mcp-oauth.js` and are written to a file on the Railway volume. A deploy stops the old container before the new one starts (the site drops for about 30 seconds), so a deploy that cannot read that file starts with an empty store. `/health` reports whether the file is durable and writable (`checks.oauthStore`), but not whether any sign-in exists. The root cause of the 24 December wipe is not proven (volume not mounted, a rotated key or an unreadable file are all possible), so the guard checks the outcome, not one cause.

Goals: make a deploy that loses all saved sign-ins fail loudly the same day, and fail on a store that is not durable. Non-goals: rollback, alerting from server logs on refused renewals, changing token lifetimes.

## Plan

1. `storeStatus` in `scripts/mcp-oauth.js` adds one field, `hasSignIns` (true when at least one unexpired refresh token exists, reusing the count logic in `sessionCounts`). It is a yes/no, not a count.
2. A new script `scripts/check-signins-survived.js <before.json> <after.json>` exits 1 in three cases and prints one plain sentence for every case: (a) before says `hasSignIns` true and after says it is not true; (b) before says true and the after file is missing or not valid JSON (fail closed); (c) the after file has `checks.oauthStore.persistent` not true or a `lastSaveError` set (no baseline needed). It exits 0 otherwise, including when the before file is missing, unreadable or lacks the field (an older build), and in that case prints a `::warning::` line so the skipped comparison is visible.
3. `.github/workflows/deploy-railway.yml`, all new steps in the `deploy` job, all carrying `if: steps.railway-config.outputs.enabled == 'true'` (plus the conditions below):
   - `id: signin-baseline`, placed immediately before "Deploy to Railway": `curl -fsS --connect-timeout "${RAILWAY_HEALTHCHECK_CONNECT_TIMEOUT_SECONDS:-5}" --max-time "${RAILWAY_HEALTHCHECK_MAX_TIME_SECONDS:-20}" "$RAILWAY_HEALTHCHECK_URL" -o before-health.json || echo '{}' > before-health.json` (files in the job's working directory).
   - The existing "Verify deployment health" step copies its retried response file to `after-health.json` when the build SHA matches.
   - `id: signin-guard`, placed right after "Verify deployment health", default `success()` condition (skipped if that step failed), `continue-on-error: true`: runs `node scripts/check-signins-survived.js before-health.json after-health.json`. The script prints its one sentence and also writes it to `guard-message.txt`.
   - `id: signin-slack`, after the npm ownership step: `if: always() && steps.signin-guard.outcome == 'failure' && steps.railway-config.outputs.enabled == 'true'`. It copies the "Announce urgent deploy" pattern (webhook prefix check, `continue-on-error`, `curl ... || true`, the same `jq` escaping) and posts the fixed prefix "Deploy finished but saved connector sign-ins are gone or not durable:", then the text of `guard-message.txt`, then the run URL.
   - `id: signin-fail`, the last step of the job, same `if`: runs `exit 1`, so the run fails whether or not Slack answered or the webhook is unset.
   The later authenticated-behavior and npm ownership checks still run because the guard is `continue-on-error`. The "Capture Railway diagnostics" step, which uses `failure()`, does not fire for a guard-only failure; accepted.
4. Tests: `tests/check-signins-survived.test.js` covers yes to yes, yes to no, no to no, no to yes, before missing, before unreadable, after missing, after malformed, and the persistent false case, asserting these literal sentences: "Saved sign-ins survived the deploy.", "No baseline to compare (older build or unreachable site); checked durability only." (also emitted as a `::warning::` line on stdout), "Saved sign-ins existed before the deploy and are gone now.", "Saved sign-ins existed before the deploy and the after-deploy health could not be read.", "The sign-in store is not durable or failed its last save." `tests/mcp-oauth-flow.test.js` (its existing `storeStatus` deepEqual at line 160 changes) gets cases with and without a refresh token. There is no workflow dry run: the Slack and failing steps are covered by the script tests plus a one-time review of the workflow text, because every step is gated on a real deploy and a manual run would ship production.
5. Housekeeping: add `test:check-signins-survived` to the `test` chain in `package.json` (appended with ` && `), list the script in `package.json` `files`, and add 1 (with a dated history comment, as the existing lines do) to `BASELINE_FILE_COUNT` in `tests/public-bundle-ratchet.test.js`, `CEILING` in `tests/public-core-boundary.test.js` and the `manifest.fileCount <=` line in `tests/package-boundary.test.js`; the script is a few KB, well inside the existing byte ceilings. Run `tests/test-suite-parity.test.js` and `tests/packed-cli-require-closure.test.js`.
6. Post-merge check (not part of the change): after the next daily deploy, read `/health` for `hasSignIns` and read the guard step's output.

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

1. In `storeStatus`, count unexpired entries of `store.refreshTokens` (as `sessionCounts` does) and return `hasSignIns: count > 0` beside the existing fields; no ok or degraded flag.
2. Write the script with `JSON.parse` on both files inside try blocks; return the three failing outcomes and the literal sentences from Plan 4; pass otherwise.
3. Edit the workflow exactly as in Plan 3, with the step ids and `if:` expressions given there.
4. Write the tests named in Plan 4.
5. Do the housekeeping in Plan 5.

## Accepted trade-offs

- The guard cannot stop a wipe, only make it loud within the run; a person decides on a rollback.
- Partial loss (many sessions gone, a few left) passes, because only zero is detected.
- The first deploy that ships this has no baseline (the old build has no field), so that run only checks durability.
- If the last refresh token happens to expire between the two reads the guard fires without a wipe; the Slack message says which case fired, so a person can tell.
- The baseline is whatever the live site reports when the step runs, which can be earlier than the new build going live if the deploy was queued.
- One yes/no bit on public `/health` is accepted.
