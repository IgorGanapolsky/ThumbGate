---
"thumbgate": patch
---

Shipped gate fixes found by a long-context rule audit and checked by hand: `db-drop-table-production` no longer exempts `DROP TABLE latest_orders` ("test" inside "latest") and matches lowercase SQL; `deploy-force-push-main` and `force-push` catch `-f`/`--force` anywhere in the push; `protected-branch-push` blocks `--all` and `--mirror`; `package-lock-reset` catches `git checkout -- package-lock.json`; `local-only-git-writes` sees through `git -C <dir>`; `git-clean-force` catches `git clean -d -f`; `mcp-sql-execute-warn` matches uppercase DDL and no longer fires on "dropdown".
