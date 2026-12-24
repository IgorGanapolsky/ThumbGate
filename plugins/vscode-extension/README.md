# ThumbGate for VS Code-Compatible IDEs

ThumbGate adds local feedback capture and advisory MCP tools for AI coding agents in VS Code-compatible IDEs.

<!-- product-facts:listing-coverage:start -->
Claude Code, Cursor and Gemini CLI shell gates tested. Codex hooks wired, untested end to end. MCP-only clients are advisory. See the [host matrix](https://thumbgate.ai/host-matrix).
<!-- product-facts:listing-coverage:end -->

It is distributed through VS Code Marketplace and Open VSX, also for compatible IDEs such as Antigravity-style forks.

## Start ThumbGate

1. Open your project folder and run `ThumbGate: Init Workspace` from the command palette. It writes a `thumbgate` server to `.vscode/mcp.json`.
2. Run `MCP: List Servers` and start ThumbGate.

Don't count on the server starting without these steps. The extension also offers it through VS Code's MCP provider API, but in version 1.104.1 VS Code rejects that offer.

If you ran `Init Workspace` with version 1.104.1, run it again after you update the extension: the old entry starts ThumbGate 1.93.0 from npm.

## Why Install

- **Capture feedback where the work happens** — use command palette actions for positive and negative feedback.
- **Runs the version you installed** — the server that `Init Workspace` sets up is the ThumbGate release with the extension's own version number, downloaded from GitHub on first use. After an extension update, run `Init Workspace` again to move to the new version. Needs Node.js 18.18 or newer with npm.
- **Stay local-first** — the default MCP server runs locally over stdio.

## Commands

- `ThumbGate: Init Workspace`
- `ThumbGate: Capture Positive Feedback`
- `ThumbGate: Capture Negative Feedback`
- `ThumbGate: Show Stats`
- `ThumbGate: Open Dashboard`
- `ThumbGate: Upgrade to Pro`

## Learn More

- Product site, pricing and setup guide: [ThumbGate](https://thumbgate.ai/)
- Install the command line without npm's registry: `curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh && thumbgate init --agent <name>`
- Source and issues: [github.com/IgorGanapolsky/ThumbGate](https://github.com/IgorGanapolsky/ThumbGate)
