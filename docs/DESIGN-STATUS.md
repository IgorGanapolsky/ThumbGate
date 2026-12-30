# Design records: implementation status

Every design record in [designs/](designs/), with whether it shipped. Checked by script on 15 Dec 2026 against main: merged PRs the design names, commits that name it, code that cites it, and whether the repo paths it names exist.

Designs that carry a review stamp (Elephant-Goldfish readiness review, see [designs/2026-12-01-design-review-gate.md](designs/2026-12-01-design-review-gate.md)) are hash-locked: editing one would invalidate its review, so their status lives here instead of in a header. Unstamped designs also carry the status as a header line.

Abandoned proposals that nothing links to were moved to [archive/designs/](archive/designs/). Git history and the tag archive/docs-pre-cleanup-2026-12-15 keep every earlier version.

| Design | Status | Review stamp | Evidence |
| --- | --- | --- | --- |
| [2026-11-18-human-click-checkout.md](designs/2026-11-18-human-click-checkout.md) | Implemented | no | Evidence checked 2026-12-15: code on main cites it; all 16 repo paths it names exist. |
| [2026-11-18-human-click-checkout.review.md](archive/designs/2026-11-18-human-click-checkout.review.md) | Implemented | no | Evidence checked 2026-12-15: all 5 repo paths it names exist. |
| [2026-11-19-admin-board-gate-and-money-board.md](designs/2026-11-19-admin-board-gate-and-money-board.md) | Implemented | no | Evidence checked 2026-12-15: code on main cites it; all 8 repo paths it names exist. |
| [2026-11-19-admin-board-gate-and-money-board.review.md](archive/designs/2026-11-19-admin-board-gate-and-money-board.review.md) | Implemented | no | Evidence checked 2026-12-15: all 6 repo paths it names exist. |
| [2026-11-19-owner-audience-tab.md](archive/designs/2026-11-19-owner-audience-tab.md) | Abandoned | no | The proposal was never built: scripts/owner-audience.js, scripts/owner-geo.js and THUMBGATE_AUDIENCE_SALT have never existed on main. | <!-- docs-ref-ignore: states the file was never built -->
| [2026-11-19-owner-audience-tab.review.md](archive/designs/2026-11-19-owner-audience-tab.review.md) | Abandoned with its design (2026-11-19-owner-audience-tab | no | d): never built. |
| [2026-11-20-owner-console-action-queue.md](archive/designs/2026-11-20-owner-console-action-queue.md) | Abandoned | no | Nothing in this spec was built: scripts/owner-actions.js has never existed on main. | <!-- docs-ref-ignore: states the file was never built -->
| [2026-11-20-owner-console-action-queue.review.md](archive/designs/2026-11-20-owner-console-action-queue.review.md) | Abandoned with its design (2026-11-20-owner-console-action-queue | no | d): never built. |
| [2026-11-25-rule-lock-and-pin.md](archive/designs/2026-11-25-rule-lock-and-pin.md) | Abandoned | no | The proposal was never built: there is no rules.lock.json, no scripts/rule-lock.js and no THUMBGATE_RULE_LOCK on main. Pinned checks that do exist ship as thumbgate brief pin. | <!-- docs-ref-ignore: states the file was never built -->
| [2026-11-25-rule-lock-and-pin.review.md](archive/designs/2026-11-25-rule-lock-and-pin.review.md) | Abandoned with its design (2026-11-25-rule-lock-and-pin | no | d): never built. |
| [2026-12-01-as-user-sends-and-honest-repeats.md](designs/2026-12-01-as-user-sends-and-honest-repeats.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5424, #5497, #5513; commit 2a5367e7d names it; code on main cites it. |
| [2026-12-01-design-review-gate.md](designs/2026-12-01-design-review-gate.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5424; commit 52ce5744d names it; code on main cites it. |
| [2026-12-01-gates-engine-redos.md](designs/2026-12-01-gates-engine-redos.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5525; commit dc4701c48 names it; code on main cites it. |
| [2026-12-01-ship-gate-fork-review-readonly.md](archive/designs/2026-12-01-ship-gate-fork-review-readonly.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5510, #5522. |
| [2026-12-01-warm-gate-daemon.md](designs/2026-12-01-warm-gate-daemon.md) | Implemented in part | yes | Part 1, the warm in-process evaluator, shipped in PR #5498 as scripts/gate-check-warm.js. Part 2, the long-lived daemon (scripts/gate-daemon.js, THUMBGATE_GATE_DAEMON), was not built. | <!-- docs-ref-ignore: states the file was never built -->
| [2026-12-02-field-false-blocks.md](archive/designs/2026-12-02-field-false-blocks.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5626; all 7 repo paths it names exist. |
| [2026-12-02-risk-tolerance-register.md](designs/2026-12-02-risk-tolerance-register.md) | Implemented | no | Evidence checked 2026-12-15: commit 5e5a13d25 names it; code on main cites it; all 4 repo paths it names exist. |
| [2026-12-02-secret-approve-once.md](designs/2026-12-02-secret-approve-once.md) | Implemented | yes | Evidence checked 2026-12-15: commit 9e6938859 names it; code on main cites it; all 15 repo paths it names exist. |
| [2026-12-02-severity-aware-blocking.md](designs/2026-12-02-severity-aware-blocking.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5609; commit c880ed0a7 names it; code on main cites it; all 4 repo paths it names exist. |
| [2026-12-03-cloud-metadata-ssrf.md](designs/2026-12-03-cloud-metadata-ssrf.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5656, #5657; commit 0c6bfee17 names it; code on main cites it; all 11 repo paths it names exist. |
| [2026-12-03-cursor-gate-budget.md](designs/2026-12-03-cursor-gate-budget.md) | Implemented | yes | Evidence checked 2026-12-15: commit f555d3774 names it; code on main cites it; all 11 repo paths it names exist. |
| [2026-12-03-one-key-approval-prompt.md](archive/designs/2026-12-03-one-key-approval-prompt.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5676; all 3 repo paths it names exist. |
| [2026-12-03-probe-storm.md](designs/2026-12-03-probe-storm.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5424; code on main cites it; all 12 repo paths it names exist. |
| [2026-12-03-risky-install-check.md](archive/designs/2026-12-03-risky-install-check.md) | Implemented | yes | Evidence checked 2026-12-15: scripts/risky-install-check.js is on main (the profile file named here, config/gates/profiles/risky-installs.json, was not created). | <!-- docs-ref-ignore: states the file was never built -->
| [2026-12-04-field-feedback-a-plus.md](archive/designs/2026-12-04-field-feedback-a-plus.md) | Implemented | yes | Evidence checked 2026-12-15: commit e1d7c1619 names it; all 31 repo paths it names exist. |
| [2026-12-04-routine-size-limit-1000.md](archive/designs/2026-12-04-routine-size-limit-1000.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5713; all 7 repo paths it names exist. |
| [2026-12-05-verify-wait-for-build-sha.md](archive/designs/2026-12-05-verify-wait-for-build-sha.md) | Implemented | yes | Evidence checked 2026-12-15: all 5 repo paths it names exist. |
| [2026-12-06-retire-contributor-pr-dispatch.md](archive/designs/2026-12-06-retire-contributor-pr-dispatch.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5663, #5723. |
| [2026-12-07-claim-free-chat-replies.md](designs/2026-12-07-claim-free-chat-replies.md) | Implemented | yes | Evidence checked 2026-12-15: code on main cites it; all 6 repo paths it names exist. |
| [2026-12-07-command-family-matching.md](designs/2026-12-07-command-family-matching.md) | Implemented | yes | Evidence checked 2026-12-15: code on main cites it. |
| [2026-12-07-field-report-regression-suite.md](archive/designs/2026-12-07-field-report-regression-suite.md) | Implemented | yes | Evidence checked 2026-12-15: commit 2f157bb63 names it; all 9 repo paths it names exist. |
| [2026-12-07-freehand-pre-bash-gate.md](archive/designs/2026-12-07-freehand-pre-bash-gate.md) | Implemented | yes | Evidence checked 2026-12-15: scripts/freehand-hook-gate.js and adapters/freehand/ are on main, and thumbgate freehand-gate is a CLI command. |
| [2026-12-07-ship-gate-evidence-depth.md](designs/2026-12-07-ship-gate-evidence-depth.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5795; commit d032cef8a names it; code on main cites it; all 7 repo paths it names exist. |
| [2026-12-08-agent-cannot-self-approve.md](archive/designs/2026-12-08-agent-cannot-self-approve.md) | Superseded by 2026-12-08-person-only-break-glass | yes | d. Its PR #5839 was closed unmerged; PR #5870 shipped the person-only route instead. Left in docs/designs because a review-stamped design links to it. |
| [2026-12-08-checkout-follow-up.md](archive/designs/2026-12-08-checkout-follow-up.md) | Implemented | yes | Evidence checked 2026-12-15: all 5 repo paths it names exist. |
| [2026-12-08-cursor-hook-fast-path.md](designs/2026-12-08-cursor-hook-fast-path.md) | Implemented | yes | Evidence checked 2026-12-15: commit ab1f3f2b9 names it; code on main cites it; all 6 repo paths it names exist. |
| [2026-12-08-hook-cost-flat-as-store-grows.md](archive/designs/2026-12-08-hook-cost-flat-as-store-grows.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5930 (flat hook cost as the store grows, thumbgate compact). |
| [2026-12-08-paid-orders-from-checkout-sessions.md](archive/designs/2026-12-08-paid-orders-from-checkout-sessions.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5873; all 2 repo paths it names exist. |
| [2026-12-08-person-only-break-glass.md](designs/2026-12-08-person-only-break-glass.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5870; commit 52ee76ebe names it; code on main cites it. |
| [2026-12-08-public-paid-orders-count.md](archive/designs/2026-12-08-public-paid-orders-count.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5873; all 3 repo paths it names exist. |
| [2026-12-08-spend-checkpoint.md](designs/2026-12-08-spend-checkpoint.md) | Implemented | yes | Evidence checked 2026-12-15: commit 09484febb names it; code on main cites it; all 7 repo paths it names exist. |
| [2026-12-08-team-price-warmup-and-copy.md](archive/designs/2026-12-08-team-price-warmup-and-copy.md) | Implemented | yes | Evidence checked 2026-12-15: commit 55192f484 names it; all 8 repo paths it names exist. |
| [2026-12-08-team-self-serve-trial-alerts.md](archive/designs/2026-12-08-team-self-serve-trial-alerts.md) | Implemented | yes | Evidence checked 2026-12-15: commit 55192f484 names it; all 26 repo paths it names exist. |
| [2026-12-09-outbound-thumb-and-agent-satisfy.md](archive/designs/2026-12-09-outbound-thumb-and-agent-satisfy.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5992, #5993, #5994; all 17 repo paths it names exist. |
| [2026-12-10-github-tarball-channel.md](designs/2026-12-10-github-tarball-channel.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #5996, #6008; commit cfcd17581 names it; code on main cites it; all 9 repo paths it names exist. |
| [2026-12-10-passive-learning-foresight.md](designs/2026-12-10-passive-learning-foresight.md) | Implemented | yes | Evidence checked 2026-12-15: commit 874ade5d3 names it; code on main cites it; all 16 repo paths it names exist. |
| [2026-12-11-deny-db-drop-and-windows-rd.md](archive/designs/2026-12-11-deny-db-drop-and-windows-rd.md) | Implemented | yes | Evidence checked 2026-12-15: all 5 repo paths it names exist. |
| [2026-12-11-kiro-deny-packs.md](archive/designs/2026-12-11-kiro-deny-packs.md) | Implemented | yes | Evidence checked 2026-12-15: all 3 repo paths it names exist. |
| [2026-12-11-shim-tarball-first-run.md](archive/designs/2026-12-11-shim-tarball-first-run.md) | Implemented | yes | Evidence checked 2026-12-15: all 5 repo paths it names exist. |
| [2026-12-11-standards-presets.md](archive/designs/2026-12-11-standards-presets.md) | Abandoned | yes | Never built: config/standards/, scripts/standards-crosswalk.js and a thumbgate preset command do not exist on main. Left in docs/designs because a review-stamped design links to it. | <!-- docs-ref-ignore: states the file was never built -->
| [2026-12-12-claude-plugin-dist-branch.md](designs/2026-12-12-claude-plugin-dist-branch.md) | Implemented | no | Evidence checked 2026-12-15: code on main cites it; all 4 repo paths it names exist. |
| [2026-12-12-daily-deploy-and-uptime-check.md](designs/2026-12-12-daily-deploy-and-uptime-check.md) | Implemented | yes | Evidence checked 2026-12-15: code on main cites it; all 11 repo paths it names exist. |
| [2026-12-14-inert-push-text.md](designs/2026-12-14-inert-push-text.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #6274; code on main cites it; all 3 repo paths it names exist. |
| [2026-12-14-legacy-warning-privacy.md](archive/designs/2026-12-14-legacy-warning-privacy.md) | Implemented | yes | Evidence checked 2026-12-15: commit 75c8c68b7 names it. |
| [2026-12-14-npm-staged-release.md](archive/designs/2026-12-14-npm-staged-release.md) | Implemented | yes | Evidence checked 2026-12-15: commit 118c915e5 names it. |
| [2026-12-14-posthog-funnel.md](archive/designs/2026-12-14-posthog-funnel.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #6327; commit f4d0af789 names it. |
| [2026-12-14-ship-gate-token-patterns.md](archive/designs/2026-12-14-ship-gate-token-patterns.md) | Implemented | yes | Evidence checked 2026-12-15: all 7 repo paths it names exist. |
| [2026-12-14-thumb-attribution.md](archive/designs/2026-12-14-thumb-attribution.md) | Implemented | yes | Evidence checked 2026-12-15: all 4 repo paths it names exist. |
| [2026-12-15-delete-unwired-gate-scripts.md](archive/designs/2026-12-15-delete-unwired-gate-scripts.md) | Implemented | yes | Evidence checked 2026-12-15: commit bdf07c4fc names it. |
| [2026-12-15-root-cleanup-round-2.md](designs/2026-12-15-root-cleanup-round-2.md) | Implemented | yes | Evidence checked 2026-12-15: merged PR #6357, #6360, #6362; commit e18ba7f94 names it; code on main cites it. |
| [gate-logic.md](designs/gate-logic.md) | Implemented | no | Evidence checked 2026-12-15: all 1 repo paths it names exist. |
| [owner-admin.md](designs/owner-admin.md) | Implemented | no | Evidence checked 2026-12-15: merged PR #5066; commit ee2e592d3 names it; all 5 repo paths it names exist. |
| [owner-admin.review.md](designs/owner-admin.review.md) | Implemented | no | Evidence checked 2026-12-15: all 3 repo paths it names exist. |
| [project-scoped-dashboard.md](designs/project-scoped-dashboard.md) | Implemented | no | Evidence checked 2026-12-15: merged PR #5065, #5066, #5074. |
| [project-scoped-dashboard.review.md](designs/project-scoped-dashboard.review.md) | Implemented | no | Evidence checked 2026-12-15: all 7 repo paths it names exist. |
| [tech-debt-audit-20261113-review.md](designs/tech-debt-audit-20261113-review.md) | Superseded with the audit it reviews (tech-debt-audit-20261113 | no | d). |
| [tech-debt-audit-20261113.md](designs/tech-debt-audit-20261113.md) | Superseded | no | A point-in-time tech-debt audit of 13 Nov 2026; its removals shipped. Left in docs/designs because review-stamped designs link to it. |
