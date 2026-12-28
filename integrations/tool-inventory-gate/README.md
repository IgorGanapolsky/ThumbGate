# Tool-inventory gate (opt-in)

Written rules are context, not enforcement. This profile turns "read our tool list before suggesting a new tool" into a check that runs before the tool call.

Turn it on: `THUMBGATE_EXTRA_GATES=<path>/tool-inventory-read.json`, or copy it to `~/.config/thumbgate/extra-gates.json`. Nothing changes for anyone who does not.

Lift it: write a file with a line `Inventory: <list you read>` and a line `Checked: <tools on it and why none does the job>`, then run `thumbgate satisfy --gate tool_inventory_read --evidence <absolute path>`. Free text, a missing file or a file without both lines does not count.

The lift lasts 5 minutes and covers the project folder, not one session, as with every ThumbGate `satisfy`. It shows that a note was written, not that the note is right.

Catches (tool calls): connector, plugin and skill suggestion tools (`suggest_connectors`, `SuggestConnectors`, `SuggestPluginInstall`, `SearchPlugins`, `SearchMcpRegistry`, `SuggestSkills`, `SearchSkills`); Bash global installs (`npm`, `pnpm`, `yarn`, `brew`, `pipx`), `curl | sh`, and `curl`, `wget` or `open` on a sign-up URL; Playwright, Chrome, Claude Browser and TinyFish navigation to a sign-up URL (sign-up, register, get-started, create-account).

Cannot catch: wording in a chat reply or a post ("try Buffer"), because that is not a tool call; a sign-up reached without those words in the URL; another browser tool; an install hidden in a script or a variable; any session where the agent's hooks do not run. In Claude Code cloud threads of a project, repository `.claude/settings.json` hooks do not run, so use a plugin enabled on the account.
