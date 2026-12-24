---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-24-codex-hooks-json.md
doc_sha256: acf5bcbfca48f581c841cc856967de30f8982c2b7a939c7f29e032a83fe10c08
reviewer_run: af270e7ec97bd19c0
verdict: NO-GO
blockers: 2
---

# Adversarial review, second round

The reviewer had the persona file, the feature-spec standard, the document and the repository files. It reported from
reading code and ran nothing. A first round (run a4b62fb5335321c76, document hash
35187a6b934979f1f6f426e1372d5f8ea1644bac43c1031c103253e75a56ad8c) was also NO-GO: its Blocker was that `apply_patch`
was unknown to every gate, fixed before this round.

## Findings and what was done

| Rank | Finding | Resolution |
| --- | --- | --- |
| Blocker B1 | A multi-file patch passed self-protection unless the protected file was last | Each file judged on its own; test added |
| Blocker B2 | The security baseline saw neither paths nor content of a Codex patch, so a patch could remove the launcher | Patch judged per file; test added |
| Major M1 | Removal could delete another tool's `config.toml` hook table that only mentions ThumbGate | Judged by what the table runs; test added |
| Major M2 | Guide and adapter still pointed at the frozen npm package | Installer route, `/hooks` and removal |
| Major M3 | The repair at MCP start could undo removal or wire a home never set up | Repairs only where ThumbGate is registered; test added |
| Major M4 | `~/` and `$HOME/` spellings of a custom home were not protected | Added; test added |
| Major M5 | An indented patch header dropped the check | Leading space allowed; unreadable patches flagged; test added |
| Major M6 | Codex's own switch may turn hooks off | Accepted trade-off (command not verified) |
| Nit N1 | Shell-run patches ignore `cd`; quoted patches can be refused | Accepted trade-off |
| Nit N2 | `config.json` cleanup used a looser ownership test | Same test as `hooks.json`; test added |
| Nit N3 | Hook failure behaviour not discussed | Plan section |
| Nit N4 | Sample JSON in the guide was incomplete | Completed |

While resolving these the author also found that Codex does not support "ask" and runs the call (Plan step 9). The
reviewer did not report it.

VERDICT: NO-GO
