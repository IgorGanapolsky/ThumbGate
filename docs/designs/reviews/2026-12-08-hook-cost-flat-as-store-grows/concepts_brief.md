# Concepts brief: hook cost stays flat as the store grows

Elephant brainstorm, no code (8 Dec 2026).

- Core claim: the per-call hook must cost the same with an empty store and an 11 GB one. Raising the budget (done 4 Dec) hides growth; reading only what a call needs removes it.
- Concepts: hook call (a fresh process per tool call), the store (append-only logs, no rotation), fail open on time (kept as is), tail read (last N bytes, whole lines), executable-hash disk cache (key path+inode+size+mtime), training window (policy retrain reads a bounded tail).
- Measured culprits: whole-file reads of memory-log, decision-journal and recent-commands; a policy retrain that reads 64 MiB of each log inside the hook; a 123 MB node binary hashed on every node command.
- Out of scope: retention and compaction (separate change), background retrain, any verdict change.
- Open questions for the Goldfish: is the exe-hash disk cache a new bypass surface; is the 256 KiB memory-log tail safe; is the smaller training window acceptable.
