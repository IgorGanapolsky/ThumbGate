---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-04-field-feedback-a-plus.md
doc_sha256: af5d950db8049b170753c56d77b6fc577718f3858893dc447b70ecb346486325
reviewer_run: subagent:ae5f083f8f858f244
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish, naive reader)

Read the first revision of the doc only. Verdict GO, 0 blockers, 6 Major, 10 Nit.

## Findings and resolution

| # | Rank | Finding | Resolution in the revised doc |
| --- | --- | --- | --- |
| 1 | Major | Five similar names (`hardDeny`, `HARD_DENY_GATE_KEYS`, `DEFAULT_HARD_BLOCK_GATE_IDS`, default hard block, `earnedHardBlock`) for two groups, with no stated relation. | Added a Glossary that defines each and which group it belongs to. |
| 2 | Major | How `failClosed` caused the stall is unexplained; what a crash does after removing it; why shell and MCP gates differ. | Glossary defines `failClosed`; the stall is the check's own time. The MCP hook now keeps `failClosed` (after the adversarial review), so both Cursor gates deny on crash. |
| 3 | Major | Whether state writes still happen after a timeout, and whether the full check keeps running. | Plan item 2 states it: the command is recorded, the process exits, remaining writes are skipped; listed under Accepted trade-offs. |
| 4 | Major | Undefined project terms (lesson, holds, canary gate, floor, deploy-proof, anti-claim, STAGE, sandbox, newer runtime...). | Glossary and inline definitions added. |
| 5 | Major | Cursor's VS Code version and the publish step are missing. | Problem 8 cites the Cursor forum threads; the plan names the publish workflow. |
| 6 | Major | Files list did not match the plan (`hook-auto-capture`, `block-report.js`). | Files list now says what each file changes. |
| 7 | Nit | Two different `UNSAFE_SHELL` lists; unknown flags vs unknown verbs. | One full list in plan item 1; trade-off reworded. |
| 8 | Nit | Canary hit outcome not stated. | Stated: full check. |
| 9 | Nit | Step 6 omitted "the reply claims a deploy". | Plan item 5 lists all three conditions. |
| 10 | Nit | Negation, hypothetical and check rules not given. | Listed in plan item 5. |
| 11 | Nit | Three budgets with no reason. | Reason given for each. |
| 12 | Nit | `runAsync` vs `runAsyncCore`. | Relation stated. |
| 13 | Nit | Log records more than blocks; DECISION values not listed. | Values listed in plan item 6. |
| 14 | Nit | "Retires" undefined. | Defined in the Glossary. |
| 15 | Nit | 50 ms target appears late; no measured numbers. | Target in Problem 2; Results table added. |
| 16 | Nit | "Regression-tested" unclear. | Plan item 4 says what is checked and where. |

VERDICT: GO
BLOCKERS: 0
