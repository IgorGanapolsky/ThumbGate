---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-08-agent-cannot-self-approve.md
doc_sha256: 6a40d48c6bc3d357d34b2f8998b55cc75df0139bb631dd9301d5b846ff2022d2
reviewer_run: a75e299402a0f2881
verdict: GO
blockers: 0
---

Third comprehension round (rounds one and two were also GO on earlier revisions). A fresh reader paraphrased every section: the design tags every grant with a source, the floor honours only person and break-glass grants, the MCP tool and REST route are routed through a wrapper that forces source agent, Bash commands no longer consult grants for the floor check, the grants file joins the floor, and the doc says plainly that it does not stop an agent running arbitrary code as the same OS user. No Blockers.

## Major

1. Plan step 3 ("judged on its own text") is vague, and the consequence for a person who types `approve <file>` and expects a shell edit is not stated. Resolved in a later revision: Risks now has a "Behaviour change" bullet (Edit and Write honour the grant, shell commands do not).
2. The title and goals overclaim next to the break-glass risk. Resolved: the title now says "supported approval routes", and the break-glass bullet in Risks calls it the largest remaining gap.
3. Plan step 5 did not say why `governance-state.json` was not already protected. Resolved: the Plan and Risks now say the file was not on the floor and is added by this change.
4. A grant for a floor file returns success to the agent while doing nothing there. Resolved: recorded in Risks as accepted.
5. The environment-variable trust assumption was unexplained. Resolved: Risks now explains the stdin-only rule and its cost.

## Nit

Undefined project identifiers, unlinked PR reference, the Detailed Implementation Plan repeating the Plan, and a weak success measure. Accepted; none block implementation.
