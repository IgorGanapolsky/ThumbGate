# Concepts brief: daily production deploy and an uptime check

Elephant brief, written without code. Nobody was available to answer questions live; the answers below come from the repository, Railway and GitHub run history, and the owner's 2026-12-12 instruction ("Do both": ship merged changes in one deploy a day at a quiet hour, plus an uptime check that alerts quickly).

## Facts gathered

- `thumbgate.ai` returned 502s from 2:29:12 to 2:29:40 PM ET on 2026-12-12 during Railway deployment f1f12f78. The service mounts a volume at `/data`, so Railway stops the old container before the new one answers; every deploy can open such a gap.
- Production has no Git source on Railway. It changes only through `.github/workflows/deploy-railway.yml` (`railway up`). On 2026-12-12 that workflow ran 17 times between 10:22 AM and 2:28 PM ET: 4 hourly schedule runs and 13 `workflow_dispatch` runs started by agents with the owner's credentials after merges. Twelve Railway deployments resulted.
- Request volume by hour (Railway http logs, last 7 days, median per hour, ET): 1 AM 76, 2 AM 93, 11 PM 77, noon 613.
- Repository secrets already used by workflows include `SLACK_ALERTS_WEBHOOK_URL`, `RESEND_API_KEY`, `THUMBGATE_OWNER_EMAILS`. The repository is public, so Actions minutes cost nothing.
- GitHub cron runs at most every 5 minutes and often starts late. A free monitor that alerts within one minute does not exist without a new outside account or new paid Railway usage (Hobby plan, usage already above the included amount).

## Assumptions

- "Quiet hour" = 2:17 AM ET in winter (cron `17 7 * * *` UTC), which is 3:17 AM in summer; both sit in the quietest band.
- Agents keep dispatching because the repo instructions tell them to verify "deployed" right after a merge. The instructions must change with the workflow.
- Urgent fixes must still ship at once; a person or agent states the reason.
- The uptime check alerts once per outage (first failing run) and once on recovery, not every 5 minutes.

## Out of scope

- Removing the `/data` volume or adding a proxy service (separate design; adds Railway cost and needs the owner's yes).
- Any change to the app, billing, checkout or auth code.
