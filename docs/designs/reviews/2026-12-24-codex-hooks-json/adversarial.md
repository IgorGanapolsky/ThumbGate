---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-24-codex-hooks-json.md
doc_sha256: f53273a86cdb585475d99340f40fe178a3185a51a609f79d1f8f7e3d8147b510
reviewer_run: a1eb087fb5b081135
verdict: NO-GO
blockers: 2
---

# Adversarial review, third round

The reviewer had the persona file, the feature-spec standard, the document and the repository files. It reported from
reading code and ran nothing.

## Findings and what was done

| Rank | Finding | Resolution |
| --- | --- | --- |
| Blocker B1 | Removal could delete another tool's MCP server in `config.toml` when a comment or note mentioned ThumbGate | Judged by parsed `command` and `args`, comments dropped; test added |
| Blocker B2 | With one rule switched off by the person, a second rule's "ask" reached Codex, which runs it | `forCodex` runs again on the way out; test added |
| Major M1 | A script in a shell heredoc rewrites the hook file unrefused | Accepted trade-off, now named |
| Major M2 | The doc understated default-mode refusals and overstated the override | Doc, guide and refusal text corrected |
| Major M3 | `continue` and `stopReason` on a deny would make Codex run the call | Codex gets only documented fields; test added |
| Nit N1 | The adapter file called two unread tables hooks | Comment and guide corrected |
| Nit N2 | `config.json` removal used the mention test | Ownership test; test added |
| Nit N3 | Repair and custom homes under Codex's MCP environment | Accepted trade-off (not verified) |
| Nit N4 | No alternative recorded for refusing every "ask" | Added |

The resolutions have not been reviewed by a fresh reviewer, so this stays NO-GO.

## Earlier rounds

Second round (run af270e7ec97bd19c0, document hash
acf5bcbfca48f581c841cc856967de30f8982c2b7a939c7f29e032a83fe10c08):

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

First round (run a4b62fb5335321c76, document hash
35187a6b934979f1f6f426e1372d5f8ea1644bac43c1031c103253e75a56ad8c): its Blocker was that `apply_patch` was unknown to
every gate, fixed before round two.

VERDICT: NO-GO
