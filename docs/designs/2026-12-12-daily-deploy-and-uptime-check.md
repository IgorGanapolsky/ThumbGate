# Change: deploy production once a day at a quiet hour, and check uptime every 5 minutes

Status: revised 2026-12-12 after review round 2. Round 1 adversarial found a Blocker (the deploy receipt workflow would post "not required" receipts on held dispatches; fixed in Plan step 6); round 2 found no Blocker and five Majors, resolved here (held dispatches no longer share the queue, the retry slot is dropped, non-main dispatch is held, the hygiene audit keeps its window, the alert path has a test switch). Base: `main` at `31bd553`. Owner instruction, 2026-12-12 2:34 PM ET: "Do both" (batch deploys to one a day at a quiet hour with an uptime alert now; move the data off the volume later, in a separate design).

## Problem

- `thumbgate.ai` answered 502 from 2:29:12 to 2:29:40 PM ET on 2026-12-12 during Railway deployment `f1f12f78`. The production service mounts a volume at `/data`, so Railway stops the old container before the new one listens. Every deploy can open such a gap; `overlapSeconds` in `railway.json` cannot help while the volume is attached.
- Production changes only through `.github/workflows/deploy-railway.yml` (`railway up`); the Railway service has no Git source. On 2026-12-12 that workflow ran 17 times between 10:22 AM and 2:28 PM ET: 4 hourly schedule runs (`17 * * * *`) and 13 `workflow_dispatch` runs that agents started after merges. Twelve Railway deployments followed, each a chance of a gap during business hours.
- Agents dispatch because `CLAUDE.md` ("Deployment Verification Gate") and `docs/ops/ship-pipeline.md` tell them to see a merge live before saying "deployed", and nothing in the workflow distinguishes an urgent dispatch from a routine one.
- Nothing watches the public site. The server's own owner alerts run inside the same container (`scripts/owner-admin.js`, every 15 minutes) and cannot report that container being down.

Request volume by hour (Railway http logs for the last 7 days, median requests per hour, ET): 1 AM 76, 2 AM 93, 11 PM 77, noon 613, 3 PM 575.

## Goals and non-goals

- Goal: at most one routine production deploy a day, at 07:17 UTC (2:17 AM EST, 3:17 AM EDT), shipping the head of `main`.
- Goal: a manual dispatch deploys only when it runs on `main`, is marked urgent, gives a reason, and production does not already serve `main`; any other dispatch does nothing, posts no receipt, and says when the next deploy runs. A dispatch that is not urgent, has an empty reason or runs on another branch also never enters the deploy queue, so it cannot cancel a pending deploy. Every urgent deploy is announced in Slack with its reason.
- Goal: an outside check of `https://thumbgate.ai/health` and `https://thumbgate.ai/` every 5 minutes that alerts the owner once when the site goes down and once when it recovers, with a test switch that proves both alert channels deliver.
- Non-goal: removing the volume, adding a proxy or database, or changing app, billing, checkout or auth code (separate design; it adds Railway cost).
- Non-goal: a one-minute alert. GitHub cron runs at most every 5 minutes and often starts late; the honest alert delay is about 5 to 15 minutes.

## How the current pipeline decides to deploy (for readers new to it)

`deploy-railway.yml` step `deploy-scope` runs `scripts/deploy-scope.sh`, which sets one value, spelled `SHOULD_DEPLOY` in the script, `should_deploy` as the step output and `shouldDeploy` in the uploaded `deploy-scope` artifact (`deploy-scope.json`), plus a `scopeReason` and `previousDeployedSha` (the build production served before the run, read from `/health`). The next step, `railway-config`, sets its output `enabled=false` when `should_deploy` is not `true`, and every step that touches Railway is gated on `steps.railway-config.outputs.enabled == 'true'`. The whole workflow sits in one concurrency group `deploy-railway` (`cancel-in-progress: false`), in which GitHub keeps one running and one pending run and cancels an older pending run when a newer one queues. After the workflow ends, two workflows run on `workflow_run` for `main`: `deploy-verify.yml` (skips its verify job when `shouldDeploy` is `false`) and `verify-deploy-comment.yml` (posts a deploy receipt on every PR merged since `previousDeployedSha`; it stays quiet only for the scope reasons it lists by name, and posts a failure comment for any run that did not conclude `success`).

Recent Railway timing: deployment `f1f12f78` was created at 19:28:50Z and reached SUCCESS at 19:29:19Z, and the 12 deployments on 2026-12-12 each replaced the previous one within minutes, so the 40 to 60 minute holds described in the workflow header (late November) are not happening now.

## Plan

1. `deploy-railway.yml` trigger: `schedule` cron becomes `17 7 * * *`. `workflow_dispatch` gains two inputs: `urgent` (boolean, default `false`) and `reason` (string, default empty). Header comment rewritten to the daily schedule and the urgent rule.
2. `deploy-railway.yml` concurrency: `group: ${{ (github.event_name == 'workflow_dispatch' && (inputs.urgent != true || inputs.reason == '' || github.ref != 'refs/heads/main')) && format('deploy-railway-held-{0}', github.run_id) || 'deploy-railway' }}`. A dispatch that will be held for not being urgent, having an empty reason or running off `main` gets a group of its own, so it can never replace a pending scheduled or urgent run and is never cancelled itself (no false failure comment). Scheduled runs and complete urgent dispatches share `deploy-railway` as today. Two holds are only known inside the job and still queue: a reason made only of spaces, and production already at HEAD; both are rare and accepted.
3. `deploy-railway.yml` step `recent-submit` (still schedule-only): its run query drops the `event=schedule` filter, so an urgent dispatch that uploaded the same commit in the last 3 hours also counts and the night run does not re-upload it. Only runs whose "Deploy to Railway" step succeeded count, so a held dispatch (that step skipped) never does.
4. `deploy-railway.yml` step `deploy-scope` passes `DISPATCH_URGENT: ${{ inputs.urgent }}`, `DISPATCH_REASON: ${{ inputs.reason }}` and `DISPATCH_REF: ${{ github.ref }}` through `env:` (never interpolated into the script). On `schedule` the inputs render as empty strings and are not read.
5. `scripts/deploy-scope.sh`, `workflow_dispatch` branch (variables read as `${NAME:-}` because the script runs with `set -u`). The reason is cleaned first: CR and LF become spaces, leading and trailing spaces are trimmed, and it is cut to 200 characters (`cut -c1-200` under a UTF-8 locale). This cleaned reason is what the artifact and Slack carry. Only when it is printed in a `::notice::` line is `%` additionally written as `%25`, so it cannot start a workflow command. Then, in order:
   - `DISPATCH_REF` set and not `refs/heads/main`: hold, `SCOPE_REASON=dispatch_not_main`.
   - `DISPATCH_URGENT` not the string `true`, or the cleaned reason blank: hold, `SCOPE_REASON=dispatch_not_urgent`.
   - Production `/health` `buildSha` equals `HEAD_SHA`: hold, `SCOPE_REASON=dispatch_prod_at_head`.
   - Otherwise deploy, `SCOPE_REASON=workflow_dispatch`, with a notice that shows the reason and says the deploy ships all of `main`.
   Every hold prints a notice: "Held (<reason>). main ships in the daily deploy at 07:17 UTC (2:17 AM EST / 3:17 AM EDT). For an urgent fix: gh workflow run deploy-railway.yml -f urgent=true -f reason=...". `DEPLOYED_SHA` is read in every case. The JSON artifact gains `dispatchUrgent` (boolean) and `dispatchReason` (cleaned string or null); on schedule and push runs they are `false` and `null`.
6. `verify-deploy-comment.yml` step `find-pr`: `dispatch_not_urgent`, `dispatch_not_main` and `dispatch_prod_at_head` join the two quiet reasons (no receipt, no "not required" comment; `dispatch_not_main` runs do not trigger this workflow anyway because of `branches: [main]`, it is listed for safety). Its range cap `head -n 50` becomes `head -n 300`, matching its `fetch-depth: 300` checkout, because a daily batch can exceed 50 merges (13 merges in 4 hours on 2026-12-12). Header comments say "daily schedule" instead of "hourly". `deploy-verify.yml` needs no logic change; its header comments say "daily".
7. `deploy-railway.yml` new step "Announce urgent deploy", directly after "Deploy to Railway" and before "Cancel superseded Railway deploys", with `if: success() && github.event_name == 'workflow_dispatch' && steps.railway-config.outputs.enabled == 'true'` (so it only announces a deploy that was uploaded), `continue-on-error: true`: posts one Slack line to `SLACK_WEBHOOK: ${{ secrets.SLACK_ALERTS_WEBHOOK_URL }}` (as `slack-compact-alerts.yml` reads it; skipped unless it is a `https://hooks.slack.com/` URL): "Urgent production deploy of <short sha> by <actor>: <cleaned reason> <run url>". The cleaned reason is read with `node` from the local `deploy-scope.json` written earlier in the same job (no download); `&`, `<` and `>` are escaped as in `slack-compact-alerts.yml` (so `<!channel>` cannot ping a channel) and the JSON is built with `jq`. `curl --max-time 10`.
8. New `scripts/uptime-check.sh` and `.github/workflows/uptime-check.yml`. The workflow (`name: Uptime check`): `schedule: '3-59/5 * * * *'` (offset from the congested `*/5` marks) plus `workflow_dispatch` with input `test_alert` (boolean); `permissions: contents: read`; `concurrency: uptime-check`, `cancel-in-progress: false`; `timeout-minutes: 6`. Steps: sparse checkout of `scripts/uptime-check.sh` only (`actions/checkout` at the pin the other workflows use, `sparse-checkout: scripts/uptime-check.sh`, `sparse-checkout-cone-mode: false`); restore state with `actions/cache/restore` (pin `55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0`, as in `netlify-visual-check.yml`) (path `.uptime-state`, key `uptime-state-${{ github.run_id }}-${{ github.run_attempt }}`, `restore-keys: uptime-state-`, which picks the newest saved state from any earlier run, scheduled or dispatched); run the script; save with `actions/cache/save` (same pin) under the same key, `if: ${{ !cancelled() && steps.check.outputs.state != '' }}`. The workflow maps `SLACK_WEBHOOK: ${{ secrets.SLACK_ALERTS_WEBHOOK_URL || vars.SLACK_ALERTS_WEBHOOK_URL }}`, `RESEND_API_KEY: ${{ secrets.RESEND_API_KEY }}`, `ALERT_TO: ${{ secrets.THUMBGATE_OWNER_EMAILS || vars.THUMBGATE_OWNER_EMAILS }}`, `ALERT_FROM: ${{ secrets.THUMBGATE_TRIAL_EMAIL_FROM || vars.THUMBGATE_TRIAL_EMAIL_FROM }}` and `UPTIME_TEST_ALERT: ${{ inputs.test_alert }}` in the script step's `env:`. The script's interface (all environment variables, so the tests can drive it): `UPTIME_URLS` (space-separated, default `https://thumbgate.ai/health https://thumbgate.ai/`), `UPTIME_STATE_FILE` (default `.uptime-state/state`), `UPTIME_ATTEMPTS` (default 3), `UPTIME_RETRY_SECONDS` (default 20), `UPTIME_CURL_MAX_TIME` (default 15), `UPTIME_TEST_ALERT` (`true` for the test switch), `UPTIME_ALLOW_ANY_WEBHOOK` (`1` only in tests, lets the Slack URL be a local server), `SLACK_WEBHOOK`, `RESEND_API_KEY`, `ALERT_TO` (comma-separated, first used), `ALERT_FROM`, and `GITHUB_OUTPUT` / `GITHUB_SERVER_URL` / `GITHUB_REPOSITORY` / `GITHUB_RUN_ID` when present (for the output and a run link). The state file is one line, `<up|down> <start time in ISO 8601 UTC>`, for example `down 2026-12-12T19:29:12Z`; a missing or unreadable file means no state. The script writes `state=up` or `state=down` to `$GITHUB_OUTPUT` when that variable is set, and writes nothing to it on a test alert. It:
   - Probes each URL in its own background loop (each URL retried on its own and stopping at its first 200), `https://thumbgate.ai/health` and `https://thumbgate.ai/` in parallel with `curl -L --max-time 15`, expecting HTTP 200, up to 3 attempts 20 seconds apart each. The site is down when either URL fails all 3 attempts. The attempts span at least 40 seconds, so an outage shorter than about 40 seconds (a normal deploy gap is about 30 seconds) is never reported; an outage is reported for certain only when it lasts longer than the gap between two runs plus about 85 seconds (about 6.5 minutes on schedule, up to 15 or more when GitHub delays runs).
   - Transitions: previous `up` or no state, now down: alert "down" and exit 1. Previous `down`, still down: no message, exit 0. Previous `down`, now up: alert "recovered", exit 0. Previous `up` or no state, now up: nothing.
   - Writes the new state file (`up` or `down` plus its start time; on "still down" the original down start time is kept, so the recovery note can give the outage length) only after the alert attempts, and sets the step output `state`, so a run cut off mid-send saves nothing and the next run alerts again.
   - Alert text (the Slack line is the subject followed by the body on one line): down: subject "thumbgate.ai is DOWN", body naming each failing URL with its last HTTP status (000 for no answer), the time it was first seen down, and the run link. Recovered: subject "thumbgate.ai is back up", body with the down start time and the outage length in minutes, and the run link.
   - Alerts: one Slack line to `SLACK_ALERTS_WEBHOOK_URL` (only a `https://hooks.slack.com/` URL) and one email through the Resend API (`POST https://api.resend.com/emails` with `from`, `to`, `subject`, `text`, bearer `RESEND_API_KEY`) to the first comma-separated address in `THUMBGATE_OWNER_EMAILS` (the format `scripts/bot-detection.js getOwnerEmails` reads), from `THUMBGATE_TRIAL_EMAIL_FROM`. The workflow reads each as `secrets.X || vars.X`, the pattern `deploy-railway.yml` uses for the sender. `SLACK_ALERTS_WEBHOOK_URL` is used by `slack-compact-alerts.yml`, `RESEND_API_KEY` by `deploy-railway.yml`, `THUMBGATE_OWNER_EMAILS` by `revenue-truth-audit.yml`; whether each holds a value cannot be read from here, which is why the test switch exists. The email is skipped with a log line when the sender or recipient is missing. Each send uses `curl --max-time 10`, is logged with its HTTP status, and never stops a normal run. Bodies are built with `jq` from environment values; secrets never appear in `run:` text.
   - `test_alert=true` (dispatch only): sends one message labelled "TEST, the site is fine" through both channels, prints each status, exits 1 if either channel is missing or answers outside 2xx, and does not read or write the state.
   - Exit 1 only on the transition into down (or a failed test), so GitHub's own failed-workflow email is a once-per-outage backstop and the hygiene audit counts one failure per outage.
9. `scripts/ci-cd-hygiene-audit.js` `listRecentRuns`: `gh run list` gets `--status failure --created ">=<cutoff date YYYY-MM-DD>"` and `--limit 1000`. `classifyWorkflowFailures` counts only `conclusion === 'failure'`, so fetching failures only keeps the 7-day window intact however many successful uptime runs there are (the filtered endpoint returns at most 1,000 runs, far above a week of failures). The existing client-side date filter stays.
10. Tests. `tests/ci-cd-hygiene-audit.test.js`: add `uptime-check.yml` to `allowedScheduledWorkflows` with a one-line reason; update the comment that calls the deploy hourly; a case asserting, through `buildReport` with a fake `gh` that records its arguments, that the run listing passes `--status failure` and `--created`. `tests/deployment.test.js`: `runDeployScopeFixture` gains an optional `extraEnv` argument; the existing manual-dispatch assertion (no inputs gives `workflow_dispatch`) and the assertion `/group:\s*deploy-railway/` in the test that checks deploys are serialized are replaced by the new behaviour; dispatch cases for no inputs (`dispatch_not_urgent`), urgent with a reason (deploys, artifact carries the cleaned reason), urgent with a blank reason (held), a reason with a newline and `%` (cleaned), a non-main ref (`dispatch_not_main`), production at head (`dispatch_prod_at_head`); workflow-text tests for cron `17 7 * * *`, both inputs, the conditional concurrency group, the `env:` hand-off, the `recent-submit` query without `event=schedule`, the urgent Slack step, and the existing `deploy:` job layout regex kept passing; `verify-deploy-comment.yml` quiet on the three new reasons and cap 300. New `tests/uptime-check.test.js`, run in CI by appending it to the `test:deployment` script in `package.json` (which `npm test` already chains): runs `scripts/uptime-check.sh` with async `execFile` (the fake servers live in the test process) against a local HTTP server (up) and a closed port (down) with empty secrets, a temp `UPTIME_STATE_FILE`, `UPTIME_ATTEMPTS=1` and `UPTIME_RETRY_SECONDS=0`, and a fake Slack endpoint (a local server, accepted by a test-only `UPTIME_ALLOW_ANY_WEBHOOK=1`) to count messages, and asserts the four transitions, the exit codes and that no state is written on a test alert; the Resend send and a passing `test_alert` cannot be unit-tested (no endpoint override) and are covered by the post-merge test dispatch; plus workflow-text checks (cron, concurrency, cache key with `run_attempt`, save gated on `!cancelled()`, no `${{ secrets` in `run:` lines).
11. Instructions. `CLAUDE.md`: Constants `DEPLOY` line becomes `DEPLOY      = Railway, once a day at 07:17 UTC (2:17 AM EST / 3:17 AM EDT) via deploy-railway.yml; urgent fixes by dispatch with urgent=true`; "Autonomy Directive" wording "merge, and deploy autonomously" becomes "merge autonomously; production deploys once a day"; "Deployment Verification Gate": production deploys once a day at 07:17 UTC (2:17 AM EST / 3:17 AM EDT); after a merge an agent says "merged, ships in the next daily deploy" and says "deployed" only after a deploy run that shipped the commit; urgent dispatch (`gh workflow run deploy-railway.yml -f urgent=true -f reason="..."`, from `main`) is for a broken buyer path, a security fix or data loss, and ships all of `main`. `docs/ops/ship-pipeline.md`: section heading becomes "Production deploys: once a day (2026-12-12)" and its paragraph says the same, and the auto-merge row no longer says the merge job "then dispatches `deploy-railway.yml` if the merge used `GITHUB_TOKEN`" (`ship-gate.yml` says "No per-merge deploy dispatch").

## Alternatives

- Keep hourly deploys and only ask agents to stop dispatching: today's 13 dispatches show instructions alone did not hold; the workflow has to refuse.
- Refuse every dispatch: blocks real hotfixes for up to a day.
- A second "retry" slot (for example 09:17 UTC): when `main` moves after 07:17 it becomes a second routine deploy and a second gap, at the start of the European business day. Rejected; a failed night deploy is visible (failure comment, Slack failure line from `slack-compact-alerts.yml`, uptime check) and an urgent dispatch can re-run it.
- Split `deploy-railway.yml` into a `scope` job without concurrency and a `deploy` job with it: also keeps held dispatches out of the queue, but restructures a protected workflow and its layout tests; the conditional group does the same in one line.
- Rate-limit urgent dispatches (for example one per 6 hours) or require an approver through a GitHub environment: a rate limit blocks a second real hotfix and an approver step stalls fixes at night. The Slack announcement makes urgent use visible instead; a limit can be added later if it is abused.
- Track the uptime state from the previous run's conclusion: conflates a crashed run with "site down", misreads cancelled runs, ignores dispatched runs and makes every down run fail. Rejected for the cache file. A repository variable needs a token with admin rights; an artifact needs a download and unzip step; the cache restores by prefix in one action.
- Inline the uptime logic in the workflow YAML: no checkout needed, but it can only be tested by copying it. Rejected for one script with a sparse checkout and unit tests.
- A one-minute monitor: UptimeRobot or Better Stack need a new account in the owner's name; a Railway cron service or proxy adds paid usage on a Hobby plan already above its included amount; Railway's own monitors are metric thresholds (CPU, memory) on Pro plans only, not HTTP checks; GitHub cron cannot run more often than every 5 minutes. All are left to the owner's later choice.
- Remove the volume so deploys overlap: the real fix for the gap; separate design because it touches 17 on-disk stores and adds Railway cost.

## Risks and mitigations

- A fix merged at 9 AM waits until the next night unless dispatched as urgent. The held-dispatch notice says when it ships.
- A failed night deploy (Railway error, a dropped GitHub run) leaves routine work for the next night unless someone dispatches urgently; the failure comment on the PRs and the Slack failure line make it visible.
- Agents may mark everything urgent. Every urgent deploy is announced in Slack with actor and reason, and the reason is in the artifact.
- The night deploy still causes a gap of about 30 seconds until the volume is removed. 07:17 UTC is 2:17 AM EST (2 AM median 93 requests an hour over the last 7 days, against 613 at noon) and 3:17 AM EDT (3 AM median 185, still under a third of the daytime level); 1 AM (76) and 11 PM (77) are slightly quieter in ET but are the end of the evening in the western US. A gap of about 30 seconds is under the uptime check's 40 second threshold, so it does not alert.
- GitHub can delay or skip scheduled runs, so an outage may be reported 5 to 15 minutes late, or a short outage between runs missed. A GitHub Actions outage stops the uptime check too. Accepted and stated to the owner.
- The cache can be evicted (7 days unused, or the 10 GB repository limit); then the next run has no state and only a down site alerts. A duplicate down alert is possible after eviction; a missed recovery note is accepted.
- A flapping site (up and down on alternate runs) sends an alert pair every 10 minutes or so. Accepted: that is a real problem worth hearing about; a cool-down can be added later.
- Resend may reject the sender; the Slack message and GitHub's failure email still go out. The GitHub email reaches the account that last changed the cron line; who that is after the merge is checked, not assumed.
- Cost: the repository is public, so Actions minutes and cache are free; a run takes about 30 seconds when the site is up and about 70 seconds plus sends when it is down.
- Rollback: revert the commit; the hourly cron and plain dispatch return.

## Accepted trade-offs

- The alert delay is 5 to 15 minutes, not one minute.
- Routine merges ship the next night instead of within the hour, with no automatic retry.
- Urgent dispatch is not rate-limited, only announced.
- No flap cool-down.
- Comments in `ship-gate.yml` (lines 187 and 221) still say "hourly"; that file is a zero-threshold protected path and only comments are stale, so it is left for a later change.
- Tests that read `deploy-railway.yml` fail between steps 1 and 6 of the implementation; it ships as one PR, so there is no intermediate checkpoint.
- Stale wording left as is: the `recent-submit` step name and the `railway-config` skip message (pinned by a test) in `deploy-railway.yml`, and a comment in `daily-user-journeys.yml`.

## Detailed Implementation Plan

1. `.github/workflows/deploy-railway.yml`: header comment, `on:` block, concurrency group, `recent-submit` query, `env:` of step `deploy-scope`, new step "Announce urgent deploy".
2. `scripts/deploy-scope.sh`: `workflow_dispatch` branch and JSON fields as in Plan step 5.
3. `.github/workflows/verify-deploy-comment.yml`: quiet reasons, cap 300, header comments. `.github/workflows/deploy-verify.yml`: header comments only.
4. `scripts/uptime-check.sh` and `.github/workflows/uptime-check.yml`: as in Plan step 8.
5. `scripts/ci-cd-hygiene-audit.js`: as in Plan step 9.
6. Tests as in Plan step 10, and `package.json` `test:deployment` gains `tests/uptime-check.test.js`.
7. `CLAUDE.md`, `docs/ops/ship-pipeline.md`: as in Plan step 11.
8. Verify: `node --test tests/deployment.test.js tests/ci-cd-hygiene-audit.test.js tests/uptime-check.test.js tests/railway-workflow-auth.test.js tests/railway-cancel-superseded.test.js`; parse all edited workflows as YAML; `bash -n scripts/uptime-check.sh scripts/deploy-scope.sh`. After merge: dispatch `uptime-check.yml` with `test_alert=true` and confirm both channels answered 2xx (or report which secret is missing); dispatch it once without the switch and confirm a green run that saved state `up`; dispatch `deploy-railway.yml` without inputs and confirm `scope_reason=dispatch_not_urgent`, no Railway deployment and no receipt comment; check who receives GitHub's failure email.

## Files

- `.github/workflows/deploy-railway.yml`
- `scripts/deploy-scope.sh`
- `.github/workflows/verify-deploy-comment.yml`
- `.github/workflows/deploy-verify.yml`
- `.github/workflows/uptime-check.yml`
- `scripts/uptime-check.sh`
- `scripts/ci-cd-hygiene-audit.js`
- `tests/uptime-check.test.js`
- `package.json`
- `tests/deployment.test.js`
- `tests/ci-cd-hygiene-audit.test.js`
- `CLAUDE.md`
- `docs/ops/ship-pipeline.md`
- `docs/designs/2026-12-12-daily-deploy-and-uptime-check.md`
- `docs/designs/reviews/2026-12-12-daily-deploy-and-uptime-check/concepts_brief.md`
- `docs/designs/reviews/2026-12-12-daily-deploy-and-uptime-check/comprehension.md`, `adversarial.md`, `readiness.md`

<!-- design-review
verdict: GO
doc_sha256: ab06703c935df8e382f348c3b0c7874b68f1fe2f91d5fce5bea0a2098646804e
author_run: claude-session-01XTbxEYUpgyqpDdbPGxExDH-thread-M7Lqersp
stamped_at: 2026-12-14T17:12:35Z
egm_commit: d306fb1fe813115d2ee5da11abb3fc949f4962ee
review comprehension: docs/designs/reviews/2026-12-12-daily-deploy-and-uptime-check/comprehension.md
report_sha256 comprehension: aa578b0e4752c84f45ab8abadd58fecf7ad0042416504878e92a575c3517c473
review adversarial: docs/designs/reviews/2026-12-12-daily-deploy-and-uptime-check/adversarial.md
report_sha256 adversarial: 1784b0692e70116e21d02323df99fb2d4664f68962c3559afa333b4d1fafb9c4
review readiness: docs/designs/reviews/2026-12-12-daily-deploy-and-uptime-check/readiness.md
report_sha256 readiness: 04e51f7fc39a5e3385635b6fc62b612aafabaeda238830be66ccf68534a2c74f
-->
