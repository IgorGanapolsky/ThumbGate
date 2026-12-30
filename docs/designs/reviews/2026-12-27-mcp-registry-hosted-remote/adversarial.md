---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-27-mcp-registry-hosted-remote.md
doc_sha256: cf8714521401f7d8c21b778afe83052fe0d9452b6cfcd81959afcde51fca7d8c
reviewer_run: subagent:61b51930-d7e8-42d0-b99c-a1313b79effa
verdict: GO
blockers: 0
---

# Adversarial review (Goldfish, design critic)

Round 1 (`subagent:66b0df1b-1883-4778-b100-f610a3333bb3`, NO-GO, 5 blockers) flagged unverified `curl | tar xz` under `id-token: write`, broken `localeCompare` SemVer ordering, missing `concurrency`/exact-version/retried `_meta` read-back, wrong trigger (`Publish GitHub tarball` vs `Deploy to Railway`) without `buildSha` binding, and inaccurate local-hook wording in `server.json`. All 5 were fixed in the revised design and `scripts/mcp-registry-publish-guard.js`.
Round 2 (`subagent:7288f666-ab2e-426c-81dd-87793f523008`, NO-GO, 3 blockers) caught unvalidated `health.buildSha` passed to `git merge-base`/`git show`, fail-open `meta.status && meta.status !== 'active'` on exact-version `200`, and leading-zero acceptance in `/^\d+\.\d+\.\d+$/`. All 3 blockers and 5 non-blocking findings (multi-event SSE skipping `notifications/*`, HTTP `408`/`429` retry, conditional `/versions/latest` lookup on `404`, `--proto-redir '=https'`, and `needs.ready.outputs.sha != ''`) were fixed with regression tests.
Round 3 (`subagent:61b51930-d7e8-42d0-b99c-a1313b79effa`, GO, 0 blockers, 7 non-blocking nits) independently verified GHA security (`permissions: {}`, split OIDC, folded `workflow_run` allowlist, zero `${{ }}` shell interpolation, pinned `mcp-publisher` `v1.7.9` SHA-256 `ab128162b0616090b47cf245afe0a23f3ef08936fdce19074f5ba0a4469281ac` against live GitHub API), `HEX_SHA_RE` validation before/inside `execFileSync('git', ...)`, strict SemVer 2.0.0 ordering across 35+ fuzz cases, fail-closed exact/latest/readback `_meta` checks, multi-event SSE, `AbortSignal.timeout` + `408`/`429`/5xx retries, and hosted-remote honesty across `server.json`, `config/product-facts.json`, and `src/api/server.js`.
