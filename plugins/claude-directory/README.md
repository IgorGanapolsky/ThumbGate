# ThumbGate: the learning layer for Claude Code

Tell Claude Code once that something was wrong, and ThumbGate turns that thumbs-down into a prevention rule. You see which rules protect your project and what they stopped, all from inside Claude.

## What you can do with it

Ask Claude in plain language. Each phrase below triggers one of the six skills in this plugin:

- **"Thumbs down, that force-push was wrong."** Captures the mistake with one sentence of why (`thumbgate-feedback`).
- **"Guard against this."** Turns the last mistake into a rule and checks that it is enforced (`thumbgate-guard`).
- **"What is ThumbGate protecting me from?"** Lists active rules and the lessons behind them (`thumbgate-rules`).
- **"What has ThumbGate blocked?"** Shows thumbs totals, trend, active rules and recent sessions (`thumbgate-blocked`).
- **"Is ThumbGate wired up?"** Diagnoses hooks, the server connection and the lesson store, and says what to fix (`thumbgate-doctor`).
- **"Is main protected?"** Shows branch and release governance, and records a narrow, expiring approval only when you explicitly ask for one (`thumbgate-protect`).

## How it works

1. The plugin connects Claude to the hosted ThumbGate server at `https://thumbgate.ai/mcp`.
2. Your thumbs-up and thumbs-down feedback is stored there as lessons, and you can promote a lesson to a prevention rule.
3. The plugin folder holds only Markdown, JSON and an icon. It installs nothing on your computer and never downloads or runs package code.

The PreToolUse hook that stops a known-bad tool call before it runs comes from the full ThumbGate package, which you install yourself by following https://thumbgate.ai/guide. Some actions fall outside its coverage; see https://thumbgate.ai/#coverage.

## Data

The hosted server stores the feedback, lessons and rules you send it. Privacy policy: https://thumbgate.ai/privacy. Terms: https://thumbgate.ai/terms.

## Support

Guide: https://thumbgate.ai/guide. Help: https://thumbgate.ai/support. Issues: https://github.com/IgorGanapolsky/ThumbGate/issues. Free to start; plans are listed at https://thumbgate.ai/pricing.
