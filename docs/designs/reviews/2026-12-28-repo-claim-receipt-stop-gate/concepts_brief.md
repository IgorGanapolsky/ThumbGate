# Concepts Brief: Repo Claim-Receipt Verification & Stop-Hook Gate

- **Slug:** `2026-12-28-repo-claim-receipt-stop-gate`
- **PR:** https://github.com/IgorGanapolsky/ThumbGate/pull/7132
- **Problem:** (1) `autonomous-backlog-preflight.js` hit Node's 1 MiB `execFileSync` `ENOBUFS` on GitHub `compare` payloads once merged PRs fell behind `main`, silently reporting `FALSE`. (2) Repo completion claims (`PR #N merged to main`, `CodeQL=0`, `0 open PRs`, `zero backlog`, `LaunchAgents loaded`, `durable daily routines`) had no mechanical Stop-hook verifier checking them against a fresh live receipt.
- **Constraints:** Cannot edit `scripts/hook-stop-anti-claim.js` directly (`self-protect-hooks-disable`); must wire through its existing delegates (`universal-claim-evaluator.js` and `starter-reply-rules.js`), stay synchronous, fail closed on contradictions or strict mode (`THUMBGATE_REQUIRE_CLAIM_RECEIPT=1`), stay repo-scoped, respect contributor-only issues (`good first issue`), and stay under PR size cap (`<= 1,000` lines).
