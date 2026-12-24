---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-24-codex-hooks-json.md
doc_sha256: 35187a6b934979f1f6f426e1372d5f8ea1644bac43c1031c103253e75a56ad8c
reviewer_run: a85c28647134d5243
verdict: GO
blockers: 0
---

# Comprehension review

Read the persona file and the document only.

## Summary the reviewer gave back

`init --agent codex` writes ThumbGate's pre-tool-call hook into `hooks.json` in the Codex home (honoring `CODEX_HOME`), the hook calls a shared launcher, a gate refuses agent writes to `hooks.json` and `config.toml`, removal takes out only ThumbGate's entries, and the person approves the hooks once with `/hooks`.

## Findings (Blocker: none)

| # | Major | Resolution in the revised doc |
| --- | --- | --- |
| 1 | Repair at MCP start never explained | Plan 7 |
| 2 | Launcher lifecycle does not connect; override unnamed | Plan 3 and 6 |
| 3 | "Runs ThumbGate" is undefined | Plan 2 |
| 4 | Fate of old `config.json` entries | Plan 2 |
| 5 | What protects the launcher | Accepted trade-offs: nothing does |
| 6 | Which path forms are matched | Table under Plan 5, Accepted trade-offs |
| 7 | Rollback strands the hook files | Rollback paragraph |
| 8 | Consequences of the trust step | Plan 8 |

Nits (undefined "Elephant" and "gate", unnamed guide and home names, unexplained bypass flag, files with no plan item) were fixed in the revised doc.

VERDICT: GO
