---
review: readiness
reviewer: egm-implementation-readiness
doc: docs/designs/2026-12-08-agent-cannot-self-approve.md
doc_sha256: 8a027dc6efce2ba590256641fc0e30558bc537d59ca82f4bc55aa2f16a7a3ddf
reviewer_run: a5e7156ebe9a5099c
verdict: GO
blockers: 0
---

The reviewer was given the adversarial verdict (GO, no Blockers) and checked the doc against `scripts/gates-engine.js` (`FLOOR_GRANT_SOURCES`, `approveProtectedActionFromAgent`, the stored source, break glass passing `break-glass`, `satisfyCondition`, `hasActiveProtectedApproval({ floor })`, the two Bash skips, the `governance-state` patterns, the exports), `scripts/person-approval.js`, `bin/cli.js` (`hookAutoCapture`), `adapters/mcp/server-stdio.js`, `src/api/server.js`, `package.json` and the changeset. The doc matches the code on every point checked. The reviewer did not open the two test files.

Blockers: none.

## Major

1. The Detailed Implementation Plan says it is authoritative but omits work that Plan steps 8 and 9 describe: the `resolveSafePath` change in both servers, exporting `isSelfProtectConfigPath`, the `bin/cli.js` change, and part of the `satisfyCondition` change. Accepted: the Files list names every file and the Plan section carries the behaviour, so an engineer can recover it; the change is already implemented.
2. The test plan defers to the test file for the full list of bypass globs and has no cases listed for the break-glass condition, export paths or the environment prompt. Accepted: all three have tests in `tests/agent-cannot-self-approve.test.js`.

## Nit

Phase 1 leaves the `gates-engine.test.js` operator-approval test red until Phase 3; the regex suffix class and flags are described in prose; error messages are not specified; the package.json registration is described loosely; the changeset text is not in the doc; the "only from stdin" wording is consistent with known gap (d). Accepted.
