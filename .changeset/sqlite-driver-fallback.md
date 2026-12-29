---
"thumbgate": patch
---

The lessons database now opens through a small driver layer. It still uses better-sqlite3 when that loads, and falls back to Node's built-in SQLite (Node 22.13+) when it does not, so an install without npm no longer needs a native add-on. Set THUMBGATE_SQLITE_DRIVER=node to force the built-in one.
