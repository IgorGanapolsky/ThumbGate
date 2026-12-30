---
review: comprehension
reviewer: egm-comprehension
doc: docs/designs/2026-12-27-mcp-registry-hosted-remote.md
doc_sha256: cf8714521401f7d8c21b778afe83052fe0d9452b6cfcd81959afcde51fca7d8c
reviewer_run: subagent:7b3cbc86-7d1c-4947-9536-d59c982a290e
verdict: GO
blockers: 0
---

# Comprehension review (Goldfish, naive reader)

Round 1 (`subagent:537d4349-284e-442e-a558-06dc88517b3d`, NO-GO, 1 blocker) found the original doc contradicted itself on `server.json` description (`listingCoverage` claimed local CLI shell gates and Codex hooks on a hosted remote-only endpoint) and omitted trigger rationale.
Round 2 (`subagent:7b3cbc86-7d1c-4947-9536-d59c982a290e`, GO, 0 blockers, 4 non-blocking nits) read the revised doc (`doc_sha256 cf8714521401...`) alongside `concepts_brief.md`, `server.json`, and `config/product-facts.json` with zero prior context.
Paraphrase verified: the design converts `io.github.IgorGanapolsky/thumbgate` on the official MCP Registry from a frozen npm-backed `1.93.0` listing to a remote-only `streamable-http` listing (`https://thumbgate.ai/mcp`, `packages` omitted), binds `server.json#description` to the 96-char `hostedMcpDescription` advisory wording, triggers `.github/workflows/mcp-registry-publish.yml` after `Deploy to Railway` (`workflow_run` allowlist + `workflow_dispatch` on `main`) with top-level `permissions: {}`, non-canceling `concurrency`, and split `ready` (`contents: read`) vs `publish` (`contents: read`, `id-token: write`) jobs, and enforces release, `buildSha`-to-`HEAD` lineage, live `/mcp` `initialize`, exact-version `active` + SemVer 2.0.0 `/versions/latest` checks, normalized manifest equality, pinned `mcp-publisher` `v1.7.9` SHA-256 verification into `$RUNNER_TEMP`, and 6x10s read-back verification in `scripts/mcp-registry-publish-guard.js`.
Non-blocking nits noted for future cleanup: `package.json` wiring summary in prose, `publish` job Node 24/checkout parity wording, `concepts_brief.md` Dec 27 historical note, and minor split-brain/empty-field terminology.
