# ThumbGate Feedback Skill for Claude Code

Capture thumbs up/down feedback into structured prevention rules directly from Claude Code.

## Features

- Activates on feedback triggers: "thumbs up", "thumbs down", "that worked", "that failed"
- Negative triggers prevent false activation on unrelated tasks
- Session-start context loading with `thumbgate stats`
- Prevention rules auto-generated from repeated mistakes

## Install

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh
thumbgate init --agent claude
```

Use the GitHub release installer, then ensure the host can find `thumbgate` on PATH.

Or copy manually:

```bash
cp plugins/claude-skill/SKILL.md .claude/skills/thumbgate-feedback.md
```

## MCP Server

Add to `.mcp.json` in your project root:

```json
{
  "mcpServers": {
    "thumbgate": {
      "command": "thumbgate",
      "args": ["serve"]
    }
  }
}
```

## Links

- [Documentation](https://thumbgate.ai/guide?utm_source=claude-code)
- [Pro Plan](https://thumbgate.ai/pricing?utm_source=claude-code)
- [GitHub](https://github.com/IgorGanapolsky/ThumbGate)
