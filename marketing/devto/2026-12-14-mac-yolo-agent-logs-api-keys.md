---
title: Your coding agent saved your API keys in plain text. Here's where.
published: true
tags: claudecode, security, macos, ai
canonical_url: https://macyolosafeguards.io/redact-api-keys-from-agent-logs/
cover_image: https://macyolosafeguards.io/og/home.png
---

Coding agents keep a full transcript of every session on your Mac. When an agent reads a `.env` file, runs `curl` with a bearer token, or prints a config, that key is now also saved in plain text in the transcript.

Nobody deletes those files. They sit in your home folder, get picked up by backups and synced folders, and end up attached to bug reports.

## Where the transcripts are

| Agent | Folder |
|---|---|
| Claude Code | `~/.claude/projects/` (`.jsonl` files) |
| Codex | `~/.codex/sessions/` (`.jsonl` files) |
| oh-my-pi | `~/.omp/agent/sessions/` (`.jsonl` files) |
| Grok CLI | `~/.grok/` (`.jsonl`, `.json`, `.log` and `.ndjson` files) |

## Check yours in one command

This counts the transcripts that contain something shaped like an Anthropic, OpenAI (`sk-proj-`), GitHub, AWS or Stripe key. It prints one number, never the keys. It can take a few minutes on large folders. Remove `| wc -l` to see the file names instead.

```bash
grep -rlE 'sk-ant-[A-Za-z0-9_-]{20,}|sk-proj-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{36}|AKIA[0-9A-Z]{16}|sk_live_[A-Za-z0-9]{20,}' \
  ~/.claude/projects ~/.codex/sessions ~/.omp/agent/sessions ~/.grok 2>/dev/null | wc -l
```

It's a rough check. It misses plain `sk-` keys, Google and Slack keys, private keys and passwords.

If the number isn't zero, two things are true:

1. **Treat those keys as exposed and rotate them.** Cleaning a log later doesn't undo the time the key sat there.
2. **Don't just delete the files.** You lose your session history, and editing one by hand while an agent is still writing to it can corrupt it.

## What I built for the second part

[Mac YOLO Safeguards](https://macyolosafeguards.io/?utm_source=devto&utm_medium=article&utm_campaign=agent-log-secrets) is a free menu bar app for Macs that run coding agents. Among other things, it scans those four folders for files changed in the last 30 days and shows how many secrets it found. When it finds some, you click once, then again within 5 seconds to confirm. It replaces each secret it recognises with a marker such as `[REDACTED:openai-key]`. Everything else in the transcript stays byte for byte the same, so you keep your history.

What it doesn't do, so you know where the edges are:

- It recognises Anthropic, OpenAI, GitHub, Stripe, AWS, Google and Slack keys and private keys, and in some cases a value labelled exactly `password`, `secret`, `api_key` or `token` in double quotes. An unquoted `password=hunter2` is not caught. A clean result is a first pass, not proof.
- Files written to in the last 2 minutes are skipped, but a file that has been quiet for 2 minutes is rewritten even if a session still has it open. Finish or close agent sessions before you click.
- The scan runs on your Mac and sends nothing anywhere. It needs Node.js (`brew install node`).

The redaction is in the free app. Pro Guard ($29 once, no subscription) adds the automatic part: a once-a-minute check that cleans up leftover agent processes when memory runs short.

The full guide, kept up to date, is here: [Redact API keys from Claude Code and Codex logs](https://macyolosafeguards.io/redact-api-keys-from-agent-logs/?utm_source=devto&utm_medium=article&utm_campaign=agent-log-secrets).
