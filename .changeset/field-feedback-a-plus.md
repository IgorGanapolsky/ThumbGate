---
"thumbgate": minor
---

Faster, quieter gates from a team's field report (4 Dec 2026). Read-only calls (`Read`, `Grep`, `ls`, `git log`) skip the engine: 129 ms to 35 ms median per call. The PreToolUse check has a 1.5 s budget; past it, only the hard blocks decide, so a slow check never stalls a send, commit or push. Cursor's MCP gate is no longer fail-closed and has the same budget. A thumbs-down is now a note by default instead of refusing the next similar call (`THUMBGATE_THUMBS_DOWN_BLOCKS=1` brings refusals back). Deploy and completion checks now look at what the turn ran, not at words, so quotes and "nothing was deployed" no longer fire. Lessons go in once per prompt, scoped to the project, and a lesson the same mistake follows 3 times is retired. Every block writes one line to `~/.thumbgate/blocks.log` (`thumbgate blocks --log`). The IDE extension now installs on Cursor's VS Code base (`engines.vscode ^1.96`). Hard blocks (self-protect, secrets, force-push) are unchanged.
