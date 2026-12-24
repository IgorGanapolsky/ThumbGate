---
"thumbgate": patch
---

Adds a directory reviewer key: a connector-only, time-limited key (14 days by default, 30 at most, three live at once) that opens the hosted connector on a seeded sample workspace with Pro-tier tools. It is minted, listed and revoked from the owner session at `/v1/admin/reviewer-keys`, and is refused on every other surface with `connector_only`. Daily caps (50 captures, 500 calls) answer with JSON-RPC error `-32004`. Its tenant data is removed on expiry or revoke, and review keys are left out of billing, account and funnel counts.

One behavior change for existing keys: `tools/list` now answers 401 for an expired or revoked key of any kind (free, paid or review), including a paid key disabled by `disableCustomerKeys`, and an OAuth session bound to a key that has ended is rejected whether or not server-level keys are set in the environment.
