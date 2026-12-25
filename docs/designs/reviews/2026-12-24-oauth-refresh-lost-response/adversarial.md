---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-24-oauth-refresh-lost-response.md
doc_sha256: 238562252e41936b4b83f18270dbc3e7e573c7aa4c75b1d4d7961e2e091825ab
reviewer_run: a14f850c5fbf639da
verdict: GO
blockers: 0
---

# Adversarial review, revision 5 (commit 7b0da03b2)

Read the design, scripts/mcp-oauth.js (createStore, loadStore, saveStore, issueTokenPair, refreshAccessToken, disconnectAccount), src/api/server.js around the /oauth/token handler and sendJson. Revision 4 had been GO with no blockers; this pass checked that revision 5's changes (client already rotated successor gives plain invalid_grant, unified error texts, reason and delayS handling) add no new hole.

Findings: no Blockers. Major 1: replay scope and resource refusal texts disagree between two sections, and any non-invalid_grant consumed-row refusal reveals a consumed row (low impact, the caller already holds the old token); fixed in revision 6 by choosing one text and limiting the claim. Major 2: a copied sentence in step 2.4 contradicted the lever disclosure; removed. Minor: clamp delayS at 0 (done); record that an attacker's in-window refresh is a false-positive source when reuseRevoke is later enabled (added to step 2.4). Verified: sendJson serialises with plain JSON.stringify, so non-enumerable reason and delayS stay out of the HTTP body; the sealed-row design fits restore and dump; STORE_FILE_VERSION can stay 1.

verdict: GO
blockers: 0
