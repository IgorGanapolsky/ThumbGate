# ThumbGate for Codex

ThumbGate ships a Codex plugin surface, a CLI-first setup path, and a portable release bundle for review/offline installs. The portable zip remains the standalone Codex plugin bundle, but it is not the main path to advertise.

## Release surfaces

- Primary install command: `thumbgate init --agent codex` after the install script below (`npx thumbgate init --agent codex` gives npm's older 1.93.0)
- Latest portable bundle: `https://github.com/IgorGanapolsky/ThumbGate/releases/latest/download/thumbgate-codex-plugin.zip`
- Versioned bundle pattern: `https://github.com/IgorGanapolsky/ThumbGate/releases/download/v<VERSION>/thumbgate-codex-plugin-v<VERSION>.zip`
- Source plugin manifest: `plugins/codex-profile/.codex-plugin/plugin.json`
- Source MCP config: `plugins/codex-profile/.mcp.json`
- Manual install profile: `adapters/codex/config.toml`
- The launcher uses the installed runtime first and resolves `thumbgate@latest` when missing.

## What it does

- adds ThumbGate's Pre-Action Checks to Codex workflows
- captures thumbs-up/down feedback that survives session boundaries
- registers PreToolUse and UserPromptSubmit for review in Codex CLI
- writes the ThumbGate status line target alongside the Codex hook bundle
- reuses the same local-first MCP runtime as Claude, Cursor, Gemini, Amp, and OpenCode
- gates role-plugin writes, Sites deploys, and Agentic OS operating-file changes before Codex turns them into durable business actions

## What's inside the standalone bundle

- `.codex-plugin/plugin.json`
- `.mcp.json`
- `.agents/plugins/marketplace.json`
- `config.toml`
- `README.md`, `INSTALL.md`, and `AGENTS.md`

The bundled marketplace catalog rewrites the plugin path to `./`, so the extracted folder can act as a self-contained plugin root instead of depending on this repository layout.

## Install paths

### Fastest supported path: CLI setup

```bash
curl -fsSL -o thumbgate-install.sh https://thumbgate.ai/install.sh && sh thumbgate-install.sh
thumbgate init --agent codex
```

The script installs the newest GitHub release after checking its SHA-256 (macOS, Linux and WSL). On native Windows, or without a global install, use `npx thumbgate init --agent codex`; npm is frozen at 1.93.0 while it reviews our publishing account, so that gives you an older release.

Restart Codex and inspect both ThumbGate commands with `/hooks`. Codex skips untrusted hooks. Command blocking is in beta pending a live end-to-end test. Verify typed feedback separately by reading back the saved rating ID.

Verify feedback capture with one command:

```bash
npx thumbgate feedback-self-test
```

The self-test captures a synthetic thumbs signal, verifies both `feedback-log.jsonl` and `memory-log.jsonl`, and prints the storage path. It uses an isolated test store by default; add `--persist` when you intentionally want to dogfood the active ThumbGate store.

### Codex plugin directory or marketplace

For local development or personal marketplace installs:

```bash
codex plugin marketplace add /path/to/ThumbGate
codex plugin add codex-profile@thumbgate-plugin-catalog
codex plugin list
```

That is the install route that makes "ThumbGate for Codex" appear in Codex Desktop's Plugins screen. After installation, open Codex Desktop, go to Plugins, clear restrictive filters such as "Built by OpenAI", and search for "ThumbGate".

If you use Codex Desktop's **Add marketplace** modal directly, do not keep the default `plugins/codex` sparse path. The repo marketplace needs `.agents/plugins/marketplace.json` plus `plugins/codex-profile`, or a local checkout source with sparse paths left blank.

### Portable release bundle

Download the latest `thumbgate-codex-plugin.zip`, unzip it, and point Codex at the extracted `thumbgate-codex-plugin/` directory when you need a standalone plugin release surface. This zip is not a double-click macOS installer and should not be the primary CTA.

### Manual MCP profile

For MCP only, merge just the `[mcp_servers.thumbgate]` section into `~/.codex/config.toml`.

The launcher reuses the local runtime if present.

```toml
[mcp_servers.thumbgate]
command = "sh"
args = ["-lc", "[ -x \"$HOME/.thumbgate/runtime/node_modules/.bin/thumbgate\" ] && exec \"$HOME/.thumbgate/runtime/node_modules/.bin/thumbgate\" \"serve\" || mkdir -p \"$HOME/.thumbgate/runtime\" && exec npm \"exec\" \"--prefix\" \"$HOME/.thumbgate/runtime\" \"--yes\" \"--package\" \"thumbgate@latest\" \"--\" \"thumbgate\" \"serve\""]
```

### Build from source

Build the same standalone release bundle locally with:

```bash
npm run build:codex-plugin
```

## Why this exists

The CLI registers hooks. A marketplace listing or a downloaded zip alone cannot confirm that a hook ran.
