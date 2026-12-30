# Concepts brief: same security baseline on every host

## Goal
Every host adapter that runs the ThumbGate gate engine also applies the security baseline (`scripts/security-baseline.js`), the way Claude Code's gate-check, Cursor, Pax and Kiro already do.

## Scope
- Freehand (`scripts/freehand-hook-gate.js`) runs the engine only. It cannot show an approval prompt, so it takes the same final-verdict step as Pax and Kiro (`finalVerdict` in `scripts/pax-hook-gate.js`).
- The Claude Agent SDK adapter (`adapters/claude-agent-sdk/index.js`) runs the engine only. It applies the baseline output.
- Pax code mode (`run_code`) hands Python to the engine as one command string. Shell commands written as string literals inside `shell("...")` or `bash('...')` are read out and each is checked like a shell call.
- Pax and Kiro self-protection reads a changing command (`rm`, `mv`, ...) written with a directory path (`/bin/rm`).

## Out of scope
Commands built at run time inside code mode, launch forms outside the tested list, slow checks on very long commands (already capped by the scan time budget).

## Assumptions
No behavior change for calls the baseline already allowed. A host without prompts blocks what the baseline asks about, as Pax and Kiro do today.
