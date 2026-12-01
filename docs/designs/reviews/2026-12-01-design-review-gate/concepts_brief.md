# Concepts brief: design-review gate (Elephant-Goldfish adoption)

Phase: egm-brainstorm (Elephant). No code was written in this phase. Date: 1 Dec 2026.
Run unattended: Igor asked for the result ("get to 100/100 and A+") and does not answer design questions, so the Elephant answered its own clarifying questions from the repository and project memory. Each answer below is marked as an assumption.

## The idea

Make Google's Elephant-Goldfish Model (EGM) the way ThumbGate designs risky changes: an Elephant with full context brainstorms and drafts a design doc, stateless Goldfish subagents review it, and CI refuses non-trivial gate-logic, release and billing changes that lack a design doc with a GO verdict.

## Clarifying questions and answers

1. Which harnesses? Claude Code (cloud and Mac) and Cursor, the two this repo already wires hooks for (`.claude/settings.json`, `.cursor/hooks.json`). Assumption: Codex and Antigravity can install the upstream plugin directly and are out of scope.
2. Install the upstream plugin or vendor it? Vendor a pinned, unmodified subset. Cloud sessions start from a fresh clone and may not reach the plugin marketplace; a pin keeps reviews reproducible. Assumption: updates are manual and rare.
3. What counts as non-trivial? A change that edits 20 or more lines in the gate-logic, release or billing paths. Tests and Markdown do not count. Assumption: smaller edits are hotfix-sized; the threshold is a policy value and can drop to 0.
4. What does "Goldfish review passed" mean in CI? CI cannot run an LLM (no paid tools, no keys in PR workflows). It checks the recorded evidence: three reports (comprehension, adversarial, readiness) from three distinct fresh reviewer runs, each GO with 0 blockers, readiness on the final text, a stamp whose hash matches the doc, and every changed protected file named in the doc.
5. Who can bypass? Assumed at brainstorm time: only Igor, with a `design-review-exempt` label. The adversarial Goldfish showed a label cannot be authenticated when agents run under the owner's identity, so the label was dropped (see the adversarial report).
6. Can a PR weaken the gate? On a PR, the workflow runs the gate and policy from the base branch, like `config/ship-policy.json`.
7. Does it block merges? There are no required status checks on `main` (Igor, 2026-11-18). The ship gate waits for every check to be green before it merges, so a red design-review check blocks auto-merge. Direct pushes to `main` get a red commit status as a signal.

## Goldfish challenge on the brief (Elephant self-check, not a review)

- Fake reports: an agent could write GO reports without running reviewers. Accepted risk; the check makes faking an explicit fabrication rather than an omission, and reviewer_run ids are recorded.
- Splitting changes under 20 lines: possible. Accepted; the skill forbids it and the threshold is tunable.

## Agreed direction

Vendor upstream EGM at a pinned commit; add Claude Code and Cursor adapters (agents, commands, rule); add `scripts/design-review-gate.js`, `config/design-review-policy.json` and `.github/workflows/design-review.yml`; a `design-review` skill with the procedure; tests. Dogfood: this change itself is the first design reviewed under the gate it adds.
