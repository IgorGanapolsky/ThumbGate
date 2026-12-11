# Linear 2026 launch vs ThumbGate: gap list (11 Dec 2026)

Sources (read 11 Dec 2026): Linear's "Introducing the new Linear" announcement email and linear.app/releases/2026. Both are thin: a one-line description per feature, no dates, no pricing. Ideas and patterns only; nothing copied. Anything not on those pages (pricing, usage numbers) is deliberately not claimed here.

What Linear launched: Workbench (cloud workspace for agents, opt-in beta), Review Agent (code review against product plans and past decisions, beta), Linear Code (issue to tested pull request), Signals (customer feedback into work, waitlist), Documents (specs next to the work), Autopilot (automatic triage, projects and PRs, coming soon).

| Idea | Linear | ThumbGate today | Borrow cost | Expected effect |
|---|---|---|---|---|
| 1. Honest status label on every feature (Beta, Waitlist, Coming soon) on one public release page | releases page | no public release page; changelog lives in GitHub and CHANGELOG.md | small | trust and a reason to return; fits our "honest claims" position. **Shipped in this PR** (`/changelog`) |
| 2. Review against past decisions | Review Agent checks code against plans and prior decisions | prevention rules run on tool calls; nothing reviews a PR diff against thumbed-down lessons | medium: a `thumbgate review-diff` that matches added lines to lessons; touches gate logic so needs `/design-review` | strongest differentiation: our lessons are the "past decisions". Next step |
| 3. One place that shows posture | Workbench as the one workspace | `doctor`, gate stats and enforcement matrix are separate | small to medium: `thumbgate posture` (already the next item from the Kiro Crew study) | clearer first-run value |
| 4. Feedback becomes work | Signals | thumbs feed lessons and rules; no ticket output | medium | useful for teams, not for first Pro sales |
| 5. Specs live with the work | Documents | design docs in `docs/designs/` already gated in CI | none | already covered |
| 6. Automatic triage | Autopilot | repo-zero-backlog schedule and ship gate do this for our own repo | none for the product | not a product gap |
| 7. Issue to PR | Linear Code | out of scope: ThumbGate guards agents, it is not an agent | n/a | skip |

## Ranked next steps

1. Shipped: `/changelog` (idea 1).
2. Design review, then build `review-diff` (idea 2).
3. `thumbgate posture` (idea 3).
