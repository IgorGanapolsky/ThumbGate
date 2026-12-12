# Change: deploy production once a day at a quiet hour, and check uptime every 5 minutes

Status: draft 2026-12-12. Base: `main` at `31bd553`. Owner instruction, 2026-12-12 2:34 PM ET: "Do both" (batch deploys to one a day at a quiet hour with an uptime alert now; move the data off the volume later, in a separate design).

## Problem

- `thumbgate.ai` answered 502 from 2:29:12 to 2:29:40 PM ET on 2026-12-12 during Railway deployment `f1f12f78`. The production service mounts a volume at `/data`, so Railway stops the old container before the new one listens. Every deploy can open such a gap; `overlapSeconds` in `railway.json` cannot help while the volume is attached.
- Production changes only through `.github/workflows/deploy-railway.yml` (`railway up`); the Railway service has no Git source. On 2026-12-12 that workflow ran 17 times between 10:22 AM and 2:28 PM ET: 4 hourly schedule runs (`17 * * * *`) and 13 `workflow_dispatch` runs that agents started after merges. Twelve Railway deployments followed, each a chance of a gap during business hours.
- Agents dispatch because `CLAUDE.md` ("Deployment Verification Gate") and `docs/ops/ship-pipeline.md` tell them to see a merge live before saying "deployed", and nothing in the workflow distinguishes an urgent dispatch from a routine one.
- Nothing watches the public site. The server's own owner alerts run inside the same container (`scripts/owner-admin.js`, every 15 minutes) and cannot report that container being down.

Request volume by hour (Railway http logs for the last 7 days, median requests per hour, ET): 1 AM 76, 2 AM 93, 11 PM 77, noon 613, 3 PM 575.

## Goals and non-goals

- Goal: at most one routine production deploy a day, at 2:17 AM ET in winter (3:17 AM in summer), shipping the head of `main`.
- Goal: a manual dispatch deploys only when the person or agent marks it urgent and gives a reason; any other dispatch does nothing and says when the next deploy runs.
- Goal: an outside check of `https://thumbgate.ai/health` and `https://thumbgate.ai/` every 5 minutes that alerts the owner once when the site goes down and once when it recovers.
- Non-goal: removing the volume, adding a proxy or database, or changing app, billing, checkout or auth code (separate design; it adds Railway cost).
- Non-goal: a one-minute alert. GitHub cron runs at most every 5 minutes and often starts late; the honest alert delay is about 5 to 15 minutes.

## Plan

1. `deploy-railway.yml` trigger: `schedule` cron becomes `17 7 * * *` (07:17 UTC). `workflow_dispatch` gains two inputs: `urgent` (boolean, default `false`) and `reason` (string, default empty). Header comment rewritten to say the daily schedule and the urgent rule.
2. `deploy-railway.yml` "Detect deployable changes" step passes `DISPATCH_URGENT: ${{ inputs.urgent }}` and `DISPATCH_REASON: ${{ inputs.reason }}` through `env:` (never interpolated into the script, so a reason cannot inject shell).
3. `scripts/deploy-scope.sh`, `workflow_dispatch` branch: when `DISPATCH_URGENT` is not `true` or `DISPATCH_REASON` is blank after trimming, set `SHOULD_DEPLOY=false`, `SCOPE_REASON=dispatch_not_urgent`, and print a `::notice::` that the next deploy runs at 07:17 UTC (2:17 AM EST). Otherwise keep `SHOULD_DEPLOY=true` and `SCOPE_REASON=workflow_dispatch`, and print the reason (truncated to 200 characters) as a `::notice::`. `DEPLOYED_SHA` is still read in both cases so the artifact keeps `previousDeployedSha`.
4. Downstream behaviour needs no change: `verify-deploy-comment.yml` and `deploy-verify.yml` already read `shouldDeploy` from the `deploy-scope` artifact and stay quiet when it is `false`; every later step in `deploy-railway.yml` is already gated on `steps.railway-config.outputs.enabled`, which is `false` when `should_deploy` is `false`.
5. New `.github/workflows/uptime-check.yml`: `schedule: '*/5 * * * *'` plus `workflow_dispatch`; `permissions: actions: read, contents: read`; `concurrency: uptime-check`, `cancel-in-progress: false`; `timeout-minutes: 5`. One job, no checkout, no npm install:
   - Probe `https://thumbgate.ai/health` (expects HTTP 200) and `https://thumbgate.ai/` (expects 200, following redirects) with `curl --max-time 15`, up to 3 rounds 20 seconds apart. The site is "down" only when a URL fails all 3 rounds, so a single slow answer or a deploy gap under about 40 seconds does not alert.
   - Read the conclusion of this workflow's previous completed scheduled run through the GitHub API with `GITHUB_TOKEN` (`actions: read`).
   - Down and previous run succeeded (or none): post one Slack message to `SLACK_ALERTS_WEBHOOK_URL` (only when it is a `https://hooks.slack.com/` URL) and send one email through Resend (`RESEND_API_KEY`) to the first address in `THUMBGATE_OWNER_EMAILS`, from `THUMBGATE_TRIAL_EMAIL_FROM` when set. Each send is best effort and its failure is logged without stopping the job.
   - Down and previous run failed: no message (the outage was already reported).
   - Up and previous run failed: one "recovered" Slack message and email.
   - The job exits 1 whenever the site is down, so GitHub's own failed-workflow email reaches the owner even if both sends fail, and the next run can see that state.
   - Secrets reach the script only through `env:`.
6. `tests/ci-cd-hygiene-audit.test.js`: add `uptime-check.yml` to `allowedScheduledWorkflows` with a one-line reason.
7. `tests/deployment.test.js`: the existing manual-dispatch case expects `dispatch_not_urgent` without inputs; new cases for urgent with a reason (deploys) and urgent with a blank reason (held); a workflow-text test for the daily cron, the two inputs and the `env:` hand-off; a text test for `uptime-check.yml` (cron, concurrency, no `${{ secrets` inside `run:` lines, exit 1 when down).
8. Instructions: `CLAUDE.md` Constants `DEPLOY` line and "Deployment Verification Gate" rule say production deploys once a day at 2:17 AM ET; an agent says "merged, ships in the 2:17 AM deploy" and only says "deployed" after a deploy run that shipped the commit; urgent dispatch is `gh workflow run deploy-railway.yml -f urgent=true -f reason="..."`. `docs/ops/ship-pipeline.md` section "Production deploys" says the same and line 8 no longer says the ship gate dispatches a deploy.

## Alternatives

- Keep hourly deploys and only ask agents to stop dispatching: today's 13 dispatches show instructions alone did not hold; the workflow has to refuse.
- Refuse every dispatch: blocks real hotfixes; the owner wants routine work batched, not urgent work delayed a day.
- Rate-limit dispatch to one an hour: still daytime gaps on every busy hour.
- A one-minute monitor: UptimeRobot or Better Stack need a new account in the owner's name; a Railway cron service or proxy adds paid usage on a Hobby plan already above its included amount; GitHub cron cannot run more often than every 5 minutes. All are left to the owner's later choice.
- Remove the volume so deploys overlap: the real fix for the gap; separate design because it touches 17 on-disk stores and adds Railway cost.

## Risks and mitigations

- A fix merged at 9 AM waits up to about 17 hours unless dispatched as urgent. Accepted; this is the owner's choice. The notice on a held dispatch says when it ships.
- Agents may mark everything urgent. The reason is printed in the run log; the docs say urgent means a broken buyer path, security or data issue. A later change can rate-limit urgent dispatches if the log shows abuse.
- The 2:17 AM deploy still causes a gap of about 30 seconds, now at the quietest hour (about 90 requests an hour), until the volume is removed.
- GitHub can delay or skip scheduled runs, so an outage may be reported 5 to 15 minutes late, or a short outage between runs missed. Accepted and stated to the owner.
- The previous-run lookup can fail (API error). Then the job treats the previous run as successful and alerts: a duplicate alert is better than a missed one.
- A deploy gap longer than about 40 seconds that lands during a check alerts once and recovers on the next run. Accepted: that is a real outage.
- Resend may reject the sender; the Slack message and GitHub's failure email still go out.
- Cost: the repository is public, so Actions minutes are free; each uptime run takes under a minute (about 288 runs a day).
- Rollback: revert the commit; the hourly cron and plain dispatch return.

## Accepted trade-offs

- The alert delay is 5 to 15 minutes, not one minute.
- Routine merges ship the next night instead of within the hour.

## Detailed Implementation Plan

1. `.github/workflows/deploy-railway.yml`: header comment, `on:` block (cron and dispatch inputs), `env:` of "Detect deployable changes".
2. `scripts/deploy-scope.sh`: `workflow_dispatch` branch as in Plan step 3.
3. `.github/workflows/uptime-check.yml`: new file as in Plan step 5, with the probe and alert logic in one bash step plus a short `node -e` for JSON escaping of the Slack and Resend bodies.
4. `tests/deployment.test.js`, `tests/ci-cd-hygiene-audit.test.js`: as in Plan steps 6 and 7. `runDeployScopeFixture` gains an optional `extraEnv` argument.
5. `CLAUDE.md`, `docs/ops/ship-pipeline.md`: as in Plan step 8.
6. Verify: `node --test tests/deployment.test.js tests/ci-cd-hygiene-audit.test.js`; parse both workflows as YAML; run the uptime script locally against `https://thumbgate.ai` (up) and an unreachable URL (down) with sends stubbed by empty secrets; after merge, dispatch `uptime-check.yml` once and confirm a green run, and dispatch `deploy-railway.yml` without inputs and confirm `scope_reason=dispatch_not_urgent` with no Railway deployment.

## Files

- `.github/workflows/deploy-railway.yml`
- `scripts/deploy-scope.sh`
- `.github/workflows/uptime-check.yml`
- `tests/deployment.test.js`
- `tests/ci-cd-hygiene-audit.test.js`
- `CLAUDE.md`
- `docs/ops/ship-pipeline.md`
- `docs/designs/2026-12-12-daily-deploy-and-uptime-check.md`
- `docs/designs/reviews/2026-12-12-daily-deploy-and-uptime-check/concepts_brief.md`
