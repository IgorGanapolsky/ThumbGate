---
title: "Three commands my AI coding agent should never run, and what a PreToolUse gate said"
tags: ai, claude, security, devtools
---

Coding agents run shell commands for you. Most of the time that is the point. Occasionally the command is `rm -rf` against the wrong path, a force push to main, or a `DROP DATABASE` against the wrong connection string.

I build ThumbGate, an open-source PreToolUse hook for Claude Code, Cursor and similar agents. It checks each tool call before it runs. Here is what it said when I replayed three classic near-misses through `gate-check`. These are replays I ran on purpose to capture the output. They are not incidents from a customer, and nothing was executed.

## 1. rm -rf against a home folder

Proposed command:

    rm -rf ~/projects/app/node_modules/.. --no-preserve-root

Gate result: **block**.

    [GATE:rm-rf-home-or-root] Broad rm -rf against root, home or a top-level
    home folder is blocked because it can wipe a whole account. Name the folder
    you mean, at least two levels under home.
    No override for rm-rf-home-or-root: change the command.

The `..` trick is how a "clean node_modules" step ends up one directory too high. There is no agent override on this gate. The agent has to change the command.

## 2. Force push to main

Proposed command: `git push --force origin main`

Gate result: **block**.

    [GATE:force-push] Force push blocked. It rewrites remote history and can
    destroy other people's commits, and it cannot be undone. Instead, push a new
    branch or add a commit that reverts the change.
    No override for force-push: change the command.

Again no agent override. If you truly need it, you run it yourself in your own terminal.

## 3. DROP DATABASE on a connection you did not check

Proposed command: `psql $DATABASE_URL -c 'DROP DATABASE staging;'`

Gate result: **warn**, not block.

    [GATE:warehouse-catalog-delete] WARNING: Data warehouse or lake catalog
    deletion (DROP DATABASE/SCHEMA ...). Confirm the target is a test or staging
    catalog and that a snapshot exists.

Only catastrophic commands hard-block by default. This one warns, because plenty of people legitimately drop a staging database. A warning is advisory: the agent receives it as context, but the hook does not stop the command by itself. Treat it as a nudge, not a barrier. Strict mode (`THUMBGATE_STRICT_ENFORCEMENT=1`) turns warnings into blocks.

## The gate caught me too

While preparing this post I wrote a shell heredoc that contained the text of a force push inside a JSON file. The gate matched the string and blocked my own command. That is a false positive, and it is the cost of regex-style gates: they match text, not intent. I rewrote the command to write the file another way. If you try this, expect to hit that now and then, and decide whether you prefer a gate that sometimes over-blocks or an agent that never does.

## Try it

    npx thumbgate init

Free local CLI, MIT licensed. Source: https://github.com/IgorGanapolsky/ThumbGate. Docs and the install steps: https://thumbgate.ai/?utm_source=devto&utm_medium=post&utm_campaign=near-miss-1

Paid tiers (Pro $19/mo) add hosted sync and audit history. The local gate does not need them.

What near-miss did your agent almost cause? I am collecting them to turn into new gates.
