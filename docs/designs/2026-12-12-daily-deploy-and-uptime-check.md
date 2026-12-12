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
- Goal: a manual dispatch deploys only when it runs on `main`, is marked urgent, gives a reason, and production does not already serve `main`; any other dispatch does nothing, cancels nothing, posts no receipt, and says when the next deploy runs. Every urgent deploy is announced in Slack with its reason.
- Goal: an outside check of `https://thumbgate.ai/health` and `https://thumbgate.ai/` every 5 minutes that alerts the owner once when the site goes down and once when it recovers, with a test switch that proves both alert channels deliver.
- Non-goal: removing the volume, adding a proxy or database, or changing app, billing, checkout or auth code (separate design; it adds Railway cost).
- Non-goal: a one-minute alert. GitHub cron runs at most every 5 minutes and often starts late; the honest alert delay is about 5 to 15 minutes.

## How the current pipeline decides to deploy (for readers new to it)

`deploy-railway.yml` step `deploy-scope` runs `scripts/deploy-scope.sh`, which sets one value, spelled `SHOULD_DEPLOY` in the script, `should_deploy` as the step output and `shouldDeploy` in the uploaded `deploy-scope` artifact (`deploy-scope.json`), plus a `scopeReason` and `previousDeployedSha` (the build production served before the run, read from `/health`). The next step, `railway-config`, sets its output `enabled=false` when `should_deploy` is not `true`, and every step that touches Railway is gated on `steps.railway-config.outputs.enabled == 'true'`. The whole workflow sits in one concurrency group `deploy-railway` (`cancel-in-progress: false`), in which GitHub keeps one running and one pending run and cancels an older pending run when a newer one queues. After the workflow ends, two workflows run on `workflow_run` for `main`: `deploy-verify.yml` (skips its verify job when `shouldDeploy` is `false`) and `verify-deploy-comment.yml` (posts a deploy receipt on every PR merged since `previousDeployedSha`; it stays quiet only for the scope reasons it lists by name, and posts a failure comment for any run that did not conclude `success`).

Recent Railway timing: deployment `f1f12f78` was created at 19:28:50Z and reached SUCCESS at 19:29:19Z, and the 12 deployments on 2026-12-12 each replaced the previous one within minutes, so the 40 to 60 minute holds described in the workflow header (late November) are not happening now.

## Plan

1. `deploy-railway.yml` trigger: `schedule` cron becomes `17 7 * * *`. `workflow_dispatch` gains two inputs: `urgent` (boolean, default `false`) and `reason` (string, default empty). Header comment rewritten to the daily schedule and the urgent rule.
2. `deploy-railway.yml` concurrency: `group: ${{ (github.event_name == 'workflow_dispatch' && inputs.urgent != true) && format('deploy-railway-held-{0}', github.run_id) || 'deploy-railway' }}`. A non-urgent dispatch gets a group of its own, so it can never replace a pending scheduled or urgent run, and is never cancelled itself (no false failure comment). Scheduled and urgent runs share `deploy-railway` as today.
3. `deploy-railway.yml` step `recent-submit` (still schedule-only): its run query drops the `event=schedule` filter, so an urgent dispatch that uploaded the same commit in the last 3 hours also counts and the night run does not re-upload it. Only runs whose "Deploy to Railway" step succeeded count, so a held dispatch (that step skipped) never does.
4. `deploy-railway.yml` step `deploy-scope` passes `DISPATCH_URGENT: ${{ inputs.urgent }}`, `DISPATCH_REASON: ${{ inputs.reason }}` and `DISPATCH_REF: ${{ github.ref }}` through `env:` (never interpolated into the script). On `schedule` the inputs render as empty strings and are not read.
5. `scripts/deploy-scope.sh`, `workflow_dispatch` branch (variables read as `${NAME:-}` because the script runs with `set -u`). The reason is cleaned first: CR and LF become spaces, it is cut to 200 characters, and `%` becomes `%25` so it cannot start a workflow command in a `::notice::` line. Then, in order:
   - `DISPATCH_REF` set and not `refs/heads/main`: hold, `SCOPE_REASON=dispatch_not_main`.
   - `DISPATCH_URGENT` not the string `true`, or the cleaned reason blank: hold, `SCOPE_REASON=dispatch_not_urgent`.
   - Production `/health` `buildSha` equals `HEAD_SHA`: hold, `SCOPE_REASON=dispatch_prod_at_head`.
   - Otherwise deploy, `SCOPE_REASON=workflow_dispatch`, with a notice that shows the reason and says the deploy ships all of `main`.
   Every hold prints a notice: "Held (<reason>). main ships in the daily deploy at 07:17 UTC (2:17 AM EST / 3:17 AM EDT). For an urgent fix: gh workflow run deploy-railway.yml -f urgent=true -f reason=...". `DEPLOYED_SHA` is read in every case. The JSON artifact gains `dispatchUrgent` (boolean) and `dispatchReason` (cleaned string or null).
6. `verify-deploy-comment.yml` step `find-pr`: `dispatch_not_urgent`, `dispatch_not_main` and `dispatch_prod_at_head` join the two quiet reasons (no receipt, no "not required" comment; `dispatch_not_main` runs do not trigger this workflow anyway because of `branches: [main]`, it is listed for safety). Its range cap `head -n 50` becomes `head -n 300`, matching its `fetch-depth: 300` checkout, because a daily batch can exceed 50 merges (13 merges in 4 hours on 2026-12-12). Header comments say "daily schedule" instead of "hourly". `deploy-verify.yml` needs no logic change; its header comments say "daily".
7. `deploy-railway.yml` new step "Announce urgent deploy", after "Deploy to Railway", only when `github.event_name == 'workflow_dispatch'` and `railway-config` is enabled, `continue-on-error: true`: posts one Slack line to `SLACK_ALERTS_WEBHOOK_URL` (skipped unless it is a `https://hooks.slack.com/` URL): "Urgent production deploy of <short sha> by <actor>: <cleaned reason> <run url>". The cleaned reason comes from the `deploy-scope` artifact; `&`, `<` and `>` are escaped as in `slack-compact-alerts.yml` (so `<!channel>` cannot ping a channel) and the JSON is built with `jq`. `curl --max-time 10`.
8. New `scripts/uptime-check.sh` and `.github/workflows/uptime-check.yml`. The workflow: `schedule: '3-59/5 * * * *'` (offset from the congested `*/5` marks) plus `workflow_dispatch` with input `test_alert` (boolean); `permissions: contents: read`; `concurrency: uptime-check`, `cancel-in-progress: false`; `timeout-minutes: 6`. Steps: sparse checkout of `scripts/uptime-check.sh` only; restore state with `actions/cache/restore` (path `.uptime-state`, key `uptime-state-${{ github.run_id }}-${{ github.run_attempt }}`, `restore-keys: uptime-state-`, which picks the newest saved state from any earlier run, scheduled or dispatched); run the script; save with `actions/cache/save` under the same key, `if: ${{ !cancelled() && steps.check.outputs.state != '' }}`. The script:
   - Probes `https://thumbgate.ai/health` and `https://thumbgate.ai/` in parallel with `curl -L --max-time 15`, expecting HTTP 200, up to 3 attempts 20 seconds apart each. The site is down when either URL fails all 3 attempts. The attempts span at least 40 seconds, so an outage shorter than about 40 seconds (a normal deploy gap is about 30 seconds) is never reported; an outage is reported for certain only when it lasts longer than the gap between two runs plus about 85 seconds (about 6.5 minutes on schedule, up to 15 or more when GitHub delays runs).
   - Transitions: previous `up` or no state, now down: alert "down" and exit 1. Previous `down`, still down: no message, exit 0. Previous `down`, now up: alert "recovered", exit 0. Previous `up` or no state, now up: nothing.
   - Writes the new state file (`up` or `down` plus its start time) only after the alert attempts, and sets the step output `state`, so a run cut off mid-send saves nothing and the next run alerts again.
   - Alerts: one Slack line to `SLACK_ALERTS_WEBHOOK_URL` (only a `https://hooks.slack.com/` URL) and one email through the Resend API with `RESEND_API_KEY` to the first comma-separated address in `THUMBGATE_OWNER_EMAILS` (the format `scripts/bot-detection.js getOwnerEmails` reads), from `THUMBGATE_TRIAL_EMAIL_FROM`. The workflow reads each as `secrets.X || vars.X`, the pattern `deploy-railway.yml` uses for the sender. `SLACK_ALERTS_WEBHOOK_URL` is used by `slack-compact-alerts.yml`, `RESEND_API_KEY` by `deploy-railway.yml`, `THUMBGATE_OWNER_EMAILS` by `revenue-truth-audit.yml`; whether each holds a value cannot be read from here, which is why the test switch exists. The email is skipped with a log line when the sender or recipient is missing. Each send uses `curl --max-time 10`, is logged with its HTTP status, and never stops a normal run. Bodies are built with `jq` from environment values; secrets never appear in `run:` text.
   - `test_alert=true` (dispatch only): sends one message labelled "TEST, the site is fine" through both channels, prints each status, exits 1 if either channel is missing or answers outside 2xx, and does not read or write the state.
   - Exit 1 only on the transition into down (or a failed test), so GitHub's own failed-workflow email is a once-per-outage backstop and the hygiene audit sees one failure per outage.
9. `scripts/ci-cd-hygiene-audit.js` `listRecentRuns`: `gh run list` gets `--created ">=<cutoff date>"` and `--limit 3000`, and runs of the workflow named "Uptime check" are dropped before counting, so the audit keeps its 7-day window instead of filling with 288 uptime runs a day.
10. Tests. `tests/ci-cd-hygiene-audit.test.js`: add `uptime-check.yml` to `allowedScheduledWorkflows` with a one-line reason; update the comment that calls the deploy hourly; a case where `listRecentRuns` passes `--created` and drops "Uptime check" runs. `tests/deployment.test.js`: `runDeployScopeFixture` gains an optional `extraEnv` argument; dispatch cases for no inputs (`dispatch_not_urgent`), urgent with a reason (deploys, artifact carries the cleaned reason), urgent with a blank reason (held), a reason with a newline and `%` (cleaned), a non-main ref (`dispatch_not_main`), production at head (`dispatch_prod_at_head`); workflow-text tests for cron `17 7 * * *`, both inputs, the conditional concurrency group, the `env:` hand-off, the `recent-submit` query without `event=schedule`, the urgent Slack step, and the existing `deploy:` job layout regex kept passing; `verify-deploy-comment.yml` quiet on the three new reasons and cap 300. New `tests/uptime-check.test.js`: runs `scripts/uptime-check.sh` against a local HTTP server (up) and a closed port (down) with empty secrets and a temp state directory, and asserts the four transitions, the exit codes and that no state is written on a test alert; plus workflow-text checks (cron, concurrency, cache key with `run_attempt`, save gated on `!cancelled()`, no `${{ secrets` in `run:` lines).
11. Instructions. `CLAUDE.md`: Constants `DEPLOY` line; "Autonomy Directive" wording "merge, and deploy autonomously" becomes "merge autonomously; production deploys once a day"; "Deployment Verification Gate": production deploys once a day at 07:17 UTC (2:17 AM EST / 3:17 AM EDT); after a merge an agent says "merged, ships in the next daily deploy" and says "deployed" only after a deploy run that shipped the commit; urgent dispatch (`gh workflow run deploy-railway.yml -f urgent=true -f reason="..."`, from `main`) is for a broken buyer path, a security fix or data loss, and ships all of `main`. `docs/ops/ship-pipeline.md`: section "Production deploys" says the same, and the auto-merge row no longer says the merge job "then dispatches `deploy-railway.yml` if the merge used `GITHUB_TOKEN`" (`ship-gate.yml` says "No per-merge deploy dispatch").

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

## Detailed Implementation Plan

1. `.github/workflows/deploy-railway.yml`: header comment, `on:` block, concurrency group, `recent-submit` query, `env:` of step `deploy-scope`, new step "Announce urgent deploy".
2. `scripts/deploy-scope.sh`: `workflow_dispatch` branch and JSON fields as in Plan step 5.
3. `.github/workflows/verify-deploy-comment.yml`: quiet reasons, cap 300, header comments. `.github/workflows/deploy-verify.yml`: header comments only.
4. `scripts/uptime-check.sh` and `.github/workflows/uptime-check.yml`: as in Plan step 8.
5. `scripts/ci-cd-hygiene-audit.js`: as in Plan step 9.
6. Tests as in Plan step 10.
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
- `tests/deployment.test.js`
- `tests/ci-cd-hygiene-audit.test.js`
- `CLAUDE.md`
- `docs/ops/ship-pipeline.md`
- `docs/designs/2026-12-12-daily-deploy-and-uptime-check.md`
- `docs/designs/reviews/2026-12-12-daily-deploy-and-uptime-check/concepts_brief.md`
