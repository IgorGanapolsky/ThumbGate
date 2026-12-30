# Where to get ThumbGate's MCP server, and which listings are out of date

Dec 30, 2026 · Igor Ganapolsky

The current release is **1.107.2**. ThumbGate is listed in several places, and not all of them have kept up. This note says which route to use.

## Use one of these

| Route | What we saw on Dec 30, 2026 |
| --- | --- |
| Claude Code plugin: `claude plugin install thumbgate --marketplace IgorGanapolsky/ThumbGate` | The repository's marketplace file is at 1.107.2 |
| Installer for other agents: [thumbgate.ai/install.sh](https://thumbgate.ai/install.sh), then `thumbgate init --agent <name>` | It installs from GitHub release files and checks their SHA-256; 1.107.2 is published there |
| Claude Desktop bundle (`.mcpb`): [latest GitHub release](https://github.com/IgorGanapolsky/ThumbGate/releases/latest) | 1.107.2 |
| VS Code and compatible editors: [Open VSX](https://open-vsx.org/extension/igorganapolsky/thumbgate) or the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=IgorGanapolsky.thumbgate) | Listed; Open VSX has 1.107.2 |

## Out of date

- **Official MCP Registry** (`io.github.IgorGanapolsky/thumbgate`): the latest entry is still 1.93.0 and points to the npm package. The npm package is frozen at that version, so do not install through it.
- **mcp.so**: the page we fetched still carries the former name `mcp-memory-gateway`.

## What the MCP server can and cannot do

An MCP server offers tools that an agent chooses to call, so MCP-only clients are advisory. Blocking a command before it runs needs a hook. Shell gates are tested in Claude Code, Grok Build, Gemini CLI and Codex CLI (trust Codex hooks once). The [host matrix](https://thumbgate.ai/host-matrix) says what was probed and how.

## Discovery directories

- [Agent Nexus](https://agentnexus.app), a registry of APIs, MCP servers and CLIs that agents call, lists the ThumbGate CLI on a free listing.
- [Glama](https://glama.ai/mcp/servers/IgorGanapolsky/ThumbGate) lists the server.

## How this was checked

We fetched the registry API, the listing pages, the installer and the release list, and read the repository's marketplace file. We did not re-run the installs for this note. Listings change, so check the version a page shows before you install.

Prices are on [thumbgate.ai/pricing](https://thumbgate.ai/pricing).
