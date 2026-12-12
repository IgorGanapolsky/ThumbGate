# Change: deploy production once a day at a quiet hour, and check uptime every 5 minutes

Status: revised 2026-12-12 after review round 1 (adversarial found a Blocker: the deploy receipt workflow would post "not required" receipts on held dispatches; fixed in Plan step 4). Base: `main` at `31bd553`. Owner instruction, 2026-12-12 2:34 PM ET: "Do both" (batch deploys to one a day at a quiet hour with an uptime alert now; move the data off the volume later, in a separate design).

## Problem

- `thumbgate.ai` answered 502 from 2:29:12 to 2:29:40 PM ET on 2026-12-12 during Railway deployment `f1f12f78`. The production service mounts a volume at `/data`, so Railway stops the old container before the new one listens. Every deploy can open such a gap; `overlapSeconds` in `railway.json` cannot help while the volume is attached.
- Production changes only through `.github/workflows/deploy-railway.yml` (`railway up`); the Railway service has no Git source. On 2026-12-12 that workflow ran 17 times between 10:22 AM and 2:28 PM ET: 4 hourly schedule runs (`17 * * * *`) and 13 `workflow_dispatch` runs that agents started after merges. Twelve Railway deployments followed, each a chance of a gap during business hours.
- Agents dispatch because `CLAUDE.md` ("Deployment Verification Gate") and `docs/ops/ship-pipeline.md` tell them to see a merge live before saying "deployed", and nothing in the workflow distinguishes an urgent dispatch from a routine one.
- Nothing watches the public site. The server's own owner alerts run inside the same container (`scripts/owner-admin.js`, every 15 minutes) and cannot report that container being down.

Request volume by hour (Railway http logs for the last 7 days, median requests per hour, ET): 1 AM 76, 2 AM 93, 11 PM 77, noon 613, 3 PM 575.

## Goals and non-goals

- Goal: at most one routine production deploy a day, at 07:17 UTC (2:17 AM EST, 3:17 AM EDT), shipping the head of `main`, with one retry slot at 09:17 UTC (4:17 AM EST, 5:17 AM EDT) that does nothing when production already serves `main`.
- Goal: a manual dispatch deploys only when the person or agent marks it urgent and gives a reason; any other dispatch does nothing, posts no receipt, and says when the next deploy runs. Every urgent deploy is announced in Slack with its reason.
- Goal: an outside check of `https://thumbgate.ai/health` and `https://thumbgate.ai/` every 5 minutes that alerts the owner once when the site goes down and once when it recovers.
- Non-goal: removing the volume, adding a proxy or database, or changing app, billing, checkout or auth code (separate design; it adds Railway cost).
- Non-goal: a one-minute alert. GitHub cron runs at most every 5 minutes and often starts late; the honest alert delay is about 5 to 15 minutes.

## How the current pipeline decides to deploy (for readers new to it)

`deploy-railway.yml` step `deploy-scope` runs `scripts/deploy-scope.sh`, which sets one value, spelled `SHOULD_DEPLOY` in the script, `should_deploy` as the step output and `shouldDeploy` in the uploaded `deploy-scope` artifact (`deploy-scope.json`), plus a `scopeReason` and `previousDeployedSha` (the build production served before the run, read from `/health`). The next step, `railway-config`, sets its output `enabled=false` when `should_deploy` is not `true`, and every step that touches Railway is gated on `steps.railway-config.outputs.enabled == 'true'`. After the workflow ends, two workflows run on `workflow_run`: `deploy-verify.yml` (skips its verify job when `shouldDeploy` is `false`) and `verify-deploy-comment.yml` (posts a deploy receipt on every PR merged since `previousDeployedSha`; it stays quiet only for the scope reasons it lists by name).

## Plan

1. `deploy-railway.yml` trigger: `schedule` cron becomes `17 7,9 * * *`. The 09:17 run is a retry: `deploy-scope.sh` already returns `scheduled_prod_at_head` (no deploy) when production serves `main`, and `scheduled_head_already_submitted` when an earlier run uploaded the same commit in the last 3 hours. `workflow_dispatch` gains two inputs: `urgent` (boolean, default `false`) and `reason` (string, default empty). Header comment rewritten to the daily schedule and the urgent rule.
2. `deploy-railway.yml` step `recent-submit` (still schedule-only): its run query drops the `event=schedule` filter, so an urgent dispatch that uploaded the same commit in the last 3 hours also counts and the night run does not re-upload it. Only runs whose "Deploy to Railway" step succeeded count, so a held dispatch (that step skipped) never does.
3. `deploy-railway.yml` step `deploy-scope` passes `DISPATCH_URGENT: ${{ inputs.urgent }}` and `DISPATCH_REASON: ${{ inputs.reason }}` through `env:` (never interpolated into the script). On `schedule` both render as empty strings and are not read.
4. `scripts/deploy-scope.sh`, `workflow_dispatch` branch: read `${DISPATCH_URGENT:-}` and `${DISPATCH_REASON:-}` (the script runs with `set -u`). The reason is cleaned before use: CR and LF become spaces, it is cut to 200 characters, and `%` is written as `%25` so it cannot start a workflow command in a `::notice::` line. When `DISPATCH_URGENT` is not the string `true` or the cleaned reason is blank: `SHOULD_DEPLOY=false`, `SCOPE_REASON=dispatch_not_urgent`, and a notice "Held: not marked urgent. main ships in the daily deploy at 07:17 UTC (2:17 AM EST / 3:17 AM EDT). For an urgent fix: gh workflow run deploy-railway.yml -f urgent=true -f reason=...". Otherwise `SHOULD_DEPLOY=true`, `SCOPE_REASON=workflow_dispatch`, and a notice with the reason. `DEPLOYED_SHA` is read in both cases. The JSON artifact gains `dispatchUrgent` (boolean) and `dispatchReason` (cleaned string or null).
5. `verify-deploy-comment.yml` step `find-pr`: `dispatch_not_urgent` joins the two quiet reasons (no receipt, no "not required" comment). Its range cap `head -n 50` becomes `head -n 300`, because a daily batch can exceed 50 merges (13 merges in 4 hours on 2026-12-12). Header comments say "daily schedule" instead of "hourly". `deploy-verify.yml` needs no logic change (it already skips when `shouldDeploy` is `false`); its header comments say "daily".
6. `deploy-railway.yml` new step "Announce urgent deploy", after "Deploy to Railway", only when `github.event_name == 'workflow_dispatch'` and `railway-config` is enabled, `continue-on-error: true`: posts one Slack line to `SLACK_ALERTS_WEBHOOK_URL` (skipped unless it is a `https://hooks.slack.com/` URL): "Urgent production deploy of <short sha> by <actor>: <reason> <run url>", built with `jq` from `env:` values. An urgent deploy ships everything on `main`, not only the fix; the notice and docs say so.
7. New `.github/workflows/uptime-check.yml`: `schedule: '*/5 * * * *'` plus `workflow_dispatch`; `permissions: contents: read`; `concurrency: uptime-check`, `cancel-in-progress: false`; `timeout-minutes: 6`. One job, no checkout:
   - Restore the last state with `actions/cache/restore` (path `.uptime-state`, key `uptime-state-${{ github.run_id }}`, `restore-keys: uptime-state-`, which picks the newest saved state from any earlier run, scheduled or dispatched). The file holds `up` or `down` and the time it started. A cancelled, skipped or crashed run saves nothing, so it never changes the state.
   - Probe each of `https://thumbgate.ai/health` and `https://thumbgate.ai/` with `curl -L --max-time 15`, expecting HTTP 200, up to 3 attempts 20 seconds apart. A URL is down only when all 3 attempts fail; the attempts span at least 40 seconds, so an outage shorter than about 40 seconds (a normal deploy gap is about 30 seconds) is not reported, and an outage longer than about 85 seconds always is if a run lands in it.
   - Transitions: previous `up` or no state, now down: send the down alert and exit 1 after saving. Previous `down`, still down: no message, exit 0. Previous `down`, now up: send the recovered alert, exit 0. Previous `up` or no state, now up: nothing. No state and up sends nothing, so a "recovered" can be lost only if the cache was evicted during an outage; accepted.
   - Alerts: one Slack line to `SLACK_ALERTS_WEBHOOK_URL` (only a `https://hooks.slack.com/` URL) and one email through the Resend API with `RESEND_API_KEY` to the first comma-separated address in `THUMBGATE_OWNER_EMAILS` (the format `scripts/bot-detection.js getOwnerEmails` reads), from `THUMBGATE_TRIAL_EMAIL_FROM`; the email is skipped with a log line when the sender or recipient is missing. All four are existing repository secrets already used by `slack-compact-alerts.yml` and `deploy-railway.yml`. Each send is best effort, logged, and never stops the job. Bodies are built with `jq` from `env:` values; secrets never appear in `run:` text.
   - Save the new state with `actions/cache/save` (`if: always()` after the probe step wrote it) under the run's unique key.
   - Exit 1 only on the transition into down, so GitHub's own failed-workflow email (sent to the account that last changed the cron line) is a once-per-outage backstop and the hygiene audit sees one failure per outage.
8. `tests/ci-cd-hygiene-audit.test.js`: add `uptime-check.yml` to `allowedScheduledWorkflows` with a one-line reason, and change the comment that calls the deploy hourly.
9. `tests/deployment.test.js`: `runDeployScopeFixture` gains an optional `extraEnv` argument. The manual-dispatch case expects `dispatch_not_urgent` without inputs; new cases for urgent with a reason (deploys, artifact carries the cleaned reason), urgent with a blank reason (held), and a reason with a newline and `%` (cleaned). Workflow-text tests: daily cron `17 7,9 * * *`, both inputs, the `env:` hand-off, the `recent-submit` query without `event=schedule`, the urgent Slack step; `verify-deploy-comment.yml` quiet on `dispatch_not_urgent` and cap 300; `uptime-check.yml` cron, concurrency, cache restore and save, no `${{ secrets` in `run:` lines, `exit 1` only on the down transition.
10. Instructions: `CLAUDE.md` Constants `DEPLOY` line and "Deployment Verification Gate" rule: production deploys once a day at 07:17 UTC (2:17 AM EST / 3:17 AM EDT); after a merge an agent says "merged, ships in the next daily deploy" and says "deployed" only after a deploy run that shipped the commit; urgent dispatch (`gh workflow run deploy-railway.yml -f urgent=true -f reason="..."`) is for a broken buyer path, a security fix or data loss, and ships all of `main`. `docs/ops/ship-pipeline.md`: section "Production deploys" says the same, and the auto-merge row no longer says the merge job "then dispatches `deploy-railway.yml` if the merge used `GITHUB_TOKEN`" (it no longer does; `ship-gate.yml` says "No per-merge deploy dispatch").

## Alternatives

- Keep hourly deploys and only ask agents to stop dispatching: today's 13 dispatches show instructions alone did not hold; the workflow has to refuse.
- Refuse every dispatch: blocks real hotfixes; the owner wants routine work batched, not urgent work delayed a day.
- Rate-limit urgent dispatches (for example one per 6 hours) or require an approver through a GitHub environment: an approver would be the owner, who asked not to be asked; a rate limit blocks a second real hotfix. The Slack announcement makes urgent use visible instead; a limit can be added later if it is abused.
- Track the uptime state from the previous run's conclusion: conflates a crashed run with "site down", misreads cancelled runs, ignores dispatched runs and makes every down run fail. Rejected for the cache file. A repository variable needs a token with admin rights; an artifact needs a download and unzip step; the cache restores by prefix in one action.
- A one-minute monitor: UptimeRobot or Better Stack need a new account in the owner's name; a Railway cron service or proxy adds paid usage on a Hobby plan already above its included amount; Railway's own monitors are metric thresholds (CPU, memory) on Pro plans only, not HTTP checks; GitHub cron cannot run more often than every 5 minutes. All are left to the owner's later choice.
- Remove the volume so deploys overlap: the real fix for the gap; separate design because it touches 17 on-disk stores and adds Railway cost.

## Risks and mitigations

- A fix merged at 9 AM waits until the next night unless dispatched as urgent. Accepted; this is the owner's choice. The held-dispatch notice says when it ships.
- A failed night deploy (Railway error, a hold past the 8 minute health poll, a dropped GitHub run) is retried at 09:17 UTC; if both fail, routine work waits a day and the failed run's receipt comment and the uptime check are the signals.
- Agents may mark everything urgent. Every urgent deploy is announced in Slack with actor and reason, and the reason is in the artifact.
- The night deploy still causes a gap of about 30 seconds until the volume is removed. 07:17 UTC was chosen because 2 to 3 AM ET in winter and 3 to 5 AM ET in summer sit in the lowest band of the 7-day data (1 AM 76, 2 AM 93, 3 AM 185, 4 AM 106, 5 AM 103 median requests an hour, ET; 11 PM 77 and 1 AM are quieter but sit closer to evening activity in other time zones and leave no room for the retry slot before morning in Europe). A gap of about 30 seconds is shorter than the uptime check's 40 second threshold, so it does not alert.
- GitHub can delay or skip scheduled runs, so an outage may be reported 5 to 15 minutes late, or a short outage between runs missed. A GitHub Actions outage stops the uptime check too. Accepted and stated to the owner.
- The cache can be evicted (7 days unused, or the 10 GB repository limit); then the next run has no state and only a down site alerts. A duplicate down alert is possible after eviction; a missed recovery note is accepted.
- 288 uptime runs a day share the hygiene audit's 500-run window (`scripts/ci-cd-hygiene-audit.js listRecentRuns`), so the audit covers a shorter span of other workflows. Accepted; failures there count only once per outage.
- Resend may reject the sender; the Slack message and GitHub's failure email still go out. The GitHub email reaches whichever account last changed the cron line; this change is committed under the owner's account.
- Cost: the repository is public, so Actions minutes and cache are free; each uptime run takes under 2 minutes.
- Rollback: revert the commit; the hourly cron and plain dispatch return.

## Accepted trade-offs

- The alert delay is 5 to 15 minutes, not one minute.
- Routine merges ship the next night instead of within the hour.
- Urgent dispatch is not rate-limited, only announced.
- The hygiene audit's run window gets shorter.

## Detailed Implementation Plan

1. `.github/workflows/deploy-railway.yml`: header comment, `on:` block (cron and dispatch inputs), `recent-submit` query, `env:` of step `deploy-scope`, new step "Announce urgent deploy".
2. `scripts/deploy-scope.sh`: `workflow_dispatch` branch and JSON fields as in Plan step 4.
3. `.github/workflows/verify-deploy-comment.yml`: quiet reason, cap 300, header comments. `.github/workflows/deploy-verify.yml`: header comments only.
4. `.github/workflows/uptime-check.yml`: new file as in Plan step 7.
5. `tests/deployment.test.js`, `tests/ci-cd-hygiene-audit.test.js`: as in Plan steps 8 and 9.
6. `CLAUDE.md`, `docs/ops/ship-pipeline.md`: as in Plan step 10.
7. Verify: `node --test tests/deployment.test.js tests/ci-cd-hygiene-audit.test.js`; parse all edited workflows as YAML; run the uptime probe and transition logic locally (copied from the workflow into a temp script) against `https://thumbgate.ai` (up) and an unreachable URL (down), with empty secrets so no message is sent. After merge: dispatch `uptime-check.yml` once and confirm a green run that saved state `up`; dispatch `deploy-railway.yml` without inputs and confirm `scope_reason=dispatch_not_urgent`, no Railway deployment and no receipt comment.

## Files

- `.github/workflows/deploy-railway.yml`
- `scripts/deploy-scope.sh`
- `.github/workflows/verify-deploy-comment.yml`
- `.github/workflows/deploy-verify.yml`
- `.github/workflows/uptime-check.yml`
- `tests/deployment.test.js`
- `tests/ci-cd-hygiene-audit.test.js`
- `CLAUDE.md`
- `docs/ops/ship-pipeline.md`
- `docs/designs/2026-12-12-daily-deploy-and-uptime-check.md`
- `docs/designs/reviews/2026-12-12-daily-deploy-and-uptime-check/concepts_brief.md`
