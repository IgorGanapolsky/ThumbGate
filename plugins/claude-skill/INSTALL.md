# Claude Code: ThumbGate Feedback Skill Install

Install the skill in under 60 seconds. No manual file editing required.

## One-Command Install

```bash
cp plugins/claude-skill/SKILL.md .claude/skills/thumbgate-feedback.md
```

Or install the full Claude Code plugin (bundles its own CLI and hooks — restart Claude Code after installing, no separate `thumbgate init` required):

```bash
claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate
```

If you also want the standalone `thumbgate` command on `PATH` (for `thumbgate init` or `thumbgate capture`), install it first from GitHub Releases:

```bash
# macOS / Linux / WSL
curl -fsSL https://thumbgate.ai/install.sh -o tg.sh && sh tg.sh
thumbgate init

# Windows (PowerShell)
irm https://thumbgate.ai/install.ps1 | iex
thumbgate init
```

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
- Session-start context loading: `npm run feedback:summary && npm run feedback:rules`

## Requirements

- Claude Code (any version)
- Node.js 18+ in PATH
- `.thumbgate/` directory (created by `thumbgate init`)

## Uninstall

```bash
rm .claude/skills/thumbgate-feedback.md
```
