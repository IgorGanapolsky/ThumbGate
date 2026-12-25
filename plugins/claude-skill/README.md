# ThumbGate Feedback Skill for Claude Code

Capture thumbs up/down feedback into structured prevention rules directly from Claude Code.

## Features

- Activates on feedback triggers: "thumbs up", "thumbs down", "that worked", "that failed"
- Negative triggers prevent false activation on unrelated tasks
- Session-start context loading with `npm run feedback:summary`
- Prevention rules auto-generated from repeated mistakes

## Install

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh
thumbgate init --agent claude
```

The script installs the newest GitHub release after checking its SHA-256 (macOS, Linux and WSL). On native Windows PowerShell (5.1+), run `irm https://thumbgate.ai/install.ps1 | iex; thumbgate init --agent claude`. Or install the native Claude Code plugin directly from GitHub: `claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate`.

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
