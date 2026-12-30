# Deploy sign-in guard

## Problem

On 2026-12-24 a site update left the connector's saved sign-ins empty. People were signed out for about 20 hours and nothing alerted, because the deploy only checks that the site answers with the right build. Saved sign-ins live in `scripts/mcp-oauth.js` and are written to a file on the Railway volume. A deploy stops the old container before the new one starts (the site drops for about 30 seconds), so a deploy that cannot read that file starts with an empty store. `/health` reports whether the file is durable and writable (`checks.oauthStore`), but not whether any sign-in exists. The root cause of the 24 December wipe is not proven (volume not mounted, a rotated key or an unreadable file are all possible), so the guard checks the outcome, not one cause.

Goals: make a deploy that loses all saved sign-ins fail loudly the same day, and fail on a store that is not durable. Non-goals: rollback, alerting from server logs on refused renewals, changing token lifetimes.

## Plan

1. `storeStatus` in `scripts/mcp-oauth.js` adds one field, `hasSignIns` (`sessionCounts(store).activeRefreshTokens > 0`, called in the same file). It is a yes/no, not a count.
2. A new script `scripts/check-signins-survived.js <before.json> <after.json>` evaluates these rules in order; the first that matches decides the exit code and the sentence. It prints the sentence on stdout and writes the same sentence to `guard-message.txt` in the current directory on every run (pass, warn or fail). If it crashes, it exits non-zero with no file.

   | # | Condition | Exit | Sentence |
   |---|---|---|---|
   | 1 | after file missing or not valid JSON, and before has `hasSignIns` true | 1 | Saved sign-ins existed before the deploy and the after-deploy health could not be read. |
   | 2 | before `hasSignIns` true and after `hasSignIns` not true | 1 | Saved sign-ins existed before the deploy and are gone now. |
   | 3 | after `checks.oauthStore.persistent` not true, or `lastSaveError` set (this applies even with no baseline) | 1 | The sign-in store is not durable or failed its last save. |
   | 4 | before missing, unreadable, or without the field | 0 | No baseline to compare (older build or unreachable site); checked durability only. Also printed as a `::warning::` line. |
   | 5 | everything else (yes to yes, no to no, no to yes) | 0 | No saved sign-ins were lost in the deploy. |

   A missing after file with a before that is false or absent falls to rule 4 or 5 as above (the verify step already proved the site answers).
3. `.github/workflows/deploy-railway.yml`, all new steps in the `deploy` job, all carrying `if: steps.railway-config.outputs.enabled == 'true'` (plus the conditions below):
   - `id: signin-baseline`, placed immediately before "Deploy to Railway": `curl -fsS --connect-timeout "${RAILWAY_HEALTHCHECK_CONNECT_TIMEOUT_SECONDS:-5}" --max-time "${RAILWAY_HEALTHCHECK_MAX_TIME_SECONDS:-20}" "$RAILWAY_HEALTHCHECK_URL" -o before-health.json || echo '{}' > before-health.json` (files in the job's working directory).
   - The existing "Verify deployment health" step runs `cp "$RESPONSE_FILE" after-health.json` inside its `break` branch (the iteration whose build SHA matched).
   - `id: signin-guard`, placed right after "Verify deployment health", default `success()` condition (skipped if that step failed), `continue-on-error: true`: runs `node scripts/check-signins-survived.js before-health.json after-health.json`. The script writes `guard-message.txt` as in Plan 2.
   - `id: signin-slack`, after the npm ownership step: `if: always() && steps.signin-guard.outcome == 'failure' && steps.railway-config.outputs.enabled == 'true'`. It copies the "Announce urgent deploy" pattern (webhook prefix check, `continue-on-error`, `curl ... || true`, the same `jq` escaping) and posts the fixed prefix "Deploy finished but saved connector sign-ins are gone or not durable:", then the text of `guard-message.txt` (or, if that file is absent because the script crashed, the fixed text "the guard script crashed"), then the run URL. Its `env` (`SLACK_WEBHOOK`, `RUN_URL`) is copied from the Announce step.
   - `id: signin-fail`, the last step of the job, same `if`: runs `exit 1`, so the run fails whether or not Slack answered or the webhook is unset.
   The later authenticated-behavior and npm ownership checks still run because the guard is `continue-on-error`. The "Capture Railway diagnostics" step, which uses `failure()`, does not fire for a guard-only failure; accepted.
4. Tests: `tests/check-signins-survived.test.js` runs the script against temp-dir fixtures, one per row of the rule table plus: yes to yes and no to no (rule 5, "No saved sign-ins were lost in the deploy."), no to yes (rule 5), before file missing (rule 4), before file is a directory so it is unreadable (rule 4), after file missing with before true (rule 1), after file `not json` with before true (rule 1), after `persistent` false (rule 3), and rule 2 taking precedence over rule 3 when both apply. Each case asserts exit code, stdout and `guard-message.txt`. `tests/mcp-oauth-flow.test.js` changes the `storeStatus` deepEqual at line 160 to `{ persistent: false, lastSaveError: null, unsaved: false, hasSignIns: false }` and adds a case that sets one refresh token with a future `expiresAt` (true) and one with a past `expiresAt` (false). There is no workflow dry run: the Slack and failing steps are covered by the script tests plus a one-time review of the workflow text, because every step is gated on a real deploy and a manual run would ship production.
5. Housekeeping: add `"test:check-signins-survived": "node --test tests/check-signins-survived.test.js"` to `package.json` scripts and append `&& npm run test:check-signins-survived` to the `test` chain; list `scripts/check-signins-survived.js` in `package.json` `files`. The package budget is now receipt-based (`tests/package-budget/base.json` plus `tests/package-budget/receipts/*.json`), so do not edit the three ceiling tests: add one new receipt `tests/package-budget/receipts/2026-12-30-check-signins-survived-script.json` with `files` 1, `bytes` set to the script's measured byte size, and a reason of at least the minimum length, using `node tests/helpers/package-budget.js receipt --reason "..."`. Run `tests/test-suite-parity.test.js`, `tests/packed-cli-require-closure.test.js`, `tests/package-budget.test.js` and `tests/budget-enforcer.test.js`.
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
- `tests/package-budget/receipts/2026-12-30-check-signins-survived-script.json` (new)
- `package.json`

## Detailed Implementation Plan

1. In `storeStatus`, call `sessionCounts(store).activeRefreshTokens > 0` and return it as `hasSignIns` beside the existing fields; no ok or degraded flag.
2. Write the script with `JSON.parse` on both files inside try blocks; return the three failing outcomes and the literal sentences from Plan 4; pass otherwise.
3. Edit the workflow exactly as in Plan 3, with the step ids and `if:` expressions given there.
4. Write the tests named in Plan 4.
5. Do the housekeeping in Plan 5 (package.json and the receipt).

## Accepted trade-offs

- The guard cannot stop a wipe, only make it loud within the run; a person decides on a rollback.
- Partial loss (many sessions gone, a few left) passes, because only zero is detected.
- The first deploy that ships this has no baseline (the old build has no field), so that run only checks durability.
- If the last refresh token happens to expire between the two reads the guard fires without a wipe; the Slack message says which case fired, so a person can tell.
- The baseline is whatever the live site reports when the step runs, which can be earlier than the new build going live if the deploy was queued.
- One yes/no bit on public `/health` is accepted.
