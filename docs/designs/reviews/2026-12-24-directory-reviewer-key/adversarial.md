---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-24-directory-reviewer-key.md
doc_sha256: 427e2493bf9b9aa19383b5a22641f882936c104dba08fc81486cbe113b87f848
reviewer_run: abfbce32a2c8ed433
verdict: GO
blockers: 0
---

# Adversarial review (exact final text, revision 11)

Read the whole final file and checked it against src/api/server.js and scripts/billing.js (owner-admin.js, dashboard.js and server-stdio.js were not opened beyond the callTool signatures, so those parts rest on the design's description and on the revision 8 and 9 runs). No blockers or majors. Confirmed: the source-level surface refusal covers every other validateApiKey caller, the Pro tier branch only runs for connector validations, oauthKeyRevoked is gated on serverKeysConfigured today so the planned change addresses a real gap, listActiveStoreKeys needs the review keys for restart survival, the tenant pattern matches hashDataIdentity, loadKeyStoreChecked exists, and callToolInner takes no options today (the threading is new work).

Earlier rounds: a5eb7326897f20a14 (revision 8, four majors), a3ea51f730e32e857 (revision 9, GO), a07e0e277d8f43748 (revision 7, GO), and the NO-GO rounds af29016d5bf5fb9e4, ae8548554887bfa28, a64934a19c94dcea7, a9bd1e34732b85e36, abe290bd0fc9d3ebb, a2b2db96d1e5cc429.

Minors: the sweep checks the dirrev- prefix while revoke also checks 32 hex (the shared isReviewPartition helper uses the stricter form); reviewer /mcp calls still write operator-store telemetry like free keys do, to be stated in the changeset.

verdict: GO
