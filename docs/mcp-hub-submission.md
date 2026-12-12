# ThumbGate directory listing

- **Display name** — ThumbGate
- **Website** — https://thumbgate.ai
- **Repository** — https://github.com/IgorGanapolsky/ThumbGate
- **npm package** — https://www.npmjs.com/package/thumbgate
- **MCP Registry ID** — `io.github.IgorGanapolsky/thumbgate`

## Description

ThumbGate turns thumbs-downs on agent commands into pre-action checks. Its local MCP server offers feedback and rule tools over stdio.

<!-- product-facts:listing-coverage:start -->
Claude Code and Cursor shell gates tested. Codex and Gemini CLI hooks wired, untested end to end. MCP-only clients are advisory. See the [host matrix](https://thumbgate.ai/host-matrix).
<!-- product-facts:listing-coverage:end -->

## Install

```bash
claude mcp add thumbgate -- npx -y thumbgate@latest serve
```

## Version

1.100.0

## Directory updates

- **mcp.so** — Update the [existing ThumbGate listing](https://mcp.so/server/thumbgate/IgorGanapolsky) with the name, website and description above. Ask mcp.so to retire any separate listing under the former names so discovery points to the current entry.
- **MCP Registry** — The release workflow publishes the root `server.json`. The prior `io.github.IgorGanapolsky/mcp-memory-gateway` and `io.github.IgorGanapolsky/rlhf-feedback-loop` entries are deprecated.
- **npm** — The release uses the root `package.json` and `README.md`.
- **VS Code Marketplace and Open VSX** — Both releases use the manifest and README in `plugins/vscode-extension/`.

[Verification evidence](https://github.com/IgorGanapolsky/ThumbGate/blob/main/docs/VERIFICATION_EVIDENCE.md)
