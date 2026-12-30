---
"thumbgate": patch
---

The lesson graph, raw log, data backup, lesson forget, project-scope migration and social-analytics code now open SQLite through the same driver layer as the lessons DB, so they also work on Node 22.16+ without the better-sqlite3 native add-on. The built-in driver rejects multi-statement SQL like better-sqlite3 does.
