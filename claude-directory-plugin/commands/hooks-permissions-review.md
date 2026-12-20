---
description: Inspect this project's Claude Code hooks and permission rules and flag gaps, broad allow rules, and hooks that cannot deny.
argument-hint: "[optional settings file]"
allowed-tools: Read, Grep, Glob, LS
---

Use the thumbgate-hooks-permissions-review skill to review this project's Claude Code hooks and permission rules. Only read files; do not run hook scripts or edit settings.

If a settings file was named, start there: $ARGUMENTS

Read .claude/settings.json, .claude/settings.local.json and the hook scripts they reference. For each hook, report the event, matcher and command, and whether it can deny. For permissions, flag broad allow rules and missing deny rules. Finish with smallest-first fixes, including the exact rule text to add.
