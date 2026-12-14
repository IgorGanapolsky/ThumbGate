---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-12-daily-deploy-and-uptime-check.md
doc_sha256: c3958785da32e0417b9e4df88028cbd055a6fea87b419e00099420c39adfe446
reviewer_run: a03b7a17b7ecebe37
verdict: GO
blockers: 0
---

# Comprehension review (fresh reader, doc only)

Reviewer summary: production deploys move from hourly to once a day at 07:17 UTC; a manual dispatch ships only with `urgent=true` and a non-blank reason, otherwise it is a no-op with a notice; a new workflow checks `/health` and `/` every 5 minutes and alerts on transitions. The reviewer could paraphrase every section, so no Blocker.

## Blockers

None.

## Major (reviewer findings and how each was resolved)

1. Exit 1 on every down run contradicts "alerts once" (GitHub emails every 5 minutes). Resolved: the job exits 1 only on the transition into down (Plan step 7).
2. GitHub's failed-workflow email goes to whoever last edited the cron line. Resolved: stated in Plan step 7 and Risks; the change is committed under the owner's account.
3. Where the alert secrets come from, the format of `THUMBGATE_OWNER_EMAILS`, the sender when unset. Resolved: Plan step 7 names them as existing repository secrets already used by two workflows, the comma-separated format read by `getOwnerEmails`, and skips email when sender or recipient is missing.
4. Non-success conclusions (cancelled, timed out, startup failure) undefined; a crash reads as "down". Resolved: state now lives in a cache file written only by a run that probed; cancelled or crashed runs save nothing (Plan step 7, Alternatives).
5. "Quietest hour" claim does not match the data; summer slot not covered. Resolved: Risks gives the 1 to 5 AM figures and why 07:17 UTC was chosen.
6. "2:17 AM ET" is wrong in summer. Resolved: every mention now says 07:17 UTC (2:17 AM EST / 3:17 AM EDT).
7. Undefined pipeline terms and three spellings of one value. Resolved: new section "How the current pipeline decides to deploy".

## Nit (resolved or accepted)

- Local run of the uptime logic: Detailed Implementation Plan step 7 now says it is copied into a temp script with empty secrets.
- Whether the daily run still skips when production is at head: Plan step 1 says so.
- "Line 8" reference: replaced with the quoted sentence.
- `runDeployScopeFixture` / `allowedScheduledWorkflows`: described in Plan steps 8 and 9.
- Concepts brief in Files: required by the design-review process.
- Alert threshold arithmetic: Plan step 7 now states at least about 40 seconds and always beyond about 85 seconds.
