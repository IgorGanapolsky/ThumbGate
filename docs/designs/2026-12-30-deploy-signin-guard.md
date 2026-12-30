# Deploy sign-in guard

## Problem

On 2026-12-24 a site update left the connector's saved sign-ins empty. People were signed out for about 20 hours and nothing alerted, because the deploy only checks that the site answers with the right build. Saved sign-ins live in `scripts/mcp-oauth.js` and are written to a file on the Railway volume. A deploy stops the old container before the new one starts (the site drops for about 30 seconds), so a deploy that cannot read that file starts with an empty store. `/health` reports whether the file is durable and writable (`checks.oauthStore`), but not whether any sign-in exists. The root cause of the 24 December wipe is not proven (volume not mounted, a rotated key or an unreadable file are all possible), so the guard checks the outcome, not one cause.

Goals: make a deploy that loses all saved sign-ins fail loudly the same day, and fail on a store that is not durable. Non-goals: rollback, alerting from server logs on refused renewals, changing token lifetimes.

## Plan

1. `storeStatus` in `scripts/mcp-oauth.js` adds one field, `hasSignIns` (`sessionCounts(store).activeRefreshTokens > 0`, called in the same file). It is a yes/no, not a count.
2. A new script `scripts/check-signins-survived.js <before.json> <after.json>` prints one sentence on stdout and exits as the first matching row of this table says. `hasSignIns true` means strictly `=== true`; reads use safe access, so a valid after file without `checks.oauthStore` counts as "not true" and "not durable". An unreadable file (missing, a directory, not valid JSON) is treated as absent.

   | # | Condition | Exit | stdout (one line, newline-terminated) |
   |---|---|---|---|
   | 1 | before has `hasSignIns` true and the after file is absent | 1 | Saved sign-ins existed before the deploy and the after-deploy health could not be read. |
   | 2 | before has `hasSignIns` true and after `hasSignIns` is not true | 1 | Saved sign-ins existed before the deploy and are gone now. |
   | 3 | the after file is present and `checks.oauthStore.persistent` is not true or `lastSaveError` is set | 1 | The sign-in store is not durable or failed its last save. |
   | 4 | before absent or without the field (and rows 1 to 3 did not match) | 0 | `::warning::No baseline to compare (older build or unreachable site); durability was checked only if the after file was readable.` |
   | 5 | everything else | 0 | No saved sign-ins were lost in the deploy. |

   An absent after file with a before that is false or absent matches row 4, not row 3 (row 3 requires a present after file).
3. `.github/workflows/deploy-railway.yml`, in the `deploy` job, both new steps carrying `if: steps.railway-config.outputs.enabled == 'true'`, with no `continue-on-error` and no Slack step (a failed run already notifies, as the other deploy failures do):
   - `id: signin-baseline`, immediately before "Deploy to Railway": `curl -fsS --connect-timeout "${RAILWAY_HEALTHCHECK_CONNECT_TIMEOUT_SECONDS:-5}" --max-time "${RAILWAY_HEALTHCHECK_MAX_TIME_SECONDS:-20}" "$RAILWAY_HEALTHCHECK_URL" -o before-health.json || echo '{}' > before-health.json` (files in the job's working directory).
   - The existing "Verify deployment health" step runs `cp "$RESPONSE_FILE" after-health.json` inside its `break` branch, the iteration whose build SHA matched.
   - `id: signin-guard`, the LAST step of the job, after every other verification step, so a failure here never skips another check: `node scripts/check-signins-survived.js before-health.json after-health.json`.
   The step's non-zero exit fails the run. If the script itself crashes it also exits non-zero and fails the run, deliberately.
4. Tests: `tests/check-signins-survived.test.js` runs the script on temp-dir fixtures and asserts exit code and stdout for: yes to yes, no to no, no to yes (all row 5); yes to no (row 2); before file missing, a directory, `not json`, or `{}` (row 4 when the after file is fine); after file missing with before true (row 1); after file `not json` with before true and `persistent` false (row 1 wins); after `persistent` false with before absent (row 3); after `lastSaveError` set (row 3); row 2 beating row 3 when both apply. `tests/mcp-oauth-flow.test.js` changes the `storeStatus` deepEqual at line 160 to `{ persistent: false, lastSaveError: null, unsaved: false, hasSignIns: false }` and adds cases built with `createStore()` plus `store.refreshTokens.set(id, { expiresAt })` for a future (true) and a past (false) expiry. `tests/deployment.test.js` is unchanged: the new steps use no `continue-on-error`, so its check on the health step's slice still holds; run it. There is no workflow dry run, because every step is gated on a real deploy and a manual run would ship production.
5. Housekeeping: add `"test:check-signins-survived": "node --test tests/check-signins-survived.test.js"` to `package.json` scripts and append `&& npm run test:check-signins-survived` to the `test` chain; list `scripts/check-signins-survived.js` in `package.json` `files`. The package budget is receipt-based (`tests/package-budget/base.json` plus `tests/package-budget/receipts/*.json`): after the code is written, run `node tests/helpers/package-budget.js receipt --reason "<reason>"` and commit the file it creates with the name and measured `files` and `bytes` it chooses (it measures the whole branch's packed growth, including the `mcp-oauth.js` and `package.json` edits). Run `tests/test-suite-parity.test.js`, `tests/packed-cli-require-closure.test.js`, `tests/package-budget.test.js`, `tests/budget-enforcer.test.js` and `tests/deployment.test.js`.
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
- `tests/package-budget/receipts/` (one new receipt file, name chosen by the helper)
- `package.json`

## Detailed Implementation Plan

1. In `storeStatus`, call `sessionCounts(store).activeRefreshTokens > 0` and return it as `hasSignIns` beside the existing fields; no ok or degraded flag.
2. Write the script to the table in Plan 2.
3. Edit the workflow exactly as in Plan 3.
4. Write the tests in Plan 4.
5. Do the housekeeping in Plan 5.

## Accepted trade-offs

- The guard cannot stop a wipe, only fail the run; a person decides on a rollback. There is no separate Slack message: a failed run is already the alert path, and the last-step placement keeps every other check running.
- Partial loss (many sessions gone, a few left) passes, because only zero is detected.
- The first deploy that ships this has no baseline (the old build has no field), so that run only checks durability.
- If the last refresh token happens to expire between the two reads the guard fires without a wipe; the Slack message says which case fired, so a person can tell.
- The baseline is whatever the live site reports when the step runs, which can be earlier than the new build going live if the deploy was queued.
- One yes/no bit on public `/health` is accepted.

<!-- design-review
verdict: GO
doc_sha256: 3d5d8a21dc8c130fbe762295a802bb57a1bb1c31be7a24ebffe399e4820c09e9
author_run: session_01XTbxEWBPsypLQGpvQ7gwjh
stamped_at: 2026-12-30T03:17:11Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-30-deploy-signin-guard/comprehension.md
report_sha256 comprehension: 390b645ec54c2ad5685bfd5aa48091c83c4d40c3dfe5e15d109fefb62bf68f40
review adversarial: docs/designs/reviews/2026-12-30-deploy-signin-guard/adversarial.md
report_sha256 adversarial: 5719b48ac9ead4b95caf09ecc45a19c8c672e07c7be0f8d0492891f2ff705dd1
review readiness: docs/designs/reviews/2026-12-30-deploy-signin-guard/readiness.md
report_sha256 readiness: da6d9ab25c2b13611f35e7192e7a3ddc028416cad461e7b9a07e581ee2a9779c
-->
