---
"thumbgate": patch
---

Thumbs the person gave through a hosted connector (claude.ai, ChatGPT) now have their own source, "given by the person, passed on by Claude". They stay counted, and the stats and summary show them on a separate line. A connector call that sets `givenByPerson: false` is the agent's own note and is not counted as the person's. A passed-on thumb never teaches an auto-approval.
