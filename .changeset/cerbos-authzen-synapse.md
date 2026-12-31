---
"thumbgate": minor
---

Add Synapse Envoy `ext_authz` endpoint (`/v1/synapse/ext-authz` and `/v1/synapse/ext-authz/*`, configured via `THUMBGATE_SYNAPSE_IDENTITIES` with fail-closed enforcement when unset), `/v1/synapse/evaluation`, `/v1/synapse/evaluations`, OBO Human ∩ Agent delegation evaluation, and air-gapped signed policy bundle + tamper-evident audit ledger helpers (`src/authzen-synapse.js`).
