---
"thumbgate": patch
---

Three fixes from an outside review of the scorecard:

- A Teams or Slack message posted as a person (their user token, a Graph chat send, or an MCP send tool) is refused unless the claim gate's proof was saved to a file and passed as evidence. Free text, a missing file, an empty file or a file changed after it was given does not count (the file's path and SHA-256 are recorded), and `thumbgate unblock` cannot lift it. Bot webhooks still only warn, and commands that only mention a chat endpoint (git, grep, echo, cat and similar) are not flagged.
- Stats and the dashboard count only real thumbs by default. Guessed thumbs (auto-capture fallback, history sync) are left out and reported as `guessedThumbs`.
- The repeat rate now counts a repeat when a later thumbs-down shares 3 or more specific words with a lesson injected in the 7 days before it (only the nearest such injection), and counts mistakes the agent recorded itself, deduplicated, not only tagged thumbs-downs. Guessed thumbs no longer count toward learned rules.
- Folders listed in `~/.thumbgate/excluded-stores.txt` (or `THUMBGATE_EXCLUDED_STORES`) are never read or counted by the all-projects totals, the scorecard, golden examples or lesson checks.
