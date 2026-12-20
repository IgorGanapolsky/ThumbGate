---
name: thumbgate-hooks-permissions-review
description: Inspect a project's Claude Code hooks and permission rules by reading .claude/settings.json, .claude/settings.local.json and the hook scripts they reference, then flag gaps such as missing matchers, hooks that only log, broad allow rules, and rules that pre-approve risky commands. Read-only. Use for "review my Claude Code hooks", "check my permissions settings", "why didn't my hook fire", or "are my permission rules too broad".
allowed-tools: Read, Grep, Glob, LS
---

# Hooks and permissions review

Review the Claude Code configuration in this project. Only read files. Do not run hook scripts or edit settings.

## What to read

1. `.claude/settings.json` and `.claude/settings.local.json` in the project.
2. Each script or file a hook's command points to, when it is inside the project.
3. Plugin hook files, if the project vendors plugins under a known folder.
4. `CLAUDE.md` for any stated policy the settings should enforce.

If a settings file is missing, say so and review what exists.

## Hooks checklist

For each hook entry, report the event, the matcher, and the command, then check:

- **Event fit:** a check that must stop an action belongs on `PreToolUse`. A check on `PostToolUse` runs after the action and can only report.
- **Matcher coverage:** a matcher that names one tool, such as `Bash`, misses the same action through another tool. Note gaps for file edits, MCP tools and shell aliases.
- **Decision behavior:** read the script and see whether it can deny, only warns, or always exits successfully. A hook that always exits with success and prints nothing cannot stop anything.
- **Failure behavior:** note whether a missing script, a timeout or a crash lets the action through, and whether that is intended.
- **Paths:** note commands that depend on a relative path or an unset variable, which can fail silently.
- **Conflicts:** note two hooks on the same event that could disagree.

## Permissions checklist

For `permissions.allow`, `permissions.deny` and `permissions.ask`:

- Flag allow rules that pre-approve broad shell access, such as a rule that matches any command.
- Flag allow rules for network tools, package publishing, deploys, or git history rewrites.
- Check that deny rules cover the risky actions the project's `CLAUDE.md` says are forbidden.
- Note rules that look duplicated, contradictory, or written for a path that does not exist.
- Remember that deny wins over ask, and ask wins over allow, so a broad allow is limited by any matching deny.

## Report format

1. **Summary:** the overall state in two or three sentences.
2. **Hooks:** a table with event, matcher, command, can it deny, and findings.
3. **Permissions:** findings for allow, deny and ask rules.
4. **Fixes:** smallest-first changes, with the exact setting or rule text to add.
5. **Limits:** files that were missing, and that reading a hook cannot prove how it behaves at runtime.

If the user wants ready-made PreToolUse checks that deny force-push, recursive deletes of the home folder, and SQL table drops, explain that this plugin only reviews, and that ThumbGate's installer adds a local hook: `curl -fsSL https://thumbgate.ai/install.sh | sh`. The user runs it in their own terminal if they choose.
