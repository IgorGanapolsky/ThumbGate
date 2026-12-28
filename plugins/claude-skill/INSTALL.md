# Claude Code: ThumbGate Feedback Skill Install

Install the skill in under 60 seconds. No manual file editing required.

## One-Command Install

Install the full Claude Code plugin (bundles its own CLI and hooks — restart Claude Code after installing, no separate `thumbgate init` required):

```bash
claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate
```

Or, if you are copying the standalone skill file manually (`cp plugins/claude-skill/SKILL.md .claude/skills/thumbgate-feedback.md`), install the `thumbgate` CLI on `PATH` first from GitHub Releases so `thumbgate capture` works:

```bash
# macOS / Linux / WSL
curl -fsSL https://thumbgate.ai/install.sh -o tg.sh && sh tg.sh
mkdir -p .claude/skills && cp plugins/claude-skill/SKILL.md .claude/skills/thumbgate-feedback.md

# Windows (PowerShell)
irm https://thumbgate.ai/install.ps1 | iex
New-Item -ItemType Directory -Force -Path .claude\skills | Out-Null
Copy-Item plugins\claude-skill\SKILL.md .claude\skills\thumbgate-feedback.md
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

Then test it (if you installed the `thumbgate` CLI on `PATH` via the script above; plugin-only installs verify inside Claude Code directly):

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
