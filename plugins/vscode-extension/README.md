# ThumbGate for VS Code-Compatible IDEs

ThumbGate adds local feedback capture and advisory MCP tools for AI coding agents in VS Code-compatible IDEs.

<!-- product-facts:listing-coverage:start -->
Claude Code, Cursor and Gemini CLI shell gates tested. Codex hooks wired, untested end to end. MCP-only clients are advisory. See the [host matrix](https://thumbgate.ai/host-matrix).
<!-- product-facts:listing-coverage:end -->

The extension uses VS Code's MCP provider API and can write a `.vscode/mcp.json` fallback for compatible IDEs, including Antigravity-style forks. Use the VSIX attached to a verified [GitHub release](https://github.com/IgorGanapolsky/ThumbGate/releases), or check the version on Open VSX.

## Why Install

- **Capture feedback where the work happens** — use command palette actions for positive and negative feedback.
- **Use one version** — the extension carries the matching ThumbGate CLI. Updating the extension updates both together.
- **Stay local-first** — the default MCP server runs locally over stdio.

## Setup

1. Choose **Extensions → Install from VSIX** and select the file for your release.
2. Open a trusted project. Use **MCP: List Servers** to start ThumbGate if your host supports MCP providers.
3. Run **ThumbGate: Show Stats** to confirm that the local engine responds.

The extension uses the editor’s Node.js runtime when it supports Node.js 22.13 or later. Older hosts need a local Node.js 22.13+ executable on PATH. No ThumbGate download occurs on activation.

## Commands

- `ThumbGate: Init Workspace`
- `ThumbGate: Capture Positive Feedback`
- `ThumbGate: Capture Negative Feedback`
- `ThumbGate: Show Stats`
- `ThumbGate: Open Dashboard`
- `ThumbGate: Upgrade to Pro`

## Manual MCP Fallback

If your editor cannot use the provider, run **ThumbGate: Init Workspace** in a trusted project. This initializes ThumbGate and writes a local server entry in `.vscode/mcp.json`. Review changes before committing. The entry includes absolute, machine-specific paths, so keep it local and rerun setup after an extension upgrade. Start ThumbGate from your editor’s MCP server manager.

## Learn More

- Product site, pricing and setup guide: [ThumbGate](https://thumbgate.ai/)
- [Install and configure your agent](https://thumbgate.ai/install)
- Source and issues: [github.com/IgorGanapolsky/ThumbGate](https://github.com/IgorGanapolsky/ThumbGate)
