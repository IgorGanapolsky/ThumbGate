---
"thumbgate": patch
---

A learned rule no longer fires when the command only prints the words (`echo vercel --prod`); piping it to a shell still warns. `npm run <script> --dry-run` now counts as running the script, because npm runs it anyway. Near-miss false alarms in the benchmark drop from 5 of 20 to 3 of 19, a new 8-session repeat-mistake curve is published, and the homepage walks through a session-start reminder appearing without a thumbs-down.
