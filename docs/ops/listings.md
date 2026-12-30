# Marketplace and directory listings

Checked 2026-12-24 (about 9:20 AM ET) against the public pages. `scripts/docs-drift-check.js --live` repeats the readable rows every day at 6:17 AM ET from `.github/workflows/docs-drift.yml` and opens or updates one `docs-drift` issue (assigned to Igor, worked by the hourly repo-zero-backlog task). A clean run closes it.

The live release is the one `thumbgate.ai/health` reports. npm is frozen at 1.93.0 on purpose (so npm is reported without failing drift checks). MCP Registry is transitioning to the hosted remote listing via `mcp-registry-publish.yml` after `Deploy to Railway`; once the first remote listing lands, `mcpRegistry` will be removed from `FROZEN_SURFACES` in `scripts/docs-drift-check.js`.

| Listing | Live version | Description accurate | How it updates | Daily check |
|---|---|---|---|---|
| thumbgate.ai | 1.104.1 | yes | daily Railway deploy | yes |
| VS Code Marketplace (IgorGanapolsky.thumbgate) | 1.104.1 | yes | `publish-ide-marketplace.yml` | yes |
| Open VSX (IgorGanapolsky/thumbgate) | 1.104.1 | yes | `publish-ide-marketplace.yml` | yes |
| Claude community marketplace, entry `thumbgate` | pinned 06bfe4b = 1.5.8 | no: old Railway homepage, "blocks" wording | submission at claude.ai/directory/manage, tracks branch `claude-plugin-dist` (now 1.104.1) | yes |
| Claude community marketplace, entry `codex-bridge` | pinned 2f8e670 = 1.5.8 | homepage is the repo folder, fine | same | yes |
| MCP Registry (io.github.IgorGanapolsky/thumbgate) | 1.93.0 (transitioning to hosted remote) | hosted-remote description | `mcp-registry-publish.yml` publishes the hosted remote after `Deploy to Railway` and GitHub release checks | yes |
| npm | 1.93.0 (frozen) | n/a | no npmjs publishing | yes |
| GitHub About | n/a | yes | `sync-github-about.yml` | no |
| Valters IT | page text scans GitHub, shows up to v1.104.1 | yes | `valtersit-change` file at repo root | page loads and no retired link |
| OctoHall | n/a | listing live | by hand | page loads and no retired link |
| AI Agents Listing | page lists releases to v1.104.0 | yes | by hand | page loads and no retired link |
| Tool Index | n/a | yes | by hand | page loads and no retired link |
| mcpservers.org | unchecked | unchecked | by hand | no |
| ChatGPT custom GPT (`thumbgate.ai/go/gpt`) | unchecked | unchecked | by hand | no |

Unchecked rows need a signed-in browser. Fix a stale row through its own route, never by editing the check to match it.
