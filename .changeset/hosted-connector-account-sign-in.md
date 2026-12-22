---
"thumbgate": patch
---

Let a key from `npx thumbgate init` sign in to the hosted `/mcp` connector. Before, sign-in accepted only the server's own admin, operator and reviewer keys, so every customer got "sign in again". An account key now opens a short list of tools (capture_feedback, feedback_stats, feedback_summary, search_lessons, retrieve_lessons, recall, prevention_rules), runs inside that account's own data store, is re-checked on every call (a revoked key stops working), and never gets a server role.
