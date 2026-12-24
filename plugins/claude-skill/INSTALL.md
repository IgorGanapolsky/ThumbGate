# Claude Code: ThumbGate Feedback Skill Install

Install the skill in under 60 seconds. No manual file editing required.

## One-Command Install

```bash
cp plugins/claude-skill/SKILL.md .claude/skills/thumbgate-feedback.md
```

Install [ThumbGate](https://thumbgate.ai/install) and check `thumbgate --version` in your editor environment.

## What This Does

Copies the skill definition to `.claude/skills/` so Claude Code loads it automatically on next launch.

The skill activates on triggers: "thumbs up", "thumbs down", "that worked", "that failed".

## Verify

After copying, restart Claude Code and run:

```bash
# Claude Code will show available skills:
# thumbgate-feedback — Capture thumbs up/down feedback into structured memories
```

Then test it:

```bash
thumbgate capture --feedback=up --context="skill install verified" --tags="install"
```

## What You Get

- Automatic feedback capture on quality signals
- Prevention rules generated from repeated mistakes
- Session-start context loading: `thumbgate stats && thumbgate rules`

## Requirements

- Claude Code (any version)
- Node.js 22.13+ in PATH
- `.thumbgate/` directory (created by `thumbgate init`)

## Uninstall

```bash
rm .claude/skills/thumbgate-feedback.md
```
