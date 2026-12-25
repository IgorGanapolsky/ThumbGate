# Amp: ThumbGate Feedback Skill Install

Install the ThumbGate skill for Amp in under 60 seconds. No manual file editing required.

## One-Command Install

First install the `thumbgate` CLI from GitHub Releases (`install.sh` on macOS/Linux/WSL or `irm https://thumbgate.ai/install.ps1 | iex` on Windows) so `thumbgate capture` is on `PATH`, then copy the Amp skill file into `.amp/skills/`:

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh
mkdir -p .amp/skills && cp plugins/amp-skill/SKILL.md .amp/skills/thumbgate-feedback.md
```

## What This Does

Copies the skill definition to `.amp/skills/` so Amp loads it automatically on next launch.

## Verify

After copying, restart Amp. The skill will appear in the active skills list.

Then test:

```bash
thumbgate capture --feedback=up --context="amp skill install verified" --tags="install"
```

## Available Commands (via skill)

```bash
# Positive feedback
thumbgate capture --feedback=up --context="..." --tags="..."

# Negative feedback
thumbgate capture --feedback=down --context="..." --what-went-wrong="..." --what-to-change="..." --tags="..."
```

## Requirements

- Amp (any version with skills support)
- Node.js 18+ in PATH
- `.thumbgate/` directory (created by `thumbgate init`)

## Uninstall

```bash
rm .amp/skills/thumbgate-feedback.md
```
