---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-12-daily-deploy-and-uptime-check.md
doc_sha256: 0da174dc558e82d552fe4cff595510467a4160d940861e26bab804cb9cc14fd4
reviewer_run: a14397bc4a30ad371
verdict: GO
blockers: 0
---

# Adversarial review (design critic, feature-spec standard)

Two rounds, each a new subagent. This report records the round 2 verdict (run a14397bc4a30ad371, on the text with the hash above) and the round 1 findings it re-checked.

## Round 1 (run acb1ebc5fd7ff3189, earlier draft c3958785...): NO-GO, 1 Blocker

- B1 Blocker: `verify-deploy-comment.yml` stays quiet only for named scope reasons, so a held dispatch (`dispatch_not_urgent`) would post "Deploy not required" receipts on every PR merged since the last deploy. Resolved: the held reasons join the quiet list (now Plan step 6).
- M1 uptime state from the previous run's conclusion conflates causes. Resolved: cache-file state written only after a completed probe and sends.
- M2 exit 1 on every down run. Resolved: exit 1 only on the transition into down.
- M3 single nightly slot; `recent-submit` counted schedule runs only. Resolved for `recent-submit` (query includes dispatch uploads). Retry slot: added in round 1, removed after round 2 Major 2 (see below); accepted trade-off.
- M4 urgent flag unenforced. Resolved: Slack announcement with actor and reason, reason in the artifact; rate limit rejected in Alternatives.
- M5 50-commit receipt cap. Resolved: 300, matching the checkout depth.
- Nits N1 to N11: resolved (reason cleaning, `${VAR:-}`, UTC plus EST/EDT times, slot rationale, sender handling, GitHub outage risk, stale "hourly" comments, deploy gap under the alert threshold) or accepted (flap cool-down).

## Round 2 (run a14397bc4a30ad371): GO, 0 Blockers

Reviewer confirmed B1 and M1 to M5 resolved, then raised:

### Major (resolution)

1. Held dispatches still join the `deploy-railway` concurrency group, can replace a pending scheduled or urgent run, and a cancelled run gets a failure comment. Resolved: conditional concurrency group, a non-urgent dispatch gets its own group (Plan step 2).
2. The 09:17 retry becomes a second routine deploy whenever `main` moved after 07:17. Resolved: retry slot removed (Alternatives, Accepted trade-offs).
3. An urgent dispatch from a non-main ref deploys that branch. Resolved: `dispatch_not_main` hold (Plan step 5).
4. 288 uptime runs a day push other workflows out of the hygiene audit's 500-run window. Resolved: `listRecentRuns` fetches only failed runs with a date filter, so successful uptime runs do not use up the window (Plan step 9; first resolved by dropping uptime runs client-side, changed after the readiness review showed the 1,000-run cap).
5. Alert path never proven; secret provenance claims inaccurate. Resolved: corrected provenance, `secrets || vars` fallback, `test_alert` dispatch switch run after merge (Plan step 8, Detailed Implementation Plan step 8).

### Nit (resolution)

1. "Always reported beyond 85 s" overstated; `*/5` congested. Resolved: wording, offset cron `3-59/5`.
2. "Down" undefined for one URL; sequential probes too slow. Resolved: either URL; parallel probes; send timeouts.
3. `if: always()` save could store "down" with no alert sent. Resolved: state written after sends, save gated on `!cancelled()` and the probe output.
4. Cache key collides on re-run. Resolved: key includes `run_attempt`.
5. Flapping. Accepted trade-off.
6. Slack escaping of the reason. Resolved: cleaned reason from the artifact, `&<>` escaped.
7. Urgent dispatch when production already serves HEAD. Resolved: `dispatch_prod_at_head` hold, quiet.
8. Slot rationale wording. Resolved.
9. GitHub failure email recipient. Resolved: checked after merge, not assumed.
10. `CLAUDE.md` "merge, and deploy autonomously". Resolved: reworded in the same change.
11. Other tests that read `deploy-railway.yml`. Resolved: added to the verify command.
12. Inline YAML logic not testable. Resolved: `scripts/uptime-check.sh` with sparse checkout and `tests/uptime-check.test.js`.
13. Unlinked owner attribution in Alternatives. Resolved: rejections rest on technical reasons.
14. Whether Railway's 40 to 60 minute hold still occurs. Resolved: current timing stated (deploy to SUCCESS in about 30 s on 2026-12-12).
