# Session hygiene (Igor, 2026-12-23)

Measured on Igor's Mac (Claude Code logs, usage fields only), Monday Dec 21 12 PM ET to Dec 23 about 10 AM ET: 838.4M raw tokens, 95% cache reads (long sessions re-reading huge context every turn), 1.54M output. Two sessions in `~/workspace` used 429.5M and 85.3M, which is 61% of the total. Cloud runs, Duet and claude.ai chats expose no token counts, so they are unmeasured. The log lives in the Drive folder "Claude Tokens".

## Rules

1. One task per session. When the task ends, end the session.
2. Start Claude Code in `~/workspace/ThumbGate` (or the product's own folder), never in `~/workspace`.
3. At about 200K tokens of context, or at the end of the day, write a short handoff note (goal, branch, last SHA, open PRs, unmet directives) and start a fresh session.
4. Never keep an orchestrator session alive for days. Hand work to scheduled runs or outside agents instead.
5. Check usage with the sheet "Claude Tokens log", not by guessing.

## What actually enforces this

Nothing in the repo. The 200K restart in rule 3 and rules 1 to 4 are habits, written down only; no setting stops a session from running for days.

- `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is not set here. Igor's local `compact-window-guard` hook refuses any value below 400000 (a small window made autocompact thrash on Dec 18, 2026), and whether a repo setting reaches a session on Claude Code 2.1.357 was never verified.
- The rules reach Claude sessions through the Claude project instructions and the saved `token-discipline` skill, not through this repo.
