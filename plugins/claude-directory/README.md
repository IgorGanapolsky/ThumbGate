# ThumbGate: the learning layer for Claude Code

Use Claude Code to review past mistakes, request prevention rules and check which actions a rule would cover. You choose the feedback to save and confirm it before Claude sends it to ThumbGate.

## What you can do with it

Ask Claude in plain language. Each phrase below triggers one of the six skills in this plugin:

- **"Thumbs down, that force-push was wrong."** Claude asks what went wrong and what should change. It shows the fields for confirmation before saving feedback (`thumbgate-feedback`).
- **"Guard against this."** Request a prevention rule, then check whether the rule appears in the active list (`thumbgate-guard`).
- **"What is ThumbGate protecting me from?"** Lists active rules and the lessons behind them (`thumbgate-rules`).
- **"What has ThumbGate blocked?"** Shows thumbs totals, trend, active rules and recent sessions (`thumbgate-blocked`).
- **"Is ThumbGate wired up?"** Diagnoses hooks, the server connection and the lesson store, and says what to fix (`thumbgate-doctor`).
- **"Is main protected?"** Shows branch and release governance, and records a narrow, expiring approval only when you explicitly ask for one (`thumbgate-protect`).

## How it works

1. The plugin connects Claude to the hosted ThumbGate server at `https://thumbgate.ai/mcp`.
2. ThumbGate can promote confirmed feedback to a prevention rule. Check the active rules to verify promotion.
3. The plugin folder holds only Markdown, JSON and an icon. It installs nothing on your computer and never downloads or runs package code.

Blocking requires a separately installed PreToolUse hook and a matching deny rule. A hosted verdict alone cannot establish that a local action was blocked. See the [installation guide](https://thumbgate.ai/guide) and [coverage limits](https://thumbgate.ai/#coverage).

## Data

The hosted server stores the feedback, lessons and rules you send it. Use a short, sanitized example. Leave out private details, chat text and tool inputs. See the [privacy policy](https://thumbgate.ai/privacy) and [terms](https://thumbgate.ai/terms).

## Support

Guide: https://thumbgate.ai/guide. Help: https://thumbgate.ai/support. Issues: https://github.com/IgorGanapolsky/ThumbGate/issues. Free to start; plans are listed at https://thumbgate.ai/pricing.
