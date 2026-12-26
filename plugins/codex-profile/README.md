# ThumbGate for Codex

ThumbGate ships a Codex plugin surface, a CLI-first setup path, and a portable release bundle for review/offline installs. The portable zip remains the standalone Codex plugin bundle, but it is not the main path to advertise.

## Release surfaces

- Primary install command: `thumbgate init --agent codex` after the GitHub release install script below (`install.sh` on macOS, Linux, or Windows inside WSL, since Codex MCP and hook launchers require POSIX `sh`; `install.ps1` installs the standalone Windows CLI)
- Latest portable bundle: `https://github.com/IgorGanapolsky/ThumbGate/releases/latest/download/thumbgate-codex-plugin.zip`
- Versioned bundle pattern: `https://github.com/IgorGanapolsky/ThumbGate/releases/download/v<VERSION>/thumbgate-codex-plugin-v<VERSION>.zip`
- Source plugin manifest: `plugins/codex-profile/.codex-plugin/plugin.json`
- Source MCP config: `plugins/codex-profile/.mcp.json`
- Manual install profile: `adapters/codex/config.toml`
- Update policy: Codex runs the SHA-256-verified GitHub Releases runtime (`thumbgate.ai/install.sh` / `thumbgate.ai/install.ps1`); run `thumbgate update` to upgrade, and unpublished local source checkouts still fall back to the local server path

## What it does

- adds ThumbGate's Pre-Action Checks to Codex workflows
- captures thumbs-up/down feedback that survives session boundaries
- auto-refreshes the Codex MCP/hook runtime from GitHub Releases (`channel-github`) when configured release metadata is reachable (run `thumbgate update` to trigger manually)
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

The script installs the newest GitHub release after checking its SHA-256 (macOS, Linux, and Windows via WSL). On Windows, run Codex setup inside WSL because Codex MCP and hook commands use POSIX shell wrappers.

That writes the MCP server block to `~/.codex/config.toml`, the Codex hooks to `~/.codex/hooks.json` (run `/hooks` once to trust them) and the status line to `~/.codex/config.json` (all three under `$CODEX_HOME` when it is set). It is the path to advertise because it works from a terminal, survives Codex restarts, and does not depend on users guessing how Desktop imports a zip.

Verify feedback capture with one command:

```bash
thumbgate feedback-self-test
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

If you only need the MCP server and hooks manually, copy the profile from `adapters/codex/config.toml` into `~/.codex/config.toml`. It runs the cached `~/.thumbgate/runtime/node_modules/.bin/thumbgate` binary installed by `install.sh` / `thumbgate init` (falling back if the cached runtime is missing). Or point Codex directly at your installed `thumbgate` binary on `PATH`:

```toml
[mcp_servers.thumbgate]
command = "thumbgate"
args = ["serve"]
```

### Build from source

Build the same standalone release bundle locally with:

```bash
npm run build:codex-plugin
```

## Why this exists

The Codex support story is no longer just "copy this config block." ThumbGate now has a CLI setup path for normal users, a Codex Desktop plugin listing for discovery, a portable bundle for offline review, and an auto-updating manual MCP profile so release assets, install docs, and the runtime stay aligned with GitHub Releases.
