# Concepts brief: compute the hosted billing summary outside the web server

Agreed idea: `GET /v1/billing/summary` parses large ledgers synchronously in the web server's only thread. On 2026-12-21 that froze and crashed thumbgate.ai repeatedly. Move the computation to a child process (as `scripts/owner-admin.js` already does for its own summary), run one at a time, share the answer between callers, bound every wait, and answer 503 with `Retry-After` when busy.

Assumptions (autonomous run, decided from the repository and production logs): the owner asked for a performance and robustness change only, so no number, price, charge, checkout or access rule may change; an answer up to two minutes old is acceptable for an operator report that carries its own `generatedAt` (the owner console already reuses its summary for ten minutes); local servers have small ledgers and should behave exactly as before; no new service, dependency or paid resource.
