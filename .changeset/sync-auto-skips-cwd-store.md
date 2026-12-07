---
'thumbgate': patch
---

Hosted dashboard sync: the hook-run `sync auto` no longer reads the `.thumbgate` store of whatever folder it starts in. Only a manual `sync push` or `sync login` includes the current project's store, so employer or client repos are never uploaded by a background run.
