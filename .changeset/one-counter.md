---
"thumbgate": patch
---

One counter across projects: a thumb given in another project no longer disappears. The status line adds "all projects N👍 M👎" when the machine-wide count differs from this project's, and `feedback_stats` returns the same `allProjects` count. Every capture and status-line render registers its store in `~/.thumbgate/cache/feedback-stores.json` so the total can find it.
