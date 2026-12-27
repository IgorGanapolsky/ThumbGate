# Publish the MCP Registry listing from the hosted remote

*   **Author:** Grok Bot (Elephant)
*   **Status:** Proposed
*   **Date:** 2026-12-27
*   **Brief:** [concepts_brief.md](reviews/2026-12-27-mcp-registry-hosted-remote/concepts_brief.md)

## Problem

The official MCP Registry entry `io.github.IgorGanapolsky/thumbgate` is still 1.93.0. `.github/workflows/mcp-registry-publish.yml` runs after successful **Publish to NPM** runs. That workflow now fails on main, so the registry job is skipped. Even if it ran, it skips while npm staging is paused and the version is absent from registry.npmjs.org. `server.json` still describes an npm package, and the registry rejects an npm package version that is not published there.

## Plan

Publish a remote-only `server.json`:

- Remove the package list.
- Add one remote: type `streamable-http`, URL `https://thumbgate.ai/mcp`.

Change the publish workflow:

- Trigger on completed **Publish GitHub tarball** runs and on `workflow_dispatch` from main.
- Run only when a `workflow_run` succeeded, came from this repository, targeted main, and was not a pull request.
- Check out the tarball run head SHA.
- Require GitHub release `v<version>` to exist and not be a draft or prerelease.
- Require `https://thumbgate.ai/health` version and hosted `initialize` `serverInfo` name `thumbgate` and version to match `server.json`.
- Read `https://registry.modelcontextprotocol.io/v0.1/servers/<exact name>/versions/latest`.
- If the listed version and manifest already match, skip. If the same version has a different manifest, fail. If the listed version is newer, skip. If lookup fails, fail.
- Validate with mcp-publisher, log in with GitHub OIDC, publish, and read the exact record back.

Update checks that required `server.json` `packages[0]` so they require the hosted remote instead.

The hosted remote is the advisory connector. This does not say local CLI or hook enforcement runs there.

## Alternatives

- Keep the npm package in `server.json` and wait for npm. Rejected because npm publishing is dropped and the registry refuses unpublished npm versions.
- Publish the Claude Desktop `.mcpb` from the GitHub release. Rejected because the file hash must match the uploaded asset exactly, and the coordination note asks for the hosted remote.
- Trigger on `release: published`. Rejected as the only trigger because releases created with `GITHUB_TOKEN` do not start other workflows.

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

1. Replace the npm package object in `server.json` with the hosted remote.
2. Replace the workflow triggers and npm wait steps with the release, hosted-version, and exact registry checks above.
3. Update the Glama contract checks and the product-facts identifier check.
4. Add a patch changeset.
5. Validate `server.json` with mcp-publisher and run the focused tests.

## Accepted trade-offs

- Directories that only read an npm stdio package from this `server.json` will see the hosted remote instead. Smithery keeps its own stdio start command.
