# IDE Marketplace Distribution

Status: implementation-ready. Open VSX has a published ThumbGate listing, but the verified listing is stale until it is republished from the current extension package. VS Code Marketplace and public Cursor Marketplace availability must not be claimed without live listing proof.

## Priority

1. Open VSX refresh for Antigravity-compatible installs
2. Cursor public/team marketplace proof
3. VS Code Marketplace
4. JetBrains Marketplace

## VS Code / Open VSX

- Extension root: `plugins/vscode-extension/`
- Runtime: the VSIX includes its matching CLI under `runtime/bin/cli.js`. The provider launches it with the editor host or Node.js 22.13+.
- MCP provider: `contributes.mcpServerDefinitionProviders`
- Workspace fallback: `.vscode/mcp.json`
- Commands:
  - `ThumbGate: Init Workspace`
  - `ThumbGate: Capture Positive Feedback`
  - `ThumbGate: Capture Negative Feedback`
  - `ThumbGate: Show Stats`
  - `ThumbGate: Open Dashboard`
  - `ThumbGate: Upgrade to Pro`

Verified state on 2026-06-03:

- Open VSX `igorganapolsky/thumbgate`: published, version `1.16.22`, stale relative to repo package metadata.
- VS Code Marketplace `igorganapolsky.thumbgate`: no listing found through the public gallery API.

Build the direct-install archive from the repository root on macOS or Linux with Node.js 22.13+ and `/usr/bin/zip`.

```bash
node scripts/build-vscode-extension.js
```

Attach the generated `plugins/vscode-extension/thumbgate-<version>.vsix` to the matching GitHub release. Test a clean, disconnected install before submitting the same archive to a store.

## Antigravity

- Install doc: `plugins/antigravity-extension/INSTALL.md`
- Current path: Open VSX or direct VSIX.
- Current evidence: Antigravity's extension search can surface the Open VSX listing, but that listing must be refreshed from `plugins/vscode-extension/`.
- Claim discipline: do not call it an Antigravity Marketplace listing until a first-party listing is live.

## Cursor

- Plugin source: `plugins/cursor-marketplace/`
- Manifest: `plugins/cursor-marketplace/.cursor-plugin/plugin.json`
- Runtime: prefer the bundled CLI or a locally installed `thumbgate`.
- Public submission path: `https://cursor.com/dashboard/plugins`
- Team fallback: import this repository through `Dashboard -> Settings -> Plugins -> Team Marketplaces`
- Current evidence: the user-provided Cursor dashboard screenshot from 2026-06-03 shows no installed ThumbGate plugin in that account.
- Claim discipline: say "Cursor plugin bundle" or "Cursor Team Marketplace import path" until a public Cursor Marketplace listing is visibly live.

## JetBrains

- Scaffold root: `plugins/jetbrains-plugin/`
- Build command: `./gradlew buildPlugin`
- First Marketplace upload is manual; subsequent releases can use Gradle publishing after the listing exists.

## Revenue Routing

Every IDE listing should use the same conversion ladder:

1. Free install for one visible caught repeat.
2. Pro checkout for ongoing local enforcement and proof export.
3. Setup Sprint when a team names one risky workflow.

Use UTM sources: `vscode`, `open_vsx`, `antigravity`, `jetbrains`.

## VS Code extension distribution status (maintainer notes)

Moved out of the public marketplace listing README on 2026-12-07; the listing now links to thumbgate.ai instead.

- **Open VSX / Antigravity-compatible installs:** publish with `ovsx publish` from this extension package.
- **VS Code Marketplace:** publish separately with `vsce publish`; do not claim VS Code Marketplace availability until the listing exists.
- **Direct VSIX:** attach the generated `.vsix` to GitHub Releases for users in VS Code-compatible IDEs without marketplace access.

Do not claim Marketplace installs, Open VSX freshness, Antigravity first-party listing status, Pro upgrades, or revenue until the corresponding marketplace dashboard or billing data proves it.
