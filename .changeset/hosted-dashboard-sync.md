---
'thumbgate': minor
---

Sync your machine to the hosted dashboard, opt-in and signed-in only. `npx thumbgate sync login` prints a code you approve in the signed-in browser; it then backfills your feedback, lessons, blocks and warnings, and the session-start and prompt hooks keep them current (one push per 10 minutes at most). Only redacted summaries leave the machine: no tool inputs, commands, chat windows or file paths, and stores on the excluded list are never read. `sync status` shows what is linked, `sync logout` unlinks, `THUMBGATE_HOSTED_SYNC_UP=0` turns the hooks off. The empty hosted dashboard now says how to link a machine. Before this, the hosted dashboard showed 0 feedback for an account whose laptop held hundreds of events.
