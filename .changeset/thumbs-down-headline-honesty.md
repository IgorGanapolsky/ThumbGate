---
"thumbgate": patch
---

The generated guide and comparison pages now state accurately what a thumbs-down on a shell command does by default: the next time the agent tries that exact command it gets a warning for up to 90 days (set THUMBGATE_THUMBS_DOWN_BLOCKS=1 to deny it instead; if that rule would also have blocked commands you allowed before, it still warns). The pages no longer claim a thumbs-down makes a command "Denied the next time".
