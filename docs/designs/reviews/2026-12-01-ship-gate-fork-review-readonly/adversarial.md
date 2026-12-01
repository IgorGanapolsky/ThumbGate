---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-01-ship-gate-fork-review-readonly.md
doc_sha256: 7f6451dce918a005c29d82287f1b0cc68fd37a08ce297cb4675cc2fec015a140
reviewer_run: a3bc58d5821c5bc19
verdict: GO
blockers: 0
---

# Adversarial review

Fresh egm-design subagent, persona vendor/elephant-goldfish-model/agents/design_critic.md, standard feature-spec-standard.md, read the doc plus .github/workflows/ship-gate.yml, contributor-pr-dispatch.yml, scripts/ship-policy.js and .github/dependabot.yml.

What holds up: the condition is correct (ship-gate.yml:46, :87, :159, :173); it fails safe when the fork is deleted (null head repo); concurrency is handled (no label on review events, so fork review runs get -fork-readonly); every write call (sticky step, flag, merge) is gated; ship-policy.js evaluate only makes GET calls; the test job has no token.

## Findings and resolution

1. Major: the doc overstated the trusted-fork write path; contributor-pr-dispatch.yml does not fire on reviews, so a review no longer unblocks a trusted fork PR (steward/push does). Resolved: Problem states the dispatch triggers; Accepted trade-offs records the up-to-an-hour delay and that it is not a regression.
2. Major: Dependabot same-repo runs also get a read-only token and are not covered; the "payload already tells us" rejection was too strong. Resolved: Dependabot is a stated non-goal with the fix to apply if it fails; the runtime-check rejection is reworded.
3. Major: workflow_run follow-up alternative missing. Resolved: added under Alternatives, deferred with the trade-off.
4. Major: condition copied four times with no test. Resolved: recorded under Accepted trade-offs (a separate ship-gate.yml change with its own design review).
5. Nit: pull_request_target does not fire on reviews. Resolved: stated as the primary reason.
6. Nit: "trusted main" checkout only holds on dispatch runs. Resolved: added to Risks.
7. Nit: no Goals/Non-goals. Resolved: section added.
8. Nit: verification lacked evidence. Resolved: Observed now cites #5435's head-commit check runs and labels.
9. Nit: revert would itself need a design link. Resolved: noted in the rollback step.

VERDICT: GO
