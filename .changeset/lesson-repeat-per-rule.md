---
"thumbgate": patch
---

`thumbgate lesson-consolidate` now reports the repeat-miss rate per rule (worst five in the text report, top ten in `--json` as `rules`) and plans never-shown rules for demotion: a thumbs-down lesson older than 30 days that was not injected once, while the injection log covers 30 days, is demoted as `dead:never-shown-<days>d`. Backups and `--apply` behave as before.
