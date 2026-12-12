# ThumbGate for Pydantic AI Pax

[Pax](https://pydantic.dev/docs/ai/pax/) is Pydantic's terminal coding agent. It runs commands from the
`hooks` table of a project's `.clai/settings.json`. A `before_tool` command gets the call as JSON on stdin
and stops it by exiting `2`; Pax then hands the command's stderr to the model as the tool's result, so the
agent can adjust. ThumbGate's `pax-gate` speaks exactly that contract.

## Set up

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh
thumbgate init --agent pax
```

The script installs the newest GitHub release after checking its SHA-256 (macOS, Linux and WSL). On native Windows, or without a global install, use `npx thumbgate init --agent pax`; npm is frozen at 1.93.0 while it reviews our publishing account, so that gives you an older release.

This adds one `before_tool` entry to `.clai/settings.json` (existing hooks are kept, and running it twice
adds nothing). Pax keeps project hooks off until you approve them, so start Pax and run:

```
/plugins enable project_hooks
```

Pax turns project hooks off again whenever the table changes, so run it again after editing the file.
To use ThumbGate in every repository instead, save the same entry as your own `hooks` plugin settings:
`/plugins add hooks pydantic_ai_pax.builtin_plugins.hooks '{"before_tool": [...]}'`.

Manual config (also in `settings.json` next to this file in the repository):

```json
{
  "hooks": {
    "before_tool": [
      {"command": ["npx", "--yes", "--package", "thumbgate@latest", "thumbgate", "pax-gate"], "timeout": 30}
    ]
  }
}
```

## What it checks

| Pax tool | Checked as |
|---|---|
| `shell` | `Bash` command |
| `run_code` (code mode) | the snippet text, as a command, so `shell("rm -rf /")` inside it is caught |
| `write_file`, `edit_file` | `Write`, `Edit` / `MultiEdit` (secret and protected-file gates) |
| `read_file`, `grep`, `find_files`, `list_files` | `Read`, `Grep`, `Glob` |
| anything else (MCP, plugins) | its own name and arguments, so thumbs-down rules on it still match |

Default policy is unchanged: catastrophic commands and secrets exit `2`, everything else warns and runs.
If ThumbGate itself cannot decide (bad input, engine error) it exits `2` and says why: it fails closed.
The agent also cannot switch ThumbGate off: a `write_file`, `edit_file` or shell call that would remove or rewrite the
hooks table in `.clai/settings.json` is blocked (`self-protect-pax-hooks`), the same way `.claude/settings.json` is protected.
Every checked call lands in `npx thumbgate scorecard`, the same proof of value Claude Code users get.

Thumbs-down feedback works the same as elsewhere: `npx thumbgate capture --feedback=down --context "..."`
or the ThumbGate MCP server (`.clai/mcp_servers.json` or `.mcp.json`, approved with `/mcp trust accept`).

Pax is MIT-licensed by Pydantic Services Inc. This adapter is ThumbGate's own code; it only follows the
hook contract documented in Pax's `PLUGINS.md` ("Lifecycle hooks: commands from settings").
