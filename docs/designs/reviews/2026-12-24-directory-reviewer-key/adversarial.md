---
review: adversarial
reviewer: egm-design
doc: docs/designs/2026-12-24-directory-reviewer-key.md
doc_sha256: 2090dfbabe315b58f5833bd69e58d3e9048423b45babdb811a1700f30f06d064
reviewer_run: a07e0e277d8f43748
verdict: GO
blockers: 0
---

# Adversarial review (read revision 7; revision 8 changed documentation wording only)

Checked revision 7 against scripts/billing.js, src/api/server.js and adapters/mcp/server-stdio.js. No blockers or majors. Revision 8 changed no mechanism: it fixed the sweep-test wording, the tools/list status sentence, the glossary, alternative 4 and two signatures. Earlier rounds that sent it back, all fixed: free-tier mapping (af29016d5bf5fb9e4 and ae8548554887bfa28), REST bypass through rotate-key (a64934a19c94dcea7), sweep race and seeding (a9bd1e34732b85e36), sweep regex and seeding option (abe290bd0fc9d3ebb), options.seeding threading (a2b2db96d1e5cc429).

Nits: lifecycle step 1 wording about a crash before the marker write (fixed in revision 8); the 401 test must assert the status, not only a null partition.

verdict: GO
