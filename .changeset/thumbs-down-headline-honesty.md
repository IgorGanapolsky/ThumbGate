---
"thumbgate": patch
---

The homepage headline and the generated guide pages now say what a thumbs-down does by default: the next time the agent tries that exact command it gets a warning with your reason, kept for 90 days and renewed each time it fires; THUMBGATE_THUMBS_DOWN_BLOCKS=1 makes it deny. A thumbs-down on an email or Slack tool only warns for 24 hours. The pages no longer say a thumbs-down makes a command "Denied the next time".
