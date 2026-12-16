# Rules you write first

Write a rule before anything goes wrong, and the ThumbGate hook enforces it on the agent's next shell command.

Put rules in `.thumbgate/rules.json` in a project (commit it to share), or in `~/.thumbgate/rules.json` for every folder:

```json
{ "version": 1, "rules": [
  { "id": "no-deploy", "pattern": "make\\s+deploy-prod", "action": "block", "reason": "Deploys go through the release train." },
  { "id": "ask-migrate", "pattern": "(?i)db\\s+migrate", "action": "ask", "reason": "Migrations need a person." } ] }
```

- **pattern** is a JavaScript regex matched against shell commands only (Bash and aliases such as `exec_command`), as written and as bash would likely read them (quotes, `$'..'`, braces, line continuations).
- **action** is `block`, `ask` (a prompt where the host has one; a refusal in auto mode and CI) or `warn`.
- A file that does not validate stops every tool call except reading files and fixing that file. The message says what is wrong.

**Rules only get stricter.** Adding a rule or making one stricter takes effect at once. A weaker edit, a removed rule or a deleted file does not weaken anything: the hook keeps every version it has seen and enforces all of them. Shell commands that change a `.thumbgate` folder, the ledger or a folder that holds them are refused.

**To retire a rule** (yourself, in your own terminal, not through an agent): remove it from `rules.json`, then remove its id from `~/.thumbgate/authored-rules-ledger.json`, or delete that file to clear every recorded rule. A browser approval flow for this is planned.

**Limits.** Matching is a guess on command text, not a shell parser. It does not see aliases, `eval`, values computed at run time, or scripts the agent writes and runs. Programs running as you outside the hook can change these files. Details: `docs/designs/2026-12-16-authored-rules-core.md`.
