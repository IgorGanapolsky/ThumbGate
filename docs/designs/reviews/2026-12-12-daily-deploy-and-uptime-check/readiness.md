---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-12-daily-deploy-and-uptime-check.md
doc_sha256: ab06703c935df8e382f348c3b0c7874b68f1fe2f91d5fce5bea0a2098646804e
reviewer_run: a743860a99754e664
verdict: GO
blockers: 0
---

# Implementation readiness review

Three runs, each a new subagent; this report records the final verdict (run a743860a99754e664, on the final text with the hash above) and the findings of the earlier runs it re-checked.

## Run 1 (a7985f8768312e243, text 3762010262d6...): GO, 0 Blockers, 3 Majors

1. Held dispatches with `urgent=true` but a blank reason or a non-main ref still shared the `deploy-railway` concurrency group. Resolved: the group expression covers not-urgent, empty reason and non-main ref (Plan step 2); whitespace-only reasons and production-at-HEAD accepted.
2. The hygiene-audit fix could not keep a 7-day window (filtered runs endpoint caps at 1,000; uptime runs dropped client-side). Resolved: fetch `--status failure --created` only (Plan step 9).
3. `scripts/uptime-check.sh` interface undefined. Resolved: environment variables, defaults, state file format and `GITHUB_OUTPUT` behaviour named (Plan step 8).
Nits (escaping order, existing test to replace, workflow name, announce step placement and `if:`, sparse checkout and pins, alert content, exact `CLAUDE.md` wording, stale `ship-gate.yml` comments, artifact fields on non-dispatch runs, checkpoints): resolved in the text or accepted under Accepted trade-offs.

## Run 2 (a907ee2637db2a802, text c740750ca441...): GO, 0 Blockers, 1 Major

1. `tests/uptime-check.test.js` was not registered in `package.json`, so CI would never run it. Resolved: appended to `test:deployment`, `package.json` in Files.
Nits (existing `group:` assertion, env mapping, Slack source for the announcement, `listRecentRuns` not exported, async test harness, per-URL retry, keeping the down start time, UTF-8 cut, stale wording, review reports in Files, adversarial report wording): resolved in the text.

## Run 3 (a743860a99754e664, final text): GO, 0 Blockers, 0 Majors

Confirmed every Blocker and Major from the adversarial report and from runs 1 and 2 resolved in the text, and cross-checked the baseline tests that read `deploy-railway.yml` (`railway-cancel-superseded.test.js`, `railway-workflow-auth.test.js`, the `recent-submit` lookup and job layout pins).

Nits, handled in the implementation:
1. `cut -c1-200` counts bytes; use bash `${reason:0:200}` under a UTF-8 locale.
2. Uptime workflow details: `runs-on: ubuntu-latest`, script step id `check`, invoke with `bash`, create `.uptime-state` before writing.
3. Skip each alert channel with a log line when any of its inputs is missing or invalid (including `RESEND_API_KEY`); under `test_alert` that counts as a missing channel.
4. `--created` is passed as one argv element `>=YYYY-MM-DD` (UTC date of `now` minus `days`); the test asserts the exact elements.
5. Checkout pin `3d3c42e5aac5ba805825da76410c181273ba90b1 # v7`.
6. Trim whitespace (spaces and tabs).
7. Outage length computed with `node`, not GNU `date -d`.
8. The urgent announcement reads `secrets.SLACK_ALERTS_WEBHOOK_URL` only, mirroring `slack-compact-alerts.yml`; deliberate.
9. YAML parse with `python3 -c 'import yaml'` or the repo's `js-yaml`.
