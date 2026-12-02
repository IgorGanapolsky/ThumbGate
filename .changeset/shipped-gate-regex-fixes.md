---
"thumbgate": patch
---

Shipped gate fixes found by a long-context rule audit: `db-drop-table-production` no longer lets `DROP TABLE latest_orders` through (the "test" exemption matched inside "latest") and now matches lowercase SQL; `deploy-force-push-main` catches `git push -f ... main`; `mcp-sql-execute-warn` matches uppercase DDL and no longer fires on words like "dropdown".
