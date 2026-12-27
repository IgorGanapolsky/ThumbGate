# Publish the MCP Registry listing from the hosted remote

*   **Author:** Grok Bot (Elephant)
*   **Status:** Proposed
*   **Date:** 2026-12-27
*   **Brief:** [concepts_brief.md](reviews/2026-12-27-mcp-registry-hosted-remote/concepts_brief.md)

## Problem

The official MCP Registry is the public catalog at `https://registry.modelcontextprotocol.io`. Its entry `io.github.IgorGanapolsky/thumbgate` is still version 1.93.0.

`.github/workflows/mcp-registry-publish.yml` starts only after a successful run of the workflow named **Publish to NPM**. That workflow now fails on pushes to main, so the registry job is skipped. If the registry job did start, it also skipped when the repository variable `THUMBGATE_NPM_STAGING_ENABLED` was not `true` and the version in `server.json` was missing from `https://registry.npmjs.org`. The registry itself rejects an npm package version that is not published on npmjs.org. npm publishing is dropped, so that package path cannot publish 1.105.0 or later.

`server.json` is the manifest this workflow publishes. It currently lists an npm package.

## Plan

### Manifest

Replace the npm package object in `server.json` with a remote-only listing. Omit the `packages` key entirely. Keep name, description, title, website, repository, and version unchanged. Add:

```json
"remotes": [
  { "type": "streamable-http", "url": "https://thumbgate.ai/mcp" }
]
```

The version stays the top-level `server.json` version, which `scripts/sync-version.js` already keeps equal to `package.json`.

`https://thumbgate.ai/mcp` is the hosted MCP connector. It stores feedback and returns lessons. It is not the local command hook that evaluates shell commands before they run. The description is not changed to claim local enforcement.

### Triggers

The workflow has two triggers.

1. `workflow_run` after **Publish GitHub tarball** completes. That workflow packs the GitHub release tarball used by the install script. It does not publish the MCP Registry, and it does not create the versioned GitHub release `v<version>`. The registry job runs only when that completed run succeeded, its head repository is this repository, its head branch is `main`, and its event was not `pull_request`. Checkout uses `github.event.workflow_run.head_sha`.
2. `workflow_dispatch`, allowed only when `github.ref` is `refs/heads/main`. Checkout uses `github.sha`, the commit of the selected main branch.

### Readiness checks

The version is `server.json` `version`.

- Require GitHub release `v<version>` via `gh release view`. Fail if it is missing, a draft, or a prerelease.
- GET `https://thumbgate.ai/health` and require JSON field `version` to equal that version.
- POST `https://thumbgate.ai/mcp` with `content-type: application/json`, `accept: application/json, text/event-stream`, and a JSON-RPC `initialize` body. No auth header is sent. Require `result.serverInfo.name` to be `thumbgate` and `result.serverInfo.version` to equal that version.
- If the hosted deploy has not reached this version yet, the job fails. It does not publish. **Publish GitHub tarball** also runs on a daily schedule, and each successful scheduled run starts this workflow again, so a later run can publish after the deploy catches up.
- GET `https://registry.modelcontextprotocol.io/v0.1/servers/` plus the URL-encoded name `io.github.IgorGanapolsky/thumbgate` plus `/versions/latest`. Fail if the response is not OK, or if `server.name` is not that exact name, or if `server.version` is missing.
- If the listed version equals `server.json` and the listed manifest matches, skip. A match means exactly one remote with type `streamable-http` and URL `https://thumbgate.ai/mcp`, no packages, and the same description. Registry `_meta` is ignored.
- If the listed version equals `server.json` but the manifest differs, fail and leave the immutable version alone.
- If the listed version is newer than `server.json`, skip.
- Otherwise continue.

Then run `mcp-publisher validate`, `mcp-publisher login github-oidc`, and `mcp-publisher publish`. `mcp-publisher` is the official registry CLI, downloaded in the workflow from the `modelcontextprotocol/registry` v1.7.9 release.

After publish, read the same exact-name latest URL again. Fail unless the name, version, and hosted remote match `server.json`.

### Checks that assumed an npm package

Glama is a separate MCP directory. Its start-contract checks in `scripts/prove-glama-mcp-start.js`, `tests/glama-mcp-start-contract.test.js`, and `tests/prove-glama-mcp-start.test.js` required `server.json` `packages[0]` to be the npm stdio package. Those checks now require the hosted remote and require that `packages` is absent. `smithery.yaml` is Smithery's own start file and is not changed.

`tests/product-facts.test.js` required `server.json` `packages[0].identifier` to equal the package name. It now requires the remote URL and type.

`docs/ops/listings.md` said the registry publish needs an npm package and is frozen. That row now says the workflow publishes the hosted remote after the GitHub release.

A patch changeset is added because `server.json` is a release-relevant file. A changeset is a release note consumed by the next version bump. It does not publish the registry.

## Alternatives

- Keep the npm package and wait for npm. Rejected because npm publishing is dropped and the registry refuses unpublished npm versions.
- Publish the Claude Desktop bundle file (`.mcpb`) attached to the GitHub release. Rejected because the registry requires the SHA-256 of the exact uploaded file, and the Dec 27 coordination note for this listing asks for the hosted remote.
- Use only `release: published`. Rejected as the only trigger because a release created with `GITHUB_TOKEN` does not start other workflows.

## Files

- `.github/workflows/mcp-registry-publish.yml`
- `server.json`
- `scripts/prove-glama-mcp-start.js`
- `tests/glama-mcp-start-contract.test.js`
- `tests/product-facts.test.js`
- `tests/prove-glama-mcp-start.test.js`
- `docs/ops/listings.md`
- `.changeset/mcp-registry-hosted-remote.md`
- `docs/designs/2026-12-27-mcp-registry-hosted-remote.md`
- `docs/designs/reviews/2026-12-27-mcp-registry-hosted-remote/concepts_brief.md`

## Detailed Implementation Plan

1. Replace the npm package object in `server.json` with the hosted remote and omit `packages`.
2. Replace the workflow triggers and the npm wait with the tarball and dispatch triggers, release receipt, hosted version checks, and exact registry comparison above.
3. Update the Glama contract checks and the product-facts check.
4. Update the MCP Registry row in `docs/ops/listings.md`.
5. Add a patch changeset.
6. Validate `server.json` with mcp-publisher and run the focused tests.

## Accepted trade-offs

- Directories that only read an npm stdio package from this `server.json` will see the hosted remote instead. `smithery.yaml` keeps its own stdio start command.
- A hosted deploy that lags the version fails the publish job until a later successful tarball run retries it.
