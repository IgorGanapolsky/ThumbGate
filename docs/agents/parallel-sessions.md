# Parallel sessions and subagents

Playbook from Claude Academy, "Parallel sessions and subagents" (AI-native SDLC course). How ThumbGate applies it.

## Parallel sessions

- One task per session, each in its own worktree: `claude --worktree <topic>`. Split work by files; tasks that share files run in one session, in order.
- Start with two or three sessions. Add one only while review keeps up with merges (see the indicators below).
- Sessions message each other only when one change affects the other's work; the message carries text only, so write the context in it.
- One topic per PR, titled `[TG-n]`, shipped with `npm run ship` (`.claude/commands/ship.md`).

## Subagents (`.claude/agents/`, checked in)

| Agent | Use it | Tools |
|-------|--------|-------|
| `verifier` | After a change, before "done": runs the covering tests and exercises the behavior (the `verify` skill and Superpowers verification-before-completion). Reports only. | Bash, Read, Grep, Glob |
| `researcher` | "Where is X", docs and competitor lookups, with citations. Keeps long searches out of the main context. | Read, Grep, Glob, WebSearch, WebFetch |
| `simplifier` | After the main work, strips needless complexity from the diff without changing behavior. | Read, Edit, Grep, Glob, Bash |

`Explore` and the `egm-*` agents remain for fan-out search and design review.

## Indicators

```bash
node scripts/parallel-indicators.js --weeks=4        # table
node scripts/parallel-indicators.js --json           # machine-readable
```

- Leading: concurrent streams (worktrees and branches active in the window). Exact concurrent sessions come from the OpenTelemetry export.
- Lagging: changes merged per week next to the rework rate. Rework is a revert, or a `fix` change touching a file another merged change touched in the previous 72 hours (`--rework-hours`).
- Rule: raise concurrent streams only while the rework rate holds flat or falls.

## Permissions

Sessions should not stall on approval prompts for commands that are safe. Igor approved the allow list on 2026-12-16 (decision card in the project thread), so it is now in the project Claude settings file (source copy: [`config/proposed-claude-permissions.json`](../../config/proposed-claude-permissions.json)). It allows read-only and test commands only; existing deny rules and the PreToolUse ThumbGate gates are unchanged, and nothing touches secrets or branch protection.
