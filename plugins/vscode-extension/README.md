# ThumbGate for VS Code-Compatible IDEs

ThumbGate adds local feedback capture and advisory MCP tools for AI coding agents in VS Code-compatible IDEs.

<!-- product-facts:listing-coverage:start -->
Claude Code, Grok Build shell gates tested. Codex and Gemini CLI hooks wired, untested end to end. MCP-only clients are advisory. See the [host matrix](https://thumbgate.ai/host-matrix).
<!-- product-facts:listing-coverage:end -->

The extension uses VS Code's MCP provider API and can write a `.vscode/mcp.json` fallback for compatible IDEs, including Antigravity-style forks. It is distributed through VS Code Marketplace and Open VSX.

## Why Install

- **Capture feedback where the work happens** — use command palette actions for positive and negative feedback.
- **Keep the runtime fresh** — the extension launches `thumbgate@latest`, so npm runtime fixes can reach installed users without a marketplace metadata refresh.
- **Stay local-first** — the default MCP server runs locally over stdio.

## Commands

- `ThumbGate: Init Workspace`
- `ThumbGate: Capture Positive Feedback`
- `ThumbGate: Capture Negative Feedback`
- `ThumbGate: Show Stats`
- `ThumbGate: Open Dashboard`
- `ThumbGate: Upgrade to Pro`

## Manual MCP Fallback

If your editor does not load the extension MCP provider, run `ThumbGate: Init Workspace` and inspect `.vscode/mcp.json`:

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

Then run `MCP: List Servers` and start ThumbGate.

## Learn More

- Product site, pricing and setup guide: [ThumbGate](https://thumbgate.ai/)
- Install in one command: `npx thumbgate init`
- Source and issues: [github.com/IgorGanapolsky/ThumbGate](https://github.com/IgorGanapolsky/ThumbGate)
