# YouTube demo script: ThumbGate blocks the mistake it was taught (90 seconds)

Status: script and shot list only. Nothing is recorded or uploaded.
Source of every command and line of output: the "Your first gate, start to finish (Claude Code)" section of `README.md` (run from the published package, 27 Nov 2026). Do not add claims that are not in `README.md` or `docs/VERIFICATION_EVIDENCE.md`.

## Setup before recording

- Empty git project and an empty `HOME`, so the install is a first run.
- Terminal at a readable size (font 18 pt or larger), dark theme, no personal paths visible.
- Record the terminal only. No webcam, no browser tabs with accounts.
- The two `echo` lines send the hooks what Claude Code sends them, so the demo deploys nothing.

## Script and shot list

| Time | Screen | Voice-over (read as written) | Terminal command (exact) |
|------|--------|------------------------------|--------------------------|
| 0:00-0:08 | Title card: "Your agent repeats mistakes. Teach it once." | "Coding agents repeat the same mistakes. ThumbGate lets you teach one once and blocks it before it runs." | none |
| 0:08-0:22 | Terminal | "Install is one command. It finds your agent and wires a pre-action hook." | `npx thumbgate init --agent claude-code` (show the line `Claude Code: wired PreToolUse hook`) |
| 0:22-0:36 | Terminal | "Here the agent is about to run a deploy. No rule yet, so ThumbGate has no objection: an empty answer." | `echo '{"tool_name":"Bash","tool_input":{"command":"npm run deploy:staging"},"session_id":"demo"}' \| npx thumbgate gate-check` (output `{}`) |
| 0:36-0:52 | Terminal | "That deploy went to the wrong place. In Claude Code you just type a thumbs-down. From a terminal, this is the same thing." | `echo '{"prompt":"thumbs down: that deployed to the wrong environment","session_id":"demo"}' \| npx thumbgate hook-auto-capture` (show the line starting `ThumbGate hold: thumbs-down received.`) |
| 0:52-1:10 | Terminal, zoom on `permissionDecision` | "Now the same command again. This time it is denied before it runs, and the reason says why." | same `gate-check` command as 0:22 (output contains `"permissionDecision":"deny"` and `[GATE:thumbs-down-hold]`) |
| 1:10-1:20 | Terminal | "To check the wiring, run doctor. It reports whether the hooks are really installed." | `npx thumbgate doctor` (show `Overall: READY`) |
| 1:20-1:30 | End card | "That is ThumbGate. Free to try with npx. Link below." | none |

Pacing note: if a take runs long, trim the doctor beat (1:10-1:20) first.

## Title

Teach your AI coding agent once: ThumbGate blocks the repeat (90-second demo)

## Description

ThumbGate is a pre-action check for AI coding agents. Give a thumbs-down to a bad action and the same action is refused before it runs.

Try it: `npx thumbgate init`
Site: https://thumbgate.ai
npm: https://www.npmjs.com/package/thumbgate

In this video: install, an allowed command, a thumbs-down, the same command denied, and the doctor check. Commands are from the README walkthrough.

## Chapters

0:00 The problem
0:08 Install
0:22 Before the thumbs-down
0:36 Give the thumbs-down
0:52 The same command is blocked
1:10 Check the wiring
1:20 Try it

## Claims check

| Claim in the script | Source |
|---------------------|--------|
| `init` wires a PreToolUse hook for Claude Code | `README.md`, step 1 |
| A command with no rule returns `{}` | `README.md`, step 2 |
| A thumbs-down creates a hold on that command | `README.md`, step 3 |
| The repeat is denied with `[GATE:thumbs-down-hold]` | `README.md`, step 4 |
| `doctor` reports `Overall: READY` | `README.md`, step 5 |

Recording requires no paid tools. Uploading is a separate step and is not part of this change.
