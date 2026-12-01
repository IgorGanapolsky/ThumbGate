---
"thumbgate": patch
---

Three fixes from an outside review of the scorecard:

- A Teams or Slack message posted as a person (their user token) is refused unless the claim gate's proof was saved to a file and passed as evidence. Free text or a missing file does not count, and `thumbgate unblock` cannot lift it. Bot webhooks still only warn.
- Stats and the dashboard count only real thumbs by default. Guessed thumbs (auto-capture fallback, history sync) are left out and reported as `guessedThumbs`.
- The repeat rate now counts a repeat when a later thumbs-down shares 3 or more specific words with an injected lesson, and counts mistakes the agent recorded itself, not only tagged thumbs-downs.
- Folders listed in `~/.thumbgate/excluded-stores.txt` (or `THUMBGATE_EXCLUDED_STORES`) are never read or counted by the all-projects totals, the scorecard, golden examples or lesson checks.
