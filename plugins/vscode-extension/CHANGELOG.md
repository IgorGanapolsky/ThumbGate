# Changelog

## 1.105.0

- ThumbGate now shows up in `MCP: List Servers`. Earlier versions did not register it in VS Code.
- Starts the ThumbGate release with the extension's own version, from GitHub. Earlier versions started npm's `latest`, which has stayed on 1.93.0.
- `Capture Positive/Negative Feedback`, `Show Stats` and `Init Workspace` run ThumbGate on Windows too. Earlier versions failed there with `spawn npx ENOENT`.
- `Init Workspace` says so when `thumbgate init` fails.

## 1.16.22

- Initial VS Code and Open VSX-compatible extension surface.
- Registers the ThumbGate MCP server and adds workspace setup, feedback capture, stats, dashboard, and Pro commands.
