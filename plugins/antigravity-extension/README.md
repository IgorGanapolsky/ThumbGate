# ThumbGate for Google Antigravity

Pre-action gates and reliability memory for AI coding agents in Google Antigravity IDE.

## Features

- Block known-bad tool calls before they execute
- Capture thumbs up/down feedback into structured prevention rules
- MCP server integration for real-time gate checking
- Compatible with VS Code extension marketplace (VSIX)

## Install

Antigravity uses VS Code-compatible extensions. Install the ThumbGate VSIX:

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh
thumbgate init --agent antigravity
```

The script installs the newest GitHub release after checking its SHA-256 (macOS, Linux and WSL). On native Windows, or without a global install, use `npx thumbgate init --agent antigravity`; npm is frozen at 1.93.0 while it reviews our publishing account, so that gives you an older release.

Or install the VSIX manually from the [latest release](https://github.com/IgorGanapolsky/ThumbGate/releases/latest).

## MCP Server

Add to your workspace `.vscode/mcp.json`:

```json
{
  "servers": {
    "thumbgate": {
      "command": "npx",
      "args": ["--yes", "--package", "thumbgate@latest", "thumbgate", "serve"]
    }
  }
}
```

## Links

- [Documentation](https://thumbgate.ai/guide?utm_source=antigravity)
- [Pro Plan](https://thumbgate.ai/pricing?utm_source=antigravity)
- [GitHub](https://github.com/IgorGanapolsky/ThumbGate)
