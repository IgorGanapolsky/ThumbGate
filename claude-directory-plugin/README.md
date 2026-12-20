# ThumbGate: guardrail reviews for Claude Code

ThumbGate reviews the guardrails around an AI coding agent before a risky action runs. This plugin gives Claude three read-only review skills and three matching slash commands. They read the files in your project, explain what they find, and suggest concrete fixes. The plugin ships only Markdown, JSON and one PNG icon: it installs nothing, runs no commands, starts no servers, and sends nothing anywhere.

## What you can do with it

- **Audit a repo's agent guardrails.** Ask "audit this repo's agent guardrails" or run `/thumbgate:guardrail-audit`. Claude reads the agent settings, hook configuration, permission rules, CI workflows and ignore files, then reports which risky actions have a guardrail, which rely on the model's judgment alone, and what to add first.
- **Check a command before it runs.** Ask "is `git push --force origin main` safe here?" or run `/thumbgate:destructive-command-review <command>`. Claude classifies the command's risk (data loss, history rewrite, secret exposure, deploy or publish, spend), names what it would touch, and proposes a safer form or a check to run first.
- **Inspect Claude Code hooks and permissions.** Ask "review my Claude Code hooks and permissions" or run `/thumbgate:hooks-permissions-review`. Claude reads `.claude/settings.json`, `.claude/settings.local.json` and any hook scripts they reference, then flags missing matchers, broad allow rules, hooks that never deny, and permission rules that pre-approve risky commands.

## What this plugin does not do

These skills review and advise. They do not stop a tool call. Stopping a call before it runs needs a PreToolUse hook installed in Claude Code. If you want that live enforcement, ThumbGate's installer adds the hook:

```bash
curl -fsSL https://thumbgate.ai/install.sh | sh
```

Run that command yourself, in your own terminal, only if you want it. The plugin never runs it for you. See the [installation guide](https://thumbgate.ai/guide) and [coverage limits](https://thumbgate.ai/#coverage).

## Privacy

The plugin reads project files only when you ask for a review. It has no hooks, no MCP server and no network access of its own. See the [privacy policy](https://thumbgate.ai/privacy).

## Support

Guide: https://thumbgate.ai/guide. Help: https://thumbgate.ai/support. Issues: https://github.com/IgorGanapolsky/ThumbGate/issues.
