---
"thumbgate": patch
---

Live AER-1 receipts can now name the agent that made the call. When the hook has a session id, `THUMBGATE_AGENT_ID` or a `THUMBGATE_WORKLOAD_GRANT` JWT, the receipt pairing carries an unverified `agent_identity` (ids plus the grant's issuer, subject, id and expiry). The grant itself is never stored.
