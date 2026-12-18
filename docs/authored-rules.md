# Rules you write first

Set a rule before the first incident. ThumbGate checks it on the agent’s next shell command. Save this JSON in `.thumbgate/rules.json` in the project or `~/.thumbgate/rules.json` for all projects. Commit a project file to share it.

```json
{ "version": 1, "rules": [
  { "id": "no-deploy", "pattern": "make\\s+deploy-prod", "action": "block", "reason": "Deploys go through the release train." },
  { "id": "ask-migrate", "pattern": "(?i)db\\s+migrate", "action": "ask", "reason": "Migrations need a person." } ] }
```

- **Pattern.** A JavaScript regular expression checks shell commands, including Bash aliases such as `exec_command`. ThumbGate checks literal text and common shell forms including quotes, braces and line continuations. Validation and matching have time limits.
- **Action.** Choose `block`, `ask` or `warn`. Only Claude Code can prompt for approval. Other hosts, auto mode and CI deny an `ask` command. An authored approval stays mandatory if a built-in check also refuses the command. Dashboard exceptions cannot lift these refusals. A `warn` rule can appear alongside a task-scope warning. Mandatory checks still take precedence.
- **Scope.** The hook checks the user file and walks up to 64 levels from host project and workspace roots, `CLAUDE_PROJECT_DIR`, `THUMBGATE_PROJECT_DIR` and the hook and process working directories. Invalid files stop tool calls except for reads and repairs allowed by editor permissions.
- **Validation.** Check examples you want to match and ordinary commands you want to allow. ThumbGate rejects patterns that match two or more of its everyday examples. Strengthening an action from warn to ask or block takes effect immediately. Other changes, even a new reason, add versions. Removing a file leaves recorded rules in force. Exceeding 1,000 versions blocks non-read calls until you repair the ledger.
- **Retiring a rule.** Pause agent sessions and work outside the agent. Remove the rule from its source file, then back up `~/.thumbgate/authored-rules-ledger.json`. In the version 2 ledger, open `files`, select `global` or the matching `project:<real path>` and remove only the intended ID and its versions. Preserve the rest of the JSON. Removing the ledger clears recorded rules in every scope.
- **Limits.** The hook checks command text. It cannot reliably predict shell aliases, runtime values or scripts, and same-user processes outside the hook can change local files. See the [design and measurements](designs/2026-12-16-authored-rules-core.md).
