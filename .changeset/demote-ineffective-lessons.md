---
"thumbgate": minor
---

`thumbgate lesson-consolidate` now also finds lessons that do not change behavior: a lesson shown at least 3 times where the same mistake came back after at least half of those showings. They are listed with `ineffective:<repeats>/<shown>`, the report shows repeat mistakes per 100 lessons shown now and over the remaining lessons, and `--apply` demotes them (after a backup, nothing deleted) so they stop taking context.
