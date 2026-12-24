# Tool-inventory gate (opt-in)

Written rules are context, not enforcement. This profile turns "read our tool list before suggesting a new tool" into a check that runs before the tool call.

Turn it on: `THUMBGATE_EXTRA_GATES=<path>/tool-inventory-read.json`, or copy it to `~/.config/thumbgate/extra-gates.json`. Nothing changes for anyone who does not.

Lift it for the session: write a file naming the inventory you read and the listed tools you checked, then `thumbgate satisfy --gate tool_inventory_read --evidence <absolute path>`. Free text or a missing file does not count.

Catches (tool calls): connector, plugin and skill suggestion tools (`suggest_connectors`, `SuggestConnectors`, `SuggestPluginInstall`, `SearchPlugins`, `SearchMcpRegistry`, `SuggestSkills`, `SearchSkills`); Bash global installs (`npm i -g`, `brew install`, `pipx install`), `curl | sh`, and URLs containing sign-up, register, get-started or create-account.

Cannot catch: wording in a chat reply or a post ("try Buffer"), because that is not a tool call; a sign-up reached through a browser tool without those words in the URL; any session where the agent's hooks do not run. In Claude Code cloud threads of a project, repository `.claude/settings.json` hooks do not run, so use a plugin enabled on the account.
