# ThumbGate for VS Code-Compatible IDEs

ThumbGate adds local feedback capture and advisory MCP tools for AI coding agents in VS Code-compatible IDEs.

<!-- product-facts:listing-coverage:start -->
Claude Code, Cursor and Gemini CLI shell gates tested. Codex hooks wired, untested end to end. MCP-only clients are advisory. See the [host matrix](https://thumbgate.ai/host-matrix).
<!-- product-facts:listing-coverage:end -->

The extension uses VS Code's MCP provider API and can write a `.vscode/mcp.json` fallback for compatible IDEs, including Antigravity-style forks. It is distributed through VS Code Marketplace and Open VSX.

## Why Install

- **Capture feedback where the work happens** — use command palette actions for positive and negative feedback.
- **Runs the version you installed** — the extension starts the ThumbGate release with its own version number, downloaded from GitHub on first use. Updating the extension updates ThumbGate. Needs Node.js 18.18 or newer with npm.
- **Stay local-first** — the default MCP server runs locally over stdio.

## Commands

- `ThumbGate: Init Workspace`
- `ThumbGate: Capture Positive Feedback`
- `ThumbGate: Capture Negative Feedback`
- `ThumbGate: Show Stats`
- `ThumbGate: Open Dashboard`
- `ThumbGate: Upgrade to Pro`

## Manual MCP Fallback

If your editor does not load the extension MCP provider, run `ThumbGate: Init Workspace`. It writes a `thumbgate` server to `.vscode/mcp.json` that starts the same version as the extension. If you ran it with extension 1.104.1 or older, run it again: the old entry started an older build from npm.

Then run `MCP: List Servers` and start ThumbGate.

## Learn More

- Product site, pricing and setup guide: [ThumbGate](https://thumbgate.ai/)
- Install the command line without npm's registry: `curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh && thumbgate init --agent <name>`
- Source and issues: [github.com/IgorGanapolsky/ThumbGate](https://github.com/IgorGanapolsky/ThumbGate)
