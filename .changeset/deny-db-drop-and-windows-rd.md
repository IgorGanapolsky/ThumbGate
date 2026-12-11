---
"thumbgate": patch
---

Denies `DROP DATABASE` and `DROP SCHEMA` (bare or through psql, mysql and other SQL clients) and `rd /s` or `rmdir /s` on a drive root or home by default; `rd /s` on an ordinary folder warns. Names with test, tmp, temp or staging stay allowed (AGENT-3842).
