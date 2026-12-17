# ThumbGate for VS Code-Compatible IDEs

ThumbGate adds local feedback capture and advisory MCP tools for AI coding agents in VS Code-compatible IDEs.

<!-- product-facts:listing-coverage:start -->
Claude Code and Cursor shell gates tested. Codex and Gemini CLI hooks wired, untested end to end. MCP-only clients are advisory. See the [host matrix](https://thumbgate.ai/host-matrix).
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

## Kiro

Install **igorganapolsky.thumbgate** from [Open VSX](https://open-vsx.org/extension/igorganapolsky/thumbgate). On macOS and Linux the extension uses the ThumbGate runtime launcher when installed. Otherwise it uses the latest version published to npm. That version can lag behind the extension.

For Kiro’s native MCP panel, [install the CLI](https://thumbgate.ai/guide) and confirm that `thumbgate --version` works in your terminal. **ThumbGate: Init Workspace** keeps the existing ThumbGate entry in workspace or user settings, including a disabled entry. Workspace settings take precedence. If neither file has an entry and the local launcher is installed, choose **Use the local launcher in user settings** to keep the native MCP panel on the same runtime as the extension. This saves the launcher path in your personal settings. **Use the CLI in this workspace** writes a portable `thumbgate serve` entry to `.kiro/settings/mcp.json`. Its version depends on your PATH. Cancel to leave both files unchanged. Without a launcher, the workspace uses the CLI.

The command then runs `thumbgate init` in the same project. This creates the project configuration, adds `.thumbgate/` to `.gitignore` and can configure other detected editors. If initialization fails, the MCP entry may already exist.

For a [user-level configuration](https://kiro.dev/docs/mcp/configuration/), put the same entry in `~/.kiro/settings/mcp.json` instead. The portable command below uses the CLI on your PATH. To use the same local launcher as the extension on macOS or Linux, set the command in your personal configuration to the absolute path of the installed `~/.thumbgate/bin/thumbgate-hook`. Keep machine-specific paths out of shared workspace files.

```json
{
  "mcpServers": {
    "thumbgate": { "command": "thumbgate", "args": ["serve"] }
  }
}
```

## Manual MCP Fallback for VS Code

Init Workspace preserves a pinned ThumbGate entry, comments and trailing commas in VS Code's `.vscode/mcp.json`. It still initializes the project. If the settings file cannot be read or parsed, fix the file and run Init Workspace again.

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
