# Rules you write first

Write a rule before anything goes wrong, and the ThumbGate hook enforces it on the agent's next shell command.

Put rules in `.thumbgate/rules.json` in a project (commit it to share), or in `~/.thumbgate/rules.json` for every folder:

```json
{ "version": 1, "rules": [
  { "id": "no-deploy", "pattern": "make\\s+deploy-prod", "action": "block", "reason": "Deploys go through the release train." },
  { "id": "ask-migrate", "pattern": "(?i)db\\s+migrate", "action": "ask", "reason": "Migrations need a person." } ] }
```

- **pattern** is a JavaScript regex matched against shell commands only (Bash and aliases such as `exec_command`), as written and as bash would likely read them (quotes, `$'..'`, braces, line continuations).
- **action** is `block`, `ask` or `warn`. `ask` shows a real prompt only in Claude Code; other hosts, auto mode and CI refuse the call.
- **Where rules apply:** the user file everywhere, plus every folder with a `.thumbgate` folder found up to 64 levels above the host's project folder (`CLAUDE_PROJECT_DIR`, Cursor's workspace roots, `THUMBGATE_PROJECT_DIR` if you set it), the hook's cwd and the process cwd.
- A file that does not validate stops every tool call except reading files and fixing that file. The agent is asked before editing a project rules file and refused under `~/.thumbgate`, so you fix a broken user file yourself.
- Cost: about 140 ms on every tool call wherever a rule applies, none elsewhere.

**Test your pattern first; mistakes stick.** Adding a rule or making it stricter (warn, then ask, then block) takes effect at once. Any other edit, including a typo fix or a new reason, adds a version next to the old one, and both stay enforced. A removed rule or a deleted file weakens nothing. The ledger holds at most 1,000 versions (reason edits count); past that every call is refused until you clean it up. Shell commands that change a `.thumbgate` folder, the ledger or a folder that holds them are refused. The validator rejects a pattern that matches two of a few everyday commands (`ls`, `git status`, `npm test`, ...), but try it with `node -e` against the commands you mean before you save it.

**To retire a rule**, in your own terminal (not through an agent): remove it from `rules.json`, then remove its versions from `~/.thumbgate/authored-rules-ledger.json`, which looks like `{"version":2,"files":{"project:<real path>"|"global":{"<id>":[...]}}}`:

```bash
node -e 'const f=require("os").homedir()+"/.thumbgate/authored-rules-ledger.json",l=require(f);for(const k in l.files)delete l.files[k][process.argv[1]];require("fs").writeFileSync(f,JSON.stringify(l))' no-deploy
```

Deleting the ledger file clears every recorded rule. A browser approval flow for this is planned.

**Limits.** Matching is a guess on command text, not a shell parser. It does not see aliases, `eval`, values computed at run time, or scripts the agent writes and runs. Programs running as you outside the hook can change these files. Details: `docs/designs/2026-12-16-authored-rules-core.md`.
