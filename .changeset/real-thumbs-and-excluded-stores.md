---
"thumbgate": patch
---

Honest numbers and excluded folders:

- Stats, the dashboard and the global status line count only real thumbs by default. Guessed thumbs (auto-capture fallback, history sync) are left out and reported as `guessedThumbs`, and they no longer count toward learned rules.
- The lesson-effect metric (separate from the scorecard's repeat rate) now counts a repeat when the person's own words on a later thumbs-down share 3 or more specific words with a lesson injected in the 7 days before it (only the nearest such injection), and counts mistakes the agent recorded itself, not only tagged thumbs-downs.
- Folders listed in `~/.thumbgate/excluded-stores.txt` (or `THUMBGATE_EXCLUDED_STORES`) are never read or counted by the all-projects totals, the scorecard, golden examples, lesson checks, the project catalog, the dashboard or the global status line. Each capture records its project folder so an exclusion can find that project's rows in shared stores; while an exclusion is set, rows and stores whose folder is unknown are left out.
