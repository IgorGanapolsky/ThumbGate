---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-01-design-review-gate.md
doc_sha256: 58f23a7b9c6e33ae90b4e6af84f04e418e8b6216554b47d95dd844cf23aa4fa1
reviewer_run: subagent:da6aa9bf4f02cb73
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish)

Fresh subagent, run 1 Dec 2026, loaded with the persona `vendor/elephant-goldfish-model/agents/comprehension.md` and the target doc only (no standard, no other repository file, no conversation). Upstream Stage 6. The subagent was a general-purpose Claude Code subagent that read the persona file, because project agents in `.claude/agents/` register only when a session starts. `reviewer_run` is the sha256 prefix of the harness-issued subagent id. Findings are copied from the reviewer; the Resolution column is the Elephant's.

## What this proposes (reviewer's paraphrase)

The design copies a pinned, unmodified subset of Google's Elephant-Goldfish Model (EGM) into `vendor/elephant-goldfish-model/`. It adds Claude Code and Cursor adapters (agents, commands, a `design-review` skill), so agents can brainstorm, draft, review and resolve designs from the repo with no install step. It adds a deterministic Node/git CI check, `design-review`. That check fails a PR that changes 20 or more lines across protected gate-logic, release or billing paths, unless the PR links (`Design-Doc:`) a design doc under `docs/designs/`. The linked doc must carry a GO stamp whose hash matches the current text, must name every protected file it covers, and must point to three review reports (comprehension, adversarial, readiness) with valid front matter, distinct reviewer run ids and GO with zero blockers. On a PR, the check runs the base branch's copy of the gate and policy, so a PR cannot change the rules it is judged by.

## How the existing system works, per this document (reviewer's paraphrase)

ThumbGate has three risky areas: gates that block agent actions, the release path to npm and Railway, and Stripe billing. These change often and rarely have a written design. EGM was used before only through a plugin installed on one Mac, so cloud sessions and Cursor cannot use it. `scripts/egm-goldfish-packet.js` defines a review packet format, but nothing enforces it. A ship gate auto-merges routine PRs once tests are green, and `summarizeChecks` treats any failing non-optional check as blocking. Required status checks were turned off on 2026-11-18, and direct pushes to `main` are allowed.

## Findings

| # | Severity | Finding | Resolution |
| --- | --- | --- | --- |
| 1 | Major | Standards named but not located; "Stages 6, 7 and 9" assumes upstream numbering. | Doc now gives each standard's vendored path and names the stages. |
| 2 | Major | `reviewer_run` / `author_run` not defined: what they are, where they come from. | Defined in Review evidence with source and example. |
| 3 | Major | "A PR cannot loosen the gate" not tied to its mechanism; `**/*.md` exclusion leaves vendored personas and adapters unprotected; who may add the exempt label unstated. | Goal now names the base-branch mechanism; vendored personas and EGM adapters added to the gate-logic area (overriding the Markdown exclusion through an `alwaysProtect` list); exempt label stated as Igor's only. |
| 4 | Major | Ship gate timing with a pending `design-review` run; "routine" and "optional check" undefined. | Workflow section defines both and states that the merge step waits while any check is pending. |
| 5 | Major | "`docs/claude.md`" confusable with root CLAUDE.md. | Full vendored path given. |
| 6 | Nit | Gate's own three files not listed. | Listed. |
| 7 | Nit | Workflow paths without directory. | Full paths. |
| 8 | Nit | Ten Claude vs eight Cursor agents unexplained. | Explained (synthesizer and bootstrap orchestrator are Claude-only upstream). |
| 9 | Nit | "verdict block" vs stamp block; normalization ambiguous. | One name (stamp block); rule made precise. |
| 10 | Nit | `$PR_LABELS` format. | JSON array, stated. |
| 11 | Nit | "Igor" and "project rule" assume context. | "repository owner (Igor)" and rule location given. |
| 12 | Nit | Vague references to the skill and the scorecard. | Section references given. |
| 13 | Nit | "read-only reviewer types" claimed enforced by the check. | Corrected: read-only comes from the adapters, checked by tests. |

Reviewer's closing line: "I could paraphrase every section, and nothing prevents a reader from understanding the design as a whole."

VERDICT: GO
BLOCKERS: 0
