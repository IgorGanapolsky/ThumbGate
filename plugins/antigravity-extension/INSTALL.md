# ThumbGate for Google Antigravity

Use the shared VS Code-compatible ThumbGate extension if your editor supports it. Choose a direct VSIX from the matching [GitHub release](https://github.com/IgorGanapolsky/ThumbGate/releases) or check the version on Open VSX.

1. Install the VSIX using the editor's extension manager.
2. Open a trusted project and run **ThumbGate: Show Stats**.
3. If your editor cannot discover the provider, run **ThumbGate: Init Workspace**. This initializes the project and creates a local server entry in `.vscode/mcp.json`.
4. Check that the entry launches the extension's `runtime/bin/cli.js` with `serve`. The absolute paths are specific to this machine. Rerun setup after updating the VSIX.
5. Start ThumbGate in your editor's MCP server manager.

The extension bundles the ThumbGate engine. Older hosts need Node.js 22.13+ on PATH. An MCP connection provides advisory tools. Verify hook support separately for the agent you use. This compatibility guide makes no claim of a first-party Antigravity Marketplace listing.
